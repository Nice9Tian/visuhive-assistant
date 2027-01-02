// AI Desk Assistant 服务端模块（零外部运行时依赖，严格按 accountId 多租户隔离）。
// 负责 Vault 零明文加解密持久化（会话与 ShareBoard）、
// Runner 长轮询/流式增量/取消/完结桥接，以及浏览器同域 SSE 实时推送。
import { queryAssistantHistory, readAssistantHistory } from '../../mcp/assistant-history.mjs';
import {
  newId, trimHistory, foreground, unfinished, workers, compact, planCompact, promote, finishCompact,
  userInput, interactContext, compactContext, backgroundView, settle, demote, completedOutput,
  freezeDraft, finishBackground,
} from './assistant-pool.mjs';
import { createHash, randomBytes } from 'node:crypto';
import {
  ASSISTANT_BOARD_KEY,
  ASSISTANT_TOPICS, projectAssistantMessages, projectSessionForRunner, secretPlaceholder,
  ASSISTANT_SCHEDULES_KEY,
  ASSISTANT_SESSION_KEY,
  DEFAULT_ASSISTANT_ROUTE,
  DEFAULT_ASSISTANT_ROUTES,
  LEGACY_ASSISTANT_ROUTES,
  DEFAULT_SCHEDULE_TZ,
  MAX_ASSISTANT_ATTACHMENTS,
  MAX_ASSISTANT_AGENTS,
  MAX_ASSISTANT_AGENT_TITLE_CHARS,
  MAX_ASSISTANT_AGENT_DEVICE_SLUG_CHARS,
  MAX_ASSISTANT_SHAREBOARD_CHARS,
  MAX_ASSISTANT_SYSCTX_CHARS,
  MAX_ASSISTANT_MESSAGE_CHARS,
  MAX_ASSISTANT_SCHEDULES,
  MAX_SCHEDULE_INTERVAL_MINUTES,
  MAX_SCHEDULE_LAST_RESULT_CHARS,
  MAX_SCHEDULE_PROMPT_CHARS,
  MAX_SCHEDULE_TITLE_CHARS,
  computeNextScheduleRunAt,
  ASSISTANT_AGENTS_KEY,
  DEFAULT_ASSISTANT_AGENT_ID,
  assistantSessionKey,
  assistantShareboardKey,
  assistantSecretboardKey,
  assistantSysctxKey,
  isAssistantHostKind,
  normalizeAssistantAgentId,
  normalizeAssistantAgentsRegistry,
  normalizeAssistantSessionDoc,
  normalizeTrackedBoardDoc,
  createEmptyAssistantSchedules,
  createEmptyAssistantSession,
  getAssistantRouteLabel,
  isAssistantScheduleStatus,
  isAssistantScheduleTriggerType,
  matchSavedAssistantRoute,
  isRetiredAssistantRoute,
  isValidIanaTimeZone,
  isValidScheduleId,
  normalizeAssistantAttachment,
  normalizeAssistantFileSummaries,
  normalizeAssistantSteerRecords,
  normalizeAssistantToolCalls,
  normalizeAssistantScheduleDoc,
  parseCronExpression,
} from '../../assistant/src/protocol/index.ts';
import {
  appendCommitToLedger, computeDocDiff, generateChangeSummary, historyKey, normalizeLedger, recordHistoryWrite, reconstructVersion,
} from '../../mcp/history.mjs';
import { VaultConflictError, VaultUnreadableError } from './vault-client.mjs';

export const MAX_ASSISTANT_AGENT_BUCKETS = 32;
const BUCKET_IDLE_MS = 10 * 60_000;
const PREVIEW_MS = 5 * 60_000;
const RUNNER_ONLINE_WINDOW_MS = 45_000;
const ORPHAN_CLAIM_TIMEOUT_MS = 90_000;
const CANCEL_FALLBACK_MS = 10_000;
const SSE_KEEPALIVE_MS = 20_000;
const MAX_POLL_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_TIMEOUT_MS = 25_000;
const MAX_STREAMED_TEXT_CHARS = 512_000;
export const DEFAULT_ASSISTANT_MESSAGE_PAGE_SIZE = 20;
export const MAX_ASSISTANT_MESSAGE_PAGE_SIZE = 100;
const VALID_EVENT_TYPES = new Set(['status', 'delta', 'tool', 'ping']);
const VALID_COMPLETE_STATUSES = new Set(['done', 'error', 'canceled']);

function getRequestSearchParams(req) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  return url.searchParams;
}

function parseMessagePageLimit(rawLimit) {
  if (rawLimit === null || rawLimit === undefined || rawLimit === '') {
    return DEFAULT_ASSISTANT_MESSAGE_PAGE_SIZE;
  }
  const parsed = Number(rawLimit);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_ASSISTANT_MESSAGE_PAGE_SIZE;
  }
  return Math.max(1, Math.min(MAX_ASSISTANT_MESSAGE_PAGE_SIZE, Math.floor(parsed)));
}

