// 个人端在线 MCP 文件工具（visuhive_file_list / visuhive_file_update / visuhive_file_delete）。
// 与记事本工具一致，仅在账号鉴权模式（hasNotebookAuth）下激活；纯静态 Token 模式自动隐藏。
import { AuthError, ToolError, UpstreamError, defineTool } from 'visuhive-mcp';
import { MAX_ACCOUNT_BLOB_BYTES, MAX_FILE_BYTES } from './blob-crypto.mjs';
import { DEFAULT_AIDESK_PUBLIC_BASE, hasNotebookAuth } from './notebook-tools.mjs';
import { Conflict, Unreadable, VaultError } from './vault.mjs';

export const FILES_MANIFEST_KEY = 'files.json';
export const MAX_BATCH_FILE_UPDATES = 500;

const MAX_FILE_TITLE_CHARS = 200;
const MAX_FILE_GROUP_CHARS = 80;
const MAX_FILE_SUMMARY_CHARS = 1000;
const MAX_UPDATE_CAS_ATTEMPTS = 3;
const MAX_FULL_REPORT_ITEMS = 20;
const LARGE_REPORT_SAMPLE_ITEMS = 10;
const ALLOWED_UPDATE_KEYS = new Set(['id', 'title', 'group', 'summary']);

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
    // A chat lock is stricter than ordinary file access: even internal keys cannot list,
    // probe by title, mutate or delete these attachments through the model's tools.
    if (Array.isArray(f.assistantLocks) && f.assistantLocks.length) continue;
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

function findFileByRef(files, ref, keyTier, { secretForbiddenMessage }) {
  const want = String(ref ?? '').trim();
  if (!want) throw new ToolError('要给出文件 id（visuhive_file_list 返回的 id）或唯一标题。');
  const hit = files.find((f) => f.id === want);
  if (hit) {
    if (hit.access === 'secret' && keyTier !== 'internal') {
      throw new ToolError(secretForbiddenMessage, { code: 'SECRET_FORBIDDEN' });
    }
    return hit;
  }

  const byTitleAll = files.filter((f) => f.title === want);
  if (keyTier !== 'internal') {
    const byTitleNormal = byTitleAll.filter((f) => f.access !== 'secret');
    const hasSecretMatch = byTitleAll.some((f) => f.access === 'secret');
    if (byTitleNormal.length === 0 && hasSecretMatch) {
      throw new ToolError(secretForbiddenMessage, { code: 'SECRET_FORBIDDEN' });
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

function findFileForDelete(files, ref, keyTier) {
  return findFileByRef(files, ref, keyTier, {
    secretForbiddenMessage: '外部 MCP 密钥无权删除保密文件。',
  });
}

function findFileForUpdate(files, ref, keyTier) {
  return findFileByRef(files, ref, keyTier, {
    secretForbiddenMessage: '外部 MCP 密钥无权修改保密文件。',
  });
}

function normalizeUpdateEntry(raw, label) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ToolError(`${label}必须是对象。`, { code: 'INVALID_ARGS' });
  }
  for (const key of Object.keys(raw)) {
    if (raw[key] !== undefined && !ALLOWED_UPDATE_KEYS.has(key)) {
      throw new ToolError(
        `${label}包含不支持通过 MCP 修改的字段「${key}」（仅支持 title、group、summary；protected 与 access 仅限网页端修改）。`,
        { code: 'INVALID_ARGS' },
      );
    }
  }

  const ref = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!ref) {
    throw new ToolError(`${label}要给出文件 id（visuhive_file_list 返回的 id）或唯一标题。`, {
      code: 'INVALID_ARGS',
    });
  }

  const hasTitle = raw.title !== undefined;
  const hasGroup = raw.group !== undefined;
  const hasSummary = raw.summary !== undefined;
  if (!hasTitle && !hasGroup && !hasSummary) {
    throw new ToolError(`${label}至少需要提供 title、group、summary 中的一项。`, {
      code: 'INVALID_ARGS',
    });
  }

  let nextTitle;
  if (hasTitle) {
    if (typeof raw.title !== 'string' || !raw.title.trim()) {
      throw new ToolError(`${label}文件标题不能为空。`, { code: 'INVALID_ARGS' });
    }
    nextTitle = raw.title.trim().slice(0, MAX_FILE_TITLE_CHARS);
  }

  let nextGroup;
  if (hasGroup) {
    if (typeof raw.group !== 'string') {
      throw new ToolError(`${label}分组必须是字符串。`, { code: 'INVALID_ARGS' });
    }
    nextGroup = raw.group.trim().slice(0, MAX_FILE_GROUP_CHARS);
  }

  let nextSummary;
  if (hasSummary) {
    if (typeof raw.summary !== 'string') {
      throw new ToolError(`${label}摘要必须是字符串。`, { code: 'INVALID_ARGS' });
    }
    nextSummary = raw.summary.trim().slice(0, MAX_FILE_SUMMARY_CHARS);
  }

  return {
    ref,
    hasTitle,
    nextTitle,
    hasGroup,
    nextGroup,
    hasSummary,
    nextSummary,
  };
}

