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
    async getBlobUsage() {
      return withToken((t) => client.getBlobUsage(t));
    },
    async deleteBlob(blobId) {
      return withToken((t) => client.deleteBlob(t, blobId));
    },
  };
}
