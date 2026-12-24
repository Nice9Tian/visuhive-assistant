// 个人端在线 MCP 独立加密记忆空间工具（visuhive_memory_list / visuhive_memory_read / visuhive_memory_write / visuhive_memory_delete）。
// 严格隔离于记事本（notebook.json / doc_*）与云盘文件（files.json / blobs），仅读写 Vault 键 memory.json 与 mem_<id>。
// 仅在账号鉴权模式（hasNotebookAuth）下激活；纯静态 Token 模式自动隐藏。
import { randomBytes } from 'node:crypto';
import { AuthError, ToolError, UpstreamError, defineTool } from 'visuhive-mcp';
import { DEFAULT_AIDESK_PUBLIC_BASE, hasNotebookAuth } from './notebook-tools.mjs';
import { Conflict, Unreadable, VaultError } from './vault.mjs';

export const MEMORY_MANIFEST_KEY = 'memory.json';
export const MEMORY_ID_RE = /^mem_[a-z0-9_-]{4,64}$/;
export const DEFAULT_MEMORY_CATEGORY = 'general';
export const MAX_MEMORY_CONTENT_BYTES = 256 * 1024;

const MAX_CAS_ATTEMPTS = 4;
const READ_CONCURRENCY = 6;

const str = (v) => (v === null || v === undefined ? '' : String(v));
const mdCell = (v) => str(v).replace(/\|/g, '\\|').replace(/\r\n/g, '\n').replace(/\n/g, ' ');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 生成记忆在线直达深链：${base}/memory/${encodeURIComponent(String(id))}。 */
export function memoryUrl(id, baseUrl) {
  const raw = baseUrl !== undefined && baseUrl !== null && String(baseUrl).trim()
    ? String(baseUrl).trim()
    : (process.env.AIDESK_PUBLIC_BASE || DEFAULT_AIDESK_PUBLIC_BASE).trim();
  const base = raw.replace(/\/+$/, '') || DEFAULT_AIDESK_PUBLIC_BASE;
  return `${base}/memory/${encodeURIComponent(String(id))}`;
}

export function normalizeMemoryCategory(raw) {
  if (typeof raw !== 'string') return DEFAULT_MEMORY_CATEGORY;
  const cleaned = raw.replace(/[\r\n\0\t]+/g, ' ').trim().slice(0, 64);
  return cleaned || DEFAULT_MEMORY_CATEGORY;
}

export function normalizeMemoryTags(raw) {
  let parts;
  if (Array.isArray(raw)) {
    parts = raw;
  } else if (typeof raw === 'string') {
    parts = raw.split(/[,，]/);
  } else {
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of parts) {
    if (typeof item !== 'string') continue;
    const tag = item.replace(/[\r\n\0\t]+/g, ' ').trim().slice(0, 48);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

export function normalizeMemorySummary(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\0]+/g, ' ').trim().slice(0, 300);
}

export function getValidMemoryManifestItems(manifest) {
  if (!isPlainObject(manifest) || !Array.isArray(manifest.entries)) return [];
  const byId = new Map();
  for (const raw of manifest.entries) {
    if (!isPlainObject(raw)) continue;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!MEMORY_ID_RE.test(id)) continue;
    const title = typeof raw.title === 'string' && raw.title.trim()
      ? raw.title.replace(/[\r\n\0]+/g, ' ').trim()
      : id;
    const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : '';
    const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : createdAt;
    byId.set(id, {
      id,
      title,
      category: normalizeMemoryCategory(raw.category),
      tags: normalizeMemoryTags(raw.tags),
      summary: normalizeMemorySummary(raw.summary),
      pinned: Boolean(raw.pinned),
      createdAt,
      updatedAt,
    });
  }
  return [...byId.values()];
}

export function sortMemoryManifestItems(items) {
  return [...items].sort((a, b) => {
    const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinDiff !== 0) return pinDiff;
    const ta = Date.parse(a.updatedAt || a.createdAt || '') || 0;
    const tb = Date.parse(b.updatedAt || b.createdAt || '') || 0;
    if (tb !== ta) return tb - ta;
    const cmpTime = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    if (cmpTime !== 0) return cmpTime;
    return String(a.id).localeCompare(String(b.id));
  });
}