function parseFileUpdateRequests(args) {
  const obj = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const hasUpdates = obj.updates !== undefined;
  const hasSingleId = obj.id !== undefined;
  const hasSingleFields = obj.title !== undefined || obj.group !== undefined || obj.summary !== undefined;

  if (hasUpdates && (hasSingleId || hasSingleFields)) {
    throw new ToolError('不能同时提供 updates（批量模式）与单条模式参数（id/title/group/summary），请二选一。', {
      code: 'INVALID_ARGS',
    });
  }
  if (!hasUpdates && !hasSingleId) {
    throw new ToolError('必须提供单条模式的 id 或批量模式的 updates 数组（二选一）。', {
      code: 'INVALID_ARGS',
    });
  }

  if (hasUpdates) {
    for (const key of Object.keys(obj)) {
      if (obj[key] !== undefined && key !== 'updates') {
        throw new ToolError(
          `不支持通过 MCP 修改的字段「${key}」（批量模式仅接受 updates 数组）。`,
          { code: 'INVALID_ARGS' },
        );
      }
    }
    if (!Array.isArray(obj.updates) || obj.updates.length === 0) {
      throw new ToolError('updates 必须是非空数组（1..500 项）。', { code: 'INVALID_ARGS' });
    }
    if (obj.updates.length > MAX_BATCH_FILE_UPDATES) {
      throw new ToolError(`单次批量更新最多允许 ${MAX_BATCH_FILE_UPDATES} 项，当前收到 ${obj.updates.length} 项。`, {
        code: 'INVALID_ARGS',
      });
    }
    return obj.updates.map((item, idx) => normalizeUpdateEntry(item, `updates[${idx}]：`));
  }

  return [normalizeUpdateEntry(obj, '')];
}

function formatUpdateResultLine(item) {
  return `- ${item.id}「${item.title}」（变更字段：${item.changedFields.join('、')}） ${item.url}`;
}

