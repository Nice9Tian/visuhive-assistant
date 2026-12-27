// 个人端 AI 记事本 MCP 工具（5 个只读工具 + 两阶段原子批量写入处理器 notebookBatchHandler）。
// 清单 notebook.json 里每项的 access：write（缺省）能读能写；read 能列能读、写一律拒绝；secret 当它不存在（列表、读、写、搜索、历史、对比都看不到）。
// 内容形状同 extension/table/main.py：表 {cols, rows}，文档 {text}，清单 {update_time, items, groups, deleted, deleted_groups}。
import { randomBytes } from 'node:crypto';
import { AuthError, ToolError, UpstreamError, defineTool } from 'visuhive-mcp';
import {
  LEGACY_BACKFILL_SUMMARY,
  computePayloadDiff,
  formatDiffMarkdown,
  listMergedHistory,
  loadHistoryLedger,
  recordHistoryWrite,
  resolveVersionPayload,
  sanitizeSummary,
  summarizeDiffLocation,
  summarizeNewPayloadLocation,
} from './history.mjs';
import {
  findActiveSecretTicket,
  formatKeyLabel,
  loadSecretAccessLedger,
  requestSecretRead,
} from './secret-access.mjs';
import { Conflict, Unreadable, VaultError } from './vault.mjs';

export const MANIFEST = 'notebook.json';
export const DEFAULT_AIDESK_PUBLIC_BASE = 'https://visuhive.com/ai-desk';
const KINDS = { sheet: '表格', plan: '计划表格', doc: 'Markdown 文档' };
const BUILTIN_GROUP_TITLES = { sheet: '表格', doc: 'MD' };
const ALL_BUILTIN_GROUP_TITLES = { sheet: '表格', doc: 'MD', schedule: '更多' };
const NOT_FILE_GROUPS = new Set(['schedule', 'hub', 'agent']);
const GROUP_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_TITLE_LEN = 40;
const PLAN_STATUSES = ['待办', '进行中', '完成', '取消'];
const ACCESS_LABEL = { write: '读写', read: '只读' };
const SEARCH_LIMIT = 50;
const METADATA_OPS = new Set([
  'item_archive',
  'item_unarchive',
  'item_move_group',
  'item_rename',
  'group_create',
]);

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function isPlanItem(item) {
  return Boolean(item && (String(item.id) === 'plan' || item.kind === 'plan'));
}

export function isArchivedItem(item) {
  return Boolean(item && item.archived === true && !isPlanItem(item));
}

function parseUpdateTimeMs(value) {
  if (typeof value !== 'string') return NaN;
  const trimmed = value.trim();
  if (!trimmed) return NaN;
  return Date.parse(trimmed.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T'));
}

/** 严格单调推进 notebook.json 的 update_time（ISO-8601 UTC 字符串），确保多端合并必胜。 */
export function advanceManifestUpdateTime(prevUpdateTime, nowMs = Date.now()) {
  const prevMs = parseUpdateTimeMs(prevUpdateTime);
  const nextMs = Number.isFinite(prevMs) && prevMs >= nowMs ? prevMs + 1000 : nowMs;
  return new Date(nextMs).toISOString();
}

function filterItemsByArchive(items, { include_archived = false, archived_only = false } = {}) {
  if (archived_only) return items.filter((i) => isArchivedItem(i));
  if (include_archived) return items;
  return items.filter((i) => !isArchivedItem(i));
}

/** 记事本工具依赖账号鉴权解出的 accessToken 与 32 字节 dataKey；本地静态 Token 模式返回 false 优雅隐藏。 */
export function hasNotebookAuth(ctx) {
  const auth = ctx?.auth;
  return Boolean(
    auth
    && typeof auth.accessToken === 'string'
    && auth.accessToken.length > 0
    && auth.dataKey
    && typeof auth.dataKey.keyId === 'string'
    && auth.dataKey.keyId.length > 0
    && auth.dataKey.key
    && auth.dataKey.key.length === 32
    && auth.account?.id,
  );
}

/** 缺省（没写、空）是读写；认不得的值按只读算，宁可少给权限。 */
export function accessOf(item) {
  const a = item?.access;
  if (a === undefined || a === null || a === '' || a === 'write') return 'write';
  if (a === 'read' || a === 'secret') return a;
  return 'read';
}

function validItems(manifest) {
  const deleted = new Set((manifest?.deleted ?? []).map(String));
  return (Array.isArray(manifest?.items) ? manifest.items : [])
    .filter((i) => i && typeof i === 'object' && i.id && KINDS[i.kind] && !deleted.has(String(i.id)));
}

const visibleItems = (manifest) => validItems(manifest).filter((i) => accessOf(i) !== 'secret');

/** 能放文件的分组：内置「表格」「MD」加没删的自定义分组。[{ id, title }] */
function fileGroups(manifest) {
  const raw = Array.isArray(manifest?.groups) ? manifest.groups : [];
  const deletedGroups = new Set((manifest?.deleted_groups ?? []).map(String));
  const titles = { ...BUILTIN_GROUP_TITLES };
  const custom = [];
  for (const g of raw) {
    const id = String(g?.id ?? '').trim();
    const title = String(g?.title ?? '').trim().slice(0, 40);
    if (!id || !title) continue;
    if (id in BUILTIN_GROUP_TITLES) { titles[id] = title; continue; }
    if (NOT_FILE_GROUPS.has(id) || deletedGroups.has(id) || custom.some((c) => c.id === id)) continue;
    custom.push({ id, title });
  }
  return [{ id: 'sheet', title: titles.sheet }, { id: 'doc', title: titles.doc }, ...custom];
}

function allActiveGroups(manifest) {
  const raw = Array.isArray(manifest?.groups) ? manifest.groups : [];
  const deletedGroups = new Set((manifest?.deleted_groups ?? []).map(String));
  const titles = { ...ALL_BUILTIN_GROUP_TITLES };
  const custom = [];
  for (const g of raw) {
    const id = String(g?.id ?? '').trim();
    const title = String(g?.title ?? '').trim().slice(0, MAX_TITLE_LEN);
    if (!id || !title) continue;
    if (id in ALL_BUILTIN_GROUP_TITLES) {
      titles[id] = (id === 'schedule' && title === 'Agent管理') ? '更多' : title;
      continue;
    }
    if (NOT_FILE_GROUPS.has(id) || deletedGroups.has(id) || custom.some((c) => c.id === id)) continue;
    custom.push({ id, title, builtin: false });
  }
  return [
    { id: 'sheet', title: titles.sheet, builtin: true },
    { id: 'doc', title: titles.doc, builtin: true },
    ...custom,
    { id: 'schedule', title: titles.schedule, builtin: true },
  ];
}

function groupTitleOf(manifest, item) {
  const groups = fileGroups(manifest);
  const gid = String(item.group ?? '').trim();
  const hit = groups.find((g) => g.id === gid) || groups.find((g) => g.id === (item.kind === 'doc' ? 'doc' : 'sheet'));
  return hit.title;
}

function requireVault(ctx) {
  if (!ctx?.vault) {
    throw new ToolError('当前会话未启用 VisuHive 记事本访问凭证，无法操作记事本。', { code: 'NO_VAULT' });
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

async function loadManifest(vault) {
  const r = await vault.read(MANIFEST);
  if (!r.exists || !r.payload || typeof r.payload !== 'object') {
    throw new ToolError(
      '这个账号的 AI 记事本还没有同步到 VisuHive（保险箱里没有清单）。请先在 WinAuto 里登录 VisuHive 账号同步一次。',
      { code: 'NO_MANIFEST' },
    );
  }
  return r;
}

/** 按 id 或唯一标题在非保密可见条目中查找；同名冲突时抛错，未命中返回 null。 */
function tryFindVisibleItem(manifest, want) {
  const items = visibleItems(manifest);
  const byId = items.find((i) => String(i.id) === want);
  if (byId) return byId;
  const byTitle = items.filter((i) => String(i.title ?? '') === want);
  if (byTitle.length === 1) return byTitle[0];
  if (byTitle.length > 1) {
    const activeByTitle = byTitle.filter((i) => !isArchivedItem(i));
    if (activeByTitle.length === 1) return activeByTitle[0];
    throw new ToolError(
      `有 ${byTitle.length} 项都叫「${want}」，请用 id：${byTitle.map((i) => `${i.id}${isArchivedItem(i) ? '[已归档]' : ''}`).join('、')}`,
    );
  }
  return null;
}

/** 仅用于精确点名 visuhive_notebook_read：按精确 id 或唯一精确标题匹配未删除的 secret 条目；同名不唯一返回 null（防枚举）。 */
function findSecretItemByExactRef(manifest, want) {
  const secrets = validItems(manifest).filter((i) => accessOf(i) === 'secret');
  const byId = secrets.find((i) => String(i.id) === want);
  if (byId) return byId;
  const byTitle = secrets.filter((i) => String(i.title ?? '') === want);
  if (byTitle.length === 1) return byTitle[0];
  return null;
}

/** 按 id 找（找不到再按唯一的标题找；同名时优先活跃项）。保密的和没有的一样回「没有这一项」。 */
function findItem(manifest, ref) {
  const want = String(ref ?? '').trim();
  if (!want) throw new ToolError('要给出 id（visuhive_notebook_list 里的那一列）。');
  const item = tryFindVisibleItem(manifest, want);
  if (!item) throw new ToolError(`没有这一项：${want}。先用 visuhive_notebook_list 看有哪些。`);
  return item;
}

const str = (v) => (v === null || v === undefined ? '' : String(v));
const tableOf = (payload) => ({
  cols: Array.isArray(payload?.cols) ? payload.cols.map(str) : [],
  rows: Array.isArray(payload?.rows) ? payload.rows.map((r) => (Array.isArray(r) ? r.map(str) : [])) : [],
});
const docText = (payload) => str(payload?.text);
const mdCell = (v) => str(v).replace(/\|/g, '\\|').replace(/\r\n/g, '\n').replace(/\n/g, '<br>');

/** Markdown 表格，第一列是行号（从 startRow 开始，不含表头），列名前标列号。 */
export function tableMarkdown({ cols, rows }, startRow = 1) {
  const width = Math.max(cols.length, ...rows.map((r) => r.length), 0);
  if (!width) return '（空表：没有列）';
  const heads = Array.from({ length: width }, (_, i) => `${i + 1}. ${cols[i] || `列${i + 1}`}`);
  const lines = [`| 行号 | ${heads.map(mdCell).join(' | ')} |`, `| --- | ${heads.map(() => '---').join(' | ')} |`];
  rows.forEach((row, r) => {
    lines.push(`| ${startRow + r} | ${Array.from({ length: width }, (_, c) => mdCell(row[c] ?? '')).join(' | ')} |`);
  });
  if (!rows.length) lines.push('', '（还没有数据行）');
  return lines.join('\n');
}

function aideskBaseUrl(baseUrl) {
  const raw = baseUrl !== undefined && baseUrl !== null && String(baseUrl).trim()
    ? String(baseUrl).trim()
    : (process.env.AIDESK_PUBLIC_BASE || DEFAULT_AIDESK_PUBLIC_BASE).trim();
  return raw.replace(/\/+$/, '') || DEFAULT_AIDESK_PUBLIC_BASE;
}

/** 生成条目在线直达深链：${base}/item/${encodeURIComponent(String(id))}。 */
export function itemUrl(id, baseUrl) {
  return `${aideskBaseUrl(baseUrl)}/item/${encodeURIComponent(String(id))}`;
}

function header(manifest, item, baseUrl, { secretTicketRemainingSec = null } = {}) {
  const secretTag = secretTicketRemainingSec !== null
    ? `[保密 · 临时只读放行中（剩余 ${secretTicketRemainingSec} 秒）] `
    : '';
  const archiveTag = isArchivedItem(item) ? '[已归档] ' : '';
  const accessText = secretTicketRemainingSec !== null ? '保密·临时只读' : ACCESS_LABEL[accessOf(item)];
  return `${secretTag}${archiveTag}「${item.title || item.id}」（id=${item.id}，${KINDS[item.kind]}，分组「${groupTitleOf(manifest, item)}」，${accessText}）\n在线查看：${itemUrl(item.id, baseUrl)}`;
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

function makeHistoryStore(vault) {
  return {
    read: (key) => vault.read(key),
    write: (key, baseVersion, payload) => vault.write(key, baseVersion, payload),
    versions: (key) => (typeof vault.versions === 'function' ? vault.versions(key) : Promise.resolve([])),
    version: (key, n) => (typeof vault.version === 'function' ? vault.version(key, n) : Promise.resolve(null)),
    listItems: (opts) => (
      typeof vault.listItems === 'function'
        ? vault.listItems(opts)
        : Promise.resolve({ changed: true, head: 0, items: [] })
    ),
    recentVersions: (opts) => (
      typeof vault.recentVersions === 'function'
        ? vault.recentVersions(opts)
        : Promise.resolve([])
    ),
    isConflict: (err) => err instanceof Conflict,
  };
}

function makeSecretAccessStore(vault) {
  return {
    read: (key) => vault.read(key),
    write: (key, baseVersion, payload) => vault.write(key, baseVersion, payload),
    isConflict: (err) => err instanceof Conflict,
  };
}

function formatHistoryWriter(writer) {
  if (!writer || typeof writer !== 'object') return '未记录';
  const name = typeof writer.name === 'string' ? writer.name.trim() : '';
  if (writer.kind === 'mcp') return name ? `在线 MCP · ${name}` : '在线 MCP';
  if (writer.kind === 'notebook') return name || '桌面/网页客户端';
  return name || '未记录';
}

function toHistoryTimestampMs(updatedAt) {
  if (updatedAt === null || updatedAt === undefined || updatedAt === '') return NaN;
  if (typeof updatedAt === 'number' && Number.isFinite(updatedAt)) {
    return updatedAt < 1e11 ? updatedAt * 1000 : updatedAt;
  }
  if (typeof updatedAt === 'string') {
    const trimmed = updatedAt.trim();
    if (!trimmed) return NaN;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) ? (num < 1e11 ? num * 1000 : num) : NaN;
    }
    return Date.parse(trimmed.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T'));
  }
  return NaN;
}

function formatHistoryTime(updatedAt) {
  if (updatedAt === null || updatedAt === undefined || updatedAt === '') return '—';
  const ms = toHistoryTimestampMs(updatedAt);
  if (!Number.isFinite(ms)) return String(updatedAt);
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
}

function isValidPayloadForItemKind(itemKind, payload) {
  if (!isPlainObject(payload)) return false;
  if (itemKind === 'doc') {
    return typeof payload.text === 'string' && !Array.isArray(payload.rows);
  }
  return Array.isArray(payload.cols) && Array.isArray(payload.rows);
}

// ---------------------------------------------------------------- 3 个只读工具

const idParam = { type: 'string', description: '记事本里一项的 id（visuhive_notebook_list 里的 id 列）或唯一标题' };

export const visuhiveNotebookListTool = defineTool({
  name: 'visuhive_notebook_list',
  title: 'VisuHive Notebook List',
  description:
    '用户自己的记事本 / 笔记本 / 笔记 / notebook（VisuHive 记事本，也叫 AI 记事本、WinAuto 记事本）。'
    + '用户问「我的记事本」「我的笔记」「我记过的」「我的计划 / 待办 / 单词表 / 项目」之类的内容时，先用这个工具，不要去 Google Drive、Keep、NotebookLM 找。'
    + '默认仅列出未归档活跃项；传 include_archived=true 可同时列出已归档项，传 archived_only=true 仅列出归档箱。读写之前先列一次拿到 id。',
  mode: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      include_archived: { type: 'boolean', description: '可选：是否包含归档箱中的条目（默认 false，仅列活跃项）' },
      archived_only: { type: 'boolean', description: '可选：是否仅列出归档箱中的条目（默认 false，优先级高于 include_archived）' },
    },
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const includeArchived = Boolean(args?.include_archived);
      const archivedOnly = Boolean(args?.archived_only);
      const vault = requireVault(ctx);
      const { payload: m } = await loadManifest(vault);
      const allVisible = visibleItems(m);
      const archivedCount = allVisible.filter((i) => isArchivedItem(i)).length;
      const items = filterItemsByArchive(allVisible, {
        include_archived: includeArchived,
        archived_only: archivedOnly,
      });
      if (!items.length) {
        if (archivedOnly) return '归档箱里没有可以看的表格或文档。';
        if (!includeArchived && archivedCount > 0) {
          return `记事本活跃列表里没有可以看的表格或文档。\n另有 ${archivedCount} 项在归档箱中，传 include_archived=true 或 archived_only=true 可查看。`;
        }
        return '记事本里没有可以看的表格或文档。';
      }
      const lines = ['| id | 类型 | 名字 | 分组 | 权限 | 链接 |', '| --- | --- | --- | --- | --- | --- |'];
      for (const i of items) {
        const displayName = isArchivedItem(i) ? `[已归档] ${i.title || i.id}` : (i.title || i.id);
        lines.push(`| ${mdCell(i.id)} | ${KINDS[i.kind]} | ${mdCell(displayName)} | ${mdCell(groupTitleOf(m, i))} | ${ACCESS_LABEL[accessOf(i)]} | ${mdCell(itemUrl(i.id, ctx?.aideskPublicBase))} |`);
      }
      if (!includeArchived && !archivedOnly && archivedCount > 0) {
        lines.push('', `另有 ${archivedCount} 项在归档箱中，传 include_archived=true 或 archived_only=true 可查看。`);
      }
      return lines.join('\n');
    });
  },
});

