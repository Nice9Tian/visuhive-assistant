// 个人端在线 MCP 文件工具（visuhive_file_list / visuhive_file_delete）。
// 与记事本工具一致，仅在账号鉴权模式（hasNotebookAuth）下激活；纯静态 Token 模式自动隐藏。
import { AuthError, ToolError, UpstreamError, defineTool } from 'visuhive-mcp';
import { MAX_ACCOUNT_BLOB_BYTES, MAX_FILE_BYTES } from './blob-crypto.mjs';
import { DEFAULT_AIDESK_PUBLIC_BASE, hasNotebookAuth } from './notebook-tools.mjs';
import { Conflict, Unreadable, VaultError } from './vault.mjs';

export const FILES_MANIFEST_KEY = 'files.json';

const VALID_BACKENDS = new Set(['visuhive', 'neco-linux', 'google-drive']);
const NECO_DRIVE_SOURCE_REF_RE = /^[0-9a-f]{2}\/[0-9a-f]{64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

const str = (v) => (v === null || v === undefined ? '' : String(v));
const mdCell = (v) => str(v).replace(/\|/g, '\\|').replace(/\r\n/g, '\n').replace(/\n/g, ' ');

function resolveKeyTier(ctx) {
  return ctx?.auth?.keyTier === 'internal' ? 'internal' : 'external';
}

/** 生成文件在线直达深链：${base}/file/${encodeURIComponent(String(id))}。 */
export function fileUrl(id, baseUrl) {
  const raw = baseUrl !== undefined && baseUrl !== null && String(baseUrl).trim()
    ? String(baseUrl).trim()
    : (process.env.AIDESK_PUBLIC_BASE || DEFAULT_AIDESK_PUBLIC_BASE).trim();
  const base = raw.replace(/\/+$/, '') || DEFAULT_AIDESK_PUBLIC_BASE;
  return `${base}/file/${encodeURIComponent(String(id))}`;
}

/** 格式化字节数为人类易读文本（如 512 B / 12.4 KiB / 1.50 MiB / 2.00 GiB）。 */
export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let val = n / 1024;
  let u = 0;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u += 1;
  }
  const digits = val >= 100 ? 1 : 2;
  return `${val.toFixed(digits)} ${units[u]}`;
}

function requireVault(ctx) {
  if (!ctx?.vault) {
    throw new ToolError('当前会话未启用 VisuHive 文件访问凭证，无法操作文件。', { code: 'NO_VAULT' });
  }
  return ctx.vault;
}

async function runWithVaultErrors(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ToolError || e?.isToolError) throw e;
    if (e instanceof Unreadable) throw new ToolError(e.message, { code: 'UNREADABLE' });
    if (e instanceof AuthError || e?.isAuthError) {
      throw new ToolError(e.message || '登录已经失效。', { code: 'AUTH_ERROR' });
    }
    if (e instanceof UpstreamError || e?.isUpstreamError) {
      throw new ToolError(e.message || '保险箱连不上，过一会儿再试。', { code: 'UPSTREAM_ERROR' });
    }
    if (e instanceof VaultError) {
      throw new ToolError(e.message || `保险箱错误（${e.code}）`, { code: e.code });
    }
    throw e;
  }
}

function normalizeFileCache(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      state: 'none',
      blobId: null,
      cachedSha256: null,
      cachedAt: null,
      lastAccessedAt: null,
    };
  }
  const blobId = typeof raw.blobId === 'string' && raw.blobId.trim() ? raw.blobId.trim() : null;
  const state = raw.state === 'resident' && blobId ? 'resident' : 'none';
  return {
    state,
    blobId: state === 'resident' ? blobId : null,
    cachedSha256: state === 'resident' && typeof raw.cachedSha256 === 'string' && raw.cachedSha256.trim()
      ? raw.cachedSha256.trim().toLowerCase()
      : null,
    cachedAt: state === 'resident' && typeof raw.cachedAt === 'string' && raw.cachedAt.trim()
      ? raw.cachedAt.trim()
      : null,
    lastAccessedAt: state === 'resident' && typeof raw.lastAccessedAt === 'string' && raw.lastAccessedAt.trim()
      ? raw.lastAccessedAt.trim()
      : null,
  };
}

