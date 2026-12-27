// 保险箱（VisuHive vault/，接口见 VisuHive 仓库 docs/vault.md）的客户端，外加一层「按键读写内容」：
// 加密解密、访问凭证失效时重新认一次人、版本号对不上抛 Conflict 都在这里。
import { AuthError, UpstreamError } from 'visuhive-mcp';
import { unseal, seal, KeyMismatch, Corrupt } from './crypto.mjs';

export class VaultError extends Error {
  constructor(status, code, message, body = {}) {
    super(message || code);
    this.name = 'VaultError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}
export class Conflict extends VaultError {
  constructor(body) {
    super(409, 'conflict', '这一条刚被别的设备改过。', body);
    this.name = 'Conflict';
  }
}
export class Unreadable extends Error {
  constructor(message) {
    super(message);
    this.name = 'Unreadable';
  }
}

function toTimestampMs(v) {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return 0;
    return v < 1e11 ? v * 1000 : v;
  }
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return 0;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) ? (n < 1e11 ? n * 1000 : n) : 0;
    }
    const parsed = Date.parse(trimmed.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T'));
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function clampRecentLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n)) return 50;
  return Math.max(1, Math.min(500, Math.trunc(n)));
}

function compareRecentVersions(a, b) {
  return (
    (toTimestampMs(b.updatedAt) - toTimestampMs(a.updatedAt))
    || (Number(b.version) - Number(a.version))
    || String(a.key).localeCompare(String(b.key))
  );
}

function normalizeRecentVersionEntry(v) {
  return {
    key: String(v.key),
    version: Number(v.version),
    size: Number(v.size ?? 0),
    updatedAt: v.updatedAt ?? null,
    deleted: Boolean(v.deleted),
    writer: v.writer ?? null,
  };
}

const RECENT_VERSIONS_KEY_BATCH = 100;