export const visuhiveNotebookReadTool = defineTool({
  name: 'visuhive_notebook_read',
  title: 'VisuHive Notebook Read',
  description:
    '读出记事本一项的内容。文档默认给原文，传 start_line / end_line 可按行切片阅读；'
    + '表格给 Markdown 表格，第一列是行号（从 1 开始，不含表头），列名前是列号，传 start_line / end_line 可按数据行号区间过滤。'
    + '修改记事本请统一使用 visuhive_batch_write。',
  mode: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      id: idParam,
      start_line: { type: 'integer', minimum: 1, description: '可选：起始行号（从 1 开始；文档按文本行、表格按数据行）' },
      end_line: { type: 'integer', minimum: 1, description: '可选：结束行号（含该行，须 >= start_line）' },
    },
    required: ['id'],
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const startLine = args.start_line;
      const endLine = args.end_line;
      if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
        throw new ToolError('参数 end_line 不能小于 start_line。');
      }
      const vault = requireVault(ctx);
      const want = String(args.id ?? '').trim();
      if (!want) {
        throw new ToolError('要给出 id（visuhive_notebook_list 里的那一列）。');
      }
      const { payload: m } = await loadManifest(vault);
      let item = tryFindVisibleItem(m, want);
      let secretTicketRemainingSec = null;

      if (!item) {
        const secretItem = findSecretItemByExactRef(m, want);
        if (!secretItem) {
          throw new ToolError(`没有这一项：${want}。先用 visuhive_notebook_list 看有哪些。`);
        }
        // Fail-Closed：必须绑定每把 mcpk 独立唯一的 vault.keyId（绝不误绑账号共用的 dataKey.keyId）
        const rawKeyId = String(vault.keyId ?? '').trim();
        if (!rawKeyId) {
          throw new ToolError(
            '该条目受保密保护，且当前连接缺少独立密钥标识，无法申请临时读取授权。',
            { code: 'SECRET_LOCKED' },
          );
        }
        const nowFn = typeof ctx?.now === 'function' ? ctx.now : Date.now;
        const nowMs = nowFn();
        const secretStore = makeSecretAccessStore(vault);
        const { ledger } = await loadSecretAccessLedger(secretStore, nowMs);
        let activeTicket = findActiveSecretTicket(ledger, String(secretItem.id), rawKeyId, nowMs);

        if (!activeTicket) {
          const reqRes = await requestSecretRead(
            secretStore,
            {
              itemId: String(secretItem.id),
              itemTitle: secretItem.title || secretItem.id,
              itemKind: secretItem.kind,
              keyId: rawKeyId,
              keyName: vault.keyName,
            },
            { now: nowFn },
          );
          if (reqRes.activeTicket) {
            activeTicket = reqRes.activeTicket;
          } else {
            const keyLabel = formatKeyLabel(rawKeyId, vault.keyName);
            throw new ToolError(
              `该条目受保密保护，已向用户的 AI Desk（${aideskBaseUrl(ctx?.aideskPublicBase)}/）发送临时读取申请（请求密钥：${keyLabel}）。请提示用户在 AI Desk 批准（5 分钟限时只读）后再试。`,
              { code: 'SECRET_APPROVAL_REQUIRED' },
            );
          }
        }

        item = secretItem;
        secretTicketRemainingSec = Math.max(1, Math.ceil((activeTicket.expiresAt - nowFn()) / 1000));
      }

      const { payload } = await vault.read(String(item.id));
      const hasRange = startLine !== undefined || endLine !== undefined;

      const headLine = header(m, item, ctx?.aideskPublicBase, { secretTicketRemainingSec });

      if (item.kind === 'doc') {
        const text = docText(payload);
        if (!hasRange) {
          return `${headLine}\n\n${text || '（空文档）'}`;
        }
        if (!text) {
          return `${headLine}\n行范围：0/0（空文档）`;
        }
        const allLines = text.split(/\r?\n/);
        const total = allLines.length;
        const from = startLine ?? 1;
        if (from > total) {
          throw new ToolError(`起始行号 start_line=${from} 超出文档总行数（共 ${total} 行）。`);
        }
        const to = Math.min(endLine ?? total, total);
        const body = allLines.slice(from - 1, to).join('\n');
        return `${headLine}\n行范围：第 ${from}–${to} 行（共 ${total} 行）\n\n${body}`;
      }

      const t = tableOf(payload);
      const cols = t.cols.length ? `\n列：${t.cols.map((c, i) => `${i + 1}=${c || `列${i + 1}`}`).join('，')}` : '';
      const plan = item.kind === 'plan' ? `\n第一列是状态，可填：${PLAN_STATUSES.join('、')}` : '';
      if (!hasRange) {
        return `${headLine}${cols}${plan}\n\n${tableMarkdown(t, 1)}`;
      }
      const totalRows = t.rows.length;
      if (totalRows === 0) {
        return `${headLine}${cols}${plan}\n行范围：0/0（还没有数据行）\n\n${tableMarkdown(t, 1)}`;
      }
      const from = startLine ?? 1;
      if (from > totalRows) {
        throw new ToolError(`起始行号 start_line=${from} 超出表格总行数（共 ${totalRows} 行）。`);
      }
      const to = Math.min(endLine ?? totalRows, totalRows);
      const sliced = { cols: t.cols, rows: t.rows.slice(from - 1, to) };
      return `${headLine}${cols}${plan}\n行范围：第 ${from}–${to} 行（共 ${totalRows} 行）\n\n${tableMarkdown(sliced, from)}`;
    });
  },
});