function sliceSessionMessagesPage(allMessages, { before = null, limit = DEFAULT_ASSISTANT_MESSAGE_PAGE_SIZE } = {}) {
  const list = Array.isArray(allMessages) ? allMessages : [];
  const total = list.length;
  const cleanBefore = typeof before === 'string' && before.trim() ? before.trim() : null;

  if (cleanBefore) {
    const idx = list.findIndex((m) => m && m.id === cleanBefore);
    if (idx < 0) {
      return {
        messages: [],
        hasMore: false,
        total,
        oldestMessageId: null,
        limit,
      };
    }
    const start = Math.max(0, idx - limit);
    const messages = list.slice(start, idx);
    return {
      messages,
      hasMore: start > 0,
      total,
      oldestMessageId: messages[0]?.id ?? null,
      limit,
    };
  }

  const start = Math.max(0, total - limit);
  const messages = list.slice(start);
  return {
    messages,
    hasMore: start > 0,
    total,
    oldestMessageId: messages[0]?.id ?? null,
    limit,
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeRunnerRoutes(rawRoutes) {
  if (!Array.isArray(rawRoutes)) return null;
  const out = [];
  const seen = new Set();
  for (const r of rawRoutes) {
    if (!isPlainObject(r)) continue;
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    if (!id || id.length > 160 || seen.has(id)) continue;
    seen.add(id);
    const builtin = DEFAULT_ASSISTANT_ROUTES.find((d) => d.id === id)
      ?? LEGACY_ASSISTANT_ROUTES.find((d) => d.id === id);
    out.push({
      id,
      cli: typeof r.cli === 'string' && r.cli.trim() ? r.cli.trim() : (builtin?.cli ?? id.split(':')[0] ?? 'custom'),
      model: typeof r.model === 'string' ? r.model.trim() : (builtin?.model ?? ''),
      label: typeof r.label === 'string' && r.label.trim() ? r.label.trim() : (builtin?.label ?? id),
      provider: typeof r.provider === 'string' && r.provider.trim() ? r.provider.trim() : (builtin?.provider ?? 'Custom'),
      default: r.default !== undefined ? Boolean(r.default) : Boolean(builtin?.default),
      verified: r.verified !== undefined ? Boolean(r.verified) : Boolean(builtin?.verified),
      ...(r.available !== undefined ? { available: r.available === true } : {}),
      ...(r.available === false && typeof r.unavailableReason === 'string'
        ? { unavailableReason: r.unavailableReason.trim().slice(0, 80) } : {}),
      ...(typeof r.effort === 'string' && r.effort.trim() ? { effort: r.effort.trim().slice(0, 40) } : {}),
    });
  }
  return out;
}

// Poll replaces the catalog on every new report. Keep the matching poll's
// metadata for the effective route, even if another poll races completion.
function routeSource(catalog, route) {
  const source = catalog?.find(r => r.id === route);
  if (!source) return undefined;
  const { cli, model, effort } = source;
  return { cli, model, ...(effort ? { effort } : {}) };
}

export function createAssistantService({
  vault,
  cryptCtx,
  makeBffHistoryStore,
  withVaultAuth,
  withMcpVaultAuth,
  readFilesManifestSafe,
  updateFilesManifestWithRetry,
  requireSessionToken,
  requireSessionAndCsrf,
  readJsonBodyWithLimit,
  sendJson,
  HttpError,
  now = Date.now,
  cancelFallbackMs = CANCEL_FALLBACK_MS,
  orphanClaimTimeoutMs = ORPHAN_CLAIM_TIMEOUT_MS,
  runnerOnlineWindowMs = RUNNER_ONLINE_WINDOW_MS,
  sseKeepaliveMs = SSE_KEEPALIVE_MS,
  backgroundLimit = Number(process.env.ASSISTANT_BACKGROUND_LIMIT || 3),
}) {
  // Bounded per-account map. Pin the bucket across all awaits (including queued
  // locks and auth retries), then rely on explicit SSE/poll/job ownership.
  const maxBackgrounds = Number.isInteger(backgroundLimit) && backgroundLimit >= 1 && backgroundLimit <= 12 ? backgroundLimit : 3;
  const accounts = new Map();
  const leases = new WeakMap();
  let closed = false;

  // Never mutate BFF's cached auth (shared by simultaneous requests for different agents).
  function scopedAuth(auth, req, body) {
    const ids = getRequestSearchParams(req).getAll('agentId');
    if (body && Object.hasOwn(body, 'agentId')) ids.push(body.agentId);
    let agentId;
    try {
      agentId = normalizeAssistantAgentId(ids[0]);
      if (ids.some(id => normalizeAssistantAgentId(id) !== agentId)) throw new Error('agentId 不一致。');
    } catch (err) {
      throw new HttpError(400, 'bad-agent-id', err.message);
    }
    const scoped = { ...auth, agentId };
    const bucket = getBucket(scoped);
    const held = leases.get(req);
    if (!held.has(bucket)) {
      held.add(bucket);
      bucket.requests++;
    }
    return scoped;
  }

  function reapIdle(agents, time) {
    for (const [id, bucket] of agents) {
      if (bucket.requests || bucket.sseClients.size || bucket.pollWaiters.size || bucket.liveRuns.size
        || bucket.pendingForceNewSession.size) continue;
      if (time - bucket.lastUsed >= BUCKET_IDLE_MS && time - bucket.runnerState.lastSeenAt > runnerOnlineWindowMs) {
        agents.delete(id);
      }
    }
  }

  const sweep = setInterval(() => {
    const time = now();
    for (const [id, agents] of accounts) {
      reapIdle(agents, time);
      if (!agents.size) accounts.delete(id);
    }
  }, BUCKET_IDLE_MS);
  sweep.unref();

  function getBucket({ account: { id: accountId }, agentId }) {
    const agents = accounts.get(accountId) ?? new Map();
    let bucket = agents.get(agentId);
    if (!bucket) {
      const time = now();
      reapIdle(agents, time);
      // A burst of temporary IDs must not lock out the legacy default assistant.
      const reserve = agentId !== DEFAULT_ASSISTANT_AGENT_ID && !agents.has(DEFAULT_ASSISTANT_AGENT_ID) ? 1 : 0;
      if (agents.size + reserve >= MAX_ASSISTANT_AGENT_BUCKETS) {
        throw new HttpError(429, 'too-many-agents', '当前账号活跃助手过多，请稍后重试。');
      }
      bucket = {
        accountId,
        requests: 0,
        lastUsed: time,
        runnerState: {
          lastSeenAt: 0,
          routes: null,
          defaultRoute: null,
          quotas: null,
          lastBroadcastKey: '',
        },
        pollWaiters: new Set(),
        sseClients: new Set(),
        liveRuns: new Map(),
        pendingForceNewSession: new Map(),
        pendingPostRollbacks: new Set(),
        previews: new Map(),
        schedulesRevision: 0,
        cacheRevision: 0,
        boardLocks: {
          normal: Promise.resolve(),
          secret: Promise.resolve(),
          sysctx: Promise.resolve(),
        },
        claimLock: Promise.resolve(),
      };
      agents.set(agentId, bucket);
      accounts.set(accountId, agents);
    }
    return bucket;
  }

  function withClaimLock(bucket, fn) {
    const next = bucket.claimLock.then(fn, fn);
    bucket.claimLock = next.catch(() => {});
    return next;
  }

  // Public selectors carry a catalog ID, never CLI flags, model overrides or endpoints.
  const scheduleFields = ['title', 'prompt', 'triggerType', 'tz', 'at', 'cron', 'intervalMinutes', 'status'];
  function checkSelectionFields(body, fields = []) {
    const allowed = new Set(['route', 'agentId', ...fields]);
    if (Object.keys(body).some(key => !allowed.has(key))) {
      throw new HttpError(400, 'bad-parameters', '请求含未知参数；模型和思考强度只能通过路由 ID 选择。');
    }
  }

  function getEffectiveRoutes(bucket) {
    if (bucket.runnerState.routes) {
      return bucket.runnerState.routes;
    }
    return DEFAULT_ASSISTANT_ROUTES.map((r) => ({ ...r }));
  }

  function selectableRoutes(bucket) {
    return getEffectiveRoutes(bucket).filter(r => !isRetiredAssistantRoute(r) && r.available !== false);
  }

  function canSelect(bucket, id) {
    return typeof id === 'string' && selectableRoutes(bucket).some(r => r.id === id.trim());
  }

  function newTurnRoute(bucket, preferred) {
    const routes = selectableRoutes(bucket);
    const next = matchSavedAssistantRoute(routes, preferred.trim()) ?? routes.find(r => r.default) ?? routes[0];
    if (!next) throw new HttpError(409, 'no-route', '运行器没有可用模型。');
    return next.id;
  }

  function scheduleRoute(bucket, saved, selected) {
    // Keep fixed schedules pinned (including a temporarily disabled model: fail closed
    // on the runner). Retired or obsolete choices may use the current preference.
    if (saved && bucket.runnerState.routes === null) return saved;
    const target = saved && matchSavedAssistantRoute(getEffectiveRoutes(bucket), saved);
    return target && !isRetiredAssistantRoute(target) ? target.id : newTurnRoute(bucket, selected);
  }

  function buildRunnerPayload(bucket) {
    const nowMs = now();
    const lastSeenAt = bucket.runnerState.lastSeenAt || 0;
    const online = lastSeenAt > 0 && (nowMs - lastSeenAt) < runnerOnlineWindowMs;
    const activeRunId = [...bucket.liveRuns.values()].find(l => l.kind === 'turn' && !l.bgId)?.runId ?? null;
    return {
      online,
      routesReported: bucket.runnerState.routes !== null,
      lastSeenAt: lastSeenAt > 0 ? lastSeenAt : null,
      quotas: bucket.runnerState.quotas ?? null,
      activeRunId,
      activeRuns: [...bucket.liveRuns.values()].map(({ runId, kind, bgId }) => ({ runId, kind, bgId })),
    };
  }

  function broadcastSse(bucket, eventName, payload) {
    if (bucket.sseClients.size === 0) return;
    const frames = new Map();
    for (const client of [...bucket.sseClients]) {
      const reveal = client.includeSecret;
      if (!reveal && eventName === 'secret_board_updated') continue;
      if (!reveal && (eventName === 'status' || eventName === 'delta')
        && bucket.liveRuns.get(payload.runId)?.secret) continue;
      if (!frames.has(reveal)) {
        let data = payload;
        if (eventName === 'turn_created') {
          const [userMessage, assistantMessage] = projectAssistantMessages([payload.userMessage, payload.assistantMessage], reveal);
          data = { ...payload, userMessage, assistantMessage };
        } else if (eventName === 'complete') {
          data = { ...payload };
          if (payload.message) {
            data.message = projectAssistantMessages([payload.message], reveal)[0];
          }
          if (!reveal) {
            delete data.secretBoard;
            delete data.secretBoardSkipped;
          }
        } else if (eventName === 'messages_secret_changed') {
          data = { ...payload, messages: projectAssistantMessages(payload.messages, reveal) };
        }
        frames.set(reveal, `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
      }
      const frame = frames.get(reveal);
      try {
        if (client.res.destroyed || client.res.writableEnded) {
          client.cleanup();
          continue;
        }
        client.res.write(frame);
      } catch {
        client.cleanup();
      }
    }
  }

  function wakePollWaiters(bucket) {
    if (bucket.pollWaiters.size === 0) return;
    for (const waiter of [...bucket.pollWaiters]) {
      waiter.wake();
    }
  }

  function clearLiveRun(bucket, runId) {
    const live = bucket.liveRuns.get(runId);
    if (live?.cancelFallbackTimer) {
      clearTimeout(live.cancelFallbackTimer);
      live.cancelFallbackTimer = null;
    }
    bucket.liveRuns.delete(runId);
    bucket.pendingForceNewSession.delete(runId);
  }

  async function ensureDefaultAgent(auth) {
    const bucket = getBucket(auth);
    if (bucket.registered) return;
    const store = makeBffHistoryStore(auth);
    const id = DEFAULT_ASSISTANT_AGENT_ID;
    for (let attempt = 0; ; attempt++) {
      const { payload, version, exists } = await store.read(ASSISTANT_AGENTS_KEY);
      if (exists && !Array.isArray(payload?.agents)) {
        throw new VaultUnreadableError('Assistant 注册表格式异常。', 'corrupt');
      }
      const agents = payload?.agents ?? [];
      const registered = agents.some(a => a?.agentId === id);
      if (registered && payload.defaultAgentId) break;
      const updatedAt = new Date(now()).toISOString();
      if (!registered) agents.push({ agentId: id, title: '云端助手', hostKind: 'cloud', createdAt: updatedAt, updatedAt });
      try {
        await store.write(ASSISTANT_AGENTS_KEY, version, {
          version: 1, ...payload, defaultAgentId: payload?.defaultAgentId || id, agents, updatedAt,
        });
        break;
      } catch (err) {
        if (!(err instanceof VaultConflictError) || attempt >= 3) throw err;
      }
    }
    bucket.registered = true;
  }

  async function readSessionSafe(auth) {
    const { agentId } = auth;
    const key = assistantSessionKey(agentId);
    const store = makeBffHistoryStore(auth);
    const nowIso = new Date(now()).toISOString();
    if (agentId === DEFAULT_ASSISTANT_AGENT_ID) await ensureDefaultAgent(auth);
    // Snapshot the queue before the read: an older in-flight GET must not decide
    // whether a later failed POST committed. Never persist rollback IDs in the chat.
    const rollbacks = getBucket(auth).pendingPostRollbacks;
    const pending = [...rollbacks];
    let snap = await store.read(key);
    // Never resurrect the backup after an explicit deletion (non-zero tombstone).
    if (!snap.exists && !snap.version && agentId === DEFAULT_ASSISTANT_AGENT_ID) {
      const legacy = await store.read(ASSISTANT_SESSION_KEY);
      if (legacy.exists) {
        if (!isPlainObject(legacy.payload)) throw new VaultUnreadableError('Assistant 会话文档格式异常。', 'corrupt');
        const session = normalizeAssistantSessionDoc({ ...legacy.payload, agentId }, nowIso);
        try {
          const { version } = await store.write(key, 0, session);
          return { exists: true, version, session };
        } catch (err) {
          if (!(err instanceof VaultConflictError)) throw err;
          snap = await store.read(key);
        }
      }
    }
    if (snap.exists && !isPlainObject(snap.payload)) throw new VaultUnreadableError('Assistant 会话文档格式异常。', 'corrupt');
    const session = snap.exists ? normalizeAssistantSessionDoc({ ...snap.payload, agentId }, nowIso)
      : createEmptyAssistantSession(nowIso, agentId);
    if (pending.length && (!snap.exists || Array.isArray(snap.payload.messages))) {
      const committed = new Set(snap.payload?.messages?.map(m => m?.id));
      try {
        await updateTempAttachmentLocks(auth, pending.filter(ref => !committed.has(ref.messageId)), 'unlock');
        for (const ref of pending) rollbacks.delete(ref);
      } catch { /* keep locked and retry on the next read */ }
    }
    // Internal cleanup metadata stays outside the normalized session (HTTP, SSE, runner).
    const cleanup = await drainRetiredAttachments(auth, snap.payload, snap.version);
    return { exists: snap.exists, session, ...cleanup };
  }

  async function updateSessionWithRetry(auth, mutator, maxAttempts = 4) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const snap = await readSessionSafe(auth);
      const working = structuredClone(snap.session);
      const outcome = await mutator(working);
      if (outcome && outcome.skipWrite) {
        return { version: snap.version, session: working, ...outcome };
      }
      trimHistory(working);
      working.version = 1;
      working.updatedAt = new Date(now()).toISOString();
      // Both explicit clear and the history cap remove messages. Commit only their
      // attachment references with the winning session CAS, never the removed text.
      const kept = new Set(working.messages.map(m => m.id));
      const retired = tempAttachmentRefs(snap.session.messages.filter(m => m.secret && !kept.has(m.id)));
      const pending = [...(snap.pendingAttachmentReleases ?? []), ...retired];
      const payload = pending.length ? { ...working, pendingAttachmentReleases: pending } : working;
      try {
        const store = makeBffHistoryStore(auth);
        const putRes = await store.write(assistantSessionKey(auth.agentId), snap.version, payload);
        const { version } = await drainRetiredAttachments(auth, payload, putRes.version);
        return { version, session: working, ...(outcome || {}) };
      } catch (err) {
        if (err instanceof VaultConflictError && attempt < maxAttempts - 1) {
          continue;
        }
        throw err;
      }
    }
    throw new HttpError(409, 'conflict', 'Assistant 会话并发更新冲突，请重试。');
  }

  function normalizeBoardScope(raw) {
    if (raw === undefined || raw === null || raw === '' || raw === 'normal') return 'normal';
    if (raw === 'secret') return 'secret';
    throw new HttpError(400, 'bad-board-scope', 'scope 必须为 normal 或 secret。');
  }

  function resolveBoardScope(req, body) {
    const queryScope = getRequestSearchParams(req).get('scope');
    const hasBodyScope = body && Object.hasOwn(body, 'scope') && body.scope !== undefined && body.scope !== null && body.scope !== '';
    const hasQueryScope = queryScope !== null && queryScope !== '';
    const normalizedQuery = hasQueryScope ? normalizeBoardScope(queryScope) : null;
    const normalizedBody = hasBodyScope ? normalizeBoardScope(body.scope) : null;
    if (normalizedQuery && normalizedBody && normalizedQuery !== normalizedBody) {
      throw new HttpError(400, 'bad-board-scope', 'scope 参数不一致。');
    }
    return normalizedQuery ?? normalizedBody ?? 'normal';
  }

  function assertSecretBoardAccess(req, body, scope) {
    if (scope !== 'secret') return;
    const includeSecret = getRequestSearchParams(req).get('includeSecret') === '1'
      || Boolean(body && body.includeSecret === true);
    if (!includeSecret) {
      throw new HttpError(403, 'forbidden-secret-board', '请先开启私密模式。');
    }
  }

  function normalizeInternalBoardScope(raw) {
    if (raw === 'sysctx') return 'sysctx';
    return normalizeBoardScope(raw);
  }

  function formatBoardHistoryWho(writer) {
    if (!writer || typeof writer !== 'object') return '未记录';
    const name = typeof writer.name === 'string' && writer.name.trim() ? writer.name.trim() : '';
    const agentId = typeof writer.agentId === 'string' && writer.agentId.trim() ? writer.agentId.trim() : '';
    const kind = typeof writer.kind === 'string' && writer.kind.trim() ? writer.kind.trim() : '';
    if (kind === 'assistant' && agentId) {
      return name ? `${name} (${agentId})` : `助手 (${agentId})`;
    }
    if (kind === 'migration') return '系统迁移';
    if (name && agentId) return `${name} (${agentId})`;
    if (name) return name;
    if (agentId) return agentId;
    if (typeof writer.loginId === 'string' && writer.loginId.trim()) return writer.loginId.trim();
    return kind || '未记录';
  }

  function formatLedgerHistoryEntries(ledger) {
    return [...(ledger?.commits || [])]
      .sort((a, b) => b.version - a.version)
      .map((c) => ({
        version: c.version,
        updatedAt: c.updatedAt ?? null,
        writer: c.writer ?? null,
        who: formatBoardHistoryWho(c.writer),
        summary: c.summary || '历史同步快照',
        deleted: false,
        source: 'ledger',
        ...(c.sourceRef ? { sourceRef: c.sourceRef } : {}),
      }));
  }

  // Vault data keys include .json (and use that exact AAD); ledger item ids do not.
  function boardStore(auth, scope = 'normal') {
    const normalizedScope = normalizeInternalBoardScope(scope);
    const key = normalizedScope === 'secret'
      ? assistantSecretboardKey(auth.agentId)
      : normalizedScope === 'sysctx'
        ? assistantSysctxKey(auth.agentId)
        : assistantShareboardKey(auth.agentId);
    const itemId = key.slice(0, -'.json'.length);
    const store = makeBffHistoryStore(auth);
    return {
      ...store, key, itemId, scope: normalizedScope,
      versions: () => store.versions(key),
      version: (_, n) => store.version(key, n),
    };
  }

  function withBoardLock(auth, fn, scope = 'normal') {
    const normalizedScope = normalizeInternalBoardScope(scope);
    const bucket = getBucket(auth);
    const next = bucket.boardLocks[normalizedScope].then(() => fn(boardStore(auth, normalizedScope)));
    bucket.boardLocks[normalizedScope] = next.catch(() => {});
    return next;
  }

  function publicBoard(doc, version) {
    return { ...doc, content: doc.text, version };
  }

  async function recordBoard(store, board, previous) {
    const result = await recordHistoryWrite(store, {
      itemId: store.itemId, kind: 'doc', newVersion: board.version, payload: board,
      prevVersion: previous?.version, prevPayload: previous?.version ? previous : null,
      updatedAt: Date.parse(board.updatedAt) || now(), writer: board.updatedBy,
      summary: board.lastSummary, sourceRef: board.sourceRef,
    });
    if (!result.ok) throw new HttpError(503, 'board-history-failed', '态势板已保存，历史记录同步失败，请刷新重试。');
    return result.ledger;
  }

  async function boardLedger(store, board, { readOnly = false } = {}) {
    const snap = await store.read(historyKey(store.itemId));
    const ledger = normalizeLedger(snap.payload, store.itemId, 'doc');
    // Recover a head written before an interrupted companion write, including external clients.
    if (board.version && !ledger.commits.some(c => c.version === board.version)) {
      if (readOnly) {
        return appendCommitToLedger(ledger, {
          version: board.version, payload: board, updatedAt: Date.parse(board.updatedAt),
          writer: board.updatedBy, summary: board.lastSummary, sourceRef: board.sourceRef,
        });
      }
      return recordBoard(store, board);
    }
    return ledger;
  }

  async function loadBoard(auth, store) {
    const nowIso = new Date(now()).toISOString();
    let snap = await store.read(store.key);
    // Legacy assistant_board.json migrates ONLY to the normal shareboard, never to secretboard.
    if (store.scope === 'normal' && !snap.exists && !snap.version && auth.agentId === DEFAULT_ASSISTANT_AGENT_ID) {
      const old = await store.read(ASSISTANT_BOARD_KEY);
      if (old.exists) {
        if (typeof old.payload?.content !== 'string' && typeof old.payload?.text !== 'string') {
          throw new VaultUnreadableError('旧态势板文档格式异常。', 'corrupt');
        }
        const payload = {
          ...normalizeTrackedBoardDoc(old.payload, nowIso),
          updatedBy: { kind: 'migration' }, lastSummary: '迁移旧态势板',
        };
        try {
          const { version } = await store.write(store.key, 0, payload);
          snap = { exists: true, version, payload };
        } catch (err) {
          if (!(err instanceof VaultConflictError)) throw err;
          snap = await store.read(store.key);
        }
      }
    }
    if (snap.exists && typeof snap.payload?.text !== 'string' && typeof snap.payload?.content !== 'string') {
      throw new VaultUnreadableError(
        store.scope === 'secret'
          ? 'Assistant 私密态势板文档格式异常。'
          : store.scope === 'sysctx'
            ? 'Assistant 私有设定文档格式异常。'
            : 'Assistant 态势板文档格式异常。',
        'corrupt',
      );
    }
    const board = publicBoard(normalizeTrackedBoardDoc(snap.payload, nowIso), snap.version);
    // A crash between these independent CAS writes must not turn migration into an external edit.
    if (store.scope === 'normal' && board.version === 1 && board.updatedBy?.kind === 'migration' && !getBucket(auth).migrationAligned) {
      await boardLedger(store, board);
      await updateSessionWithRetry(auth, session => {
        if (session.lastSeenBoardVersion >= board.version) return { skipWrite: true };
        session.lastSeenBoardVersion = board.version;
      });
      getBucket(auth).migrationAligned = true;
    }
    return board;
  }

  function readBoardSafe(auth, scope = 'normal') {
    return withBoardLock(auth, store => loadBoard(auth, store), scope);
  }

  function updateBoardWithRetry(auth, { scope = 'normal', text, summary, ifVersion, writer, sourceRef, restoreVersion }) {
    return withBoardLock(auth, async store => {
      for (let attempt = 0; ; attempt++) {
        const prev = await loadBoard(auth, store);
        if (ifVersion !== undefined && ifVersion !== prev.version) {
          throw new HttpError(409, 'board-conflict', '态势板已更新，请刷新后再编辑。');
        }
        if (restoreVersion !== undefined) {
          const rec = reconstructVersion(await boardLedger(store, prev), restoreVersion);
          if (!rec) throw new HttpError(404, 'no-version', '没有这个态势板版本。');
          text = rec.payload.text; // exact restore, even for >4k legacy snapshots
        }
        const doc = {
          text, updatedAt: new Date(now()).toISOString(), updatedBy: writer,
          lastSummary: generateChangeSummary('doc', prev.version ? prev : null, { text }, { explicitSummary: summary }),
          ...(sourceRef ? { sourceRef } : {}),
        };
        let saved;
        try {
          saved = await store.write(store.key, prev.version, doc);
        } catch (err) {
          if (!(err instanceof VaultConflictError)) throw err;
          if (ifVersion !== undefined || attempt >= 3) throw new HttpError(409, 'board-conflict', '态势板写入冲突。');
          continue;
        }
        const board = publicBoard(doc, saved.version);
        await recordBoard(store, board, prev);
        return board;
      }
    }, scope);
  }

  async function buildBoardExternalChanges(store, board, fromVersion) {
    const toVersion = board.version;
    if (toVersion <= fromVersion) return null;
    const ledger = await boardLedger(store, board);
    const commits = [];
    let base = fromVersion;
    let text = reconstructVersion(ledger, base)?.payload.text ?? '';
    for (const c of ledger.commits) {
      if (c.version <= fromVersion || c.version > toVersion) continue;
      const rec = reconstructVersion(ledger, c.version);
      if (!rec) continue;
      const diff = computeDocDiff(text, rec.payload.text, { fromVersion: base, toVersion: c.version }).unified;
      commits.push({ version: c.version, createdAt: c.updatedAt, writer: c.writer, summary: c.summary, diff });
      base = c.version;
      text = rec.payload.text;
    }
    return { fromVersion, toVersion, commits, latestText: board.text };
  }

  async function jobBoard(auth, bucket, session, { includeSecret = false, includeSysctx = false } = {}) {
    const fields = await withBoardLock(auth, async store => {
      const board = await loadBoard(auth, store);
      if (bucket.migrationAligned) session.lastSeenBoardVersion = Math.max(1, session.lastSeenBoardVersion);
      const fromVersion = session.lastSeenBoardVersion;
      const changes = await buildBoardExternalChanges(store, board, fromVersion);
      const result = { agentId: auth.agentId, board };
      if (changes) result.boardExternalChanges = changes;
      return result;
    }, 'normal');

    if (includeSysctx) {
      const sysctxFields = await withBoardLock(auth, async store => {
        const sysctx = await loadBoard(auth, store);
        const fromVersion = Number(session.lastSeenSysctxVersion) || 0;
        const changes = await buildBoardExternalChanges(store, sysctx, fromVersion);
        const result = { sysctx };
        if (changes) result.sysctxExternalChanges = changes;
        return result;
      }, 'sysctx');
      Object.assign(fields, sysctxFields);
    }

    if (includeSecret) {
      const secretFields = await withBoardLock(auth, async store => {
        const secretBoard = await loadBoard(auth, store);
        const fromVersion = Number(session.lastSeenSecretBoardVersion) || 0;
        const changes = await buildBoardExternalChanges(store, secretBoard, fromVersion);
        const result = { secretBoard };
        if (changes) result.secretBoardExternalChanges = changes;
        return result;
      }, 'secret');
      Object.assign(fields, secretFields);
    }

    return fields;
  }

  function schedulesKey({ agentId }) {
    return agentId === DEFAULT_ASSISTANT_AGENT_ID ? ASSISTANT_SCHEDULES_KEY : `assistant_schedules_${agentId}.json`;
  }

  async function readSchedulesSafe(auth) {
    const nowIso = new Date(now()).toISOString();
    const raw = await vault.get(auth.accessToken, schedulesKey(auth));
    if (raw.data == null) {
      return { exists: false, version: raw.version, doc: createEmptyAssistantSchedules(nowIso) };
    }
    const decrypted = vault.unsealPayload(raw.data, cryptCtx(auth, schedulesKey(auth)));
    if (!isPlainObject(decrypted)) {
      throw new VaultUnreadableError('计划任务文档格式异常。', 'corrupt');
    }
    return { exists: true, version: raw.version, doc: normalizeAssistantScheduleDoc(decrypted, nowIso) };
  }

  async function updateSchedulesWithRetry(auth, mutator, maxAttempts = 4) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const snap = await readSchedulesSafe(auth);
      const working = structuredClone(snap.doc);
      const outcome = mutator(working);
      if (outcome && outcome.skipWrite) {
        return { version: snap.version, doc: working, ...outcome };
      }
      working.version = 1;
      working.updatedAt = new Date(now()).toISOString();
      const sealed = vault.sealPayload(working, cryptCtx(auth, schedulesKey(auth)));
      try {
        const putRes = await vault.put(auth.accessToken, schedulesKey(auth), snap.version, sealed);
        return { version: putRes.version, doc: working, ...(outcome || {}) };
      } catch (err) {
        if (err instanceof VaultConflictError && attempt < maxAttempts - 1) {
          continue;
        }
        throw err;
      }
    }
    throw new HttpError(409, 'conflict', '计划任务并发更新冲突，请重试。');
  }

  function generateScheduleId(existingIds) {
    for (let i = 0; i < 16; i++) {
      const candidate = `sched_${randomBytes(6).toString('hex')}`;
      if (!existingIds.has(candidate)) return candidate;
    }
    return `sched_${randomBytes(8).toString('hex')}`;
  }

  function decodeScheduleIdParam(rawSegment) {
    let decoded;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      throw new HttpError(400, 'bad-schedule-id', '计划任务标识编码不合法。');
    }
    if (!isValidScheduleId(decoded)) {
      throw new HttpError(400, 'bad-schedule-id', '计划任务 ID 格式不合法（应以 sched_ 开头）。');
    }
    return decoded;
  }

  function validateScheduleTriggerInput({ triggerType, at, cron, intervalMinutes, tz }, fromMs) {
    if (!isAssistantScheduleTriggerType(triggerType)) {
      throw new HttpError(400, 'bad-trigger-type', 'triggerType 必须为 once、cron 或 interval。');
    }
    if (!isValidIanaTimeZone(tz)) {
      throw new HttpError(400, 'bad-tz', `无效的 IANA 时区：${String(tz)}`);
    }

    let cleanAt = null;
    let cleanCron = null;
    let cleanInterval = null;

    if (triggerType === 'once') {
      if (typeof at !== 'string' || !at.trim()) {
        throw new HttpError(400, 'bad-at', '一次性计划任务必须提供 at 时间。');
      }
      cleanAt = at.trim();
    } else if (triggerType === 'cron') {
      if (typeof cron !== 'string' || !cron.trim()) {
        throw new HttpError(400, 'bad-cron', 'Cron 计划任务必须提供 5 段 cron 表达式。');
      }
      cleanCron = cron.trim().replace(/\s+/g, ' ');
      if (!parseCronExpression(cleanCron)) {
        throw new HttpError(400, 'bad-cron', `无效的 5 段 Cron 表达式：${cleanCron}`);
      }
    } else {
      const mins = Number(intervalMinutes);
      if (!Number.isInteger(mins) || mins < 1 || mins > MAX_SCHEDULE_INTERVAL_MINUTES) {
        throw new HttpError(400, 'bad-interval', `intervalMinutes 必须为 1..${MAX_SCHEDULE_INTERVAL_MINUTES} 的整数。`);
      }
      cleanInterval = mins;
    }

    const nextRunAt = computeNextScheduleRunAt(
      { triggerType, at: cleanAt, cron: cleanCron, intervalMinutes: cleanInterval, tz },
      fromMs,
    );
    if (!nextRunAt) {
      throw new HttpError(400, 'bad-schedule-time', '无法根据当前触发规则计算下次执行时间，请检查输入。');
    }

    return {
      at: cleanAt,
      cron: cleanCron,
      intervalMinutes: cleanInterval,
      nextRunAt,
    };
  }

  function notifySchedulesChanged(bucket, doc, { wakeRunner = true } = {}) {
    bucket.schedulesRevision += 1;
    broadcastSse(bucket, 'schedules_updated', {
      schedules: doc.items,
      updatedAt: doc.updatedAt,
    });
    if (wakeRunner) {
      wakePollWaiters(bucket);
    }
  }

  async function readActiveSchedulesForRunner(auth) {
    const snap = await readSchedulesSafe(auth);
    return snap.doc.items.filter((item) => item.status === 'active');
  }

  function buildScheduleLastResultSummary(status, content, streamedText, errorText) {
    if (status === 'done') {
      const text = typeof content === 'string' && content.trim()
        ? content
        : (typeof streamedText === 'string' ? streamedText : '');
      const compact = text.replace(/\s+/g, ' ').trim();
      return (compact || '执行完成').slice(0, MAX_SCHEDULE_LAST_RESULT_CHARS);
    }
    if (status === 'canceled') {
      return '已取消';
    }
    const err = errorText != null ? String(errorText).replace(/\s+/g, ' ').trim() : '';
    return (err || '执行失败').slice(0, MAX_SCHEDULE_LAST_RESULT_CHARS);
  }

  async function finalizeTimedOutCancellations(auth, bucket) {
    const nowMs = now();
    const expiredRuns = [];
    for (const live of bucket.liveRuns.values()) {
      if (live.cancelRequested && live.cancelAt && (nowMs - live.cancelAt) >= cancelFallbackMs) {
        expiredRuns.push(live);
      }
    }
    for (const live of expiredRuns) {
      await finalizeCanceledLiveRun(auth, bucket, live);
    }
  }

  async function finalizeCanceledLiveRun(auth, bucket, live) {
    if (!bucket.liveRuns.has(live.runId)) return;
    if (live.bgId) return completeBackground(auth, bucket, live, { status: 'canceled' });
    const updated = await updateSessionWithRetry(auth, (session) => {
      const msg = session.messages.find(
        (m) => m.role === 'assistant' && m.runId === live.runId,
      );
      if (!msg || (msg.status !== 'pending' && msg.status !== 'running')) {
        return { skipWrite: true, updatedMessage: msg ?? null };
      }
      if (live.streamedText && !msg.content) {
        msg.content = live.streamedText;
      } else if (live.streamedText && live.streamedText.length > msg.content.length) {
        msg.content = live.streamedText;
      }
      msg.status = 'canceled';
      msg.statusDetail = '';
      msg.completedAt = new Date(now()).toISOString();
      if (session.wakeInput?.runId === live.runId) delete session.wakeInput;
      return { updatedMessage: { ...msg }, ...settle(session, msg.completedAt) };
    });
    clearLiveRun(bucket, live.runId);
    if (updated.updatedMessage) {
      publishPool(bucket, updated);
      broadcastSse(bucket, 'complete', {
        runId: live.runId,
        kind: 'turn',
        status: 'canceled',
        message: updated.updatedMessage,
        compactSummary: updated.session.compactSummary,
        compactCursor: updated.session.compactCursor,
        board: null,
      });
    }
  }

  function mergeLiveToolCalls(existing, incoming) {
    const merged = Array.isArray(existing) ? existing.map((t) => ({ ...t })) : [];
    const byId = new Map();
    for (let i = 0; i < merged.length; i += 1) {
      if (merged[i]?.id) byId.set(merged[i].id, i);
    }
    const items = normalizeAssistantToolCalls(incoming);
    for (const item of items) {
      if (item.id && byId.has(item.id)) {
        const idx = byId.get(item.id);
        merged[idx] = { ...merged[idx], ...item };
      } else {
        if (item.id) byId.set(item.id, merged.length);
        merged.push(item);
      }
    }
    return normalizeAssistantToolCalls(merged);
  }

  function overlayLiveRunsOnSession(session, bucket, includeSecret) {
    const cloned = includeSecret ? { ...session, messages: projectAssistantMessages(session.messages, true) }
      : projectSessionForRunner(session);
    cloned.activeBackgrounds = session.activeBackgrounds.map(b => backgroundView(b, bucket.liveRuns.get(b.runId)));
    cloned.pendingContextSync = session.pendingContextSync;
    cloned.handoffInbox = session.handoffInbox.map(h => ({ fromBgId: h.fromBgId, summary: '', createdAt: h.createdAt }));
    for (const msg of cloned.messages) {
      if (msg.role !== 'assistant') continue;
      const live = bucket.liveRuns.get(msg.runId);
      if (!live || (!includeSecret && (msg.secret || live.secret))) continue;
      if (msg.status === 'pending' || msg.status === 'running') {
        msg.status = 'running';
        if (live.streamedText) {
          msg.content = live.streamedText;
        }
        if (live.statusDetail) {
          msg.statusDetail = live.statusDetail;
        }
        if (live.route) {
          msg.route = live.route;
          msg.routeSource = live.routeSource;
        }
        if (live.routeLabel) {
          msg.routeLabel = live.routeLabel;
        }
        if (Array.isArray(live.toolCalls) && live.toolCalls.length > 0) {
          msg.toolCalls = live.toolCalls;
        }
      }
    }
    return cloned;
  }

  // Effects only after successful CAS; never send inbox payloads or CLI handles to SSE.
  function publishPool(bucket, result) {
    const { session, wake, delivered = [] } = result;
    for (const message of delivered) {
      broadcastSse(bucket, 'complete', { runId: message.runId, kind: 'turn', status: message.status,
        message, compactSummary: session.compactSummary, compactCursor: session.compactCursor, board: null });
    }
    if (wake) broadcastSse(bucket, 'interact_wake', { assistantMessage: wake });
    broadcastSse(bucket, 'backgrounds_changed', {
      interactEpoch: session.interactEpoch,
      activeBackgrounds: session.activeBackgrounds.map(b => backgroundView(b, bucket.liveRuns.get(b.runId))),
      inboxCount: session.handoffInbox.length, compactSnapshotMsgId: session.compactSnapshotMsgId,
    });
    invalidateCache(bucket);
  }

  function canClaim(task, bucket, nowMs) {
    if (!task) return false;
    if (task.status === 'pending') return true;
    const live = bucket.liveRuns.get(task.runId);
    const last = live?.lastEventAt || Date.parse(task.claimedAt || task.createdAt);
    return !live?.cancelRequested && nowMs - last > orphanClaimTimeoutMs;
  }

  function startBackground(bucket, outcome, nowMs) {
    const { session, bg, fields, schedules } = outcome;
    const { kind, bgId, runId, route, messageId: assistantMessageId } = bg;
    clearLiveRun(bucket, runId);
    const live = { kind, runId, bgId, assistantMessageId, route, catalog: getEffectiveRoutes(bucket), pageIds: new Set(bg.pageIds),
      claimedAt: nowMs, lastEventAt: nowMs, streamedText: '', toolCalls: [], inPlace: bg.inPlace,
      interrupt: bg.interrupt, grant: newId('grant') };
    bucket.liveRuns.set(runId, live);
    if (kind === 'compact') {
      broadcastSse(bucket, 'status', { runId, kind, status: 'running', statusDetail: '正在压缩上下文…' });
      return { job: { kind, runId, bgId, runGrant: live.grant, snapshotMsgId: bg.snapshotMsgId,
        session: compactContext(session, bg), ...fields }, schedules };
    }
    const doc = createEmptyAssistantSession(session.updatedAt, session.agentId);
    if (bg.cliSession && (!bg.cliSession.route || bg.cliSession.route === route)) doc.cliSessions[route] = bg.cliSession;
    const job = { ...fields, kind, runId, route, bgId, assistantMessageId, subdir: bg.subdir,
      session: doc, runGrant: live.grant, userMessage: { content: bg.step || bg.instruction },
      originalTask: bg.instruction, previousOutput: bg.previousOutput, pageIds: bg.pageIds };
    publishPool(bucket, outcome);
    return { job, schedules };
  }

  async function tryClaimJob(auth, bucket, runnerInfo) {
    return withClaimLock(bucket, async () => {
      await finalizeTimedOutCancellations(auth, bucket);
      const nowMs = now();
      const nowIso = new Date(nowMs).toISOString();
      const routes = getEffectiveRoutes(bucket);

      // 1. 优先从当前助手的 Vault 分片 发现待执行（pending）或孤儿（running > 90s 无心跳）对话任务
      const sessionOutcome = await updateSessionWithRetry(auth, async (session) => {
        // Claims live in Vault. A stale response cannot complete a newly regenerated or
        // unlocked target, even if it is subsequently locked again.
        const active = new Set(session.messages.filter(m => m.status === 'pending' || m.status === 'running').map(m => m.runId));
        const pending = session.messages.filter(m => m.secret && m.desensitizeStatus === 'pending' && !active.has(m.runId));
        if (pending.length) {
          if (auth.keyTier !== 'internal') throw new HttpError(403, 'forbidden-tier', '保密任务须由内部 Runner 处理。');
          if (pending.some(m => m.desensitizeClaim && nowMs - m.desensitizeClaim.at < orphanClaimTimeoutMs)) {
            return { skipWrite: true, waiting: true };
          }
          const targetRunId = pending[0].runId;
          const targets = pending.filter(m => m.runId === targetRunId);
          const runId = `desens_${randomBytes(8).toString('hex')}`;
          for (const m of targets) m.desensitizeClaim = { id: runId, at: nowMs };
          // Deliberately exclude assistant text, attachments, schedules, board, history and CLI IDs.
          const user = session.messages.find(m => m.runId === targetRunId && m.role === 'user');
          return { desensitize: { kind: 'desensitize', agentId: auth.agentId, runId, targetRunId,
            route: DEFAULT_ASSISTANT_ROUTE, topics: ASSISTANT_TOPICS, targetIds: targets.map(m => m.id),
            targetMessages: user ? [{ id: user.id, role: 'user', content: user.content }] : [] } };
        }
        // A mailbox producer may write while the BFF is offline. Claim its
        // wake in the same CAS as the pending -> running transition.
        const inbox = !foreground(session) && session.handoffInbox.length ? settle(session, nowIso) : null;
        const candidate = foreground(session);
        if (inbox && !candidate) return inbox;
        if (!canClaim(candidate, bucket, nowMs)) {
          // A serial pre-P5 runner must not be tied up by speculative work.
          const serial = runnerInfo?.activeRunId !== undefined && !runnerInfo.concurrent;
          const task = workers(session).find(b => canClaim(b, bucket, nowMs))
            || (serial && !session.needsRecompact ? compact(session) : planCompact(session, nowIso));
          if (!canClaim(task, bucket, nowMs)) return { skipWrite: true };
          const fields = await jobBoard(auth, bucket, session);
          const schedules = await readActiveSchedulesForRunner(auth);
          task.claimedAt = nowIso;
          task.status = 'running';
          return { bg: task, fields, schedules };
        }
        promote(session);
        // Prepare all fallible job inputs before persisting the claim. On CAS retry
        // recompute from the winning session (including any migration watermark).
        const userMsg = session.messages.find(
          (u) => u.role === 'user' && u.runId === candidate.runId,
        );
        const isSecret = Boolean(userMsg?.secret || candidate.secret);
        if (isSecret) {
          if (auth.keyTier !== 'internal') throw new HttpError(403, 'forbidden-tier', '私密任务须由内部 Runner 处理。');
          session.cliSessions = {};
        }
        // Confidential storage/output is independent of the privilege to read
        // previous secrets. A one-shot job gets its own input via userMessage
        // and an ordinary history projection (including on retry/restart).
        const oneShot = isSecret && Boolean(candidate.oneShot || userMsg?.oneShot);
        const fields = await jobBoard(auth, bucket, session, { includeSecret: isSecret && !oneShot, includeSysctx: true });
        const schedules = await readActiveSchedulesForRunner(auth);
        candidate.status = 'running';
        candidate.claimedAt = nowIso;
        if (!candidate.statusDetail || candidate.statusDetail === '等待 Runner 接单…') {
          candidate.statusDetail = `正在通过 ${candidate.routeLabel || getAssistantRouteLabel(candidate.route, routes)} 思考…`;
        }
        const claimedTurn = {
          runId: candidate.runId,
          assistantMessageId: candidate.id,
          route: candidate.route || session.selectedRoute || DEFAULT_ASSISTANT_ROUTE,
          routeLabel: candidate.routeLabel || getAssistantRouteLabel(candidate.route, routes),
          statusDetail: candidate.statusDetail,
          triggerSource: candidate.triggerSource || userMsg?.triggerSource || undefined,
          scheduleId: candidate.scheduleId || userMsg?.scheduleId || null,
          scheduleTitle: candidate.scheduleTitle || userMsg?.scheduleTitle || null,
          secret: isSecret,
          oneShot,
          userMessage: userInput(session, candidate.runId),
        };
        return { claimedTurn, fields, schedules, ...inbox };
      });

      bucket.activeCliSessions = Object.entries(sessionOutcome.session.cliSessions).map(
        ([route, state]) => ({ route, sessionId: state.sessionId }),
      );
      for (const bg of workers(sessionOutcome.session)) {
        if (bg.cliSession) bucket.activeCliSessions.push({ route: bg.route, sessionId: bg.cliSession.sessionId });
      }
      if (sessionOutcome.delivered) publishPool(bucket, sessionOutcome);
      if (sessionOutcome.bg) return startBackground(bucket, sessionOutcome, nowMs);
      if (sessionOutcome.waiting) return null;
      if (sessionOutcome.desensitize) return { job: sessionOutcome.desensitize };
      const { claimedTurn } = sessionOutcome;
      if (claimedTurn) {
        const forceNewSession = claimedTurn.secret || Boolean(bucket.pendingForceNewSession.get(claimedTurn.runId));
        clearLiveRun(bucket, claimedTurn.runId);
        bucket.liveRuns.set(claimedTurn.runId, {
          boardVersion: sessionOutcome.fields.board.version,
          ...(sessionOutcome.fields.sysctx ? { sysctxVersion: sessionOutcome.fields.sysctx.version } : {}),
          ...(claimedTurn.secret && !claimedTurn.oneShot && sessionOutcome.fields.secretBoard
            ? { secretBoardVersion: sessionOutcome.fields.secretBoard.version }
            : {}),
          runId: claimedTurn.runId,
          kind: 'turn',
          legacy: runnerInfo?.activeRunId !== undefined && !runnerInfo?.concurrent,
          grant: newId('grant'),
          synced: sessionOutcome.session.pendingContextSync,
          pageIds: new Set(),
          assistantMessageId: claimedTurn.assistantMessageId,
          route: claimedTurn.route,
          routeLabel: claimedTurn.routeLabel,
          catalog: routes,
          routeSource: routeSource(routes, claimedTurn.route),
          scheduleId: claimedTurn.scheduleId,
          scheduleTitle: claimedTurn.scheduleTitle,
          secret: Boolean(claimedTurn.secret),
          oneShot: claimedTurn.oneShot,
          // Only the runner staging this live turn may read its locked file chunks.
          attachmentGrant: claimedTurn.secret && claimedTurn.userMessage.attachments?.length
            ? randomBytes(32).toString('hex') : null,
          fileIds: new Set(claimedTurn.userMessage.attachments?.map(a => a.fileId)),
          forceNewSession,
          claimedAt: nowMs,
          lastEventAt: nowMs,
          streamedText: '',
          statusDetail: claimedTurn.statusDetail,
          toolCalls: [],
          cancelRequested: false,
          cancelAt: null,
          cancelFallbackTimer: null,
        });

        broadcastSse(bucket, 'status', {
          runId: claimedTurn.runId,
          kind: 'turn',
          assistantMessageId: claimedTurn.assistantMessageId,
          type: 'status',
          status: 'running',
          statusDetail: claimedTurn.statusDetail,
          detail: claimedTurn.statusDetail,
          route: claimedTurn.route,
          routeLabel: claimedTurn.routeLabel,
          routeSource: routeSource(routes, claimedTurn.route),
        });

        const job = {
          kind: 'turn',
          runId: claimedTurn.runId,
          assistantMessageId: claimedTurn.assistantMessageId,
          route: claimedTurn.route,
          forceNewSession,
          ...(claimedTurn.triggerSource ? { triggerSource: claimedTurn.triggerSource } : {}),
          ...(claimedTurn.scheduleId ? { scheduleId: claimedTurn.scheduleId } : {}),
          ...(claimedTurn.scheduleTitle ? { scheduleTitle: claimedTurn.scheduleTitle } : {}),
          secret: claimedTurn.secret,
          ...(claimedTurn.secret ? { attachmentGrant: bucket.liveRuns.get(claimedTurn.runId).attachmentGrant } : {}),
          userMessage: claimedTurn.userMessage,
          session: interactContext(sessionOutcome.session, bucket, { includeSecret: claimedTurn.secret && !claimedTurn.oneShot }),
          interactEpoch: sessionOutcome.session.interactEpoch,
          runGrant: bucket.liveRuns.get(claimedTurn.runId).grant,
          ...sessionOutcome.fields,
        };
        return { job, schedules: sessionOutcome.schedules };
      }

      return null;
    });
  }

  async function readOptionalJsonBody(req, maxBytes = 256 * 1024) {
    const contentLength = req.headers['content-length'];
    if (contentLength === '0') return {};
    try {
      return await readJsonBodyWithLimit(req, maxBytes);
    } catch (err) {
      if (err instanceof HttpError && err.code === 'bad-json' && err.message === '请求体不能为空。') {
        return {};
      }
      throw err;
    }
  }

  // ===================== Runner 桥接接口（Bearer mcpk_...） =====================

  async function handleRunnerPoll(req, res) {
    const body = await readOptionalJsonBody(req, 512 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }

    let timeoutMs = DEFAULT_POLL_TIMEOUT_MS;
    if (body.timeoutMs !== undefined && body.timeoutMs !== null) {
      const n = Number(body.timeoutMs);
      if (!Number.isFinite(n)) {
        throw new HttpError(400, 'bad-timeout', 'timeoutMs 必须是数字。');
      }
      timeoutMs = Math.max(0, Math.min(MAX_POLL_TIMEOUT_MS, Math.floor(n)));
    }

    const runnerInfo = isPlainObject(body.runnerInfo) ? body.runnerInfo : null;

    let abortDisconnect = false;
    const onDisconnect = () => {
      abortDisconnect = true;
    };
    req.once('aborted', onDisconnect);
    res.once('close', onDisconnect);

    try {
      const result = await withMcpVaultAuth(req, async (baseAuth) => {
        const auth = scopedAuth(baseAuth, req, body);
        const bucket = getBucket(auth);
        const nowMs = now();
        bucket.runnerState.lastSeenAt = nowMs;

        if (runnerInfo) {
          const sanitizedRoutes = sanitizeRunnerRoutes(runnerInfo.routes);
          if (sanitizedRoutes) {
            bucket.runnerState.routes = sanitizedRoutes;
          }
          if (typeof runnerInfo.defaultRoute === 'string' && runnerInfo.defaultRoute.trim()) {
            bucket.runnerState.defaultRoute = runnerInfo.defaultRoute.trim();
          }
          if (runnerInfo.quotas !== undefined) {
            bucket.runnerState.quotas = isPlainObject(runnerInfo.quotas) ? runnerInfo.quotas : null;
          }
        }

        const runnerPayload = buildRunnerPayload(bucket);
        const effectiveRoutes = getEffectiveRoutes(bucket);
        const broadcastKey = JSON.stringify({
          online: runnerPayload.online,
          quotas: runnerPayload.quotas,
          activeRuns: runnerPayload.activeRuns,
          reportedRoutes: bucket.runnerState.routes,
        });
        if (broadcastKey !== bucket.runnerState.lastBroadcastKey) {
          bucket.runnerState.lastBroadcastKey = broadcastKey;
          broadcastSse(bucket, 'runner_status', {
            runner: runnerPayload,
            routes: effectiveRoutes,
          });
        }

        const initialSchedulesRev = bucket.schedulesRevision;
        const cacheRevision = bucket.cacheRevision;
        const cache = () => runnerInfo?.cacheLedger === true ? {
          cacheSync: { agentId: auth.agentId, active: bucket.activeCliSessions || [] },
        } : {};
        const immediateJob = await tryClaimJob(auth, bucket, runnerInfo);
        if (immediateJob) return { ok: true, ...immediateJob, ...cache() };

        if (timeoutMs <= 0 || abortDisconnect || closed) {
          const schedules = await readActiveSchedulesForRunner(auth);
          return { ok: true, job: null, schedules, ...cache() };
        }

        const deadline = now() + timeoutMs;
        while (!abortDisconnect && !closed) {
          const remaining = deadline - now();
          if (remaining <= 0) break;

          const reason = await new Promise((resolve) => {
            let settled = false;
            const finish = (why) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              bucket.pollWaiters.delete(waiter);
              req.off('aborted', onAbort);
              res.off('close', onAbort);
              resolve(why);
            };
            const onAbort = () => finish('disconnect');
            const timer = setTimeout(() => finish('timeout'), remaining);
            const waiter = {
              wake: () => finish('wake'),
              close: () => finish('close'),
            };
            bucket.pollWaiters.add(waiter);
            req.once('aborted', onAbort);
            res.once('close', onAbort);
          });

          if (reason !== 'wake' || abortDisconnect || closed) {
            break;
          }

          bucket.runnerState.lastSeenAt = now();
          const wokenJob = await tryClaimJob(auth, bucket, runnerInfo);
          if (wokenJob) return { ok: true, ...wokenJob, ...cache() };
          if (bucket.schedulesRevision !== initialSchedulesRev || cacheRevision !== bucket.cacheRevision) {
            const schedules = await readActiveSchedulesForRunner(auth);
            return { ok: true, job: null, schedules, ...cache() };
          }
        }

        const schedules = await readActiveSchedulesForRunner(auth);
        return { ok: true, job: null, schedules, ...cache() };
      });

      if (abortDisconnect || res.destroyed || res.writableEnded) {
        return;
      }
      sendJson(res, 200, result);
    } finally {
      req.off('aborted', onDisconnect);
      res.off('close', onDisconnect);
    }
  }

  async function handleRunnerEvent(req, res) {
    const body = await readJsonBodyWithLimit(req, 512 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }
    const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
    const type = typeof body.type === 'string' ? body.type.trim() : '';
    if (!runId) {
      throw new HttpError(400, 'bad-run-id', 'runId 必须是非空字符串。');
    }
    if (!VALID_EVENT_TYPES.has(type)) {
      throw new HttpError(400, 'bad-event-type', 'type 必须为 status、delta、tool 或 ping。');
    }

    const result = await withMcpVaultAuth(req, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req, body);
      const bucket = getBucket(auth);
      const nowMs = now();
      bucket.runnerState.lastSeenAt = nowMs;

      return withClaimLock(bucket, () => {
        const live = bucket.liveRuns.get(runId);
        if (live && body.runGrant && live.grant !== body.runGrant) return { ok: true, cancelRequested: true };
        if (live) {
          live.lastEventAt = nowMs;
          if (typeof body.routeUsed === 'string' && body.routeUsed.trim()) {
            live.route = body.routeUsed.trim();
            live.routeReported = true;
            live.routeSource = routeSource(live.catalog, live.route);
            live.routeLabel = typeof body.routeLabel === 'string' && body.routeLabel.trim()
              ? body.routeLabel.trim()
              : getAssistantRouteLabel(live.route, live.catalog);
          } else if (typeof body.routeLabel === 'string' && body.routeLabel.trim()) {
            live.routeLabel = body.routeLabel.trim();
          }

          if (type === 'delta' && typeof body.text === 'string' && body.text.length > 0) {
            if (live.streamedText.length < MAX_STREAMED_TEXT_CHARS) {
              const room = MAX_STREAMED_TEXT_CHARS - live.streamedText.length;
              live.streamedText += body.text.slice(0, room);
            }
            if (!live.bgId || live.inPlace) broadcastSse(bucket, 'delta', {
              runId,
              assistantMessageId: live.assistantMessageId,
              delta: body.text,
              content: live.streamedText,
              route: live.route,
              routeLabel: live.routeLabel,
              routeSource: live.routeSource,
            });
            if (live.bgId && nowMs - (live.lastProgressAt || 0) >= 250) {
              live.lastProgressAt = nowMs;
              broadcastSse(bucket, 'background_progress', {
                bgId: live.bgId,
                runId,
                toolSteps: live.toolCalls.length,
                detail: live.statusDetail || '',
                preview: live.streamedText.slice(-160),
              });
            }
          } else if (type === 'status' || type === 'tool') {
            const detail = typeof body.detail === 'string'
              ? body.detail
              : (typeof body.text === 'string' ? body.text : '');
            live.statusDetail = detail;
            if (type === 'tool') {
              live.usedTool = true;
              const incomingTools = Array.isArray(body.toolCalls)
                ? body.toolCalls
                : (isPlainObject(body.toolCall) ? [body.toolCall] : null);
              if (incomingTools) {
                live.toolCalls = mergeLiveToolCalls(live.toolCalls, incomingTools);
              }
            }
            if (live.bgId) {
              live.lastProgressAt = nowMs;
              broadcastSse(bucket, 'background_progress', { bgId: live.bgId, runId,
                toolSteps: live.toolCalls.length, detail,
                ...(live.streamedText ? { preview: live.streamedText.slice(-160) } : {}) });
            }
            if (!live.bgId || live.inPlace) broadcastSse(bucket, 'status', {
              runId,
              kind: live.kind,
              assistantMessageId: live.assistantMessageId,
              type,
              status: 'running',
              statusDetail: detail,
              detail,
              route: live.route,
              routeLabel: live.routeLabel,
              routeSource: live.routeSource,
              ...(Array.isArray(live.toolCalls) && live.toolCalls.length > 0 ? { toolCalls: live.toolCalls } : {}),
            });
          }
        }

        return {
          ok: true,
          cancelRequested: live ? Boolean(live.cancelRequested || live.interrupt) : !runId.startsWith('desens_'),
          ...(live?.bgId ? { bgId: live.bgId } : {}),
        };
      });
    });

    sendJson(res, 200, result);
  }

  async function completeDesensitize(auth, bucket, runId, status, body) {
    if (auth.keyTier !== 'internal') throw new HttpError(403, 'forbidden-tier', '需要内部 Runner。');
    const raw = body.desensitizeUpdate?.items;
    const items = status === 'done' && Array.isArray(raw) ? raw : [];
    const updated = await updateSessionWithRetry(auth, session => {
      const messages = session.messages.filter(m => m.secret && m.desensitizeStatus === 'pending'
        && m.desensitizeClaim?.id === runId && m.runId === body.targetRunId);
      if (!messages.length) return { skipWrite: true };
      for (const m of messages) {
        const item = items.find(i => i?.id === m.id);
        m.redactedContent = secretPlaceholder(m.role, item?.redactedContent);
        m.desensitizeStatus = m.redactedContent.includes('：') ? 'done' : 'error';
        delete m.desensitizeClaim;
      }
      if (messages.some(m => session.messages.indexOf(m) < session.compactCursor)) invalidateSnapshots(session, bucket);
      return { messages };
    });
    if (!updated.skipWrite) secretChanged(bucket, updated.session, updated.messages);
    return { ok: true };
  }

  async function completeBackground(auth, bucket, live, body) {
    const nowIso = new Date(now()).toISOString();
    const { runId, kind } = live;
    const result = await updateSessionWithRetry(auth, s => {
      const bg = s.activeBackgrounds.find(b => b.runId === runId && b.status === 'running');
      if (!bg) return { skipWrite: true };
      if (bg.kind === 'compact') {
        finishCompact(s, bg, live.cancelRequested ? 'canceled' : body.status, body.compactUpdate, nowIso);
        return {};
      }
      bg.pageIds = bg.followups?.length ? [...live.pageIds] : [];
      const actual = body.routeUsed || (live.routeReported ? live.route : null);
      return finishBackground(s, bg, live, { ...body, routeUsed: actual,
        routeSource: routeSource(live.catalog, actual),
        routeLabel: body.routeLabel || (actual === live.route && live.routeLabel)
          || (actual && getAssistantRouteLabel(actual, live.catalog)),
      }, nowIso);
    });
    clearLiveRun(bucket, runId);
    if (!result.skipWrite) {
      if (result.updatedMessage || kind === 'compact') broadcastSse(bucket, 'complete', {
        runId, kind: kind === 'compact' ? kind : 'turn', status: live.cancelRequested ? 'canceled' : body.status,
        message: result.updatedMessage || null, compactSummary: result.session.compactSummary,
        compactCursor: result.session.compactCursor, board: null,
      });
      publishPool(bucket, result);
    }
    return { ok: true };
  }

  async function handleRunnerComplete(req, res) {
    const body = await readJsonBodyWithLimit(req, 2 * 1024 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }
    const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
    if (!runId) {
      throw new HttpError(400, 'bad-run-id', 'runId 必须是非空字符串。');
    }
    const status = typeof body.status === 'string' ? body.status.trim() : '';
    if (!VALID_COMPLETE_STATUSES.has(status)) {
      throw new HttpError(400, 'bad-status', 'status 必须为 done、error 或 canceled。');
    }

    const result = await withMcpVaultAuth(req, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req, body);
      const bucket = getBucket(auth);
      const nowMs = now();
      const nowIso = new Date(nowMs).toISOString();
      return withClaimLock(bucket, async () => {
        if (body.kind === 'desensitize' || runId.startsWith('desens_')) {
          return completeDesensitize(auth, bucket, runId, status, body);
        }

        const live = bucket.liveRuns.get(runId);
        if (live && body.runGrant && live.grant !== body.runGrant) return { ok: true };
        if (live?.bgId) {
          bucket.runnerState.lastSeenAt = nowMs;
          return completeBackground(auth, bucket, live, body);
        }
        const kind = body.kind === 'compact' || body.kind === 'turn'
          ? body.kind
          : (live?.kind || 'turn');

        if (live && kind !== live.kind) return { ok: true };
        let sensitive = Boolean(live?.secret);
        const routeUsed = typeof body.routeUsed === 'string' && body.routeUsed.trim()
          ? body.routeUsed.trim()
          : null;
        const routeLabel = typeof body.routeLabel === 'string' && body.routeLabel.trim()
          ? body.routeLabel.trim()
          : null;

        // Never let an unmatched completion write CLI or compact state into another namespace.
        if (!live) {
          const { session } = await readSessionSafe(auth);
          const front = foreground(session);
          const running = front?.runId === runId && front.status === 'running';
          if (!running || kind !== 'turn') return { ok: true };
          sensitive = session.messages.some(m => m.runId === runId && m.secret);
        }
        if (sensitive && auth.keyTier !== 'internal') {
          throw new HttpError(403, 'forbidden-tier', '私密任务须由内部 Runner 处理。');
        }
        if (sensitive && live && (!live.grant || body.runGrant !== live.grant)) {
          throw new HttpError(403, 'forbidden-run-grant', '私密任务 runGrant 校验失败。');
        }
        bucket.runnerState.lastSeenAt = nowMs;
        let updatedBoard = null;
        let boardSkipped = null;
        let updatedSecretBoard = null;
        let secretBoardSkipped = null;
        // Only acknowledge what this job actually received, never a more recent Web edit.
        const acknowledged = status === 'done' ? live?.boardVersion : undefined;
        const hasUpdate = status === 'done' && typeof body.boardUpdate === 'string' && body.boardUpdate.trim();
        if (hasUpdate && live?.oneShot) boardSkipped = 'private-turn';
        else if (hasUpdate && acknowledged === undefined) boardSkipped = 'unconfirmed-version';
        else if (hasUpdate && body.boardUpdate.length > MAX_ASSISTANT_SHAREBOARD_CHARS) boardSkipped = 'board-too-large';
        else if (hasUpdate) {
          const { agentId } = auth;
          try {
            updatedBoard = await updateBoardWithRetry(auth, {
              scope: 'normal',
              text: body.boardUpdate, summary: body.boardSummary, ifVersion: acknowledged,
              writer: { kind: 'assistant', agentId },
              // Never record secret turn run/message IDs in public board history metadata.
              ...(sensitive ? {} : { sourceRef: { agentId, runId, messageId: live.assistantMessageId } }),
            });
          } catch (err) {
            // A concurrent edit wins. Still finish the turn; the next job will receive that diff.
            if (err.code !== 'board-conflict') throw err;
            boardSkipped = err.code;
          }
        }
        const acknowledgedSecret = sensitive && !live?.oneShot && status === 'done' ? live?.secretBoardVersion : undefined;
        const hasSecretUpdate = sensitive && status === 'done' && typeof body.secretBoardUpdate === 'string' && body.secretBoardUpdate.trim();
        if (hasSecretUpdate && acknowledgedSecret === undefined) secretBoardSkipped = 'unconfirmed-version';
        else if (hasSecretUpdate && body.secretBoardUpdate.length > MAX_ASSISTANT_SHAREBOARD_CHARS) secretBoardSkipped = 'board-too-large';
        else if (hasSecretUpdate) {
          const { agentId } = auth;
          try {
            updatedSecretBoard = await updateBoardWithRetry(auth, {
              scope: 'secret',
              text: body.secretBoardUpdate, summary: body.secretBoardSummary, ifVersion: acknowledgedSecret,
              writer: { kind: 'assistant', agentId },
              sourceRef: { agentId, runId, messageId: live.assistantMessageId },
            });
          } catch (err) {
            if (err.code !== 'board-conflict') throw err;
            secretBoardSkipped = err.code;
          }
        }
        const sessionRes = await updateSessionWithRetry(auth, (session) => {
          const front = foreground(session);
          if (front?.runId !== runId || front.status !== 'running') return { skipWrite: true };
          if (acknowledged !== undefined) {
            session.lastSeenBoardVersion = Math.max(session.lastSeenBoardVersion, updatedBoard?.version ?? acknowledged);
          }
          if (status === 'done' && live?.sysctxVersion !== undefined) {
            session.lastSeenSysctxVersion = Math.max(
              Number(session.lastSeenSysctxVersion) || 0,
              live.sysctxVersion,
            );
          }
          if (acknowledgedSecret !== undefined) {
            session.lastSeenSecretBoardVersion = Math.max(
              Number(session.lastSeenSecretBoardVersion) || 0,
              updatedSecretBoard?.version ?? acknowledgedSecret,
            );
          }
          let updatedMessage = null;

          if (kind === 'turn') {
            const msg = session.messages.find(
              (m) => m.role === 'assistant' && (m.runId === runId || (live?.assistantMessageId && m.id === live.assistantMessageId)),
            );
            if (msg) {
              const incomingContent = typeof body.content === 'string' ? body.content : '';
              if (incomingContent.length > 0) {
                msg.content = incomingContent;
              } else if (status === 'canceled') {
                if (live?.streamedText) {
                  msg.content = live.streamedText;
                }
              } else {
                msg.content = incomingContent;
              }
              msg.status = status;
              msg.statusDetail = '';
              msg.error = body.error == null ? null : String(body.error);
              if (routeUsed || live?.routeReported) {
                delete msg.routeUnknown;
                delete msg.routeLabelOnly;
                msg.route = routeUsed || live.route;
                msg.routeSource = routeSource(live?.catalog, msg.route);
                msg.routeLabel = routeLabel || (msg.route === live?.route && live.routeLabel)
                  || getAssistantRouteLabel(msg.route, live?.catalog);
              } else if (routeLabel) {
                msg.routeLabelOnly = true;
                msg.routeLabel = routeLabel;
              } else {
                // A queued route is a preference, not evidence that a CLI ran.
                msg.routeUnknown = true;
                msg.routeLabel = '来源未记录';
                delete msg.routeSource;
              }
              if (body.usage !== undefined) {
                msg.usage = isPlainObject(body.usage) ? body.usage : null;
              }
              const user = userInput(session, runId);
              sensitive ||= Boolean(user?.secret || msg.secret);
              if (status === 'done' && user?.attachments?.length) {
                const allowed = new Set(user.attachments.map(a => a.fileId));
                const summaries = normalizeAssistantFileSummaries(body.fileSummaries, allowed);
                if (summaries.length) msg.fileSummaries = summaries;
              }
              const rawToolCalls = Array.isArray(body.toolCalls)
                ? body.toolCalls
                : (Array.isArray(live?.toolCalls) && live.toolCalls.length > 0 ? live.toolCalls : null);
              if (rawToolCalls) {
                const normalizedTools = normalizeAssistantToolCalls(rawToolCalls);
                if (normalizedTools.length) msg.toolCalls = normalizedTools;
              }
              msg.completedAt = nowIso;
              updatedMessage = { ...msg };

            }
          }

          if (sensitive) session.cliSessions = {};
          if (!sensitive && kind === 'turn' && isPlainObject(body.cliSessionUpdate)) {
            const csRoute = typeof body.cliSessionUpdate.route === 'string'
              ? body.cliSessionUpdate.route.trim()
              : '';
            if (csRoute && csRoute !== '__proto__' && csRoute === updatedMessage?.route) {
              if (!isPlainObject(session.cliSessions)) session.cliSessions = {};
              session.cliSessions[csRoute] = { ...body.cliSessionUpdate, route: csRoute };
            }
          }

          if (session.wakeInput?.runId === runId) delete session.wakeInput;
          if (!sensitive && status === 'done') {
            session.pendingContextSync = session.pendingContextSync.filter(id => !live?.synced?.includes(id));
          }
          const effects = settle(session, nowIso);
          planCompact(session, nowIso);
          return { updatedMessage, ...effects };
        });
        if (sessionRes.skipWrite) return { ok: true };

        const summaries = !sensitive && sessionRes.updatedMessage?.fileSummaries;
        if (status === 'done' && summaries?.length) {
          const byId = new Map(summaries.map(s => [s.fileId, s.summary]));
          try {
            await updateFilesManifestWithRetry(auth, (files, manifest) => {
              // Re-check on every CAS attempt; preserve unrelated raw metadata.
              const valid = new Set(files.map(f => f.id));
              let changed = false;
              const nextFiles = manifest.files.map(f => {
                const summary = valid.has(f?.id) && byId.get(f.id);
                if (!summary || (f.summary != null && String(f.summary).trim())) return f;
                changed = true;
                return { ...f, summary, updatedAt: nowIso };
              });
              return { nextFiles, skipWrite: !changed };
            });
          } catch {
            // Best effort only: the chat CAS already succeeded.
          }
        }

        const linkedScheduleId =
          sessionRes.updatedMessage?.scheduleId
          || live?.scheduleId
          || (isValidScheduleId(body.scheduleId) ? body.scheduleId : null);

        if (!sensitive && linkedScheduleId) {
          const lastStatus = status === 'done' ? 'done' : 'error';
          const lastResult = buildScheduleLastResultSummary(status, body.content, live?.streamedText, body.error);
          const schedRes = await updateSchedulesWithRetry(auth, (doc) => {
            const item = doc.items.find((it) => it.id === linkedScheduleId);
            if (!item) return { skipWrite: true };
            item.lastStatus = lastStatus;
            item.lastResult = lastResult;
            if (item.triggerType === 'once' && status === 'error') {
              item.status = 'failed';
              item.nextRunAt = null;
            }
            item.updatedAt = nowIso;
            return { updatedSchedule: { ...item } };
          });
          if (!schedRes.skipWrite) {
            notifySchedulesChanged(bucket, schedRes.doc, { wakeRunner: false });
          }
        }

        clearLiveRun(bucket, runId);

        if (updatedSecretBoard) {
          broadcastSse(bucket, 'secret_board_updated', { board: updatedSecretBoard });
        }

        broadcastSse(bucket, 'complete', {
          runId,
          kind,
          status,
          message: sessionRes.updatedMessage ?? null,
          compactSummary: sessionRes.session.compactSummary,
          compactCursor: sessionRes.session.compactCursor,
          board: updatedBoard,
          ...(updatedSecretBoard ? { secretBoard: updatedSecretBoard } : {}),
          ...(boardSkipped ? { boardSkipped } : {}),
          ...(secretBoardSkipped ? { secretBoardSkipped } : {}),
        });

        publishPool(bucket, sessionRes);
        return {
          ok: true,
          ...(boardSkipped ? { boardSkipped } : {}),
          ...(secretBoardSkipped ? { secretBoardSkipped } : {}),
        };
      });
    });

    sendJson(res, 200, result);
  }

  async function handleRunnerHistory(req, res) {
    const body = await readJsonBodyWithLimit(req, 16384);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }
    const result = await withMcpVaultAuth(req, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req, body);
      if (auth.keyTier !== 'internal') {
        throw new HttpError(403, 'forbidden-tier', '私密历史回查须由内部 Runner 发起。');
      }
      const bucket = getBucket(auth);
      return withClaimLock(bucket, async () => {
        const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
        const runGrant = typeof body.runGrant === 'string' ? body.runGrant : '';
        const live = runId ? bucket.liveRuns.get(runId) : null;
        if (!runId || !runGrant || !live || live.kind !== 'turn' || live.bgId
          || live.secret !== true || live.oneShot || !live.grant || live.grant !== runGrant || live.cancelRequested) {
          throw new HttpError(403, 'forbidden-run-grant', '无权解密历史或本轮已结束。');
        }
        let targetAgentId = auth.agentId;
        if (body.targetAgentId !== undefined && body.targetAgentId !== null && body.targetAgentId !== '') {
          try {
            targetAgentId = normalizeAssistantAgentId(body.targetAgentId);
          } catch (err) {
            throw new HttpError(400, 'bad-agent-id', err.message);
          }
        }
        if (targetAgentId !== auth.agentId) {
          throw new HttpError(403, 'forbidden-cross-agent', '私密历史回查仅限当前助手自身。');
        }
        const { session } = await readSessionSafe(auth);
        try {
          return queryAssistantHistory(session, {
            agentId: auth.agentId,
            query: body.query,
            before: body.before,
            after: body.after,
            limit: body.limit,
          }, { includeSecret: true });
        } catch (err) {
          if (err instanceof TypeError) throw new HttpError(400, 'bad-query', '历史查询参数有误。');
          throw err;
        }
      });
    });
    sendJson(res, 200, { ok: true, ...result });
  }

  async function handleRunnerScheduleTrigger(req, res) {
    const body = await readJsonBodyWithLimit(req, 128 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }
    const scheduleId = typeof body.scheduleId === 'string' ? body.scheduleId.trim() : '';
    if (!isValidScheduleId(scheduleId)) {
      throw new HttpError(400, 'bad-schedule-id', 'scheduleId 必须是合法的计划任务 ID（sched_...）。');
    }

    let firedMs = now();
    if (body.firedAt !== undefined && body.firedAt !== null && body.firedAt !== '') {
      const parsed = typeof body.firedAt === 'number' ? body.firedAt : Date.parse(String(body.firedAt));
      if (!Number.isFinite(parsed)) {
        throw new HttpError(400, 'bad-fired-at', 'firedAt 时间格式不合法。');
      }
      firedMs = parsed;
    }

    const result = await withMcpVaultAuth(req, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req, body);
      const bucket = getBucket(auth);
      return withClaimLock(bucket, async () => {
        await finalizeTimedOutCancellations(auth, bucket);
        const nowMs = now();
        const nowIso = new Date(nowMs).toISOString();
        const firedIso = new Date(firedMs).toISOString();
        bucket.runnerState.lastSeenAt = nowMs;

        const schedSnap = await readSchedulesSafe(auth);
        const target = schedSnap.doc.items.find((it) => it.id === scheduleId);
        if (!target) {
          throw new HttpError(404, 'schedule-not-found', `计划任务不存在：${scheduleId}`);
        }
        if (target.status !== 'active') {
          return { ok: true, skipped: true, reason: 'not_active', schedule: target };
        }

        // 防重入检查 1：内存 liveRuns
        for (const live of bucket.liveRuns.values()) {
          if (live.scheduleId === scheduleId && !live.cancelRequested) {
            const lastBeat = live.lastEventAt || live.claimedAt || 0;
            if ((nowMs - lastBeat) <= orphanClaimTimeoutMs) {
              return { ok: true, skipped: true, reason: 'already_running', schedule: target };
            }
          }
        }

        // 防重入检查 2：Vault 会话中是否已有该 scheduleId 尚未完成的回合
        const sessionSnapBefore = await readSessionSafe(auth);
        const alreadyRunningMsg = sessionSnapBefore.session.messages.find((m) => {
          if (m.role !== 'assistant' || m.scheduleId !== scheduleId) return false;
          if (m.status === 'pending') return true;
          if (m.status === 'running') {
            const live = bucket.liveRuns.get(m.runId);
            if (live) {
              if (live.cancelRequested) return false;
              const lastBeat = live.lastEventAt || live.claimedAt || 0;
              return (nowMs - lastBeat) <= orphanClaimTimeoutMs;
            }
            const refTime = Date.parse(m.claimedAt || m.createdAt || '');
            return !Number.isFinite(refTime) || (nowMs - refTime) <= orphanClaimTimeoutMs;
          }
          return false;
        });
        if (alreadyRunningMsg) {
          return { ok: true, skipped: true, reason: 'already_running', schedule: target };
        }

        if (foreground(sessionSnapBefore.session)) {
          return { ok: true, skipped: true, reason: 'interact_busy', schedule: target };
        }
        const effectiveRoutes = getEffectiveRoutes(bucket);
        const runId = `run_${randomBytes(8).toString('hex')}`;
        const userMsgId = `msg_${randomBytes(8).toString('hex')}`;
        const assistantMsgId = `msg_${randomBytes(8).toString('hex')}`;
        const userContent = `[计划任务] ${target.title}\n${target.prompt}`;

        const sessionOutcome = await updateSessionWithRetry(auth, async (session) => {
          // Recheck on CAS retries; a new Interact may have won the race.
          if (foreground(session)) return { skipWrite: true };
          promote(session);
          const fields = await jobBoard(auth, bucket, session, { includeSysctx: true });
          const route = scheduleRoute(bucket, target.route, session.selectedRoute);
          const routeLabel = getAssistantRouteLabel(route, effectiveRoutes);
          const statusDetail = `正在执行计划任务「${target.title}」…`;

          const userMessage = {
            id: userMsgId,
            runId,
            role: 'user',
            content: userContent,
            route,
            createdAt: firedIso,
            triggerSource: 'schedule',
            scheduleId: target.id,
            scheduleTitle: target.title,
          };
          const assistantMessage = {
            id: assistantMsgId,
            runId,
            role: 'assistant',
            content: '',
            route,
            routeLabel,
            status: 'running',
            statusDetail,
            error: null,
            usage: null,
            createdAt: firedIso,
            completedAt: null,
            claimedAt: nowIso,
            triggerSource: 'schedule',
            scheduleId: target.id,
            scheduleTitle: target.title,
          };
          session.messages.push(userMessage, assistantMessage);
          return { userMessage, assistantMessage, route, routeLabel, statusDetail, fields };
        });

        if (sessionOutcome.skipWrite) return { ok: true, skipped: true, reason: 'interact_busy', schedule: target };
        const schedOutcome = await updateSchedulesWithRetry(auth, (doc) => {
          const item = doc.items.find((it) => it.id === scheduleId);
          if (!item) return { skipWrite: true, updatedSchedule: target };
          item.runCount = (Number(item.runCount) || 0) + 1;
          item.lastRunAt = firedIso;
          item.updatedAt = nowIso;
          if (item.triggerType === 'once') {
            item.status = 'done';
            item.nextRunAt = null;
          } else {
            const baseMs = Math.max(nowMs, firedMs);
            item.nextRunAt = computeNextScheduleRunAt(item, baseMs);
          }
          return { updatedSchedule: { ...item } };
        });

        clearLiveRun(bucket, runId);
        bucket.liveRuns.set(runId, {
          boardVersion: sessionOutcome.fields.board.version,
          ...(sessionOutcome.fields.sysctx ? { sysctxVersion: sessionOutcome.fields.sysctx.version } : {}),
          grant: newId('grant'), pageIds: new Set(), synced: sessionOutcome.session.pendingContextSync,
          runId,
          kind: 'turn',
          assistantMessageId: assistantMsgId,
          toolCalls: [],
          route: sessionOutcome.route,
          routeLabel: sessionOutcome.routeLabel,
          catalog: effectiveRoutes,
          routeSource: routeSource(effectiveRoutes, sessionOutcome.route),
          scheduleId: target.id,
          scheduleTitle: target.title,
          forceNewSession: false,
          claimedAt: nowMs,
          lastEventAt: nowMs,
          streamedText: '',
          statusDetail: sessionOutcome.statusDetail,
          cancelRequested: false,
          cancelAt: null,
          cancelFallbackTimer: null,
        });


        broadcastSse(bucket, 'turn_created', {
          runId,
          userMessage: sessionOutcome.userMessage,
          assistantMessage: sessionOutcome.assistantMessage,
          selectedRoute: sessionOutcome.session.selectedRoute,
        });
        notifySchedulesChanged(bucket, schedOutcome.doc, { wakeRunner: false });

        const job = {
          kind: 'turn',
          runId,
          assistantMessageId: assistantMsgId,
          route: sessionOutcome.route,
          forceNewSession: false,
          triggerSource: 'schedule',
          scheduleId: target.id,
          scheduleTitle: target.title,
          userMessage: {
            id: sessionOutcome.userMessage.id,
            content: sessionOutcome.userMessage.content,
          },
          session: interactContext(sessionOutcome.session, bucket),
          interactEpoch: sessionOutcome.session.interactEpoch,
          agentId: auth.agentId, runGrant: bucket.liveRuns.get(runId).grant,
          ...sessionOutcome.fields,
        };

        return {
          ok: true,
          job,
          schedule: schedOutcome.updatedSchedule,
        };
      });
    });

    sendJson(res, 200, result);
  }

  async function handleRunnerSchedulesImport(req, res) {
    const body = await readJsonBodyWithLimit(req, 1024 * 1024);
    if (!isPlainObject(body) || !Array.isArray(body.items)) {
      throw new HttpError(400, 'bad-items', '请求体必须包含 items 数组。');
    }

    const result = await withMcpVaultAuth(req, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req, body);
      const bucket = getBucket(auth);
      const nowMs = now();
      const nowIso = new Date(nowMs).toISOString();
      bucket.runnerState.lastSeenAt = nowMs;

      if (body.items.length === 0) {
        return { ok: true, imported: [], skipped: [] };
      }

      const outcome = await updateSchedulesWithRetry(auth, (doc) => {
        const existingByRef = new Map();
        const existingIds = new Set();
        for (const item of doc.items) {
          existingIds.add(item.id);
          if (item.sourceRef) existingByRef.set(item.sourceRef, item.id);
        }

        const imported = [];
        const skipped = [];

        for (const raw of body.items) {
          if (!isPlainObject(raw)) {
            throw new HttpError(400, 'bad-item', 'items 中每一项必须是对象。');
          }

          const sourceRef = typeof raw.sourceRef === 'string' && raw.sourceRef.trim()
            ? raw.sourceRef.trim().slice(0, 200)
            : null;
          if (sourceRef && existingByRef.has(sourceRef)) {
            skipped.push({
              sourceRef,
              existingId: existingByRef.get(sourceRef),
              reason: 'already_exists',
            });
            continue;
          }

          if (doc.items.length >= MAX_ASSISTANT_SCHEDULES) {
            skipped.push({
              sourceRef,
              title: typeof raw.title === 'string' ? raw.title.trim() : '',
              reason: 'limit_exceeded',
            });
            continue;
          }

          const rawTitle = typeof raw.title === 'string'
            ? raw.title.replace(/[\r\n\0]+/g, ' ').trim()
            : '';
          if (!rawTitle || rawTitle.length > MAX_SCHEDULE_TITLE_CHARS) {
            throw new HttpError(400, 'bad-title', `导入项 title 必须非空且不超过 ${MAX_SCHEDULE_TITLE_CHARS} 字。`);
          }

          const rawPrompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
          if (!rawPrompt || rawPrompt.length > MAX_SCHEDULE_PROMPT_CHARS) {
            throw new HttpError(400, 'bad-prompt', `导入项 prompt 必须非空且不超过 ${MAX_SCHEDULE_PROMPT_CHARS} 字。`);
          }

          const triggerType = typeof raw.triggerType === 'string' ? raw.triggerType.trim() : '';
          const tz = typeof raw.tz === 'string' && raw.tz.trim() ? raw.tz.trim() : DEFAULT_SCHEDULE_TZ;
          const validatedTrigger = validateScheduleTriggerInput(
            {
              triggerType,
              at: raw.at,
              cron: raw.cron,
              intervalMinutes: raw.intervalMinutes,
              tz,
            },
            nowMs,
          );

          const status = raw.status !== undefined && raw.status !== null && raw.status !== ''
            ? String(raw.status).trim()
            : 'active';
          if (!isAssistantScheduleStatus(status)) {
            throw new HttpError(400, 'bad-status', `导入项包含无效状态：${status}`);
          }

          const source = typeof raw.source === 'string' && raw.source.trim()
            ? raw.source.trim().slice(0, 64)
            : 'migrated';
          const route = typeof raw.route === 'string' && raw.route.trim()
            ? raw.route.trim().slice(0, 160)
            : null;

          const id = generateScheduleId(existingIds);
          existingIds.add(id);
          if (sourceRef) existingByRef.set(sourceRef, id);

          const newItem = {
            id,
            title: rawTitle,
            triggerType,
            at: validatedTrigger.at,
            cron: validatedTrigger.cron,
            intervalMinutes: validatedTrigger.intervalMinutes,
            tz,
            prompt: rawPrompt,
            route,
            status,
            nextRunAt: status === 'active' ? validatedTrigger.nextRunAt : null,
            runCount: 0,
            lastRunAt: null,
            lastStatus: null,
            lastResult: null,
            source,
            sourceRef,
            createdAt: nowIso,
            updatedAt: nowIso,
          };

          doc.items.push(newItem);
          imported.push(newItem);
        }

        if (imported.length === 0) {
          return { skipWrite: true, imported, skipped };
        }
        return { imported, skipped };
      });

      if (outcome.imported.length > 0) {
        notifySchedulesChanged(bucket, outcome.doc, { wakeRunner: true });
      }

      return {
        ok: true,
        imported: outcome.imported,
        skipped: outcome.skipped,
      };
    });

    sendJson(res, 200, result);
  }

  // ===================== 浏览器同域接口（vh_session Cookie + CSRF） =====================

  async function handleGetState(req, res) {
    const sessionToken = requireSessionToken(req);
    const searchParams = getRequestSearchParams(req);
    const limit = parseMessagePageLimit(searchParams.get('limit'));
    const includeSecret = searchParams.get('includeSecret') === '1';
    const result = await withVaultAuth(sessionToken, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req);
      const bucket = getBucket(auth);
      await withClaimLock(bucket, () => finalizeTimedOutCancellations(auth, bucket));
      // Migrate normal board before reading session so lastSeenBoardVersion is already aligned.
      const board = await readBoardSafe(auth, 'normal');
      const [secretBoard, sysctx, sessionSnap, schedulesSnap] = await Promise.all([
        includeSecret ? readBoardSafe(auth, 'secret') : Promise.resolve(null),
        readBoardSafe(auth, 'sysctx'),
        readSessionSafe(auth),
        readSchedulesSafe(auth),
      ]);
      const overlaidSession = overlayLiveRunsOnSession(sessionSnap.session, bucket, includeSecret);
      const page = sliceSessionMessagesPage(overlaidSession.messages, { limit });
      const pagedSession = {
        ...overlaidSession,
        messages: page.messages,
      };
      return {
        ok: true,
        agentId: auth.agentId,
        session: pagedSession,
        messagesPage: {
          hasMore: page.hasMore,
          total: page.total,
          oldestMessageId: page.oldestMessageId,
          limit: page.limit,
        },
        hasMoreMessages: page.hasMore,
        totalMessages: page.total,
        oldestMessageId: page.oldestMessageId,
        board,
        sysctx,
        ...(includeSecret && secretBoard ? { secretBoard } : {}),
        schedules: schedulesSnap.doc.items,
        schedulesUpdatedAt: schedulesSnap.doc.updatedAt,
        routes: getEffectiveRoutes(bucket),
        runner: buildRunnerPayload(bucket),
      };
    });
    sendJson(res, 200, result);
  }

  async function handleGetMessages(req, res) {
    const sessionToken = requireSessionToken(req);
    const searchParams = getRequestSearchParams(req);
    const before = searchParams.get('before');
    const limit = parseMessagePageLimit(searchParams.get('limit'));
    const result = await withVaultAuth(sessionToken, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req);
      const bucket = getBucket(auth);
      await withClaimLock(bucket, () => finalizeTimedOutCancellations(auth, bucket));
      const sessionSnap = await readSessionSafe(auth);
      const overlaidSession = overlayLiveRunsOnSession(sessionSnap.session, bucket, searchParams.get('includeSecret') === '1');
      const page = sliceSessionMessagesPage(overlaidSession.messages, { before, limit });
      return {
        ok: true,
        messages: page.messages,
        hasMore: page.hasMore,
        total: page.total,
        oldestMessageId: page.oldestMessageId,
        limit: page.limit,
      };
    });
    sendJson(res, 200, result);
  }

  async function handleStream(req, res) {
    const sessionToken = requireSessionToken(req);
    const searchParams = getRequestSearchParams(req);
    const limit = parseMessagePageLimit(searchParams.get('limit'));
    const includeSecret = searchParams.get('includeSecret') === '1';
    const initCtx = await withVaultAuth(sessionToken, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req);
      const bucket = getBucket(auth);
      await withClaimLock(bucket, () => finalizeTimedOutCancellations(auth, bucket));
      // Migrate normal board before reading session so lastSeenBoardVersion is already aligned.
      const board = await readBoardSafe(auth, 'normal');
      const [secretBoard, sysctx, sessionSnap, schedulesSnap] = await Promise.all([
        includeSecret ? readBoardSafe(auth, 'secret') : Promise.resolve(null),
        readBoardSafe(auth, 'sysctx'),
        readSessionSafe(auth),
        readSchedulesSafe(auth),
      ]);
      const overlaidSession = overlayLiveRunsOnSession(sessionSnap.session, bucket, includeSecret);
      const page = sliceSessionMessagesPage(overlaidSession.messages, { limit });
      const pagedSession = {
        ...overlaidSession,
        messages: page.messages,
      };
      return {
        bucket,
        payload: {
          agentId: auth.agentId,
          session: pagedSession,
          messagesPage: {
            hasMore: page.hasMore,
            total: page.total,
            oldestMessageId: page.oldestMessageId,
            limit: page.limit,
          },
          hasMoreMessages: page.hasMore,
          totalMessages: page.total,
          oldestMessageId: page.oldestMessageId,
          board,
          sysctx,
          ...(includeSecret && secretBoard ? { secretBoard } : {}),
          schedules: schedulesSnap.doc.items,
          schedulesUpdatedAt: schedulesSnap.doc.updatedAt,
          routes: getEffectiveRoutes(bucket),
          runner: buildRunnerPayload(bucket),
        },
      };
    });

    if (res.destroyed || closed) return;

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    });
    res.flushHeaders?.();

    const { bucket, payload } = initCtx;
    const client = {
      includeSecret: searchParams.get('includeSecret') === '1',
      res,
      keepaliveTimer: null,
      cleaned: false,
      cleanup() {
        if (this.cleaned) return;
        this.cleaned = true;
        if (this.keepaliveTimer) {
          clearInterval(this.keepaliveTimer);
          this.keepaliveTimer = null;
        }
        bucket.sseClients.delete(this);
        req.off('close', onClose);
        req.off('aborted', onClose);
        res.off('close', onClose);
        res.off('error', onClose);
      },
    };
    const onClose = () => client.cleanup();

    bucket.sseClients.add(client);
    req.once('close', onClose);
    req.once('aborted', onClose);
    res.once('close', onClose);
    res.once('error', onClose);

    res.write(`event: init\ndata: ${JSON.stringify(payload)}\n\n`);

    client.keepaliveTimer = setInterval(() => {
      if (client.cleaned || res.destroyed || res.writableEnded) {
        client.cleanup();
        return;
      }
      try {
        res.write(': keepalive\n\n');
      } catch {
        client.cleanup();
      }
    }, sseKeepaliveMs);
  }

  function markSecret(msg) {
    msg.secret = true;
    msg.desensitizeStatus = 'pending';
    msg.redactedContent = secretPlaceholder(msg.role);
    delete msg.desensitizeClaim;
  }

  function tempAttachmentRefs(messages) {
    return messages.flatMap(m => (m.attachments ?? [])
      .filter(file => file.group === 'temp')
      .map(file => ({ fileId: file.fileId, messageId: m.id })));
  }

  // files.json and the session are separate CAS documents. A failed file write or
  // restart after committing the clear must not permanently orphan the locks.
  async function drainRetiredAttachments(auth, payload, version) {
    if (!Array.isArray(payload?.pendingAttachmentReleases)) return { version };
    if (!Array.isArray(payload.messages)) throw new VaultUnreadableError('Assistant 会话消息格式异常。', 'corrupt');
    const { pendingAttachmentReleases, ...clean } = payload;
    const active = new Set(clean.messages.map(m => m?.id));
    const pending = pendingAttachmentReleases.filter(ref => typeof ref?.fileId === 'string'
      && typeof ref.messageId === 'string' && !active.has(ref.messageId));
    try {
      await updateTempAttachmentLocks(auth, pending, 'retire');
    } catch {
      // Fail closed. Carry outstanding work through concurrent writes and retry on read.
      return { version, pendingAttachmentReleases: pending };
    }
    try {
      const ack = await makeBffHistoryStore(auth).write(assistantSessionKey(auth.agentId), version, clean);
      return { version: ack.version };
    } catch {
      // Never replay the committed chat mutation or overwrite a newer session.
      // Retiring the same exact (agent, message, file) reference again is harmless.
      return { version };
    }
  }

  // Lock before committing a secret message, release only after committing its removal.
  async function updateTempAttachmentLocks(auth, entries, action) {
    const add = action === 'lock';
    const refs = new Map();
    for (const { fileId, messageId } of entries) {
      if (!refs.has(fileId)) refs.set(fileId, new Set());
      refs.get(fileId).add(`${auth.agentId}:${messageId}`);
    }
    if (!refs.size) return;
    await updateFilesManifestWithRetry(auth, (files, manifest) => {
      let changed = false;
      const nextFiles = manifest.files.map(file => {
        const keys = refs.get(file?.id);
        if (!keys) return file;
        if (add && file.backend === 'google-drive') {
          throw new HttpError(409, 'secret-backend', '请先将临时附件转至加密云盘。');
        }
        const locks = new Set(Array.isArray(file.assistantLocks) ? file.assistantLocks : []);
        const count = locks.size;
        for (const key of keys) add ? locks.add(key) : locks.delete(key);
        if (locks.size === count && (!add || file.access === 'secret')) return file;
        const f = { ...file };
        changed = true;
        // Deleting a message is NOT consent to declassify its upload, even
        // if another agent later releases the last remaining reference.
        if (action === 'retire') {
          f.access = 'secret';
          delete f.assistantRestoreNormal;
        }
        if (locks.size) {
          if (!count) f.assistantRestoreNormal = !f.access || f.access === 'normal';
          f.assistantLocks = [...locks];
          f.access = 'secret';
        } else {
          if (f.assistantRestoreNormal === true) f.access = 'normal';
          delete f.assistantLocks;
          delete f.assistantRestoreNormal;
        }
        return f;
      });
      return { nextFiles, skipWrite: !changed };
    });
  }

  function invalidateCache(bucket) {
    bucket.cacheRevision++;
    wakePollWaiters(bucket);
  }

  function invalidateSnapshots(session, bucket) {
    // Compact includes a tail beyond compactCursor. Even a change in this tail can
    // invalidate its summary. Never reuse a derived plaintext snapshot while rebuilding.
    if (session.compactSummary || session.compactCursor || session.pendingBase || session.compactSnapshotMsgId
      || session.activeBackgrounds?.some(b => b.kind === 'compact')
      || [...bucket.liveRuns.values()].some(l => l.kind === 'compact')) session.needsRecompact = true;
    session.compactSummary = '';
    session.compactCursor = 0;
    session.compactSnapshotMsgId = null;
    session.pendingBase = null;
    delete session.recentBackgrounds;
    delete session.compactFailedAtMsgId;
    session.activeBackgrounds = session.activeBackgrounds?.filter(b => b.kind !== 'compact');
    session.cliSessions = {};
    session.interactEpoch++;
  }

  function secretChanged(bucket, session, messages) {
    broadcastSse(bucket, 'messages_secret_changed', {
      messages, compactSummary: session.compactSummary, compactCursor: session.compactCursor,
    });
    invalidateCache(bucket);
  }

  // The capability never appears in a URL, Vault, SSE or runner job. This map
  // contains only IDs, deadlines and a session binding, never message text.
  const sessionBinding = token => createHash('sha256').update(token).digest('hex');
  function dropPreview(bucket, grant) {
    clearTimeout(grant.timer);
    bucket.previews.delete(grant.key);
  }

  function issuePreview(bucket, sessionToken, user, reply, until) {
    const binding = sessionBinding(sessionToken);
    for (const grant of bucket.previews.values()) {
      if (grant.binding === binding || grant.until <= now()) dropPreview(bucket, grant);
    }
    if (until <= now() || bucket.previews.size >= 32) return undefined;
    const key = randomBytes(32).toString('hex');
    const grant = { key, binding, until, runId: user.runId, userId: user.id, replyId: reply.id };
    bucket.previews.set(key, grant);
    grant.timer = setTimeout(() => dropPreview(bucket, grant), until - now());
    grant.timer.unref();
    return { token: key, remainingMs: until - now() };
  }

  function requirePreview(bucket, token, key) {
    const grant = bucket.previews.get(key);
    if (!grant || grant.until <= now() || grant.binding !== sessionBinding(token)) {
      throw new HttpError(403, 'preview-ended', '临时查看已结束。');
    }
    return grant;
  }

  function inPreview(grant, m) {
    return m.runId === grant.runId && (m.role === 'assistant' ? m.id === grant.replyId : m.id === grant.userId);
  }

  async function handlePreview(req, res) {
    const token = requireSessionAndCsrf(req);
    const body = await readJsonBodyWithLimit(req, 1024);
    if (!isPlainObject(body) || typeof body.token !== 'string') throw new HttpError(400, 'bad-preview', '缺少临时凭证。');
    const result = await withVaultAuth(token, async base => {
      const auth = scopedAuth(base, req, body);
      const bucket = getBucket(auth);
      const grant = requirePreview(bucket, token, body.token);
      if (body.hide === true) {
        dropPreview(bucket, grant);
        return { ok: true };
      }
      // Only the reply is needed. The submitting tab already has the question.
      // Do not forward statusDetail/tool calls, files, board or error payloads.
      const live = bucket.liveRuns.get(grant.runId);
      let reply;
      if (live?.secret && live.oneShot && live.assistantMessageId === grant.replyId) {
        reply = { content: live.streamedText, route: live.route, routeLabel: live.routeLabel, routeSource: live.routeSource, status: 'running' };
      } else {
        const { session } = await readSessionSafe(auth);
        requirePreview(bucket, token, body.token);
        reply = session.messages.find(m => m.secret && m.oneShot && m.role === 'assistant' && inPreview(grant, m));
        if (!reply) throw new HttpError(403, 'preview-ended', '临时查看已结束。');
      }
      const { content, route, routeLabel, routeSource, routeLabelOnly, routeUnknown, status } = reply;
      return { ok: true, runId: grant.runId, id: grant.replyId, content, route, routeLabel, routeSource, routeLabelOnly, routeUnknown, status, remainingMs: grant.until - now() };
    });
    sendJson(res, 200, result);
  }

  async function handleSecret(req, res) {
    const token = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 16384);
    if (!isPlainObject(body) || typeof body.secret !== 'boolean') {
      throw new HttpError(400, 'bad-secret-flag', 'secret 必须是布尔值。');
    }
    const reveal = body.includeSecret === true || getRequestSearchParams(req).get('includeSecret') === '1';
    if (!body.secret && !reveal && !body.previewToken) throw new HttpError(403, 'secret-view-required', '请先开启私密模式。');
    const selectors = ['messageId', 'messageIds', 'runId'].filter(key => Object.hasOwn(body, key));
    const ids = Array.isArray(body.messageIds) ? [...new Set(body.messageIds)] : [];
    const valid = s => typeof s === 'string' && s.trim();
    if (selectors.length !== 1 || (selectors[0] === 'messageIds'
      ? !ids.length || ids.length > 20 || !ids.every(valid) : !valid(body[selectors[0]]))) {
      throw new HttpError(400, 'bad-target', '请指定一个轮次、消息或 1～20 条消息。');
    }
    const result = await withVaultAuth(token, async base => {
      const auth = scopedAuth(base, req, body);
      const bucket = getBucket(auth);
      return withClaimLock(bucket, async () => {
        const result = await updateSessionWithRetry(auth, async session => {
          const runId = body.runId ?? session.messages.find(m => m.id === body.messageId)?.runId;
          const targets = session.messages.filter(m => ids.length ? ids.includes(m.id) : m.runId === runId);
          if (!targets.length || ids.length && targets.length !== ids.length) {
            throw new HttpError(404, 'message-not-found', '未找到指定消息。');
          }
          // A one-shot preview can declassify only the exact pair it owns.
          // Keep the ordinary projection even for a successful declassification.
          if (!body.secret && !reveal) {
            const grant = requirePreview(bucket, token, body.previewToken);
            if (!targets.every(m => inPreview(grant, m))) throw new HttpError(403, 'preview-scope', '仅限本轮消息。');
          }
          // Only mutate the targets and their locks. Both views need whole turns so a
          // private sibling also suppresses stale attachments, summaries and tool calls.
          const affectedRuns = new Set(targets.map(m => m.runId));
          const affected = session.messages.filter(m => affectedRuns.has(m.runId));
          if (workers(session).some(b => b.kind === 'demoted') || session.handoffInbox.some(h => affectedRuns.has(h.message?.runId))
            || session.messages.some(m => m.status === 'running' || (m.status === 'pending' && affectedRuns.has(m.runId)))) {
            throw new HttpError(409, 'run-in-progress', '请先停止进行中的回复。');
          }
          const changed = targets.filter(m => body.secret
            ? !m.secret || body.regenerate === true || m.desensitizeStatus === 'error' : m.secret);
          if (!changed.length) return { skipWrite: true, targets, affected };
          if (body.secret) await updateTempAttachmentLocks(auth, tempAttachmentRefs(changed), 'lock');
          for (const msg of changed) {
            if (body.secret) markSecret(msg);
            else {
              delete msg.secret;
              delete msg.oneShot;
              delete msg.redactedContent;
              delete msg.desensitizeStatus;
              delete msg.desensitizeClaim;
            }
          }
          invalidateSnapshots(session, bucket);
          return { targets, affected };
        });
        if (!result.skipWrite) {
          for (const live of bucket.liveRuns.values()) {
            if (live.kind === 'compact') clearLiveRun(bucket, live.runId);
          }
          for (const grant of bucket.previews.values()) {
            if (result.affected.some(m => inPreview(grant, m)) &&
                !result.affected.some(m => inPreview(grant, m) && m.oneShot && m.secret)) {
              dropPreview(bucket, grant);
            }
          }
          secretChanged(bucket, result.session, result.affected);
        }
        if (!body.secret) await updateTempAttachmentLocks(auth, tempAttachmentRefs(result.targets), 'unlock');
        return { ok: true, messages: projectAssistantMessages(result.affected, reveal) };
      });
    });
    sendJson(res, 200, result);
  }

  async function handlePostMessage(req, res) {
    const deadline = now() + PREVIEW_MS;
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 512 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }
    checkSelectionFields(body, ['content', 'attachments', 'forceNewSession', 'secret', 'oneShot']);

    const content = typeof body.content === 'string' ? body.content : '';
    if (body.attachments !== undefined && body.attachments !== null && !Array.isArray(body.attachments)) {
      throw new HttpError(400, 'bad-attachments', 'attachments 必须是数组。');
    }
    const requestedFileIds = [];
    for (const item of Array.isArray(body.attachments) ? body.attachments : []) {
      const fileId = isPlainObject(item) && typeof item.fileId === 'string' ? item.fileId.trim() : '';
      if (!fileId) {
        throw new HttpError(400, 'bad-attachments', '每个附件都必须包含 fileId。');
      }
      if (!requestedFileIds.includes(fileId)) requestedFileIds.push(fileId);
    }
    if (requestedFileIds.length > MAX_ASSISTANT_ATTACHMENTS) {
      throw new HttpError(400, 'too-many-attachments', `单条消息最多携带 ${MAX_ASSISTANT_ATTACHMENTS} 个附件。`);
    }
    if (!content.trim() && requestedFileIds.length === 0) {
      throw new HttpError(400, 'bad-content', '消息内容或附件不能为空。');
    }
    if (content.length > MAX_ASSISTANT_MESSAGE_CHARS) {
      throw new HttpError(400, 'content-too-large', `消息内容不能超过 ${MAX_ASSISTANT_MESSAGE_CHARS} 字符。`);
    }

    if (body.secret !== undefined && typeof body.secret !== 'boolean') {
      throw new HttpError(400, 'bad-secret-flag', 'secret 必须是布尔值。');
    }
    if (body.oneShot !== undefined && (body.oneShot !== true || !body.secret || getRequestSearchParams(req).get('includeSecret') === '1')) {
      throw new HttpError(400, 'bad-preview', '单轮私密必须以私密消息发送，且不能同时开启全局私密。');
    }
    const forceNewSession = Boolean(body.forceNewSession || body.secret);
    const requestedRoute = body.route !== undefined && body.route !== null && body.route !== ''
      ? body.route
      : null;

    const result = await withVaultAuth(sessionToken, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req, body);
      const bucket = getBucket(auth);
      return withClaimLock(bucket, () => createTurn(auth, bucket));
    });
    sendJson(res, 201, result);

    async function createTurn(auth, bucket) {
      await finalizeTimedOutCancellations(auth, bucket);
      const effectiveRoutes = getEffectiveRoutes(bucket);

      if (requestedRoute !== null && !canSelect(bucket, requestedRoute)) {
        throw new HttpError(400, 'bad-route', `未知的模型路由：${String(requestedRoute)}`);
      }

      // 附件必须属于当前登录账号的云盘清单；一律用服务端清单的权威字段，不信任客户端传入的元数据。
      const resolvedAttachments = [];
      if (requestedFileIds.length > 0) {
        const filesSnap = await readFilesManifestSafe(auth);
        for (const fileId of requestedFileIds) {
          const hit = filesSnap.files.find((f) => f.id === fileId);
          if (!hit) {
            throw new HttpError(404, 'attachment-not-found', '找不到指定的附件文件，可能已被删除。');
          }
          if (hit.assistantLocks?.length && !body.secret) {
            throw new HttpError(403, 'secret-attachment', '该附件正在保密中。');
          }
          const att = normalizeAssistantAttachment({
            fileId: hit.id,
            fileName: hit.fileName,
            ...(hit.title ? { title: hit.title } : {}),
            mimeType: hit.mimeType,
            size: hit.size,
            ...(hit.group ? { group: hit.group } : {}),
          });
          if (!att) {
            throw new HttpError(400, 'bad-attachments', `文件无法作为附件发送：${fileId}`);
          }
          resolvedAttachments.push(att);
        }
      }

      const nowIso = new Date(now()).toISOString();
      const runId = `run_${randomBytes(8).toString('hex')}`;
      const userMsgId = `msg_${randomBytes(8).toString('hex')}`;
      const assistantMsgId = `msg_${randomBytes(8).toString('hex')}`;

      // The new message ID is stable across CAS attempts. Track the exact references
      // before the files PUT: even a lost response may mean the lock was written.
      let lockRefs;
      const updated = await updateSessionWithRetry(auth, async (session) => {
        const active = foreground(session);
        const live = active && bucket.liveRuns.get(active.runId);
        // Never mix privacy domains, reuse a disposable CLI, or silently reroute
        // work already claimed by a pre-pool (serial) runner.
        if (active && (active.secret || body.secret || live?.legacy)) {
          throw new HttpError(409, 'run-in-progress', '请等待私密回合或旧版 Runner 完成。');
        }

        const route = newTurnRoute(bucket, requestedRoute ?? session.selectedRoute);
        const routeLabel = getAssistantRouteLabel(route, effectiveRoutes);

        const userMessage = {
          id: userMsgId,
          runId,
          role: 'user',
          content,
          route,
          createdAt: nowIso,
          ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
        };
        const assistantMessage = {
          id: assistantMsgId,
          runId,
          role: 'assistant',
          content: '',
          route,
          routeLabel,
          status: 'pending',
          statusDetail: '等待 Runner 接单…',
          error: null,
          usage: null,
          createdAt: nowIso,
          completedAt: null,
        };

        if (body.secret) {
          markSecret(userMessage);
          markSecret(assistantMessage);
          if (body.oneShot) {
            userMessage.oneShot = true;
            assistantMessage.oneShot = true;
          }
          session.cliSessions = {};
          if (!lockRefs) {
            lockRefs = tempAttachmentRefs([userMessage]);
            await updateTempAttachmentLocks(auth, lockRefs, 'lock');
          }
        }
        const switched = session.selectedRoute !== route;
        session.selectedRoute = route;
        const batchable = m => !m.triggerSource || m.triggerSource === 'user';
        const pending = session.messages.find(m => unfinished(m) && !m.handoffFromBgId && m.status === 'pending' && batchable(m));
        const restart = !pending && live && !live.cancelRequested && batchable(active)
          && !live.usedTool && !live.streamedText;
        const batch = pending || (restart && active);
        if (batch && (batch.secret || body.secret)) throw new HttpError(409, 'run-in-progress', '请等待当前回合结束。');
        let bg;
        if (batch) {
          const oldId = batch.runId;
          const previous = userInput(session, oldId);
          if (new Set([...(previous.attachments || []).map(a => a.fileId), ...requestedFileIds]).size > MAX_ASSISTANT_ATTACHMENTS
            || previous.content.length + content.length + 2 > MAX_ASSISTANT_MESSAGE_CHARS) {
            throw new HttpError(400, 'batch-too-large', '同一批次消息或附件过多。');
          }
          // Single-shot CLIs cannot append to stdin after EOF. Revoke an
          // unproductive claim, rotate its run id and requeue the same bubble.
          const nextId = restart ? runId : oldId;
          for (const m of session.messages) if (m.runId === oldId) m.runId = nextId;
          userMessage.runId = nextId;
          Object.assign(batch, assistantMessage, { id: batch.id, runId: nextId });
          delete batch.claimedAt;
          session.messages.splice(session.messages.indexOf(batch), 0, userMessage);
          if (restart) {
            delete session.cliSessions[live.route];
            promote(session);
          }
          planCompact(session, nowIso, { switched });
          return { userMessage, assistantMessage: batch, route, merged: true, revoked: restart ? oldId : null };
        }
        if (live && batchable(active) && !live.cancelRequested && workers(session).length < maxBackgrounds) {
          bg = demote(session, active, live, nowIso);
        }
        session.messages.push(userMessage, assistantMessage);
        planCompact(session, nowIso, { switched });
        return { userMessage, assistantMessage, route, bg };
      }).catch(async err => {
        if (lockRefs?.length) {
          for (const ref of lockRefs) bucket.pendingPostRollbacks.add(ref);
          // A session PUT can commit even if its response was lost. Only release
          // after checking the current Vault session, never on the exception alone.
          try { await readSessionSafe(auth); } catch { /* retry on the next authenticated read */ }
        }
        throw err;
      });

      const accepted = updated.userMessage.runId;
      if (updated.revoked) {
        clearLiveRun(bucket, updated.revoked);
        bucket.pendingForceNewSession.delete(updated.revoked);
      }
      if (updated.bg) {
        const { runId, bgId, inPlace, messageId } = updated.bg;
        Object.assign(bucket.liveRuns.get(runId), { kind: 'demoted', bgId, inPlace });
        broadcastSse(bucket, 'turn_demoted', { runId, bgId, inPlace, assistantMessageId: messageId });
      }
      if (forceNewSession || updated.revoked) bucket.pendingForceNewSession.set(accepted, true);
      publishPool(bucket, updated);
      broadcastSse(bucket, 'turn_created', {
        runId: accepted, merged: updated.merged, replacesRunId: updated.revoked,
        userMessage: updated.userMessage,
        assistantMessage: updated.assistantMessage,
        selectedRoute: updated.route,
      });

      const [userMessage, assistantMessage] = projectAssistantMessages(
        [updated.userMessage, updated.assistantMessage], getRequestSearchParams(req).get('includeSecret') === '1',
      );
      return {
        ok: true,
        runId: accepted,
        ...(body.oneShot ? { preview: issuePreview(bucket, sessionToken, userMessage, assistantMessage, deadline) } : {}),
        merged: updated.merged,
        ...(updated.revoked ? { replacesRunId: updated.revoked } : {}),
        userMessage,
        assistantMessage,
      };
    }
  }

  // Each Chrome stdio proxy has its own selection. Fence a page across all
  // assistants sharing this account; a foreground lease follows a demotion.
  function tabLease(auth, live, body) {
    if (body.action === 'open') return { ok: true };
    if (!['acquire', 'release', 'check'].includes(body.action)) throw new HttpError(400, 'bad-action', '无效租约操作。');
    const id = String(body.pageId ?? '');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new HttpError(400, 'bad-page-id', '无效标签页。');
    if (body.action === 'acquire') {
      for (const bucket of accounts.get(auth.account.id).values()) {
        for (const other of bucket.liveRuns.values()) {
          if (other !== live && other.pageIds?.has(id)) throw new HttpError(409, 'page-busy', '其他任务正在使用该标签页。');
        }
      }
      live.pageIds.add(id);
    } else if (!live.pageIds.has(id)) {
      throw new HttpError(403, 'not-owner', '禁止访问未租用的标签页。');
    } else if (body.action === 'release') live.pageIds.delete(id);
    if (live.bgId && body.action !== 'check') {
      broadcastSse(getBucket(auth), 'background_progress', { bgId: live.bgId, pageIds: [...live.pageIds] });
    }
    return { ok: true, pageId: id };
  }

  async function handleControl(req, res, action, fromRunner) {
    const token = !fromRunner && requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 128 * 1024);
    if (!isPlainObject(body)) throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    const control = async base => {
      const auth = scopedAuth(base, req, body);
      const bucket = getBucket(auth);
      return withClaimLock(bucket, async () => {
        if (fromRunner) {
          const caller = bucket.liveRuns.get(body.runId);
          if (auth.keyTier !== 'internal' || !caller?.grant || caller.grant !== body.runGrant
            || caller.secret || caller.cancelRequested || caller.interrupt || caller.kind === 'compact'
            || (caller.bgId && action !== 'tab')) {
            throw new HttpError(403, 'not-interact', '无权调用该工具或本轮已结束。');
          }
          caller.usedTool = true;
          if (action === 'tab') return tabLease(auth, caller, body);
        }
        const stamp = new Date(now()).toISOString();
        const outcome = await updateSessionWithRetry(auth, session => {
          const pool = workers(session);
          if (action === 'bg_list') {
            // Runner/MCP callers keep the worker-only view; browsers also see active compact jobs.
            const list = fromRunner ? pool : session.activeBackgrounds;
            return { skipWrite: true, response: { limit: maxBackgrounds,
              active: list.map(b => backgroundView(b, bucket.liveRuns.get(b.runId))),
              recent: (session.recentBackgrounds || []).map(b => backgroundView(b)) } };
          }
          if (action === 'bg_spawn') {
            checkSelectionFields(body, ['instruction', 'subdir', 'runId', 'runGrant']);
            if (pool.length >= maxBackgrounds) throw new HttpError(409, 'pool-full', '后台任务已满。');
            const instruction = typeof body.instruction === 'string' && body.instruction.trim();
            const route = body.route ?? newTurnRoute(bucket, session.selectedRoute);
            if (!instruction || instruction.length > MAX_ASSISTANT_MESSAGE_CHARS || !canSelect(bucket, route)
              || (body.subdir !== undefined && (typeof body.subdir !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(body.subdir)))) {
              throw new HttpError(400, 'bad-task', '请检查指令、模型路线和工作子目录。');
            }
            const bgId = newId('bg');
            session.activeBackgrounds.push({ kind: 'worker', bgId, runId: newId('run'), messageId: newId('msg'),
              instruction, summary: instruction.slice(0, 240), route: route.trim(), subdir: body.subdir, createdAt: stamp,
              status: 'pending', followups: [] });
            return { response: { bgId, status: 'pending' } };
          }
          const bg = pool.find(b => b.bgId === body.bgId);
          if (!bg) {
            const response = completedOutput(session, body.bgId);
            if (response) return { skipWrite: true, response };
            throw new HttpError(404, 'no-task', '找不到后台任务。');
          }
          const live = bucket.liveRuns.get(bg.runId);
          if (action === 'bg_cancel') {
            bg.followups = [];
            bg.interrupt = false;
            const effects = finishBackground(session, bg, live, { status: 'canceled',
              error: typeof body.reason === 'string' ? body.reason.slice(0, 300) : '' }, stamp);
            return { ...effects, revoked: bg.runId, response: { status: 'canceled' } };
          }
          const text = typeof body.message === 'string' && body.message.trim();
          if (!text || text.length > MAX_ASSISTANT_MESSAGE_CHARS || !['interrupt', 'followup'].includes(body.mode)) {
            throw new HttpError(400, 'bad-steer', '请提供补充指令与 followup 或 interrupt 模式。');
          }
          const updatedMessage = freezeDraft(session, bg, live?.streamedText, stamp);
          bg.steered = true;
          const steerEntry = normalizeAssistantSteerRecords([{ mode: body.mode, summary: text, at: stamp }])[0];
          if (steerEntry) {
            bg.steerRecords = [...(Array.isArray(bg.steerRecords) ? bg.steerRecords : []), steerEntry].slice(-20);
          }
          if (bg.status === 'pending') {
            bg.step = [bg.step || bg.instruction, text].join('\n\n');
          } else {
            (bg.followups ??= []).push(text);
            if (body.mode === 'interrupt') bg.interrupt = true;
          }
          if ((bg.step?.length || 0) + (bg.followups || []).join('\n').length > 64_000) {
            throw new HttpError(400, 'steer-too-large', '待处理的补充过长。');
          }
          return { updatedMessage, bg, response: { status: 'queued', mode: body.mode } };
        });
        if (outcome.revoked) clearLiveRun(bucket, outcome.revoked);
        if (outcome.bg) {
          const live = bucket.liveRuns.get(outcome.bg.runId);
          if (live) Object.assign(live, { interrupt: outcome.bg.interrupt, inPlace: false });
        }
        if (outcome.updatedMessage) broadcastSse(bucket, 'complete', { kind: 'turn',
          runId: outcome.updatedMessage.runId, status: 'canceled', message: outcome.updatedMessage });
        if (!outcome.skipWrite) publishPool(bucket, outcome);
        return { ok: true, ...outcome.response };
      });
    };
    sendJson(res, 200, await (fromRunner ? withMcpVaultAuth(req, control) : withVaultAuth(token, control)));
  }

  async function handleCancel(req, res) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readOptionalJsonBody(req, 64 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }
    const targetRunId = typeof body.runId === 'string' && body.runId.trim()
      ? body.runId.trim()
      : null;

    const result = await withVaultAuth(sessionToken, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req, body);
      const bucket = getBucket(auth);

      return withClaimLock(bucket, async () => {
        // 情况 1：任务已被 Runner 认领正在运行（liveRuns 中存在）
        let live = targetRunId ? bucket.liveRuns.get(targetRunId) : null;
        if (!live && !targetRunId && bucket.liveRuns.size > 0) {
          live = [...bucket.liveRuns.values()].find(l => !l.bgId);
        }

        if (live) {
          live.cancelRequested = true;
          if (!live.cancelAt) {
            live.cancelAt = now();
          }
          live.statusDetail = '正在停止生成…';
          broadcastSse(bucket, 'status', {
            runId: live.runId,
            kind: live.kind,
            assistantMessageId: live.assistantMessageId,
            type: 'status',
            status: 'running',
            statusDetail: live.statusDetail,
            detail: live.statusDetail,
            cancelRequested: true,
            route: live.route,
            routeLabel: live.routeLabel,
          });

          if (!live.cancelFallbackTimer) {
            const capturedAuth = auth;
            const capturedLive = live;
            live.cancelFallbackTimer = setTimeout(() => {
              capturedLive.cancelFallbackTimer = null;
              if (closed) return;
              void withClaimLock(bucket, () => finalizeCanceledLiveRun(capturedAuth, bucket, capturedLive)).catch(() => {});
            }, cancelFallbackMs);
          }

          return {
            ok: true,
            runId: live.runId,
            status: 'canceling',
            cancelRequested: true,
          };
        }

        // 情况 2：任务仍在 pending 未被 Runner 取走（或 BFF 重启后孤儿 running），直接原地置 canceled
        const updated = await updateSessionWithRetry(auth, (session) => {
          const msg = [...session.messages].reverse().find(
            (m) =>
              m.role === 'assistant'
              && (m.status === 'pending' || m.status === 'running')
              && !m.handoffFromBgId && (!targetRunId || m.runId === targetRunId),
          );
          if (!msg) {
            const task = compact(session);
            if (task && (targetRunId === task.runId || (!targetRunId && task.status === 'pending'))) {
              finishCompact(session, task, 'canceled');
              return { canceledCompact: task.runId };
            }
            return { skipWrite: true, canceledMessage: null };
          }
          msg.status = 'canceled';
          msg.statusDetail = '';
          msg.completedAt = new Date(now()).toISOString();
          if (session.wakeInput?.runId === msg.runId) delete session.wakeInput;
          return { canceledMessage: { ...msg }, ...settle(session, msg.completedAt) };
        });

        if (updated.canceledMessage) {
          publishPool(bucket, updated);
          bucket.pendingForceNewSession.delete(updated.canceledMessage.runId);
          broadcastSse(bucket, 'complete', {
            runId: updated.canceledMessage.runId,
            kind: 'turn',
            status: 'canceled',
            message: updated.canceledMessage,
            compactSummary: updated.session.compactSummary,
            compactCursor: updated.session.compactCursor,
            board: null,
          });
          return {
            ok: true,
            runId: updated.canceledMessage.runId,
            status: 'canceled',
            cancelRequested: true,
          };
        }

        if (updated.canceledCompact) {
          const runId = updated.canceledCompact;
          publishPool(bucket, updated);
          broadcastSse(bucket, 'complete', {
            runId,
            kind: 'compact',
            status: 'canceled',
            message: null,
          });
          return { ok: true, runId, status: 'canceled', cancelRequested: true };
        }

        return { ok: true, runId: targetRunId, status: 'idle', cancelRequested: false };
      });
    });

    sendJson(res, 200, result);
  }

  async function handleSelectRoute(req, res) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 64 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }
    checkSelectionFields(body);
    const route = typeof body.route === 'string' ? body.route.trim() : '';

    const result = await withVaultAuth(sessionToken, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req, body);
      const bucket = getBucket(auth);
      const effectiveRoutes = getEffectiveRoutes(bucket);
      if (!canSelect(bucket, route)) {
        throw new HttpError(400, 'bad-route', `未知的模型路由：${route || '(空)'}`);
      }

      await withClaimLock(bucket, () => updateSessionWithRetry(auth, session => {
        const switched = session.selectedRoute !== route;
        session.selectedRoute = route;
        planCompact(session, new Date(now()).toISOString(), { switched });
        return {};
      }));
      wakePollWaiters(bucket);

      broadcastSse(bucket, 'route_changed', {
        selectedRoute: route,
        routeLabel: getAssistantRouteLabel(route, effectiveRoutes),
      });

      return { ok: true, selectedRoute: route };
    });

    sendJson(res, 200, result);
  }

  async function handleCompact(req, res) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readOptionalJsonBody(req, 64 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }
    const clearMessages = body.clearMessages === true;

    const result = await withVaultAuth(sessionToken, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req, body);
      const bucket = getBucket(auth);
      await withClaimLock(bucket, () => finalizeTimedOutCancellations(auth, bucket));

      if (clearMessages) return withClaimLock(bucket, async () => {
        const updated = await updateSessionWithRetry(auth, (session) => {
          const active = session.messages.find(
            (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'running'),
          );
          if (active || workers(session).length) {
            throw new HttpError(409, 'run-in-progress', '请先停止当前正在生成的回复再清空对话。');
          }
          delete session.needsRecompact;
          delete session.compactFailedAtMsgId;
          delete session.wakeInput;
          delete session.recentBackgrounds;
          session.activeBackgrounds = [];
          session.handoffInbox = [];
          session.interactEpoch++;
          session.messages = [];
          session.compactSummary = '';
          session.compactCursor = 0;
          session.compactSnapshotMsgId = null;
          session.pendingBase = null;
          session.pendingContextSync = [];
          session.lastDreamedMessageId = null;
          session.cliSessions = {};
          return {};
        });

        for (const live of bucket.liveRuns.values()) if (live.kind === 'compact') clearLiveRun(bucket, live.runId);
        invalidateCache(bucket);
        for (const grant of bucket.previews.values()) dropPreview(bucket, grant);
        broadcastSse(bucket, 'session_cleared', {
          session: updated.session,
        });

        return {
          ok: true,
          cleared: true,
          session: updated.session,
        };
      });

      const { runId } = await withClaimLock(bucket, () => updateSessionWithRetry(auth, session => {
        const existing = compact(session);
        if (existing) return { skipWrite: true, runId: existing.runId };
        if (session.pendingBase) throw new HttpError(409, 'compact-ready', '正在等待本轮结束后接班。');
        const task = planCompact(session, new Date(now()).toISOString(), { manual: true });
        return { runId: task.runId };
      }));
      wakePollWaiters(bucket);
      broadcastSse(bucket, 'status', {
        runId,
        kind: 'compact',
        assistantMessageId: null,
        type: 'status',
        status: 'pending',
        statusDetail: '已请求压缩上下文，等待 Runner 执行…',
        detail: '已请求压缩上下文，等待 Runner 执行…',
      });

      return { ok: true, runId };
    });

    sendJson(res, 200, result);
  }

  function enrichAgentsWithRuntime(accountId, registry) {
    const nowMs = now();
    const accountBuckets = accounts.get(accountId);
    return registry.agents.map((meta) => {
      const bucket = accountBuckets?.get(meta.agentId);
      const runnerLastSeenAt = bucket?.runnerState.lastSeenAt || 0;
      const online = runnerLastSeenAt > 0 && (nowMs - runnerLastSeenAt) < runnerOnlineWindowMs;
      const activeRunsCount = bucket ? bucket.liveRuns.size : 0;
      const hasForegroundRun = Boolean(
        bucket && [...bucket.liveRuns.values()].some((l) => l.kind === 'turn' && !l.bgId),
      );
      const persistedSeenMs = meta.lastSeenAt ? Date.parse(meta.lastSeenAt) : NaN;
      const latestSeenMs = Math.max(
        Number.isFinite(persistedSeenMs) ? persistedSeenMs : 0,
        runnerLastSeenAt,
      );
      return {
        ...meta,
        lastSeenAt: latestSeenMs > 0 ? new Date(latestSeenMs).toISOString() : null,
        online,
        runnerLastSeenAt: runnerLastSeenAt > 0 ? runnerLastSeenAt : null,
        activeRunsCount,
        hasForegroundRun,
      };
    });
  }

  async function readAgentsRegistrySafe(baseAuth) {
    const defaultAuth = { ...baseAuth, agentId: DEFAULT_ASSISTANT_AGENT_ID };
    await ensureDefaultAgent(defaultAuth);
    const store = makeBffHistoryStore(defaultAuth);
    const snap = await store.read(ASSISTANT_AGENTS_KEY);
    if (snap.exists && !Array.isArray(snap.payload?.agents)) {
      throw new VaultUnreadableError('Assistant 注册表格式异常。', 'corrupt');
    }
    const nowIso = new Date(now()).toISOString();
    const registry = normalizeAssistantAgentsRegistry(snap.payload, nowIso);
    return { version: snap.version, exists: snap.exists, registry };
  }

  async function updateAgentsRegistryWithRetry(baseAuth, mutator, maxAttempts = 4) {
    const defaultAuth = { ...baseAuth, agentId: DEFAULT_ASSISTANT_AGENT_ID };
    const store = makeBffHistoryStore(defaultAuth);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const snap = await readAgentsRegistrySafe(baseAuth);
      const working = structuredClone(snap.registry);
      const outcome = mutator(working);
      if (outcome && outcome.skipWrite) {
        return { version: snap.version, registry: working, ...outcome };
      }
      working.version = 1;
      working.updatedAt = new Date(now()).toISOString();
      try {
        const putRes = await store.write(ASSISTANT_AGENTS_KEY, snap.version, working);
        return { version: putRes.version, registry: working, ...(outcome || {}) };
      } catch (err) {
        if (err instanceof VaultConflictError && attempt < maxAttempts - 1) {
          continue;
        }
        throw err;
      }
    }
    throw new HttpError(409, 'conflict', '助手注册表并发更新冲突，请重试。');
  }

  function cleanAgentTitle(raw) {
    if (typeof raw !== 'string') return '';
    return raw.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
  }

  function generateAgentId(hostKind, existingIds) {
    const prefix = hostKind === 'windows' ? 'win' : hostKind === 'custom' ? 'agent' : 'cloud';
    for (let i = 0; i < 16; i++) {
      const candidate = `${prefix}-${randomBytes(4).toString('hex')}`;
      if (!existingIds.has(candidate)) return candidate;
    }
    return `${prefix}-${randomBytes(6).toString('hex')}`;
  }

  async function handleGetAgents(req, res) {
    const sessionToken = requireSessionToken(req);
    const result = await withVaultAuth(sessionToken, async (baseAuth) => {
      const { registry } = await readAgentsRegistrySafe(baseAuth);
      return {
        ok: true,
        defaultAgentId: registry.defaultAgentId,
        updatedAt: registry.updatedAt,
        agents: enrichAgentsWithRuntime(baseAuth.account.id, registry),
      };
    });
    sendJson(res, 200, result);
  }

  async function handleCreateAgent(req, res) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 32 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }

    const title = cleanAgentTitle(body.title);
    if (!title || title.length > MAX_ASSISTANT_AGENT_TITLE_CHARS) {
      throw new HttpError(400, 'bad-title', `助手名称必须非空且不超过 ${MAX_ASSISTANT_AGENT_TITLE_CHARS} 字。`);
    }

    const rawHostKind = body.hostKind !== undefined && body.hostKind !== null && body.hostKind !== ''
      ? String(body.hostKind).trim()
      : 'cloud';
    if (!isAssistantHostKind(rawHostKind)) {
      throw new HttpError(400, 'bad-host-kind', 'hostKind 必须为 cloud、windows 或 custom。');
    }

    let requestedAgentId = null;
    if (body.agentId !== undefined && body.agentId !== null && body.agentId !== '') {
      try {
        requestedAgentId = normalizeAssistantAgentId(body.agentId);
      } catch (err) {
        throw new HttpError(400, 'bad-agent-id', err.message);
      }
    }

    let deviceSlug = null;
    if (body.deviceSlug !== undefined && body.deviceSlug !== null && body.deviceSlug !== '') {
      if (typeof body.deviceSlug !== 'string') {
        throw new HttpError(400, 'bad-device-slug', 'deviceSlug 必须是字符串。');
      }
      const cleanedSlug = body.deviceSlug.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
      if (cleanedSlug.length > MAX_ASSISTANT_AGENT_DEVICE_SLUG_CHARS) {
        throw new HttpError(400, 'bad-device-slug', `deviceSlug 不能超过 ${MAX_ASSISTANT_AGENT_DEVICE_SLUG_CHARS} 字。`);
      }
      deviceSlug = cleanedSlug || null;
    }

    const result = await withVaultAuth(sessionToken, async (baseAuth) => {
      const nowIso = new Date(now()).toISOString();
      const outcome = await updateAgentsRegistryWithRetry(baseAuth, (registry) => {
        if (registry.agents.length >= MAX_ASSISTANT_AGENTS) {
          throw new HttpError(400, 'agent-limit', `长期助手数量已达上限（${MAX_ASSISTANT_AGENTS} 个）。`);
        }
        const existingIds = new Set(registry.agents.map((a) => a.agentId));
        const agentId = requestedAgentId || generateAgentId(rawHostKind, existingIds);
        if (existingIds.has(agentId)) {
          throw new HttpError(409, 'agent-exists', `助手 ID 已存在：${agentId}`);
        }
        const meta = {
          agentId,
          title,
          hostKind: rawHostKind,
          ...(deviceSlug ? { deviceSlug } : {}),
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        registry.agents.push(meta);
        return { created: meta };
      });
      const enriched = enrichAgentsWithRuntime(baseAuth.account.id, outcome.registry);
      return {
        ok: true,
        agent: enriched.find((a) => a.agentId === outcome.created.agentId) || outcome.created,
        defaultAgentId: outcome.registry.defaultAgentId,
        updatedAt: outcome.registry.updatedAt,
        agents: enriched,
      };
    });

    sendJson(res, 201, result);
  }

  async function handlePatchAgent(req, res, rawAgentIdFromPath = null) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 32 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }

    let pathAgentId = null;
    if (rawAgentIdFromPath !== null) {
      let decoded;
      try {
        decoded = decodeURIComponent(rawAgentIdFromPath);
      } catch {
        throw new HttpError(400, 'bad-agent-id', '助手标识编码不合法。');
      }
      try {
        pathAgentId = normalizeAssistantAgentId(decoded);
      } catch (err) {
        throw new HttpError(400, 'bad-agent-id', err.message);
      }
    }

    let bodyAgentId = null;
    if (body.agentId !== undefined && body.agentId !== null && body.agentId !== '') {
      try {
        bodyAgentId = normalizeAssistantAgentId(body.agentId);
      } catch (err) {
        throw new HttpError(400, 'bad-agent-id', err.message);
      }
    }

    if (pathAgentId && bodyAgentId && pathAgentId !== bodyAgentId) {
      throw new HttpError(400, 'bad-agent-id', 'agentId 不一致。');
    }
    const targetAgentId = pathAgentId || bodyAgentId;
    if (!targetAgentId) {
      throw new HttpError(400, 'bad-agent-id', '缺少目标 agentId。');
    }

    const result = await withVaultAuth(sessionToken, async (baseAuth) => {
      const nowIso = new Date(now()).toISOString();
      const outcome = await updateAgentsRegistryWithRetry(baseAuth, (registry) => {
        const idx = registry.agents.findIndex((a) => a.agentId === targetAgentId);
        if (idx < 0) {
          throw new HttpError(404, 'agent-not-found', `长期助手不存在：${targetAgentId}`);
        }
        const cur = registry.agents[idx];
        let nextTitle = cur.title;
        if (body.title !== undefined) {
          const cleaned = cleanAgentTitle(body.title);
          if (!cleaned || cleaned.length > MAX_ASSISTANT_AGENT_TITLE_CHARS) {
            throw new HttpError(400, 'bad-title', `助手名称必须非空且不超过 ${MAX_ASSISTANT_AGENT_TITLE_CHARS} 字。`);
          }
          nextTitle = cleaned;
        }
        let nextHostKind = cur.hostKind;
        if (body.hostKind !== undefined) {
          const cleanedKind = typeof body.hostKind === 'string' ? body.hostKind.trim() : '';
          if (!isAssistantHostKind(cleanedKind)) {
            throw new HttpError(400, 'bad-host-kind', 'hostKind 必须为 cloud、windows 或 custom。');
          }
          if (targetAgentId === DEFAULT_ASSISTANT_AGENT_ID && cleanedKind !== 'cloud') {
            throw new HttpError(400, 'bad-host-kind', '默认云端助手 hostKind 必须保持为 cloud。');
          }
          nextHostKind = cleanedKind;
        }
        let nextDeviceSlug = cur.deviceSlug;
        if (body.deviceSlug !== undefined) {
          if (body.deviceSlug === null || body.deviceSlug === '') {
            nextDeviceSlug = undefined;
          } else if (typeof body.deviceSlug === 'string') {
            const cleanedSlug = body.deviceSlug.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
            if (cleanedSlug.length > MAX_ASSISTANT_AGENT_DEVICE_SLUG_CHARS) {
              throw new HttpError(400, 'bad-device-slug', `deviceSlug 不能超过 ${MAX_ASSISTANT_AGENT_DEVICE_SLUG_CHARS} 字。`);
            }
            nextDeviceSlug = cleanedSlug || undefined;
          } else {
            throw new HttpError(400, 'bad-device-slug', 'deviceSlug 必须是字符串。');
          }
        }
        const updated = {
          ...cur,
          title: nextTitle,
          hostKind: nextHostKind,
          updatedAt: nowIso,
        };
        if (nextDeviceSlug) updated.deviceSlug = nextDeviceSlug;
        else delete updated.deviceSlug;
        registry.agents[idx] = updated;
        if (body.setDefault === true) {
          registry.defaultAgentId = targetAgentId;
        }
        return { updated };
      });
      const enriched = enrichAgentsWithRuntime(baseAuth.account.id, outcome.registry);
      return {
        ok: true,
        agent: enriched.find((a) => a.agentId === targetAgentId) || outcome.updated,
        defaultAgentId: outcome.registry.defaultAgentId,
        updatedAt: outcome.registry.updatedAt,
        agents: enriched,
      };
    });

    sendJson(res, 200, result);
  }

  function trackedDocTitle(scope, agentId) {
    if (scope === 'secret') return `私密态势板 (${agentId})`;
    if (scope === 'sysctx') return `私有设定 (${agentId})`;
    return `普通态势板 (${agentId})`;
  }

  async function handleGetBoard(req, res, history) {
    const sessionToken = requireSessionToken(req);
    const scope = resolveBoardScope(req, null);
    assertSecretBoardAccess(req, null, scope);
    const result = await withVaultAuth(sessionToken, async baseAuth => {
      const auth = scopedAuth(baseAuth, req);
      return withBoardLock(auth, async store => {
        const board = await loadBoard(auth, store);
        if (!history) return { ok: true, scope, board };
        const ledger = await boardLedger(store, board, { readOnly: true });
        const versions = formatLedgerHistoryEntries(ledger);
        return {
          ok: true,
          scope,
          id: store.itemId,
          kind: 'doc',
          title: trackedDocTitle(scope, auth.agentId),
          version: board.version,
          total: versions.length,
          versions,
          ledger,
        };
      }, scope);
    });
    sendJson(res, 200, result);
  }

  async function handleGetTrackedVersion(req, res, rawVersion, { kind }) {
    const sessionToken = requireSessionToken(req);
    const scope = kind === 'sysctx' ? 'sysctx' : resolveBoardScope(req, null);
    if (kind === 'board') assertSecretBoardAccess(req, null, scope);
    if (!/^\d+$/.test(String(rawVersion || '')) || Number(rawVersion) < 1) {
      throw new HttpError(400, 'bad-version', '版本号必须是正整数。');
    }
    const versionNum = Number(rawVersion);
    const result = await withVaultAuth(sessionToken, async baseAuth => {
      const auth = scopedAuth(baseAuth, req);
      return withBoardLock(auth, async store => {
        const doc = await loadBoard(auth, store);
        const ledger = await boardLedger(store, doc, { readOnly: true });
        const rec = reconstructVersion(ledger, versionNum);
        if (!rec) {
          throw new HttpError(404, 'no-version', `找不到第 ${versionNum} 版。`);
        }
        return {
          ok: true,
          ...(kind === 'board' ? { scope } : {}),
          agentId: auth.agentId,
          id: store.itemId,
          kind: 'doc',
          version: rec.commit.version,
          updatedAt: rec.commit.updatedAt ?? null,
          writer: rec.commit.writer ?? null,
          who: formatBoardHistoryWho(rec.commit.writer),
          summary: rec.commit.summary || '历史同步快照',
          deleted: false,
          source: 'ledger',
          payload: { text: rec.payload.text },
        };
      }, scope);
    });
    sendJson(res, 200, result);
  }

  async function handleGetTrackedDiff(req, res, { kind }) {
    const sessionToken = requireSessionToken(req);
    const scope = kind === 'sysctx' ? 'sysctx' : resolveBoardScope(req, null);
    if (kind === 'board') assertSecretBoardAccess(req, null, scope);
    const searchParams = getRequestSearchParams(req);
    const rawFrom = searchParams.get('from');
    const rawTo = searchParams.get('to');
    const rawContext = searchParams.get('context');

    if (!rawFrom || !/^\d+$/.test(rawFrom) || Number(rawFrom) < 1) {
      throw new HttpError(400, 'bad-version', '参数 from 必须是正整数版本号。');
    }
    const fromVersion = Number(rawFrom);
    let toVersionArg = null;
    if (rawTo !== null && rawTo !== '') {
      if (!/^\d+$/.test(rawTo) || Number(rawTo) < 1) {
        throw new HttpError(400, 'bad-version', '参数 to 必须是正整数版本号。');
      }
      toVersionArg = Number(rawTo);
    }
    let contextLines = 3;
    if (rawContext !== null && rawContext !== '') {
      if (!/^\d+$/.test(rawContext)) {
        throw new HttpError(400, 'bad-context', '参数 context 必须是非负整数。');
      }
      contextLines = Math.max(0, Math.min(20, Number(rawContext)));
    }

    const result = await withVaultAuth(sessionToken, async baseAuth => {
      const auth = scopedAuth(baseAuth, req);
      return withBoardLock(auth, async store => {
        const doc = await loadBoard(auth, store);
        const ledger = await boardLedger(store, doc, { readOnly: true });
        const fromRec = reconstructVersion(ledger, fromVersion);
        if (!fromRec) {
          throw new HttpError(404, 'no-version', `找不到第 ${fromVersion} 版。`);
        }
        let toVersion = doc.version;
        let toText = doc.text;
        if (toVersionArg !== null) {
          const toRec = reconstructVersion(ledger, toVersionArg);
          if (!toRec) {
            throw new HttpError(404, 'no-version', `找不到第 ${toVersionArg} 版。`);
          }
          toVersion = toRec.commit.version;
          toText = toRec.payload.text;
        } else if (!toVersion) {
          throw new HttpError(404, 'not-found', '当前尚未保存任何版本。');
        }
        const diff = computeDocDiff(fromRec.payload.text, toText, {
          fromVersion,
          toVersion,
          contextLines,
        });
        return {
          ok: true,
          ...(kind === 'board' ? { scope } : {}),
          agentId: auth.agentId,
          id: store.itemId,
          kind: 'doc',
          fromVersion,
          toVersion,
          diff,
        };
      }, scope);
    });
    sendJson(res, 200, result);
  }

  async function handlePutBoard(req, res, restore = false) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 128 * 1024);
    if (!isPlainObject(body)) throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    const scope = resolveBoardScope(req, body);
    assertSecretBoardAccess(req, body, scope);
    const text = 'text' in body ? body.text : body.content;
    const restoreTarget = restore ? ('version' in body ? body.version : body.targetVersion) : undefined;
    const ifVersionVal = 'ifVersion' in body ? body.ifVersion : ('baseVersion' in body ? body.baseVersion : undefined);
    if (restore) {
      if (!Number.isSafeInteger(restoreTarget) || restoreTarget < 1) throw new HttpError(400, 'bad-version', 'version 必须为正整数。');
    } else if (typeof text !== 'string') {
      throw new HttpError(400, 'bad-board-content', 'text 或 content 必须是字符串。');
    } else if (text.length > MAX_ASSISTANT_SHAREBOARD_CHARS) {
      throw new HttpError(400, 'board-too-large', `态势板内容不能超过 ${MAX_ASSISTANT_SHAREBOARD_CHARS} 字符。`);
    }
    if (ifVersionVal !== undefined && (!Number.isSafeInteger(ifVersionVal) || ifVersionVal < 0)) {
      throw new HttpError(400, 'bad-version', 'ifVersion 必须为非负整数。');
    }
    if ('summary' in body && typeof body.summary !== 'string') throw new HttpError(400, 'bad-summary', 'summary 必须是字符串。');
    const result = await withVaultAuth(sessionToken, async baseAuth => {
      const auth = scopedAuth(baseAuth, req, body);
      const board = await updateBoardWithRetry(auth, {
        scope,
        text, ifVersion: ifVersionVal, restoreVersion: restore ? restoreTarget : undefined,
        summary: body.summary || (restore ? `恢复态势板 v${restoreTarget}` : ''),
        writer: { kind: 'user', name: 'AI Desk Web', ...(auth.loginId ? { loginId: auth.loginId } : {}) },
      });
      broadcastSse(getBucket(auth), scope === 'secret' ? 'secret_board_updated' : 'board_updated', { board });
      return { ok: true, scope, ...(restore ? { restoredFrom: restoreTarget } : {}), board };
    });
    sendJson(res, 200, result);
  }

  async function handleGetSysctx(req, res, history) {
    const sessionToken = requireSessionToken(req);
    const result = await withVaultAuth(sessionToken, async baseAuth => {
      const auth = scopedAuth(baseAuth, req);
      return withBoardLock(auth, async store => {
        const sysctx = await loadBoard(auth, store);
        if (!history) return { ok: true, agentId: auth.agentId, sysctx };
        const ledger = await boardLedger(store, sysctx, { readOnly: true });
        const versions = formatLedgerHistoryEntries(ledger);
        return {
          ok: true,
          agentId: auth.agentId,
          id: store.itemId,
          kind: 'doc',
          title: trackedDocTitle('sysctx', auth.agentId),
          version: sysctx.version,
          total: versions.length,
          versions,
          ledger,
        };
      }, 'sysctx');
    });
    sendJson(res, 200, result);
  }

  async function handlePutSysctx(req, res, restore = false) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 128 * 1024);
    if (!isPlainObject(body)) throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    const text = 'text' in body ? body.text : body.content;
    const restoreTarget = restore ? ('version' in body ? body.version : body.targetVersion) : undefined;
    const ifVersionVal = 'ifVersion' in body ? body.ifVersion : ('baseVersion' in body ? body.baseVersion : undefined);
    if (restore) {
      if (!Number.isSafeInteger(restoreTarget) || restoreTarget < 1) throw new HttpError(400, 'bad-version', 'version 必须为正整数。');
    } else if (typeof text !== 'string') {
      throw new HttpError(400, 'bad-sysctx-content', 'text 或 content 必须是字符串。');
    } else if (text.length > MAX_ASSISTANT_SYSCTX_CHARS) {
      throw new HttpError(400, 'sysctx-too-large', `私有设定内容不能超过 ${MAX_ASSISTANT_SYSCTX_CHARS} 字符。`);
    }
    if (ifVersionVal !== undefined && (!Number.isSafeInteger(ifVersionVal) || ifVersionVal < 0)) {
      throw new HttpError(400, 'bad-version', 'ifVersion 必须为非负整数。');
    }
    if ('summary' in body && typeof body.summary !== 'string') throw new HttpError(400, 'bad-summary', 'summary 必须是字符串。');
    const result = await withVaultAuth(sessionToken, async baseAuth => {
      const auth = scopedAuth(baseAuth, req, body);
      const sysctx = await updateBoardWithRetry(auth, {
        scope: 'sysctx',
        text,
        ifVersion: ifVersionVal,
        restoreVersion: restore ? restoreTarget : undefined,
        summary: body.summary || (restore ? `恢复私有设定 v${restoreTarget}` : ''),
        writer: { kind: 'user', name: 'AI Desk Web', ...(auth.loginId ? { loginId: auth.loginId } : {}) },
      });
      broadcastSse(getBucket(auth), 'sysctx_updated', { sysctx });
      return { ok: true, agentId: auth.agentId, ...(restore ? { restoredFrom: restoreTarget } : {}), sysctx };
    });
    sendJson(res, 200, result);
  }

  async function handleListSchedules(req, res) {
    const sessionToken = requireSessionToken(req);
    const result = await withVaultAuth(sessionToken, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req);
      const snap = await readSchedulesSafe(auth);
      return {
        ok: true,
        schedules: snap.doc.items,
        updatedAt: snap.doc.updatedAt,
      };
    });
    sendJson(res, 200, result);
  }

  async function handleCreateSchedule(req, res) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 128 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }
    checkSelectionFields(body, scheduleFields);

    const rawTitle = typeof body.title === 'string'
      ? body.title.replace(/[\r\n\0]+/g, ' ').trim()
      : '';
    if (!rawTitle || rawTitle.length > MAX_SCHEDULE_TITLE_CHARS) {
      throw new HttpError(400, 'bad-title', `计划任务标题必须非空且不超过 ${MAX_SCHEDULE_TITLE_CHARS} 字。`);
    }

    const rawPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!rawPrompt || rawPrompt.length > MAX_SCHEDULE_PROMPT_CHARS) {
      throw new HttpError(400, 'bad-prompt', `执行指令 prompt 必须非空且不超过 ${MAX_SCHEDULE_PROMPT_CHARS} 字。`);
    }

    const triggerType = typeof body.triggerType === 'string' ? body.triggerType.trim() : '';
    const tz = typeof body.tz === 'string' && body.tz.trim() ? body.tz.trim() : DEFAULT_SCHEDULE_TZ;
    const requestedRoute = body.route !== undefined && body.route !== null && body.route !== ''
      ? body.route
      : null;

    const result = await withVaultAuth(sessionToken, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req, body);
      const bucket = getBucket(auth);
      const effectiveRoutes = getEffectiveRoutes(bucket);
      if (requestedRoute !== null && !canSelect(bucket, requestedRoute)) {
        throw new HttpError(400, 'bad-route', `未知的模型路由：${String(requestedRoute)}`);
      }

      const nowMs = now();
      const nowIso = new Date(nowMs).toISOString();
      const validatedTrigger = validateScheduleTriggerInput(
        {
          triggerType,
          at: body.at,
          cron: body.cron,
          intervalMinutes: body.intervalMinutes,
          tz,
        },
        nowMs,
      );

      const outcome = await updateSchedulesWithRetry(auth, (doc) => {
        if (doc.items.length >= MAX_ASSISTANT_SCHEDULES) {
          throw new HttpError(400, 'schedule-limit', `计划任务数量已达上限（${MAX_ASSISTANT_SCHEDULES} 条）。`);
        }
        const existingIds = new Set(doc.items.map((it) => it.id));
        const newItem = {
          id: generateScheduleId(existingIds),
          title: rawTitle,
          triggerType,
          at: validatedTrigger.at,
          cron: validatedTrigger.cron,
          intervalMinutes: validatedTrigger.intervalMinutes,
          tz,
          prompt: rawPrompt,
          route: requestedRoute ? String(requestedRoute).trim() : null,
          status: 'active',
          nextRunAt: validatedTrigger.nextRunAt,
          runCount: 0,
          lastRunAt: null,
          lastStatus: null,
          lastResult: null,
          source: 'user',
          sourceRef: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        doc.items.push(newItem);
        return { created: newItem };
      });

      notifySchedulesChanged(bucket, outcome.doc, { wakeRunner: true });

      return {
        ok: true,
        schedule: outcome.created,
        schedules: outcome.doc.items,
        updatedAt: outcome.doc.updatedAt,
      };
    });

    sendJson(res, 201, result);
  }

  async function handlePatchSchedule(req, res, rawId) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const id = decodeScheduleIdParam(rawId);
    const body = await readJsonBodyWithLimit(req, 128 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }
    checkSelectionFields(body, scheduleFields);

    const result = await withVaultAuth(sessionToken, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req, body);
      const bucket = getBucket(auth);
      const effectiveRoutes = getEffectiveRoutes(bucket);
      const nowMs = now();
      const nowIso = new Date(nowMs).toISOString();

      const outcome = await updateSchedulesWithRetry(auth, (doc) => {
        const idx = doc.items.findIndex((it) => it.id === id);
        if (idx < 0) {
          throw new HttpError(404, 'schedule-not-found', `计划任务不存在：${id}`);
        }
        const cur = doc.items[idx];

        let title = cur.title;
        if (body.title !== undefined) {
          if (typeof body.title !== 'string') {
            throw new HttpError(400, 'bad-title', 'title 必须是字符串。');
          }
          const clean = body.title.replace(/[\r\n\0]+/g, ' ').trim();
          if (!clean || clean.length > MAX_SCHEDULE_TITLE_CHARS) {
            throw new HttpError(400, 'bad-title', `title 必须非空且不超过 ${MAX_SCHEDULE_TITLE_CHARS} 字。`);
          }
          title = clean;
        }

        let prompt = cur.prompt;
        if (body.prompt !== undefined) {
          if (typeof body.prompt !== 'string') {
            throw new HttpError(400, 'bad-prompt', 'prompt 必须是字符串。');
          }
          const clean = body.prompt.trim();
          if (!clean || clean.length > MAX_SCHEDULE_PROMPT_CHARS) {
            throw new HttpError(400, 'bad-prompt', `prompt 必须非空且不超过 ${MAX_SCHEDULE_PROMPT_CHARS} 字。`);
          }
          prompt = clean;
        }

        let route = cur.route;
        if (body.route !== undefined) {
          if (body.route === null || body.route === '') {
            route = null;
          } else if (body.route === cur.route || canSelect(bucket, body.route)) {
            route = String(body.route).trim();
          } else {
            throw new HttpError(400, 'bad-route', `未知的模型路由：${String(body.route)}`);
          }
        }

        let status = cur.status;
        if (body.status !== undefined) {
          if (typeof body.status !== 'string' || !isAssistantScheduleStatus(body.status.trim())) {
            throw new HttpError(400, 'bad-status', `无效的状态值：${String(body.status)}`);
          }
          status = body.status.trim();
        }

        const triggerType = body.triggerType !== undefined
          ? String(body.triggerType).trim()
          : cur.triggerType;
        const tz = body.tz !== undefined
          ? String(body.tz).trim()
          : cur.tz;
        const at = body.at !== undefined ? body.at : cur.at;
        const cron = body.cron !== undefined ? body.cron : cur.cron;
        const intervalMinutes = body.intervalMinutes !== undefined ? body.intervalMinutes : cur.intervalMinutes;

        const validatedTrigger = validateScheduleTriggerInput(
          { triggerType, at, cron, intervalMinutes, tz },
          nowMs,
        );

        const nextItem = {
          ...cur,
          title,
          triggerType,
          at: validatedTrigger.at,
          cron: validatedTrigger.cron,
          intervalMinutes: validatedTrigger.intervalMinutes,
          tz,
          prompt,
          route,
          status,
          nextRunAt: status === 'active' ? validatedTrigger.nextRunAt : null,
          updatedAt: nowIso,
        };
        doc.items[idx] = nextItem;
        return { updated: nextItem };
      });

      notifySchedulesChanged(bucket, outcome.doc, { wakeRunner: true });

      return {
        ok: true,
        schedule: outcome.updated,
        schedules: outcome.doc.items,
        updatedAt: outcome.doc.updatedAt,
      };
    });

    sendJson(res, 200, result);
  }

  async function handleDeleteSchedule(req, res, rawId) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: false });
    const body = await readOptionalJsonBody(req, 64 * 1024);
    const id = decodeScheduleIdParam(rawId);

    const result = await withVaultAuth(sessionToken, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req, body);
      const bucket = getBucket(auth);
      const outcome = await updateSchedulesWithRetry(auth, (doc) => {
        const idx = doc.items.findIndex((it) => it.id === id);
        if (idx < 0) {
          throw new HttpError(404, 'schedule-not-found', `计划任务不存在：${id}`);
        }
        doc.items.splice(idx, 1);
        return { deletedId: id };
      });

      notifySchedulesChanged(bucket, outcome.doc, { wakeRunner: true });

      return {
        ok: true,
        deleted: true,
        id: outcome.deletedId,
        schedules: outcome.doc.items,
        updatedAt: outcome.doc.updatedAt,
      };
    });

    sendJson(res, 200, result);
  }

  async function handleRunScheduleNow(req, res, rawId) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: false });
    const body = await readOptionalJsonBody(req, 64 * 1024);
    const id = decodeScheduleIdParam(rawId);

    const result = await withVaultAuth(sessionToken, async (baseAuth) => {
      const auth = scopedAuth(baseAuth, req, body);
      const bucket = getBucket(auth);
      await withClaimLock(bucket, () => finalizeTimedOutCancellations(auth, bucket));
      const effectiveRoutes = getEffectiveRoutes(bucket);
      const nowMs = now();
      const nowIso = new Date(nowMs).toISOString();

      const schedSnap = await readSchedulesSafe(auth);
      const target = schedSnap.doc.items.find((it) => it.id === id);
      if (!target) {
        throw new HttpError(404, 'schedule-not-found', `计划任务不存在：${id}`);
      }

      const runId = `run_${randomBytes(8).toString('hex')}`;
      const userMsgId = `msg_${randomBytes(8).toString('hex')}`;
      const assistantMsgId = `msg_${randomBytes(8).toString('hex')}`;
      const content = `[计划任务立即触发] ${target.title}\n${target.prompt}`;

      const updated = await updateSessionWithRetry(auth, async (session) => {
        const active = session.messages.find(
          (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'running'),
        );
        if (active) {
          throw new HttpError(409, 'run-in-progress', '当前有正在生成的回复，请等待完成或先点击停止生成。');
        }

        const route = scheduleRoute(bucket, target.route, session.selectedRoute);
        const routeLabel = getAssistantRouteLabel(route, effectiveRoutes);

        const userMessage = {
          id: userMsgId,
          runId,
          role: 'user',
          content,
          route,
          createdAt: nowIso,
          triggerSource: 'schedule',
          scheduleId: target.id,
          scheduleTitle: target.title,
        };
        const assistantMessage = {
          id: assistantMsgId,
          runId,
          role: 'assistant',
          content: '',
          route,
          routeLabel,
          status: 'pending',
          statusDetail: '等待 Runner 接单…',
          error: null,
          usage: null,
          createdAt: nowIso,
          completedAt: null,
          triggerSource: 'schedule',
          scheduleId: target.id,
          scheduleTitle: target.title,
        };

        session.messages.push(userMessage, assistantMessage);
        return { userMessage, assistantMessage, route };
      });

      const schedOutcome = await updateSchedulesWithRetry(auth, (doc) => {
        const item = doc.items.find((it) => it.id === id);
        if (!item) return { skipWrite: true, updatedSchedule: target };
        item.runCount = (Number(item.runCount) || 0) + 1;
        item.lastRunAt = nowIso;
        item.updatedAt = nowIso;
        return { updatedSchedule: { ...item } };
      });

      broadcastSse(bucket, 'turn_created', {
        runId,
        userMessage: updated.userMessage,
        assistantMessage: updated.assistantMessage,
        selectedRoute: updated.session.selectedRoute,
      });
      notifySchedulesChanged(bucket, schedOutcome.doc, { wakeRunner: true });

      return {
        ok: true,
        runId,
        userMessage: updated.userMessage,
        assistantMessage: updated.assistantMessage,
        schedule: schedOutcome.updatedSchedule,
      };
    });

    sendJson(res, 201, result);
  }

  // ===================== 路由分发与资源回收 =====================

  async function handleRequest(req, res, pathname) {
    const held = new Set();
    leases.set(req, held);
    try {
      return await dispatch(req, res, pathname);
    } finally {
      leases.delete(req);
      for (const bucket of held) {
        bucket.requests--;
        bucket.lastUsed = now();
      }
    }
  }

  async function dispatch(req, res, pathname) {
    if (!pathname.startsWith('/api/ai-desk/assistant/')) {
      return false;
    }

    const command = /^\/api\/ai-desk\/assistant\/(runner\/)?(bg_spawn|bg_list|bg_steer|bg_cancel|tab)$/.exec(pathname);
    if (command && (command[1] || command[2] !== 'tab')) {
      if (req.method !== 'POST') sendJson(res, 405, { ok: false, code: 'method-not-allowed' });
      else await handleControl(req, res, command[2], Boolean(command[1]));
      return true;
    }

    // Runner 桥接路由（Bearer mcpk_...）
    if (pathname === '/api/ai-desk/assistant/runner/poll') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        return true;
      }
      await handleRunnerPoll(req, res);
      return true;
    }
    if (pathname === '/api/ai-desk/assistant/runner/event') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        return true;
      }
      await handleRunnerEvent(req, res);
      return true;
    }
    if (pathname === '/api/ai-desk/assistant/runner/complete') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        return true;
      }
      await handleRunnerComplete(req, res);
      return true;
    }
    if (pathname === '/api/ai-desk/assistant/runner/history') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        return true;
      }
      await handleRunnerHistory(req, res);
      return true;
    }
    if (pathname === '/api/ai-desk/assistant/runner/schedule/trigger') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        return true;
      }
      await handleRunnerScheduleTrigger(req, res);
      return true;
    }
    if (pathname === '/api/ai-desk/assistant/runner/schedules/import') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        return true;
      }
      await handleRunnerSchedulesImport(req, res);
      return true;
    }

    // 浏览器同域接口（Cookie vh_session + CSRF）
    if (pathname === '/api/ai-desk/assistant/agents') {
      if (req.method === 'GET') {
        await handleGetAgents(req, res);
        return true;
      }
      if (req.method === 'POST') {
        await handleCreateAgent(req, res);
        return true;
      }
      if (req.method === 'PATCH') {
        await handlePatchAgent(req, res, null);
        return true;
      }
      sendJson(
        res,
        405,
        { ok: false, code: 'method-not-allowed', message: '仅支持 GET、POST 或 PATCH。' },
        { allow: 'GET, POST, PATCH' },
      );
      return true;
    }
    const agentItemMatch = /^\/api\/ai-desk\/assistant\/agents\/([^/]+)$/.exec(pathname);
    if (agentItemMatch) {
      if (req.method !== 'PATCH') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 PATCH。' }, { allow: 'PATCH' });
        return true;
      }
      await handlePatchAgent(req, res, agentItemMatch[1]);
      return true;
    }

    if (pathname === '/api/ai-desk/assistant/state') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        return true;
      }
      await handleGetState(req, res);
      return true;
    }
    if (pathname === '/api/ai-desk/assistant/stream') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        return true;
      }
      await handleStream(req, res);
      return true;
    }
    if (pathname === '/api/ai-desk/assistant/messages/secret' || pathname === '/api/ai-desk/assistant/history') {
      if (req.method !== 'POST') throw new HttpError(405, 'method-not-allowed', '仅支持 POST。');
      if (pathname.endsWith('/secret')) await handleSecret(req, res);
      else {
        const args = await readJsonBodyWithLimit(req, 16384);
        if (!isPlainObject(args)) throw new HttpError(400, 'bad-json', '需要查询参数。');
        const result = await withMcpVaultAuth(req, auth => {
          const scoped = scopedAuth(auth, req, args);
          return readAssistantHistory(makeBffHistoryStore(scoped), { ...args, agentId: scoped.agentId })
            .catch(err => {
              if (err instanceof TypeError) throw new HttpError(400, 'bad-query', '历史查询参数有误。');
              throw err;
            });
        });
        sendJson(res, 200, { ok: true, ...result });
      }
      return true;
    }
    if (pathname === '/api/ai-desk/assistant/preview') {
      if (req.method !== 'POST') throw new HttpError(405, 'method-not-allowed', '仅支持 POST。');
      await handlePreview(req, res);
      return true;
    }
    if (pathname === '/api/ai-desk/assistant/messages') {
      if (req.method === 'GET') {
        await handleGetMessages(req, res);
        return true;
      }
      if (req.method === 'POST') {
        await handlePostMessage(req, res);
        return true;
      }
      sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET 或 POST。' }, { allow: 'GET, POST' });
      return true;
    }
    if (pathname === '/api/ai-desk/assistant/cancel') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        return true;
      }
      await handleCancel(req, res);
      return true;
    }
    if (pathname === '/api/ai-desk/assistant/route') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        return true;
      }
      await handleSelectRoute(req, res);
      return true;
    }
    if (pathname === '/api/ai-desk/assistant/compact') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        return true;
      }
      await handleCompact(req, res);
      return true;
    }
    const boardPath = '/api/ai-desk/assistant/board';
    if (pathname === boardPath || pathname === `${boardPath}/history` || pathname === `${boardPath}/restore`) {
      const restore = pathname === `${boardPath}/restore`;
      if (req.method === 'GET' && !restore) {
        await handleGetBoard(req, res, pathname !== boardPath);
      } else if ((req.method === 'PUT' && pathname === boardPath) || (req.method === 'POST' && restore)) {
        await handlePutBoard(req, res, restore);
      } else {
        const allow = restore ? 'POST' : pathname === boardPath ? 'GET, PUT' : 'GET';
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: `仅支持 ${allow}。` }, { allow });
      }
      return true;
    }
    if (pathname === `${boardPath}/diff`) {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        return true;
      }
      await handleGetTrackedDiff(req, res, { kind: 'board' });
      return true;
    }
    const boardVersionMatch = /^\/api\/ai-desk\/assistant\/board\/versions\/([^/]+)$/.exec(pathname);
    if (boardVersionMatch) {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        return true;
      }
      await handleGetTrackedVersion(req, res, boardVersionMatch[1], { kind: 'board' });
      return true;
    }

    const sysctxPath = '/api/ai-desk/assistant/sysctx';
    if (pathname === sysctxPath || pathname === `${sysctxPath}/history` || pathname === `${sysctxPath}/restore`) {
      const restore = pathname === `${sysctxPath}/restore`;
      if (req.method === 'GET' && !restore) {
        await handleGetSysctx(req, res, pathname !== sysctxPath);
      } else if ((req.method === 'PUT' && pathname === sysctxPath) || (req.method === 'POST' && restore)) {
        await handlePutSysctx(req, res, restore);
      } else {
        const allow = restore ? 'POST' : pathname === sysctxPath ? 'GET, PUT' : 'GET';
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: `仅支持 ${allow}。` }, { allow });
      }
      return true;
    }
    if (pathname === `${sysctxPath}/diff`) {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        return true;
      }
      await handleGetTrackedDiff(req, res, { kind: 'sysctx' });
      return true;
    }
    const sysctxVersionMatch = /^\/api\/ai-desk\/assistant\/sysctx\/versions\/([^/]+)$/.exec(pathname);
    if (sysctxVersionMatch) {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 GET。' }, { allow: 'GET' });
        return true;
      }
      await handleGetTrackedVersion(req, res, sysctxVersionMatch[1], { kind: 'sysctx' });
      return true;
    }

    if (pathname === '/api/ai-desk/assistant/schedules') {
      if (req.method === 'GET') {
        await handleListSchedules(req, res);
        return true;
      }
      if (req.method === 'POST') {
        await handleCreateSchedule(req, res);
        return true;
      }
      sendJson(
        res,
        405,
        { ok: false, code: 'method-not-allowed', message: '仅支持 GET 或 POST。' },
        { allow: 'GET, POST' },
      );
      return true;
    }

    const scheduleRunMatch = /^\/api\/ai-desk\/assistant\/schedules\/([^/]+)\/run$/.exec(pathname);
    if (scheduleRunMatch) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 POST。' }, { allow: 'POST' });
        return true;
      }
      await handleRunScheduleNow(req, res, scheduleRunMatch[1]);
      return true;
    }

    const scheduleItemMatch = /^\/api\/ai-desk\/assistant\/schedules\/([^/]+)$/.exec(pathname);
    if (scheduleItemMatch) {
      if (req.method === 'PATCH') {
        await handlePatchSchedule(req, res, scheduleItemMatch[1]);
        return true;
      }
      if (req.method === 'DELETE') {
        await handleDeleteSchedule(req, res, scheduleItemMatch[1]);
        return true;
      }
      sendJson(
        res,
        405,
        { ok: false, code: 'method-not-allowed', message: '仅支持 PATCH 或 DELETE。' },
        { allow: 'PATCH, DELETE' },
      );
      return true;
    }

    return false;
  }

  function close() {
    closed = true;
    clearInterval(sweep);
    for (const agents of accounts.values()) {
      for (const bucket of agents.values()) closeBucket(bucket);
    }
    accounts.clear();
  }

  function closeBucket(bucket) {
    for (const grant of bucket.previews.values()) dropPreview(bucket, grant);
    for (const waiter of [...bucket.pollWaiters]) {
      waiter.close();
    }
    bucket.pollWaiters.clear();
    for (const client of [...bucket.sseClients]) {
      client.cleanup();
      try {
        if (!client.res.destroyed && !client.res.writableEnded) {
          client.res.end();
        }
      } catch {}
    }
    bucket.sseClients.clear();
    for (const runId of [...bucket.liveRuns.keys()]) {
      clearLiveRun(bucket, runId);
    }
  }

  function allowsLockedAttachment(auth, fileId, grant) {
    if (auth.keyTier !== 'internal' || !grant) return false;
    const agents = accounts.get(auth.account.id);
    if (!agents) return false;
    for (const bucket of agents.values()) {
      for (const live of bucket.liveRuns.values()) {
        if (live.secret && !live.cancelRequested && live.attachmentGrant === grant && live.fileIds.has(fileId)) {
          return true;
        }
      }
    }
    return false;
  }

  return {
    allowsLockedAttachment,
    handleRequest,
    close,
  };
}