function formatUpdateSummary(results) {
  const total = results.length;
  if (total <= MAX_FULL_REPORT_ITEMS) {
    const header = total === 1
      ? '已更新 1 个文件的元数据：'
      : `已原子更新 ${total} 个文件的元数据：`;
    return [header, ...results.map(formatUpdateResultLine)].join('\n');
  }
  const omitted = total - LARGE_REPORT_SAMPLE_ITEMS;
  const sample = results.slice(0, LARGE_REPORT_SAMPLE_ITEMS);
  return [
    `已原子更新 ${total} 个文件的元数据（仅展示前 ${LARGE_REPORT_SAMPLE_ITEMS} 条样例，其余 ${omitted} 条已省略）：`,
    ...sample.map(formatUpdateResultLine),
    `… 其余 ${omitted} 条更新已省略。`,
  ].join('\n');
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

export const visuhiveFileUpdateTool = defineTool({
  name: 'visuhive_file_update',
  title: 'VisuHive File Update',
  description:
    '更新 VisuHive 加密云盘中单个或批量（最多 500 条，原子提交）文件的元数据（title 标题、group 分组、summary 摘要）。'
    + '传空字符串 "" 可清空 group 或 summary。'
    + '已开启防修改保护（protected）的文件仅允许修改或清空 summary，禁止通过 MCP 修改 title 或 group；'
    + 'protected、access 等敏感属性仅限 AI Desk 网页端修改。',
  mode: 'write-additive',
  annotations: {
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: {
        type: 'string',
        description: '单条模式：文件 id（visuhive_file_list 返回的 id）或唯一标题；与 updates 二选一',
      },
      title: {
        type: 'string',
        description: '单条模式可选：新标题（trim 后不能为空，上限 200 字符；受保护文件禁止修改）',
      },
      group: {
        type: 'string',
        description: '单条模式可选：新分组名（上限 80 字符；传 "" 表示清空分组；受保护文件禁止修改）',
      },
      summary: {
        type: 'string',
        description: '单条模式可选：新摘要（上限 1000 字符；传 "" 表示清空摘要；受保护文件允许修改或清空）',
      },
      updates: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_BATCH_FILE_UPDATES,
        description: '批量模式：待更新条目数组（1..500 项，单次原子提交）；与单条模式 id 二选一',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: {
              type: 'string',
              description: '文件 id（visuhive_file_list 返回的 id）或唯一标题',
            },
            title: {
              type: 'string',
              description: '可选：新标题（trim 后不能为空，上限 200 字符；受保护文件禁止修改）',
            },
            group: {
              type: 'string',
              description: '可选：新分组名（上限 80 字符；传 "" 表示清空分组；受保护文件禁止修改）',
            },
            summary: {
              type: 'string',
              description: '可选：新摘要（上限 1000 字符；传 "" 表示清空摘要；受保护文件允许修改或清空）',
            },
          },
          required: ['id'],
        },
      },
    },
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const vault = requireVault(ctx);
      const requests = parseFileUpdateRequests(args);
      const keyTier = resolveKeyTier(ctx);

      let appliedResults = null;
      for (let attempt = 0; attempt < MAX_UPDATE_CAS_ATTEMPTS; attempt += 1) {
        const snap = await vault.read(FILES_MANIFEST_KEY);
        const rawPayload = snap.exists && snap.payload && typeof snap.payload === 'object'
          ? structuredClone(snap.payload)
          : { version: 1, files: [] };
        const rawFiles = Array.isArray(rawPayload.files) ? rawPayload.files : [];
        const normalizedFiles = normalizeFilesList(rawPayload);

        const seenIds = new Set();
        const plan = [];
        for (const req of requests) {
          const target = findFileForUpdate(normalizedFiles, req.ref, keyTier);
          if (seenIds.has(target.id)) {
            throw new ToolError(`批量更新中解析出重复的目标文件 id：${target.id}，请合并为单条更新。`, {
              code: 'DUPLICATE_TARGET',
            });
          }
          seenIds.add(target.id);

          if (target.protected === true && (req.hasTitle || req.hasGroup)) {
            throw new ToolError(
              '该文件已开启防修改保护（protected），MCP 仅允许修改摘要（summary），禁止修改标题或分组。如需修改请先在 AI Desk 网页端操作。',
              { code: 'FILE_PROTECTED' },
            );
          }

          const rawIdx = rawFiles.findIndex(
            (f) => f && typeof f === 'object' && String(f.id ?? '').trim() === target.id,
          );
          if (rawIdx < 0) {
            throw new ToolError(`没有这个文件：${req.ref}。请先用 visuhive_file_list 查看现有文件。`);
          }
          plan.push({ req, target, rawIdx });
        }

        const nowMs = typeof ctx?.now === 'function' ? ctx.now() : Date.now();
        const nowIso = new Date(nowMs).toISOString();
        const nextFiles = rawFiles.slice();
        const results = [];

        for (const { req, target, rawIdx } of plan) {
          const cur = { ...nextFiles[rawIdx] };
          const changedFields = [];
          if (req.hasTitle) {
            cur.title = req.nextTitle;
            changedFields.push('title');
          }
          if (req.hasGroup) {
            if (req.nextGroup) {
              cur.group = req.nextGroup;
              changedFields.push('group');
            } else {
              delete cur.group;
              changedFields.push('group(已清空)');
            }
          }
          if (req.hasSummary) {
            if (req.nextSummary) {
              cur.summary = req.nextSummary;
              changedFields.push('summary');
            } else {
              delete cur.summary;
              changedFields.push('summary(已清空)');
            }
          }
          const curRevRaw = Number(cur.rev);
          const curRev = Number.isSafeInteger(curRevRaw) && curRevRaw >= 1 ? curRevRaw : 1;
          cur.rev = curRev + 1;
          cur.updatedAt = nowIso;
          nextFiles[rawIdx] = cur;

          results.push({
            id: target.id,
            title: typeof cur.title === 'string' && cur.title.trim() ? cur.title.trim() : target.title,
            changedFields,
            url: fileUrl(target.id, ctx?.aideskPublicBase),
          });
        }

        const updatedManifest = {
          ...rawPayload,
          version: rawPayload.version ?? 1,
          updatedAt: nowIso,
          files: nextFiles,
        };

        try {
          await vault.write(FILES_MANIFEST_KEY, snap.version, updatedManifest);
          appliedResults = results;
          break;
        } catch (err) {
          if (err instanceof Conflict && attempt < MAX_UPDATE_CAS_ATTEMPTS - 1) {
            continue;
          }
          if (err instanceof Conflict) {
            throw new ToolError('文件清单 files.json 并发写入冲突过多，请稍后重试。', {
              code: 'MANIFEST_CONFLICT',
            });
          }
          throw err;
        }
      }

      return formatUpdateSummary(appliedResults);
    });
  },
});