export const visuhiveNotebookSearchTool = defineTool({
  name: 'visuhive_notebook_search',
  title: 'VisuHive Notebook Search',
  description:
    '在用户的记事本（VisuHive 记事本）所有能读的表格和文档里搜一段文字（不分大小写），回出现在哪一项、第几行（表格还给第几列）。'
    + '默认仅检索未归档活跃项；传 include_archived=true 可同时搜索归档箱，传 archived_only=true 仅搜索归档箱。',
  mode: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: '要找的文字' },
      include_archived: { type: 'boolean', description: '可选：是否包含归档箱中的条目（默认 false）' },
      archived_only: { type: 'boolean', description: '可选：是否仅搜索归档箱中的条目（默认 false，优先级高于 include_archived）' },
    },
    required: ['query'],
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const query = String(args.query ?? '').trim();
      if (!query) throw new ToolError('参数 query 不能为空。');
      const includeArchived = Boolean(args?.include_archived);
      const archivedOnly = Boolean(args?.archived_only);
      const q = query.toLowerCase();
      const vault = requireVault(ctx);
      const { payload: m } = await loadManifest(vault);
      const allVisible = visibleItems(m);
      const archivedCount = allVisible.filter((i) => isArchivedItem(i)).length;
      const items = filterItemsByArchive(allVisible, {
        include_archived: includeArchived,
        archived_only: archivedOnly,
      });
      const hits = [];
      const skipped = [];
      const contents = await mapLimit(items, 6, async (i) => {
        try {
          return (await vault.read(String(i.id))).payload;
        } catch (e) {
          if (e instanceof Unreadable) { skipped.push(i.title || i.id); return null; }
          throw e;
        }
      });
      const clip = (s) => (s.length > 200 ? `${s.slice(0, 200)}…` : s);
      items.forEach((item, idx) => {
        const archiveSuffix = isArchivedItem(item) ? '，[已归档]' : '';
        const name = `「${item.title || item.id}」（id=${item.id}${archiveSuffix}）`;
        if (String(item.title ?? '').toLowerCase().includes(q)) hits.push(`- ${name}：名字里有`);
        const payload = contents[idx];
        if (item.kind === 'doc') {
          docText(payload).split(/\r?\n/).forEach((line, n) => {
            if (line.toLowerCase().includes(q)) hits.push(`- ${name} 第 ${n + 1} 行：${clip(line)}`);
          });
        } else {
          const t = tableOf(payload);
          t.cols.forEach((c, ci) => {
            if (c.toLowerCase().includes(q)) hits.push(`- ${name} 表头第 ${ci + 1} 列：${clip(c)}`);
          });
          t.rows.forEach((row, r) => row.forEach((cell, c) => {
            if (cell.toLowerCase().includes(q)) {
              hits.push(`- ${name} 第 ${r + 1} 行第 ${c + 1} 列（${t.cols[c] || `列${c + 1}`}）：${clip(cell)}`);
            }
          }));
        }
      });
      const note = skipped.length ? `\n（有 ${skipped.length} 项解不开，没搜：${skipped.join('、')}）` : '';
      const archiveNote = !includeArchived && !archivedOnly && archivedCount > 0
        ? `\n（已跳过归档箱中的 ${archivedCount} 项，传 include_archived=true 或 archived_only=true 可检索归档箱）`
        : '';
      if (!hits.length) return `没找到「${query}」。${note}${archiveNote}`;
      const more = hits.length > SEARCH_LIMIT ? `\n……还有 ${hits.length - SEARCH_LIMIT} 处，没列出` : '';
      return `「${query}」出现 ${hits.length} 处：\n${hits.slice(0, SEARCH_LIMIT).join('\n')}${more}${note}${archiveNote}`;
    });
  },
});

export const visuhiveNotebookHistoryTool = defineTool({
  name: 'visuhive_notebook_history',
  title: 'VisuHive Notebook History',
  description:
    '查看记事本某一项的历史版本列表（合并客户端加密增量账本 hist_<id> 与保险箱版本记录，支持超过 50 版后的早期历史查询）。'
    + '返回统一整数版本号（v1, v2, ...）、修改时间、写入来源与加密变更摘要；保密条目视同不存在。',
  mode: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      id: idParam,
      limit: { type: 'integer', minimum: 1, maximum: 200, description: '可选：最多返回的版本条数（默认 30，范围 1..200）' },
    },
    required: ['id'],
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const limit = args.limit ?? 30;
      const vault = requireVault(ctx);
      const { payload: m } = await loadManifest(vault);
      const item = findItem(m, args.id);
      const store = makeHistoryStore(vault);
      const { versions } = await listMergedHistory(store, String(item.id), item.kind);
      const headLine = header(m, item, ctx?.aideskPublicBase);
      if (!versions.length) {
        return `${headLine}\n\n暂无历史版本记录。`;
      }
      const shown = versions.slice(0, limit);
      const lines = [
        headLine,
        '',
        '| 版本 | 时间 | 修改来源 | 变更摘要 |',
        '| --- | --- | --- | --- |',
      ];
      for (const v of shown) {
        const verTag = v.deleted ? `v${v.version}（已删除）` : `v${v.version}`;
        lines.push(
          `| ${verTag} | ${mdCell(formatHistoryTime(v.updatedAt))} | ${mdCell(formatHistoryWriter(v.writer))} | ${mdCell(v.summary || '历史同步快照')} |`,
        );
      }
      if (versions.length > limit) {
        lines.push('', `共 ${versions.length} 个历史版本（已显示最近 ${limit} 版）。`);
      }
      return lines.join('\n');
    });
  },
});

export const visuhiveNotebookDiffTool = defineTool({
  name: 'visuhive_notebook_diff',
  title: 'VisuHive Notebook Diff',
  description:
    '对比记事本某一项两个历史版本的内容差异（Markdown 文档输出标准 Unified Diff，表格/计划表输出表头及逐行/逐单元格差异）。'
    + '自动从加密增量账本 hist_<id> 或保险箱还原版本（超过 50 版也可无损对比）；省略 to_version 时默认对比当前最新版 HEAD；保密条目视同不存在。',
  mode: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      id: idParam,
      from_version: { type: 'integer', minimum: 1, description: '起始整数版本号（如 1）' },
      to_version: { type: 'integer', minimum: 1, description: '可选：目标整数版本号；省略时默认对比当前最新版本 HEAD' },
      context_lines: { type: 'integer', minimum: 0, maximum: 20, description: '可选：Markdown Unified Diff 上下文行数（默认 3，范围 0..20）' },
    },
    required: ['id', 'from_version'],
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const fromVer = args.from_version;
      const toVerArg = args.to_version;
      const contextLines = args.context_lines ?? 3;
      const vault = requireVault(ctx);
      const { payload: m } = await loadManifest(vault);
      const item = findItem(m, args.id);
      const id = String(item.id);
      const store = makeHistoryStore(vault);
      const { ledger } = await loadHistoryLedger(store, id, item.kind);

      const fromRes = await resolveVersionPayload(store, id, item.kind, fromVer, { ledger });
      if (!fromRes) {
        throw new ToolError(`找不到第 ${fromVer} 版（可能不存在或已被保险箱裁剪且无历史账本记录）。`);
      }
      if (fromRes.deleted || fromRes.payload == null) {
        throw new ToolError(`第 ${fromVer} 版是删除记录，没有内容可供对比。`);
      }

      let toVer;
      let toPayload;
      if (toVerArg === undefined) {
        const cur = await vault.read(id);
        if (!cur.exists || cur.payload == null) {
          throw new ToolError('当前条目尚未写入内容或已删除，无法对比。');
        }
        toVer = cur.version;
        toPayload = cur.payload;
      } else {
        const toRes = await resolveVersionPayload(store, id, item.kind, toVerArg, { ledger });
        if (!toRes) {
          throw new ToolError(`找不到第 ${toVerArg} 版（可能不存在或已被保险箱裁剪且无历史账本记录）。`);
        }
        if (toRes.deleted || toRes.payload == null) {
          throw new ToolError(`第 ${toVerArg} 版是删除记录，没有内容可供对比。`);
        }
        toVer = toRes.version;
        toPayload = toRes.payload;
      }

      const diff = computePayloadDiff(item.kind, fromRes.payload, toPayload, {
        fromVersion: fromVer,
        toVersion: toVer,
        contextLines,
      });
      const headLine = header(m, item, ctx?.aideskPublicBase);
      return `${headLine}\n对比版本：v${fromVer} → v${toVer}\n\n${formatDiffMarkdown(item.kind, diff)}`;
    });
  },
});

const MAX_RECENT_DIFF_LINES = 80;

function formatTruncatedDiffDetail(kind, diff, { id, prevVersion, version }) {
  if (!diff || diff.identical) {
    return '（两版内容完全一致，无差异）';
  }
  const buildHint = (totalLines) => (
    prevVersion
      ? `……（共 ${totalLines} 行，已截断前 ${MAX_RECENT_DIFF_LINES} 行；可调用 \`visuhive_notebook_diff({ id: ${JSON.stringify(id)}, from_version: ${prevVersion}, to_version: ${version} })\` 查看完整差异）`
      : `……（共 ${totalLines} 行，已截断前 ${MAX_RECENT_DIFF_LINES} 行；可调用 \`visuhive_notebook_read({ id: ${JSON.stringify(id)} })\` 或使用 \`visuhive_notebook_diff\` 查看完整内容）`
  );
  if (kind === 'doc') {
    const raw = String(diff.unified ?? '');
    if (!raw) return '（无文本差异）';
    const lines = raw.split('\n');
    if (lines.length > MAX_RECENT_DIFF_LINES) {
      const clipped = lines.slice(0, MAX_RECENT_DIFF_LINES).join('\n');
      return `\`\`\`diff\n${clipped}\n\`\`\`\n${buildHint(lines.length)}`;
    }
    return `\`\`\`diff\n${raw}\n\`\`\``;
  }
  const raw = String(diff.summaryText ?? '');
  if (!raw) return '（无表格差异）';
  const lines = raw.split('\n');
  if (lines.length > MAX_RECENT_DIFF_LINES) {
    const clipped = lines.slice(0, MAX_RECENT_DIFF_LINES).join('\n');
    return `${clipped}\n${buildHint(lines.length)}`;
  }
  return raw;
}