function normalizeFilesList(payload) {
  const list = Array.isArray(payload?.files) ? payload.files : [];
  const out = [];
  for (const f of list) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) continue;
    const id = typeof f.id === 'string' ? f.id.trim() : '';
    if (!id) continue;

    let backend;
    if (f.backend === undefined || f.backend === null || f.backend === '') {
      backend = 'visuhive';
    } else if (typeof f.backend === 'string' && VALID_BACKENDS.has(f.backend)) {
      backend = f.backend;
    } else {
      continue;
    }

    const rawBlobId = typeof f.blobId === 'string' && f.blobId.trim() ? f.blobId.trim() : null;
    if (backend === 'visuhive' && !rawBlobId) continue;

    const sha256 = str(f.sha256).trim().toLowerCase();
    let sourceRef = null;
    if (backend === 'neco-linux') {
      if (typeof f.sourceRef !== 'string' || !NECO_DRIVE_SOURCE_REF_RE.test(f.sourceRef)) continue;
      if (sha256 && SHA256_RE.test(sha256) && f.sourceRef !== `${sha256.slice(0, 2)}/${sha256}`) continue;
      sourceRef = f.sourceRef;
    } else if (backend === 'google-drive') {
      sourceRef = typeof f.sourceRef === 'string' && f.sourceRef.trim() ? f.sourceRef.trim() : null;
    }

    const access =
      f.access === undefined || f.access === null || f.access === '' || f.access === 'normal'
        ? 'normal'
        : 'secret';
    if (access === 'secret' && backend === 'google-drive') continue;

    const revRaw = Number(f.rev);
    const rev = Number.isSafeInteger(revRaw) && revRaw >= 1 ? revRaw : 1;
    const isProtected = f.protected === true;
    const cache = backend === 'visuhive' ? null : normalizeFileCache(f.cache);

    out.push({
      id,
      backend,
      sourceRef,
      blobId: backend === 'visuhive' ? rawBlobId : null,
      rev,
      protected: isProtected,
      access,
      cache,
      title: typeof f.title === 'string' && f.title.trim() ? f.title.trim() : str(f.fileName || id),
      fileName: str(f.fileName || f.title || id),
      mimeType: str(f.mimeType || 'application/octet-stream'),
      size: Number.isFinite(Number(f.size)) ? Number(f.size) : 0,
      sha256,
      group: typeof f.group === 'string' && f.group.trim() ? f.group.trim() : '',
      summary: typeof f.summary === 'string' && f.summary.trim() ? f.summary.trim() : '',
      previewBlobId: typeof f.previewBlobId === 'string' && f.previewBlobId.trim() ? f.previewBlobId.trim() : null,
      createdAt: str(f.createdAt),
      updatedAt: str(f.updatedAt || f.createdAt),
    });
  }
  return out;
}

function formatBackendAndFlags(f) {
  const parts = [f.backend];
  if (f.backend === 'neco-linux') {
    parts.push(f.cache?.state === 'resident' ? '已缓存' : '本地源');
  }
  if (f.protected) parts.push('🔒已保护');
  if (f.access === 'secret') parts.push('[保密]');
  return parts.join(' ');
}

