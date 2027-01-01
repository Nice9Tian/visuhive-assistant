// One history reader for the gateway and BFF. The gateway checks out only mcp/:
// keep the wire-format subset here standalone; web tests compare it with the Runner projection.
const DEFAULT_AGENT = 'cloud-main';
const DEFAULT_ROUTE = 'opencode:deepseek/deepseek-flash#high';
const ROUTE_LABELS = new Map([
  [DEFAULT_ROUTE, 'DeepSeek V4 Flash · high (OpenCode)'],
  ['opencode:deepseek/deepseek-flash', 'DeepSeek V4 Flash (OpenCode)'],
  ['opencode:deepseek/deepseek-v4-pro', 'DeepSeek V4 Pro (OpenCode)'],
  ['agy:gemini-4-neon-medium', 'Gemini Neon (agy CLI)'],
  ['agy:gemini-4-neon-high', 'Gemini Neon High (agy CLI)'],
  ['agy:gemini-4-carbon-medium', 'Gemini Carbon (agy CLI)'],
  ['agy:gemini-4-carbon-high', 'Gemini Carbon High (agy CLI)'],
  ['agy:gemini-helium-medium', 'Gemini Helium (agy CLI)'],
  ['claude:sonnet', 'Claude Sonnet (Claude Code)'],
  ['claude:opus', 'Claude Opus (Claude Code)'],
  ['codex:default', 'Codex (OpenAI Codex CLI)'],
]);
const TOPICS = new Set([
  '咨询医疗健康问题', '咨询医疗建议', '提供健康参考', '核对账号财务账单', '个人财务咨询', '提供财务参考',
  '网购信息查询', '提供选购参考', '工作事务咨询', '学习教育咨询', '技术问题咨询', '生活事务咨询',
  '人际关系咨询', '交通出行咨询', '文化娱乐交流', '法律事务咨询', '一般信息咨询', '其他私人话题',
]);
const MAX_ATTACHMENTS = 10;
const MAX_FILE_BYTES = 512 * 1024 * 1024;
const FILE_ID = /^file_[a-zA-Z0-9_-]{4,80}$/;
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(?:\s*;.*)?$/i;
const text = value => typeof value === 'string' ? value : '';

function normalizeAssistantAgentId(raw) {
  if (raw == null || raw === '') return DEFAULT_AGENT;
  if (typeof raw !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,47}$/.test(raw)) throw new TypeError('无效的 agentId。');
  return raw;
}

function secretPlaceholder(role, raw) {
  const label = role === 'user' ? '保密提问' : '保密回复';
  const topic = text(raw).trim().replace(/^\[保密(?:提问|回复)：(.+)\]$/, '$1');
  return /^[\u4e00-\u9fff]{4,8}$/.test(topic) && TOPICS.has(topic) ? `[${label}：${topic}]` : `[${label}]`;
}

// Allow-list metadata too: arbitrary extra Vault properties must never become searchable.
function attachment(item) {
  const fileId = text(item?.fileId).trim();
  const fileName = text(item?.fileName).replace(/[\r\n\0]/g, '').trim().slice(0, 260);
  const size = item?.size;
  if (!FILE_ID.test(fileId) || !fileName || !Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) return;
  const mime = text(item.mimeType).replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 160);
  const result = { fileId, fileName, mimeType: MIME.test(mime) ? mime : 'application/octet-stream', size };
  for (const [field, max] of [['title', 200], ['group', 80]]) {
    const value = text(item[field]).replace(/[\r\n\0]+/g, ' ').trim().slice(0, max);
    if (value) result[field] = value;
  }
  return result;
}

function fileSummary(item) {
  const fileId = text(item?.fileId);
  const summary = text(item?.summary).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, 1000)
    .replace(/[\uD800-\uDBFF]$/, '').trimEnd();
  if (FILE_ID.test(fileId) && summary) return { fileId, summary };
}

function fileEntries(raw, normalize) {
  if (!Array.isArray(raw)) return [];
  const byId = new Map();
  for (const entry of raw) {
    const file = normalize(entry);
    if (file && !byId.has(file.fileId)) byId.set(file.fileId, file);
    if (byId.size === MAX_ATTACHMENTS) break;
  }
  return [...byId.values()];
}