export const visuhiveNotebookRecentChangesTool = defineTool({
  name: 'visuhive_notebook_recent_changes',
  title: 'VisuHive Notebook Recent Changes',
  description:
    '跨所有记事本条目像 git log -n N 一样查看最近 N 次文档/表格改动，一次调用即可返回每次改动的时间、条目、类型、版本区间、'
    + '精确改动行号/表格行范围（如 第 100~106 行）、增删统计、修改来源、变更摘要及可选的精简 Diff 片段。'
    + '默认仅包含未归档活跃条目，保密（secret）条目严格排除。',
  mode: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        description: '可选：返回的最近改动条数（默认 10，范围 1..50）',
      },
      kind: {
        type: 'string',
        enum: ['all', 'doc', 'sheet', 'plan'],
        description: '可选：按类型过滤（all=全部，doc=Markdown 文档，sheet=表格，plan=计划表格；默认 all）',
      },
      include_diff: {
        type: 'boolean',
        description: '可选：是否附带每次改动的具体 Diff 详情（默认 true；设为 false 仅输出改动总览表与精确行号范围）',
      },
      context_lines: {
        type: 'integer',
        minimum: 0,
        maximum: 10,
        description: '可选：include_diff=true 时 Markdown Unified Diff 上下文行数（默认 2，范围 0..10）',
      },
      include_archived: {
        type: 'boolean',
        description: '可选：是否包含已归档条目（默认 false）',
      },
      archived_only: {
        type: 'boolean',
        description: '可选：是否仅查看已归档条目（默认 false，优先于 include_archived）',
      },
    },
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const rawLimit = args?.limit ?? 10;
      const limit = Math.max(1, Math.min(50, Number.isInteger(rawLimit) ? rawLimit : 10));
      const kind = typeof args?.kind === 'string' ? args.kind : 'all';
      const includeDiff = args?.include_diff !== false;
      const rawContextLines = args?.context_lines ?? 2;
      const contextLines = Math.max(0, Math.min(10, Number.isInteger(rawContextLines) ? rawContextLines : 2));
      const includeArchived = Boolean(args?.include_archived);
      const archivedOnly = Boolean(args?.archived_only);

      const vault = requireVault(ctx);
      const { payload: m } = await loadManifest(vault);
      const allVisible = visibleItems(m);
      const archiveFiltered = filterItemsByArchive(allVisible, {
        include_archived: includeArchived,
        archived_only: archivedOnly,
      });
      const candidateItems = kind === 'all'
        ? archiveFiltered
        : archiveFiltered.filter((i) => i.kind === kind);

      if (!candidateItems.length) {
        if (archivedOnly) return '归档箱里没有符合条件的记事本条目。';
        if (kind !== 'all') return `记事本里没有符合类型（${KINDS[kind] || kind}）的可见条目。`;
        return '记事本里没有可以查看的表格或文档。';
      }

      const candidateById = new Map(candidateItems.map((i) => [String(i.id), i]));
      const store = makeHistoryStore(vault);
      const fetchLimit = Math.min(500, Math.max(limit * 3, 50));
      const rawRecent = await store.recentVersions({
        keys: [...candidateById.keys()],
        limit: fetchLimit,
      });

      const seenVer = new Set();
      const filtered = [];
      for (const v of Array.isArray(rawRecent) ? rawRecent : []) {
        const key = String(v?.key ?? '');
        const ver = Number(v?.version);
        if (!candidateById.has(key)) continue;
        if (v?.deleted) continue;
        if (!Number.isInteger(ver) || ver < 1) continue;
        const dedupId = `${key}#${ver}`;
        if (seenVer.has(dedupId)) continue;
        seenVer.add(dedupId);
        const tsMs = toHistoryTimestampMs(v.updatedAt);
        filtered.push({
          key,
          version: ver,
          updatedAt: v.updatedAt ?? null,
          tsMs: Number.isFinite(tsMs) ? tsMs : 0,
          writer: v.writer ?? null,
        });
      }

      filtered.sort((a, b) => (
        (b.tsMs - a.tsMs)
        || (b.version - a.version)
        || a.key.localeCompare(b.key)
      ));

      const selected = filtered.slice(0, limit);
      if (!selected.length) {
        return '记事本暂无历史改动记录。';
      }

      // 仅对入选的去重条目加载一次 hist_<id> 账本（O(K)，K <= limit）
      const uniqueIds = [...new Set(selected.map((e) => e.key))];
      const itemState = new Map();
      await mapLimit(uniqueIds, 6, async (id) => {
        const item = candidateById.get(id);
        const ledgerRes = await loadHistoryLedger(store, id, item.kind);
        const commitsByVer = new Map();
        const knownNonDeleted = new Set();
        for (const c of ledgerRes.ledger.commits) {
          commitsByVer.set(c.version, c);
          knownNonDeleted.add(c.version);
        }
        for (const e of filtered) {
          if (e.key === id) knownNonDeleted.add(e.version);
        }
        itemState.set(id, {
          item,
          ledgerExists: ledgerRes.exists,
          ledger: ledgerRes.ledger,
          commitsByVer,
          knownNonDeleted,
          vaultVersions: null, // 按需懒加载（仅当缺少紧邻前置版本时才调一次 store.versions）
        });
      });

      const payloadCache = new Map();
      const getVersionPayload = async (id, ver) => {
        const cacheKey = `${id}#${ver}`;
        if (payloadCache.has(cacheKey)) return payloadCache.get(cacheKey);
        const st = itemState.get(id);
        let result;
        try {
          const resolved = await resolveVersionPayload(store, id, st.item.kind, ver, { ledger: st.ledger });
          result = { ok: true, resolved };
        } catch (err) {
          if (err instanceof Unreadable) {
            result = { ok: false, unreadable: true };
          } else {
            throw err;
          }
        }
        payloadCache.set(cacheKey, result);
        return result;
      };

      const ensureVaultVersions = async (id) => {
        const st = itemState.get(id);
        if (st.vaultVersions !== null) return st.vaultVersions;
        let list = [];
        try {
          list = await store.versions(id);
        } catch {
          list = [];
        }
        st.vaultVersions = Array.isArray(list) ? list : [];
        for (const v of st.vaultVersions) {
          const ver = Number(v?.version);
          if (Number.isInteger(ver) && ver >= 1 && !v.deleted) {
            st.knownNonDeleted.add(ver);
          }
        }
        return st.vaultVersions;
      };

      const findPrevVersion = async (id, version) => {
        if (version <= 1) return { prevVersion: null, isNew: true };
        const st = itemState.get(id);
        const findLargestBelow = () => {
          let best = null;
          for (const v of st.knownNonDeleted) {
            if (v < version && (best === null || v > best)) best = v;
          }
          return best;
        };

        if (st.knownNonDeleted.has(version - 1)) {
          return { prevVersion: version - 1, isNew: false };
        }
        // 若账本中已有当前版本且存在前序提交，直接使用账本中的紧邻非删除版本（无需额外请求 Vault）
        if (st.ledgerExists && st.commitsByVer.has(version)) {
          const below = findLargestBelow();
          if (below !== null) return { prevVersion: below, isNew: false };
        }
        const vaultVers = await ensureVaultVersions(id);
        const below = findLargestBelow();
        if (below !== null) return { prevVersion: below, isNew: false };
        // 若 v-1 明确是删除墓碑且无更早有效版本，则视为重新新建；否则为前置版本已被 Vault 裁剪
        const prevIsDeletedTombstone = vaultVers.some(
          (v) => Number(v?.version) === version - 1 && Boolean(v?.deleted),
        );
        return { prevVersion: null, isNew: prevIsDeletedTombstone };
      };

      const entries = [];
      for (const sel of selected) {
        const id = sel.key;
        const st = itemState.get(id);
        const item = st.item;
        const ledgerCommit = st.commitsByVer.get(sel.version) || null;
        const updatedAt = sel.updatedAt ?? ledgerCommit?.updatedAt ?? null;
        const writer = ledgerCommit?.writer || sel.writer || null;
        const summary = ledgerCommit?.summary || LEGACY_BACKFILL_SUMMARY;

        const { prevVersion, isNew } = await findPrevVersion(id, sel.version);
        const curSnap = await getVersionPayload(id, sel.version);

        let versionLabel = prevVersion ? `v${prevVersion} → v${sel.version}` : (isNew ? `v${sel.version}（新建）` : `v${sel.version}`);
        let location = '—';
        let statsText = '—';
        let detailBody = '';

        if (!curSnap.ok && curSnap.unreadable) {
          location = '内容无法解密';
          statsText = '—';
          detailBody = '（内容无法解密，无法生成差异详情）';
        } else if (!curSnap.resolved || curSnap.resolved.deleted || curSnap.resolved.payload == null) {
          location = curSnap.resolved?.kindMismatch ? '格式不兼容' : '内容不可用';
          statsText = '—';
          detailBody = `（${location}，无法生成差异详情）`;
        } else if (isNew) {
          const loc = summarizeNewPayloadLocation(item.kind, curSnap.resolved.payload);
          location = loc.location;
          statsText = loc.statsText;
          if (includeDiff) {
            if (item.kind === 'doc') {
              const curText = str(curSnap.resolved.payload.text);
              if (!curText) {
                detailBody = '（新建空文档）';
              } else {
                const newDiff = computePayloadDiff('doc', { text: '' }, curSnap.resolved.payload, {
                  fromVersion: 0,
                  toVersion: sel.version,
                  contextLines: 0,
                });
                detailBody = formatTruncatedDiffDetail('doc', newDiff, { id, prevVersion: null, version: sel.version });
              }
            } else {
              const newDiff = computePayloadDiff(item.kind, { cols: [], rows: [] }, curSnap.resolved.payload, {
                fromVersion: 0,
                toVersion: sel.version,
              });
              detailBody = formatTruncatedDiffDetail(item.kind, newDiff, { id, prevVersion: null, version: sel.version });
            }
          }
        } else if (prevVersion === null) {
          location = '前置版本已裁剪';
          statsText = '—';
          detailBody = '（前置版本已被保险箱裁剪且无历史账本记录，无法计算行级差异）';
        } else {
          const prevSnap = await getVersionPayload(id, prevVersion);
          if (!prevSnap.ok && prevSnap.unreadable) {
            location = '内容无法解密';
            statsText = '—';
            detailBody = '（前置版本无法解密，无法生成差异详情）';
          } else if (!prevSnap.resolved || prevSnap.resolved.deleted || prevSnap.resolved.payload == null) {
            versionLabel = `v${sel.version}`;
            location = prevSnap.resolved?.kindMismatch ? '格式不兼容' : '前置版本已裁剪';
            statsText = '—';
            detailBody = '（前置版本已被保险箱裁剪且无历史账本记录，无法计算行级差异）';
          } else {
            const diff = computePayloadDiff(item.kind, prevSnap.resolved.payload, curSnap.resolved.payload, {
              fromVersion: prevVersion,
              toVersion: sel.version,
              contextLines: includeDiff ? contextLines : 0,
            });
            const loc = summarizeDiffLocation(item.kind, diff);
            location = loc.location;
            statsText = loc.statsText;
            if (includeDiff) {
              detailBody = formatTruncatedDiffDetail(item.kind, diff, { id, prevVersion, version: sel.version });
            }
          }
        }

        const itemLabel = isArchivedItem(item)
          ? `[已归档] ${item.title || item.id} (\`${item.id}\`)`
          : `${item.title || item.id} (\`${item.id}\`)`;

        entries.push({
          id,
          item,
          itemLabel,
          timeText: formatHistoryTime(updatedAt),
          kindText: KINDS[item.kind],
          versionLabel,
          location,
          statsText,
          writerText: formatHistoryWriter(writer),
          summary,
          url: itemUrl(id, ctx?.aideskPublicBase),
          detailBody,
        });
      }

      const lines = [
        `最近 ${entries.length} 次记事本改动：`,
        '',
        '| # | 时间 | 条目 | 类型 | 版本 | 改动位置 | 增删统计 | 修改来源 | 变更摘要 |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      ];
      entries.forEach((e, idx) => {
        lines.push(
          `| ${idx + 1} | ${mdCell(e.timeText)} | ${mdCell(e.itemLabel)} | ${mdCell(e.kindText)} | ${mdCell(e.versionLabel)} | ${mdCell(e.location)} | ${mdCell(e.statsText)} | ${mdCell(e.writerText)} | ${mdCell(e.summary)} |`,
        );
      });

      if (includeDiff) {
        entries.forEach((e, idx) => {
          lines.push(
            '',
            `### ${idx + 1}. ${e.itemLabel} · ${e.versionLabel}（${e.location}）`,
            `时间：${e.timeText} ｜ 来源：${e.writerText} ｜ 统计：${e.statsText} ｜ 摘要：${e.summary}`,
            `在线查看：${e.url}`,
            '',
            e.detailBody,
          );
        });
      }

      return lines.join('\n');
    });
  },
});

