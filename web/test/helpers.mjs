// 测试用假 VisuHive Account + 真实加密 Vault（复用 ../../mcp/crypto.mjs）与 AI Desk BFF 启动器。
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import {
  BLOB_ID_RE,
  CHUNK_FRAME_BYTES,
  CHUNK_PLAIN_BYTES,
  FRAME_OVERHEAD_BYTES,
  MAX_ACCOUNT_BLOB_BYTES,
  MAX_FILE_BYTES,
  computeChunkCount,
  expectedChunkPlainLen,
  parseBlobFrameHeader,
  sealBlobChunk,
} from '../../mcp/blob-crypto.mjs';
import { seal, unseal } from '../../mcp/crypto.mjs';
import { createAiDeskServer } from '../server/bff.mjs';

export function makeTestSecret(prefix = 'internal_secret_test_') {
  return `${prefix}${'a'.repeat(32)}`;
}

export function makeSessionToken(tag = 'valid_session') {
  return `vhs_${tag}_${'x'.repeat(24)}`;
}

function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const { port } = server.address();
      resolve({ port, origin: `http://127.0.0.1:${port}` });
    });
  });
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function reply(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function createSampleManifest() {
  return {
    update_time: '2026-12-14 08:30:00',
    items: [
      { id: 'plan', kind: 'plan', title: '本周计划表', group: 'sheet', access: 'write' },
      { id: 'table', kind: 'sheet', title: '采购清单', group: 'sheet', access: 'write' },
      { id: 'notebook.md', kind: 'doc', title: '物理公式笔记', group: 'doc', access: 'write' },
      { id: 'doc_readonly', kind: 'doc', title: '团队规范', group: 'grp_work', access: 'read' },
      { id: 'doc_secret', kind: 'doc', title: '私人备忘', group: 'doc', access: 'secret' },
      { id: 'sheet_unwritten', kind: 'sheet', title: '新建空表', group: 'sheet', access: 'write' },
      { id: 'doc_deleted', kind: 'doc', title: '已删文档', group: 'doc', access: 'write' },
    ],
    groups: [
      { id: 'sheet', title: '表格', builtin: true },
      { id: 'doc', title: 'MD', builtin: true },
      { id: 'grp_work', title: '工作项目', builtin: false },
      { id: 'grp_gone', title: '已删分组', builtin: false },
      { id: 'schedule', title: '日程', builtin: true },
    ],
    deleted: ['doc_deleted'],
    deleted_groups: ['grp_gone'],
  };
}

/**
 * 启动完整测试世界：假 Account 服务 + 真实 AES-256-GCM 加密 Vault 服务 + 真实 AI Desk BFF。
 */
export async function startAiDeskWorld({
  staticDir,
  allowedOrigins,
  now,
  seedDefault = true,
  internalSecret = makeTestSecret(),
  bffOptions = {},
} = {}) {
  const account = { id: 'acc_phase1_01', name: 'Alice' };
  const dataKey = { keyId: 'dk_v1', key: randomBytes(32) };
  const sessionToken = makeSessionToken('alice');
  const mcpKey = `mcpk_${randomBytes(24).toString('base64url')}`;

  // accountId -> { items: Map, head: number }
  const accountVaultStores = new Map();
  function getVaultStore(accountId) {
    let store = accountVaultStores.get(accountId);
    if (!store) {
      store = { items: new Map(), head: 0 };
      accountVaultStores.set(accountId, store);
    }
    return store;
  }
  const primaryStore = getVaultStore(account.id);

  // sessionTokenHash -> { revoked, account, childLoginId, dataKey }
  const sessions = new Map();
  sessions.set(sha256Hex(sessionToken), {
    revoked: false,
    account,
    dataKey,
    childLoginId: 'login_aidesk_child_1',
  });

  // mcpKey -> { keyId, keyName, account, dataKey, revoked }
  const mcpSecrets = new Map();
  mcpSecrets.set(mcpKey, {
    keyId: 'login_mcp_1',
    keyName: 'Local Bridge',
    account,
    dataKey,
    revoked: false,
  });

  // accessToken -> { accountId, loginId, deviceName, sessionHash?, mcpKey?, kind, expiresAt, revoked }
  const accessTokens = new Map();

  const stats = {
    sessionExchangeCalls: 0,
    mcpResolveCalls: 0,
    accountMeCalls: 0,
    vaultCalls: [],
    leakedForbiddenHeaders: [],
  };

  const MAX_VAULT_VERSIONS = 50;
  let clock = typeof now === 'function' ? now : () => Date.now();
  // 主账号视图别名（保持向后兼容）
  const vaultItems = primaryStore.items;
  // key -> [{ version, size, updatedAt, deleted, writer, data }] (strictly last 50)
  const vaultItemVersions = new Map();
  const recordVaultVersion = (key, entry) => {
    const list = vaultItemVersions.get(key) || [];
    list.push(entry);
    if (list.length > MAX_VAULT_VERSIONS) {
      list.splice(0, list.length - MAX_VAULT_VERSIONS);
    }
    vaultItemVersions.set(key, list);
  };
  // blobId -> { blobId, sizePlain, sizeEnc, chunkCount, createdAt, data: Buffer }
  const vaultBlobs = new Map();
  // uploadId -> { uploadId, blobId, replaceBlobId, totalPlain, totalEnc, chunkCount, nextChunk, frames }
  const vaultBlobUploads = new Map();

  function getBlobUsage() {
    let usedBytes = 0;
    for (const b of vaultBlobs.values()) usedBytes += b.sizeEnc;
    return {
      usedBytes,
      limitBytes: MAX_ACCOUNT_BLOB_BYTES,
      blobCount: vaultBlobs.size,
      maxFileBytes: MAX_FILE_BYTES,
    };
  }

  const accountServer = http.createServer(async (req, res) => {
    const urlPath = (req.url || '').split('?')[0];
    if (req.method === 'POST' && urlPath === '/api/account/internal/ai-desk/session') {
      // 模拟 VisuHive/account 三道内部防线
      if (req.headers['x-real-ip']) {
        stats.leakedForbiddenHeaders.push('x-real-ip');
        return reply(res, 404, { ok: false, code: 'not-found' });
      }
      if (req.headers['x-visuhive-internal'] !== internalSecret) {
        return reply(res, 401, { ok: false, code: 'unauthorized' });
      }
      if (req.headers.cookie || req.headers.authorization || req.headers.origin) {
        stats.leakedForbiddenHeaders.push(
          ['cookie', 'authorization', 'origin'].filter((h) => req.headers[h]).join(','),
        );
        return reply(res, 400, { ok: false, code: 'mixed-credentials' });
      }
      if (!/^application\/json/i.test(String(req.headers['content-type'] || ''))) {
        return reply(res, 415, { ok: false, code: 'bad-content-type' });
      }

      stats.sessionExchangeCalls += 1;
      const body = await readJson(req);
      const rawTok = body?.sessionToken;
      if (typeof rawTok !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(rawTok)) {
        return reply(res, 401, { ok: false, code: 'not-logged-in', message: '请先登录。' });
      }
      const hash = sha256Hex(rawTok);
      const sess = sessions.get(hash);
      if (!sess || sess.revoked) {
        return reply(res, 401, { ok: false, code: 'not-logged-in', message: '请先登录。' });
      }

      const tok = `vat_${randomBytes(16).toString('hex')}`;
      const expiresAt = clock() + 120_000;
      accessTokens.set(tok, {
        accountId: sess.account.id,
        loginId: sess.childLoginId,
        deviceName: 'AI Desk Web',
        sessionHash: hash,
        expiresAt,
        revoked: false,
      });

      const dk = sess.dataKey || dataKey;
      return reply(res, 200, {
        ok: true,
        account: sess.account,
        loginId: sess.childLoginId,
        accessToken: tok,
        accessExpiresAt: expiresAt,
        dataKey: {
          keyId: dk.keyId,
          key: dk.key.toString('base64url'),
        },
      });
    }

    if (req.method === 'POST' && urlPath === '/api/account/internal/mcp/resolve') {
      if (req.headers['x-real-ip']) {
        stats.leakedForbiddenHeaders.push('x-real-ip');
        return reply(res, 404, { ok: false, code: 'not-found' });
      }
      if (req.headers['x-visuhive-internal'] !== internalSecret) {
        return reply(res, 401, { ok: false, code: 'unauthorized' });
      }
      if (req.headers.cookie || req.headers.authorization || req.headers.origin) {
        stats.leakedForbiddenHeaders.push(
          ['cookie', 'authorization', 'origin'].filter((h) => req.headers[h]).join(','),
        );
        return reply(res, 400, { ok: false, code: 'mixed-credentials' });
      }
      stats.mcpResolveCalls += 1;
      const body = await readJson(req);
      const sec = mcpSecrets.get(body?.secret);
      if (!sec || sec.revoked) {
        return reply(res, 401, { ok: false, code: 'bad-key', message: 'MCP 密钥无效。' });
      }
      const tok = `vmt_${randomBytes(16).toString('hex')}`;
      const expiresAt = clock() + 120_000;
      accessTokens.set(tok, {
        accountId: sec.account.id,
        loginId: sec.keyId,
        deviceName: sec.keyName,
        mcpKey: body.secret,
        kind: 'mcp',
        expiresAt,
        revoked: false,
      });
      // 对齐真实 VisuHive/account（docs/mcp-contract.md）：200 响应不含 ok:true
      const dk = sec.dataKey || dataKey;
      return reply(res, 200, {
        account: sec.account,
        keyId: sec.keyId,
        keyName: sec.keyName,
        keyTier: sec.keyTier === 'internal' ? 'internal' : 'external',
        accessToken: tok,
        accessExpiresAt: sec.isoExpiresAt ? new Date(expiresAt).toISOString() : expiresAt,
        dataKey: {
          keyId: dk.keyId,
          key: dk.key.toString('base64url'),
        },
      });
    }

    if (req.method === 'GET' && urlPath === '/api/account/notebook/me') {
      stats.accountMeCalls += 1;
      const auth = String(req.headers.authorization || '');
      const tok = auth.replace(/^Bearer\s+/i, '');
      const info = accessTokens.get(tok);
      if (!info || info.revoked || info.expiresAt <= clock()) {
        return reply(res, 401, { ok: false, code: 'not-logged-in', message: '请先登录。' });
      }
      if (info.sessionHash) {
        const parent = sessions.get(info.sessionHash);
        if (!parent || parent.revoked) {
          return reply(res, 401, { ok: false, code: 'not-logged-in', message: '请先登录。' });
        }
        return reply(res, 200, {
          ok: true,
          account: parent.account,
          kind: 'notebook',
          loginId: info.loginId,
          deviceName: info.deviceName,
        });
      }
      if (info.mcpKey) {
        const sec = mcpSecrets.get(info.mcpKey);
        if (!sec || sec.revoked) {
          return reply(res, 401, { ok: false, code: 'not-logged-in', message: '请先登录。' });
        }
        return reply(res, 200, {
          ok: true,
          account: sec.account,
          kind: 'mcp',
          loginId: info.loginId,
          deviceName: info.deviceName,
        });
      }
      return reply(res, 401, { ok: false, code: 'not-logged-in', message: '请先登录。' });
    }

    return reply(res, 404, { ok: false, code: 'not-found' });
  });

  const vault = {
    items: vaultItems,
    itemVersions: vaultItemVersions,
    blobs: vaultBlobs,
    blobUploads: vaultBlobUploads,
    beforePut: null,
    get head() {
      return primaryStore.head;
    },
    seed(key, payload, { writer = { kind: 'notebook', name: 'Desktop' }, updatedAt = clock() } = {}) {
      const prev = vaultItems.get(key);
      const version = (prev?.version ?? 0) + 1;
      primaryStore.head += 1;
      const data = seal(payload, {
        dataKey: dataKey.key,
        keyId: dataKey.keyId,
        accountId: account.id,
        itemKey: key,
      });
      vaultItems.set(key, {
        version,
        data,
        deleted: false,
        updatedAt,
        writer,
      });
      recordVaultVersion(key, {
        version,
        size: Buffer.byteLength(data, 'utf8'),
        updatedAt,
        deleted: false,
        writer,
        data,
      });
      return { version, head: primaryStore.head };
    },
    seedBlob(blobId, plainBuf) {
      const buf = Buffer.isBuffer(plainBuf) ? plainBuf : Buffer.from(plainBuf);
      const chunkCount = computeChunkCount(buf.length);
      const frames = [];
      for (let i = 0; i < chunkCount; i++) {
        const start = i * CHUNK_PLAIN_BYTES;
        const slice = buf.subarray(start, Math.min(buf.length, start + CHUNK_PLAIN_BYTES));
        frames.push(sealBlobChunk(slice, {
          dataKey: dataKey.key,
          keyId: dataKey.keyId,
          accountId: account.id,
          blobId,
          chunkIndex: i,
          isLast: i === chunkCount - 1,
        }));
      }
      const enc = Buffer.concat(frames);
      const entry = {
        blobId,
        sizePlain: buf.length,
        sizeEnc: enc.length,
        chunkCount,
        createdAt: clock(),
        data: enc,
      };
      vaultBlobs.set(blobId, entry);
      return entry;
    },
    seedFile({
      id = `file_${randomBytes(8).toString('hex')}`,
      blobId = `blob_${randomBytes(16).toString('hex')}`,
      backend = 'visuhive',
      sourceRef = null,
      rev = 1,
      protected: isProtected = false,
      access = 'normal',
      cache = null,
      title,
      fileName,
      mimeType,
      content,
      group,
      summary,
      previewContent,
      createdAt = new Date(clock()).toISOString(),
      updatedAt = new Date(clock()).toISOString(),
    }) {
      const plainBuf = Buffer.isBuffer(content) ? content : Buffer.from(content);
      const sha256 = createHash('sha256').update(plainBuf).digest('hex');
      if (backend === 'visuhive' && blobId) {
        this.seedBlob(blobId, plainBuf);
      }
      let previewBlobId = null;
      let previewSize;
      if (previewContent !== undefined && previewContent !== null) {
        previewBlobId = `blob_${randomBytes(16).toString('hex')}`;
        const pBuf = Buffer.isBuffer(previewContent) ? previewContent : Buffer.from(previewContent);
        this.seedBlob(previewBlobId, pBuf);
        previewSize = pBuf.length;
      }
      const existingManifest = this.readDecrypted('files.json') || { version: 2, files: [] };
      const files = Array.isArray(existingManifest.files) ? [...existingManifest.files] : [];
      const item = {
        id,
        backend,
        sourceRef: backend === 'neco-linux' ? (sourceRef || `${sha256.slice(0, 2)}/${sha256}`) : sourceRef,
        blobId: backend === 'visuhive' ? blobId : null,
        rev,
        protected: Boolean(isProtected),
        access,
        cache: backend === 'visuhive'
          ? null
          : (cache || { state: 'none', blobId: null, cachedSha256: null, cachedAt: null, lastAccessedAt: null }),
        title: title || fileName,
        fileName,
        mimeType,
        size: plainBuf.length,
        sha256,
        ...(group ? { group } : {}),
        ...(summary ? { summary } : {}),
        previewBlobId,
        ...(previewSize !== undefined ? { previewSize } : {}),
        createdAt,
        updatedAt,
      };
      const idx = files.findIndex((f) => f.id === id);
      if (idx >= 0) files[idx] = item;
      else files.push(item);
      this.seed('files.json', { version: 2, updatedAt, files });
      return item;
    },
    seedMemory({
      id = `mem_${randomBytes(6).toString('hex')}`,
      title,
      content = '',
      category = 'general',
      tags = [],
      summary = '',
      pinned = false,
      createdAt = new Date(clock()).toISOString(),
      updatedAt = new Date(clock()).toISOString(),
    }) {
      const payload = {
        id,
        title,
        category,
        tags,
        summary,
        pinned: Boolean(pinned),
        createdAt,
        updatedAt,
        content,
      };
      const itemRes = this.seed(id, payload);
      const existingManifest = this.readDecrypted('memory.json') || { version: 1, entries: [] };
      const entries = Array.isArray(existingManifest.entries) ? [...existingManifest.entries] : [];
      const meta = {
        id,
        title,
        category,
        tags,
        summary,
        pinned: Boolean(pinned),
        createdAt,
        updatedAt,
      };
      const idx = entries.findIndex((e) => e.id === id);
      if (idx >= 0) entries[idx] = meta;
      else entries.push(meta);
      this.seed('memory.json', { version: 1, updatedAt, entries });
      return { memory: payload, version: itemRes.version };
    },
    readDecrypted(key) {
      const entry = vaultItems.get(key);
      if (!entry || entry.deleted || entry.data == null) return null;
      return unseal(entry.data, {
        dataKey: dataKey.key,
        keyId: dataKey.keyId,
        accountId: account.id,
        itemKey: key,
      });
    },
    getMeta(key) {
      return vaultItems.get(key) || null;
    },
  };

  const accountListen = await listen(accountServer);

  const vaultServer = http.createServer(async (req, res) => {
    if (req.headers.origin) {
      stats.leakedForbiddenHeaders.push('vault-origin');
      return reply(res, 403, { ok: false, code: 'browser' });
    }
    const auth = String(req.headers.authorization || '');
    const tok = auth.replace(/^Bearer\s+/i, '');
    // 通过假 Account 的 /api/account/notebook/me 真实校验 Bearer token
    const meRes = await fetch(`${accountListen.origin}/api/account/notebook/me`, {
      headers: { authorization: `Bearer ${tok}`, accept: 'application/json' },
    });
    if (!meRes.ok) {
      return reply(res, 401, { ok: false, code: 'not-logged-in', message: '请先登录。' });
    }
    const me = await meRes.json();

    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    const acctStore = getVaultStore(me.account.id);
    const acctItems = acctStore.items;

    if (req.method === 'GET' && pathname === '/api/vault/items') {
      const ifHeadRaw = urlObj.searchParams.get('ifHead');
      stats.vaultCalls.push(`LIST ifHead=${ifHeadRaw ?? ''}`);
      if (ifHeadRaw !== null && Number(ifHeadRaw) === acctStore.head) {
        return reply(res, 200, { ok: true, changed: false, head: acctStore.head });
      }
      const list = [];
      for (const [key, entry] of acctItems.entries()) {
        list.push({
          key,
          version: entry.version,
          deleted: entry.deleted,
          updatedAt: entry.updatedAt,
          writer: entry.writer,
        });
      }
      return reply(res, 200, { ok: true, changed: true, head: acctStore.head, items: list });
    }

    // ---- Blob 接口模拟（逐字对齐 VisuHive/vault 契约） ----
    if (req.method === 'GET' && pathname === '/api/vault/blobs/usage') {
      stats.vaultCalls.push('GET blobs/usage');
      return reply(res, 200, { ok: true, usage: getBlobUsage() });
    }
    if (req.method === 'POST' && pathname === '/api/vault/blobs/uploads') {
      stats.vaultCalls.push('POST blobs/uploads');
      const body = await readJson(req);
      const { blobId, totalPlainBytes, chunkCount, replaceBlobId } = body;
      if (!BLOB_ID_RE.test(String(blobId || ''))) {
        return reply(res, 400, { ok: false, code: 'bad-blob-id' });
      }
      if (vaultBlobs.has(blobId) && blobId !== replaceBlobId) {
        return reply(res, 409, { ok: false, code: 'blob-exists' });
      }
      if (!Number.isSafeInteger(totalPlainBytes) || totalPlainBytes < 0 || totalPlainBytes > MAX_FILE_BYTES) {
        return reply(res, 413, { ok: false, code: 'blob-too-large' });
      }
      if (chunkCount !== computeChunkCount(totalPlainBytes)) {
        return reply(res, 400, { ok: false, code: 'bad-chunk-count' });
      }
      const totalEncBytes = totalPlainBytes + chunkCount * FRAME_OVERHEAD_BYTES;
      const uploadId = `upl_${randomBytes(16).toString('hex')}`;
      vaultBlobUploads.set(uploadId, {
        uploadId,
        blobId,
        replaceBlobId: replaceBlobId || null,
        totalPlain: totalPlainBytes,
        totalEnc: totalEncBytes,
        chunkCount,
        nextChunk: 0,
        frames: [],
      });
      return reply(res, 200, {
        ok: true,
        upload: {
          uploadId,
          blobId,
          chunkPlainBytes: CHUNK_PLAIN_BYTES,
          chunkCount,
          totalPlainBytes,
          totalEncBytes,
        },
      });
    }
    const blobChunkMatch = /^\/api\/vault\/blobs\/uploads\/([^/]+)\/chunks\/(\d+)$/.exec(pathname);
    if (req.method === 'PUT' && blobChunkMatch) {
      const uploadId = decodeURIComponent(blobChunkMatch[1]);
      const idx = Number(blobChunkMatch[2]);
      stats.vaultCalls.push(`PUT blobs/chunk ${idx}`);
      const u = vaultBlobUploads.get(uploadId);
      if (!u) return reply(res, 404, { ok: false, code: 'no-upload' });
      if (idx !== u.nextChunk) {
        return reply(res, 409, { ok: false, code: 'out-of-order-chunk', nextChunk: u.nextChunk });
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const frame = Buffer.concat(chunks);
      const expPlain = expectedChunkPlainLen(u.totalPlain, idx, u.chunkCount);
      const expFrame = expPlain + FRAME_OVERHEAD_BYTES;
      if (frame.length > expFrame) return reply(res, 413, { ok: false, code: 'chunk-too-large' });
      try {
        const hdr = parseBlobFrameHeader(frame);
        if (frame.length !== expFrame || hdr.plainLen !== expPlain || hdr.isLast !== (idx === u.chunkCount - 1)) {
          return reply(res, 400, { ok: false, code: 'bad-chunk-frame' });
        }
      } catch {
        return reply(res, 400, { ok: false, code: 'bad-chunk-frame' });
      }
      u.frames.push(frame);
      u.nextChunk = idx + 1;
      return reply(res, 200, { ok: true, chunk: { index: idx, nextChunk: u.nextChunk } });
    }
    const blobCompleteMatch = /^\/api\/vault\/blobs\/uploads\/([^/]+)\/complete$/.exec(pathname);
    if (req.method === 'POST' && blobCompleteMatch) {
      const uploadId = decodeURIComponent(blobCompleteMatch[1]);
      stats.vaultCalls.push('POST blobs/complete');
      const u = vaultBlobUploads.get(uploadId);
      if (!u) return reply(res, 404, { ok: false, code: 'no-upload' });
      if (u.nextChunk !== u.chunkCount) return reply(res, 400, { ok: false, code: 'incomplete-upload' });
      const enc = Buffer.concat(u.frames);
      if (enc.length !== u.totalEnc) return reply(res, 400, { ok: false, code: 'incomplete-upload' });
      if (u.replaceBlobId && u.replaceBlobId !== u.blobId) {
        vaultBlobs.delete(u.replaceBlobId);
      }
      const createdAt = clock();
      vaultBlobs.set(u.blobId, {
        blobId: u.blobId,
        sizePlain: u.totalPlain,
        sizeEnc: u.totalEnc,
        chunkCount: u.chunkCount,
        createdAt,
        data: enc,
      });
      vaultBlobUploads.delete(uploadId);
      return reply(res, 200, {
        ok: true,
        blob: {
          blobId: u.blobId,
          sizePlain: u.totalPlain,
          sizeEnc: u.totalEnc,
          chunkCount: u.chunkCount,
          createdAt,
        },
        usage: getBlobUsage(),
      });
    }
    const blobAbortMatch = /^\/api\/vault\/blobs\/uploads\/([^/]+)$/.exec(pathname);
    if (req.method === 'DELETE' && blobAbortMatch) {
      vaultBlobUploads.delete(decodeURIComponent(blobAbortMatch[1]));
      return reply(res, 200, { ok: true });
    }
    const blobPathMatch = /^\/api\/vault\/blobs\/([^/]+)$/.exec(pathname);
    if (blobPathMatch) {
      const blobId = decodeURIComponent(blobPathMatch[1]);
      if (req.method === 'DELETE') {
        stats.vaultCalls.push(`DELETE blob:${blobId}`);
        if (!vaultBlobs.has(blobId)) return reply(res, 404, { ok: false, code: 'no-blob' });
        vaultBlobs.delete(blobId);
        return reply(res, 200, { ok: true, deleted: true, usage: getBlobUsage() });
      }
      if (req.method === 'GET') {
        const sc = urlObj.searchParams.has('startChunk') ? Number(urlObj.searchParams.get('startChunk')) : 0;
        const b = vaultBlobs.get(blobId);
        if (!b) return reply(res, 404, { ok: false, code: 'no-blob' });
        const ec = urlObj.searchParams.has('endChunk') ? Number(urlObj.searchParams.get('endChunk')) : b.chunkCount - 1;
        stats.vaultCalls.push(`GET blob:${blobId} chunks=${sc}..${ec}`);
        if (!Number.isInteger(sc) || !Number.isInteger(ec) || sc < 0 || ec < sc || ec >= b.chunkCount) {
          return reply(res, 400, { ok: false, code: 'bad-range' });
        }
        const startByte = sc * CHUNK_FRAME_BYTES;
        const endByteExclusive = ec === b.chunkCount - 1 ? b.sizeEnc : (ec + 1) * CHUNK_FRAME_BYTES;
        const slice = b.data.subarray(startByte, endByteExclusive);
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': slice.length,
          'cache-control': 'no-store',
          'x-vault-blob-size-plain': String(b.sizePlain),
          'x-vault-blob-size-enc': String(b.sizeEnc),
          'x-vault-blob-chunk-count': String(b.chunkCount),
          'x-vault-blob-start-chunk': String(sc),
          'x-vault-blob-end-chunk': String(ec),
        });
        // 分小块流式写出以真实测试 BFF 边读流边解帧逻辑
        const packetSize = 64 * 1024;
        for (let off = 0; off < slice.length; off += packetSize) {
          res.write(slice.subarray(off, Math.min(slice.length, off + packetSize)));
        }
        res.end();
        return;
      }
    }

    const verMatch = /^\/api\/vault\/items\/([^/?]+)\/versions(?:\/(\d+))?$/.exec(pathname);
    if (verMatch && req.method === 'GET') {
      const key = decodeURIComponent(verMatch[1]);
      const verStr = verMatch[2];
      const rows = vaultItemVersions.get(key) || [];
      if (!verStr) {
        stats.vaultCalls.push(`GET ${key}/versions`);
        return reply(res, 200, {
          ok: true,
          versions: [...rows].reverse().map(({ data: _omit, ...meta }) => meta),
        });
      }
      const ver = Number(verStr);
      stats.vaultCalls.push(`GET ${key}/versions/${ver}`);
      const hit = rows.find((r) => r.version === ver);
      if (!hit) {
        return reply(res, 404, { ok: false, code: 'no-version', message: 'no-version' });
      }
      return reply(res, 200, { ok: true, item: { key, ...hit } });
    }

    const itemMatch = /^\/api\/vault\/items\/([^/?]+)$/.exec(pathname);
    if (!itemMatch) {
      return reply(res, 404, { ok: false, code: 'not-found' });
    }
    const key = decodeURIComponent(itemMatch[1]);
    stats.vaultCalls.push(`${req.method} ${key}`);

    const cur = acctItems.get(key);
    if (req.method === 'GET') {
      if (!cur || cur.deleted) {
        return reply(res, 404, {
          ok: false,
          code: 'no-item',
          message: '没有这一条。',
          current: cur ? { version: cur.version, deleted: true } : null,
        });
      }
      return reply(res, 200, {
        ok: true,
        head: acctStore.head,
        item: {
          key,
          version: cur.version,
          deleted: false,
          data: cur.data,
          updatedAt: cur.updatedAt,
          writer: cur.writer,
        },
      });
    }

    if (req.method === 'PUT') {
      if (!/^application\/json/i.test(String(req.headers['content-type'] || ''))) {
        return reply(res, 415, { ok: false, code: 'bad-type' });
      }
      const { baseVersion, data } = await readJson(req);
      if (vault.beforePut) vault.beforePut(key, baseVersion);
      const latestCur = vaultItems.get(key);
      const currentVersion = latestCur?.version ?? 0;
      if (currentVersion !== baseVersion) {
        return reply(res, 409, {
          ok: false,
          code: 'conflict',
          message: '版本冲突',
          current: { version: currentVersion, deleted: Boolean(latestCur?.deleted) },
        });
      }
      const nextVersion = currentVersion + 1;
      acctStore.head += 1;
      const updatedAt = clock();
      const writer = { kind: me.kind, loginId: me.loginId, name: me.deviceName };
      acctItems.set(key, {
        version: nextVersion,
        data,
        deleted: false,
        updatedAt,
        writer,
      });
      recordVaultVersion(key, {
        version: nextVersion,
        size: Buffer.byteLength(String(data ?? ''), 'utf8'),
        updatedAt,
        deleted: false,
        writer,
        data,
      });
      return reply(res, 200, {
        ok: true,
        head: acctStore.head,
        item: {
          key,
          version: nextVersion,
          deleted: false,
          updatedAt,
          writer,
        },
      });
    }

    if (req.method === 'DELETE') {
      if (!cur || cur.deleted) {
        return reply(res, 404, {
          ok: false,
          code: 'no-item',
          message: '没有这一条。',
          current: cur ? { version: cur.version, deleted: true } : null,
        });
      }
      const nextVersion = cur.version + 1;
      acctStore.head += 1;
      const updatedAt = clock();
      const writer = { kind: me.kind, loginId: me.loginId, name: me.deviceName };
      acctItems.set(key, {
        version: nextVersion,
        data: null,
        deleted: true,
        updatedAt,
        writer,
      });
      recordVaultVersion(key, {
        version: nextVersion,
        size: 0,
        updatedAt,
        deleted: true,
        writer,
        data: null,
      });
      return reply(res, 200, {
        ok: true,
        head: acctStore.head,
        item: {
          key,
          version: nextVersion,
          deleted: true,
          updatedAt,
          writer,
        },
      });
    }

    return reply(res, 405, { ok: false, code: 'method' });
  });

  const vaultListen = await listen(vaultServer);

  if (seedDefault) {
    vault.seed('notebook.json', createSampleManifest());
    vault.seed('plan', {
      cols: ['状态', '任务', '时间', '备注'],
      rows: [
        ['待办', '准备第一阶段上线清单', '10:00', '对齐契约'],
        ['完成', '验证 Vault 密文互通', '09:15', '已通过'],
      ],
      colWidths: [90, 220, 120, 200],
    });
    vault.seed('table', {
      cols: ['分类', '物品', '数量', '备注'],
      rows: [
        ['水果', '苹果', '6', '红富士'],
        ['办公', '笔记本, A5', '2', '第一行\n第二行'],
      ],
    });
    vault.seed('notebook.md', {
      text: [
        '# 物理与数学笔记',
        '',
        '爱因斯坦质能方程：$E=mc^2$。',
        '',
        '定积分公式：',
        '',
        '$$',
        '\\int_0^1 x^2 dx = \\frac{1}{3}',
        '$$',
        '',
        '代码里的环境变量 `$PATH` 不应被误解析为公式。',
      ].join('\n'),
    });
    vault.seed('doc_readonly', { text: '# 团队规范\n\n大模型只读，人类本人照常可编。' });
    vault.seed('doc_secret', { text: '# 私人备忘\n\n仅自己可见，MCP 不可见。' });
  }

  const logs = [];
  // 先创建 BFF 监听随机端口，再用实际 origin 更新允许列表（若未显式指定）
  let bff;
  let bffOrigin;
  if (allowedOrigins) {
    bff = createAiDeskServer({
      accountUrl: accountListen.origin,
      vaultUrl: vaultListen.origin,
      internalSecret,
      allowedOrigins,
      staticDir,
      now: () => clock(),
      log: (m) => logs.push(m),
      ...bffOptions,
    });
    const addr = await bff.listen(0, '127.0.0.1');
    bffOrigin = `http://127.0.0.1:${addr.port}`;
  } else {
    // 预分配端口绑定后重新配置精确 Origin（支持 Playwright 同源 PUT）
    const temp = http.createServer();
    const { port } = await listen(temp);
    await new Promise((r) => temp.close(r));
    bffOrigin = `http://127.0.0.1:${port}`;
    bff = createAiDeskServer({
      accountUrl: accountListen.origin,
      vaultUrl: vaultListen.origin,
      internalSecret,
      allowedOrigins: [bffOrigin, 'https://visuhive.com'],
      staticDir,
      now: () => clock(),
      log: (m) => logs.push(m),
      ...bffOptions,
    });
    await bff.listen(port, '127.0.0.1');
  }

  function addAccount({ id = `acc_${randomBytes(4).toString('hex')}`, name = 'Bob' } = {}) {
    const acc = { id, name };
    const dk = { keyId: `dk_${id}`, key: randomBytes(32) };
    const sessTok = makeSessionToken(id);
    const mKey = `mcpk_${randomBytes(24).toString('base64url')}`;
    const store = getVaultStore(acc.id);
    sessions.set(sha256Hex(sessTok), {
      revoked: false,
      account: acc,
      dataKey: dk,
      childLoginId: `login_aidesk_${id}`,
    });
    mcpSecrets.set(mKey, {
      keyId: `login_mcp_${id}`,
      keyName: `Runner ${name}`,
      account: acc,
      dataKey: dk,
      revoked: false,
    });
    return {
      account: acc,
      dataKey: dk,
      sessionToken: sessTok,
      mcpKey: mKey,
      vault: {
        items: store.items,
        getMeta(k) {
          return store.items.get(k) || null;
        },
        readDecrypted(k) {
          const entry = store.items.get(k);
          if (!entry || entry.deleted || entry.data == null) return null;
          return unseal(entry.data, {
            dataKey: dk.key,
            keyId: dk.keyId,
            accountId: acc.id,
            itemKey: k,
          });
        },
      },
    };
  }

  return {
    account,
    dataKey,
    sessionToken,
    mcpKey,
    mcpSecrets,
    internalSecret,
    sessions,
    accessTokens,
    stats,
    vault,
    logs,
    bff,
    bffOrigin,
    accountOrigin: accountListen.origin,
    vaultOrigin: vaultListen.origin,
    addAccount,
    setClock(fn) {
      clock = fn;
    },
    revokeSession(tok = sessionToken) {
      const h = sha256Hex(tok);
      const s = sessions.get(h);
      if (s) s.revoked = true;
      for (const info of accessTokens.values()) {
        if (info.sessionHash === h) info.revoked = true;
      }
    },
    async close() {
      await bff.close();
      for (const s of [vaultServer, accountServer]) {
        s.closeAllConnections?.();
        await new Promise((r) => s.close(r));
      }
    },
  };
}