function normalizeMemoryPayload(raw, fallbackMeta) {
  const obj = isPlainObject(raw) ? raw : {};
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : fallbackMeta.id;
  const titleRaw = typeof obj.title === 'string' && obj.title.trim() ? obj.title : fallbackMeta.title;
  const createdAt = typeof obj.createdAt === 'string' && obj.createdAt
    ? obj.createdAt
    : (fallbackMeta.createdAt || '');
  const updatedAt = typeof obj.updatedAt === 'string' && obj.updatedAt
    ? obj.updatedAt
    : (fallbackMeta.updatedAt || createdAt);
  return {
    id,
    title: titleRaw.replace(/[\r\n\0]+/g, ' ').trim() || id,
    category: normalizeMemoryCategory(obj.category ?? fallbackMeta.category),
    tags: normalizeMemoryTags(obj.tags !== undefined ? obj.tags : fallbackMeta.tags),
    summary: normalizeMemorySummary(obj.summary !== undefined ? obj.summary : fallbackMeta.summary),
    pinned: obj.pinned !== undefined ? Boolean(obj.pinned) : Boolean(fallbackMeta.pinned),
    createdAt,
    updatedAt,
    content: typeof obj.content === 'string' ? obj.content : '',
  };
}

function toManifestEntry(payload) {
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

function assertContentSize(content) {
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > MAX_MEMORY_CONTENT_BYTES) {
    throw new ToolError(
      `单条记忆内容超出上限（当前 ${bytes} 字节，上限 ${MAX_MEMORY_CONTENT_BYTES} 字节 / 256 KiB）。请精简或拆分为多条记忆。`,
      { code: 'CONTENT_TOO_LARGE' },
    );
  }
}

function generateMemoryId(existingIds) {
  for (let i = 0; i < 16; i++) {
    const candidate = `mem_${randomBytes(6).toString('hex')}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `mem_${randomBytes(8).toString('hex')}`;
}

function requireVault(ctx) {
  if (!ctx?.vault) {
    throw new ToolError('当前会话未启用 VisuHive 记忆空间访问凭证，无法操作长期记忆。', { code: 'NO_VAULT' });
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

async function mapLimit(list, n, fn) {
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i], i);
    }
  }));
  return out;
}

async function readManifest(vault) {
  const snap = await vault.read(MEMORY_MANIFEST_KEY);
  if (!snap.exists || !isPlainObject(snap.payload)) {
    return {
      exists: false,
      version: snap.version,
      manifest: { version: 1, entries: [] },
      entries: [],
    };
  }
  const entries = getValidMemoryManifestItems(snap.payload);
  return {
    exists: true,
    version: snap.version,
    manifest: snap.payload,
    entries,
  };
}

async function mutateManifestWithRetry(vault, mutator, maxAttempts = MAX_CAS_ATTEMPTS) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const snap = await readManifest(vault);
    const outcome = mutator(snap.entries, snap.manifest);
    const nowIso = new Date().toISOString();
    const nextManifest = {
      version: Number(snap.manifest?.version) || 1,
      updatedAt: outcome.updatedAt || nowIso,
      entries: sortMemoryManifestItems(outcome.nextEntries),
    };
    try {
      const putRes = await vault.write(MEMORY_MANIFEST_KEY, snap.version, nextManifest);
      return { ...outcome, version: putRes.version, manifest: nextManifest };
    } catch (err) {
      if (err instanceof Conflict && attempt < maxAttempts - 1) {
        continue;
      }
      if (err instanceof Conflict) {
        throw new ToolError('记忆清单 memory.json 并发写入冲突过多，请稍后重试。', { code: 'MANIFEST_CONFLICT' });
      }
      throw err;
    }
  }
  throw new ToolError('记忆清单 memory.json 并发写入冲突过多，请稍后重试。', { code: 'MANIFEST_CONFLICT' });
}

function formatManifestTable(entries, baseUrl) {
  const lines = [
    '| id | 置顶 | 标题 | 分类 | 标签 | 摘要 | 更新时间 | 链接 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const e of entries) {
    lines.push(
      `| ${mdCell(e.id)} | ${e.pinned ? '📌' : '-'} | ${mdCell(e.title)} | ${mdCell(e.category)} | ${mdCell(e.tags.join(', ') || '-')} | ${mdCell(e.summary || '-')} | ${mdCell(e.updatedAt || '-')} | ${mdCell(memoryUrl(e.id, baseUrl))} |`,
    );
  }
  return lines.join('\n');
}

function formatMemoryDetail(item, baseUrl) {
  const metaParts = [
    `id=${item.id}`,
    `分类=${item.category}`,
    item.pinned ? '已置顶' : '未置顶',
  ];
  if (item.tags.length > 0) metaParts.push(`标签=${item.tags.join('、')}`);
  if (item.updatedAt) metaParts.push(`更新=${item.updatedAt}`);

  const lines = [
    `### ${item.pinned ? '📌 ' : ''}${item.title}`,
    `元信息：${metaParts.join(' · ')}`,
  ];
  if (item.summary) lines.push(`摘要：${item.summary}`);
  lines.push(`在线查看：${memoryUrl(item.id, baseUrl)}`);
  lines.push('');
  lines.push(item.content ? item.content : '（空内容）');
  return lines.join('\n');
}

