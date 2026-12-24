// 个人端在线 MCP 文件工具（visuhive_file_list / visuhive_file_delete）。
// 与记事本工具一致，仅在账号鉴权模式（hasNotebookAuth）下激活；纯静态 Token 模式自动隐藏。
import { AuthError, ToolError, UpstreamError, defineTool } from 'visuhive-mcp';
import { MAX_ACCOUNT_BLOB_BYTES, MAX_FILE_BYTES } from './blob-crypto.mjs';
import { DEFAULT_AIDESK_PUBLIC_BASE, hasNotebookAuth } from './notebook-tools.mjs';
import { Conflict, Unreadable, VaultError } from './vault.mjs';

export const FILES_MANIFEST_KEY = 'files.json';

const str = (v) => (v === null || v === undefined ? '' : String(v));
const mdCell = (v) => str(v).replace(/\|/g, '\\|').replace(/\r\n/g, '\n').replace(/\n/g, ' ');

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

function normalizeFilesList(payload) {
  const list = Array.isArray(payload?.files) ? payload.files : [];
  return list
    .filter((f) => f && typeof f === 'object' && typeof f.id === 'string' && f.id.trim() && typeof f.blobId === 'string' && f.blobId.trim())
    .map((f) => ({
      id: f.id.trim(),
      blobId: f.blobId.trim(),
      title: typeof f.title === 'string' && f.title.trim() ? f.title.trim() : str(f.fileName || f.id),
      fileName: str(f.fileName || f.title || f.id),
      mimeType: str(f.mimeType || 'application/octet-stream'),
      size: Number.isFinite(Number(f.size)) ? Number(f.size) : 0,
      sha256: str(f.sha256),
      group: typeof f.group === 'string' && f.group.trim() ? f.group.trim() : '',
      summary: typeof f.summary === 'string' && f.summary.trim() ? f.summary.trim() : '',
      previewBlobId: typeof f.previewBlobId === 'string' && f.previewBlobId.trim() ? f.previewBlobId.trim() : null,
      createdAt: str(f.createdAt),
      updatedAt: str(f.updatedAt || f.createdAt),
    }));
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

function findFile(files, ref) {
  const want = String(ref ?? '').trim();
  if (!want) throw new ToolError('要给出文件 id（visuhive_file_list 返回的 id）或唯一标题。');
  let hit = files.find((f) => f.id === want);
  if (!hit) {
    const byTitle = files.filter((f) => f.title === want);
    if (byTitle.length === 1) {
      hit = byTitle[0];
    } else if (byTitle.length > 1) {
      throw new ToolError(`有 ${byTitle.length} 个文件都叫「${want}」，请改用 id：${byTitle.map((f) => f.id).join('、')}`);
    }
  }
  if (!hit) {
    throw new ToolError(`没有这个文件：${want}。请先用 visuhive_file_list 查看现有文件。`);
  }
  return hit;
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

      const allFiles = sortByUpdatedDesc(manifestSnap.exists ? normalizeFilesList(manifestSnap.payload) : []);
      const groupFilter = typeof args?.group === 'string' ? args.group.trim().toLowerCase() : '';
      const queryFilter = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';

      const filtered = allFiles.filter((f) => {
        if (groupFilter && f.group.toLowerCase() !== groupFilter) return false;
        if (queryFilter) {
          const hay = [f.id, f.title, f.fileName, f.mimeType, f.group, f.summary].join(' ').toLowerCase();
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
        '| id | 标题 | 文件名 | 类型 | 大小 | 分组 | 摘要 | 链接 |',
        '| --- | --- | --- | --- | --- | --- | --- | --- |',
      ];
      for (const f of filtered) {
        lines.push(
          `| ${mdCell(f.id)} | ${mdCell(f.title)} | ${mdCell(f.fileName)} | ${mdCell(f.mimeType)} | ${mdCell(formatBytes(f.size))} | ${mdCell(f.group || '-')} | ${mdCell(f.summary || '-')} | ${mdCell(fileUrl(f.id, ctx?.aideskPublicBase))} |`,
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

      let removed = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const snap = await vault.read(FILES_MANIFEST_KEY);
        const rawPayload = snap.exists && snap.payload && typeof snap.payload === 'object'
          ? structuredClone(snap.payload)
          : { version: 1, files: [] };
        const files = normalizeFilesList(rawPayload);
        const target = findFile(files, ref);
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

      await deleteIgnore404(removed.blobId);
      if (removed.previewBlobId && removed.previewBlobId !== removed.blobId) {
        await deleteIgnore404(removed.previewBlobId);
      }
      if (!latestUsage) {
        latestUsage = await vault.getBlobUsage().catch(() => null);
      }

      const usageSuffix = latestUsage ? `\n${formatUsageLine(latestUsage)}` : '';
      return `已删除文件「${removed.title}」（id=${removed.id}，文件名=${removed.fileName}，大小=${formatBytes(removed.size)}）。${usageSuffix}`;
    });
  },
});
