// AI Desk 第一阶段同域无状态 BFF（原生 Node 24，零第三方运行时依赖）。
// 复用根目录 ../../mcp/crypto.mjs、../../mcp/blob-crypto.mjs 加解密与 ../../assistant/src/ 协议校验。
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import {
  DEFAULT_AIDESK_PUBLIC_ORIGIN,
  FILES_MANIFEST_KEY,
  FILE_SHA256_RE,
  MANIFEST_KEY,
  MAX_MEMORY_CONTENT_BYTES,
  MEMORY_MANIFEST_KEY,
  NECO_DRIVE_SOURCE_REF_RE,
  NON_FILE_GROUP_IDS,
  PLAN_COLUMNS,
  advanceManifestUpdateTime,
  buildAiDeskFileUrl,
  getAiVisibleManifestItems,
  getFileGroups,
  getValidFileManifestItems,
  getValidManifestItems,
  getValidMemoryManifestItems,
  hasValidPlanColumns,
  isFileAccess,
  isFileBackend,
  isForbiddenSecretBackend,
  isItemArchived,
  isNotebookKind,
  isPlanItem,
  isValidMemoryId,
  isValidNecoDriveSourceRef,
  normalizeDocPayload,
  normalizeMemoryCategory,
  normalizeMemoryItemPayload,
  normalizeMemorySummary,
  normalizeMemoryTags,
  normalizeTablePayload,
  resolveItemGroupTitle,
  sortMemoryManifestItems,
} from '../../assistant/src/protocol/index.ts';
import { docToPlainText, tableToCsv } from '../../assistant/src/text-codec/index.ts';
import {
  BLOB_ID_RE,
  CHUNK_PLAIN_BYTES,
  Corrupt,
  FRAME_OVERHEAD_BYTES,
  KeyMismatch,
  MAX_ACCOUNT_BLOB_BYTES,
  MAX_FILE_BYTES,
  computeChunkCount,
  computeTotalEncBytes,
  expectedChunkPlainLen,
  sealBlobChunk,
  unsealBlobChunk,
} from '../../mcp/blob-crypto.mjs';
import { createAssistantService } from './assistant-service.mjs';
import {
  computePayloadDiff,
  historyKey,
  listMergedHistory,
  loadHistoryLedger,
  recordHistoryWrite,
  resolveVersionPayload,
  sanitizeSummary,
} from '../../mcp/history.mjs';
import {
  approveSecretAccessRequest,
  findActiveSecretTicket,
  getVisibleSecretAccessSnapshot,
  loadSecretAccessLedger,
  rejectSecretAccessRequest,
  requestSecretRead,
  revokeSecretAccessTicket,
} from '../../mcp/secret-access.mjs';
import {
  VaultConflictError,
  VaultHttpError,
  VaultUnreadableError,
  createVaultClient,
} from './vault-client.mjs';

export const MAX_PUT_BODY_BYTES = 4 * 1024 * 1024;
export const DEFAULT_ALLOWED_ORIGINS = ['https://visuhive.com'];
export const AUTO_CACHE_MAX_BYTES = 32 * 1024 * 1024; // 32 MiB
export const EXTERNAL_CACHE_BUDGET_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const PRIMARY_HEADROOM_BYTES = 256 * 1024 * 1024; // 256 MiB
export const NECO_DRIVE_ONLINE_WINDOW_MS = 45_000;
export const NECO_DRIVE_MAX_WAIT_MS = 25_000;
export const NECO_DRIVE_JOB_TIMEOUT_MS = 180_000;
const CACHE_TOUCH_DEBOUNCE_MS = 60_000;
const CACHE_TOUCH_MAX_ENTRIES = 2000;
const NECO_DRIVE_STATES_MAX = 500;
const MAX_TRANSFER_IDS = 50;
const CUSTOM_FILE_ID_RE = /^file_[a-zA-Z0-9_-]{4,80}$/;
const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{20,200}$/;
const MCP_KEY_RE = /^[\x21-\x7e]{16,256}$/;
const SESSION_CACHE_MAX = 500;
const SESSION_CACHE_MAX_TTL_MS = 60_000;
const SESSION_EXPIRY_SKEW_MS = 20_000;

const INLINE_SAFE_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);
// RFC 9110 token/token 媒体类型严格白名单正则（禁止 \r\n、空白、控制字符、分号参数注入）
const MIME_TYPE_RE = /^[A-Za-z0-9!#$%&'*+\-.^_`|~]{1,64}\/[A-Za-z0-9!#$%&'*+\-.^_`|~]{1,127}$/;
const INLINE_CONTENT_CSP =
  "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox";
const ATTACHMENT_CONTENT_CSP = "default-src 'none'; sandbox";

const FILE_EXT_MIMES = Object.freeze({
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.csv': 'text/csv',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.js': 'text/javascript',
  '.zip': 'application/zip',
});

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
};

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message || code);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 读取并校验内部密钥文件（对齐 VisuHive/account/credentials.mjs：UTF-8 去除首尾空白，长度 >= 32）。 */
export function readInternalSecretFile(filePath) {
  const target = String(filePath || '').trim();
  if (!target) {
    throw new Error('缺少 ACCOUNT_INTERNAL_SECRET_FILE 配置');
  }
  const secret = fs.readFileSync(target, 'utf8').trim();
  if (secret.length < 32) {
    throw new Error(`内部密钥文件内容过短（至少 32 字符）：${target}`);
  }
  return secret;
}

export function parseAllowedOrigins(raw) {
  if (Array.isArray(raw)) {
    const cleaned = raw.map((s) => String(s || '').trim().replace(/\/+$/, '')).filter(Boolean);
    return new Set(cleaned.length ? cleaned : DEFAULT_ALLOWED_ORIGINS);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const cleaned = raw.split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
    return new Set(cleaned.length ? cleaned : DEFAULT_ALLOWED_ORIGINS);
  }
  return new Set(DEFAULT_ALLOWED_ORIGINS);
}

/** 安全解析 Cookie 头，避免原型链污染。 */
export function parseCookies(cookieHeader) {
  const out = new Map();
  if (typeof cookieHeader !== 'string' || !cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!name) continue;
    let value = rawVal;
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1);
    }
    try {
      value = decodeURIComponent(value);
    } catch {
      // 保持原值交由格式校验处理
    }
    if (!out.has(name)) {
      out.set(name, value);
    }
  }
  return out;
}

export function extractSessionToken(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies.get('vh_session');
  if (typeof token !== 'string' || !SESSION_TOKEN_RE.test(token)) {
    return null;
  }
  return token;
}

export function createCsrfToken(csrfSecret, sessionToken) {
  return createHmac('sha256', csrfSecret)
    .update(`aidesk-csrf|${sessionToken}`)
    .digest('base64url');
}

export function verifyCsrfToken(csrfSecret, sessionToken, candidate) {
  if (typeof candidate !== 'string' || !candidate) return false;
  const expected = createCsrfToken(csrfSecret, sessionToken);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

async function readRawBodyWithLimit(req, maxBytes) {
  const contentLength = req.headers['content-length'];
  if (contentLength !== undefined) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpError(413, 'chunk-too-large', `请求体超过 ${maxBytes} 字节上限。`);
    }
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new HttpError(413, 'chunk-too-large', `请求体超过 ${maxBytes} 字节上限。`);
    }
    chunks.push(chunk);
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

function inferFileMime(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  return FILE_EXT_MIMES[ext] || 'application/octet-stream';
}

/**
 * 校验并清洗 MIME 类型：仅允许合法 RFC token/token（不含控制字符、\r\n 或空白）；
 * 任何非法输入统一回退为 fallback（默认 application/octet-stream），杜绝响应头注入与 ERR_INVALID_CHAR。
 */
export function sanitizeMimeType(raw, fallback = 'application/octet-stream') {
  if (typeof raw !== 'string') return fallback;
  if (/[\r\n\0]/.test(raw)) return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const essence = trimmed.split(';')[0].trim().toLowerCase();
  return MIME_TYPE_RE.test(essence) ? essence : fallback;
}

/** 写入路径严格校验客户端提交的 mimeType：显式传入非法值时直接 400 拒绝。 */
function validateUploadMimeType(raw, fileName) {
  if (raw === undefined || raw === null || raw === '') {
    return inferFileMime(fileName);
  }
  if (typeof raw !== 'string') {
    throw new HttpError(400, 'bad-mime-type', 'mimeType 必须是合法的 MIME 类型字符串。');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return inferFileMime(fileName);
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new HttpError(400, 'bad-mime-type', 'mimeType 包含非法控制字符。');
  }
  const essence = trimmed.split(';')[0].trim().toLowerCase();
  if (!MIME_TYPE_RE.test(essence)) {
    throw new HttpError(400, 'bad-mime-type', 'mimeType 格式不合法（应为 type/subtype）。');
  }
  return essence;
}

/** 兼容数字毫秒时间戳与 ISO-8601 字符串格式的过期时间解析（对齐 visuhive-mcp/src/auth.mjs）。 */
function parseExpiresAtMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) {
      const asNum = Number(trimmed);
      if (Number.isFinite(asNum)) return asNum;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return NaN;
}

function formatContentDisposition(type, fileName) {
  const clean = String(fileName || 'download').replace(/[\r\n\0]/g, '_');
  const asciiFallback = clean
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_')
    .trim() || 'download';
  const utf8Encoded = encodeURIComponent(clean)
    .replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

function parseByteRange(rangeHeader, totalSize) {
  const raw = String(rangeHeader || '').trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(raw);
  if (!match) {
    return { valid: false };
  }
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) {
    return { valid: false };
  }
  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
    return { valid: false };
  }
  let start;
  let end;
  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return { valid: false };
    }
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
      return { valid: false };
    }
    if (!endStr) {
      end = totalSize - 1;
    } else {
      end = Number(endStr);
      if (!Number.isSafeInteger(end) || end < start) {
        return { valid: false };
      }
      end = Math.min(end, totalSize - 1);
    }
  }
  return { valid: true, start, end };
}

function extractBearerMcpKey(req) {
  const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  if (!m) return null;
  const token = m[1].trim();
  if (!MCP_KEY_RE.test(token)) return null;
  return token;
}

function sortFilesByUpdatedDesc(files) {
  return [...files].sort((a, b) => {
    const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
    const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
    if (tb !== ta) return tb - ta;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
}

async function cancelWebStreamQuietly(body) {
  if (body && typeof body.cancel === 'function') {
    await body.cancel().catch(() => {});
  }
}

async function readSingleChunkFrameFromStream(body, maxBytes, signal) {
  if (!body) throw new VaultUnreadableError('上游未返回分块数据流。', 'corrupt');
  const reader = body.getReader();
  const onAbort = () => {
    reader.cancel('client-disconnected').catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      await reader.cancel('client-disconnected').catch(() => {});
      reader.releaseLock();
      throw signal.reason || new Error('aborted');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const chunks = [];
  let total = 0;
  let finished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      total += buf.length;
      if (total > maxBytes) {
        await reader.cancel('chunk-too-large').catch(() => {});
        throw new VaultUnreadableError('上游分块帧超过最大允许长度。', 'corrupt');
      }
      chunks.push(buf);
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    try { reader.releaseLock(); } catch {}
  }
}

function takeExactBytes(pendingChunks, count) {
  if (count === 0) return Buffer.alloc(0);
  const out = Buffer.allocUnsafe(count);
  let written = 0;
  while (written < count && pendingChunks.length > 0) {
    const head = pendingChunks[0];
    const need = count - written;
    if (head.length <= need) {
      head.copy(out, written);
      written += head.length;
      pendingChunks.shift();
    } else {
      head.copy(out, written, 0, need);
      pendingChunks[0] = head.subarray(need);
      written += need;
    }
  }
  return out;
}

async function readJsonBodyWithLimit(req, maxBytes = MAX_PUT_BODY_BYTES) {
  const contentLength = req.headers['content-length'];
  if (contentLength !== undefined) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpError(413, 'payload-too-large', '请求体超过 4 MiB 上限。');
    }
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new HttpError(413, 'payload-too-large', '请求体超过 4 MiB 上限。');
    }
    chunks.push(chunk);
  }

  const rawText = Buffer.concat(chunks).toString('utf8');
  if (!rawText.trim()) {
    throw new HttpError(400, 'bad-json', '请求体不能为空。');
  }
  try {
    return JSON.parse(rawText);
  } catch {
    throw new HttpError(400, 'bad-json', '请求体不是合法的 JSON。');
  }
}

async function readOptionalJsonBodyWithLimit(req, maxBytes = 256 * 1024) {
  const contentLength = req.headers['content-length'];
  if (contentLength !== undefined) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new HttpError(413, 'payload-too-large', '请求体超过上限。');
    }
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new HttpError(413, 'payload-too-large', '请求体超过上限。');
    }
    chunks.push(chunk);
  }

  const rawText = Buffer.concat(chunks).toString('utf8');
  if (!rawText.trim()) return {};
  try {
    return JSON.parse(rawText);
  } catch {
    throw new HttpError(400, 'bad-json', '请求体不是合法的 JSON。');
  }
}

function createSessionCache(maxEntries = SESSION_CACHE_MAX) {
  const map = new Map();
  return {
    get(key, nowMs) {
      const entry = map.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= nowMs) {
        map.delete(key);
        return null;
      }
      // LRU 刷新位置
      map.delete(key);
      map.set(key, entry);
      return entry;
    },
    set(key, entry, nowMs) {
      if (entry.expiresAt <= nowMs) {
        map.delete(key);
        return;
      }
      if (map.has(key)) {
        map.delete(key);
      } else {
        // 先顺手清理过期条目，再按 LRU 淘汰最老条目
        for (const [k, v] of map) {
          if (v.expiresAt <= nowMs) map.delete(k);
        }
        while (map.size >= maxEntries) {
          const oldest = map.keys().next().value;
          map.delete(oldest);
        }
      }
      map.set(key, entry);
    },
    delete(key) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
    get size() {
      return map.size;
    },
  };
}

function decodeItemIdParam(rawSegment) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    throw new HttpError(400, 'bad-item-id', '条目标识编码不合法。');
  }
  if (!decoded || decoded.includes('\0')) {
    throw new HttpError(400, 'bad-item-id', '条目标识不能为空。');
  }
  return decoded;
}

function decodeMemoryIdParam(rawSegment) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    throw new HttpError(400, 'bad-memory-id', '记忆标识编码不合法。');
  }
  if (!isValidMemoryId(decoded)) {
    throw new HttpError(400, 'bad-memory-id', '记忆标识格式不合法（仅允许 mem_ 开头的有效记忆 ID）。');
  }
  return decoded;
}

function toMemoryManifestEntry(payload) {
  return {
    id: payload.id,
    title: payload.title,
    category: payload.category,
    tags: payload.tags,
    summary: payload.summary,
    pinned: Boolean(payload.pinned),
    createdAt: payload.createdAt,
    updatedAt: payload.updatedAt,
  };
}

function assertMemoryContentBytes(content) {
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_MEMORY_CONTENT_BYTES) {
    throw new HttpError(
      413,
      'content-too-large',
      `单条记忆正文超过 256 KiB 上限（当前 ${bytes} 字节）。`,
    );
  }
}

function validateMemoryBodyFields(body, { requireTitle }) {
  if (!isPlainObject(body)) {
    throw new HttpError(400, 'bad-body', '请求体必须是 JSON 对象。');
  }

  let title;
  if (body.title !== undefined) {
    if (typeof body.title !== 'string') {
      throw new HttpError(400, 'bad-title', '记忆标题必须是字符串。');
    }
    const cleanTitle = body.title.replace(/[\r\n\0]+/g, ' ').trim();
    if (!cleanTitle) {
      throw new HttpError(400, 'bad-title', '记忆标题不能为空。');
    }
    title = cleanTitle.slice(0, 200);
  } else if (requireTitle) {
    throw new HttpError(400, 'bad-title', '新建记忆必须提供标题。');
  }

  let content;
  if (body.content !== undefined) {
    if (typeof body.content !== 'string') {
      throw new HttpError(400, 'bad-content', '记忆正文必须是字符串。');
    }
    assertMemoryContentBytes(body.content);
    content = body.content;
  }

  let category;
  if (body.category !== undefined) {
    if (body.category !== null && typeof body.category !== 'string') {
      throw new HttpError(400, 'bad-category', '记忆分类必须是字符串。');
    }
    category = normalizeMemoryCategory(body.category);
  }

  let tags;
  if (body.tags !== undefined) {
    if (!Array.isArray(body.tags) && typeof body.tags !== 'string') {
      throw new HttpError(400, 'bad-tags', '记忆标签必须是字符串数组或逗号分隔字符串。');
    }
    if (Array.isArray(body.tags) && !body.tags.every((t) => typeof t === 'string')) {
      throw new HttpError(400, 'bad-tags', '记忆标签数组元素必须均为字符串。');
    }
    tags = normalizeMemoryTags(body.tags);
  }

  let summary;
  if (body.summary !== undefined) {
    if (body.summary !== null && typeof body.summary !== 'string') {
      throw new HttpError(400, 'bad-summary', '记忆摘要必须是字符串。');
    }
    summary = normalizeMemorySummary(body.summary);
  }

  let pinned;
  if (body.pinned !== undefined) {
    if (typeof body.pinned !== 'boolean') {
      throw new HttpError(400, 'bad-pinned', 'pinned 必须是布尔值。');
    }
    pinned = body.pinned;
  }

  return { title, content, category, tags, summary, pinned };
}