function sortByUpdatedDesc(files) {
  return [...files].sort((a, b) => {
    const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
    const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
    if (tb !== ta) return tb - ta;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
}

function formatUsageLine(usage) {
  const used = Number(usage?.usedBytes ?? 0);
  const limit = Number(usage?.limitBytes || MAX_ACCOUNT_BLOB_BYTES);
  const count = Number(usage?.blobCount ?? 0);
  const pct = limit > 0 ? ((used / limit) * 100).toFixed(1) : '0.0';
  return `存储空间：已用 ${formatBytes(used)} / ${formatBytes(limit)}（${pct}%，共 ${count} 个密文块文件）`;
}

function findFileForDelete(files, ref, keyTier) {
  const want = String(ref ?? '').trim();
  if (!want) throw new ToolError('要给出文件 id（visuhive_file_list 返回的 id）或唯一标题。');
  let hit = files.find((f) => f.id === want);
  if (hit) {
    if (hit.access === 'secret' && keyTier !== 'internal') {
      throw new ToolError('外部 MCP 密钥无权删除保密文件。', { code: 'SECRET_FORBIDDEN' });
    }
    return hit;
  }

  const byTitleAll = files.filter((f) => f.title === want);
  if (keyTier !== 'internal') {
    const byTitleNormal = byTitleAll.filter((f) => f.access !== 'secret');
    const hasSecretMatch = byTitleAll.some((f) => f.access === 'secret');
    if (byTitleNormal.length === 0 && hasSecretMatch) {
      throw new ToolError('外部 MCP 密钥无权删除保密文件。', { code: 'SECRET_FORBIDDEN' });
    }
    if (byTitleNormal.length === 1) {
      return byTitleNormal[0];
    }
    if (byTitleNormal.length > 1) {
      throw new ToolError(
        `有 ${byTitleNormal.length} 个文件都叫「${want}」，请改用 id：${byTitleNormal.map((f) => f.id).join('、')}`,
      );
    }
  } else {
    if (byTitleAll.length === 1) {
      return byTitleAll[0];
    }
    if (byTitleAll.length > 1) {
      throw new ToolError(
        `有 ${byTitleAll.length} 个文件都叫「${want}」，请改用 id：${byTitleAll.map((f) => f.id).join('、')}`,
      );
    }
  }
  throw new ToolError(`没有这个文件：${want}。请先用 visuhive_file_list 查看现有文件。`);
}

export const visuhiveFileListTool = defineTool({
  name: 'visuhive_file_list',
  title: 'VisuHive File List',
  description:
    '列出用户在 VisuHive 加密云盘（AI Desk 文件）中保存的大文件清单（PPT、PDF、图片、文档、数据压缩包等）与存储空间配额使用情况。'
    + '按更新时间倒序返回 id、标题、文件名、MIME 类型、大小、分组、摘要与在线查看链接（https://visuhive.com/ai-desk/file/<id>）。'
    + '可按 group 或 query 关键词过滤。上传或下载本地文件请使用本机 CLI 的 visuhive_file_upload / visuhive_file_download。',
  mode: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      group: { type: 'string', description: '可选：按分组名精确过滤（不分大小写）' },
      query: { type: 'string', description: '可选：按标题、文件名、摘要、分组或 MIME 类型搜索（不分大小写）' },
    },
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const vault = requireVault(ctx);
      const [manifestSnap, usage] = await Promise.all([
        vault.read(FILES_MANIFEST_KEY),
        vault.getBlobUsage().catch(() => ({
          usedBytes: 0,
          limitBytes: MAX_ACCOUNT_BLOB_BYTES,
          blobCount: 0,
          maxFileBytes: MAX_FILE_BYTES,
        })),
      ]);

      const keyTier = resolveKeyTier(ctx);
      const rawFiles = sortByUpdatedDesc(manifestSnap.exists ? normalizeFilesList(manifestSnap.payload) : []);
      const allFiles = keyTier === 'internal'
        ? rawFiles
        : rawFiles.filter((f) => f.access !== 'secret');
      const groupFilter = typeof args?.group === 'string' ? args.group.trim().toLowerCase() : '';
      const queryFilter = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';

      const filtered = allFiles.filter((f) => {
        if (groupFilter && f.group.toLowerCase() !== groupFilter) return false;
        if (queryFilter) {
          const hay = [f.id, f.title, f.fileName, f.mimeType, f.group, f.summary, f.backend].join(' ').toLowerCase();
          if (!hay.includes(queryFilter)) return false;
        }
        return true;
      });

      const usageLine = formatUsageLine(usage);
      if (!allFiles.length) {
        return `${usageLine}\n\n当前还没有上传任何文件。`;
      }
      if (!filtered.length) {
        return `${usageLine}\n\n没有匹配筛选条件的文件（总计 ${allFiles.length} 个文件）。`;
      }

      const lines = [
        usageLine,
        '',
        '| id | 标题 | 文件名 | 类型 | 大小 | 存储与状态 | 分组 | 摘要 | 链接 |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      ];
      for (const f of filtered) {
        lines.push(
          `| ${mdCell(f.id)} | ${mdCell(f.title)} | ${mdCell(f.fileName)} | ${mdCell(f.mimeType)} | ${mdCell(formatBytes(f.size))} | ${mdCell(formatBackendAndFlags(f))} | ${mdCell(f.group || '-')} | ${mdCell(f.summary || '-')} | ${mdCell(fileUrl(f.id, ctx?.aideskPublicBase))} |`,
        );
      }
      return lines.join('\n');
    });
  },
});