function buildSnippet(content, queryLower) {
  const text = String(content || '');
  const idx = text.toLowerCase().indexOf(queryLower);
  if (idx < 0) return '';
  const start = Math.max(0, idx - 60);
  const end = Math.min(text.length, idx + queryLower.length + 100);
  let snippet = text.slice(start, end).replace(/\r?\n/g, ' ').trim();
  if (start > 0) snippet = `…${snippet}`;
  if (end < text.length) snippet = `${snippet}…`;
  return snippet;
}

function formatDisambiguation(title, matches, baseUrl) {
  const rows = matches.map(
    (m) => `- \`${m.id}\`（分类：${m.category}${m.pinned ? '，置顶' : ''}，更新：${m.updatedAt || '-'}）${m.summary ? `：${m.summary}` : ''} — ${memoryUrl(m.id, baseUrl)}`,
  );
  return `有 ${matches.length} 条记忆都叫「${title}」，请改用具体 id 操作：\n${rows.join('\n')}`;
}

export const visuhiveMemoryListTool = defineTool({
  name: 'visuhive_memory_list',
  title: 'VisuHive Memory List',
  description:
    '列出用户在独立加密记忆空间（memory.json）中保存的 AI 长期记忆清单（与普通记事本和文件彻底隔离）。'
    + '默认按置顶优先、更新时间倒序排列，返回 id、置顶状态、标题、分类、标签、摘要、更新时间与在线链接（https://visuhive.com/ai-desk/memory/<id>）。'
    + '支持按 category、tag、query 或 pinned_only 过滤。',
  mode: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      category: { type: 'string', description: '可选：按分类名精确过滤（不分大小写），如 profile / preferences / project / general' },
      tag: { type: 'string', description: '可选：按单个标签精确过滤（不分大小写）' },
      query: { type: 'string', description: '可选：按标题、分类、标签或摘要关键词过滤（不分大小写）' },
      pinned_only: { type: 'boolean', description: '可选：仅列出已置顶的核心记忆（默认 false）' },
    },
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const vault = requireVault(ctx);
      const { entries } = await readManifest(vault);
      const all = sortMemoryManifestItems(entries);

      if (all.length === 0) {
        return '记忆空间当前为空，还没有保存任何长期记忆。可使用 visuhive_memory_write 新建记忆。';
      }

      const categoryFilter = typeof args?.category === 'string' ? args.category.trim().toLowerCase() : '';
      const tagFilter = typeof args?.tag === 'string' ? args.tag.trim().toLowerCase() : '';
      const queryFilter = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : '';
      const pinnedOnly = Boolean(args?.pinned_only);

      const filtered = all.filter((e) => {
        if (pinnedOnly && !e.pinned) return false;
        if (categoryFilter && e.category.toLowerCase() !== categoryFilter) return false;
        if (tagFilter && !e.tags.some((t) => t.toLowerCase() === tagFilter)) return false;
        if (queryFilter) {
          const hay = [e.id, e.title, e.category, e.tags.join(' '), e.summary].join(' ').toLowerCase();
          if (!hay.includes(queryFilter)) return false;
        }
        return true;
      });

      if (filtered.length === 0) {
        return `没有匹配筛选条件的记忆（总计 ${all.length} 条记忆）。`;
      }

      return `共 ${filtered.length} 条记忆（总计 ${all.length} 条）：\n\n${formatManifestTable(filtered, ctx?.aideskPublicBase)}`;
    });
  },
});