function generateNewMemoryId(existingIds) {
  for (let i = 0; i < 16; i++) {
    const candidate = `mem_${randomBytes(6).toString('hex')}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `mem_${randomBytes(8).toString('hex')}`;
}

const NOTEBOOK_MAX_TITLE_LEN = 40;
const NOTEBOOK_GROUP_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const NOTEBOOK_RESERVED_GROUP_IDS = new Set(['sheet', 'doc', ...NON_FILE_GROUP_IDS]);

function buildManifestItemsAndGroups(manifest, vaultListingItems) {
  const metaMap = new Map();
  for (const m of vaultListingItems || []) {
    if (m && typeof m.key === 'string') {
      metaMap.set(m.key, m);
    }
  }

  const groups = getFileGroups(manifest);
  const groupIds = new Set(groups.map((g) => g.id));
  const validItems = getValidManifestItems(manifest);

  const items = validItems.map((item) => {
    const resolvedGroup = item.group && groupIds.has(item.group)
      ? item.group
      : (item.kind === 'doc' ? 'doc' : 'sheet');
    const groupTitle = resolveItemGroupTitle(manifest, item);
    const meta = metaMap.get(item.id);
    const archived = isItemArchived(item);
    return {
      id: item.id,
      title: item.title || item.id,
      kind: item.kind,
      group: resolvedGroup,
      groupTitle,
      access: item.access || 'write',
      archived,
      archivedAt: archived ? (item.archived_at ?? null) : null,
      version: meta && !meta.deleted ? Number(meta.version || 0) : 0,
      updatedAt: meta && !meta.deleted ? (meta.updatedAt ?? null) : null,
      writer: meta && !meta.deleted ? (meta.writer ?? null) : null,
    };
  });

  return { groups, items, metaMap };
}

function defaultEmptyPayloadForKind(kind) {
  if (kind === 'doc') return { text: '' };
  if (kind === 'plan') return { cols: [...PLAN_COLUMNS], rows: [] };
  return { cols: [], rows: [] };
}

function validateAndSanitizePutPayload(kind, payload) {
  if (kind === 'doc') {
    if (!isPlainObject(payload) || typeof payload.text !== 'string') {
      throw new HttpError(400, 'bad-payload', '文档 payload 必须包含字符串字段 text。');
    }
    return { text: payload.text };
  }

  if (!isPlainObject(payload)) {
    throw new HttpError(400, 'bad-payload', '表格 payload 必须是包含 cols 与 rows 的对象。');
  }
  if (!Array.isArray(payload.cols) || payload.cols.length < 1 || !payload.cols.every((c) => typeof c === 'string')) {
    throw new HttpError(400, 'bad-payload', '表格 cols 必须为至少包含 1 列的字符串数组。');
  }
  if (!Array.isArray(payload.rows)) {
    throw new HttpError(400, 'bad-payload', '表格 rows 必须为二维字符串数组。');
  }

  const colCount = payload.cols.length;
  if (kind === 'plan' && !hasValidPlanColumns(payload.cols)) {
    throw new HttpError(400, 'bad-plan-columns', `计划表表头必须保持为：${PLAN_COLUMNS.join(',')}`);
  }

  for (let i = 0; i < payload.rows.length; i++) {
    const row = payload.rows[i];
    if (!Array.isArray(row) || row.length !== colCount || !row.every((cell) => typeof cell === 'string')) {
      throw new HttpError(400, 'bad-payload', `表格第 ${i + 1} 行的列数与表头不一致或包含非字符串单元格。`);
    }
  }

  return {
    cols: [...payload.cols],
    rows: payload.rows.map((r) => [...r]),
  };
}

function createStaticHandler(staticDir) {
  const rootDir = path.resolve(staticDir);
  const indexHtmlPath = path.join(rootDir, 'index.html');

  async function sendFile(req, res, filePath, isAsset) {
    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch {
      return false;
    }
    if (!stat.isFile()) return false;
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const headers = {
      'content-type': contentType,
      'content-length': stat.size,
      'x-content-type-options': 'nosniff',
      'cache-control': isAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return true;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    stream.pipe(res);
    return true;
  }

  return async function handleStatic(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' });
      res.end();
      return true;
    }
    if (pathname === '/ai-desk') {
      res.writeHead(302, { location: '/ai-desk/' });
      res.end();
      return true;
    }
    if (!pathname.startsWith('/ai-desk/')) {
      return false;
    }

    const relRaw = pathname.slice('/ai-desk/'.length);
    let relDecoded;
    try {
      relDecoded = decodeURIComponent(relRaw);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return true;
    }
    if (relDecoded.includes('\0') || relDecoded.includes('\\')) {
      res.writeHead(400);
      res.end('Bad Request');
      return true;
    }

    const isAsset = relDecoded.startsWith('assets/');
    if (relDecoded && !relDecoded.endsWith('/')) {
      const candidate = path.resolve(rootDir, relDecoded);
      if (candidate === rootDir || candidate.startsWith(`${rootDir}${path.sep}`)) {
        const sent = await sendFile(req, res, candidate, isAsset);
        if (sent) return true;
      }
      if (isAsset) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return true;
      }
    }

    const sentIndex = await sendFile(req, res, indexHtmlPath, false);
    if (!sentIndex) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('AI Desk static bundle not built yet.');
    }
    return true;
  };
}

/**
 * 创建 AI Desk 无状态 BFF HTTP 服务实例（可独立监听，也可注入假上游单测）。
 */
export function createAiDeskServer(options = {}) {
  const accountUrl = String(options.accountUrl || 'http://127.0.0.1:8790').replace(/\/+$/, '');
  const vaultUrl = String(options.vaultUrl || 'http://127.0.0.1:8850').replace(/\/+$/, '');
  const internalSecret = options.internalSecret
    ? String(options.internalSecret).trim()
    : (options.internalSecretFile ? readInternalSecretFile(options.internalSecretFile) : '');

  if (!internalSecret || internalSecret.length < 32) {
    throw new Error('必须提供不少于 32 字符的 internalSecret 或 ACCOUNT_INTERNAL_SECRET_FILE');
  }

  const csrfSecret = options.csrfSecret
    ? Buffer.from(String(options.csrfSecret), 'utf8')
    : createHmac('sha256', internalSecret).update('aidesk-csrf-secret|v1').digest();

  const allowedOrigins = parseAllowedOrigins(options.allowedOrigins ?? process.env.AIDESK_ALLOWED_ORIGINS);
  const publicOrigin = String(
    options.publicOrigin || process.env.AIDESK_PUBLIC_ORIGIN || DEFAULT_AIDESK_PUBLIC_ORIGIN,
  ).trim().replace(/\/+$/, '') || DEFAULT_AIDESK_PUBLIC_ORIGIN;
  const fetchImpl = options.fetchImpl || fetch;
  const timeoutMs = Number(options.timeoutMs ?? 15_000);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const staticHandler = options.staticDir ? createStaticHandler(options.staticDir) : null;
  const autoCacheMaxBytes = Number(options.autoCacheMaxBytes ?? AUTO_CACHE_MAX_BYTES);
  const externalCacheBudgetBytes = Number(options.externalCacheBudgetBytes ?? EXTERNAL_CACHE_BUDGET_BYTES);
  const primaryHeadroomBytes = Number(options.primaryHeadroomBytes ?? PRIMARY_HEADROOM_BYTES);
  const necoDriveOnlineWindowMs = Number(options.necoDriveOnlineWindowMs ?? NECO_DRIVE_ONLINE_WINDOW_MS);
  const necoDriveMaxWaitMs = Number(options.necoDriveMaxWaitMs ?? NECO_DRIVE_MAX_WAIT_MS);
  const necoDriveJobTimeoutMs = Number(options.necoDriveJobTimeoutMs ?? NECO_DRIVE_JOB_TIMEOUT_MS);
  const maxFileBytes = Number(options.maxFileBytes ?? MAX_FILE_BYTES);
  const maxAccountBlobBytes = Number(options.maxAccountBlobBytes ?? MAX_ACCOUNT_BLOB_BYTES);

  const vault = createVaultClient({
    vaultOrigin: vaultUrl,
    fetchImpl,
    timeoutMs,
  });

  const sessionCache = createSessionCache(options.sessionCacheMax ?? SESSION_CACHE_MAX);
  const mcpKeyCache = createSessionCache(options.mcpKeyCacheMax ?? SESSION_CACHE_MAX);

  // ---------------- neco-drive 按 accountId 隔离的连接态、长轮询与任务队列 ----------------
  const necoDriveStates = new Map();
  const cacheTouchTimestamps = new Map(); // `${accountId}:${fileId}` -> lastTouchMs
  const necoDriveIdleEvictMs = Math.max(necoDriveOnlineWindowMs * 4, 5 * 60_000);

  function pruneCacheTouchTimestamps(nowMs) {
    for (const [k, ts] of cacheTouchTimestamps.entries()) {
      if (nowMs - ts >= CACHE_TOUCH_DEBOUNCE_MS) {
        cacheTouchTimestamps.delete(k);
      }
    }
    while (cacheTouchTimestamps.size >= CACHE_TOUCH_MAX_ENTRIES) {
      const oldestKey = cacheTouchTimestamps.keys().next().value;
      if (oldestKey === undefined) break;
      cacheTouchTimestamps.delete(oldestKey);
    }
  }

  function isNecoDriveStateIdle(state) {
    return (
      state.waitingPoller === null
      && state.pendingJobs.length === 0
      && state.activeJobs.size === 0
      && state.inflightCacheFills.size === 0
    );
  }

  function pruneIdleNecoDriveStates(nowMs, excludeAccountId = null) {
    for (const [acctId, st] of necoDriveStates.entries()) {
      if (acctId === excludeAccountId) continue;
      if (!isNecoDriveStateIdle(st)) continue;
      if (st.lastSeenAtMs === 0 || nowMs - st.lastSeenAtMs > necoDriveIdleEvictMs) {
        necoDriveStates.delete(acctId);
      }
    }
    if (necoDriveStates.size >= NECO_DRIVE_STATES_MAX) {
      const idleEntries = [];
      for (const [acctId, st] of necoDriveStates.entries()) {
        if (acctId !== excludeAccountId && isNecoDriveStateIdle(st)) {
          idleEntries.push([acctId, st.lastSeenAtMs]);
        }
      }
      idleEntries.sort((a, b) => a[1] - b[1]);
      for (const [acctId] of idleEntries) {
        if (necoDriveStates.size < NECO_DRIVE_STATES_MAX) break;
        necoDriveStates.delete(acctId);
      }
    }
  }

  function getNecoDriveState(accountId) {
    let state = necoDriveStates.get(accountId);
    if (!state) {
      pruneIdleNecoDriveStates(now(), accountId);
      state = {
        lastSeenAtMs: 0,
        nodeId: null,
        diskFreeBytes: null,
        pendingJobs: [],
        waitingPoller: null,
        activeJobs: new Map(),
        inflightCacheFills: new Map(),
      };
      necoDriveStates.set(accountId, state);
    }
    return state;
  }

  function isNecoDriveOnline(accountId) {
    const st = necoDriveStates.get(accountId);
    return Boolean(st && st.lastSeenAtMs > 0 && (now() - st.lastSeenAtMs) <= necoDriveOnlineWindowMs);
  }

  function getNecoDriveStatus(accountId) {
    const st = necoDriveStates.get(accountId);
    if (!st || !st.lastSeenAtMs) {
      return { online: false, lastSeenAt: null, diskFreeBytes: null };
    }
    return {
      online: (now() - st.lastSeenAtMs) <= necoDriveOnlineWindowMs,
      lastSeenAt: new Date(st.lastSeenAtMs).toISOString(),
      diskFreeBytes: typeof st.diskFreeBytes === 'number' && Number.isFinite(st.diskFreeBytes)
        ? st.diskFreeBytes
        : null,
    };
  }

  function requireNecoDriveOnline(accountId, message = '宿主机 neco-drive 离线，暂时无法执行此操作。') {
    if (!isNecoDriveOnline(accountId)) {
      throw new HttpError(503, 'neco-drive-offline', message, { error: 'neco-drive-offline' });
    }
  }

  function requireInternalMcpTier(auth) {
    if (auth?.keyTier !== 'internal') {
      throw new HttpError(
        403,
        'forbidden-tier',
        '仅限内部 MCP 密钥连接 neco-drive 桥接接口。',
        { error: 'forbidden-tier' },
      );
    }
  }

  function settleWaitingPoller(state, jobPayload) {
    const poller = state.waitingPoller;
    if (!poller) return false;
    state.waitingPoller = null;
    return Boolean(poller.finish(jobPayload));
  }

  function dispatchNecoDriveJob(accountId, { type, wirePayload, serverMeta = {}, onTimeoutCleanup } = {}) {
    const state = getNecoDriveState(accountId);
    const jobId = `ndj_${randomBytes(12).toString('hex')}`;
    const fullWire = { jobId, type, ...wirePayload };

    let resolvePromise;
    let rejectPromise;
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    const job = {
      jobId,
      accountId,
      type,
      wirePayload: fullWire,
      ...serverMeta,
      createdAtMs: now(),
      settled: false,
      timeoutTimer: null,
      resolve(val) {
        if (this.settled) return;
        this.settled = true;
        if (this.timeoutTimer) {
          clearTimeout(this.timeoutTimer);
          this.timeoutTimer = null;
        }
        state.activeJobs.delete(jobId);
        resolvePromise(val);
      },
      reject(err) {
        if (this.settled) return;
        this.settled = true;
        if (this.timeoutTimer) {
          clearTimeout(this.timeoutTimer);
          this.timeoutTimer = null;
        }
        state.activeJobs.delete(jobId);
        rejectPromise(err);
      },
    };

    job.timeoutTimer = setTimeout(() => {
      if (job.settled) return;
      const pIdx = state.pendingJobs.indexOf(job);
      if (pIdx >= 0) state.pendingJobs.splice(pIdx, 1);
      state.activeJobs.delete(jobId);
      if (typeof onTimeoutCleanup === 'function') {
        void Promise.resolve(onTimeoutCleanup()).catch(() => {});
      }
      job.reject(
        new HttpError(504, 'neco-drive-timeout', `neco-drive 任务（${type}）执行超时。`, {
          error: 'neco-drive-timeout',
        }),
      );
    }, necoDriveJobTimeoutMs);
    job.timeoutTimer.unref?.();

    if (state.waitingPoller) {
      state.activeJobs.set(jobId, job);
      const delivered = settleWaitingPoller(state, fullWire);
      if (!delivered) {
        state.activeJobs.delete(jobId);
        state.pendingJobs.push(job);
      }
    } else {
      state.pendingJobs.push(job);
    }

    return { jobId, promise };
  }

  function emptyBlobUsage() {
    return { usedBytes: 0, limitBytes: maxAccountBlobBytes, blobCount: 0, maxFileBytes };
  }

  function dispatchPullFromVault(accountId, { fileId, blobId, size, sha256 }) {
    const chunkCount = computeChunkCount(size);
    return dispatchNecoDriveJob(accountId, {
      type: 'pull_from_vault',
      wirePayload: { fileId, blobId, size, sha256, chunkCount, chunkPlainBytes: CHUNK_PLAIN_BYTES },
      serverMeta: { fileId, blobId, size, sha256, chunkCount },
    });
  }

  function dispatchPushToVault(accountId, { fileId, sourceRef, size, sha256, chunkCount, uploadId, blobId, onTimeoutCleanup }) {
    return dispatchNecoDriveJob(accountId, {
      type: 'push_to_vault',
      wirePayload: { fileId, sourceRef, size, sha256, chunkCount, chunkPlainBytes: CHUNK_PLAIN_BYTES },
      serverMeta: { fileId, sourceRef, size, sha256, chunkCount, uploadId, blobId },
      onTimeoutCleanup,
    });
  }

  function assertFileReplaceAllowed(auth, existing, isMcp) {
    if (!existing) return;
    if (existing.assistantLocks?.length) {
      throw new HttpError(409, 'secret-attachment', '请先解除消息保密再替换附件。');
    }
    if (isMcp && auth.keyTier !== 'internal' && existing.access === 'secret') {
      throw new HttpError(403, 'secret-forbidden', '外部 MCP 密钥无权覆盖保密文件。', { error: 'secret-forbidden' });
    }
    if (existing.protected === true) {
      throw new HttpError(
        403,
        'file-protected',
        '该文件已开启防修改保护（protected），禁止覆盖。请不带 replace_id 另存为新文件，或在 AI Desk 网页端手动解除保护。',
        { error: 'file-protected' },
      );
    }
  }

  function closeAllNecoDriveStates() {
    for (const state of necoDriveStates.values()) {
      if (state.waitingPoller) {
        settleWaitingPoller(state, null);
      }
      for (const job of state.pendingJobs.splice(0)) {
        job.reject(new HttpError(503, 'server-closing', '服务正在关闭。'));
      }
      for (const job of [...state.activeJobs.values()]) {
        job.reject(new HttpError(503, 'server-closing', '服务正在关闭。'));
      }
      state.activeJobs.clear();
      state.inflightCacheFills.clear();
    }
    necoDriveStates.clear();
    cacheTouchTimestamps.clear();
  }

  function sessionCacheKey(sessionToken) {
    return createHash('sha256').update(sessionToken).digest('hex');
  }

  async function exchangeSession(sessionToken) {
    let res;
    try {
      res = await fetchImpl(new URL('/api/account/internal/ai-desk/session', `${accountUrl}/`), {
        method: 'POST',
        headers: {
          'x-visuhive-internal': internalSecret,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ sessionToken }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new HttpError(502, 'upstream-error', '账号服务暂不可用，请稍后重试。');
    }

    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      throw new HttpError(401, 'not-logged-in', '请先登录。');
    }
    if (res.status === 503) {
      throw new HttpError(
        503,
        String(data?.code || 'data-key-unavailable'),
        String(data?.message || '账号数据密钥暂不可用，请稍后再试。'),
      );
    }
    if (!res.ok || data?.ok !== true) {
      throw new HttpError(502, 'upstream-error', '账号会话校验失败，请稍后重试。');
    }

    const accountId = String(data?.account?.id ?? '').trim();
    const accountName = String(data?.account?.name ?? '').trim();
    const accessToken = typeof data?.accessToken === 'string' ? data.accessToken : '';
    const accessExpiresAt = Number(data?.accessExpiresAt ?? 0);
    const keyId = String(data?.dataKey?.keyId ?? '').trim();
    const rawKeyB64 = typeof data?.dataKey?.key === 'string' ? data.dataKey.key : '';
    const keyBuf = rawKeyB64 ? Buffer.from(rawKeyB64, 'base64url') : Buffer.alloc(0);

    if (!accountId || !accessToken || !keyId || keyBuf.length !== 32) {
      throw new HttpError(502, 'upstream-error', '账号会话换钥返回格式异常。');
    }

    const nowMs = now();
    const expiresAt = Math.min(
      accessExpiresAt - SESSION_EXPIRY_SKEW_MS,
      nowMs + SESSION_CACHE_MAX_TTL_MS,
    );

    return {
      account: { id: accountId, name: accountName || accountId },
      loginId: data.loginId ? String(data.loginId) : null,
      accessToken,
      dataKey: { keyId, key: keyBuf },
      expiresAt,
    };
  }

  async function resolveAuth(sessionToken, { forceRefresh = false } = {}) {
    const cacheKey = sessionCacheKey(sessionToken);
    const nowMs = now();
    if (!forceRefresh) {
      const hit = sessionCache.get(cacheKey, nowMs);
      if (hit) return hit;
    } else {
      sessionCache.delete(cacheKey);
    }

    try {
      const fresh = await exchangeSession(sessionToken);
      sessionCache.set(cacheKey, fresh, now());
      return fresh;
    } catch (err) {
      sessionCache.delete(cacheKey);
      throw err;
    }
  }

  async function withVaultAuth(sessionToken, fn) {
    const cacheKey = sessionCacheKey(sessionToken);
    const auth = await resolveAuth(sessionToken, { forceRefresh: false });
    try {
      return await fn(auth);
    } catch (err) {
      if (!(err instanceof VaultHttpError) || err.status !== 401) {
        throw err;
      }
      // 下游 Vault 返回 401：立刻清除短期缓存并重新向 account 校验一次
      sessionCache.delete(cacheKey);
      const freshAuth = await resolveAuth(sessionToken, { forceRefresh: true });
      try {
        return await fn(freshAuth);
      } catch (again) {
        if (again instanceof VaultHttpError && again.status === 401) {
          sessionCache.delete(cacheKey);
          throw new HttpError(401, 'not-logged-in', '请先登录。');
        }
        throw again;
      }
    }
  }

  function cryptCtx(auth, itemKey) {
    return {
      dataKey: auth.dataKey.key,
      keyId: auth.dataKey.keyId,
      accountId: auth.account.id,
      itemKey,
    };
  }

  async function readManifestSafe(auth) {
    const raw = await vault.get(auth.accessToken, MANIFEST_KEY);
    if (raw.data == null) {
      return { exists: false, version: raw.version, deleted: raw.deleted, manifest: null };
    }
    const manifest = vault.unsealPayload(raw.data, cryptCtx(auth, MANIFEST_KEY));
    if (!isPlainObject(manifest)) {
      throw new VaultUnreadableError('清单格式异常。', 'corrupt');
    }
    return { exists: true, version: raw.version, manifest };
  }

  async function exchangeMcpKey(mcpKey) {
    let res;
    try {
      res = await fetchImpl(new URL('/api/account/internal/mcp/resolve', `${accountUrl}/`), {
        method: 'POST',
        headers: {
          'x-visuhive-internal': internalSecret,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ secret: mcpKey }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new HttpError(502, 'upstream-error', '账号服务暂不可用，请稍后重试。');
    }

    const data = await res.json().catch(() => null);
    if (res.status === 401) {
      throw new HttpError(401, 'bad-key', 'MCP 密钥无效、已过期或已撤销。');
    }
    if (res.status === 503) {
      throw new HttpError(
        503,
        String(data?.code || 'data-key-unavailable'),
        String(data?.message || '账号数据密钥暂不可用，请稍后再试。'),
      );
    }
    // 对齐 docs/mcp-contract.md 与 visuhive-mcp/src/auth.mjs：真实 /api/account/internal/mcp/resolve
    // 成功 200 响应不包含 ok:true，仅在 !res.ok 或显式 ok === false 或非对象时视为失败。
    if (!res.ok || !isPlainObject(data) || data.ok === false) {
      throw new HttpError(502, 'upstream-error', 'MCP 密钥校验失败，请稍后重试。');
    }

    const accountId = String(data?.account?.id ?? '').trim();
    const accountName = String(data?.account?.name ?? '').trim();
    const accessToken = typeof data?.accessToken === 'string' ? data.accessToken : '';
    const accessExpiresAt = parseExpiresAtMs(data?.accessExpiresAt);
    const keyId = String(data?.dataKey?.keyId ?? '').trim();
    const rawKeyB64 = typeof data?.dataKey?.key === 'string' ? data.dataKey.key : '';
    const keyBuf = rawKeyB64 ? Buffer.from(rawKeyB64, 'base64url') : Buffer.alloc(0);

    if (!accountId || !accessToken || !keyId || keyBuf.length !== 32) {
      throw new HttpError(502, 'upstream-error', '账号 MCP 换钥返回格式异常。');
    }

    const expiresAt = Number.isFinite(accessExpiresAt) && accessExpiresAt > 0
      ? accessExpiresAt - SESSION_EXPIRY_SKEW_MS
      : now() + SESSION_CACHE_MAX_TTL_MS;

    return {
      account: { id: accountId, name: accountName || accountId },
      keyId: data.keyId ? String(data.keyId) : '',
      keyName: data.keyName ? String(data.keyName) : '',
      keyTier: data.keyTier === 'internal' ? 'internal' : 'external',
      accessToken,
      dataKey: { keyId, key: keyBuf },
      expiresAt,
    };
  }

  async function resolveMcpAuth(mcpKey, { forceRefresh = false } = {}) {
    const cacheKey = sessionCacheKey(mcpKey);
    const nowMs = now();
    if (!forceRefresh) {
      const hit = mcpKeyCache.get(cacheKey, nowMs);
      if (hit) return hit;
    } else {
      mcpKeyCache.delete(cacheKey);
    }

    try {
      const fresh = await exchangeMcpKey(mcpKey);
      mcpKeyCache.set(cacheKey, fresh, now());
      return fresh;
    } catch (err) {
      mcpKeyCache.delete(cacheKey);
      throw err;
    }
  }

  async function withMcpVaultAuth(req, fn) {
    const mcpKey = extractBearerMcpKey(req);
    if (!mcpKey) {
      throw new HttpError(401, 'bad-key', '缺少或格式非法的 MCP Bearer 密钥。');
    }
    const cacheKey = sessionCacheKey(mcpKey);
    const auth = await resolveMcpAuth(mcpKey, { forceRefresh: false });
    try {
      return await fn(auth);
    } catch (err) {
      if (!(err instanceof VaultHttpError) || err.status !== 401) {
        throw err;
      }
      mcpKeyCache.delete(cacheKey);
      const freshAuth = await resolveMcpAuth(mcpKey, { forceRefresh: true });
      try {
        return await fn(freshAuth);
      } catch (again) {
        if (again instanceof VaultHttpError && again.status === 401) {
          mcpKeyCache.delete(cacheKey);
          throw new HttpError(401, 'bad-key', 'MCP 密钥已失效，请重新生成。');
        }
        throw again;
      }
    }
  }

  async function readFilesManifestSafe(auth) {
    const raw = await vault.get(auth.accessToken, FILES_MANIFEST_KEY);
    if (raw.data == null) {
      return { exists: false, version: raw.version, manifest: { version: 1, files: [] }, files: [] };
    }
    const manifest = vault.unsealPayload(raw.data, cryptCtx(auth, FILES_MANIFEST_KEY));
    if (!isPlainObject(manifest)) {
      throw new VaultUnreadableError('文件清单格式异常。', 'corrupt');
    }
    const files = getValidFileManifestItems(manifest);
    return { exists: true, version: raw.version, manifest, files };
  }

  async function updateFilesManifestWithRetry(auth, mutator, maxAttempts = 4) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const snap = await readFilesManifestSafe(auth);
      const outcome = mutator(snap.files, snap.manifest);
      if (outcome.skipWrite) {
        return { version: snap.version, ...outcome };
      }
      const nextPayload = {
        ...(isPlainObject(snap.manifest) ? snap.manifest : {}),
        version: snap.manifest?.version ?? 1,
        updatedAt: new Date(now()).toISOString(),
        files: outcome.nextFiles,
      };
      const sealed = vault.sealPayload(nextPayload, cryptCtx(auth, FILES_MANIFEST_KEY));
      try {
        const putRes = await vault.put(auth.accessToken, FILES_MANIFEST_KEY, snap.version, sealed);
        return { version: putRes.version, ...outcome };
      } catch (err) {
        if (err instanceof VaultConflictError && attempt < maxAttempts - 1) {
          continue;
        }
        throw err;
      }
    }
    throw new HttpError(409, 'conflict', '文件清单并发更新冲突，请重试。');
  }

  async function deleteBlobIgnore404(auth, blobId) {
    if (!blobId) return null;
    try {
      const r = await vault.deleteBlob(auth.accessToken, blobId);
      return r?.usage || null;
    } catch (err) {
      if (err instanceof VaultHttpError && err.status === 404) return null;
      throw err;
    }
  }

  function makeEmptyCache() {
    return {
      state: 'none',
      blobId: null,
      cachedSha256: null,
      cachedAt: null,
      lastAccessedAt: null,
    };
  }

  function computeExternalCacheUsageBytes(files) {
    let total = 0;
    for (const f of files) {
      if (f.backend !== 'visuhive' && f.cache?.state === 'resident' && f.cache?.blobId) {
        total += Number(f.size) || 0;
      }
    }
    return total;
  }

  function isCacheResidentAndValid(file) {
    return Boolean(
      file
      && file.backend !== 'visuhive'
      && file.cache?.state === 'resident'
      && typeof file.cache.blobId === 'string'
      && file.cache.blobId
      && file.cache.cachedSha256 === file.sha256,
    );
  }

  /**
   * 外部缓存池 LRU 淘汰：
   * - 仅淘汰 backend !== 'visuhive' 且 cache.state === 'resident' 的缓存块；
   * - 绝不触碰任何 backend === 'visuhive' 的主存 blobId 或任何 previewBlobId。
   */
  async function evictExternalCacheIfNeeded(
    auth,
    { neededBytes = 0, isCacheAdd = false, protectFileIds = new Set(), protectBlobIds = new Set() } = {},
  ) {
    const usage = await vault.getBlobUsage(auth.accessToken).catch(emptyBlobUsage);
    const vaultLimit = usage.limitBytes > 0 ? usage.limitBytes : maxAccountBlobBytes;
    const vaultSoftCap = Math.max(0, vaultLimit - primaryHeadroomBytes);

    let evictedBlobIds = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const snap = await readFilesManifestSafe(auth);
      const nextFiles = snap.files.map((f) => ({
        ...f,
        ...(f.cache ? { cache: { ...f.cache } } : {}),
      }));

      let totalCacheBytes = computeExternalCacheUsageBytes(nextFiles) + (isCacheAdd ? neededBytes : 0);
      let projectedVaultUsed = (Number(usage.usedBytes) || 0) + neededBytes;

      if (totalCacheBytes <= externalCacheBudgetBytes && projectedVaultUsed <= vaultSoftCap) {
        return { evictedBlobIds: [] };
      }

      const candidates = nextFiles
        .filter(
          (f) =>
            f.backend !== 'visuhive'
            && f.cache?.state === 'resident'
            && f.cache?.blobId
            && !protectFileIds.has(f.id)
            && !protectBlobIds.has(f.cache.blobId),
        )
        .sort((a, b) => {
          const ta = Date.parse(a.cache?.lastAccessedAt || a.cache?.cachedAt || a.updatedAt || '') || 0;
          const tb = Date.parse(b.cache?.lastAccessedAt || b.cache?.cachedAt || b.updatedAt || '') || 0;
          if (ta !== tb) return ta - tb;
          return a.id.localeCompare(b.id);
        });

      const pickedBlobIds = [];
      const pickedFileIds = [];
      for (const victim of candidates) {
        if (totalCacheBytes <= externalCacheBudgetBytes && projectedVaultUsed <= vaultSoftCap) break;
        const oldBlobId = victim.cache.blobId;
        victim.cache = makeEmptyCache();
        totalCacheBytes = Math.max(0, totalCacheBytes - (Number(victim.size) || 0));
        projectedVaultUsed = Math.max(0, projectedVaultUsed - (Number(victim.size) || 0));
        if (oldBlobId) pickedBlobIds.push(oldBlobId);
        pickedFileIds.push(victim.id);
      }

      if (pickedBlobIds.length === 0) {
        return { evictedBlobIds: [] };
      }

      const nextPayload = {
        ...(isPlainObject(snap.manifest) ? snap.manifest : {}),
        version: Math.max(2, Number(snap.manifest?.version) || 2),
        updatedAt: new Date(now()).toISOString(),
        files: nextFiles,
      };
      const sealed = vault.sealPayload(nextPayload, cryptCtx(auth, FILES_MANIFEST_KEY));
      try {
        await vault.put(auth.accessToken, FILES_MANIFEST_KEY, snap.version, sealed);
        evictedBlobIds = pickedBlobIds;
        for (const fid of pickedFileIds) {
          cacheTouchTimestamps.delete(`${auth.account.id}:${fid}`);
        }
        break;
      } catch (err) {
        if (err instanceof VaultConflictError && attempt < 3) continue;
        throw err;
      }
    }

    for (const blobId of evictedBlobIds) {
      await deleteBlobIgnore404(auth, blobId);
    }
    return { evictedBlobIds };
  }

  /** 异步最佳努力刷新外部缓存文件的 lastAccessedAt（60 秒防抖 + 容量上限回收，不阻塞下载流）。 */
  function touchExternalCacheAccessBestEffort(runWithAuth, accountId, fileId) {
    const key = `${accountId}:${fileId}`;
    const nowMs = now();
    const prev = cacheTouchTimestamps.get(key);
    if (prev !== undefined && nowMs - prev < CACHE_TOUCH_DEBOUNCE_MS) return;
    if (prev !== undefined) {
      cacheTouchTimestamps.delete(key);
    }
    pruneCacheTouchTimestamps(nowMs);
    cacheTouchTimestamps.set(key, nowMs);
    const nowIso = new Date(nowMs).toISOString();
    void runWithAuth((auth) =>
      updateFilesManifestWithRetry(auth, (files) => {
        const idx = files.findIndex((f) => f.id === fileId);
        if (idx < 0) return { skipWrite: true, nextFiles: files };
        const cur = files[idx];
        if (!isCacheResidentAndValid(cur)) return { skipWrite: true, nextFiles: files };
        const nextFiles = files.map((f) => ({ ...f }));
        nextFiles[idx] = {
          ...cur,
          cache: { ...cur.cache, lastAccessedAt: nowIso },
        };
        return { nextFiles };
      }, 2),
    ).catch(() => {});
  }

  /**
   * 为 neco-linux 外部文件解析可读取的 Vault 加密块 ID：
   * - 命中有效缓存直接返回（neco-drive 离线也可用）；
   * - 未命中时若在线则单飞合并触发 push_to_vault 回填缓存并落盘 files.json；
   * - 每个 Vault 阶段独立通过 runWithAuth 执行，避免跨最长 180 秒的 neco-drive 传输复用过期短期 token。
   */
  async function ensureExternalFileCacheBlobId(runWithAuth, accountId, file) {
    if (isCacheResidentAndValid(file)) {
      touchExternalCacheAccessBestEffort(runWithAuth, accountId, file.id);
      return file.cache.blobId;
    }
    if (file.size > maxFileBytes) {
      throw new HttpError(
        413,
        'blob-too-large',
        `该文件超过云端缓存单文件上限（${maxFileBytes} 字节），超大归档仅支持本机快路径直读。`,
        { error: 'blob-too-large' },
      );
    }
    requireNecoDriveOnline(
      accountId,
      '该文件存储在 neco-linux 且当前未缓存，宿主机离线暂时无法拉取。',
    );

    const state = getNecoDriveState(accountId);
    const fillKey = `${file.id}:${file.sha256}`;
    const inflight = state.inflightCacheFills.get(fillKey);
    if (inflight) {
      return inflight;
    }

    const fillPromise = (async () => {
      await runWithAuth((auth) =>
        evictExternalCacheIfNeeded(auth, {
          neededBytes: file.size,
          isCacheAdd: true,
          protectFileIds: new Set([file.id]),
        }),
      );

      const cacheBlobId = `blob_${randomBytes(16).toString('hex')}`;
      const chunkCount = computeChunkCount(file.size);
      const upload = await runWithAuth((auth) =>
        vault.initBlobUpload(auth.accessToken, {
          blobId: cacheBlobId,
          totalPlainBytes: file.size,
          chunkCount,
        }),
      );

      const abortUploadFresh = () =>
        runWithAuth((auth) => vault.abortBlobUpload(auth.accessToken, upload.uploadId)).catch(() => {});

      try {
        await dispatchPushToVault(accountId, {
          fileId: file.id,
          sourceRef: file.sourceRef,
          size: file.size,
          sha256: file.sha256,
          chunkCount,
          uploadId: upload.uploadId,
          blobId: cacheBlobId,
          onTimeoutCleanup: abortUploadFresh,
        }).promise;
      } catch (err) {
        await abortUploadFresh();
        throw err;
      }

      const nowIso = new Date(now()).toISOString();
      let updated;
      try {
        updated = await runWithAuth((auth) =>
          updateFilesManifestWithRetry(auth, (files) => {
            const idx = files.findIndex((f) => f.id === file.id);
            if (idx < 0) {
              throw new HttpError(404, 'not-found', '找不到该文件。');
            }
            const cur = files[idx];
            if (cur.backend !== 'neco-linux' || cur.sha256 !== file.sha256) {
              if (cur.backend === 'visuhive' && cur.sha256 === file.sha256 && cur.blobId) {
                return {
                  skipWrite: true,
                  stale: true,
                  resolvedBlobId: cur.blobId,
                  oldCacheBlobId: null,
                  nextFiles: files,
                };
              }
              throw new HttpError(409, 'conflict', '文件在缓存回填期间已被更新或移动，请重试。', {
                error: 'conflict',
              });
            }
            const oldCacheBlobId = cur.cache?.blobId && cur.cache.blobId !== cacheBlobId
              ? cur.cache.blobId
              : null;
            const nextFiles = files.map((f) => ({ ...f }));
            nextFiles[idx] = {
              ...cur,
              cache: {
                state: 'resident',
                blobId: cacheBlobId,
                cachedSha256: file.sha256,
                cachedAt: nowIso,
                lastAccessedAt: nowIso,
              },
            };
            return {
              nextFiles,
              stale: false,
              resolvedBlobId: cacheBlobId,
              oldCacheBlobId,
            };
          }),
        );
      } catch (err) {
        await runWithAuth((auth) => deleteBlobIgnore404(auth, cacheBlobId)).catch(() => {});
        throw err;
      }

      if (updated.stale) {
        await runWithAuth((auth) => deleteBlobIgnore404(auth, cacheBlobId)).catch(() => {});
        return updated.resolvedBlobId;
      }

      if (updated.oldCacheBlobId) {
        await runWithAuth((auth) => deleteBlobIgnore404(auth, updated.oldCacheBlobId)).catch(() => {});
      }
      await runWithAuth((auth) =>
        evictExternalCacheIfNeeded(auth, {
          protectFileIds: new Set([file.id]),
          protectBlobIds: new Set([cacheBlobId]),
        }),
      ).catch(() => {});

      return cacheBlobId;
    })().finally(() => {
      state.inflightCacheFills.delete(fillKey);
    });

    state.inflightCacheFills.set(fillKey, fillPromise);
    return fillPromise;
  }

  async function resolveReadableBlobId(runWithAuth, accountId, file, { usePreview = false } = {}) {
    if (usePreview) {
      if (!file.previewBlobId) {
        throw new HttpError(404, 'no-preview', '该文件没有可用的在线预览件。');
      }
      return file.previewBlobId;
    }
    if (file.backend === 'visuhive') {
      if (!file.blobId) {
        throw new HttpError(404, 'not-found', '该文件缺少云端密文块。');
      }
      return file.blobId;
    }
    if (file.backend === 'neco-linux') {
      return ensureExternalFileCacheBlobId(runWithAuth, accountId, file);
    }
    throw new HttpError(501, 'unsupported-backend', `暂不支持在线读取后端「${file.backend}」的文件。`, {
      error: 'unsupported-backend',
    });
  }

  /**
   * 外部 MCP 密钥访问 access='secret' 云盘文件时的 5 分钟审批票据守卫；
   * 内部 MCP 密钥（auth.keyTier === 'internal'）免票据直接放行。
   */
  async function ensureMcpSecretFileAccess(auth, file, grant) {
    if (file.assistantLocks?.length) {
      if (assistantService.allowsLockedAttachment(auth, file.id, grant)) return;
      throw new HttpError(404, 'not-found', '找不到该文件。');
    }
    if (file.access !== 'secret') return;
    if (auth.keyTier === 'internal') return;

    const keyId = typeof auth.keyId === 'string' ? auth.keyId.trim() : '';
    if (!keyId) {
      throw new HttpError(
        403,
        'secret-access-required',
        '当前外部 MCP 密钥缺少独立密钥标识，无法访问保密文件。',
        { error: 'secret-access-required', fileId: file.id },
      );
    }

    const store = makeBffSecretAccessStore(auth);
    const nowMs = now();
    const { ledger } = await loadSecretAccessLedger(store, nowMs);
    const active = findActiveSecretTicket(ledger, file.id, keyId, nowMs);
    if (active) return;

    const reqRes = await requestSecretRead(
      store,
      {
        itemId: file.id,
        itemTitle: file.title || file.fileName,
        itemKind: 'file',
        keyId,
        keyName: auth.keyName || '',
      },
      { now },
    );
    if (reqRes?.activeTicket) return;

    throw new HttpError(
      403,
      'secret-access-required',
      `「${file.title || file.fileName}」是保密文件，已向 AI Desk 网页端发送 5 分钟临时只读授权申请，请主人批准后重试。`,
      { error: 'secret-access-required', fileId: file.id, requestId: reqRes?.record?.id || null },
    );
  }

  async function readMemoryManifestSafe(auth) {
    const raw = await vault.get(auth.accessToken, MEMORY_MANIFEST_KEY);
    if (raw.data == null) {
      return {
        exists: false,
        version: raw.version,
        manifest: { version: 1, entries: [] },
        entries: [],
      };
    }
    const manifest = vault.unsealPayload(raw.data, cryptCtx(auth, MEMORY_MANIFEST_KEY));
    if (!isPlainObject(manifest)) {
      throw new VaultUnreadableError('记忆清单格式异常。', 'corrupt');
    }
    const entries = sortMemoryManifestItems(getValidMemoryManifestItems(manifest));
    return { exists: true, version: raw.version, manifest, entries };
  }

  async function updateMemoryManifestWithRetry(auth, mutator, maxAttempts = 4) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const snap = await readMemoryManifestSafe(auth);
      const outcome = mutator(snap.entries, snap.manifest);
      const nextPayload = {
        version: Number(snap.manifest?.version) || 1,
        updatedAt: outcome.updatedAt || new Date(now()).toISOString(),
        entries: sortMemoryManifestItems(outcome.nextEntries),
      };
      const sealed = vault.sealPayload(nextPayload, cryptCtx(auth, MEMORY_MANIFEST_KEY));
      try {
        const putRes = await vault.put(auth.accessToken, MEMORY_MANIFEST_KEY, snap.version, sealed);
        return { version: putRes.version, ...outcome };
      } catch (err) {
        if (err instanceof VaultConflictError && attempt < maxAttempts - 1) {
          continue;
        }
        throw err;
      }
    }
    throw new HttpError(409, 'conflict', '记忆清单并发更新冲突，请重试。');
  }

  async function handleListMemories(req, res) {
    const sessionToken = requireSessionToken(req);
    const result = await withVaultAuth(sessionToken, async (auth) => {
      const snap = await readMemoryManifestSafe(auth);
      return {
        ok: true,
        memories: snap.entries,
      };
    });
    sendJson(res, 200, result);
  }

  async function handleGetMemory(req, res, rawMemoryId) {
    const sessionToken = requireSessionToken(req);
    const memoryId = decodeMemoryIdParam(rawMemoryId);

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const manifestSnap = await readMemoryManifestSafe(auth);
      const entry = manifestSnap.entries.find((e) => e.id === memoryId);
      if (!entry) {
        throw new HttpError(404, 'not-found', '找不到该记忆。');
      }

      const rawItem = await vault.get(auth.accessToken, memoryId);
      const decrypted = rawItem.data == null
        ? null
        : vault.unsealPayload(rawItem.data, cryptCtx(auth, memoryId));
      const memory = normalizeMemoryItemPayload(decrypted, entry);
      return {
        ok: true,
        memory,
        version: rawItem.version,
      };
    });

    sendJson(res, 200, result);
  }

  async function handleCreateMemory(req, res) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, MAX_PUT_BODY_BYTES);
    const fields = validateMemoryBodyFields(body, { requireTitle: true });

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const initSnap = await readMemoryManifestSafe(auth);
      const existingIds = new Set(initSnap.entries.map((e) => e.id));
      const memoryId = generateNewMemoryId(existingIds);
      const nowIso = new Date(now()).toISOString();

      const payload = {
        id: memoryId,
        title: fields.title,
        category: fields.category ?? normalizeMemoryCategory(undefined),
        tags: fields.tags ?? [],
        summary: fields.summary ?? '',
        pinned: fields.pinned ?? false,
        createdAt: nowIso,
        updatedAt: nowIso,
        content: fields.content ?? '',
      };

      const sealedItem = vault.sealPayload(payload, cryptCtx(auth, memoryId));
      const putRes = await vault.put(auth.accessToken, memoryId, 0, sealedItem);

      try {
        await updateMemoryManifestWithRetry(auth, (entries) => ({
          nextEntries: [...entries.filter((e) => e.id !== memoryId), toMemoryManifestEntry(payload)],
          updatedAt: nowIso,
        }));
      } catch (err) {
        await vault.delete(auth.accessToken, memoryId).catch(() => {});
        throw err;
      }

      return {
        ok: true,
        memory: payload,
        version: putRes.version,
      };
    });

    sendJson(res, 201, result);
  }

  async function handlePutMemory(req, res, rawMemoryId) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const memoryId = decodeMemoryIdParam(rawMemoryId);
    const body = await readJsonBodyWithLimit(req, MAX_PUT_BODY_BYTES);
    const fields = validateMemoryBodyFields(body, { requireTitle: false });

    let baseVersion;
    if (body.baseVersion !== undefined) {
      if (!Number.isSafeInteger(body.baseVersion) || body.baseVersion < 0) {
        throw new HttpError(400, 'bad-base-version', 'baseVersion 必须是非负整数。');
      }
      baseVersion = body.baseVersion;
    }

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const manifestSnap = await readMemoryManifestSafe(auth);
      const existingMeta = manifestSnap.entries.find((e) => e.id === memoryId);
      if (!existingMeta) {
        throw new HttpError(404, 'not-found', '找不到该记忆。');
      }

      const rawCurrent = await vault.get(auth.accessToken, memoryId);
      if (baseVersion !== undefined && rawCurrent.version !== baseVersion) {
        throw new VaultConflictError(
          rawCurrent.version,
          '该记忆刚在其他设备或 AI 对话中更新，请先复制草稿并刷新后再试。',
        );
      }

      const decrypted = rawCurrent.data == null
        ? null
        : vault.unsealPayload(rawCurrent.data, cryptCtx(auth, memoryId));
      const current = normalizeMemoryItemPayload(decrypted, existingMeta);
      const nowIso = new Date(now()).toISOString();

      const updatedPayload = {
        id: memoryId,
        title: fields.title !== undefined ? fields.title : current.title,
        category: fields.category !== undefined ? fields.category : current.category,
        tags: fields.tags !== undefined ? fields.tags : current.tags,
        summary: fields.summary !== undefined ? fields.summary : current.summary,
        pinned: fields.pinned !== undefined ? fields.pinned : current.pinned,
        createdAt: current.createdAt || nowIso,
        updatedAt: nowIso,
        content: fields.content !== undefined ? fields.content : current.content,
      };
      assertMemoryContentBytes(updatedPayload.content);

      const effectiveBaseVersion = baseVersion !== undefined ? baseVersion : rawCurrent.version;
      const sealedItem = vault.sealPayload(updatedPayload, cryptCtx(auth, memoryId));
      const putRes = await vault.put(auth.accessToken, memoryId, effectiveBaseVersion, sealedItem);

      await updateMemoryManifestWithRetry(auth, (entries) => {
        const idx = entries.findIndex((e) => e.id === memoryId);
        if (idx < 0) {
          throw new HttpError(404, 'not-found', '找不到该记忆。');
        }
        const nextEntries = [...entries];
        nextEntries[idx] = toMemoryManifestEntry(updatedPayload);
        return { nextEntries, updatedAt: nowIso };
      });

      return {
        ok: true,
        memory: updatedPayload,
        version: putRes.version,
      };
    });

    sendJson(res, 200, result);
  }

  async function handleDeleteMemory(req, res, rawMemoryId) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: false });
    const memoryId = decodeMemoryIdParam(rawMemoryId);

    const result = await withVaultAuth(sessionToken, async (auth) => {
      await updateMemoryManifestWithRetry(auth, (entries) => {
        const exists = entries.some((e) => e.id === memoryId);
        if (!exists) {
          throw new HttpError(404, 'not-found', '找不到该记忆。');
        }
        return {
          nextEntries: entries.filter((e) => e.id !== memoryId),
        };
      });

      await vault.delete(auth.accessToken, memoryId);

      return {
        ok: true,
        deleted: true,
        id: memoryId,
      };
    });

    sendJson(res, 200, result);
  }

  function requireSessionToken(req) {
    const sessionToken = extractSessionToken(req);
    if (!sessionToken) {
      throw new HttpError(401, 'not-logged-in', '请先登录。');
    }
    return sessionToken;
  }

  function enforceWriteProtectionHeaders(req, { requireJsonContentType = true } = {}) {
    const origin = typeof req.headers.origin === 'string'
      ? req.headers.origin.trim().replace(/\/+$/, '')
      : '';
    if (!origin || !allowedOrigins.has(origin)) {
      throw new HttpError(403, 'bad-origin', '不允许的请求来源。');
    }

    const fetchSite = req.headers['sec-fetch-site'];
    if (fetchSite !== undefined && String(fetchSite).trim() !== 'same-origin') {
      throw new HttpError(403, 'bad-fetch-site', '不允许的跨站写入请求。');
    }

    if (requireJsonContentType) {
      const contentType = String(req.headers['content-type'] || '');
      if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
        throw new HttpError(415, 'bad-content-type', '写入请求必须使用 application/json。');
      }
    }
  }

  function requireSessionAndCsrf(req, { requireJsonContentType = true } = {}) {
    enforceWriteProtectionHeaders(req, { requireJsonContentType });
    const sessionToken = requireSessionToken(req);
    const csrfHeader = typeof req.headers['x-csrf-token'] === 'string'
      ? req.headers['x-csrf-token'].trim()
      : '';
    if (!verifyCsrfToken(csrfSecret, sessionToken, csrfHeader)) {
      throw new HttpError(403, 'bad-csrf', '安全校验失败，请刷新页面后重试。');
    }
    return sessionToken;
  }

  async function handleBootstrap(req, res) {
    const sessionToken = requireSessionToken(req);
    const csrfToken = createCsrfToken(csrfSecret, sessionToken);

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const listing = await vault.list(auth.accessToken);
      const manifestEntry = listing.items.find((i) => i.key === MANIFEST_KEY);
      if (manifestEntry && manifestEntry.deleted) {
        return {
          ok: true,
          account: auth.account,
          csrfToken,
          head: 0,
          updateTime: null,
          groups: [],
          items: [],
        };
      }

      const manifestRes = await readManifestSafe(auth);
      if (!manifestRes.exists || !manifestRes.manifest) {
        return {
          ok: true,
          account: auth.account,
          csrfToken,
          head: 0,
          updateTime: null,
          groups: [],
          items: [],
        };
      }

      const { groups, items } = buildManifestItemsAndGroups(manifestRes.manifest, listing.items);
      const head = listing.head > 0 ? listing.head : manifestRes.version;
      return {
        ok: true,
        account: auth.account,
        csrfToken,
        head,
        updateTime: manifestRes.manifest.update_time ?? null,
        groups,
        items,
      };
    });

    sendJson(res, 200, result);
  }

  async function handleManifest(req, res, urlObj) {
    const sessionToken = requireSessionToken(req);
    const rawIfHead = urlObj.searchParams.get('ifHead');
    let ifHead = null;
    if (rawIfHead !== null && rawIfHead !== '') {
      if (!/^\d+$/.test(rawIfHead)) {
        throw new HttpError(400, 'bad-if-head', 'ifHead 必须是非负整数。');
      }
      ifHead = Number(rawIfHead);
    }

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const listing = await vault.list(auth.accessToken, ifHead);
      if (ifHead !== null && (!listing.changed || listing.head === ifHead)) {
        return {
          ok: true,
          changed: false,
          head: listing.head,
        };
      }

      const manifestEntry = listing.items.find((i) => i.key === MANIFEST_KEY);
      if (manifestEntry && manifestEntry.deleted) {
        return {
          ok: true,
          changed: true,
          head: 0,
          updateTime: null,
          groups: [],
          items: [],
        };
      }

      const manifestRes = await readManifestSafe(auth);
      if (!manifestRes.exists || !manifestRes.manifest) {
        return {
          ok: true,
          changed: true,
          head: 0,
          updateTime: null,
          groups: [],
          items: [],
        };
      }

      const { groups, items } = buildManifestItemsAndGroups(manifestRes.manifest, listing.items);
      const head = listing.head > 0 ? listing.head : manifestRes.version;
      return {
        ok: true,
        changed: true,
        head,
        updateTime: manifestRes.manifest.update_time ?? null,
        groups,
        items,
      };
    });

    sendJson(res, 200, result);
  }

  async function handleGetItem(req, res, rawItemId) {
    const sessionToken = requireSessionToken(req);
    const itemId = decodeItemIdParam(rawItemId);

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const listing = await vault.list(auth.accessToken);
      const manifestRes = await readManifestSafe(auth);
      if (!manifestRes.exists || !manifestRes.manifest) {
        throw new HttpError(404, 'not-found', '找不到这一项内容。');
      }

      const { items, metaMap } = buildManifestItemsAndGroups(manifestRes.manifest, listing.items);
      const itemMeta = items.find((i) => i.id === itemId);
      if (!itemMeta) {
        throw new HttpError(404, 'not-found', '找不到这一项内容。');
      }

      const rawItem = await vault.get(auth.accessToken, itemId);
      let payload;
      if (rawItem.data == null) {
        payload = defaultEmptyPayloadForKind(itemMeta.kind);
      } else {
        const decrypted = vault.unsealPayload(rawItem.data, cryptCtx(auth, itemId));
        payload = itemMeta.kind === 'doc'
          ? normalizeDocPayload(decrypted)
          : normalizeTablePayload(decrypted);
      }

      const listingMeta = metaMap.get(itemId);
      const head = rawItem.head ?? (listing.head > 0 ? listing.head : manifestRes.version);
      return {
        ok: true,
        head,
        item: {
          id: itemMeta.id,
          title: itemMeta.title,
          kind: itemMeta.kind,
          group: itemMeta.group,
          groupTitle: itemMeta.groupTitle,
          access: itemMeta.access,
          archived: itemMeta.archived,
          archivedAt: itemMeta.archivedAt,
          version: rawItem.version,
          updatedAt: rawItem.updatedAt ?? listingMeta?.updatedAt ?? null,
          writer: rawItem.writer ?? listingMeta?.writer ?? null,
          payload,
        },
      };
    });

    sendJson(res, 200, result);
  }

  async function handlePutItem(req, res, rawItemId) {
    enforceWriteProtectionHeaders(req);
    const sessionToken = requireSessionToken(req);

    const csrfHeader = typeof req.headers['x-csrf-token'] === 'string'
      ? req.headers['x-csrf-token'].trim()
      : '';
    if (!verifyCsrfToken(csrfSecret, sessionToken, csrfHeader)) {
      throw new HttpError(403, 'bad-csrf', '安全校验失败，请刷新页面后重试。');
    }

    const itemId = decodeItemIdParam(rawItemId);
    const body = await readJsonBodyWithLimit(req, MAX_PUT_BODY_BYTES);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }

    const baseVersion = body.baseVersion;
    if (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion) || baseVersion < 0) {
      throw new HttpError(400, 'bad-version', 'baseVersion 必须是非负整数。');
    }

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const manifestRes = await readManifestSafe(auth);
      if (!manifestRes.exists || !manifestRes.manifest) {
        throw new HttpError(404, 'not-found', '找不到这一项内容。');
      }

      const { items } = buildManifestItemsAndGroups(manifestRes.manifest, []);
      const itemMeta = items.find((i) => i.id === itemId);
      if (!itemMeta) {
        throw new HttpError(404, 'not-found', '找不到这一项内容。');
      }

      const cleanPayload = validateAndSanitizePutPayload(itemMeta.kind, body.payload);
      let explicitSummary = '';
      if (body.summary !== undefined && body.summary !== null) {
        if (typeof body.summary !== 'string') {
          throw new HttpError(400, 'bad-summary', 'summary 必须是字符串。');
        }
        explicitSummary = sanitizeSummary(body.summary);
      }

      // 保留原条目明文中的额外顶层键（对齐 mcp/notebook-tools.mjs 写表做法），并记录写入前快照供历史摘要对比
      let payloadToSeal = cleanPayload;
      let prevPayload = null;
      if (baseVersion > 0) {
        try {
          const currentRaw = await vault.get(auth.accessToken, itemId);
          if (currentRaw.data != null && currentRaw.version === baseVersion) {
            const currentPlain = vault.unsealPayload(currentRaw.data, cryptCtx(auth, itemId));
            if (isPlainObject(currentPlain)) {
              prevPayload = itemMeta.kind === 'doc'
                ? normalizeDocPayload(currentPlain)
                : normalizeTablePayload(currentPlain);
              payloadToSeal = { ...currentPlain, ...cleanPayload };
            }
          }
        } catch (err) {
          if (err instanceof VaultHttpError && err.status === 401) throw err;
          // 读取附加字段失败时不阻断正常版本校验与写入
        }
      }

      const sealed = vault.sealPayload(payloadToSeal, cryptCtx(auth, itemId));
      // 重要：修改既有条目内容仅 PUT /api/vault/items/<id>，严禁改写 notebook.json 及其 update_time
      const putRes = await vault.put(auth.accessToken, itemId, baseVersion, sealed);

      const effectiveUpdatedAt = putRes.updatedAt ?? now();
      const effectiveWriter = putRes.writer ?? {
        kind: 'notebook',
        ...(auth.loginId ? { loginId: auth.loginId } : {}),
        name: 'AI Desk Web',
      };

      // 同步追加写入加密增量历史账本 hist_<id>（绝不阻断已成功的主条目写入）
      await recordHistoryWrite(makeBffHistoryStore(auth), {
        itemId,
        kind: itemMeta.kind,
        newVersion: putRes.version,
        payload: cleanPayload,
        prevVersion: baseVersion,
        prevPayload,
        updatedAt: effectiveUpdatedAt,
        writer: effectiveWriter,
        summary: explicitSummary,
      }).catch(() => {});

      let head = putRes.head;
      if (head === null || head === undefined) {
        try {
          const latestList = await vault.list(auth.accessToken);
          head = latestList.head;
        } catch {
          head = putRes.version;
        }
      }

      return {
        ok: true,
        head,
        item: {
          id: itemMeta.id,
          title: itemMeta.title,
          kind: itemMeta.kind,
          group: itemMeta.group,
          groupTitle: itemMeta.groupTitle,
          access: itemMeta.access,
          archived: itemMeta.archived,
          archivedAt: itemMeta.archivedAt,
          version: putRes.version,
          updatedAt: effectiveUpdatedAt,
          writer: effectiveWriter,
          payload: cleanPayload,
        },
      };
    });

    sendJson(res, 200, result);
  }

  function makeBffHistoryStore(auth) {
    return {
      async read(key) {
        const raw = await vault.get(auth.accessToken, key);
        if (raw.data == null) {
          return { version: raw.version, exists: false, payload: null };
        }
        return {
          version: raw.version,
          exists: true,
          payload: vault.unsealPayload(raw.data, cryptCtx(auth, key)),
        };
      },
      async write(key, baseVersion, payload) {
        const sealed = vault.sealPayload(payload, cryptCtx(auth, key));
        return vault.put(auth.accessToken, key, baseVersion, sealed);
      },
      async versions(key) {
        return vault.listVersions(auth.accessToken, key);
      },
      async version(key, n) {
        const raw = await vault.getVersion(auth.accessToken, key, n);
        if (!raw) return null;
        if (raw.deleted || raw.data == null) {
          return {
            version: raw.version,
            updatedAt: raw.updatedAt,
            deleted: Boolean(raw.deleted),
            writer: raw.writer,
            payload: null,
          };
        }
        return {
          version: raw.version,
          updatedAt: raw.updatedAt,
          deleted: false,
          writer: raw.writer,
          payload: vault.unsealPayload(raw.data, cryptCtx(auth, key)),
        };
      },
      isConflict: (err) => err instanceof VaultConflictError,
    };
  }

  function makeBffSecretAccessStore(auth) {
    return {
      async read(key) {
        const raw = await vault.get(auth.accessToken, key);
        if (raw.data == null) {
          return { version: raw.version, exists: false, payload: null };
        }
        return {
          version: raw.version,
          exists: true,
          payload: vault.unsealPayload(raw.data, cryptCtx(auth, key)),
        };
      },
      async write(key, baseVersion, payload) {
        const sealed = vault.sealPayload(payload, cryptCtx(auth, key));
        return vault.put(auth.accessToken, key, baseVersion, sealed);
      },
      isConflict: (err) => err instanceof VaultConflictError,
    };
  }

  async function handleGetSecretAccess(req, res) {
    const sessionToken = requireSessionToken(req);
    const result = await withVaultAuth(sessionToken, async (auth) => {
      const nowMs = now();
      const { ledger } = await loadSecretAccessLedger(makeBffSecretAccessStore(auth), nowMs);
      const snapshot = getVisibleSecretAccessSnapshot(ledger, nowMs);
      return {
        ok: true,
        ...snapshot,
      };
    });
    sendJson(res, 200, result);
  }

  async function handleSecretAccessAction(req, res, rawRequestId, action) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: false });
    const requestId = decodeItemIdParam(rawRequestId);

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const store = makeBffSecretAccessStore(auth);
      let outcome;
      if (action === 'approve') {
        outcome = await approveSecretAccessRequest(store, requestId, { now });
      } else if (action === 'reject') {
        outcome = await rejectSecretAccessRequest(store, requestId, { now });
      } else {
        outcome = await revokeSecretAccessTicket(store, requestId, { now });
      }
      if (!outcome.found) {
        throw new HttpError(404, 'not-found', '找不到该保密读取申请记录。');
      }
      if (outcome.invalidState) {
        throw new HttpError(409, 'invalid-state', '该保密读取记录当前状态已变更，请刷新后重试。');
      }
      return {
        ok: true,
        record: outcome.record,
        ...outcome.snapshot,
      };
    });

    sendJson(res, 200, result);
  }

  function formatHistoryWho(writer) {
    if (!writer || typeof writer !== 'object') return '未记录';
    const name = typeof writer.name === 'string' ? writer.name.trim() : '';
    if (writer.kind === 'mcp') return name ? `在线 MCP · ${name}` : '在线 MCP';
    if (writer.kind === 'notebook') return name || '桌面/网页客户端';
    return name || '未记录';
  }

  async function requireManifestItemMeta(auth, itemId) {
    const manifestRes = await readManifestSafe(auth);
    if (!manifestRes.exists || !manifestRes.manifest) {
      throw new HttpError(404, 'not-found', '找不到这一项内容。');
    }
    const { items } = buildManifestItemsAndGroups(manifestRes.manifest, []);
    const itemMeta = items.find((i) => i.id === itemId);
    if (!itemMeta) {
      throw new HttpError(404, 'not-found', '找不到这一项内容。');
    }
    return itemMeta;
  }

  async function handleGetItemHistory(req, res, rawItemId, urlObj) {
    const sessionToken = requireSessionToken(req);
    const itemId = decodeItemIdParam(rawItemId);
    const rawLimit = urlObj.searchParams.get('limit');
    let limit = 100;
    if (rawLimit !== null && rawLimit !== '') {
      if (!/^\d+$/.test(rawLimit)) {
        throw new HttpError(400, 'bad-limit', 'limit 必须是正整数。');
      }
      limit = Math.max(1, Math.min(300, Number(rawLimit)));
    }

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const itemMeta = await requireManifestItemMeta(auth, itemId);
      const { versions } = await listMergedHistory(makeBffHistoryStore(auth), itemId, itemMeta.kind);
      return {
        ok: true,
        id: itemId,
        kind: itemMeta.kind,
        title: itemMeta.title,
        total: versions.length,
        versions: versions.slice(0, limit).map((v) => ({
          version: v.version,
          updatedAt: v.updatedAt,
          writer: v.writer,
          who: formatHistoryWho(v.writer),
          summary: v.summary,
          deleted: v.deleted,
          source: v.source,
        })),
      };
    });

    sendJson(res, 200, result);
  }

  async function handleGetItemVersion(req, res, rawItemId, rawVersion) {
    const sessionToken = requireSessionToken(req);
    const itemId = decodeItemIdParam(rawItemId);
    if (!/^\d+$/.test(String(rawVersion || '')) || Number(rawVersion) < 1) {
      throw new HttpError(400, 'bad-version', '版本号必须是正整数。');
    }
    const versionNum = Number(rawVersion);

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const itemMeta = await requireManifestItemMeta(auth, itemId);
      const resolved = await resolveVersionPayload(makeBffHistoryStore(auth), itemId, itemMeta.kind, versionNum);
      if (!resolved) {
        throw new HttpError(404, 'no-version', `找不到第 ${versionNum} 版。`);
      }
      if (resolved.kindMismatch) {
        throw new HttpError(422, 'bad-version-payload', `第 ${versionNum} 版的数据格式与当前条目类型不匹配。`);
      }
      return {
        ok: true,
        id: itemId,
        kind: itemMeta.kind,
        version: resolved.version,
        updatedAt: resolved.updatedAt,
        writer: resolved.writer,
        who: formatHistoryWho(resolved.writer),
        summary: resolved.summary,
        deleted: resolved.deleted,
        source: resolved.source,
        payload: resolved.payload,
      };
    });

    sendJson(res, 200, result);
  }

  async function handleGetItemDiff(req, res, rawItemId, urlObj) {
    const sessionToken = requireSessionToken(req);
    const itemId = decodeItemIdParam(rawItemId);
    const rawFrom = urlObj.searchParams.get('from');
    const rawTo = urlObj.searchParams.get('to');
    const rawContext = urlObj.searchParams.get('context');

    if (!rawFrom || !/^\d+$/.test(rawFrom) || Number(rawFrom) < 1) {
      throw new HttpError(400, 'bad-version', '参数 from 必须是正整数版本号。');
    }
    const fromVersion = Number(rawFrom);
    let toVersionArg = null;
    if (rawTo !== null && rawTo !== '') {
      if (!/^\d+$/.test(rawTo) || Number(rawTo) < 1) {
        throw new HttpError(400, 'bad-version', '参数 to 必须是正整数版本号。');
      }
      toVersionArg = Number(rawTo);
    }
    let contextLines = 3;
    if (rawContext !== null && rawContext !== '') {
      if (!/^\d+$/.test(rawContext)) {
        throw new HttpError(400, 'bad-context', '参数 context 必须是非负整数。');
      }
      contextLines = Math.max(0, Math.min(20, Number(rawContext)));
    }

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const itemMeta = await requireManifestItemMeta(auth, itemId);
      const store = makeBffHistoryStore(auth);
      const { ledger } = await loadHistoryLedger(store, itemId, itemMeta.kind);

      const fromRes = await resolveVersionPayload(store, itemId, itemMeta.kind, fromVersion, { ledger });
      if (!fromRes) {
        throw new HttpError(404, 'no-version', `找不到第 ${fromVersion} 版。`);
      }
      if (fromRes.deleted || fromRes.payload == null) {
        throw new HttpError(400, 'deleted-version', `第 ${fromVersion} 版是删除记录，无法对比。`);
      }

      let toVersion;
      let toPayload;
      if (toVersionArg === null) {
        const curRaw = await vault.get(auth.accessToken, itemId);
        if (curRaw.data == null || curRaw.deleted) {
          throw new HttpError(404, 'not-found', '当前条目尚未写入内容或已删除。');
        }
        const curPlain = vault.unsealPayload(curRaw.data, cryptCtx(auth, itemId));
        toVersion = curRaw.version;
        toPayload = itemMeta.kind === 'doc'
          ? normalizeDocPayload(curPlain)
          : normalizeTablePayload(curPlain);
      } else {
        const toRes = await resolveVersionPayload(store, itemId, itemMeta.kind, toVersionArg, { ledger });
        if (!toRes) {
          throw new HttpError(404, 'no-version', `找不到第 ${toVersionArg} 版。`);
        }
        if (toRes.deleted || toRes.payload == null) {
          throw new HttpError(400, 'deleted-version', `第 ${toVersionArg} 版是删除记录，无法对比。`);
        }
        toVersion = toRes.version;
        toPayload = toRes.payload;
      }

      const diff = computePayloadDiff(itemMeta.kind, fromRes.payload, toPayload, {
        fromVersion,
        toVersion,
        contextLines,
      });

      return {
        ok: true,
        id: itemId,
        kind: itemMeta.kind,
        fromVersion,
        toVersion,
        diff,
      };
    });

    sendJson(res, 200, result);
  }

  async function handleRestoreItem(req, res, rawItemId) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const itemId = decodeItemIdParam(rawItemId);
    const body = await readJsonBodyWithLimit(req, 256 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }

    const targetVersion = body.targetVersion;
    if (typeof targetVersion !== 'number' || !Number.isInteger(targetVersion) || targetVersion < 1) {
      throw new HttpError(400, 'bad-version', 'targetVersion 必须是正整数。');
    }

    let requestedBaseVersion;
    if (body.baseVersion !== undefined) {
      if (typeof body.baseVersion !== 'number' || !Number.isInteger(body.baseVersion) || body.baseVersion < 0) {
        throw new HttpError(400, 'bad-version', 'baseVersion 必须是非负整数。');
      }
      requestedBaseVersion = body.baseVersion;
    }

    let explicitSummary = '';
    if (body.summary !== undefined && body.summary !== null) {
      if (typeof body.summary !== 'string') {
        throw new HttpError(400, 'bad-summary', 'summary 必须是字符串。');
      }
      explicitSummary = sanitizeSummary(body.summary);
    }

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const itemMeta = await requireManifestItemMeta(auth, itemId);
      const store = makeBffHistoryStore(auth);

      const resolved = await resolveVersionPayload(store, itemId, itemMeta.kind, targetVersion);
      if (!resolved) {
        throw new HttpError(404, 'no-version', `找不到第 ${targetVersion} 版，无法恢复。`);
      }
      if (resolved.deleted || resolved.payload == null) {
        throw new HttpError(400, 'deleted-version', `第 ${targetVersion} 版是删除记录，不能恢复到删除墓碑。`);
      }
      if (resolved.kindMismatch) {
        throw new HttpError(400, 'bad-payload', `第 ${targetVersion} 版的数据结构与当前条目类型不匹配，无法恢复。`);
      }

      const cleanPayload = validateAndSanitizePutPayload(itemMeta.kind, resolved.payload);
      const currentRaw = await vault.get(auth.accessToken, itemId);
      const effectiveBaseVersion = requestedBaseVersion !== undefined ? requestedBaseVersion : currentRaw.version;
      if (requestedBaseVersion !== undefined && currentRaw.version !== requestedBaseVersion) {
        throw new VaultConflictError(currentRaw.version, '该内容刚在其他设备更新，请刷新后再恢复。');
      }

      let prevPayload = null;
      if (currentRaw.data != null) {
        try {
          const curPlain = vault.unsealPayload(currentRaw.data, cryptCtx(auth, itemId));
          prevPayload = itemMeta.kind === 'doc'
            ? normalizeDocPayload(curPlain)
            : normalizeTablePayload(curPlain);
        } catch {
          prevPayload = null;
        }
      }

      const sealed = vault.sealPayload(cleanPayload, cryptCtx(auth, itemId));
      const putRes = await vault.put(auth.accessToken, itemId, effectiveBaseVersion, sealed);

      const effectiveUpdatedAt = putRes.updatedAt ?? now();
      const effectiveWriter = putRes.writer ?? {
        kind: 'notebook',
        ...(auth.loginId ? { loginId: auth.loginId } : {}),
        name: 'AI Desk Web',
      };
      const restoreSummary = explicitSummary || `回滚至第 ${targetVersion} 版`;

      await recordHistoryWrite(store, {
        itemId,
        kind: itemMeta.kind,
        newVersion: putRes.version,
        payload: cleanPayload,
        prevVersion: currentRaw.version,
        prevPayload,
        updatedAt: effectiveUpdatedAt,
        writer: effectiveWriter,
        summary: restoreSummary,
      }).catch(() => {});

      let head = putRes.head;
      if (head === null || head === undefined) {
        try {
          const latestList = await vault.list(auth.accessToken);
          head = latestList.head;
        } catch {
          head = putRes.version;
        }
      }

      return {
        ok: true,
        head,
        restoredFrom: targetVersion,
        item: {
          id: itemMeta.id,
          title: itemMeta.title,
          kind: itemMeta.kind,
          group: itemMeta.group,
          groupTitle: itemMeta.groupTitle,
          access: itemMeta.access,
          archived: itemMeta.archived,
          archivedAt: itemMeta.archivedAt,
          version: putRes.version,
          updatedAt: effectiveUpdatedAt,
          writer: effectiveWriter,
          payload: cleanPayload,
        },
      };
    });

    sendJson(res, 200, result);
  }

  async function updateNotebookManifestWithRetry(auth, mutator, { baseVersion, maxAttempts = 4, initialize = false } = {}) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const snap = await readManifestSafe(auth);
      if (!snap.exists && initialize && !snap.deleted && snap.version === 0) {
        snap.manifest = { items: [], deleted: [], deleted_groups: [] };
      }
      if (!snap.manifest) {
        throw new HttpError(404, 'no-manifest', '记事本清单尚未同步。');
      }
      if (baseVersion !== undefined && snap.version !== baseVersion) {
        throw new VaultConflictError(snap.version, '记事本清单刚在其他设备更新，请刷新后重试。');
      }
      const working = structuredClone(snap.manifest);
      for (const key of ['items', 'groups', 'deleted', 'deleted_groups']) {
        if (working[key] != null && !Array.isArray(working[key])) {
          throw new VaultUnreadableError('清单格式异常。', 'corrupt');
        }
      }
      working.items ??= [];
      const outcome = mutator(working);
      let head = snap.version;
      let version = snap.version;
      let savedManifest = snap.manifest;

      if (outcome.changed) {
        working.update_time = advanceManifestUpdateTime(snap.manifest.update_time, now());
        const sealed = vault.sealPayload(working, cryptCtx(auth, MANIFEST_KEY));
        try {
          const putRes = await vault.put(auth.accessToken, MANIFEST_KEY, snap.version, sealed);
          head = putRes.head ?? putRes.version;
          version = putRes.version;
          savedManifest = working;
        } catch (err) {
          if (err instanceof VaultConflictError && baseVersion === undefined && attempt < maxAttempts - 1) {
            continue;
          }
          throw err;
        }
      }

      const listing = await vault.list(auth.accessToken);
      const { groups, items } = buildManifestItemsAndGroups(savedManifest, listing.items);
      const finalHead = listing.head > 0 ? listing.head : head;
      return {
        head: finalHead,
        version,
        updateTime: savedManifest.update_time ?? null,
        groups,
        items,
        result: outcome.result,
      };
    }
    throw new HttpError(409, 'conflict', '记事本清单并发更新冲突，请刷新后重试。');
  }

  function scheduleGroupTitleOf(manifest) {
    const raw = Array.isArray(manifest?.groups) ? manifest.groups : [];
    const hit = raw.find((g) => isPlainObject(g) && String(g.id ?? '').trim() === 'schedule');
    const title = String(hit?.title ?? '').trim().slice(0, NOTEBOOK_MAX_TITLE_LEN);
    if (!title || title === 'Agent管理') return '更多';
    return title;
  }

  async function handlePatchItemMeta(req, res, rawItemId) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const itemId = decodeItemIdParam(rawItemId);
    const body = await readJsonBodyWithLimit(req, 256 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }

    let baseVersion;
    if (body.baseVersion !== undefined) {
      if (!Number.isSafeInteger(body.baseVersion) || body.baseVersion < 0) {
        throw new HttpError(400, 'bad-version', 'baseVersion 必须是非负整数。');
      }
      baseVersion = body.baseVersion;
    }

    const hasArchived = body.archived !== undefined;
    const hasGroup = body.group !== undefined;
    const hasTitle = body.title !== undefined;
    if (!hasArchived && !hasGroup && !hasTitle) {
      throw new HttpError(400, 'bad-body', '至少需要提供 archived、group 或 title 之一。');
    }

    if (hasArchived && typeof body.archived !== 'boolean') {
      throw new HttpError(400, 'bad-archived', 'archived 必须是布尔值。');
    }

    let cleanTitle;
    if (hasTitle) {
      if (typeof body.title !== 'string' || !body.title.trim()) {
        throw new HttpError(400, 'bad-title', '标题不能为空。');
      }
      cleanTitle = body.title.trim();
      if (cleanTitle.length > NOTEBOOK_MAX_TITLE_LEN) {
        throw new HttpError(400, 'bad-title', `标题长度不能超过 ${NOTEBOOK_MAX_TITLE_LEN} 个字符。`);
      }
    }

    let groupRef;
    if (hasGroup) {
      if (typeof body.group !== 'string' || !body.group.trim()) {
        throw new HttpError(400, 'bad-group', '分组不能为空。');
      }
      groupRef = body.group.trim();
    }

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const updated = await updateNotebookManifestWithRetry(
        auth,
        (working) => {
          const deletedSet = new Set((working.deleted ?? []).map(String));
          const rawItem = working.items.find(
            (i) => isPlainObject(i) && String(i.id ?? '') === itemId && !deletedSet.has(itemId),
          );
          if (!rawItem) {
            throw new HttpError(404, 'not-found', '找不到这一项内容。');
          }

          let changed = false;

          if (hasTitle && rawItem.title !== cleanTitle) {
            rawItem.title = cleanTitle;
            changed = true;
          }

          if (hasGroup) {
            const nonFileSet = new Set(NON_FILE_GROUP_IDS);
            const scheduleTitle = scheduleGroupTitleOf(working);
            if (nonFileSet.has(groupRef) || groupRef === scheduleTitle || groupRef === 'Agent管理') {
              throw new HttpError(400, 'bad-group', `不能将条目移动到非文件分组「${groupRef}」。`);
            }
            const fileGroups = getFileGroups(working);
            const hit = fileGroups.find((g) => g.id === groupRef) || fileGroups.find((g) => g.title === groupRef);
            if (!hit) {
              throw new HttpError(400, 'bad-group', `分组「${groupRef}」不存在。`);
            }
            if (rawItem.group !== hit.id) {
              rawItem.group = hit.id;
              changed = true;
            }
          }

          if (hasArchived) {
            if (body.archived) {
              if (isPlanItem(rawItem)) {
                throw new HttpError(400, 'plan-cannot-archive', '内置计划表（plan）禁止归档。');
              }
              if (!isItemArchived(rawItem)) {
                rawItem.archived = true;
                rawItem.archived_at = new Date(now()).toISOString();
                changed = true;
              }
            } else {
              const validGroupIds = new Set(getFileGroups(working).map((g) => g.id));
              const fallback = rawItem.kind === 'doc' ? 'doc' : 'sheet';
              const curGroup = typeof rawItem.group === 'string' ? rawItem.group.trim() : '';
              const nextGroup = validGroupIds.has(curGroup) ? curGroup : fallback;
              if (rawItem.archived === true || rawItem.archived_at !== undefined || rawItem.group !== nextGroup) {
                delete rawItem.archived;
                delete rawItem.archived_at;
                rawItem.group = nextGroup;
                changed = true;
              }
            }
          }

          return { changed, result: { id: itemId } };
        },
        { baseVersion },
      );

      const item = updated.items.find((i) => i.id === itemId);
      return {
        ok: true,
        head: updated.head,
        updateTime: updated.updateTime,
        groups: updated.groups,
        items: updated.items,
        item,
      };
    });

    sendJson(res, 200, result);
  }

  async function handleDeleteItem(req, res, rawItemId) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: false });
    const itemId = decodeItemIdParam(rawItemId);
    if (itemId === 'plan') {
      throw new HttpError(400, 'plan-cannot-delete', '内置计划表（plan）禁止删除。');
    }

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const updated = await updateNotebookManifestWithRetry(auth, (working) => {
        const deletedSet = new Set((working.deleted ?? []).map(String));
        const rawItem = working.items.find(
          (i) => isPlainObject(i) && String(i.id ?? '') === itemId && !deletedSet.has(itemId),
        );
        if (!rawItem) {
          throw new HttpError(404, 'not-found', '找不到这一项内容。');
        }
        if (isPlanItem(rawItem)) {
          throw new HttpError(400, 'plan-cannot-delete', '内置计划表（plan）禁止删除。');
        }

        working.items = working.items.filter(
          (i) => !(isPlainObject(i) && String(i.id ?? '') === itemId),
        );
        const nextDeleted = Array.isArray(working.deleted) ? working.deleted.map(String) : [];
        if (!nextDeleted.includes(itemId)) {
          nextDeleted.push(itemId);
        }
        working.deleted = nextDeleted;

        return { changed: true, result: { id: itemId } };
      });

      // 清单墓碑写入成功后，尽力删除底层 Vault 中的条目正文键及伴随历史账本键 hist_<id>（忽略 404），防止幽灵复活与孤立密文残留
      let finalHead = updated.head;
      for (const vaultKey of [itemId, historyKey(itemId)]) {
        try {
          const delRes = await vault.delete(auth.accessToken, vaultKey);
          if (delRes?.head !== null && delRes?.head !== undefined) {
            finalHead = Math.max(finalHead, delRes.head);
          }
        } catch (err) {
          log(`[aidesk-bff] best-effort delete vault key failed for ${vaultKey}: ${err?.name || 'Error'}`);
        }
      }

      return {
        ok: true,
        deleted: true,
        id: itemId,
        version: updated.version,
        head: finalHead,
        updateTime: updated.updateTime,
        groups: updated.groups,
        items: updated.items,
      };
    });

    sendJson(res, 200, result);
  }

  // Desktop Notebook.add uses sheet_* for both tables and fixed-column plans.
  // Only publish the manifest after the encrypted payload exists. There is no
  // conditional Vault DELETE: never blindly roll back a possibly committed CAS.
  async function handleCreateItem(req, res) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 16 * 1024);
    if (!isPlainObject(body) || !isNotebookKind(body.kind)
        || typeof body.group !== 'string' || !body.group.trim()
        || typeof body.title !== 'string' || !body.title.trim()
        || body.title.trim().length > NOTEBOOK_MAX_TITLE_LEN
        || Object.keys(body).some((k) => !['kind', 'title', 'group'].includes(k))) {
      throw new HttpError(400, 'bad-item', '请指定类型、文件夹和 1–40 字的名称。');
    }
    const { kind, group } = body;
    const title = body.title.trim();
    const id = `${kind === 'doc' ? 'doc' : 'sheet'}_${randomBytes(10).toString('hex')}`;
    const payload = kind === 'sheet' ? { cols: ['时间', '项目', '备注'], rows: [] }
      : defaultEmptyPayloadForKind(kind);
    function checkTarget(manifest) {
      if (!getFileGroups(manifest).some((g) => g.id === group)) {
        throw new HttpError(409, 'bad-group', '文件夹不存在，请刷新后重试。');
      }
      if (manifest?.items?.some((i) => i?.id === id) || manifest?.deleted?.includes(id)) {
        throw new HttpError(409, 'conflict', '条目标识冲突，请刷新后重试。');
      }
      const { items } = buildManifestItemsAndGroups(manifest, []);
      if (items.some((i) => i.group === group && i.title === title)) {
        throw new HttpError(409, 'item-exists', '同一文件夹中已有同名条目（含归档），请刷新或更换名称。');
      }
    }
    const result = await withVaultAuth(sessionToken, async (auth) => {
      const snap = await readManifestSafe(auth);
      if (!snap.exists && (snap.version !== 0 || snap.deleted)) {
        throw new HttpError(409, 'conflict', '记事本清单已删除，请先同步。');
      }
      checkTarget(snap.manifest);
      const put = await vault.put(auth.accessToken, id, 0, vault.sealPayload(payload, cryptCtx(auth, id)));
      await recordHistoryWrite(makeBffHistoryStore(auth), {
        itemId: id, kind, newVersion: put.version, payload, prevVersion: 0, prevPayload: null,
        updatedAt: put.updatedAt ?? now(), writer: put.writer ?? { kind: 'notebook', name: 'AI Desk Web' },
      }).catch(() => {});
      const { head, items, groups } = await updateNotebookManifestWithRetry(auth, (working) => {
        checkTarget(working);
        working.items.push({ id, title, kind, group, access: 'write' });
        return { changed: true };
      }, { initialize: !snap.exists });
      const meta = items.find((item) => item.id === id);
      return { ok: true, head, items, groups, item: { ...meta, version: put.version, payload } };
    });
    sendJson(res, 201, result);
  }

  async function handleCreateGroup(req, res) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 64 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }

    let baseVersion;
    if (body.baseVersion !== undefined) {
      if (!Number.isSafeInteger(body.baseVersion) || body.baseVersion < 0) {
        throw new HttpError(400, 'bad-version', 'baseVersion 必须是非负整数。');
      }
      baseVersion = body.baseVersion;
    }

    const rawTitle = body.title !== undefined && body.title !== null ? body.title : body.group;
    if (typeof rawTitle !== 'string' || !rawTitle.trim()) {
      throw new HttpError(400, 'bad-title', '分组名称不能为空。');
    }
    const cleanTitle = rawTitle.trim();
    if (cleanTitle.length > NOTEBOOK_MAX_TITLE_LEN) {
      throw new HttpError(400, 'bad-title', `分组名称不能超过 ${NOTEBOOK_MAX_TITLE_LEN} 个字符。`);
    }

    if (req.method === 'PATCH') {
      const result = await withVaultAuth(sessionToken, async (auth) => {
        const updated = await updateNotebookManifestWithRetry(auth, (working) => {
          const groups = getFileGroups(working);
          const current = groups.find((g) => g.id === body.id);
          if (!current || current.title !== body.previousTitle) {
            throw new HttpError(409, 'conflict', '文件夹已变更，请刷新后重试。');
          }
          if (groups.some((g) => g.id !== current.id && g.title === cleanTitle)
              || scheduleGroupTitleOf(working) === cleanTitle) {
            throw new HttpError(409, 'group-exists', '文件夹名称已存在。');
          }
          working.groups ??= [...groups, { id: 'schedule', title: '更多', builtin: true }];
          const entry = working.groups.find((g) => String(g?.id ?? '').trim() === current.id);
          if (entry) entry.title = cleanTitle;
          else working.groups.push({ ...current, title: cleanTitle });
          return { changed: true, result: { ...current, title: cleanTitle } };
        }, { baseVersion, initialize: true });
        return { ok: true, ...updated, group: updated.result };
      });
      return sendJson(res, 200, result);
    }

    let requestedId = null;
    if (body.id !== undefined && body.id !== null && body.id !== '') {
      if (typeof body.id !== 'string' || !body.id.trim()) {
        throw new HttpError(400, 'bad-group-id', '分组 id 必须是非空字符串。');
      }
      requestedId = body.id.trim();
      if (NOTEBOOK_RESERVED_GROUP_IDS.has(requestedId)) {
        throw new HttpError(400, 'bad-group-id', `分组 id「${requestedId}」为内置保留标识。`);
      }
      if (!NOTEBOOK_GROUP_ID_RE.test(requestedId)) {
        throw new HttpError(400, 'bad-group-id', '分组 id 仅支持 1-40 位字母、数字、下划线或短横线。');
      }
    }

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const updated = await updateNotebookManifestWithRetry(
        auth,
        (working) => {
          const fileGroups = getFileGroups(working);
          const scheduleTitle = scheduleGroupTitleOf(working);
          if (fileGroups.some((g) => g.title === cleanTitle) || cleanTitle === scheduleTitle) {
            throw new HttpError(409, 'group-exists', `分组「${cleanTitle}」已存在。`);
          }

          const usedIds = new Set([
            ...fileGroups.map((g) => g.id),
            ...NOTEBOOK_RESERVED_GROUP_IDS,
          ]);
          const deletedIds = new Set((working.deleted_groups ?? []).map(String));

          let gid;
          if (requestedId) {
            if (usedIds.has(requestedId)) {
              throw new HttpError(409, 'group-exists', `分组 id「${requestedId}」已存在。`);
            }
            gid = requestedId;
          } else {
            do {
              gid = `group_${randomBytes(3).toString('hex')}`;
            } while (usedIds.has(gid) || deletedIds.has(gid));
          }

          if (!Array.isArray(working.groups)) {
            working.groups = [
              ...fileGroups,
              { id: 'schedule', title: scheduleTitle, builtin: true },
            ];
          }
          const created = { id: gid, title: cleanTitle, builtin: false };
          const scheduleIdx = working.groups.findIndex(
            (g) => isPlainObject(g) && String(g.id ?? '').trim() === 'schedule',
          );
          if (scheduleIdx >= 0) working.groups.splice(scheduleIdx, 0, created);
          else working.groups.push(created);

          if (Array.isArray(working.deleted_groups)) {
            working.deleted_groups = working.deleted_groups.filter((d) => String(d) !== gid);
          }

          return { changed: true, result: created };
        },
        { baseVersion, initialize: true },
      );

      return {
        ok: true,
        head: updated.head,
        updateTime: updated.updateTime,
        groups: updated.groups,
        items: updated.items,
        group: updated.result,
      };
    });

    sendJson(res, 201, result);
  }

  // ---------------- MCP 密钥鉴权二进制分块接口（/api/ai-desk/mcp-blobs/*） ----------------

  // 上传核心：MCP Bearer 与浏览器 Cookie+CSRF 两个入口共用，仅 `runWithAuth` 与是否允许预览分块不同。
  async function uploadInitCore(req, res, runWithAuth, { allowPreview, isMcp = false }) {
    const body = await readJsonBodyWithLimit(req, 256 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }
    const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
    if (!fileName || fileName.length > 260) {
      throw new HttpError(400, 'bad-file-name', 'fileName 必须是非空字符串。');
    }
    validateUploadMimeType(body.mimeType, fileName);
    const size = body.size;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      throw new HttpError(400, 'bad-size', 'size 必须是非负整数。');
    }
    if (size > maxFileBytes) {
      throw new HttpError(413, 'blob-too-large', `文件大小超过上限 ${maxFileBytes} 字节（512 MiB）。`);
    }

    let previewSize = null;
    if (allowPreview && body.previewSize !== undefined && body.previewSize !== null) {
      if (typeof body.previewSize !== 'number' || !Number.isSafeInteger(body.previewSize) || body.previewSize < 0) {
        throw new HttpError(400, 'bad-preview-size', 'previewSize 必须是非负整数。');
      }
      if (body.previewSize > maxFileBytes) {
        throw new HttpError(413, 'blob-too-large', `预览文件大小超过上限 ${maxFileBytes} 字节（512 MiB）。`);
      }
      previewSize = body.previewSize;
    }

    const replaceId = typeof body.replaceId === 'string' && body.replaceId.trim()
      ? body.replaceId.trim()
      : null;

    const result = await runWithAuth(async (auth) => {
      let replaceBlobId;
      let replacePreviewBlobId;
      if (replaceId) {
        const snap = await readFilesManifestSafe(auth);
        const existing = snap.files.find((f) => f.id === replaceId);
        if (!existing) {
          throw new HttpError(404, 'not-found', `要替换的文件不存在：${replaceId}`);
        }
        assertFileReplaceAllowed(auth, existing, isMcp);
        if (existing.backend === 'neco-linux') {
          requireNecoDriveOnline(
            auth.account.id,
            '该文件存储在 neco-linux，宿主机离线暂时无法覆盖替换。',
          );
        }
        replaceBlobId = existing.backend === 'visuhive' ? (existing.blobId || undefined) : undefined;
        replacePreviewBlobId = existing.previewBlobId || undefined;
      }

      // 主存写入前先按需淘汰外部缓存池，腾出主存余量
      await evictExternalCacheIfNeeded(auth, {
        neededBytes: size + (previewSize ?? 0),
        isCacheAdd: false,
      }).catch(() => {});

      const blobId = `blob_${randomBytes(16).toString('hex')}`;
      const chunkCount = computeChunkCount(size);
      const upload = await vault.initBlobUpload(auth.accessToken, {
        blobId,
        totalPlainBytes: size,
        chunkCount,
        ...(replaceBlobId ? { replaceBlobId } : {}),
      });

      const response = {
        ok: true,
        uploadId: upload.uploadId,
        blobId,
        chunkCount,
        chunkPlainBytes: CHUNK_PLAIN_BYTES,
      };

      if (previewSize !== null) {
        const previewBlobId = `blob_${randomBytes(16).toString('hex')}`;
        const previewChunkCount = computeChunkCount(previewSize);
        try {
          const previewUpload = await vault.initBlobUpload(auth.accessToken, {
            blobId: previewBlobId,
            totalPlainBytes: previewSize,
            chunkCount: previewChunkCount,
            ...(replacePreviewBlobId ? { replaceBlobId: replacePreviewBlobId } : {}),
          });
          response.previewUploadId = previewUpload.uploadId;
          response.previewBlobId = previewBlobId;
          response.previewChunkCount = previewChunkCount;
        } catch (err) {
          await vault.abortBlobUpload(auth.accessToken, upload.uploadId).catch(() => {});
          throw err;
        }
      }

      return response;
    });

    sendJson(res, 200, result);
  }

  async function handleMcpUploadInit(req, res) {
    return uploadInitCore(req, res, (fn) => withMcpVaultAuth(req, fn), { allowPreview: true, isMcp: true });
  }

  async function handleUploadInit(req, res) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    return uploadInitCore(req, res, (fn) => withVaultAuth(sessionToken, fn), { allowPreview: false, isMcp: false });
  }

  async function uploadChunkCore(req, res, runWithAuth, rawUploadId, rawIndex, urlObj) {
    const uploadId = decodeItemIdParam(rawUploadId);
    if (!/^\d+$/.test(rawIndex)) {
      throw new HttpError(400, 'bad-chunk-index', '分块序号必须是非负整数。');
    }
    const index = Number(rawIndex);
    const blobId = String(urlObj.searchParams.get('blobId') || '').trim();
    if (!BLOB_ID_RE.test(blobId)) {
      throw new HttpError(400, 'bad-blob-id', '缺少或非法的 blobId 查询参数。');
    }
    const rawIsLast = urlObj.searchParams.get('isLast');
    if (rawIsLast !== '0' && rawIsLast !== '1') {
      throw new HttpError(400, 'bad-is-last', 'isLast 查询参数必须为 0 或 1。');
    }
    const isLast = rawIsLast === '1';

    const plainBuf = await readRawBodyWithLimit(req, CHUNK_PLAIN_BYTES);

    const chunk = await runWithAuth(async (auth) => {
      const frameBuf = sealBlobChunk(plainBuf, {
        dataKey: auth.dataKey.key,
        keyId: auth.dataKey.keyId,
        accountId: auth.account.id,
        blobId,
        chunkIndex: index,
        isLast,
      });
      return vault.putBlobChunk(auth.accessToken, uploadId, index, frameBuf);
    });

    sendJson(res, 200, { ok: true, chunk });
  }

  async function handleMcpUploadChunk(req, res, rawUploadId, rawIndex, urlObj) {
    return uploadChunkCore(req, res, (fn) => withMcpVaultAuth(req, fn), rawUploadId, rawIndex, urlObj);
  }

  async function handleUploadChunk(req, res, rawUploadId, rawIndex, urlObj) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: false });
    return uploadChunkCore(req, res, (fn) => withVaultAuth(sessionToken, fn), rawUploadId, rawIndex, urlObj);
  }

  async function uploadCompleteCore(req, res, runWithAuth, { allowPreview, isMcp = false }) {
    const body = await readJsonBodyWithLimit(req, 256 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }
    const uploadId = typeof body.uploadId === 'string' ? body.uploadId.trim() : '';
    const blobId = typeof body.blobId === 'string' ? body.blobId.trim() : '';
    const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
    const size = body.size;
    const sha256 = typeof body.sha256 === 'string' ? body.sha256.trim().toLowerCase() : '';
    if (!uploadId || !BLOB_ID_RE.test(blobId) || !fileName) {
      throw new HttpError(400, 'bad-args', '缺少必填字段 uploadId、blobId 或 fileName。');
    }
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > maxFileBytes) {
      throw new HttpError(400, 'bad-size', 'size 不合法。');
    }
    if (!sha256 || !/^[a-f0-9]{64}$/.test(sha256)) {
      throw new HttpError(400, 'bad-sha256', 'sha256 必须是 64 位小写十六进制摘要。');
    }

    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : fileName;
    const mimeType = validateUploadMimeType(body.mimeType, fileName);
    const replaceId = typeof body.replaceId === 'string' && body.replaceId.trim() ? body.replaceId.trim() : null;
    const group = typeof body.group === 'string' && body.group.trim() ? body.group.trim().slice(0, 80) : undefined;
    const summary = typeof body.summary === 'string' && body.summary.trim() ? body.summary.trim().slice(0, 1000) : undefined;
    const previewUploadId = allowPreview && typeof body.previewUploadId === 'string' && body.previewUploadId.trim()
      ? body.previewUploadId.trim()
      : null;
    const previewBlobId = allowPreview && typeof body.previewBlobId === 'string' && body.previewBlobId.trim()
      ? body.previewBlobId.trim()
      : null;
    const previewSize = allowPreview && typeof body.previewSize === 'number' && Number.isSafeInteger(body.previewSize) && body.previewSize >= 0
      ? body.previewSize
      : null;

    // 阶段 1：预检 replaceId 的保护锁与密钥权限（未消费 uploadId，失败直接中止上传）
    const { existingBefore, accountId } = await runWithAuth(async (auth) => {
      let existing = null;
      if (replaceId) {
        const preSnap = await readFilesManifestSafe(auth);
        existing = preSnap.files.find((f) => f.id === replaceId) || null;
        if (existing) {
          try {
            assertFileReplaceAllowed(auth, existing, isMcp);
          } catch (err) {
            await vault.abortBlobUpload(auth.accessToken, uploadId).catch(() => {});
            if (previewUploadId) await vault.abortBlobUpload(auth.accessToken, previewUploadId).catch(() => {});
            throw err;
          }
        }
      }
      return { existingBefore: existing, accountId: auth.account.id };
    });

    // 阶段 2：独立提交 Vault 分块上传（消费 uploadId；绝不与长等待任务同处一次 runWithAuth 重入）
    const commitMain = await runWithAuth((auth) => vault.completeBlobUpload(auth.accessToken, uploadId));
    let usage = commitMain.usage;
    let resolvedPreviewSize = previewSize;
    if (previewUploadId) {
      const previewDone = await runWithAuth((auth) => vault.completeBlobUpload(auth.accessToken, previewUploadId));
      if (previewDone.usage) usage = previewDone.usage;
      if (resolvedPreviewSize === null && Number.isSafeInteger(previewDone.blob?.sizePlain)) {
        resolvedPreviewSize = previewDone.blob.sizePlain;
      }
    }

    const cleanupCommittedBlobsFresh = async () => {
      await runWithAuth((auth) => deleteBlobIgnore404(auth, blobId)).catch(() => {});
      if (previewBlobId) {
        await runWithAuth((auth) => deleteBlobIgnore404(auth, previewBlobId)).catch(() => {});
      }
    };

    const nowIso = new Date(now()).toISOString();
    const newId = replaceId || `file_${randomBytes(8).toString('hex')}`;
    let result;

    // 阶段 3a：覆盖 neco-linux 后端文件（每个 Vault 阶段独立 runWithAuth，长等待不复用过期 token）
    if (existingBefore && existingBefore.backend === 'neco-linux') {
      if (!isNecoDriveOnline(accountId)) {
        await cleanupCommittedBlobsFresh();
        throw new HttpError(
          503,
          'neco-drive-offline',
          '该文件存储在 neco-linux，宿主机离线暂时无法覆盖替换。',
          { error: 'neco-drive-offline' },
        );
      }

      let newSourceRef;
      try {
        const pullRes = await dispatchPullFromVault(accountId, {
          fileId: existingBefore.id,
          blobId,
          size,
          sha256,
        }).promise;
        newSourceRef = pullRes.sourceRef;
      } catch (err) {
        await cleanupCommittedBlobsFresh();
        throw err;
      }

      const keepAsCache = size <= autoCacheMaxBytes;
      const nextCache = keepAsCache
        ? { state: 'resident', blobId, cachedSha256: sha256, cachedAt: nowIso, lastAccessedAt: nowIso }
        : makeEmptyCache();

      let updated;
      try {
        updated = await runWithAuth((auth) =>
          updateFilesManifestWithRetry(auth, (files) => {
            const nextFiles = files.map((f) => ({ ...f }));
            const idx = nextFiles.findIndex((f) => f.id === newId);
            const existing = idx >= 0 ? nextFiles[idx] : null;
            if (!existing) {
              throw new HttpError(404, 'not-found', `要替换的文件不存在：${newId}`);
            }
            assertFileReplaceAllowed(auth, existing, isMcp);
            const orphanOldCacheBlobId = existing.cache?.blobId && existing.cache.blobId !== (keepAsCache ? blobId : null)
              ? existing.cache.blobId
              : null;
            const orphanOldPreviewBlobId = existing.previewBlobId && !previewUploadId && existing.previewBlobId !== previewBlobId
              ? existing.previewBlobId
              : null;
            const entry = {
              id: newId,
              backend: 'neco-linux',
              sourceRef: newSourceRef,
              blobId: null,
              rev: (existing.rev || 1) + 1,
              protected: Boolean(existing.protected),
              access: existing.access || 'normal',
              cache: nextCache,
              title,
              fileName,
              mimeType,
              size,
              sha256,
              ...(group !== undefined ? { group } : (existing.group ? { group: existing.group } : {})),
              ...(summary !== undefined ? { summary } : (existing.summary ? { summary: existing.summary } : {})),
              previewBlobId: previewBlobId || null,
              ...(resolvedPreviewSize !== null ? { previewSize: resolvedPreviewSize } : {}),
              createdAt: existing.createdAt || nowIso,
              updatedAt: nowIso,
            };
            nextFiles[idx] = entry;
            const oldSourceRefToGc =
              existing.sourceRef
              && existing.sourceRef !== newSourceRef
              && !nextFiles.some((f) => f.backend === 'neco-linux' && f.sourceRef === existing.sourceRef)
                ? existing.sourceRef
                : null;
            return { nextFiles, file: entry, orphanOldCacheBlobId, orphanOldPreviewBlobId, oldSourceRefToGc };
          }),
        );
      } catch (err) {
        await cleanupCommittedBlobsFresh();
        throw err;
      }

      if (!keepAsCache) {
        const nextUsage = await runWithAuth((auth) => deleteBlobIgnore404(auth, blobId)).catch(() => null);
        if (nextUsage) usage = nextUsage;
      } else {
        await runWithAuth((auth) =>
          evictExternalCacheIfNeeded(auth, {
            protectFileIds: new Set([newId]),
            protectBlobIds: new Set([blobId]),
          }),
        ).catch(() => {});
      }
      if (updated.orphanOldCacheBlobId) {
        const nextUsage = await runWithAuth((auth) => deleteBlobIgnore404(auth, updated.orphanOldCacheBlobId)).catch(() => null);
        if (nextUsage) usage = nextUsage;
      }
      if (updated.orphanOldPreviewBlobId) {
        const nextUsage = await runWithAuth((auth) => deleteBlobIgnore404(auth, updated.orphanOldPreviewBlobId)).catch(() => null);
        if (nextUsage) usage = nextUsage;
      }
      if (updated.oldSourceRefToGc && isNecoDriveOnline(accountId)) {
        await dispatchNecoDriveJob(accountId, {
          type: 'gc_blobs',
          wirePayload: { unreferencedSourceRefs: [updated.oldSourceRefToGc] },
        }).promise.catch(() => {});
      }
      usage = await runWithAuth((auth) => vault.getBlobUsage(auth.accessToken)).catch(() => usage || emptyBlobUsage());
      result = {
        ok: true,
        file: updated.file,
        url: buildAiDeskFileUrl(updated.file.id, publicOrigin),
        usage,
      };
    } else {
      // 阶段 3b：新建或覆盖 VisuHive 主存文件
      let updated;
      try {
        updated = await runWithAuth((auth) =>
          updateFilesManifestWithRetry(auth, (files) => {
            const nextFiles = files.map((f) => ({ ...f }));
            const idx = nextFiles.findIndex((f) => f.id === newId);
            const existing = idx >= 0 ? nextFiles[idx] : null;
            assertFileReplaceAllowed(auth, existing, isMcp);
            const orphanOldPreviewBlobId = existing?.previewBlobId && !previewUploadId && existing.previewBlobId !== previewBlobId
              ? existing.previewBlobId
              : null;
            const entry = {
              id: newId,
              backend: 'visuhive',
              sourceRef: null,
              blobId,
              rev: existing ? (existing.rev || 1) + 1 : 1,
              protected: Boolean(existing?.protected),
              access: existing?.access || 'normal',
              cache: null,
              title,
              fileName,
              mimeType,
              size,
              sha256,
              ...(group !== undefined ? { group } : (existing?.group ? { group: existing.group } : {})),
              ...(summary !== undefined ? { summary } : (existing?.summary ? { summary: existing.summary } : {})),
              previewBlobId: previewBlobId || null,
              ...(resolvedPreviewSize !== null ? { previewSize: resolvedPreviewSize } : {}),
              createdAt: existing?.createdAt || nowIso,
              updatedAt: nowIso,
            };
            if (idx >= 0) {
              nextFiles[idx] = entry;
            } else {
              nextFiles.push(entry);
            }
            return { nextFiles, file: entry, orphanOldPreviewBlobId };
          }),
        );
      } catch (err) {
        await cleanupCommittedBlobsFresh();
        throw err;
      }

      if (updated.orphanOldPreviewBlobId) {
        const nextUsage = await runWithAuth((auth) => deleteBlobIgnore404(auth, updated.orphanOldPreviewBlobId)).catch(() => null);
        if (nextUsage) usage = nextUsage;
      }

      if (!usage) {
        usage = await runWithAuth((auth) => vault.getBlobUsage(auth.accessToken)).catch(emptyBlobUsage);
      }

      result = {
        ok: true,
        file: updated.file,
        url: buildAiDeskFileUrl(updated.file.id, publicOrigin),
        usage,
      };
    }

    sendJson(res, 200, result);
  }

  async function handleMcpUploadComplete(req, res) {
    return uploadCompleteCore(req, res, (fn) => withMcpVaultAuth(req, fn), { allowPreview: true, isMcp: true });
  }

  async function handleUploadComplete(req, res) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    return uploadCompleteCore(req, res, (fn) => withVaultAuth(sessionToken, fn), { allowPreview: false, isMcp: false });
  }

  async function abortUploadCore(res, runWithAuth, rawUploadId) {
    const uploadId = decodeItemIdParam(rawUploadId);
    await runWithAuth(async (auth) => {
      try {
        await vault.abortBlobUpload(auth.accessToken, uploadId);
      } catch (err) {
        if (err instanceof VaultHttpError && err.status === 404) return;
        throw err;
      }
    });
    sendJson(res, 200, { ok: true });
  }

  async function handleMcpAbortUpload(req, res, rawUploadId) {
    return abortUploadCore(res, (fn) => withMcpVaultAuth(req, fn), rawUploadId);
  }

  async function handleAbortUpload(req, res, rawUploadId) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: false });
    return abortUploadCore(res, (fn) => withVaultAuth(sessionToken, fn), rawUploadId);
  }

  async function handleMcpGetFileMeta(req, res, rawFileId) {
    const fileId = decodeItemIdParam(rawFileId);
    const file = await withMcpVaultAuth(req, async (auth) => {
      const snap = await readFilesManifestSafe(auth);
      const hit = snap.files.find((f) => f.id === fileId);
      if (!hit) {
        throw new HttpError(404, 'not-found', `找不到文件：${fileId}`);
      }
      await ensureMcpSecretFileAccess(auth, hit);
      return hit;
    });
    sendJson(res, 200, { ok: true, file });
  }

  async function handleMcpGetFileChunk(req, res, rawFileId, rawIndex, urlObj) {
    const fileId = decodeItemIdParam(rawFileId);
    if (!/^\d+$/.test(rawIndex)) {
      throw new HttpError(400, 'bad-chunk-index', '分块序号必须是非负整数。');
    }
    const index = Number(rawIndex);
    const usePreview = urlObj.searchParams.get('preview') === '1';

    const chunkAbort = new AbortController();
    const abortChunkOnClose = () => {
      if (!res.writableEnded && !chunkAbort.signal.aborted) {
        chunkAbort.abort(new Error('client-disconnected'));
      }
    };
    res.on('close', abortChunkOnClose);
    res.on('error', abortChunkOnClose);
    req.on('aborted', abortChunkOnClose);

    try {
      const runWithMcpAuth = (fn) => withMcpVaultAuth(req, fn);
      const { file, accountId } = await runWithMcpAuth(async (auth) => {
        const snap = await readFilesManifestSafe(auth);
        const found = snap.files.find((f) => f.id === fileId);
        if (!found) {
          throw new HttpError(404, 'not-found', `找不到文件：${fileId}`);
        }
        await ensureMcpSecretFileAccess(auth, found, req.headers['x-assistant-attachment']);
        return { file: found, accountId: auth.account.id };
      });
      const targetBlobId = await resolveReadableBlobId(runWithMcpAuth, accountId, file, { usePreview });

      const out = await runWithMcpAuth(async (auth) => {
        const streamRes = await vault.fetchBlobStream(auth.accessToken, targetBlobId, {
          startChunk: index,
          endChunk: index,
          signal: chunkAbort.signal,
        });
        const frame = await readSingleChunkFrameFromStream(
          streamRes.body,
          CHUNK_PLAIN_BYTES + FRAME_OVERHEAD_BYTES,
          chunkAbort.signal,
        );
        const chunkCount = Number.isFinite(streamRes.chunkCount)
          ? streamRes.chunkCount
          : computeChunkCount(file.size);
        let plain;
        try {
          plain = unsealBlobChunk(frame, {
            dataKey: auth.dataKey.key,
            keyId: auth.dataKey.keyId,
            accountId: auth.account.id,
            blobId: targetBlobId,
            chunkIndex: index,
            isLast: index === chunkCount - 1,
          });
        } catch (err) {
          if (err instanceof KeyMismatch) {
            throw new VaultUnreadableError('该文件使用了不同的数据密钥，当前无法解密。', 'key-mismatch');
          }
          if (err instanceof Corrupt) {
            throw new VaultUnreadableError('该文件分块密文校验失败或已损坏。', 'corrupt');
          }
          throw err;
        }
        return {
          plain,
          chunkCount,
          sizePlain: Number.isFinite(streamRes.sizePlain) ? streamRes.sizePlain : file.size,
        };
      });

      if (chunkAbort.signal.aborted || res.destroyed) {
        return;
      }

      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': out.plain.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-vault-blob-chunk-count': String(out.chunkCount),
        'x-vault-blob-size-plain': String(out.sizePlain),
      });
      res.end(out.plain);
    } catch (err) {
      if (chunkAbort.signal.aborted || res.destroyed) {
        return;
      }
      throw err;
    } finally {
      res.off('close', abortChunkOnClose);
      res.off('error', abortChunkOnClose);
      req.off('aborted', abortChunkOnClose);
    }
  }

  async function handleMcpNotebookExport(req, res, rawRef) {
    const ref = decodeItemIdParam(rawRef).trim();
    const exported = await withMcpVaultAuth(req, async (auth) => {
      const manifestRes = await readManifestSafe(auth);
      if (!manifestRes.exists || !manifestRes.manifest) {
        throw new HttpError(404, 'not-found', '找不到记事本清单。');
      }
      // 严格仅限大模型可见条目（排除 secret 与 deleted）
      const aiItems = getAiVisibleManifestItems(manifestRes.manifest);
      let hit = aiItems.find((i) => i.id === ref);
      if (!hit) {
        const byTitle = aiItems.filter((i) => i.title === ref);
        if (byTitle.length === 1) {
          hit = byTitle[0];
        } else if (byTitle.length > 1) {
          throw new HttpError(400, 'ambiguous-title', `有 ${byTitle.length} 项都叫「${ref}」，请改用 id。`);
        }
      }
      if (!hit) {
        throw new HttpError(404, 'not-found', `没有这一项：${ref}`);
      }

      const rawItem = await vault.get(auth.accessToken, hit.id);
      if (hit.kind === 'doc') {
        const payload = rawItem.data == null
          ? { text: '' }
          : normalizeDocPayload(vault.unsealPayload(rawItem.data, cryptCtx(auth, hit.id)));
        return {
          kind: hit.kind,
          title: hit.title || hit.id,
          contentType: 'text/markdown; charset=utf-8',
          text: docToPlainText(payload),
        };
      }

      const payload = rawItem.data == null
        ? defaultEmptyPayloadForKind(hit.kind)
        : normalizeTablePayload(vault.unsealPayload(rawItem.data, cryptCtx(auth, hit.id)));
      return {
        kind: hit.kind,
        title: hit.title || hit.id,
        contentType: 'text/csv; charset=utf-8',
        text: tableToCsv(payload),
      };
    });

    const buf = Buffer.from(exported.text, 'utf8');
    res.writeHead(200, {
      'content-type': exported.contentType,
      'content-length': buf.length,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-notebook-kind': exported.kind,
      'x-notebook-title': encodeURIComponent(exported.title),
    });
    res.end(buf);
  }

  // ---------------- neco-drive 宿主机守护进程长轮询与桥接接口（/api/ai-desk/neco-drive/*） ----------------

  async function handleNecoDrivePoll(req, res) {
    const body = await readOptionalJsonBodyWithLimit(req, 64 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }

    let waitMs = necoDriveMaxWaitMs;
    if (body.waitMs !== undefined && body.waitMs !== null) {
      const n = Number(body.waitMs);
      if (!Number.isFinite(n) || n < 0) {
        throw new HttpError(400, 'bad-wait-ms', 'waitMs 必须是非负数字。');
      }
      waitMs = Math.max(0, Math.min(necoDriveMaxWaitMs, Math.floor(n)));
    }

    const nodeId = typeof body.nodeId === 'string' && body.nodeId.trim()
      ? body.nodeId.trim().slice(0, 128)
      : null;
    const diskFreeBytes = typeof body.diskFreeBytes === 'number' && Number.isFinite(body.diskFreeBytes) && body.diskFreeBytes >= 0
      ? Math.floor(body.diskFreeBytes)
      : null;

    const auth = await withMcpVaultAuth(req, async (a) => {
      requireInternalMcpTier(a);
      return a;
    });

    // 鉴权期间若客户端已提前断连，绝不出队 pendingJobs 或覆盖正常 waitingPoller
    // 注意：POST 请求体读完后 req.destroyed 在 Node 24 中已为 true，判客户端断连必须看 res/socket/req.aborted
    const isClientGone = () => Boolean(req.aborted || res.destroyed || res.writableEnded || res.socket?.destroyed);
    if (isClientGone()) {
      return;
    }

    const state = getNecoDriveState(auth.account.id);
    state.lastSeenAtMs = now();
    if (nodeId !== null) state.nodeId = nodeId;
    if (diskFreeBytes !== null) state.diskFreeBytes = diskFreeBytes;

    // 若队列已有待领任务，立即取出派发
    while (state.pendingJobs.length > 0) {
      const nextJob = state.pendingJobs.shift();
      if (!nextJob || nextJob.settled) continue;
      if (isClientGone()) {
        state.pendingJobs.unshift(nextJob);
        return;
      }
      state.activeJobs.set(nextJob.jobId, nextJob);
      return sendJson(res, 200, { ok: true, job: nextJob.wirePayload });
    }

    if (waitMs <= 0) {
      return sendJson(res, 200, { ok: true, job: null });
    }

    // 同一账号仅保留最新的挂起轮询者
    if (state.waitingPoller) {
      settleWaitingPoller(state, null);
    }

    await new Promise((resolveWait) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(timer);
        req.off('aborted', onDisconnect);
        res.off('close', onDisconnect);
        if (state.waitingPoller === poller) {
          state.waitingPoller = null;
        }
      };
      const finish = (jobPayload) => {
        if (done) return false;
        done = true;
        cleanup();
        if (isClientGone()) {
          resolveWait();
          return false;
        }
        sendJson(res, 200, { ok: true, job: jobPayload });
        resolveWait();
        return true;
      };
      const onDisconnect = () => {
        if (done) return;
        done = true;
        cleanup();
        resolveWait();
      };
      const timer = setTimeout(() => finish(null), waitMs);
      timer.unref?.();
      const poller = { finish };
      state.waitingPoller = poller;
      req.on('aborted', onDisconnect);
      res.on('close', onDisconnect);
    });
  }

  async function handleNecoDriveGetJobChunk(req, res, rawJobId, rawIndex) {
    const jobId = decodeItemIdParam(rawJobId);
    if (!/^\d+$/.test(rawIndex)) {
      throw new HttpError(400, 'bad-chunk-index', '分块序号必须是非负整数。');
    }
    const index = Number(rawIndex);

    const chunkAbort = new AbortController();
    const abortOnClose = () => {
      if (!res.writableEnded && !chunkAbort.signal.aborted) {
        chunkAbort.abort(new Error('client-disconnected'));
      }
    };
    res.on('close', abortOnClose);
    res.on('error', abortOnClose);
    req.on('aborted', abortOnClose);

    try {
      const plain = await withMcpVaultAuth(req, async (auth) => {
        requireInternalMcpTier(auth);
        const state = getNecoDriveState(auth.account.id);
        state.lastSeenAtMs = now();
        const job = state.activeJobs.get(jobId);
        if (!job || job.accountId !== auth.account.id || job.type !== 'pull_from_vault') {
          throw new HttpError(404, 'no-job', '找不到有效的 pull_from_vault 任务。');
        }
        if (index < 0 || index >= job.chunkCount) {
          throw new HttpError(400, 'bad-chunk-index', '分块序号越界。');
        }

        const streamRes = await vault.fetchBlobStream(auth.accessToken, job.blobId, {
          startChunk: index,
          endChunk: index,
          signal: chunkAbort.signal,
        });
        const frame = await readSingleChunkFrameFromStream(
          streamRes.body,
          CHUNK_PLAIN_BYTES + FRAME_OVERHEAD_BYTES,
          chunkAbort.signal,
        );
        try {
          return unsealBlobChunk(frame, {
            dataKey: auth.dataKey.key,
            keyId: auth.dataKey.keyId,
            accountId: auth.account.id,
            blobId: job.blobId,
            chunkIndex: index,
            isLast: index === job.chunkCount - 1,
          });
        } catch (err) {
          if (err instanceof KeyMismatch) {
            throw new VaultUnreadableError('该文件使用了不同的数据密钥，当前无法解密。', 'key-mismatch');
          }
          if (err instanceof Corrupt) {
            throw new VaultUnreadableError('该文件分块密文校验失败或已损坏。', 'corrupt');
          }
          throw err;
        }
      });

      if (chunkAbort.signal.aborted || res.destroyed) return;
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': plain.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(plain);
    } catch (err) {
      if (chunkAbort.signal.aborted || res.destroyed) return;
      throw err;
    } finally {
      res.off('close', abortOnClose);
      res.off('error', abortOnClose);
      req.off('aborted', abortOnClose);
    }
  }

  async function handleNecoDrivePutJobChunk(req, res, rawJobId, rawIndex, urlObj) {
    const jobId = decodeItemIdParam(rawJobId);
    if (!/^\d+$/.test(rawIndex)) {
      throw new HttpError(400, 'bad-chunk-index', '分块序号必须是非负整数。');
    }
    const index = Number(rawIndex);
    const rawIsLast = urlObj.searchParams.get('isLast');
    if (rawIsLast !== '0' && rawIsLast !== '1') {
      throw new HttpError(400, 'bad-is-last', 'isLast 查询参数必须为 0 或 1。');
    }
    const isLast = rawIsLast === '1';

    const plainBuf = await readRawBodyWithLimit(req, CHUNK_PLAIN_BYTES);

    await withMcpVaultAuth(req, async (auth) => {
      requireInternalMcpTier(auth);
      const state = getNecoDriveState(auth.account.id);
      state.lastSeenAtMs = now();
      const job = state.activeJobs.get(jobId);
      if (!job || job.accountId !== auth.account.id || job.type !== 'push_to_vault') {
        throw new HttpError(404, 'no-job', '找不到有效的 push_to_vault 任务。');
      }
      if (index < 0 || index >= job.chunkCount) {
        throw new HttpError(400, 'bad-chunk-index', '分块序号越界。');
      }
      const expectedIsLast = index === job.chunkCount - 1;
      if (isLast !== expectedIsLast) {
        throw new HttpError(400, 'bad-is-last', 'isLast 参数与分块序号不匹配。');
      }

      const frameBuf = sealBlobChunk(plainBuf, {
        dataKey: auth.dataKey.key,
        keyId: auth.dataKey.keyId,
        accountId: auth.account.id,
        blobId: job.blobId,
        chunkIndex: index,
        isLast,
      });
      await vault.putBlobChunk(auth.accessToken, job.uploadId, index, frameBuf);
    });

    sendJson(res, 200, { ok: true, index });
  }

  async function handleNecoDriveCompleteJob(req, res, rawJobId) {
    const jobId = decodeItemIdParam(rawJobId);
    const body = await readJsonBodyWithLimit(req, 64 * 1024);
    if (!isPlainObject(body) || typeof body.ok !== 'boolean') {
      throw new HttpError(400, 'bad-json', '请求体必须是包含布尔值 ok 的 JSON 对象。');
    }

    let pendingPushJob = null;
    try {
      await withMcpVaultAuth(req, async (auth) => {
        requireInternalMcpTier(auth);
        const state = getNecoDriveState(auth.account.id);
        state.lastSeenAtMs = now();
        const job = state.activeJobs.get(jobId);
        if (!job || job.accountId !== auth.account.id) {
          throw new HttpError(404, 'no-job', '找不到该进行中的 neco-drive 任务。');
        }

        if (body.ok !== true) {
          if (job.type === 'push_to_vault' && job.uploadId) {
            await vault.abortBlobUpload(auth.accessToken, job.uploadId).catch(() => {});
          }
          job.reject(
            new HttpError(
              502,
              'neco-drive-job-failed',
              String(body.error || 'neco-drive 任务执行失败。'),
              { error: 'neco-drive-job-failed' },
            ),
          );
          return;
        }

        if (job.type === 'pull_from_vault') {
          const reportedSha = typeof body.sha256 === 'string' ? body.sha256.trim().toLowerCase() : '';
          const reportedRef = typeof body.sourceRef === 'string' ? body.sourceRef.trim() : '';
          const expectedRef = `${job.sha256.slice(0, 2)}/${job.sha256}`;
          if (reportedSha !== job.sha256 || reportedRef !== expectedRef) {
            const mismatchErr = new HttpError(
              400,
              'bad-complete',
              'pull_from_vault 回执中的 sha256 或 sourceRef 与期望不一致。',
              { error: 'bad-complete' },
            );
            job.reject(mismatchErr);
            throw mismatchErr;
          }
          job.resolve({
            sourceRef: reportedRef,
            sha256: reportedSha,
            size: typeof body.size === 'number' ? body.size : job.size,
          });
          return;
        }

        if (job.type === 'push_to_vault') {
          pendingPushJob = job;
          try {
            const completeRes = await vault.completeBlobUpload(auth.accessToken, job.uploadId);
            job.resolve({
              blobId: job.blobId,
              blob: completeRes.blob,
              usage: completeRes.usage,
            });
          } catch (err) {
            // 若是短期 accessToken 过期导致的 401，交由外层 withMcpVaultAuth 刷新 token 后重试，切勿提前移除 activeJob
            if (err instanceof VaultHttpError && err.status === 401) {
              throw err;
            }
            job.reject(err);
            throw err;
          }
          return;
        }

        if (job.type === 'gc_blobs') {
          job.resolve({ deleted: Number(body.deleted ?? 0) });
          return;
        }

        job.resolve({ ok: true });
      });
    } catch (err) {
      if (pendingPushJob && !pendingPushJob.settled) {
        pendingPushJob.reject(err);
      }
      throw err;
    }

    sendJson(res, 200, { ok: true });
  }

  async function handleNecoDriveImportRegister(req, res) {
    const body = await readJsonBodyWithLimit(req, 256 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }

    const fileName = typeof body.fileName === 'string' ? body.fileName.trim() : '';
    if (!fileName || fileName.length > 260) {
      throw new HttpError(400, 'bad-file-name', 'fileName 必须是非空字符串。');
    }
    const title = typeof body.title === 'string' && body.title.trim()
      ? body.title.trim().slice(0, 200)
      : fileName;
    const mimeType = validateUploadMimeType(body.mimeType, fileName);
    const size = body.size;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      throw new HttpError(400, 'bad-size', 'size 必须是非负整数。');
    }
    const sha256 = typeof body.sha256 === 'string' ? body.sha256.trim().toLowerCase() : '';
    if (!FILE_SHA256_RE.test(sha256)) {
      throw new HttpError(400, 'bad-sha256', 'sha256 必须是 64 位小写十六进制摘要。');
    }
    const expectedRef = `${sha256.slice(0, 2)}/${sha256}`;
    const sourceRef = typeof body.sourceRef === 'string' ? body.sourceRef.trim() : '';
    if (!NECO_DRIVE_SOURCE_REF_RE.test(sourceRef) || sourceRef !== expectedRef) {
      throw new HttpError(400, 'bad-source-ref', 'sourceRef 必须为 <前2位hex>/<64位小写sha256> 且与 sha256 一致。');
    }

    let customId = null;
    if (body.id !== undefined && body.id !== null && body.id !== '') {
      if (typeof body.id !== 'string' || !CUSTOM_FILE_ID_RE.test(body.id.trim())) {
        throw new HttpError(400, 'bad-id', '自定义 id 必须以 file_ 开头且仅含字母数字下划线短横线。');
      }
      customId = body.id.trim();
    }

    const group = typeof body.group === 'string' && body.group.trim()
      ? body.group.trim().slice(0, 80)
      : undefined;
    const summary = typeof body.summary === 'string' && body.summary.trim()
      ? body.summary.trim().slice(0, 1000)
      : undefined;

    if (body.protected !== undefined && typeof body.protected !== 'boolean') {
      throw new HttpError(400, 'bad-protected', 'protected 必须是布尔值。');
    }
    const isProtected = body.protected === true;

    let access = 'normal';
    if (body.access !== undefined && body.access !== null && body.access !== '') {
      if (!isFileAccess(body.access)) {
        throw new HttpError(400, 'bad-access', 'access 仅支持 normal 或 secret。');
      }
      access = body.access;
    }

    let cacheUpload = null;
    if (body.cacheUpload !== undefined && body.cacheUpload !== null) {
      if (!isPlainObject(body.cacheUpload)) {
        throw new HttpError(400, 'bad-cache-upload', 'cacheUpload 必须是对象。');
      }
      const uploadId = typeof body.cacheUpload.uploadId === 'string' ? body.cacheUpload.uploadId.trim() : '';
      const blobId = typeof body.cacheUpload.blobId === 'string' ? body.cacheUpload.blobId.trim() : '';
      if (!uploadId || !BLOB_ID_RE.test(blobId)) {
        throw new HttpError(400, 'bad-cache-upload', 'cacheUpload 必须包含有效的 uploadId 与 blobId。');
      }
      cacheUpload = { uploadId, blobId };
    }

    const result = await withMcpVaultAuth(req, async (auth) => {
      requireInternalMcpTier(auth);
      const state = getNecoDriveState(auth.account.id);
      state.lastSeenAtMs = now();

      const resolveImportTarget = (files) => {
        if (customId) {
          const byIdIdx = files.findIndex((f) => f.id === customId);
          if (byIdIdx >= 0) {
            if (files[byIdIdx].backend !== 'neco-linux') {
              throw new HttpError(
                409,
                'id-conflict',
                `文件 id「${customId}」已存在于其他存储后端（${files[byIdIdx].backend}），禁止重复注册。`,
                { error: 'id-conflict' },
              );
            }
            return byIdIdx;
          }
        }
        return files.findIndex(
          (f) =>
            f.backend === 'neco-linux'
            && f.sha256 === sha256
            && (f.group || '') === (group || '')
            && f.title === title,
        );
      };

      const assertCanMutateExisting = (existing) => {
        if (!existing) return;
        if (existing.protected === true) {
          throw new HttpError(
            403,
            'file-protected',
            '该文件已开启防修改保护（protected），禁止通过 import-register 覆盖或修改。请先在 AI Desk 网页端手动解除保护。',
            { error: 'file-protected' },
          );
        }
        if (body.protected !== undefined && isProtected !== Boolean(existing.protected)) {
          throw new HttpError(
            403,
            'file-protected',
            '仅限 AI Desk 网页端修改既有文件的防修改保护（protected）状态。',
            { error: 'file-protected' },
          );
        }
        if (body.access !== undefined && access !== (existing.access || 'normal')) {
          throw new HttpError(
            403,
            'file-protected',
            '仅限 AI Desk 网页端修改既有文件的保密级别（access）。',
            { error: 'file-protected' },
          );
        }
      };

      // 提交缓存块前先预检 ID 冲突与保护锁，拦截时立即取消未提交分块上传
      try {
        const preSnap = await readFilesManifestSafe(auth);
        const preIdx = resolveImportTarget(preSnap.files);
        if (preIdx >= 0) {
          assertCanMutateExisting(preSnap.files[preIdx]);
        }
      } catch (err) {
        if (cacheUpload) {
          await vault.abortBlobUpload(auth.accessToken, cacheUpload.uploadId).catch(() => {});
        }
        throw err;
      }

      const nowIso = new Date(now()).toISOString();
      let cache = makeEmptyCache();
      let cacheUploadCommitted = false;
      if (cacheUpload) {
        await evictExternalCacheIfNeeded(auth, {
          neededBytes: size,
          isCacheAdd: true,
        }).catch(() => {});
        await vault.completeBlobUpload(auth.accessToken, cacheUpload.uploadId);
        cacheUploadCommitted = true;
        cache = {
          state: 'resident',
          blobId: cacheUpload.blobId,
          cachedSha256: sha256,
          cachedAt: nowIso,
          lastAccessedAt: nowIso,
        };
      }

      let replacedOldCacheBlobId = null;
      let updated;
      try {
        updated = await updateFilesManifestWithRetry(auth, (files) => {
          const nextFiles = files.map((f) => ({ ...f }));
          const idx = resolveImportTarget(nextFiles);
          const deduplicated = idx >= 0;
          const existing = deduplicated ? nextFiles[idx] : null;
          assertCanMutateExisting(existing);

          if (!deduplicated && customId && nextFiles.some((f) => f.id === customId)) {
            throw new HttpError(
              409,
              'id-conflict',
              `文件 id「${customId}」已存在，禁止重复注册。`,
              { error: 'id-conflict' },
            );
          }

          if (existing?.cache?.blobId && cacheUpload && existing.cache.blobId !== cacheUpload.blobId) {
            replacedOldCacheBlobId = existing.cache.blobId;
          }
          const effectiveCache = cacheUpload
            ? cache
            : (existing?.cache ? { ...existing.cache } : makeEmptyCache());

          const entry = {
            id: existing ? existing.id : (customId || `file_${randomBytes(8).toString('hex')}`),
            backend: 'neco-linux',
            sourceRef,
            blobId: null,
            rev: existing ? (existing.rev || 1) + 1 : 1,
            protected: existing ? Boolean(existing.protected) : isProtected,
            access: existing ? (existing.access || 'normal') : access,
            cache: effectiveCache,
            title,
            fileName,
            mimeType,
            size,
            sha256,
            ...(group !== undefined ? { group } : (existing?.group ? { group: existing.group } : {})),
            ...(summary !== undefined ? { summary } : (existing?.summary ? { summary: existing.summary } : {})),
            previewBlobId: existing?.previewBlobId ?? null,
            ...(existing?.previewSize !== undefined ? { previewSize: existing.previewSize } : {}),
            createdAt: existing?.createdAt || nowIso,
            updatedAt: nowIso,
          };

          if (deduplicated) {
            nextFiles[idx] = entry;
          } else {
            nextFiles.push(entry);
          }
          return { nextFiles, file: entry, deduplicated };
        });
      } catch (err) {
        if (cacheUploadCommitted && cacheUpload?.blobId) {
          await deleteBlobIgnore404(auth, cacheUpload.blobId);
        }
        throw err;
      }

      if (replacedOldCacheBlobId) {
        await deleteBlobIgnore404(auth, replacedOldCacheBlobId);
      }
      if (cacheUpload) {
        await evictExternalCacheIfNeeded(auth, {
          protectFileIds: new Set([updated.file.id]),
          protectBlobIds: new Set([cacheUpload.blobId]),
        }).catch(() => {});
      }

      return {
        ok: true,
        file: updated.file,
        deduplicated: updated.deduplicated,
      };
    });

    sendJson(res, 200, result);
  }

  async function handleNecoDriveActiveRefs(req, res) {
    const result = await withMcpVaultAuth(req, async (auth) => {
      requireInternalMcpTier(auth);
      const state = getNecoDriveState(auth.account.id);
      state.lastSeenAtMs = now();
      const snap = await readFilesManifestSafe(auth);
      const refSet = new Set();
      for (const f of snap.files) {
        if (f.backend === 'neco-linux' && typeof f.sourceRef === 'string' && f.sourceRef) {
          refSet.add(f.sourceRef);
        }
      }
      return {
        ok: true,
        manifestVersion: snap.version,
        sourceRefs: [...refSet],
      };
    });
    sendJson(res, 200, result);
  }

  // ---------------- 浏览器会话文件接口（/api/ai-desk/files*） ----------------

  async function handleListFiles(req, res) {
    const sessionToken = requireSessionToken(req);
    const result = await withVaultAuth(sessionToken, async (auth) => {
      const [snap, usage] = await Promise.all([
        readFilesManifestSafe(auth),
        vault.getBlobUsage(auth.accessToken).catch(emptyBlobUsage),
      ]);
      const sorted = sortFilesByUpdatedDesc(snap.files);
      return {
        ok: true,
        files: sorted.filter(file => !file.assistantLocks?.length),
        usage,
        necoDrive: getNecoDriveStatus(auth.account.id),
        cacheUsageBytes: computeExternalCacheUsageBytes(sorted),
      };
    });
    sendJson(res, 200, result);
  }

  async function handlePatchFile(req, res, rawFileId) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const fileId = decodeItemIdParam(rawFileId);
    const body = await readJsonBodyWithLimit(req, 64 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }

    const hasTitle = Object.prototype.hasOwnProperty.call(body, 'title');
    const hasGroup = Object.prototype.hasOwnProperty.call(body, 'group');
    const hasSummary = Object.prototype.hasOwnProperty.call(body, 'summary');
    const hasProtected = Object.prototype.hasOwnProperty.call(body, 'protected');
    const hasAccess = Object.prototype.hasOwnProperty.call(body, 'access');
    if (!hasTitle && !hasGroup && !hasSummary && !hasProtected && !hasAccess) {
      throw new HttpError(400, 'bad-payload', '至少需要提供 title、group、summary、protected 或 access 中的一项。');
    }

    let nextTitle;
    if (hasTitle) {
      if (typeof body.title !== 'string' || !body.title.trim()) {
        throw new HttpError(400, 'bad-title', '文件标题不能为空。');
      }
      nextTitle = body.title.trim().slice(0, 200);
    }
    let nextGroup;
    if (hasGroup) {
      if (body.group !== null && typeof body.group !== 'string') {
        throw new HttpError(400, 'bad-group', '分组必须是字符串。');
      }
      nextGroup = typeof body.group === 'string' ? body.group.trim().slice(0, 80) : '';
    }
    let nextSummary;
    if (hasSummary) {
      if (body.summary !== null && typeof body.summary !== 'string') {
        throw new HttpError(400, 'bad-summary', '摘要必须是字符串。');
      }
      nextSummary = typeof body.summary === 'string' ? body.summary.trim().slice(0, 1000) : '';
    }
    let nextProtected;
    if (hasProtected) {
      if (typeof body.protected !== 'boolean') {
        throw new HttpError(400, 'bad-protected', 'protected 必须是布尔值。');
      }
      nextProtected = body.protected;
    }
    let nextAccess;
    if (hasAccess) {
      if (!isFileAccess(body.access)) {
        throw new HttpError(400, 'bad-access', 'access 仅支持 normal 或 secret。');
      }
      nextAccess = body.access;
    }

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const updated = await updateFilesManifestWithRetry(auth, (files) => {
        const idx = files.findIndex((f) => f.id === fileId);
        if (idx < 0) {
          throw new HttpError(404, 'not-found', '找不到该文件。');
        }
        const nextFiles = files.map((f) => ({ ...f }));
        const cur = { ...nextFiles[idx] };
        if (cur.assistantLocks?.length) {
          throw new HttpError(409, 'secret-attachment', '请先解除消息保密再修改附件。');
        }
        const effectiveAccess = hasAccess ? nextAccess : (cur.access || 'normal');
        if (isForbiddenSecretBackend(effectiveAccess, cur.backend)) {
          throw new HttpError(
            400,
            'secret-backend-forbidden',
            '保密文件（secret）禁止存储在 Google Drive。',
            { error: 'secret-backend-forbidden' },
          );
        }
        if (hasTitle) cur.title = nextTitle;
        if (hasGroup) {
          if (nextGroup) cur.group = nextGroup;
          else delete cur.group;
        }
        if (hasSummary) {
          if (nextSummary) cur.summary = nextSummary;
          else delete cur.summary;
        }
        if (hasProtected) cur.protected = nextProtected;
        if (hasAccess) cur.access = nextAccess;
        cur.rev = (cur.rev || 1) + 1;
        cur.updatedAt = new Date(now()).toISOString();
        nextFiles[idx] = cur;
        return { nextFiles, file: cur };
      });
      return { ok: true, file: updated.file };
    });

    sendJson(res, 200, result);
  }

  async function handleDeleteFile(req, res, rawFileId) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: false });
    const fileId = decodeItemIdParam(rawFileId);

    const result = await withVaultAuth(sessionToken, async (auth) => {
      // 预检保护状态与 neco-drive 在线要求
      const preSnap = await readFilesManifestSafe(auth);
      const preTarget = preSnap.files.find((f) => f.id === fileId);
      if (!preTarget) {
        throw new HttpError(404, 'not-found', '找不到该文件。');
      }
      if (preTarget.protected === true) {
        throw new HttpError(
          403,
          'file-protected',
          '该文件已开启防修改保护（protected），请先解除保护后再删除。',
          { error: 'file-protected' },
        );
      }
      if (preTarget.backend === 'neco-linux' && preTarget.sourceRef) {
        const stillReferenced = preSnap.files.some(
          (f) => f.id !== fileId && f.backend === 'neco-linux' && f.sourceRef === preTarget.sourceRef,
        );
        if (!stillReferenced) {
          requireNecoDriveOnline(
            auth.account.id,
            '该文件存储在 neco-linux，宿主机离线暂时无法安全删除回收本地块。',
          );
        }
      }

      const updated = await updateFilesManifestWithRetry(auth, (files) => {
        const idx = files.findIndex((f) => f.id === fileId);
        if (idx < 0) {
          throw new HttpError(404, 'not-found', '找不到该文件。');
        }
        const removed = files[idx];
        if (removed.protected === true) {
          throw new HttpError(
            403,
            'file-protected',
            '该文件已开启防修改保护（protected），请先解除保护后再删除。',
            { error: 'file-protected' },
          );
        }
        const nextFiles = files.filter((f) => f.id !== fileId);
        const shouldGcSourceRef = Boolean(
          removed.backend === 'neco-linux'
          && removed.sourceRef
          && !nextFiles.some((f) => f.backend === 'neco-linux' && f.sourceRef === removed.sourceRef),
        );
        return { nextFiles, removed, shouldGcSourceRef };
      });

      cacheTouchTimestamps.delete(`${auth.account.id}:${fileId}`);
      const blobsToDelete = new Set();
      if (updated.removed.blobId) blobsToDelete.add(updated.removed.blobId);
      if (updated.removed.cache?.blobId) blobsToDelete.add(updated.removed.cache.blobId);
      if (updated.removed.previewBlobId) blobsToDelete.add(updated.removed.previewBlobId);

      let usage = null;
      for (const bid of blobsToDelete) {
        const nextUsage = await deleteBlobIgnore404(auth, bid);
        if (nextUsage) usage = nextUsage;
      }

      if (updated.shouldGcSourceRef && isNecoDriveOnline(auth.account.id)) {
        await dispatchNecoDriveJob(auth.account.id, {
          type: 'gc_blobs',
          wirePayload: { unreferencedSourceRefs: [updated.removed.sourceRef] },
        }).promise.catch(() => {});
      }

      if (!usage) {
        usage = await vault.getBlobUsage(auth.accessToken).catch(emptyBlobUsage);
      }
      return {
        ok: true,
        deleted: true,
        id: fileId,
        usage,
      };
    });

    sendJson(res, 200, result);
  }

  async function handleTransferFiles(req, res) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 64 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }

    const rawIds = body.ids;
    if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > MAX_TRANSFER_IDS) {
      throw new HttpError(400, 'bad-ids', `ids 必须是包含 1..${MAX_TRANSFER_IDS} 个文件 id 的数组。`);
    }
    const ids = [];
    const seenIds = new Set();
    for (const rawId of rawIds) {
      if (typeof rawId !== 'string' || !rawId.trim()) {
        throw new HttpError(400, 'bad-ids', 'ids 数组中存在空或非字符串项。');
      }
      const clean = rawId.trim();
      if (!seenIds.has(clean)) {
        seenIds.add(clean);
        ids.push(clean);
      }
    }

    const targetBackend = typeof body.targetBackend === 'string' ? body.targetBackend.trim() : '';
    if (targetBackend === 'google-drive') {
      throw new HttpError(400, 'unsupported-backend', 'Google Drive 云盘即将支持，暂不可转移。', {
        error: 'unsupported-backend',
      });
    }
    if (targetBackend !== 'visuhive' && targetBackend !== 'neco-linux') {
      throw new HttpError(400, 'bad-backend', '目标云盘仅支持 visuhive 或 neco-linux。', {
        error: 'bad-backend',
      });
    }

    const runWithAuth = (fn) => withVaultAuth(sessionToken, fn);
    const transferred = [];
    const skipped = [];

    for (const fileId of ids) {
      const { file, accountId } = await runWithAuth(async (auth) => {
        const snap = await readFilesManifestSafe(auth);
        const found = snap.files.find((f) => f.id === fileId);
        if (!found) {
          throw new HttpError(404, 'not-found', `找不到文件：${fileId}`);
        }
        return { file: found, accountId: auth.account.id };
      });

      if (file.backend === targetBackend) {
        skipped.push(fileId);
        continue;
      }
      if (isForbiddenSecretBackend(file.access, targetBackend)) {
        throw new HttpError(400, 'secret-backend-forbidden', '保密文件禁止转移至目标云盘。', {
          error: 'secret-backend-forbidden',
        });
      }

      if (file.backend === 'visuhive' && targetBackend === 'neco-linux') {
        requireNecoDriveOnline(
          accountId,
          '宿主机 neco-drive 离线，暂时无法转移到 neco-linux。',
        );
        if (!file.blobId || !FILE_SHA256_RE.test(file.sha256)) {
          throw new HttpError(400, 'bad-file-state', `文件「${file.title}」缺少云端密文块或 SHA-256，无法转移。`);
        }

        const pullRes = await dispatchPullFromVault(accountId, {
          fileId: file.id,
          blobId: file.blobId,
          size: file.size,
          sha256: file.sha256,
        }).promise;
        const confirmedSourceRef = pullRes.sourceRef;
        const oldBlobId = file.blobId;
        const keepAsCache = file.size <= autoCacheMaxBytes;
        const nowIso = new Date(now()).toISOString();
        const nextCache = keepAsCache
          ? { state: 'resident', blobId: oldBlobId, cachedSha256: file.sha256, cachedAt: nowIso, lastAccessedAt: nowIso }
          : makeEmptyCache();

        const updated = await runWithAuth((auth) =>
          updateFilesManifestWithRetry(auth, (files) => {
            const idx = files.findIndex((f) => f.id === fileId);
            if (idx < 0) throw new HttpError(404, 'not-found', `找不到文件：${fileId}`);
            const cur = files[idx];
            if (cur.backend === 'neco-linux') {
              return { skipWrite: true, nextFiles: files, file: cur, alreadyDone: true };
            }
            if (cur.backend !== 'visuhive' || cur.blobId !== oldBlobId || cur.sha256 !== file.sha256) {
              throw new HttpError(409, 'conflict', '文件在转移期间已被并发修改，请刷新后重试。', {
                error: 'conflict',
              });
            }
            const nextFiles = files.map((f) => ({ ...f }));
            const nextItem = {
              ...cur,
              backend: 'neco-linux',
              sourceRef: confirmedSourceRef,
              blobId: null,
              cache: nextCache,
              rev: (cur.rev || 1) + 1,
              updatedAt: nowIso,
            };
            nextFiles[idx] = nextItem;
            return { nextFiles, file: nextItem, alreadyDone: false };
          }),
        );

        if (!updated.alreadyDone) {
          if (keepAsCache) {
            await runWithAuth((auth) =>
              evictExternalCacheIfNeeded(auth, {
                protectFileIds: new Set([file.id]),
                protectBlobIds: new Set([oldBlobId]),
              }),
            ).catch(() => {});
          } else {
            await runWithAuth((auth) => deleteBlobIgnore404(auth, oldBlobId)).catch(() => {});
          }
        }
        transferred.push(updated.file);
        continue;
      }

      if (file.backend === 'neco-linux' && targetBackend === 'visuhive') {
        if (file.size > maxFileBytes) {
          throw new HttpError(
            413,
            'blob-too-large',
            `文件「${file.title}」大小超过 VisuHive 云端单文件上限（${maxFileBytes} 字节）。`,
            { error: 'blob-too-large' },
          );
        }

        const canZeroCopy = isCacheResidentAndValid(file);
        let promotedBlobId = null;

        if (canZeroCopy) {
          promotedBlobId = file.cache.blobId;
        } else {
          requireNecoDriveOnline(
            accountId,
            '该文件当前未缓存且宿主机 neco-drive 离线，无法转回 VisuHive 云端主存。',
          );
          await runWithAuth((auth) =>
            evictExternalCacheIfNeeded(auth, {
              neededBytes: file.size,
              isCacheAdd: false,
            }),
          ).catch(() => {});

          const { uploadId, newBlobId, chunkCount } = await runWithAuth(async (auth) => {
            const curUsage = await vault.getBlobUsage(auth.accessToken).catch(emptyBlobUsage);
            const needEnc = computeTotalEncBytes(file.size);
            const limit = curUsage.limitBytes > 0 ? curUsage.limitBytes : maxAccountBlobBytes;
            if ((Number(curUsage.usedBytes) || 0) + needEnc > limit) {
              throw new HttpError(507, 'quota-exceeded', 'VisuHive 云端主存配额不足，无法转回。', {
                error: 'quota-exceeded',
              });
            }

            const blobIdCandidate = `blob_${randomBytes(16).toString('hex')}`;
            const cc = computeChunkCount(file.size);
            const upload = await vault.initBlobUpload(auth.accessToken, {
              blobId: blobIdCandidate,
              totalPlainBytes: file.size,
              chunkCount: cc,
            });
            return { uploadId: upload.uploadId, newBlobId: blobIdCandidate, chunkCount: cc };
          });

          const abortTransferUploadFresh = () =>
            runWithAuth((auth) => vault.abortBlobUpload(auth.accessToken, uploadId)).catch(() => {});

          try {
            await dispatchPushToVault(accountId, {
              fileId: file.id,
              sourceRef: file.sourceRef,
              size: file.size,
              sha256: file.sha256,
              chunkCount,
              uploadId,
              blobId: newBlobId,
              onTimeoutCleanup: abortTransferUploadFresh,
            }).promise;
            promotedBlobId = newBlobId;
          } catch (err) {
            await abortTransferUploadFresh();
            throw err;
          }
        }

        const oldSourceRef = file.sourceRef;
        const nowIso = new Date(now()).toISOString();

        let updated;
        try {
          updated = await runWithAuth((auth) =>
            updateFilesManifestWithRetry(auth, (files) => {
              const idx = files.findIndex((f) => f.id === fileId);
              if (idx < 0) throw new HttpError(404, 'not-found', `找不到文件：${fileId}`);
              const cur = files[idx];
              if (cur.backend === 'visuhive') {
                return { skipWrite: true, nextFiles: files, file: cur, shouldGcOldRef: false, staleCacheBlobId: null, alreadyDone: true };
              }
              if (cur.backend !== 'neco-linux' || cur.sha256 !== file.sha256 || cur.sourceRef !== oldSourceRef) {
                throw new HttpError(409, 'conflict', '文件在转移期间已被并发修改，请刷新后重试。', {
                  error: 'conflict',
                });
              }
              if (canZeroCopy) {
                if (!isCacheResidentAndValid(cur) || cur.cache.blobId !== promotedBlobId) {
                  throw new HttpError(
                    409,
                    'cache-evicted',
                    '外部缓存已在并发操作中被淘汰或变更，请重试以从 neco-linux 重新拉取。',
                    { error: 'cache-evicted' },
                  );
                }
              }
              const staleCacheBlobId = !canZeroCopy && cur.cache?.blobId && cur.cache.blobId !== promotedBlobId
                ? cur.cache.blobId
                : null;
              const nextFiles = files.map((f) => ({ ...f }));
              const nextItem = {
                ...cur,
                backend: 'visuhive',
                blobId: promotedBlobId,
                sourceRef: null,
                cache: null,
                rev: (cur.rev || 1) + 1,
                updatedAt: nowIso,
              };
              nextFiles[idx] = nextItem;
              const shouldGcOldRef = Boolean(
                oldSourceRef
                && !nextFiles.some((f) => f.backend === 'neco-linux' && f.sourceRef === oldSourceRef),
              );
              return { nextFiles, file: nextItem, shouldGcOldRef, staleCacheBlobId, alreadyDone: false };
            }),
          );
        } catch (err) {
          if (!canZeroCopy && promotedBlobId) {
            await runWithAuth((auth) => deleteBlobIgnore404(auth, promotedBlobId)).catch(() => {});
          }
          throw err;
        }

        if (updated.alreadyDone) {
          if (!canZeroCopy && promotedBlobId && updated.file.blobId !== promotedBlobId) {
            await runWithAuth((auth) => deleteBlobIgnore404(auth, promotedBlobId)).catch(() => {});
          }
        } else {
          cacheTouchTimestamps.delete(`${accountId}:${fileId}`);
          if (updated.staleCacheBlobId) {
            await runWithAuth((auth) => deleteBlobIgnore404(auth, updated.staleCacheBlobId)).catch(() => {});
          }
          if (updated.shouldGcOldRef && isNecoDriveOnline(accountId)) {
            await dispatchNecoDriveJob(accountId, {
              type: 'gc_blobs',
              wirePayload: { unreferencedSourceRefs: [oldSourceRef] },
            }).promise.catch(() => {});
          }
        }

        transferred.push(updated.file);
        continue;
      }

      throw new HttpError(400, 'unsupported-backend', `暂不支持从 ${file.backend} 转移到 ${targetBackend}。`, {
        error: 'unsupported-backend',
      });
    }

    const usage = await runWithAuth((auth) => vault.getBlobUsage(auth.accessToken)).catch(emptyBlobUsage);
    const result = {
      ok: true,
      transferred,
      skipped,
      usage,
    };

    sendJson(res, 200, result);
  }

  async function handleGetFileContent(req, res, rawFileId, urlObj) {
    const sessionToken = requireSessionToken(req);
    const fileId = decodeItemIdParam(rawFileId);
    const reqDisposition = String(urlObj.searchParams.get('disposition') || '').trim().toLowerCase();
    const usePreview = urlObj.searchParams.get('preview') === '1' || urlObj.searchParams.get('preview') === 'true';
    const rangeHeader = typeof req.headers.range === 'string' && req.headers.range.trim()
      ? req.headers.range.trim()
      : null;

    // 监听下游客户端提前断连，立即取消上游 Vault HTTP 流并解除 drain 背压等待
    const streamAbort = new AbortController();
    const abortIfEarlyClose = () => {
      if (!res.writableEnded && !streamAbort.signal.aborted) {
        streamAbort.abort(new Error('client-disconnected'));
      }
    };
    res.on('close', abortIfEarlyClose);
    res.on('error', abortIfEarlyClose);
    req.on('aborted', abortIfEarlyClose);

    try {
      const runWithBrowserAuth = (fn) => withVaultAuth(sessionToken, fn);
      const { file, accountId } = await runWithBrowserAuth(async (auth) => {
        const snap = await readFilesManifestSafe(auth);
        const found = snap.files.find((f) => f.id === fileId);
        if (!found || (found.assistantLocks?.length && urlObj.searchParams.get('includeSecret') !== '1')) {
          throw new HttpError(404, 'not-found', '找不到该文件。');
        }
        return { file: found, accountId: auth.account.id };
      });

      const targetBlobId = await resolveReadableBlobId(runWithBrowserAuth, accountId, file, { usePreview });

      const ctx = await runWithBrowserAuth(async (auth) => {

        // 严格 RFC token/token MIME 白名单清洗，非法值一律回退 application/octet-stream，防 Header 注入与 500
        const effectiveMime = usePreview
          ? 'application/pdf'
          : sanitizeMimeType(file.mimeType, 'application/octet-stream');

        // 防存储型 XSS 硬红线：仅白名单 PDF/光栅图片且未指定 attachment 时允许 inline
        const allowInline = INLINE_SAFE_MIMES.has(effectiveMime) && reqDisposition !== 'attachment';
        const downloadName = usePreview
          ? `${path.basename(file.fileName, path.extname(file.fileName)) || file.id}.pdf`
          : file.fileName;

        const baseHeaders = {
          'content-type': effectiveMime,
          'accept-ranges': 'bytes',
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
          'content-disposition': formatContentDisposition(allowInline ? 'inline' : 'attachment', downloadName),
          'content-security-policy': allowInline ? INLINE_CONTENT_CSP : ATTACHMENT_CONTENT_CSP,
        };

        let totalSize = usePreview
          ? (Number.isSafeInteger(file.previewSize) && file.previewSize >= 0 ? file.previewSize : null)
          : file.size;
        let streamRes = null;

        if (rangeHeader) {
          if (totalSize === null) {
            const probe = await vault.fetchBlobStream(auth.accessToken, targetBlobId, {
              startChunk: 0,
              endChunk: 0,
              signal: streamAbort.signal,
            });
            totalSize = Number.isFinite(probe.sizePlain) ? probe.sizePlain : 0;
            const parsedProbeRange = parseByteRange(rangeHeader, totalSize);
            if (!parsedProbeRange.valid) {
              await cancelWebStreamQuietly(probe.body);
              return { kind: '416', totalSize, baseHeaders };
            }
            const sc = Math.floor(parsedProbeRange.start / CHUNK_PLAIN_BYTES);
            const ec = Math.floor(parsedProbeRange.end / CHUNK_PLAIN_BYTES);
            if (sc === 0 && ec === 0) {
              streamRes = probe;
            } else {
              await cancelWebStreamQuietly(probe.body);
              streamRes = await vault.fetchBlobStream(auth.accessToken, targetBlobId, {
                startChunk: sc,
                endChunk: ec,
                signal: streamAbort.signal,
              });
            }
            return {
              kind: 'stream',
              auth,
              targetBlobId,
              baseHeaders,
              streamRes,
              isPartial: true,
              rangeStart: parsedProbeRange.start,
              rangeEnd: parsedProbeRange.end,
              totalSize,
              startChunk: sc,
              endChunk: ec,
            };
          }

          const parsedRange = parseByteRange(rangeHeader, totalSize);
          if (!parsedRange.valid) {
            return { kind: '416', totalSize, baseHeaders };
          }
          const sc = Math.floor(parsedRange.start / CHUNK_PLAIN_BYTES);
          const ec = Math.floor(parsedRange.end / CHUNK_PLAIN_BYTES);
          streamRes = await vault.fetchBlobStream(auth.accessToken, targetBlobId, {
            startChunk: sc,
            endChunk: ec,
            signal: streamAbort.signal,
          });
          return {
            kind: 'stream',
            auth,
            targetBlobId,
            baseHeaders,
            streamRes,
            isPartial: true,
            rangeStart: parsedRange.start,
            rangeEnd: parsedRange.end,
            totalSize: Number.isFinite(streamRes.sizePlain) ? streamRes.sizePlain : totalSize,
            startChunk: sc,
            endChunk: ec,
          };
        }

        const initChunkCount = totalSize !== null ? computeChunkCount(totalSize) : null;
        streamRes = await vault.fetchBlobStream(
          auth.accessToken,
          targetBlobId,
          {
            ...(initChunkCount !== null ? { startChunk: 0, endChunk: initChunkCount - 1 } : {}),
            signal: streamAbort.signal,
          },
        );
        const resolvedTotal = Number.isFinite(streamRes.sizePlain) ? streamRes.sizePlain : (totalSize ?? 0);
        const resolvedChunkCount = Number.isFinite(streamRes.chunkCount)
          ? streamRes.chunkCount
          : computeChunkCount(resolvedTotal);

        return {
          kind: 'stream',
          auth,
          targetBlobId,
          baseHeaders,
          streamRes,
          isPartial: false,
          rangeStart: 0,
          rangeEnd: resolvedTotal > 0 ? resolvedTotal - 1 : -1,
          totalSize: resolvedTotal,
          startChunk: 0,
          endChunk: resolvedChunkCount - 1,
        };
      });

      if (streamAbort.signal.aborted || res.destroyed) {
        if (ctx.kind === 'stream') {
          await cancelWebStreamQuietly(ctx.streamRes?.body);
        }
        return;
      }

      if (ctx.kind === '416') {
        res.writeHead(416, {
          'content-range': `bytes */${ctx.totalSize}`,
          'accept-ranges': 'bytes',
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
        });
        res.end();
        return;
      }

      const {
        auth,
        baseHeaders,
        streamRes,
        isPartial,
        rangeStart,
        rangeEnd,
        totalSize,
        startChunk,
        endChunk,
      } = ctx;

      const totalChunks = Number.isFinite(streamRes.chunkCount)
        ? streamRes.chunkCount
        : computeChunkCount(totalSize);
      const contentLength = isPartial ? (rangeEnd - rangeStart + 1) : totalSize;
      const responseStatus = isPartial ? 206 : 200;
      const responseHeaders = {
        ...baseHeaders,
        'content-length': String(contentLength),
        ...(isPartial ? { 'content-range': `bytes ${rangeStart}-${rangeEnd}/${totalSize}` } : {}),
      };

      if (req.method === 'HEAD') {
        await cancelWebStreamQuietly(streamRes.body);
        res.writeHead(responseStatus, responseHeaders);
        res.end();
        return;
      }

      if (!streamRes.body) {
        throw new VaultUnreadableError('密文数据流为空。', 'corrupt');
      }

      const reader = streamRes.body.getReader();
      const cancelReaderOnAbort = () => {
        reader.cancel('client-disconnected').catch(() => {});
      };
      streamAbort.signal.addEventListener('abort', cancelReaderOnAbort, { once: true });

      const pendingChunks = [];
      let pendingLen = 0;
      let currentChunk = startChunk;
      let headersSent = false;
      let streamFinished = false;

      try {
        while (true) {
          if (streamAbort.signal.aborted || res.destroyed) {
            return;
          }
          const { done, value } = await reader.read();
          if (done) {
            streamFinished = true;
            break;
          }
          if (streamAbort.signal.aborted || res.destroyed) {
            return;
          }

          const pkt = Buffer.isBuffer(value) ? value : Buffer.from(value);
          if (pkt.length > 0) {
            pendingChunks.push(pkt);
            pendingLen += pkt.length;
          }

          while (currentChunk <= endChunk) {
            const expPlainLen = expectedChunkPlainLen(totalSize, currentChunk, totalChunks);
            const expFrameLen = expPlainLen + FRAME_OVERHEAD_BYTES;
            if (pendingLen < expFrameLen) break;

            const frameBuf = takeExactBytes(pendingChunks, expFrameLen);
            pendingLen -= expFrameLen;

            let plain;
            try {
              plain = unsealBlobChunk(frameBuf, {
                dataKey: auth.dataKey.key,
                keyId: auth.dataKey.keyId,
                accountId: auth.account.id,
                blobId: targetBlobId,
                chunkIndex: currentChunk,
                isLast: currentChunk === totalChunks - 1,
              });
            } catch (err) {
              if (err instanceof KeyMismatch) {
                throw new VaultUnreadableError('该文件使用了不同的数据密钥，当前无法解密。', 'key-mismatch');
              }
              if (err instanceof Corrupt) {
                throw new VaultUnreadableError('该文件密文校验失败或已损坏。', 'corrupt');
              }
              throw err;
            }

            if (streamAbort.signal.aborted || res.destroyed) {
              return;
            }

            if (!headersSent) {
              res.writeHead(responseStatus, responseHeaders);
              headersSent = true;
            }

            if (plain.length > 0 && rangeEnd >= rangeStart) {
              const chunkGlobalStart = currentChunk * CHUNK_PLAIN_BYTES;
              const sliceStart = Math.max(0, rangeStart - chunkGlobalStart);
              const sliceEnd = Math.min(plain.length, rangeEnd - chunkGlobalStart + 1);
              if (sliceEnd > sliceStart) {
                const outSlice = plain.subarray(sliceStart, sliceEnd);
                if (!res.write(outSlice)) {
                  await once(res, 'drain', { signal: streamAbort.signal });
                }
              }
            }
            currentChunk += 1;
          }
        }

        if (streamAbort.signal.aborted || res.destroyed) {
          return;
        }

        if (currentChunk <= endChunk || pendingLen !== 0) {
          throw new VaultUnreadableError('密文数据流提前截断或存在多余尾部字节。', 'corrupt');
        }

        if (!headersSent) {
          res.writeHead(responseStatus, responseHeaders);
          headersSent = true;
        }
        res.end();
      } catch (err) {
        if (streamAbort.signal.aborted || res.destroyed) {
          return;
        }
        if (headersSent) {
          if (!res.destroyed) res.destroy(err);
          return;
        }
        throw err;
      } finally {
        streamAbort.signal.removeEventListener('abort', cancelReaderOnAbort);
        if (!streamFinished) {
          await reader.cancel().catch(() => {});
        }
        try { reader.releaseLock(); } catch {}
      }
    } catch (err) {
      if (streamAbort.signal.aborted || res.destroyed) {
        return;
      }
      throw err;
    } finally {
      res.off('close', abortIfEarlyClose);
      res.off('error', abortIfEarlyClose);
      req.off('aborted', abortIfEarlyClose);
    }
  }

  const assistantService = createAssistantService({
    backgroundLimit: options.assistantBackgroundLimit,
    makeBffHistoryStore,
    vault,
    cryptCtx,
    withVaultAuth,
    withMcpVaultAuth,
    readFilesManifestSafe,
    updateFilesManifestWithRetry,
    requireSessionToken,
    requireSessionAndCsrf,
    readJsonBodyWithLimit,
    sendJson,
    HttpError,
    now,
    ...(options.assistantCancelFallbackMs !== undefined
      ? { cancelFallbackMs: options.assistantCancelFallbackMs }
      : {}),
    ...(options.assistantOrphanClaimTimeoutMs !== undefined
      ? { orphanClaimTimeoutMs: options.assistantOrphanClaimTimeoutMs }
      : {}),
    ...(options.assistantRunnerOnlineWindowMs !== undefined
      ? { runnerOnlineWindowMs: options.assistantRunnerOnlineWindowMs }
      : {}),
    ...(options.assistantSseKeepaliveMs !== undefined
      ? { sseKeepaliveMs: options.assistantSseKeepaliveMs }
      : {}),
  });

  async function requestListener(req, res) {
    let urlObj;
    try {
      urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { ok: false, code: 'bad-url', message: '请求地址不合法。' });
    }
    const pathname = urlObj.pathname;

    try {
      if (pathname === '/api/ai-desk/healthz') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET, HEAD' });
        }
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/ai-desk/bootstrap') {
        if (req.method !== 'GET') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        }
        return await handleBootstrap(req, res);
      }

      if (pathname === '/api/ai-desk/manifest') {
        if (req.method !== 'GET') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        }
        return await handleManifest(req, res, urlObj);
      }

      if (pathname === '/api/ai-desk/items' && req.method === 'POST') {
        return await handleCreateItem(req, res);
      }

      if (pathname === '/api/ai-desk/groups') {
        if (req.method === 'POST' || req.method === 'PATCH') {
          return await handleCreateGroup(req, res);
        }
        return sendJson(
          res,
          405,
          { ok: false, code: 'method-not-allowed', message: '仅支持 POST / PATCH。' },
          { allow: 'POST, PATCH' },
        );
      }

      const itemHistoryMatch = /^\/api\/ai-desk\/items\/([^/]+)\/history$/.exec(pathname);
      if (itemHistoryMatch) {
        if (req.method !== 'GET') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        }
        return await handleGetItemHistory(req, res, itemHistoryMatch[1], urlObj);
      }

      const itemVersionMatch = /^\/api\/ai-desk\/items\/([^/]+)\/versions\/([^/]+)$/.exec(pathname);
      if (itemVersionMatch) {
        if (req.method !== 'GET') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        }
        return await handleGetItemVersion(req, res, itemVersionMatch[1], itemVersionMatch[2]);
      }

      const itemDiffMatch = /^\/api\/ai-desk\/items\/([^/]+)\/diff$/.exec(pathname);
      if (itemDiffMatch) {
        if (req.method !== 'GET') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        }
        return await handleGetItemDiff(req, res, itemDiffMatch[1], urlObj);
      }

      const itemRestoreMatch = /^\/api\/ai-desk\/items\/([^/]+)\/restore$/.exec(pathname);
      if (itemRestoreMatch) {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        }
        return await handleRestoreItem(req, res, itemRestoreMatch[1]);
      }

      const itemMatch = /^\/api\/ai-desk\/items\/([^/]+)$/.exec(pathname);
      if (itemMatch) {
        if (req.method === 'GET') {
          return await handleGetItem(req, res, itemMatch[1]);
        }
        if (req.method === 'PUT') {
          return await handlePutItem(req, res, itemMatch[1]);
        }
        if (req.method === 'PATCH') {
          return await handlePatchItemMeta(req, res, itemMatch[1]);
        }
        if (req.method === 'DELETE') {
          return await handleDeleteItem(req, res, itemMatch[1]);
        }
        return sendJson(
          res,
          405,
          { ok: false, code: 'method-not-allowed', message: '仅支持 GET、PUT、PATCH 或 DELETE。' },
          { allow: 'GET, PUT, PATCH, DELETE' },
        );
      }

      // ---- MCP Bearer 二进制分块接口 (/api/ai-desk/mcp-blobs/*) ----
      if (pathname === '/api/ai-desk/mcp-blobs/upload-init') {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        }
        return await handleMcpUploadInit(req, res);
      }

      const mcpChunkMatch = /^\/api\/ai-desk\/mcp-blobs\/upload-chunk\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (mcpChunkMatch) {
        if (req.method !== 'PUT') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 PUT。' }, { allow: 'PUT' });
        }
        return await handleMcpUploadChunk(req, res, mcpChunkMatch[1], mcpChunkMatch[2], urlObj);
      }

      if (pathname === '/api/ai-desk/mcp-blobs/upload-complete') {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        }
        return await handleMcpUploadComplete(req, res);
      }

      const mcpAbortMatch = /^\/api\/ai-desk\/mcp-blobs\/uploads\/([^/]+)$/.exec(pathname);
      if (mcpAbortMatch) {
        if (req.method !== 'DELETE') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 DELETE。' }, { allow: 'DELETE' });
        }
        return await handleMcpAbortUpload(req, res, mcpAbortMatch[1]);
      }

      const mcpFileChunkMatch = /^\/api\/ai-desk\/mcp-blobs\/files\/([^/]+)\/chunk\/([^/]+)$/.exec(pathname);
      if (mcpFileChunkMatch) {
        if (req.method !== 'GET') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        }
        return await handleMcpGetFileChunk(req, res, mcpFileChunkMatch[1], mcpFileChunkMatch[2], urlObj);
      }

      const mcpFileMetaMatch = /^\/api\/ai-desk\/mcp-blobs\/files\/([^/]+)$/.exec(pathname);
      if (mcpFileMetaMatch) {
        if (req.method !== 'GET') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        }
        return await handleMcpGetFileMeta(req, res, mcpFileMetaMatch[1]);
      }

      const mcpExportMatch = /^\/api\/ai-desk\/mcp-blobs\/notebook-export\/([^/]+)$/.exec(pathname);
      if (mcpExportMatch) {
        if (req.method !== 'GET') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        }
        return await handleMcpNotebookExport(req, res, mcpExportMatch[1]);
      }

      // ---- neco-drive 宿主机守护进程接口 (/api/ai-desk/neco-drive/*) ----
      if (pathname === '/api/ai-desk/neco-drive/poll') {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        }
        return await handleNecoDrivePoll(req, res);
      }

      if (pathname === '/api/ai-desk/neco-drive/import-register') {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        }
        return await handleNecoDriveImportRegister(req, res);
      }

      if (pathname === '/api/ai-desk/neco-drive/active-refs') {
        if (req.method !== 'GET') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        }
        return await handleNecoDriveActiveRefs(req, res);
      }

      const necoJobChunkMatch = /^\/api\/ai-desk\/neco-drive\/jobs\/([^/]+)\/chunk\/([^/]+)$/.exec(pathname);
      if (necoJobChunkMatch) {
        if (req.method === 'GET') {
          return await handleNecoDriveGetJobChunk(req, res, necoJobChunkMatch[1], necoJobChunkMatch[2]);
        }
        if (req.method === 'PUT') {
          return await handleNecoDrivePutJobChunk(req, res, necoJobChunkMatch[1], necoJobChunkMatch[2], urlObj);
        }
        return sendJson(
          res,
          405,
          { ok: false, code: 'method-not-allowed', message: '仅支持 GET 或 PUT。' },
          { allow: 'GET, PUT' },
        );
      }

      const necoJobCompleteMatch = /^\/api\/ai-desk\/neco-drive\/jobs\/([^/]+)\/complete$/.exec(pathname);
      if (necoJobCompleteMatch) {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        }
        return await handleNecoDriveCompleteJob(req, res, necoJobCompleteMatch[1]);
      }

      // ---- 浏览器会话文件接口 (/api/ai-desk/files*) ----
      // 分块上传与云盘转移路由必须位于 `/files/:fileId` 之前，避免被误匹配。
      if (pathname === '/api/ai-desk/files/transfer') {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        }
        return await handleTransferFiles(req, res);
      }

      if (pathname === '/api/ai-desk/files/uploads/init') {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        }
        return await handleUploadInit(req, res);
      }

      if (pathname === '/api/ai-desk/files/uploads/complete') {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        }
        return await handleUploadComplete(req, res);
      }

      const uploadChunkMatch = /^\/api\/ai-desk\/files\/uploads\/([^/]+)\/chunk\/([^/]+)$/.exec(pathname);
      if (uploadChunkMatch) {
        if (req.method !== 'PUT') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 PUT。' }, { allow: 'PUT' });
        }
        return await handleUploadChunk(req, res, uploadChunkMatch[1], uploadChunkMatch[2], urlObj);
      }

      const uploadAbortMatch = /^\/api\/ai-desk\/files\/uploads\/([^/]+)$/.exec(pathname);
      if (uploadAbortMatch) {
        if (req.method !== 'DELETE') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 DELETE。' }, { allow: 'DELETE' });
        }
        return await handleAbortUpload(req, res, uploadAbortMatch[1]);
      }

      if (pathname === '/api/ai-desk/files') {
        if (req.method !== 'GET') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        }
        return await handleListFiles(req, res);
      }

      const fileContentMatch = /^\/api\/ai-desk\/files\/([^/]+)\/content$/.exec(pathname);
      if (fileContentMatch) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET 或 HEAD。' }, { allow: 'GET, HEAD' });
        }
        return await handleGetFileContent(req, res, fileContentMatch[1], urlObj);
      }

      const fileMatch = /^\/api\/ai-desk\/files\/([^/]+)$/.exec(pathname);
      if (fileMatch) {
        if (req.method === 'PATCH') {
          return await handlePatchFile(req, res, fileMatch[1]);
        }
        if (req.method === 'DELETE') {
          return await handleDeleteFile(req, res, fileMatch[1]);
        }
        return sendJson(
          res,
          405,
          { ok: false, code: 'method-not-allowed', message: '仅支持 PATCH 或 DELETE。' },
          { allow: 'PATCH, DELETE' },
        );
      }

      // ---- 浏览器会话保密条目临时读取审批接口 (/api/ai-desk/secret-access*) ----
      if (pathname === '/api/ai-desk/secret-access') {
        if (req.method !== 'GET') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        }
        return await handleGetSecretAccess(req, res);
      }

      const secretAccessActionMatch = /^\/api\/ai-desk\/secret-access\/([^/]+)\/(approve|reject|revoke)$/.exec(pathname);
      if (secretAccessActionMatch) {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        }
        return await handleSecretAccessAction(req, res, secretAccessActionMatch[1], secretAccessActionMatch[2]);
      }

      // ---- 浏览器会话独立记忆接口 (/api/ai-desk/memories*) ----
      if (pathname === '/api/ai-desk/memories') {
        if (req.method === 'GET') {
          return await handleListMemories(req, res);
        }
        if (req.method === 'POST') {
          return await handleCreateMemory(req, res);
        }
        return sendJson(
          res,
          405,
          { ok: false, code: 'method-not-allowed', message: '仅支持 GET 或 POST。' },
          { allow: 'GET, POST' },
        );
      }

      const memoryMatch = /^\/api\/ai-desk\/memories\/([^/]+)$/.exec(pathname);
      if (memoryMatch) {
        if (req.method === 'GET') {
          return await handleGetMemory(req, res, memoryMatch[1]);
        }
        if (req.method === 'PUT') {
          return await handlePutMemory(req, res, memoryMatch[1]);
        }
        if (req.method === 'DELETE') {
          return await handleDeleteMemory(req, res, memoryMatch[1]);
        }
        return sendJson(
          res,
          405,
          { ok: false, code: 'method-not-allowed', message: '仅支持 GET、PUT 或 DELETE。' },
          { allow: 'GET, PUT, DELETE' },
        );
      }

      // ---- Assistant 常驻对话、态势板与多 CLI Runner 桥接接口 (/api/ai-desk/assistant/*) ----
      if (pathname.startsWith('/api/ai-desk/assistant/')) {
        const handled = await assistantService.handleRequest(req, res, pathname);
        if (handled) return;
      }

      if (staticHandler && (pathname === '/ai-desk' || pathname.startsWith('/ai-desk/'))) {
        const handled = await staticHandler(req, res, pathname);
        if (handled) return;
      }

      return sendJson(res, 404, { ok: false, code: 'not-found', message: '接口不存在。' });
    } catch (err) {
      if (err instanceof HttpError) {
        return sendJson(res, err.status, {
          ok: false,
          code: err.code,
          message: err.message,
          ...err.extra,
        });
      }
      if (err instanceof VaultConflictError) {
        return sendJson(res, 409, {
          ok: false,
          code: 'conflict',
          currentVersion: err.currentVersion,
          message: '该内容刚在其他设备或 AI 对话中更新，请先复制草稿并刷新后再试。',
        });
      }
      if (err instanceof VaultUnreadableError) {
        return sendJson(res, 422, {
          ok: false,
          code: err.code || 'unreadable',
          message: err.message,
        });
      }
      if (err instanceof VaultHttpError) {
        const status = err.status === 401 ? 401 : (err.status >= 500 || err.status === 0 ? 502 : err.status);
        const code = status === 401 ? 'not-logged-in' : (status === 502 ? 'upstream-error' : err.code);
        const message = status === 401 ? '请先登录。' : err.message;
        return sendJson(res, status, { ok: false, code, message });
      }
      // 安全日志：仅记录错误类型与路径，绝不输出任何凭证、dataKey 或 accessToken
      log(`[aidesk-bff] unhandled error on ${req.method} ${pathname}: ${err?.name || 'Error'}`);
      return sendJson(res, 500, {
        ok: false,
        code: 'internal-error',
        message: '服务器内部错误，请稍后重试。',
      });
    }
  }

  const server = http.createServer(requestListener);

  return {
    server,
    sessionCache,
    mcpKeyCache,
    csrfSecret,
    async listen(port = 8865, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address();
          resolve(addr);
        });
      });
    },
    async close() {
      closeAllNecoDriveStates();
      assistantService.close();
      sessionCache.clear();
      mcpKeyCache.clear();
      server.closeAllConnections?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export function generateEphemeralCsrfSecret() {
  return randomBytes(32);
}