// Project the entire session before applying *any* query, cursor, count or page.
// Mixed legacy turns hide derived file data on both sides, regardless of order.
// Only an explicit `includeSecret: true` option preserves secret content and file data.
export function projectHistory(doc, { includeSecret = false } = {}) {
  const reveal = includeSecret === true;
  const raw = Array.isArray(doc?.messages) ? doc.messages : [];
  const restricted = new Set(raw.filter(m => m?.secret).map(m => text(m.runId).trim()));
  const selectedRoute = text(doc?.selectedRoute).trim() || DEFAULT_ROUTE;
  const now = new Date().toISOString();
  const messages = [];
  for (const m of raw) {
    if (m?.role !== 'user' && m?.role !== 'assistant') continue;
    const id = text(m.id).trim();
    const runId = text(m.runId).trim();
    if (!id || !runId) continue;
    const route = text(m.route).trim() || selectedRoute;
    const createdAt = typeof m.createdAt === 'string' ? m.createdAt : now;
    const base = { sequence: messages.length + 1, id, runId, role: m.role, createdAt, route };
    if (m.secret && !reveal) {
      messages.push({ ...base, secret: true, content: secretPlaceholder(m.role, m.redactedContent) });
      continue;
    }
    const result = { ...base, ...(m.secret ? { secret: true } : {}), content: text(m.content) };
    if (m.role === 'assistant') {
      const label = text(m.routeLabel).trim();
      result.routeLabel = m.routeUnknown === true || (!text(m.route).trim() && !label)
        ? '来源未记录' : label || ROUTE_LABELS.get(route) || route;
    }
    if (reveal || !restricted.has(runId)) {
      const files = fileEntries(m.attachments, attachment);
      const summaries = m.role === 'assistant' ? fileEntries(m.fileSummaries, fileSummary) : [];
      if (files.length) result.attachments = files;
      if (summaries.length) result.fileSummaries = summaries;
    }
    messages.push(result);
  }
  const cursor = Math.floor(Number(doc?.compactCursor));
  return { messages, compactCursor: Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0 };
}

function boundary(messages, raw, before) {
  if (raw === undefined) return () => true;
  if (typeof raw !== 'string' || !raw.trim()) throw new TypeError('游标必须是消息 ID 或 ISO 时间。');
  const pos = messages.findIndex(m => m.id === raw);
  if (pos >= 0) return (_, i) => before ? i < pos : i > pos;
  const stamp = Date.parse(raw);
  if (!/^\d{4}-\d\d-\d\d/.test(raw) || !Number.isFinite(stamp)) throw new TypeError('无效的历史游标。');
  return m => before ? Date.parse(m.createdAt) < stamp : Date.parse(m.createdAt) > stamp;
}

export function queryAssistantHistory(doc, args = {}, { includeSecret = false } = {}) {
  const agentId = normalizeAssistantAgentId(args.agentId);
  const reveal = includeSecret === true;
  const { messages, compactCursor } = projectHistory(doc, { includeSecret: reveal });
  const before = boundary(messages, args.before, true);
  const after = boundary(messages, args.after, false);
  if (args.query !== undefined && typeof args.query !== 'string') throw new TypeError('query 必须为字符串。');
  const query = args.query?.trim().toLowerCase() || '';
  const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(50, Math.trunc(args.limit))) : 20;
  const hits = [];
  for (const [i, m] of messages.entries()) {
    if (!before(m, i) || !after(m, i)) continue;
    const { content, attachments, fileSummaries } = m;
    const fields = [content, ...(attachments || []).flatMap(a => Object.values(a)),
      ...(fileSummaries || []).flatMap(s => [s.fileId, s.summary])];
    if (query && !fields.some(v => String(v).toLowerCase().includes(query))) continue;
    hits.push(m);
  }
  const page = args.after && !args.before ? hits.slice(0, limit) : hits.slice(-limit);
  return {
    agentId,
    compactCursor,
    total: hits.length,
    hasMore: hits.length > limit,
    messages: page,
    ...(reveal ? { decrypted: true } : {}),
  };
}

export async function readAssistantHistory(vault, args = {}) {
  const agentId = normalizeAssistantAgentId(args.agentId);
  let snap = await vault.read(`assistant_session_${agentId}.json`);
  if (agentId === DEFAULT_AGENT && !snap.exists && !snap.version) {
    snap = await vault.read('assistant_session.json');
  }
  return queryAssistantHistory(snap.payload, args, { includeSecret: false });
}