// ---------------------------------------------------------------- 两阶段批量写入处理器（notebookBatchHandler）

/** 解析文档中某个 Markdown 标题对应的章节字符范围 [start, end]（忽略围栏代码块内的 # 行）。 */
function findHeadingSection(text, heading, docLabel, fail) {
  const want = heading.trim();
  const wantMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(want);
  const wantLevel = wantMatch ? wantMatch[1].length : null;
  const wantTitle = wantMatch ? wantMatch[2].trim() : want;

  const headings = [];
  let offset = 0;
  let fence = null;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const lineNoCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const trimmed = lineNoCr.trim();
    if (fence) {
      if (trimmed.startsWith(fence)) fence = null;
    } else {
      const fm = /^(```|~~~)/.exec(trimmed);
      if (fm) {
        fence = fm[1];
      } else {
        const hm = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lineNoCr);
        if (hm) {
          headings.push({
            level: hm[1].length,
            title: hm[2].trim(),
            raw: trimmed,
            start: offset,
          });
        }
      }
    }
    offset += rawLine.length + (i < lines.length - 1 ? 1 : 0);
  }

  const matchedIndices = [];
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i];
    const levelOk = wantLevel === null || h.level === wantLevel;
    if ((levelOk && h.title === wantTitle) || h.raw === want) {
      matchedIndices.push(i);
    }
  }

  if (matchedIndices.length === 0) {
    fail(`在文档「${docLabel}」中未找到标题「${want}」。`);
  }
  if (matchedIndices.length > 1) {
    fail(`文档「${docLabel}」中标题「${want}」匹配了 ${matchedIndices.length} 处（不唯一），请补充 # 级别或更精确标题。`);
  }

  const idx = matchedIndices[0];
  const target = headings[idx];
  let end = text.length;
  for (let j = idx + 1; j < headings.length; j++) {
    if (headings[j].level <= target.level) {
      end = headings[j].start;
      break;
    }
  }
  return { start: target.start, end };
}

/** 统计 needle 在 haystack 中的所有非重叠起始偏移。 */
function findAllNonOverlapping(haystack, needle) {
  const positions = [];
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const hit = haystack.indexOf(needle, pos);
    if (hit === -1) break;
    positions.push(hit);
    pos = hit + needle.length;
  }
  return positions;
}

/** 解析列号（支持 1-based 数字字符串或精确表头列名）。 */
function resolveColIndex(cols, rawKey, fail) {
  const k = String(rawKey ?? '').trim();
  const avail = cols.map((c, i) => `${i + 1}=${c || `列${i + 1}`}`).join('、');
  if (/^\d+$/.test(k)) {
    const idx = Number(k) - 1;
    if (idx < 0 || idx >= cols.length) {
      fail(`第 ${k} 列不存在：这张表有 ${cols.length} 列（${avail}）。`);
    }
    return idx;
  }
  const matches = [];
  cols.forEach((c, i) => { if (c === k) matches.push(i); });
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) fail(`列名「${k}」不唯一，请改用 1-based 列号（${avail}）。`);
  fail(`找不到列「${k}」：可用列 ${avail}。`);
}

