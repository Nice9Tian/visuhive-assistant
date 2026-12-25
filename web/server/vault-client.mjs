// VisuHive Vault HTTP 客户端（零第三方运行时依赖，直接复用根目录 ../../mcp/crypto.mjs 加解密）。
import { Corrupt, KeyMismatch, seal, unseal } from '../../mcp/crypto.mjs';

export class VaultHttpError extends Error {
  constructor(status, code, message, body = {}) {
    super(message || code);
    this.name = 'VaultHttpError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export class VaultConflictError extends VaultHttpError {
  constructor(currentVersion, message, body = {}) {
    super(409, 'conflict', message || '版本冲突', body);
    this.name = 'VaultConflictError';
    this.currentVersion = currentVersion;
  }
}

export class VaultUnreadableError extends Error {
  constructor(message, causeCode = 'unreadable') {
    super(message);
    this.name = 'VaultUnreadableError';
    this.code = causeCode;
  }
}

export function createVaultClient({ vaultOrigin, fetchImpl = fetch, timeoutMs = 15_000 }) {
  const baseOrigin = String(vaultOrigin || 'http://127.0.0.1:8850').replace(/\/+$/, '');

  async function call(method, pathname, token, body) {
    let res;
    try {
      res = await fetchImpl(new URL(pathname, `${baseOrigin}/`), {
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
      throw new VaultHttpError(502, 'upstream-error', '保险箱服务暂不可用，请稍后再试。');
    }

    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.ok !== false) {
      return data;
    }
    if (res.status === 409 && data?.code === 'conflict') {
      const curVer = Number(data?.current?.version ?? data?.currentVersion ?? 0);
      throw new VaultConflictError(
        Number.isFinite(curVer) ? curVer : 0,
        String(data?.message || '版本冲突'),
        data,
      );
    }
    throw new VaultHttpError(
      res.status,
      String(data?.code || `http-${res.status}`),
      String(data?.message || `保险箱服务返回 ${res.status}`),
      data,
    );
  }

  const itemPath = (key) => `/api/vault/items/${encodeURIComponent(String(key))}`;

  return {
    /**
     * 列出账号在 Vault 中的条目元数据，支持 `?ifHead=<n>` 廉价轮询。
     * 返回 `{ changed, head, items }`。
     */
    async list(token, ifHead = null) {
      const qs = ifHead !== null && ifHead !== undefined
        ? `?ifHead=${encodeURIComponent(String(ifHead))}`
        : '';
      const data = await call('GET', `/api/vault/items${qs}`, token);
      const changed = data.changed !== false;
      const head = Number(data.head ?? 0);
      const items = changed && Array.isArray(data.items)
        ? data.items.map((entry) => ({
            key: String(entry?.key ?? ''),
            version: Number(entry?.version ?? 0),
            deleted: Boolean(entry?.deleted),
            size: entry?.size !== undefined ? Number(entry.size) : undefined,
            updatedAt: entry?.updatedAt ?? null,
            writer: entry?.writer ?? null,
          }))
        : [];
      return {
        changed,
        head: Number.isFinite(head) ? head : 0,
        items,
      };
    },

    /**
     * 读取单条加密记录。不存在或已删除返回 `{ version, deleted, data: null, ... }`。
     */
    async get(token, key) {
      try {
        const res = await call('GET', itemPath(key), token);
        const item = res?.item || {};
        return {
          version: Number(item.version ?? 0),
          deleted: Boolean(item.deleted),
          data: item.data ?? null,
          updatedAt: item.updatedAt ?? null,
          writer: item.writer ?? null,
          head: res?.head !== undefined ? Number(res.head) : null,
        };
      } catch (e) {
        if (e instanceof VaultHttpError && e.status === 404 && e.code === 'no-item') {
          const cur = e.body?.current || {};
          return {
            version: Number(cur.version ?? 0),
            deleted: Boolean(cur.deleted),
            data: null,
            updatedAt: cur.updatedAt ?? null,
            writer: cur.writer ?? null,
            head: null,
          };
        }
        throw e;
      }
    },

    /**
     * 乐观锁写入单条加密记录（`baseVersion` 不匹配时抛 `VaultConflictError`）。
     */
    async put(token, key, baseVersion, sealedData) {
      const res = await call('PUT', itemPath(key), token, {
        baseVersion,
        data: sealedData,
      });
      const item = res?.item || {};
      const headCandidate = res?.head ?? item?.head;
      return {
        version: Number(item.version ?? baseVersion + 1),
        updatedAt: item.updatedAt ?? null,
        writer: item.writer ?? null,
        head: headCandidate !== undefined && headCandidate !== null ? Number(headCandidate) : null,
      };
    },

    /**
     * 按 Vault 语义删除指定加密记录（若已不存在则返回 deleted: false，不报错）。
     */
    async delete(token, key) {
      try {
        const res = await call('DELETE', itemPath(key), token);
        const item = res?.item || {};
        const headCandidate = res?.head ?? item?.head;
        return {
          version: Number(item.version ?? 0),
          deleted: true,
          head: headCandidate !== undefined && headCandidate !== null ? Number(headCandidate) : null,
        };
      } catch (e) {
        if (e instanceof VaultHttpError && e.status === 404) {
          const cur = e.body?.current || {};
          return {
            version: Number(cur.version ?? 0),
            deleted: false,
            head: null,
          };
        }
        throw e;
      }
    },

    /**
     * 列出单条记录在 Vault 中保留的历史版本元数据（新的在前）。
     */
    async listVersions(token, key) {
      try {
        const res = await call('GET', `${itemPath(key)}/versions`, token);
        const list = Array.isArray(res?.versions) ? res.versions : [];
        return list.map((v) => ({
          version: Number(v?.version ?? 0),
          size: v?.size !== undefined ? Number(v.size) : undefined,
          updatedAt: v?.updatedAt ?? null,
          deleted: Boolean(v?.deleted),
          writer: v?.writer ?? null,
        }));
      } catch (e) {
        if (e instanceof VaultHttpError && e.status === 404) {
          return [];
        }
        throw e;
      }
    },

    /**
     * 获取单条记录指定整数版本的加密快照；若已裁剪或不存在则返回 null。
     */
    async getVersion(token, key, version) {
      const ver = Number(version);
      if (!Number.isInteger(ver) || ver < 1) {
        throw new VaultHttpError(400, 'bad-version', '版本号必须是正整数。');
      }
      try {
        const res = await call('GET', `${itemPath(key)}/versions/${ver}`, token);
        const item = res?.item || {};
        return {
          version: Number(item.version ?? ver),
          updatedAt: item.updatedAt ?? null,
          deleted: Boolean(item.deleted),
          writer: item.writer ?? null,
          data: item.data ?? null,
        };
      } catch (e) {
        if (e instanceof VaultHttpError && e.status === 404 && (e.code === 'no-version' || e.code === 'no-item')) {
          return null;
        }
        throw e;
      }
    },

    unsealPayload(rawData, { dataKey, keyId, accountId, itemKey }) {
      try {
        return unseal(rawData, { dataKey, keyId, accountId, itemKey });
      } catch (e) {
        if (e instanceof KeyMismatch) {
          throw new VaultUnreadableError('该条目使用了不同的数据密钥，当前无法解密。', 'key-mismatch');
        }
        if (e instanceof Corrupt) {
          throw new VaultUnreadableError('该条目密文格式损坏或无法解密。', 'corrupt');
        }
        throw e;
      }
    },

    sealPayload(payload, { dataKey, keyId, accountId, itemKey }) {
      return seal(payload, { dataKey, keyId, accountId, itemKey });
    },

    /** 初始化分块密文 Blob 上传会话。 */
    async initBlobUpload(token, { blobId, totalPlainBytes, chunkCount, replaceBlobId }) {
      const data = await call('POST', '/api/vault/blobs/uploads', token, {
        blobId,
        totalPlainBytes,
        chunkCount,
        ...(replaceBlobId ? { replaceBlobId } : {}),
      });
      return data?.upload || {};
    },

    /** 上传单个 VHB1 密文帧分块（application/octet-stream）。 */
    async putBlobChunk(token, uploadId, index, frameBuf) {
      let res;
      try {
        res = await fetchImpl(
          new URL(`/api/vault/blobs/uploads/${encodeURIComponent(String(uploadId))}/chunks/${index}`, `${baseOrigin}/`),
          {
            method: 'PUT',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/octet-stream',
              accept: 'application/json',
            },
            body: frameBuf,
            signal: AbortSignal.timeout(Math.max(timeoutMs, 60_000)),
          },
        );
      } catch {
        throw new VaultHttpError(502, 'upstream-error', '保险箱服务暂不可用，请稍后再试。');
      }
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.ok !== false) {
        return data?.chunk || { index, nextChunk: index + 1 };
      }
      throw new VaultHttpError(
        res.status,
        String(data?.code || `http-${res.status}`),
        String(data?.message || `保险箱分块上传失败（${res.status}）`),
        data,
      );
    },

    /** 完成分块上传并提交正式 Blob。 */
    async completeBlobUpload(token, uploadId) {
      const data = await call(
        'POST',
        `/api/vault/blobs/uploads/${encodeURIComponent(String(uploadId))}/complete`,
        token,
        {},
      );
      return {
        blob: data?.blob || {},
        usage: data?.usage || null,
      };
    },

    /** 取消未完成的分块上传会话。 */
    async abortBlobUpload(token, uploadId) {
      await call('DELETE', `/api/vault/blobs/uploads/${encodeURIComponent(String(uploadId))}`, token);
      return { ok: true };
    },

    /** 查询当前账号 Blob 存储配额与使用量。 */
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

    /** 删除指定 Blob 并返回最新存储使用量。 */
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

    /**
     * 按块区间流式读取密文 VHB1 帧字节流（绝不在内存中拼整文件 Buffer）。
     * 支持传入调用方 AbortSignal，客户端提前断连时立刻中断上游 Vault HTTP 请求。
     */
    async fetchBlobStream(token, blobId, { startChunk, endChunk, signal } = {}) {
      const params = new URLSearchParams();
      if (startChunk !== undefined && startChunk !== null) {
        params.set('startChunk', String(startChunk));
      }
      if (endChunk !== undefined && endChunk !== null) {
        params.set('endChunk', String(endChunk));
      }
      const qs = params.toString() ? `?${params.toString()}` : '';
      const timeoutSignal = AbortSignal.timeout(Math.max(timeoutMs, 180_000));
      const fetchSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      let res;
      try {
        res = await fetchImpl(
          new URL(`/api/vault/blobs/${encodeURIComponent(String(blobId))}${qs}`, `${baseOrigin}/`),
          {
            method: 'GET',
            headers: {
              authorization: `Bearer ${token}`,
              accept: 'application/octet-stream, application/json',
            },
            signal: fetchSignal,
          },
        );
      } catch (err) {
        if (signal?.aborted) {
          throw err;
        }
        throw new VaultHttpError(502, 'upstream-error', '保险箱服务暂不可用，请稍后再试。');
      }

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new VaultHttpError(
          res.status,
          String(data?.code || `http-${res.status}`),
          String(data?.message || `读取密文文件失败（${res.status}）`),
          data,
        );
      }

      const sizePlainRaw = res.headers.get('x-vault-blob-size-plain');
      const sizeEncRaw = res.headers.get('x-vault-blob-size-enc');
      const chunkCountRaw = res.headers.get('x-vault-blob-chunk-count');
      const startChunkRaw = res.headers.get('x-vault-blob-start-chunk');
      const endChunkRaw = res.headers.get('x-vault-blob-end-chunk');

      return {
        body: res.body,
        headers: res.headers,
        sizePlain: sizePlainRaw !== null ? Number(sizePlainRaw) : NaN,
        sizeEnc: sizeEncRaw !== null ? Number(sizeEncRaw) : NaN,
        chunkCount: chunkCountRaw !== null ? Number(chunkCountRaw) : NaN,
        startChunk: startChunkRaw !== null ? Number(startChunkRaw) : (startChunk ?? 0),
        endChunk: endChunkRaw !== null ? Number(endChunkRaw) : endChunk,
      };
    },
  };
}
