// 测试用假账号服务 + 假保险箱 + 真实 visuhive-mcp 统一网关（挂载 createAssistantPlugin）。
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import {
  createAccountResolver,
  createCompositeResolver,
  createMcpGateway,
  createStaticTokenResolver,
} from 'visuhive-mcp';
import {
  BLOB_ID_RE,
  CHUNK_FRAME_BYTES,
  CHUNK_PLAIN_BYTES,
  FRAME_OVERHEAD_BYTES,
  MAX_ACCOUNT_BLOB_BYTES,
  MAX_FILE_BYTES,
  computeChunkCount,
  createAssistantPlugin,
  expectedChunkPlainLen,
  parseBlobFrameHeader,
  seal,
  sealBlobChunk,
  unseal,
} from '../index.mjs';

export const INTERNAL = 'i'.repeat(40);
export const STATIC_TOKEN = `sec_${'s'.repeat(24)}`;

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}
async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}
const reply = (res, status, obj) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
};

export async function startWorld({ perMinute = 120, includeStatic = true, now } = {}) {
  const account = { id: 'acc_1', name: 'alice' };
  const dataKey = { keyId: 'dk_test', key: randomBytes(32) };
  const secrets = new Map(); // secret -> { keyId, keyName, revoked }
  const tokens = new Map();  // token -> { accountId, revoked }
  const stats = { resolves: 0, vaultCalls: [], vaultRequests: [], originSeen: false, realIpSeen: false };

  const accountServer = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/account/internal/mcp/resolve') return reply(res, 404, { ok: false });
    if (req.headers['x-visuhive-internal'] !== INTERNAL) return reply(res, 404, { ok: false });
    if (req.headers['x-real-ip']) { stats.realIpSeen = true; return reply(res, 404, { ok: false }); }
    const { secret } = await readJsonBody(req);
    stats.resolves += 1;
    const s = secrets.get(secret);
    if (!s || s.revoked) return reply(res, 401, { ok: false, code: 'bad-key', message: 'no' });
    const token = `tok_${randomBytes(16).toString('hex')}`;
    tokens.set(token, { accountId: account.id, revoked: false });
    return reply(res, 200, {
      account,
      keyId: s.keyId,
      keyName: s.keyName,
      keyTier: s.keyTier === 'internal' ? 'internal' : 'external',
      accessToken: token,
      accessExpiresAt: Date.now() + 120_000,
      dataKey: { keyId: dataKey.keyId, key: dataKey.key.toString('base64url') },
    });
  });

  const MAX_VAULT_VERSIONS = 50;
  let nextSeq = 0;
  const nowMs = () => (typeof now === 'function' ? now() : Date.now());
  const items = new Map(); // key -> { version, seq, data, deleted, updatedAt, writer }
  const itemVersions = new Map(); // key -> [{ version, size, updatedAt, deleted, writer, data }] (strictly last 50)
  const blobs = new Map(); // blobId -> { blobId, sizePlain, sizeEnc, chunkCount, createdAt, data: Buffer }
  const uploads = new Map(); // uploadId -> { uploadId, blobId, replaceBlobId, totalPlain, totalEnc, chunkCount, nextChunk, frames: Buffer[] }
  const recordVaultVersion = (key, entry) => {
    const list = itemVersions.get(key) || [];
    list.push(entry);
    if (list.length > MAX_VAULT_VERSIONS) {
      list.splice(0, list.length - MAX_VAULT_VERSIONS);
    }
    itemVersions.set(key, list);
  };
  const blobUsage = () => {
    let usedBytes = 0;
    for (const b of blobs.values()) usedBytes += b.sizeEnc;
    return {
      usedBytes,
      limitBytes: MAX_ACCOUNT_BLOB_BYTES,
      blobCount: blobs.size,
      maxFileBytes: MAX_FILE_BYTES,
    };
  };

  const vault = {
    items,
    itemVersions,
    blobs,
    uploads,
    /** 设为 true 时模拟旧版 Vault（GET /api/vault/versions 返回 404），用于测试客户端优雅回退。 */
    disableGlobalVersionsEndpoint: false,
    /** 在 PUT 落地之前插一手（模拟别的设备刚写过）。 */
    beforePut: null,
    seed(key, payload, { writer = { kind: 'notebook', name: 'Desktop' }, updatedAt = nowMs() } = {}) {
      const cur = items.get(key);
      const version = (cur?.version ?? 0) + 1;
      nextSeq += 1;
      const data = seal(payload, { dataKey: dataKey.key, keyId: dataKey.keyId, accountId: account.id, itemKey: key });
      items.set(key, {
        version,
        seq: nextSeq,
        deleted: false,
        data,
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
      return version;
    },
    seedDeleted(key, { writer = null, updatedAt = nowMs() } = {}) {
      const cur = items.get(key);
      const version = (cur?.version ?? 0) + 1;
      nextSeq += 1;
      items.set(key, { version, seq: nextSeq, deleted: true, data: null, updatedAt, writer });
      recordVaultVersion(key, {
        version,
        size: 0,
        updatedAt,
        deleted: true,
        writer,
        data: null,
      });
      return version;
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
      blobs.set(blobId, {
        blobId,
        sizePlain: buf.length,
        sizeEnc: enc.length,
        chunkCount,
        createdAt: Date.now(),
        data: enc,
      });
      return blobs.get(blobId);
    },
    read(key) {
      const it = items.get(key);
      if (!it || it.deleted) return null;
      return unseal(it.data, { dataKey: dataKey.key, keyId: dataKey.keyId, accountId: account.id, itemKey: key });
    },
  };

  async function readRawBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks);
  }

  const vaultServer = createServer(async (req, res) => {
    if (req.headers.origin) { stats.originSeen = true; return reply(res, 403, { ok: false, code: 'browser', message: 'no' }); }
    const auth = String(req.headers.authorization ?? '');
    const tok = tokens.get(auth.replace(/^Bearer /, ''));
    if (!tok || tok.revoked) return reply(res, 401, { ok: false, code: 'not-logged-in', message: '请先登录' });

    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    stats.vaultRequests.push(`${req.method} ${req.url}`);

    // ---- 保险箱只读元数据列表接口模拟 ----
    if (req.method === 'GET' && pathname === '/api/vault/items') {
      stats.vaultCalls.push('GET items');
      if (urlObj.searchParams.has('ifHead')) {
        const ifHead = Number(urlObj.searchParams.get('ifHead'));
        if (Number.isInteger(ifHead) && ifHead === nextSeq) {
          return reply(res, 200, { ok: true, changed: false, head: nextSeq, items: [] });
        }
      }
      const list = [];
      for (const [k, it] of items.entries()) {
        list.push({
          key: k,
          version: it.version,
          seq: it.seq ?? 0,
          size: it.deleted ? 0 : Buffer.byteLength(String(it.data ?? ''), 'utf8'),
          updatedAt: it.updatedAt ?? null,
          deleted: Boolean(it.deleted),
          writer: it.writer ?? null,
        });
      }
      return reply(res, 200, { ok: true, changed: true, head: nextSeq, items: list });
    }

    if (req.method === 'GET' && pathname === '/api/vault/versions') {
      if (vault.disableGlobalVersionsEndpoint) {
        stats.vaultCalls.push('GET versions (404)');
        return reply(res, 404, { ok: false, code: 'not-found', message: 'not-found' });
      }
      let limit = 50;
      if (urlObj.searchParams.has('limit')) {
        const rawLimit = String(urlObj.searchParams.get('limit') ?? '').trim();
        if (!/^\d+$/.test(rawLimit)) {
          return reply(res, 400, { ok: false, code: 'bad-limit', message: 'bad-limit' });
        }
        limit = Number(rawLimit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
          return reply(res, 400, { ok: false, code: 'bad-limit', message: 'bad-limit' });
        }
      }
      const isValidVaultKey = (k) => (
        typeof k === 'string'
        && k.length >= 1
        && k.length <= 256
        && !/[\x00-\x1f\x7f]/.test(k)
        && k !== '.'
        && k !== '..'
      );
      let filterKeys = null;
      if (urlObj.searchParams.has('keys') || urlObj.searchParams.has('key')) {
        filterKeys = new Set();
        if (urlObj.searchParams.has('keys')) {
          const rawKeys = urlObj.searchParams.get('keys') ?? '';
          if (!rawKeys) {
            return reply(res, 400, { ok: false, code: 'bad-key', message: 'bad-key' });
          }
          for (const k of rawKeys.split(',')) {
            if (!isValidVaultKey(k)) {
              return reply(res, 400, { ok: false, code: 'bad-key', message: 'bad-key' });
            }
            filterKeys.add(k);
          }
        }
        for (const k of urlObj.searchParams.getAll('key')) {
          if (!isValidVaultKey(k)) {
            return reply(res, 400, { ok: false, code: 'bad-key', message: 'bad-key' });
          }
          filterKeys.add(k);
        }
      }
      stats.vaultCalls.push('GET versions');
      const out = [];
      for (const [k, rows] of itemVersions.entries()) {
        if (filterKeys && !filterKeys.has(k)) continue;
        for (const r of rows) {
          out.push({
            key: k,
            version: r.version,
            size: r.size,
            updatedAt: r.updatedAt,
            deleted: Boolean(r.deleted),
            writer: r.writer ?? null,
          });
        }
      }
      out.sort((a, b) => (
        (Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))
        || (b.version - a.version)
        || a.key.localeCompare(b.key)
      ));
      return reply(res, 200, { ok: true, versions: out.slice(0, limit) });
    }

    // ---- Blob 接口模拟 ----
    if (req.method === 'GET' && pathname === '/api/vault/blobs/usage') {
      stats.vaultCalls.push('GET blobs/usage');
      return reply(res, 200, { ok: true, usage: blobUsage() });
    }
    if (req.method === 'POST' && pathname === '/api/vault/blobs/uploads') {
      const body = await readJsonBody(req);
      const { blobId, totalPlainBytes, chunkCount, replaceBlobId } = body;
      if (!BLOB_ID_RE.test(String(blobId || ''))) return reply(res, 400, { ok: false, code: 'bad-blob-id' });
      if (blobs.has(blobId) && blobId !== replaceBlobId) return reply(res, 409, { ok: false, code: 'blob-exists' });
      if (totalPlainBytes > MAX_FILE_BYTES) return reply(res, 413, { ok: false, code: 'blob-too-large' });
      if (chunkCount !== computeChunkCount(totalPlainBytes)) return reply(res, 400, { ok: false, code: 'bad-chunk-count' });
      const totalEncBytes = totalPlainBytes + chunkCount * FRAME_OVERHEAD_BYTES;
      const uploadId = `upl_${randomBytes(16).toString('hex')}`;
      uploads.set(uploadId, {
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
        upload: { uploadId, blobId, chunkPlainBytes: CHUNK_PLAIN_BYTES, chunkCount, totalPlainBytes, totalEncBytes },
      });
    }
    const uplChunkMatch = /^\/api\/vault\/blobs\/uploads\/([^/]+)\/chunks\/(\d+)$/.exec(pathname);
    if (req.method === 'PUT' && uplChunkMatch) {
      const uploadId = decodeURIComponent(uplChunkMatch[1]);
      const idx = Number(uplChunkMatch[2]);
      const u = uploads.get(uploadId);
      if (!u) return reply(res, 404, { ok: false, code: 'no-upload' });
      if (idx !== u.nextChunk) return reply(res, 409, { ok: false, code: 'out-of-order-chunk', nextChunk: u.nextChunk });
      const frame = await readRawBody(req);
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
    const uplCompleteMatch = /^\/api\/vault\/blobs\/uploads\/([^/]+)\/complete$/.exec(pathname);
    if (req.method === 'POST' && uplCompleteMatch) {
      const uploadId = decodeURIComponent(uplCompleteMatch[1]);
      const u = uploads.get(uploadId);
      if (!u) return reply(res, 404, { ok: false, code: 'no-upload' });
      if (u.nextChunk !== u.chunkCount) return reply(res, 400, { ok: false, code: 'incomplete-upload' });
      const enc = Buffer.concat(u.frames);
      if (enc.length !== u.totalEnc) return reply(res, 400, { ok: false, code: 'incomplete-upload' });
      if (u.replaceBlobId && u.replaceBlobId !== u.blobId) {
        blobs.delete(u.replaceBlobId);
      }
      const createdAt = Date.now();
      blobs.set(u.blobId, {
        blobId: u.blobId,
        sizePlain: u.totalPlain,
        sizeEnc: u.totalEnc,
        chunkCount: u.chunkCount,
        createdAt,
        data: enc,
      });
      uploads.delete(uploadId);
      return reply(res, 200, {
        ok: true,
        blob: { blobId: u.blobId, sizePlain: u.totalPlain, sizeEnc: u.totalEnc, chunkCount: u.chunkCount, createdAt },
        usage: blobUsage(),
      });
    }
    const uplAbortMatch = /^\/api\/vault\/blobs\/uploads\/([^/]+)$/.exec(pathname);
    if (req.method === 'DELETE' && uplAbortMatch) {
      uploads.delete(decodeURIComponent(uplAbortMatch[1]));
      return reply(res, 200, { ok: true });
    }
    const blobMatch = /^\/api\/vault\/blobs\/([^/]+)$/.exec(pathname);
    if (blobMatch) {
      const blobId = decodeURIComponent(blobMatch[1]);
      if (req.method === 'DELETE') {
        stats.vaultCalls.push(`DELETE blob:${blobId}`);
        if (!blobs.has(blobId)) return reply(res, 404, { ok: false, code: 'no-blob' });
        blobs.delete(blobId);
        return reply(res, 200, { ok: true, deleted: true, usage: blobUsage() });
      }
      if (req.method === 'GET') {
        stats.vaultCalls.push(`GET blob:${blobId}`);
        const b = blobs.get(blobId);
        if (!b) return reply(res, 404, { ok: false, code: 'no-blob' });
        const sc = urlObj.searchParams.has('startChunk') ? Number(urlObj.searchParams.get('startChunk')) : 0;
        const ec = urlObj.searchParams.has('endChunk') ? Number(urlObj.searchParams.get('endChunk')) : b.chunkCount - 1;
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
        res.end(slice);
        return;
      }
    }

    const verMatch = /^\/api\/vault\/items\/([^/?]+)\/versions(?:\/(\d+))?$/.exec(pathname);
    if (verMatch && req.method === 'GET') {
      const key = decodeURIComponent(verMatch[1]);
      const verStr = verMatch[2];
      const rows = itemVersions.get(key) || [];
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

    const m = /^\/api\/vault\/items\/([^/?]+)$/.exec(pathname);
    if (!m) return reply(res, 404, { ok: false, code: 'not-found' });
    const key = decodeURIComponent(m[1]);
    stats.vaultCalls.push(`${req.method} ${key}`);
    const cur = items.get(key);
    if (req.method === 'GET') {
      if (!cur || cur.deleted) {
        return reply(res, 404, {
          ok: false,
          code: 'no-item',
          message: '没有这一条。',
          current: cur ? { version: cur.version, deleted: true } : null,
        });
      }
      return reply(res, 200, { ok: true, item: { key, version: cur.version, deleted: false, data: cur.data, updatedAt: cur.updatedAt, writer: cur.writer } });
    }
    if (req.method === 'PUT') {
      if (!/^application\/json/.test(String(req.headers['content-type']))) return reply(res, 415, { ok: false, code: 'bad-type' });
      const { baseVersion, data } = await readJsonBody(req);
      if (vault.beforePut) vault.beforePut(key, baseVersion);
      const curNow = items.get(key);
      if ((curNow?.version ?? 0) !== baseVersion) {
        return reply(res, 409, {
          ok: false,
          code: 'conflict',
          message: '冲突',
          current: { version: curNow?.version ?? 0, deleted: Boolean(curNow?.deleted) },
        });
      }
      const version = (curNow?.version ?? 0) + 1;
      nextSeq += 1;
      const updatedAt = nowMs();
      const writer = { kind: 'mcp', loginId: 'login_mcp_1', name: 'Gemini' };
      items.set(key, { version, seq: nextSeq, data, deleted: false, updatedAt, writer });
      recordVaultVersion(key, {
        version,
        size: Buffer.byteLength(String(data ?? ''), 'utf8'),
        updatedAt,
        deleted: false,
        writer,
        data,
      });
      return reply(res, 200, { ok: true, item: { key, version, seq: nextSeq, deleted: false, updatedAt, writer } });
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
      const version = cur.version + 1;
      nextSeq += 1;
      const updatedAt = nowMs();
      const writer = { kind: 'mcp', loginId: 'login_mcp_1', name: 'Gemini' };
      items.set(key, { version, seq: nextSeq, data: null, deleted: true, updatedAt, writer });
      recordVaultVersion(key, { version, size: 0, updatedAt, deleted: true, writer, data: null });
      return reply(res, 200, { ok: true, item: { key, version, seq: nextSeq, deleted: true, updatedAt, writer } });
    }
    return reply(res, 405, { ok: false, code: 'method' });
  });

  const accountOrigin = await listen(accountServer);
  const vaultOrigin = await listen(vaultServer);
  const logs = [];

  const rawAccountResolver = createAccountResolver({ accountOrigin, internalSecret: INTERNAL });
  // 兼容尚未合并 keyTier 透传的旧版 visuhive-mcp：若网关解析结果未带 keyTier，则由测试桩补齐
  const accountResolver = {
    invalidate: rawAccountResolver.invalidate?.bind(rawAccountResolver),
    async resolve(secret) {
      const auth = await rawAccountResolver.resolve(secret);
      if (auth && auth.keyTier === undefined) {
        const s = secrets.get(secret);
        return { ...auth, keyTier: s?.keyTier === 'internal' ? 'internal' : 'external' };
      }
      return auth;
    },
  };
  const staticResolver = includeStatic ? createStaticTokenResolver({ staticToken: STATIC_TOKEN }) : null;
  const resolver = createCompositeResolver({ accountResolver, staticResolver });
  const plugin = createAssistantPlugin({ vaultOrigin, ...(typeof now === 'function' ? { now } : {}) });
  const gateway = createMcpGateway({
    resolver,
    plugins: [plugin],
    rateLimitPerMin: perMinute,
    log: (l) => logs.push(l),
  });
  const gatewayServer = createServer(gateway);
  const mcpOrigin = await listen(gatewayServer);

  const secret = `mcpk_${randomBytes(24).toString('base64url')}`;
  secrets.set(secret, { keyId: 'login_mcp_1', keyName: 'Gemini' });

  async function rpc(payload, { key = secret, route = 'assistant', method = 'POST', raw } = {}) {
    const urlPath = route === 'all' ? `/${key}` : `/${route}/${key}`;
    const res = await fetch(`${mcpOrigin}${urlPath}`, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: method === 'POST' ? (raw ?? JSON.stringify(payload)) : undefined,
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
  }

  let nextId = 1;
  async function call(name, args, opts = {}) {
    const r = await rpc({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } }, opts);
    if (r.body?.error) throw Object.assign(new Error(r.body.error.message), { rpc: r.body.error, status: r.status });
    return {
      text: r.body.result.content.map((c) => c.text).join('\n'),
      isError: Boolean(r.body.result.isError),
      structuredContent: r.body.result.structuredContent,
    };
  }

  return {
    account,
    dataKey,
    secret,
    staticToken: STATIC_TOKEN,
    secrets,
    tokens,
    stats,
    vault,
    logs,
    accountOrigin,
    vaultOrigin,
    mcpOrigin,
    rpc,
    call,
    resolver,
    async close() {
      for (const s of [gatewayServer, accountServer, vaultServer]) {
        s.closeAllConnections?.();
        await new Promise((r) => s.close(r));
      }
    },
  };
}