export const visuhiveMemoryReadTool = defineTool({
  name: 'visuhive_memory_read',
  title: 'VisuHive Memory Read',
  description:
    '读取或检索独立加密记忆空间中的长期记忆。支持三种用法：'
    + '1) 传入 id 或 title 精确读取单条记忆的完整 Markdown 正文与元信息；'
    + '2) 传入 query 在清单元信息及全部记忆正文内全文检索，返回命中片段与 id；'
    + '3) 参数全空进入新会话启动引导模式：一次性返回全部置顶核心记忆（pinned=true）的完整正文，以及其余记忆的精简索引列表。',
  mode: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '可选：记忆 id（mem_...），精确读取该条记忆' },
      title: { type: 'string', description: '可选：记忆标题，按标题精确唯一读取（重名时返回消歧清单）' },
      query: { type: 'string', description: '可选：全文检索关键词（在元信息与正文内搜索，不分大小写）' },
    },
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const vault = requireVault(ctx);
      const idArg = typeof args?.id === 'string' ? args.id.trim() : '';
      const titleArg = typeof args?.title === 'string' ? args.title.trim() : '';
      const queryArg = typeof args?.query === 'string' ? args.query.trim() : '';

      const { entries } = await readManifest(vault);
      const sorted = sortMemoryManifestItems(entries);

      // 1. 按 id 或 title 精确读取单条记忆
      if (idArg || titleArg) {
        let target = null;
        if (idArg) {
          if (!MEMORY_ID_RE.test(idArg)) {
            throw new ToolError(`非法的记忆 id：${idArg}（仅允许 mem_ 开头的有效记忆标识）。`, { code: 'BAD_MEMORY_ID' });
          }
          target = sorted.find((e) => e.id === idArg) || null;
          if (!target) {
            throw new ToolError(`没有找到记忆：${idArg}。请先用 visuhive_memory_list 查看现有记忆。`, { code: 'NOT_FOUND' });
          }
        } else {
          const matches = sorted.filter((e) => e.title === titleArg);
          if (matches.length === 0) {
            throw new ToolError(`没有找到标题为「${titleArg}」的记忆。请先用 visuhive_memory_list 查看现有记忆。`, { code: 'NOT_FOUND' });
          }
          if (matches.length > 1) {
            throw new ToolError(formatDisambiguation(titleArg, matches, ctx?.aideskPublicBase), { code: 'AMBIGUOUS_TITLE' });
          }
          target = matches[0];
        }

        const snap = await vault.read(target.id);
        const item = normalizeMemoryPayload(snap.exists ? snap.payload : null, target);
        return formatMemoryDetail(item, ctx?.aideskPublicBase);
      }

      // 2. 全文检索模式（元信息 + 正文）
      if (queryArg) {
        if (sorted.length === 0) {
          return `记忆空间当前为空，未找到与「${queryArg}」相关的记忆。`;
        }
        const qLower = queryArg.toLowerCase();
        const results = await mapLimit(sorted, READ_CONCURRENCY, async (entry) => {
          const metaHay = [entry.title, entry.category, entry.tags.join(' '), entry.summary].join(' ').toLowerCase();
          const metaMatched = metaHay.includes(qLower);
          let content = '';
          let contentMatched = false;
          try {
            const snap = await vault.read(entry.id);
            if (snap.exists && isPlainObject(snap.payload) && typeof snap.payload.content === 'string') {
              content = snap.payload.content;
              contentMatched = content.toLowerCase().includes(qLower);
            }
          } catch (err) {
            if (err instanceof Unreadable) {
              return metaMatched ? { entry, snippet: '（正文无法解密，仅元信息命中）' } : null;
            }
            throw err;
          }
          if (!metaMatched && !contentMatched) return null;
          const snippet = contentMatched
            ? buildSnippet(content, qLower)
            : (entry.summary || buildSnippet(content, '') || '（元信息命中）');
          return { entry, snippet };
        });

        const hits = results.filter(Boolean);
        if (hits.length === 0) {
          return `未在记忆空间中找到包含「${queryArg}」的记忆（共检索 ${sorted.length} 条）。`;
        }

        const lines = [`在记忆空间中检索「${queryArg}」，命中 ${hits.length} 条：`, ''];
        for (const { entry, snippet } of hits) {
          const tagPart = entry.tags.length ? ` · 标签：${entry.tags.join('、')}` : '';
          lines.push(
            `- ${entry.pinned ? '📌 ' : ''}**${entry.title}**（id=\`${entry.id}\` · 分类：${entry.category}${tagPart}）`,
          );
          if (snippet) lines.push(`  片段：${snippet}`);
          lines.push(`  链接：${memoryUrl(entry.id, ctx?.aideskPublicBase)}`);
        }
        return lines.join('\n');
      }

      // 3. 参数全空：启动引导模式（全部 pinned 完整正文 + 其余记忆精简索引）
      if (sorted.length === 0) {
        return '记忆空间当前为空，还没有保存任何长期记忆。';
      }

      const pinnedEntries = sorted.filter((e) => e.pinned);
      const otherEntries = sorted.filter((e) => !e.pinned);

      const pinnedPayloads = await mapLimit(pinnedEntries, READ_CONCURRENCY, async (entry) => {
        const snap = await vault.read(entry.id);
        return normalizeMemoryPayload(snap.exists ? snap.payload : null, entry);
      });

      const sections = [];
      if (pinnedPayloads.length > 0) {
        sections.push(`## 置顶核心记忆（共 ${pinnedPayloads.length} 条）`);
        sections.push('');
        for (const item of pinnedPayloads) {
          sections.push(formatMemoryDetail(item, ctx?.aideskPublicBase));
          sections.push('');
        }
      } else {
        sections.push('## 置顶核心记忆（共 0 条）');
        sections.push('');
        sections.push('（当前没有置顶的核心记忆。）');
        sections.push('');
      }

      if (otherEntries.length > 0) {
        sections.push(`## 其余记忆索引（共 ${otherEntries.length} 条，按需用 visuhive_memory_read 传入 id 读取）`);
        sections.push('');
        sections.push(formatManifestTable(otherEntries, ctx?.aideskPublicBase));
      } else {
        sections.push('## 其余记忆索引（共 0 条）');
      }

      return sections.join('\n').trim();
    });
  },
});