export function createVaultClient({ vaultOrigin, fetchImpl = fetch, timeoutMs = 15000 }) {
  async function call(method, path, token, body) {
    let res;
    try {
      res = await fetchImpl(new URL(path, vaultOrigin), {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new UpstreamError('保险箱连不上，过一会儿再试。');
    }
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.ok !== false) return data;
    if (res.status === 409 && data?.code === 'conflict') throw new Conflict(data);
    throw new VaultError(
      res.status,
      String(data?.code || `http-${res.status}`),
      String(data?.message || `保险箱回了 ${res.status}`),
      data,
    );
  }
  const at = (key) => `/api/vault/items/${encodeURIComponent(key)}`;
  return {
    /** { version, deleted, data|null }。没有这一条是版本 0；删了的是墓碑的版本。 */
    async get(token, key) {
      try {
        const { item } = await call('GET', at(key), token);
        return { version: Number(item.version), deleted: false, data: item.data ?? null };
      } catch (e) {
        if (e instanceof VaultError && e.status === 404 && e.code === 'no-item') {
          const cur = e.body?.current || {};
          return { version: Number(cur.version) || 0, deleted: Boolean(cur.deleted), data: null };
        }
        throw e;
      }
    },
    async put(token, key, baseVersion, data) {
      const { item } = await call('PUT', at(key), token, { baseVersion, data });
      return { version: Number(item.version) };
    },
    async delete(token, key) {
      try {
        const { item } = await call('DELETE', at(key), token);
        return { version: Number(item?.version ?? 0), deleted: true };
      } catch (e) {
        if (e instanceof VaultError && e.status === 404) {
          return { version: Number(e.body?.current?.version ?? 0), deleted: false };
        }
        throw e;
      }
    },
    async versions(token, key) {
      try {
        const data = await call('GET', `${at(key)}/versions`, token);
        const list = Array.isArray(data?.versions) ? data.versions : [];
        return list.map((v) => ({
          version: Number(v.version),
          size: v.size !== undefined ? Number(v.size) : undefined,
          updatedAt: v.updatedAt ?? null,
          deleted: Boolean(v.deleted),
          writer: v.writer ?? null,
        }));
      } catch (e) {
        if (e instanceof VaultError && e.status === 404) {
          return [];
        }
        throw e;
      }
    },
    async version(token, key, n) {
      const ver = Number(n);
      if (!Number.isInteger(ver) || ver < 1) {
        throw new VaultError(400, 'bad-version', '版本号必须是正整数。');
      }
      try {
        const { item } = await call('GET', `${at(key)}/versions/${ver}`, token);
        return {
          version: Number(item?.version ?? ver),
          updatedAt: item?.updatedAt ?? null,
          deleted: Boolean(item?.deleted),
          writer: item?.writer ?? null,
          data: item?.data ?? null,
        };
      } catch (e) {
        if (e instanceof VaultError && e.status === 404 && (e.code === 'no-version' || e.code === 'no-item')) {
          return null;
        }
        throw e;
      }
    },
    async listItems(token, { ifHead } = {}) {
      const hasIfHead = ifHead !== undefined && ifHead !== null && String(ifHead) !== '';
      const qs = hasIfHead ? `?ifHead=${encodeURIComponent(String(ifHead))}` : '';
      const data = await call('GET', `/api/vault/items${qs}`, token);
      const rawItems = Array.isArray(data?.items) ? data.items : [];
      return {
        changed: Boolean(data?.changed ?? true),
        head: Number(data?.head ?? 0),
        items: rawItems.map((it) => ({
          key: String(it.key),
          version: Number(it.version),
          seq: Number(it.seq ?? 0),
          size: Number(it.size ?? 0),
          updatedAt: it.updatedAt ?? null,
          deleted: Boolean(it.deleted),
          writer: it.writer ?? null,
        })),
      };
    },
    async recentVersions(token, { limit = 50, keys } = {}) {
      const clampedLimit = clampRecentLimit(limit);
      if (Array.isArray(keys)) {
        const uniqueKeys = [...new Set(keys.map((k) => String(k)).filter(Boolean))];
        if (uniqueKeys.length === 0) return [];
        const fetchBatch = async (batch) => {
          const keyQuery = batch.some((k) => k.includes(','))
            ? batch.map((k) => `key=${encodeURIComponent(k)}`).join('&')
            : `keys=${batch.map((k) => encodeURIComponent(k)).join(',')}`;
          const data = await call('GET', `/api/vault/versions?limit=${clampedLimit}&${keyQuery}`, token);
          const list = Array.isArray(data?.versions) ? data.versions : [];
          return list.map(normalizeRecentVersionEntry);
        };
        if (uniqueKeys.length <= RECENT_VERSIONS_KEY_BATCH) {
          return fetchBatch(uniqueKeys);
        }
        const byId = new Map();
        for (let i = 0; i < uniqueKeys.length; i += RECENT_VERSIONS_KEY_BATCH) {
          const batch = uniqueKeys.slice(i, i + RECENT_VERSIONS_KEY_BATCH);
          const rows = await fetchBatch(batch);
          for (const row of rows) {
            const id = `${row.key}#${row.version}`;
            if (!byId.has(id)) byId.set(id, row);
          }
        }
        return [...byId.values()].sort(compareRecentVersions).slice(0, clampedLimit);
      }
      const data = await call('GET', `/api/vault/versions?limit=${clampedLimit}`, token);
      const list = Array.isArray(data?.versions) ? data.versions : [];
      return list.map(normalizeRecentVersionEntry);
    },
    async getBlobUsage(token) {
      const data = await call('GET', '/api/vault/blobs/usage', token);
      const u = data?.usage || {};
      return {
        usedBytes: Number(u.usedBytes ?? 0),
        limitBytes: Number(u.limitBytes ?? 0),
        blobCount: Number(u.blobCount ?? 0),
        maxFileBytes: Number(u.maxFileBytes ?? 0),
      };
    },
    async deleteBlob(token, blobId) {
      const data = await call('DELETE', `/api/vault/blobs/${encodeURIComponent(String(blobId))}`, token);
      return {
        deleted: Boolean(data?.deleted ?? true),
        usage: data?.usage
          ? {
              usedBytes: Number(data.usage.usedBytes ?? 0),
              limitBytes: Number(data.usage.limitBytes ?? 0),
              blobCount: Number(data.usage.blobCount ?? 0),
              maxFileBytes: Number(data.usage.maxFileBytes ?? 0),
            }
          : null,
      };
    },
  };
}

/** 一次 MCP 请求里用的保险箱：按键读写解密后的内容。who 是 resolver 给的结果，reauth() 换一组新的。 */
export function vaultSession({ client, who, reauth }) {
  let current = who;
  async function withToken(fn) {
    try {
      return await fn(current.accessToken);
    } catch (e) {
      if (!(e instanceof VaultError) || e.status !== 401) throw e;
      if (typeof reauth !== 'function') throw new AuthError('登录已经失效。');
      current = await reauth();
      try {
        return await fn(current.accessToken);
      } catch (again) {
        if (again instanceof VaultError && again.status === 401) throw new AuthError('登录已经失效。');
        throw again;
      }
    }
  }
  const crypt = (key) => ({
    dataKey: current.dataKey.key,
    keyId: current.dataKey.keyId,
    accountId: current.account.id,
    itemKey: key,
  });
  return {
    get account() { return current.account; },
    get keyId() { return current.keyId; },
    get keyName() { return String(current.keyName ?? ''); },
    get writer() {
      const loginId = current.loginId || current.keyId || undefined;
      const name = current.deviceName || current.keyName || undefined;
      return {
        kind: 'mcp',
        ...(loginId ? { loginId: String(loginId) } : {}),
        ...(name ? { name: String(name) } : {}),
      };
    },
    /** { version, exists, payload }。exists=false 时 payload 为 null（没有或已删）。解不开抛 Unreadable。 */
    async read(key) {
      const item = await withToken((t) => client.get(t, key));
      if (item.data == null) return { version: item.version, exists: false, payload: null };
      try {
        return { version: item.version, exists: true, payload: unseal(item.data, crypt(key)) };
      } catch (e) {
        if (e instanceof KeyMismatch) throw new Unreadable('这一项是用另一把钥匙加密的，在线 MCP 读不了。');
        if (e instanceof Corrupt) throw new Unreadable('这一项的内容解不开。');
        throw e;
      }
    },
    async write(key, baseVersion, payload) {
      const data = seal(payload, crypt(key));
      return withToken((t) => client.put(t, key, baseVersion, data));
    },
    async delete(key) {
      return withToken((t) => client.delete(t, key));
    },
    async versions(key) {
      return withToken((t) => client.versions(t, key));
    },
    async version(key, n) {
      const item = await withToken((t) => client.version(t, key, n));
      if (!item) return null;
      if (item.deleted || item.data == null) {
        return {
          version: item.version,
          updatedAt: item.updatedAt,
          deleted: Boolean(item.deleted),
          writer: item.writer,
          payload: null,
        };
      }
      try {
        return {
          version: item.version,
          updatedAt: item.updatedAt,
          deleted: false,
          writer: item.writer,
          payload: unseal(item.data, crypt(key)),
        };
      } catch (e) {
        if (e instanceof KeyMismatch) throw new Unreadable('这一版是用另一把钥匙加密的，在线 MCP 读不了。');
        if (e instanceof Corrupt) throw new Unreadable('这一版的内容解不开。');
        throw e;
      }
    },
    async listItems(opts) {
      return withToken((t) => client.listItems(t, opts));
    },
    async recentVersions({ limit = 50, keys } = {}) {
      const clampedLimit = clampRecentLimit(limit);
      if (Array.isArray(keys)) {
        const uniqueKeys = [...new Set(keys.map((k) => String(k)).filter(Boolean))];
        if (uniqueKeys.length === 0) return [];
      }
      try {
        return await withToken((t) => client.recentVersions(t, { limit: clampedLimit, keys }));
      } catch (e) {
        if (!(e instanceof VaultError) || e.status !== 404) throw e;
        // 向后兼容旧版 Vault（尚无 GET /api/vault/versions）：回退到 listItems + 按 updatedAt 降序剪枝拉取 versions(key)
        const listed = await this.listItems();
        const keySet = Array.isArray(keys) ? new Set(keys.map((k) => String(k)).filter(Boolean)) : null;
        const candidates = (Array.isArray(listed?.items) ? listed.items : [])
          .filter((it) => !keySet || keySet.has(String(it.key)))
          .sort(compareRecentVersions);

        const seen = new Set();
        let collected = [];
        for (const cand of candidates) {
          if (collected.length >= clampedLimit) {
            const cutoff = collected[clampedLimit - 1];
            const cutoffMs = toTimestampMs(cutoff.updatedAt);
            const candMs = toTimestampMs(cand.updatedAt);
            if (
              cutoffMs > candMs
              || (
                cutoffMs === candMs
                && (
                  cutoff.version > cand.version
                  || (cutoff.version === cand.version && String(cutoff.key).localeCompare(String(cand.key)) < 0)
                )
              )
            ) {
              break;
            }
          }
          const vers = await this.versions(cand.key);
          for (const v of vers) {
            const entry = normalizeRecentVersionEntry({ ...v, key: cand.key });
            const id = `${entry.key}#${entry.version}`;
            if (seen.has(id)) continue;
            seen.add(id);
            collected.push(entry);
          }
          collected.sort(compareRecentVersions);
          if (collected.length > clampedLimit) {
            collected = collected.slice(0, clampedLimit);
          }
        }
        return collected;
      }
    },
    async getBlobUsage() {
      return withToken((t) => client.getBlobUsage(t));
    },
    async deleteBlob(blobId) {
      return withToken((t) => client.deleteBlob(t, blobId));
    },
  };
}