/** 一份和桌面程序一样形状的清单。 */
export function sampleManifest() {
  return {
    update_time: '2026-12-01 10:00:00',
    items: [
      { id: 'table', kind: 'sheet', title: '表格', group: 'sheet' },
      { id: 'plan', kind: 'plan', title: '计划表格', group: 'sheet', access: 'write' },
      { id: 'notebook.md', kind: 'doc', title: '文档', group: 'doc' },
      { id: 'doc_d9bbdc', kind: 'doc', title: '自动化工具-Issues', group: 'grp_dev', access: 'write' },
      { id: 'doc_c7a2da', kind: 'doc', title: '项目总览', group: 'grp_dev', access: 'write' },
      { id: 'doc_ro0001', kind: 'doc', title: '规章', group: 'grp_a', access: 'read' },
      { id: 'doc_se0001', kind: 'doc', title: '密码本', group: 'doc', access: 'secret' },
      { id: 'sheet_se01', kind: 'sheet', title: '工资', group: 'sheet', access: 'secret' },
    ],
    groups: [
      { id: 'sheet', title: '表格', builtin: true },
      { id: 'doc', title: 'MD', builtin: true },
      { id: 'grp_a', title: '工作', builtin: false },
      { id: 'grp_dev', title: '项目开发', builtin: false },
      { id: 'schedule', title: '更多', builtin: true },
    ],
    deleted: ['doc_gone01'],
    deleted_groups: [],
  };
}