export const visuhiveMemoryWriteTool = defineTool({
  name: 'visuhive_memory_write',
  title: 'VisuHive Memory Write',
  description:
    '在独立加密记忆空间中新建或更新一条 AI 长期记忆（支持 Markdown 正文与置顶/分类/标签/摘要元信息）。'
    + '传入 id 更新已有记忆（可仅改元信息或同时覆盖/追加正文）；未传 id 时，若 mode="append" 且 title 唯一命中已有记忆则向该条追加，否则新建一条 mem_<12hex> 记忆。',
  mode: 'write-additive',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '可选：已有记忆 id（mem_...）；不传则新建，或当 mode="append" 且 title 唯一命中时追加' },
      title: { type: 'string', description: '记忆标题（新建时必填且非空；更新已有记忆时可选）' },
      content: { type: 'string', description: '可选：Markdown 正文内容（上限 256 KiB UTF-8）' },
      mode: {
        type: 'string',
        enum: ['replace', 'append'],
        description: '可选：正文写入模式，replace（默认，覆盖）或 append（在原正文后换行追加）',
      },
      category: { type: 'string', description: '可选：短分类名，如 profile / preferences / project / general（默认 general）' },
      tags: {
        type: 'array',
        items: { type: 'string' },
        description: '可选：标签数组（自动去重、去空）',
      },
      summary: { type: 'string', description: '可选：单行摘要' },
      pinned: { type: 'boolean', description: '可选：是否置顶为核心记忆（新会话启动引导会自动加载完整正文）' },
    },
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const vault = requireVault(ctx);

      const idArg = args?.id !== undefined && args?.id !== null ? String(args.id).trim() : '';
      const modeArg = args?.mode === undefined || args?.mode === null ? 'replace' : String(args.mode).trim();
      if (modeArg !== 'replace' && modeArg !== 'append') {
        throw new ToolError(`无效的写入模式 mode="${modeArg}"，仅支持 "replace" 或 "append"。`, { code: 'BAD_MODE' });
      }
      if (args?.content !== undefined && typeof args.content !== 'string') {
        throw new ToolError('参数 content 必须是字符串。', { code: 'BAD_CONTENT' });
      }
      if (args?.pinned !== undefined && typeof args.pinned !== 'boolean') {
        throw new ToolError('参数 pinned 必须是布尔值。', { code: 'BAD_PINNED' });
      }
      if (args?.tags !== undefined && !Array.isArray(args.tags) && typeof args.tags !== 'string') {
        throw new ToolError('参数 tags 必须是字符串数组。', { code: 'BAD_TAGS' });
      }
      if (args?.content !== undefined) {
        assertContentSize(args.content);
      }

      const rawTitle = args?.title !== undefined && args?.title !== null
        ? String(args.title).replace(/[\r\n\0]+/g, ' ').trim()
        : undefined;

      if (idArg && !MEMORY_ID_RE.test(idArg)) {
        throw new ToolError(`非法的记忆 id：${idArg}（仅允许 mem_ 开头的有效记忆标识）。`, { code: 'BAD_MEMORY_ID' });
      }

      // 判定目标：更新已有条目 vs 新建条目
      let targetId = idArg || null;
      if (!targetId && modeArg === 'append' && rawTitle) {
        const snap = await readManifest(vault);
        const byTitle = snap.entries.filter((e) => e.title === rawTitle);
        if (byTitle.length === 1) {
          targetId = byTitle[0].id;
        }
      }

      // 路径 A：更新已有记忆（按 targetId）
      if (targetId) {
        if (rawTitle !== undefined && !rawTitle) {
          throw new ToolError('更新记忆时标题 title 不能为空字符串。', { code: 'BAD_TITLE' });
        }

        let finalPayload = null;
        for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
          const manifestSnap = await readManifest(vault);
          const existingMeta = manifestSnap.entries.find((e) => e.id === targetId);
          if (!existingMeta) {
            throw new ToolError(`没有找到记忆：${targetId}。请先用 visuhive_memory_list 查看现有记忆。`, { code: 'NOT_FOUND' });
          }

          const itemSnap = await vault.read(targetId);
          const current = normalizeMemoryPayload(itemSnap.exists ? itemSnap.payload : null, existingMeta);

          let nextContent = current.content;
          if (args?.content !== undefined) {
            if (modeArg === 'append') {
              nextContent = current.content ? `${current.content}\n${args.content}` : args.content;
            } else {
              nextContent = args.content;
            }
            assertContentSize(nextContent);
          }

          const nowIso = new Date().toISOString();
          const updatedPayload = {
            id: targetId,
            title: rawTitle !== undefined ? rawTitle : current.title,
            category: args?.category !== undefined ? normalizeMemoryCategory(args.category) : current.category,
            tags: args?.tags !== undefined ? normalizeMemoryTags(args.tags) : current.tags,
            summary: args?.summary !== undefined ? normalizeMemorySummary(args.summary) : current.summary,
            pinned: args?.pinned !== undefined ? Boolean(args.pinned) : current.pinned,
            createdAt: current.createdAt || nowIso,
            updatedAt: nowIso,
            content: nextContent,
          };

          try {
            await vault.write(targetId, itemSnap.version, updatedPayload);
            finalPayload = updatedPayload;
            break;
          } catch (err) {
            if (err instanceof Conflict && attempt < MAX_CAS_ATTEMPTS - 1) {
              continue;
            }
            if (err instanceof Conflict) {
              throw new ToolError(`记忆 ${targetId} 并发写入冲突，请稍后重试。`, { code: 'ITEM_CONFLICT' });
            }
            throw err;
          }
        }

        await mutateManifestWithRetry(vault, (entries) => {
          const idx = entries.findIndex((e) => e.id === targetId);
          if (idx < 0) {
            throw new ToolError(`记忆 ${targetId} 已被并发删除，无法更新清单。`, { code: 'NOT_FOUND' });
          }
          const nextEntries = [...entries];
          nextEntries[idx] = toManifestEntry(finalPayload);
          return { nextEntries, updatedAt: finalPayload.updatedAt };
        });

        const verb = modeArg === 'append' && args?.content !== undefined ? '追加更新' : '更新';
        return [
          `已${verb}记忆「${finalPayload.title}」（id=${finalPayload.id}，分类=${finalPayload.category}${finalPayload.pinned ? '，已置顶' : ''}，更新=${finalPayload.updatedAt}）。`,
          `在线查看：${memoryUrl(finalPayload.id, ctx?.aideskPublicBase)}`,
        ].join('\n');
      }

      // 路径 B：新建 mem_<12hex> 条目
      if (!rawTitle) {
        throw new ToolError('新建记忆时必须提供非空的 title。', { code: 'BAD_TITLE' });
      }

      const content = args?.content ?? '';
      assertContentSize(content);

      const initialManifest = await readManifest(vault);
      const existingIds = new Set(initialManifest.entries.map((e) => e.id));
      const newId = generateMemoryId(existingIds);
      const nowIso = new Date().toISOString();

      const newPayload = {
        id: newId,
        title: rawTitle,
        category: normalizeMemoryCategory(args?.category),
        tags: normalizeMemoryTags(args?.tags),
        summary: normalizeMemorySummary(args?.summary),
        pinned: Boolean(args?.pinned),
        createdAt: nowIso,
        updatedAt: nowIso,
        content,
      };

      await vault.write(newId, 0, newPayload);

      try {
        await mutateManifestWithRetry(vault, (entries) => ({
          nextEntries: [...entries.filter((e) => e.id !== newId), toManifestEntry(newPayload)],
          updatedAt: nowIso,
        }));
      } catch (err) {
        await vault.delete(newId).catch(() => {});
        throw err;
      }

      return [
        `已新建记忆「${newPayload.title}」（id=${newPayload.id}，分类=${newPayload.category}${newPayload.pinned ? '，已置顶' : ''}，更新=${newPayload.updatedAt}）。`,
        `在线查看：${memoryUrl(newPayload.id, ctx?.aideskPublicBase)}`,
      ].join('\n');
    });
  },
});