export const visuhiveFileDeleteTool = defineTool({
  name: 'visuhive_file_delete',
  title: 'VisuHive File Delete',
  description:
    '永久删除用户在 VisuHive 加密云盘中的一个文件（支持按 id 或唯一标题匹配），同时清理其底层加密 Blob 与预览件并释放配额。此操作不可撤销。',
  mode: 'write-destructive',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '文件 id（visuhive_file_list 返回的 id）或唯一标题' },
    },
    required: ['id'],
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const vault = requireVault(ctx);
      const ref = String(args?.id ?? '').trim();
      if (!ref) {
        throw new ToolError('要给出文件 id（visuhive_file_list 返回的 id）或唯一标题。');
      }

      const keyTier = resolveKeyTier(ctx);
      let removed = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const snap = await vault.read(FILES_MANIFEST_KEY);
        const rawPayload = snap.exists && snap.payload && typeof snap.payload === 'object'
          ? structuredClone(snap.payload)
          : { version: 1, files: [] };
        const files = normalizeFilesList(rawPayload);
        const target = findFileForDelete(files, ref, keyTier);
        if (target.protected === true) {
          throw new ToolError(
            '该文件已开启防修改保护（protected），禁止删除。请先在 AI Desk 网页端手动解除保护。',
            { code: 'FILE_PROTECTED' },
          );
        }
        const nextFiles = (Array.isArray(rawPayload.files) ? rawPayload.files : [])
          .filter((f) => !(f && typeof f === 'object' && String(f.id ?? '').trim() === target.id));
        const updatedManifest = {
          ...rawPayload,
          version: rawPayload.version ?? 1,
          updatedAt: new Date().toISOString(),
          files: nextFiles,
        };
        try {
          await vault.write(FILES_MANIFEST_KEY, snap.version, updatedManifest);
          removed = target;
          break;
        } catch (err) {
          if (err instanceof Conflict && attempt === 0) {
            continue;
          }
          throw err;
        }
      }

      let latestUsage = null;
      const deleteIgnore404 = async (blobId) => {
        if (!blobId) return;
        try {
          const res = await vault.deleteBlob(blobId);
          if (res?.usage) latestUsage = res.usage;
        } catch (err) {
          if (err instanceof VaultError && err.status === 404) return;
          throw err;
        }
      };

      const deletedBlobs = new Set();
      for (const blobId of [removed.blobId, removed.cache?.blobId, removed.previewBlobId]) {
        if (blobId && !deletedBlobs.has(blobId)) {
          deletedBlobs.add(blobId);
          await deleteIgnore404(blobId);
        }
      }
      if (!latestUsage) {
        latestUsage = await vault.getBlobUsage().catch(() => null);
      }

      const usageSuffix = latestUsage ? `\n${formatUsageLine(latestUsage)}` : '';
      return `已删除文件「${removed.title}」（id=${removed.id}，文件名=${removed.fileName}，大小=${formatBytes(removed.size)}）。${usageSuffix}`;
    });
  },
});