export function seedSample(world) {
  const v = world.vault;
  v.seed('notebook.json', sampleManifest());
  v.seed('table', {
    cols: ['时间', '项目', '备注'],
    rows: [
      ['12-01', '买菜', ''],
      ['12-02', '写 | 报告', '第一行\n第二行'],
      ['12-03', '复盘', '晚间'],
    ],
  });
  v.seed('plan', {
    cols: ['状态', '任务', '时间', '备注'],
    rows: [
      ['待办', '交房租', '12-05', ''],
      ['待办', '同步文档', '12-06', '旧备注'],
    ],
  });
  v.seed('notebook.md', { text: '# 笔记\n\n第一段\n苹果三个\n第五行' });
  v.seed('doc_d9bbdc', { text: '# Issues\n\n### 1. 窗口吸附\n暂无改动\n\n### 2. 公式渲染\n已修复' });
  v.seed('doc_c7a2da', {
    text: [
      '# 项目总览',
      '',
      '## 活跃项目',
      '1. **VisuHive**',
      '2. **VisuHive-Studio**',
      '3. **自动化工具（日记代码）**',
      '',
      '## 归档',
      '3. **自动化工具（日记代码）**',
    ].join('\n'),
  });
  v.seed('doc_ro0001', { text: '只读的规章：不许迟到' });
  v.seed('doc_se0001', { text: '银行密码 苹果123' });
  v.seed('sheet_se01', { cols: ['人', '工资'], rows: [['张三', '苹果9000']] });
}