function isCellScalar(v) {
  return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function checkPlanStatusOrFail(item, value, fail) {
  if (item.kind === 'plan' && value && !PLAN_STATUSES.includes(value)) {
    fail(`计划表格第一列是状态，只能填：${PLAN_STATUSES.join('、')}。`);
  }
}

/** 从保险箱找一个未占用且不存在的 doc_<6位hex> id（只读检测，不写入）。 */
async function allocateDocId(vault, takenIds, fail) {
  for (let tries = 0; tries < 8; tries++) {
    const candidate = `doc_${randomBytes(3).toString('hex')}`;
    if (takenIds.has(candidate)) continue;
    const cur = await vault.read(candidate);
    if (cur.exists) {
      takenIds.add(candidate);
      continue;
    }
    takenIds.add(candidate);
    return { id: candidate, baseVersion: cur.version };
  }
  fail('没能生成不重复的新文档 id，请稍后重试。');
}

async function prepareNotebookBatch(entries, ctx, extra) {
  return runWithVaultErrors(async () => {
    const vault = requireVault(ctx);
    const historyStore = makeHistoryStore(vault);
    const batchSummary = sanitizeSummary(extra?.summary ?? ctx?.batchSummary ?? '');
    const manifestSnap = await loadManifest(vault);
    const workingManifest = structuredClone(manifestSnap.payload);
    if (!Array.isArray(workingManifest.items)) workingManifest.items = [];

    const takenIds = new Set([
      ...workingManifest.items.map((i) => String(i?.id)),
      ...(workingManifest.deleted ?? []).map(String),
    ]);

    // 预扫描需要读取的既有条目（不含本批将要新建的 ref_id），一次性并发拉取快照。
    const declaredRefs = new Set();
    for (const { op } of entries) {
      if (op.op === 'doc_create' && typeof op.ref_id === 'string' && op.ref_id.trim()) {
        declaredRefs.add(op.ref_id.trim());
      }
    }
    const existingIdsToLoad = [];
    const seenLoadIds = new Set();
    const initialVisible = visibleItems(workingManifest);
    for (const { op } of entries) {
      if (op.op === 'doc_create' || METADATA_OPS.has(op.op)) continue;
      const want = typeof op.id === 'string' ? op.id.trim() : '';
      if (!want || declaredRefs.has(want)) continue;
      let hit = initialVisible.find((i) => String(i.id) === want);
      if (!hit) {
        const byTitle = initialVisible.filter((i) => String(i.title ?? '') === want);
        if (byTitle.length === 1) hit = byTitle[0];
        else if (byTitle.length > 1) {
          const activeByTitle = byTitle.filter((i) => !isArchivedItem(i));
          if (activeByTitle.length === 1) hit = activeByTitle[0];
        }
      }
      if (hit && !seenLoadIds.has(String(hit.id))) {
        seenLoadIds.add(String(hit.id));
        existingIdsToLoad.push(String(hit.id));
      }
    }

    const originals = new Map();       // id -> { version, payload }
    const workingPayloads = new Map(); // id -> mutable cloned payload
    const unreadableErrors = new Map();
    await mapLimit(existingIdsToLoad, 6, async (id) => {
      try {
        const snap = await vault.read(id);
        originals.set(id, { version: snap.version, payload: structuredClone(snap.payload) });
        workingPayloads.set(id, structuredClone(snap.payload));
      } catch (e) {
        if (e instanceof Unreadable) {
          unreadableErrors.set(id, e.message);
        } else {
          throw e;
        }
      }
    });

    const dirtyExisting = new Set();
    const createdDocs = []; // [{ id, refId, entry, groupTitle, baseVersion }]
    const createdIdSet = new Set();
    const refMap = new Map(); // ref_id -> generatedDocId
    const manifestMutations = []; // [{ op, ... }] 仅当存在清单元数据变更时记录并在 Phase 2 重演
    const itemKinds = new Map(); // id -> 'doc' | 'sheet' | 'plan'
    const itemSummaries = new Map(); // id -> explicit summary
    const itemFallbackActions = new Map(); // id -> fallback summary (e.g. rollback)
    const stepPlans = [];

    const recordOpSummary = (id, op, fallbackAction = '') => {
      if (op.summary !== undefined && op.summary !== null) {
        if (typeof op.summary !== 'string') {
          throw new ToolError('参数 summary 必须是字符串。');
        }
        const clean = sanitizeSummary(op.summary);
        if (clean) itemSummaries.set(id, clean);
      } else if (batchSummary && !itemSummaries.has(id)) {
        itemSummaries.set(id, batchSummary);
      }
      if (fallbackAction) {
        itemFallbackActions.set(id, fallbackAction);
      }
    };

    for (const { index, op } of entries) {
      const opName = String(op.op ?? '').trim();
      const fail = (msg) => {
        throw new ToolError(`第 ${index + 1} 项 (${opName}): ${msg}`, {
          code: 'BATCH_PREPARE_FAILED',
          details: { index, op: opName },
        });
      };

      const resolveTarget = (rawRef, { checkUnreadable = true } = {}) => {
        if (typeof rawRef !== 'string' || !rawRef.trim()) {
          fail('缺少必填参数 id。');
        }
        const want = rawRef.trim();
        let item = null;
        if (refMap.has(want)) {
          const mappedId = refMap.get(want);
          item = workingManifest.items.find((i) => String(i.id) === mappedId) || null;
        } else {
          const items = visibleItems(workingManifest);
          item = items.find((i) => String(i.id) === want) || null;
          if (!item) {
            const byTitle = items.filter((i) => String(i.title ?? '') === want);
            if (byTitle.length === 1) {
              item = byTitle[0];
            } else if (byTitle.length > 1) {
              const activeByTitle = byTitle.filter((i) => !isArchivedItem(i));
              if (activeByTitle.length === 1) {
                item = activeByTitle[0];
              } else {
                fail(`有 ${byTitle.length} 项都叫「${want}」，请用 id：${byTitle.map((i) => `${i.id}${isArchivedItem(i) ? '[已归档]' : ''}`).join('、')}`);
              }
            }
          }
        }
        if (!item) fail(`没有这一项：${want}。先用 visuhive_notebook_list 看有哪些。`);
        if (accessOf(item) !== 'write') {
          fail(`「${item.title || item.id}」是只读的，不能改。`);
        }
        const id = String(item.id);
        if (checkUnreadable && unreadableErrors.has(id)) {
          fail(unreadableErrors.get(id));
        }
        return { item, id, isCreated: createdIdSet.has(id) };
      };

      const ensureLoaded = async (id) => {
        if (workingPayloads.has(id)) return;
        try {
          const snap = await vault.read(id);
          originals.set(id, { version: snap.version, payload: structuredClone(snap.payload) });
          workingPayloads.set(id, structuredClone(snap.payload));
        } catch (e) {
          if (e instanceof Unreadable) fail(e.message);
          throw e;
        }
      };

      if (opName === 'doc_create') {
        if (typeof op.title !== 'string' || !op.title.trim()) {
          fail('doc_create 缺少非空字符串参数 title。');
        }
        if (typeof op.content !== 'string') {
          fail('doc_create 缺少字符串参数 content。');
        }
        const title = op.title.trim().slice(0, 40);
        const content = op.content;
        const groups = fileGroups(workingManifest);
        let group = 'doc';
        if (op.group !== undefined && op.group !== null && op.group !== '') {
          if (typeof op.group !== 'string') fail('参数 group 必须是字符串。');
          const groupRef = op.group.trim();
          const hit = groups.find((g) => g.id === groupRef) || groups.find((g) => g.title === groupRef);
          if (!hit) {
            fail(`没有分组「${groupRef}」。现有分组：${groups.map((g) => `${g.id}=${g.title}`).join('、')}`);
          }
          group = hit.id;
        }
        let refId = null;
        if (op.ref_id !== undefined && op.ref_id !== null) {
          if (typeof op.ref_id !== 'string' || !op.ref_id.trim()) {
            fail('参数 ref_id 必须是非空字符串。');
          }
          refId = op.ref_id.trim();
          if (refMap.has(refId)) {
            fail(`ref_id「${refId}」在同一批次中重复。`);
          }
        }
        const { id, baseVersion } = await allocateDocId(vault, takenIds, fail);
        const manifestEntry = { id, kind: 'doc', title, group, access: 'write' };
        const groupTitle = groups.find((g) => g.id === group)?.title ?? group;
        workingManifest.items.push(manifestEntry);
        workingPayloads.set(id, { text: content });
        itemKinds.set(id, 'doc');
        recordOpSummary(id, op);
        createdIdSet.add(id);
        if (refId) refMap.set(refId, id);
        createdDocs.push({ id, refId, entry: manifestEntry, groupTitle, baseVersion });
        const url = itemUrl(id, ctx?.aideskPublicBase);
        stepPlans.push({
          index,
          summary: `新建文档「${title}」（id=${id}，分组「${groupTitle}」${refId ? `，ref_id=${refId}` : ''}） ${url}`,
          data: { id, title, group, url, ...(refId ? { ref_id: refId } : {}) },
        });
      } else if (opName === 'doc_write') {
        if (typeof op.content !== 'string') fail('doc_write 缺少字符串参数 content。');
        const { item, id, isCreated } = resolveTarget(op.id);
        if (item.kind !== 'doc') fail(`「${item.title || id}」是${KINDS[item.kind]}，doc_write 只能用于 Markdown 文档。`);
        await ensureLoaded(id);
        workingPayloads.set(id, { text: op.content });
        itemKinds.set(id, item.kind);
        recordOpSummary(id, op);
        if (!isCreated) dirtyExisting.add(id);
        const url = itemUrl(id, ctx?.aideskPublicBase);
        stepPlans.push({
          index,
          summary: `覆盖写入文档「${item.title || id}」（id=${id}，${op.content.length} 字） ${url}`,
          data: { id, length: op.content.length, url },
        });
      } else if (opName === 'doc_append') {
        if (typeof op.text !== 'string' || !op.text.trim()) fail('doc_append 缺少非空字符串参数 text。');
        const { item, id, isCreated } = resolveTarget(op.id);
        if (item.kind !== 'doc') fail(`「${item.title || id}」是${KINDS[item.kind]}，doc_append 只能用于 Markdown 文档。`);
        await ensureLoaded(id);
        const old = docText(workingPayloads.get(id));
        const next = (old.trim() ? `${old.replace(/\n+$/, '')}\n\n` : '') + op.text;
        workingPayloads.set(id, { text: next });
        itemKinds.set(id, item.kind);
        recordOpSummary(id, op);
        if (!isCreated) dirtyExisting.add(id);
        const url = itemUrl(id, ctx?.aideskPublicBase);
        stepPlans.push({
          index,
          summary: `追加内容到文档「${item.title || id}」（id=${id}） ${url}`,
          data: { id, url },
        });
      } else if (opName === 'doc_patch') {
        if (typeof op.old_text !== 'string' || !op.old_text.length) fail('doc_patch 缺少非空字符串参数 old_text。');
        if (typeof op.new_text !== 'string') fail('doc_patch 缺少字符串参数 new_text。');
        let heading = null;
        if (op.heading !== undefined && op.heading !== null && op.heading !== '') {
          if (typeof op.heading !== 'string') fail('参数 heading 必须是字符串。');
          heading = op.heading.trim();
        }
        const { item, id, isCreated } = resolveTarget(op.id);
        if (item.kind !== 'doc') fail(`「${item.title || id}」是${KINDS[item.kind]}，doc_patch 只能用于 Markdown 文档。`);
        await ensureLoaded(id);
        const text = docText(workingPayloads.get(id));
        const docLabel = item.title || id;
        let secStart = 0;
        let secEnd = text.length;
        if (heading) {
          ({ start: secStart, end: secEnd } = findHeadingSection(text, heading, docLabel, fail));
        }
        const slice = text.slice(secStart, secEnd);
        const hits = findAllNonOverlapping(slice, op.old_text);
        if (hits.length === 0) {
          fail(`在文档「${docLabel}」${heading ? `章节「${heading}」` : ''}中未找到 old_text，请先调用 visuhive_notebook_read 核对原文。`);
        }
        if (hits.length > 1) {
          fail(`old_text 在文档「${docLabel}」${heading ? `章节「${heading}」` : ''}中匹配了 ${hits.length} 处（不唯一），请补充更多上下文或传入 heading。`);
        }
        const absPos = secStart + hits[0];
        const next = text.slice(0, absPos) + op.new_text + text.slice(absPos + op.old_text.length);
        workingPayloads.set(id, { text: next });
        itemKinds.set(id, item.kind);
        recordOpSummary(id, op);
        if (!isCreated) dirtyExisting.add(id);
        const url = itemUrl(id, ctx?.aideskPublicBase);
        stepPlans.push({
          index,
          summary: `局部替换文档「${docLabel}」（id=${id}${heading ? `，章节「${heading}」` : ''}） ${url}`,
          data: { id, url, ...(heading ? { heading } : {}) },
        });
      } else if (opName === 'table_update_row') {
        if (!isPlainObject(op.cells) || Object.keys(op.cells).length === 0) {
          fail('table_update_row 缺少非空对象参数 cells。');
        }
        const { item, id } = resolveTarget(op.id);
        if (item.kind !== 'sheet' && item.kind !== 'plan') {
          fail(`「${item.title || id}」是${KINDS[item.kind]}，table_update_row 只能用于表格或计划表格。`);
        }
        await ensureLoaded(id);
        const currentPayload = workingPayloads.get(id);
        const t = tableOf(currentPayload);
        if (!t.cols.length) fail('这张表还没有列。');

        const hasRow = op.row !== undefined && op.row !== null;
        const hasWhere = op.where !== undefined && op.where !== null;
        if (!hasRow && !hasWhere) {
          fail('必须提供 row（1-based 行号）或 where（行匹配条件对象）定位目标行。');
        }
        let rowFromNum = null;
        if (hasRow) {
          if (typeof op.row !== 'number' || !Number.isInteger(op.row) || op.row < 1) {
            fail('参数 row 必须是从 1 开始的整数。');
          }
          if (op.row > t.rows.length) {
            fail(`第 ${op.row} 行不存在：这张表有 ${t.rows.length} 行（不含表头）。`);
          }
          rowFromNum = op.row;
        }
        let rowFromWhere = null;
        if (hasWhere) {
          if (!isPlainObject(op.where) || Object.keys(op.where).length === 0) {
            fail('参数 where 必须是非空对象。');
          }
          const conds = Object.entries(op.where).map(([colKey, expected]) => {
            if (!isCellScalar(expected)) fail(`where 条件中列「${colKey}」的值必须是字符串、数字或布尔值。`);
            return [resolveColIndex(t.cols, colKey, fail), str(expected)];
          });
          const matched = [];
          t.rows.forEach((r, ri) => {
            if (conds.every(([ci, exp]) => str(r[ci] ?? '') === exp)) matched.push(ri + 1);
          });
          if (matched.length === 0) fail('where 条件未匹配到任何行。');
          if (matched.length > 1) fail(`where 条件匹配了 ${matched.length} 行（第 ${matched.join('、')} 行），必须唯一匹配 1 行。`);
          rowFromWhere = matched[0];
        }
        if (rowFromNum !== null && rowFromWhere !== null && rowFromNum !== rowFromWhere) {
          fail(`row=${rowFromNum} 与 where 匹配到的第 ${rowFromWhere} 行不一致。`);
        }
        const targetRow = rowFromNum ?? rowFromWhere;

        const updates = [];
        for (const [colKey, rawVal] of Object.entries(op.cells)) {
          if (!isCellScalar(rawVal)) {
            fail(`cells 中列「${colKey}」的值必须是字符串、数字或布尔值。`);
          }
          const colIdx = resolveColIndex(t.cols, colKey, fail);
          const val = str(rawVal);
          if (colIdx === 0) checkPlanStatusOrFail(item, val, fail);
          updates.push({ colIdx, colName: t.cols[colIdx] || `列${colIdx + 1}`, val });
        }

        const rowArr = t.rows[targetRow - 1];
        while (rowArr.length < t.cols.length) rowArr.push('');
        for (const u of updates) rowArr[u.colIdx] = u.val;
        workingPayloads.set(id, { ...(isPlainObject(currentPayload) ? currentPayload : {}), cols: t.cols, rows: t.rows });
        itemKinds.set(id, item.kind);
        recordOpSummary(id, op);
        dirtyExisting.add(id);

        const url = itemUrl(id, ctx?.aideskPublicBase);
        stepPlans.push({
          index,
          summary: `更新「${item.title || id}」第 ${targetRow} 行（${updates.map((u) => `${u.colName}=${u.val}`).join('，')}） ${url}`,
          data: { id, row: targetRow, url },
        });
      } else if (opName === 'table_append_rows') {
        if (!Array.isArray(op.rows) || op.rows.length === 0) {
          fail('table_append_rows 缺少非空二维数组参数 rows。');
        }
        const { item, id } = resolveTarget(op.id);
        if (item.kind !== 'sheet' && item.kind !== 'plan') {
          fail(`「${item.title || id}」是${KINDS[item.kind]}，table_append_rows 只能用于表格或计划表格。`);
        }
        await ensureLoaded(id);
        const currentPayload = workingPayloads.get(id);
        const t = tableOf(currentPayload);
        if (!t.cols.length) fail('这张表还没有列。');

        const parsedRows = [];
        for (let ri = 0; ri < op.rows.length; ri++) {
          const rawRow = op.rows[ri];
          if (!Array.isArray(rawRow)) {
            fail(`rows[${ri}] 必须是数组。`);
          }
          if (rawRow.some((cell) => !isCellScalar(cell))) {
            fail(`rows[${ri}] 的每个单元格值必须是字符串、数字或布尔值。`);
          }
          if (rawRow.length > t.cols.length) {
            fail(`rows[${ri}] 有 ${rawRow.length} 列，超过表格列数 ${t.cols.length}（${t.cols.join('、')}）。`);
          }
          const cells = rawRow.map(str);
          checkPlanStatusOrFail(item, cells[0], fail);
          parsedRows.push([...cells, ...Array(t.cols.length - cells.length).fill('')]);
        }

        const startRow = t.rows.length + 1;
        t.rows.push(...parsedRows);
        const endRow = t.rows.length;
        workingPayloads.set(id, { ...(isPlainObject(currentPayload) ? currentPayload : {}), cols: t.cols, rows: t.rows });
        itemKinds.set(id, item.kind);
        recordOpSummary(id, op);
        dirtyExisting.add(id);

        const url = itemUrl(id, ctx?.aideskPublicBase);
        stepPlans.push({
          index,
          summary: `向「${item.title || id}」追加 ${parsedRows.length} 行（第 ${startRow}${endRow > startRow ? `–${endRow}` : ''} 行） ${url}`,
          data: { id, start_row: startRow, end_row: endRow, count: parsedRows.length, url },
        });
      } else if (opName === 'item_rollback') {
        if (typeof op.target_version !== 'number' || !Number.isInteger(op.target_version) || op.target_version < 1) {
          fail('item_rollback 缺少正整数参数 target_version。');
        }
        const targetVersion = op.target_version;
        const { item, id, isCreated } = resolveTarget(op.id);
        if (isCreated) {
          fail('新建文档尚无历史版本可回滚。');
        }
        await ensureLoaded(id);
        const resolved = await resolveVersionPayload(historyStore, id, item.kind, targetVersion);
        if (!resolved) {
          fail(`找不到第 ${targetVersion} 版（可能不存在或已被保险箱裁剪且无历史账本记录）。`);
        }
        if (resolved.kindMismatch) {
          fail(`第 ${targetVersion} 版的数据结构与当前条目类型（${KINDS[item.kind]}）不匹配，拒绝回滚。`);
        }
        if (resolved.deleted || resolved.payload == null) {
          fail(`第 ${targetVersion} 版是删除记录，不能回滚到删除墓碑。`);
        }
        if (!isValidPayloadForItemKind(item.kind, resolved.payload)) {
          fail(`第 ${targetVersion} 版的数据结构与当前条目类型（${KINDS[item.kind]}）不匹配，拒绝回滚。`);
        }
        const rollbackPayload = item.kind === 'doc'
          ? { text: docText(resolved.payload) }
          : { cols: [...tableOf(resolved.payload).cols], rows: tableOf(resolved.payload).rows.map((r) => [...r]) };
        const rollbackSummary = `回滚至第 ${targetVersion} 版`;
        workingPayloads.set(id, rollbackPayload);
        itemKinds.set(id, item.kind);
        if (op.summary !== undefined && op.summary !== null) {
          recordOpSummary(id, op, rollbackSummary);
        } else {
          itemSummaries.set(id, batchSummary || rollbackSummary);
          itemFallbackActions.set(id, rollbackSummary);
        }
        dirtyExisting.add(id);
        const url = itemUrl(id, ctx?.aideskPublicBase);
        stepPlans.push({
          index,
          summary: `回滚「${item.title || id}」（id=${id}）至第 ${targetVersion} 版 ${url}`,
          data: { id, target_version: targetVersion, url },
        });
      } else if (opName === 'item_archive') {
        const { item, id } = resolveTarget(op.id, { checkUnreadable: false });
        if (isPlanItem(item)) {
          fail('内置计划表格（plan）禁止归档。');
        }
        const url = itemUrl(id, ctx?.aideskPublicBase);
        if (isArchivedItem(item)) {
          stepPlans.push({
            index,
            summary: `条目「${item.title || id}」（id=${id}）已在归档箱中 ${url}`,
            data: {
              id,
              archived: true,
              ...(item.archived_at ? { archived_at: item.archived_at } : {}),
              already_archived: true,
              url,
            },
          });
        } else {
          const archivedAt = new Date().toISOString();
          item.archived = true;
          item.archived_at = archivedAt;
          manifestMutations.push({ op: 'item_archive', id, archivedAt });
          stepPlans.push({
            index,
            summary: `归档「${item.title || id}」（id=${id}，原分组「${groupTitleOf(workingManifest, item)}」） ${url}`,
            data: { id, archived: true, archived_at: archivedAt, group: item.group || (item.kind === 'doc' ? 'doc' : 'sheet'), url },
          });
        }
      } else if (opName === 'item_unarchive') {
        const { item, id } = resolveTarget(op.id, { checkUnreadable: false });
        const validGroupIds = new Set(fileGroups(workingManifest).map((g) => g.id));
        const fallbackGroup = item.kind === 'doc' ? 'doc' : 'sheet';
        const restoredGroup = (typeof item.group === 'string' && validGroupIds.has(item.group.trim()))
          ? item.group.trim()
          : fallbackGroup;
        const url = itemUrl(id, ctx?.aideskPublicBase);
        if (!isArchivedItem(item)) {
          stepPlans.push({
            index,
            summary: `条目「${item.title || id}」（id=${id}）当前未归档 ${url}`,
            data: { id, archived: false, group: restoredGroup, already_active: true, url },
          });
        } else {
          delete item.archived;
          delete item.archived_at;
          item.group = restoredGroup;
          manifestMutations.push({ op: 'item_unarchive', id });
          const groupTitle = groupTitleOf(workingManifest, item);
          stepPlans.push({
            index,
            summary: `取消归档「${item.title || id}」（id=${id}，恢复至分组「${groupTitle}」） ${url}`,
            data: { id, archived: false, group: restoredGroup, group_title: groupTitle, url },
          });
        }
      } else if (opName === 'item_move_group') {
        if (typeof op.group !== 'string' || !op.group.trim()) {
          fail('item_move_group 缺少非空字符串参数 group。');
        }
        const { item, id } = resolveTarget(op.id, { checkUnreadable: false });
        const groupRef = op.group.trim();
        const nonFileGroups = allActiveGroups(workingManifest).filter((g) => NOT_FILE_GROUPS.has(g.id));
        if (
          NOT_FILE_GROUPS.has(groupRef)
          || groupRef === 'Agent管理'
          || nonFileGroups.some((g) => g.title === groupRef)
        ) {
          fail(`不能将文件移动到非文件分组「${groupRef}」。`);
        }
        const groups = fileGroups(workingManifest);
        const hit = groups.find((g) => g.id === groupRef) || groups.find((g) => g.title === groupRef);
        if (!hit) {
          fail(`没有分组「${groupRef}」。现有分组：${groups.map((g) => `${g.id}=${g.title}`).join('、')}`);
        }
        item.group = hit.id;
        manifestMutations.push({ op: 'item_move_group', id, groupId: hit.id });
        const url = itemUrl(id, ctx?.aideskPublicBase);
        stepPlans.push({
          index,
          summary: `移动「${item.title || id}」（id=${id}）到分组「${hit.title}」 ${url}`,
          data: { id, group: hit.id, group_title: hit.title, url },
        });
      } else if (opName === 'item_rename') {
        const rawTitle = op.new_title !== undefined && op.new_title !== null ? op.new_title : op.title;
        if (typeof rawTitle !== 'string' || !rawTitle.trim()) {
          fail('item_rename 缺少非空字符串参数 new_title。');
        }
        const newTitle = rawTitle.trim();
        if (newTitle.length > MAX_TITLE_LEN) {
          fail(`标题长度不能超过 ${MAX_TITLE_LEN} 个字符（当前 ${newTitle.length} 字符）。`);
        }
        const { item, id } = resolveTarget(op.id, { checkUnreadable: false });
        const oldTitle = item.title || id;
        item.title = newTitle;
        manifestMutations.push({ op: 'item_rename', id, newTitle });
        const url = itemUrl(id, ctx?.aideskPublicBase);
        stepPlans.push({
          index,
          summary: `重命名「${oldTitle}」为「${newTitle}」（id=${id}） ${url}`,
          data: { id, old_title: oldTitle, title: newTitle, new_title: newTitle, url },
        });
      } else if (opName === 'group_create') {
        const rawTitle = op.title !== undefined && op.title !== null ? op.title : op.group;
        if (typeof rawTitle !== 'string' || !rawTitle.trim()) {
          fail('group_create 缺少非空字符串参数 title。');
        }
        const title = rawTitle.trim();
        if (title.length > MAX_TITLE_LEN) {
          fail(`分组名称长度不能超过 ${MAX_TITLE_LEN} 个字符（当前 ${title.length} 字符）。`);
        }
        const activeGroups = allActiveGroups(workingManifest);
        if (activeGroups.some((g) => g.title === title)) {
          fail(`分组「${title}」已存在。`);
        }
        const usedGroupIds = new Set([
          ...activeGroups.map((g) => g.id),
          ...Object.keys(ALL_BUILTIN_GROUP_TITLES),
          ...NOT_FILE_GROUPS,
        ]);
        let gid;
        if (op.id !== undefined && op.id !== null && op.id !== '') {
          if (typeof op.id !== 'string' || !op.id.trim()) {
            fail('参数 id 必须是非空字符串。');
          }
          gid = op.id.trim();
          if (gid in ALL_BUILTIN_GROUP_TITLES || NOT_FILE_GROUPS.has(gid)) {
            fail(`分组 id「${gid}」为内置保留标识，不可用作自定义分组。`);
          }
          if (!GROUP_ID_RE.test(gid)) {
            fail('自定义分组 id 仅支持 1-40 位字母、数字、下划线或短横线。');
          }
          if (usedGroupIds.has(gid)) {
            fail(`分组 id「${gid}」已存在。`);
          }
        } else {
          const deletedGroupIds = new Set((workingManifest.deleted_groups ?? []).map(String));
          do {
            gid = `group_${randomBytes(3).toString('hex')}`;
          } while (usedGroupIds.has(gid) || deletedGroupIds.has(gid));
        }

        if (!Array.isArray(workingManifest.groups)) {
          workingManifest.groups = allActiveGroups(workingManifest);
        }
        const newGroup = { id: gid, title, builtin: false };
        const scheduleIdx = workingManifest.groups.findIndex((g) => String(g?.id ?? '').trim() === 'schedule');
        if (scheduleIdx >= 0) {
          workingManifest.groups.splice(scheduleIdx, 0, newGroup);
        } else {
          workingManifest.groups.push(newGroup);
        }
        if (Array.isArray(workingManifest.deleted_groups)) {
          workingManifest.deleted_groups = workingManifest.deleted_groups.filter((d) => String(d) !== gid);
        }
        manifestMutations.push({ op: 'group_create', id: gid, title });
        stepPlans.push({
          index,
          summary: `新建分组「${title}」（id=${gid}）`,
          data: { id: gid, title },
        });
      } else {
        fail(`不支持的操作类型 "${opName}"。`);
      }
    }

    return {
      entries,
      extra,
      manifestSnap,
      originals,
      workingPayloads,
      dirtyExisting: [...dirtyExisting],
      createdDocs,
      manifestMutations,
      itemKinds,
      itemSummaries,
      itemFallbackActions,
      stepPlans,
    };
  });
}

function applyManifestChanges(basePayload, createdDocs, manifestMutations) {
  const nextManifest = structuredClone(basePayload);
  if (!Array.isArray(nextManifest.items)) nextManifest.items = [];

  // 1. 先应用新建分组，确保后续新文档或移动分组可引用该分组
  for (const mut of manifestMutations) {
    if (mut.op !== 'group_create') continue;
    if (!Array.isArray(nextManifest.groups)) {
      nextManifest.groups = allActiveGroups(nextManifest);
    }
    const active = allActiveGroups(nextManifest);
    if (active.some((g) => g.id === mut.id)) continue;
    if (active.some((g) => g.title === mut.title)) {
      throw new ToolError(`分组「${mut.title}」刚被其他设备创建，请重试。`, { code: 'MANIFEST_CONFLICT' });
    }
    const newGroup = { id: mut.id, title: mut.title, builtin: false };
    const scheduleIdx = nextManifest.groups.findIndex((g) => String(g?.id ?? '').trim() === 'schedule');
    if (scheduleIdx >= 0) nextManifest.groups.splice(scheduleIdx, 0, newGroup);
    else nextManifest.groups.push(newGroup);
    if (Array.isArray(nextManifest.deleted_groups)) {
      nextManifest.deleted_groups = nextManifest.deleted_groups.filter((d) => String(d) !== mut.id);
    }
  }

  // 2. 追加本次新建文档（避免重复追加）
  const existingIdSet = new Set(nextManifest.items.map((i) => String(i?.id)));
  for (const doc of createdDocs) {
    if (!existingIdSet.has(doc.entry.id)) {
      nextManifest.items.push(structuredClone(doc.entry));
      existingIdSet.add(doc.entry.id);
    }
  }

  // 3. 按顺序应用条目级元数据变更（重校验最新清单的权限与分组有效性）
  const deletedSet = new Set((nextManifest.deleted ?? []).map(String));
  const validGroupIds = new Set(fileGroups(nextManifest).map((g) => g.id));
  for (const mut of manifestMutations) {
    if (mut.op === 'group_create') continue;
    const item = nextManifest.items.find((i) => i && String(i.id) === mut.id && !deletedSet.has(String(i.id)));
    if (!item || accessOf(item) === 'secret') {
      throw new ToolError(`条目「${mut.id}」在最新清单中已不存在或不可访问，请重试。`, { code: 'MANIFEST_CONFLICT' });
    }
    if (accessOf(item) !== 'write') {
      throw new ToolError(`条目「${item.title || mut.id}」已被设为只读，不能修改。`, { code: 'MANIFEST_CONFLICT' });
    }
    if (mut.op === 'item_archive') {
      if (isPlanItem(item)) {
        throw new ToolError('内置计划表格（plan）禁止归档。', { code: 'PLAN_CANNOT_ARCHIVE' });
      }
      if (!isArchivedItem(item)) {
        item.archived = true;
        item.archived_at = mut.archivedAt;
      }
    } else if (mut.op === 'item_unarchive') {
      delete item.archived;
      delete item.archived_at;
      const fallback = item.kind === 'doc' ? 'doc' : 'sheet';
      const curGroup = String(item.group ?? '').trim();
      item.group = validGroupIds.has(curGroup) ? curGroup : fallback;
    } else if (mut.op === 'item_move_group') {
      if (!validGroupIds.has(mut.groupId)) {
        throw new ToolError(`目标分组「${mut.groupId}」刚被删除，请重试。`, { code: 'MANIFEST_CONFLICT' });
      }
      item.group = mut.groupId;
    } else if (mut.op === 'item_rename') {
      item.title = mut.newTitle;
    }
  }

  // 凡修改清单元数据，严格单调推进 update_time；单纯 doc_create 保持原 update_time 兼容既有行为
  if (manifestMutations.length > 0) {
    nextManifest.update_time = advanceManifestUpdateTime(basePayload.update_time);
  }
  return nextManifest;
}

async function commitManifestWithRetry(vault, manifestSnap, createdDocs, manifestMutations) {
  let curSnap = manifestSnap;
  for (let attempt = 0; attempt < 3; attempt++) {
    const basePayload = curSnap.payload;
    if (!basePayload || typeof basePayload !== 'object') {
      throw new ToolError('清单不见了，没能更新清单。', { code: 'MANIFEST_MISSING' });
    }
    const nextManifest = applyManifestChanges(basePayload, createdDocs, manifestMutations);
    try {
      await vault.write(MANIFEST, curSnap.version, nextManifest);
      return;
    } catch (e) {
      if (!(e instanceof Conflict) || attempt >= 2) {
        if (e instanceof Conflict) {
          throw new ToolError('清单 notebook.json 刚被别的设备连续修改，请稍后重试。', { code: 'MANIFEST_CONFLICT' });
        }
        throw e;
      }
      curSnap = await vault.read(MANIFEST);
    }
  }
}

async function commitNotebookBatch(prepared, ctx, attempt = 0) {
  return runWithVaultErrors(async () => {
    const vault = requireVault(ctx);
    const historyStore = makeHistoryStore(vault);
    const {
      entries,
      extra,
      manifestSnap,
      originals,
      workingPayloads,
      dirtyExisting,
      createdDocs,
      manifestMutations,
      itemKinds,
      itemSummaries,
      itemFallbackActions,
      stepPlans,
    } = prepared;

    const writtenCreated = []; // [{ id, newVersion, payload }]
    const writtenExisting = []; // [{ id, newVersion, originalVersion, originalPayload, payload }]

    // 1. 写入新建文档（每个新建 id 仅写一次最终合并内容）
    for (const doc of createdDocs) {
      try {
        const nextPayload = workingPayloads.get(doc.id);
        const res = await vault.write(doc.id, doc.baseVersion, nextPayload);
        writtenCreated.push({ id: doc.id, newVersion: res.version, payload: nextPayload });
      } catch (e) {
        if (e instanceof Conflict && writtenCreated.length === 0 && attempt === 0) {
          const reprepared = await prepareNotebookBatch(entries, ctx, extra);
          return commitNotebookBatch(reprepared, ctx, 1);
        }
        if (e instanceof Conflict) {
          throw new ToolError(`新建文档（${doc.id}）写入时遇到并发冲突，清单未变更，请稍后重试。`, {
            code: 'COMMIT_CONFLICT',
          });
        }
        throw e;
      }
    }

    // 2. 按条目归并写入被修改的既有文档/表格（每个 id 仅写一次）
    for (const id of dirtyExisting) {
      const orig = originals.get(id);
      const nextPayload = workingPayloads.get(id);
      try {
        const res = await vault.write(id, orig.version, nextPayload);
        writtenExisting.push({
          id,
          newVersion: res.version,
          originalVersion: orig.version,
          originalPayload: orig.payload,
          payload: nextPayload,
        });
      } catch (e) {
        if (e instanceof Conflict) {
          // 尚无任何条目落盘：自动整批重跑一次 prepare -> commit
          if (writtenCreated.length === 0 && writtenExisting.length === 0 && attempt === 0) {
            const reprepared = await prepareNotebookBatch(entries, ctx, extra);
            return commitNotebookBatch(reprepared, ctx, 1);
          }
          // 中途冲突：对前面已成功改写的既有条目执行最佳努力补偿回滚
          const rolledBack = [];
          const rollbackFailed = [];
          for (const done of [...writtenExisting].reverse()) {
            try {
              await vault.write(done.id, done.newVersion, done.originalPayload);
              rolledBack.push(done.id);
            } catch {
              rollbackFailed.push(done.id);
            }
          }
          const parts = [`写入「${id}」时遇到 409 并发冲突（刚被别的设备改过）。`];
          if (rolledBack.length) parts.push(`已补偿回滚 ${rolledBack.length} 项：${rolledBack.join('、')}。`);
          if (rollbackFailed.length) parts.push(`补偿回滚失败 ${rollbackFailed.length} 项：${rollbackFailed.join('、')}（可在历史版本中恢复）。`);
          if (writtenCreated.length) parts.push('清单 notebook.json 未更新，新文档未暴露。');
          throw new ToolError(parts.join(''), {
            code: 'COMMIT_CONFLICT',
            details: { conflictId: id, rolledBack, rollbackFailed },
          });
        }
        throw e;
      }
    }

    // 3. 同步追加加密增量历史账本 hist_<id>（在主条目全部落盘成功之后、更新清单之前；带 CAS 重试且绝不影响主条目写入）
    const nowTs = Date.now();
    const writer = vault.writer ?? { kind: 'mcp' };
    for (const created of writtenCreated) {
      await recordHistoryWrite(historyStore, {
        itemId: created.id,
        kind: itemKinds.get(created.id) || 'doc',
        newVersion: created.newVersion,
        payload: created.payload,
        prevVersion: 0,
        prevPayload: null,
        updatedAt: nowTs,
        writer,
        summary: itemSummaries.get(created.id) || '',
        fallbackAction: itemFallbackActions.get(created.id) || '',
      }).catch(() => {});
    }
    for (const updated of writtenExisting) {
      await recordHistoryWrite(historyStore, {
        itemId: updated.id,
        kind: itemKinds.get(updated.id) || 'doc',
        newVersion: updated.newVersion,
        payload: updated.payload,
        prevVersion: updated.originalVersion,
        prevPayload: updated.originalPayload,
        updatedAt: nowTs,
        writer,
        summary: itemSummaries.get(updated.id) || '',
        fallbackAction: itemFallbackActions.get(updated.id) || '',
      }).catch(() => {});
    }

    // 4. 若有新建文档或清单元数据修改，最后更新 notebook.json 清单（撞 409 重读最新清单并重演）
    if (createdDocs.length > 0 || manifestMutations.length > 0) {
      await commitManifestWithRetry(vault, manifestSnap, createdDocs, manifestMutations);
    }

    return { results: stepPlans };
  });
}

export const notebookBatchHandler = {
  target: 'notebook',
  ops: [
    'doc_create',
    'doc_write',
    'doc_append',
    'doc_patch',
    'table_update_row',
    'table_append_rows',
    'item_archive',
    'item_unarchive',
    'item_move_group',
    'item_rename',
    'group_create',
    'item_rollback',
  ],
  opProperties: {
    new_title: {
      type: 'string',
      description: '重命名后的新标题（item_rename 使用，非空且不超过 40 字符）',
    },
    target_version: {
      type: 'integer',
      minimum: 1,
      description: '要回滚到的目标整数版本号（item_rollback 使用）',
    },
    summary: {
      type: 'string',
      description: '可选：本次修改的加密变更摘要（最多 120 字；不填则自动生成）',
    },
    rows: {
      type: 'array',
      description: '批量追加的二维行数组（每行是单元格值数组，如 [["待办", "任务A", "2026-12-12", "备注"]]）',
      items: {
        type: 'array',
        description: '单行单元格值数组',
      },
    },
  },
  description:
    'VisuHive AI 记事本批量原子写入（doc_create / doc_write / doc_append / doc_patch / table_update_row / table_append_rows / item_archive / item_unarchive / item_move_group / item_rename / group_create / item_rollback）',
  isVisible: hasNotebookAuth,
  prepare: prepareNotebookBatch,
  commit: commitNotebookBatch,
};
