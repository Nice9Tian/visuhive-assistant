// Framework-independent reader shared with the BFF. Only access through the caller's account-bound Vault.
import {
  ASSISTANT_SESSION_KEY, DEFAULT_ASSISTANT_AGENT_ID, assistantSessionKey, normalizeAssistantAgentId,
  normalizeAssistantSessionDoc, projectSessionForRunner,
} from '../assistant/src/protocol/index.ts';

function boundary(messages, raw, before) {
  if (raw === undefined) return () => true;
  if (typeof raw !== 'string' || !raw.trim()) throw new TypeError('游标必须是消息 ID 或 ISO 时间。');
  const pos = messages.findIndex(m => m.id === raw);
  if (pos >= 0) return (_, i) => before ? i < pos : i > pos;
  const stamp = Date.parse(raw);
  if (!/^\d{4}-\d\d-\d\d/.test(raw) || !Number.isFinite(stamp)) throw new TypeError('无效的历史游标。');
  return m => before ? Date.parse(m.createdAt) < stamp : Date.parse(m.createdAt) > stamp;
}

export async function readAssistantHistory(vault, args = {}) {
  const agentId = normalizeAssistantAgentId(args.agentId);
  let snap = await vault.read(assistantSessionKey(agentId));
  if (agentId === DEFAULT_ASSISTANT_AGENT_ID && !snap.exists && !snap.version) {
    snap = await vault.read(ASSISTANT_SESSION_KEY);
  }
  const { messages, compactCursor } = projectSessionForRunner(
    normalizeAssistantSessionDoc({ ...snap.payload, agentId }),
  );
  const before = boundary(messages, args.before, true);
  const after = boundary(messages, args.after, false);
  if (args.query !== undefined && typeof args.query !== 'string') throw new TypeError('query 必须为字符串。');
  const query = args.query?.trim().toLowerCase() || '';
  const limit = Number.isFinite(args.limit) ? Math.max(1, Math.min(50, Math.trunc(args.limit))) : 20;
  const hits = [];
  for (const [i, m] of messages.entries()) {
    if (!before(m, i) || !after(m, i)) continue;
    const { id, runId, role, createdAt, route, routeLabel, content, attachments, fileSummaries } = m;
    const fields = [content, ...(attachments || []).flatMap(a => Object.values(a)),
      ...(fileSummaries || []).flatMap(s => [s.fileId, s.summary])];
    if (query && !fields.some(v => String(v).toLowerCase().includes(query))) continue;
    hits.push({ sequence: i + 1, id, runId, role, createdAt, route, routeLabel, content, attachments, fileSummaries,
      ...(m.secret ? { secret: true } : {}) });
  }
  const page = args.after && !args.before ? hits.slice(0, limit) : hits.slice(-limit);
  return { agentId, compactCursor, total: hits.length, hasMore: hits.length > limit, messages: page };
}