export const visuhiveMemoryDeleteTool = defineTool({
  name: 'visuhive_memory_delete',
  title: 'VisuHive Memory Delete',
  description:
    '从独立加密记忆空间中永久删除一条长期记忆（支持按 id 或唯一精确标题匹配），同时清理其加密记录 mem_<id>。',
  mode: 'write-destructive',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '记忆 id（visuhive_memory_list 返回的 mem_...）或唯一精确标题' },
    },
    required: ['id'],
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const vault = requireVault(ctx);
      const ref = String(args?.id ?? '').trim();
      if (!ref) {
        throw new ToolError('要给出记忆 id（mem_...）或唯一精确标题。', { code: 'BAD_MEMORY_ID' });
      }

      const outcome = await mutateManifestWithRetry(vault, (entries) => {
        let target = entries.find((e) => e.id === ref) || null;
        if (!target) {
          const byTitle = entries.filter((e) => e.title === ref);
          if (byTitle.length === 1) {
            target = byTitle[0];
          } else if (byTitle.length > 1) {
            throw new ToolError(formatDisambiguation(ref, byTitle, ctx?.aideskPublicBase), { code: 'AMBIGUOUS_TITLE' });
          }
        }
        if (!target) {
          throw new ToolError(`没有找到记忆：${ref}。请先用 visuhive_memory_list 查看现有记忆。`, { code: 'NOT_FOUND' });
        }
        return {
          removed: target,
          nextEntries: entries.filter((e) => e.id !== target.id),
        };
      });

      // 先从 memory.json 移除，再按 Vault 语义清理 mem_<id>（忽略 404）
      await vault.delete(outcome.removed.id);

      return `已删除记忆「${outcome.removed.title}」（id=${outcome.removed.id}）。`;
    });
  },
});
