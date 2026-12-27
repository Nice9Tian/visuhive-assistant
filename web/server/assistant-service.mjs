// AI Desk Assistant 服务端模块（零外部运行时依赖，严格按 accountId 多租户隔离）。
// 负责 Vault 零明文加解密持久化（assistant_session.json / assistant_board.json）、
// Runner 长轮询/流式增量/取消/完结桥接，以及浏览器同域 SSE 实时推送。
import { randomBytes } from 'node:crypto';
import {
  ASSISTANT_BOARD_KEY,
  ASSISTANT_SCHEDULES_KEY,
  ASSISTANT_SESSION_KEY,
  DEFAULT_ASSISTANT_ROUTE,
  DEFAULT_ASSISTANT_ROUTES,
  DEFAULT_SCHEDULE_TZ,
  MAX_ASSISTANT_ATTACHMENTS,
  MAX_ASSISTANT_BOARD_CHARS,
  MAX_ASSISTANT_MESSAGES,
  MAX_ASSISTANT_MESSAGE_CHARS,
  MAX_ASSISTANT_SCHEDULES,
  MAX_SCHEDULE_INTERVAL_MINUTES,
  MAX_SCHEDULE_LAST_RESULT_CHARS,
  MAX_SCHEDULE_PROMPT_CHARS,
  MAX_SCHEDULE_TITLE_CHARS,
  computeNextScheduleRunAt,
  createEmptyAssistantBoard,
  createEmptyAssistantSchedules,
  createEmptyAssistantSession,
  getAssistantRouteLabel,
  isAssistantScheduleStatus,
  isAssistantScheduleTriggerType,
  isKnownAssistantRoute,
  isValidIanaTimeZone,
  isValidScheduleId,
  normalizeAssistantAttachment,
  normalizeAssistantAttachments,
  normalizeAssistantScheduleDoc,
  parseCronExpression,
} from '../../assistant/src/protocol/index.ts';
import { VaultConflictError, VaultUnreadableError } from './vault-client.mjs';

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
  if (!Array.isArray(rawRoutes) || rawRoutes.length === 0) return null;
  const out = [];
  const seen = new Set();
  for (const r of rawRoutes) {
    if (!isPlainObject(r)) continue;
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    if (!id || id.length > 160 || seen.has(id)) continue;
    seen.add(id);
    const builtin = DEFAULT_ASSISTANT_ROUTES.find((d) => d.id === id);
    out.push({
      id,
      cli: typeof r.cli === 'string' && r.cli.trim() ? r.cli.trim() : (builtin?.cli ?? id.split(':')[0] ?? 'custom'),
      model: typeof r.model === 'string' ? r.model.trim() : (builtin?.model ?? ''),
      label: typeof r.label === 'string' && r.label.trim() ? r.label.trim() : (builtin?.label ?? id),
      provider: typeof r.provider === 'string' && r.provider.trim() ? r.provider.trim() : (builtin?.provider ?? 'Custom'),
      default: r.default !== undefined ? Boolean(r.default) : Boolean(builtin?.default),
      verified: r.verified !== undefined ? Boolean(r.verified) : Boolean(builtin?.verified),
      ...(r.available !== undefined ? { available: Boolean(r.available) } : {}),
    });
  }
  return out.length > 0 ? out : null;
}

function normalizeSessionDoc(raw, nowIso) {
  const base = createEmptyAssistantSession(nowIso);
  if (!isPlainObject(raw)) return base;

  const selectedRoute = typeof raw.selectedRoute === 'string' && raw.selectedRoute.trim()
    ? raw.selectedRoute.trim()
    : DEFAULT_ASSISTANT_ROUTE;
  const compactSummary = typeof raw.compactSummary === 'string' ? raw.compactSummary : '';
  const compactCursor = Number.isFinite(Number(raw.compactCursor)) && Number(raw.compactCursor) >= 0
    ? Math.floor(Number(raw.compactCursor))
    : 0;

  const cliSessions = {};
  if (isPlainObject(raw.cliSessions)) {
    for (const [k, v] of Object.entries(raw.cliSessions)) {
      if (typeof k === 'string' && k.trim() && isPlainObject(v)) {
        cliSessions[k] = { ...v };
      }
    }
  }

  const rawMsgs = Array.isArray(raw.messages) ? raw.messages : [];
  const messages = [];
  for (const m of rawMsgs) {
    if (!isPlainObject(m)) continue;
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const id = typeof m.id === 'string' && m.id.trim() ? m.id.trim() : '';
    const runId = typeof m.runId === 'string' && m.runId.trim() ? m.runId.trim() : '';
    if (!id || !runId) continue;
    const attachments = normalizeAssistantAttachments(m.attachments);
    const attachmentsField = attachments.length > 0 ? { attachments } : {};
    if (m.role === 'user') {
      messages.push({
        id,
        runId,
        role: 'user',
        content: typeof m.content === 'string' ? m.content : '',
        route: typeof m.route === 'string' && m.route.trim() ? m.route.trim() : selectedRoute,
        createdAt: typeof m.createdAt === 'string' ? m.createdAt : nowIso,
        ...(m.triggerSource === 'schedule' || m.triggerSource === 'user' ? { triggerSource: m.triggerSource } : {}),
        ...(typeof m.scheduleId === 'string' && m.scheduleId.trim() ? { scheduleId: m.scheduleId.trim() } : {}),
        ...(typeof m.scheduleTitle === 'string' && m.scheduleTitle.trim() ? { scheduleTitle: m.scheduleTitle.trim() } : {}),
        ...attachmentsField,
      });
    } else {
      const route = typeof m.route === 'string' && m.route.trim() ? m.route.trim() : selectedRoute;
      const status = typeof m.status === 'string' ? m.status : 'done';
      messages.push({
        id,
        runId,
        role: 'assistant',
        content: typeof m.content === 'string' ? m.content : '',
        route,
        routeLabel: typeof m.routeLabel === 'string' && m.routeLabel.trim()
          ? m.routeLabel.trim()
          : getAssistantRouteLabel(route),
        status,
        statusDetail: typeof m.statusDetail === 'string' ? m.statusDetail : '',
        error: m.error == null ? null : String(m.error),
        usage: isPlainObject(m.usage) ? m.usage : null,
        createdAt: typeof m.createdAt === 'string' ? m.createdAt : nowIso,
        completedAt: typeof m.completedAt === 'string' ? m.completedAt : null,
        ...(typeof m.claimedAt === 'string' ? { claimedAt: m.claimedAt } : {}),
        ...(m.triggerSource === 'schedule' || m.triggerSource === 'user' ? { triggerSource: m.triggerSource } : {}),
        ...(typeof m.scheduleId === 'string' && m.scheduleId.trim() ? { scheduleId: m.scheduleId.trim() } : {}),
        ...(typeof m.scheduleTitle === 'string' && m.scheduleTitle.trim() ? { scheduleTitle: m.scheduleTitle.trim() } : {}),
        ...attachmentsField,
      });
    }
  }

  return {
    version: 1,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : nowIso,
    selectedRoute,
    compactSummary,
    compactCursor,
    cliSessions,
    messages,
  };
}

function normalizeBoardDoc(raw, nowIso) {
  const base = createEmptyAssistantBoard(nowIso);
  if (!isPlainObject(raw)) return base;
  return {
    version: 1,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : nowIso,
    content: typeof raw.content === 'string' ? raw.content : '',
  };
}

function trimSessionMessages(session) {
  if (!Array.isArray(session.messages) || session.messages.length <= MAX_ASSISTANT_MESSAGES) {
    return;
  }
  const excess = session.messages.length - MAX_ASSISTANT_MESSAGES;
  session.messages = session.messages.slice(excess);
  if (typeof session.compactCursor === 'number' && Number.isFinite(session.compactCursor)) {
    session.compactCursor = Math.max(0, session.compactCursor - excess);
  }
}

export function createAssistantService({
  vault,
  cryptCtx,
  withVaultAuth,
  withMcpVaultAuth,
  readFilesManifestSafe,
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
}) {
  // 严格按 accountId 分桶隔离所有内存状态：A 账号绝不触达 B 账号
  const accounts = new Map();
  let closed = false;

  function getBucket(accountId) {
    let bucket = accounts.get(accountId);
    if (!bucket) {
      bucket = {
        accountId,
        runnerState: {
          lastSeenAt: 0,
          routes: null,
          defaultRoute: null,
          quotas: null,
          activeRunId: null,
          lastBroadcastKey: '',
        },
        pollWaiters: new Set(),
        sseClients: new Set(),
        liveRuns: new Map(),
        pendingForceNewSession: new Map(),
        pendingCompactRunId: null,
        schedulesRevision: 0,
        claimLock: Promise.resolve(),
      };
      accounts.set(accountId, bucket);
    }
    return bucket;
  }

  function withClaimLock(bucket, fn) {
    const next = bucket.claimLock.then(fn, fn);
    bucket.claimLock = next.catch(() => {});
    return next;
  }

  function getEffectiveRoutes(bucket) {
    if (bucket.runnerState.routes && bucket.runnerState.routes.length > 0) {
      return bucket.runnerState.routes;
    }
    return DEFAULT_ASSISTANT_ROUTES.map((r) => ({ ...r }));
  }

  function buildRunnerPayload(bucket) {
    const nowMs = now();
    const lastSeenAt = bucket.runnerState.lastSeenAt || 0;
    const online = lastSeenAt > 0 && (nowMs - lastSeenAt) < runnerOnlineWindowMs;
    let activeRunId = bucket.runnerState.activeRunId ?? null;
    if (!activeRunId && bucket.liveRuns.size > 0) {
      const firstRun = bucket.liveRuns.values().next().value;
      if (firstRun) activeRunId = firstRun.runId;
    }
    return {
      online,
      lastSeenAt: lastSeenAt > 0 ? lastSeenAt : null,
      quotas: bucket.runnerState.quotas ?? null,
      activeRunId,
    };
  }

  function broadcastSse(bucket, eventName, payload) {
    if (bucket.sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of [...bucket.sseClients]) {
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

  async function readSessionSafe(auth) {
    const nowIso = new Date(now()).toISOString();
    const raw = await vault.get(auth.accessToken, ASSISTANT_SESSION_KEY);
    if (raw.data == null) {
      return { exists: false, version: raw.version, session: createEmptyAssistantSession(nowIso) };
    }
    const decrypted = vault.unsealPayload(raw.data, cryptCtx(auth, ASSISTANT_SESSION_KEY));
    if (!isPlainObject(decrypted)) {
      throw new VaultUnreadableError('Assistant 会话文档格式异常。', 'corrupt');
    }
    return { exists: true, version: raw.version, session: normalizeSessionDoc(decrypted, nowIso) };
  }

  async function updateSessionWithRetry(auth, mutator, maxAttempts = 4) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const snap = await readSessionSafe(auth);
      const working = structuredClone(snap.session);
      const outcome = mutator(working);
      if (outcome && outcome.skipWrite) {
        return { version: snap.version, session: working, ...outcome };
      }
      trimSessionMessages(working);
      working.version = 1;
      working.updatedAt = new Date(now()).toISOString();
      const sealed = vault.sealPayload(working, cryptCtx(auth, ASSISTANT_SESSION_KEY));
      try {
        const putRes = await vault.put(auth.accessToken, ASSISTANT_SESSION_KEY, snap.version, sealed);
        return { version: putRes.version, session: working, ...(outcome || {}) };
      } catch (err) {
        if (err instanceof VaultConflictError && attempt < maxAttempts - 1) {
          continue;
        }
        throw err;
      }
    }
    throw new HttpError(409, 'conflict', 'Assistant 会话并发更新冲突，请重试。');
  }

  async function readBoardSafe(auth) {
    const nowIso = new Date(now()).toISOString();
    const raw = await vault.get(auth.accessToken, ASSISTANT_BOARD_KEY);
    if (raw.data == null) {
      return { exists: false, version: raw.version, board: createEmptyAssistantBoard(nowIso) };
    }
    const decrypted = vault.unsealPayload(raw.data, cryptCtx(auth, ASSISTANT_BOARD_KEY));
    if (!isPlainObject(decrypted)) {
      throw new VaultUnreadableError('Assistant 态势板文档格式异常。', 'corrupt');
    }
    return { exists: true, version: raw.version, board: normalizeBoardDoc(decrypted, nowIso) };
  }

  async function updateBoardWithRetry(auth, content, maxAttempts = 4) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const snap = await readBoardSafe(auth);
      const nextBoard = {
        version: 1,
        updatedAt: new Date(now()).toISOString(),
        content,
      };
      const sealed = vault.sealPayload(nextBoard, cryptCtx(auth, ASSISTANT_BOARD_KEY));
      try {
        const putRes = await vault.put(auth.accessToken, ASSISTANT_BOARD_KEY, snap.version, sealed);
        return { version: putRes.version, board: nextBoard };
      } catch (err) {
        if (err instanceof VaultConflictError && attempt < maxAttempts - 1) {
          continue;
        }
        throw err;
      }
    }
    throw new HttpError(409, 'conflict', '态势板并发更新冲突，请重试。');
  }

  async function readSchedulesSafe(auth) {
    const nowIso = new Date(now()).toISOString();
    const raw = await vault.get(auth.accessToken, ASSISTANT_SCHEDULES_KEY);
    if (raw.data == null) {
      return { exists: false, version: raw.version, doc: createEmptyAssistantSchedules(nowIso) };
    }
    const decrypted = vault.unsealPayload(raw.data, cryptCtx(auth, ASSISTANT_SCHEDULES_KEY));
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
      const sealed = vault.sealPayload(working, cryptCtx(auth, ASSISTANT_SCHEDULES_KEY));
      try {
        const putRes = await vault.put(auth.accessToken, ASSISTANT_SCHEDULES_KEY, snap.version, sealed);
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
    if (live.kind === 'compact') {
      clearLiveRun(bucket, live.runId);
      broadcastSse(bucket, 'complete', {
        runId: live.runId,
        kind: 'compact',
        status: 'canceled',
        message: null,
      });
      return;
    }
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
      return { updatedMessage: { ...msg } };
    });
    clearLiveRun(bucket, live.runId);
    if (bucket.runnerState.activeRunId === live.runId) {
      bucket.runnerState.activeRunId = null;
    }
    if (updated.updatedMessage) {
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

  function overlayLiveRunsOnSession(session, bucket) {
    const cloned = structuredClone(session);
    for (const msg of cloned.messages) {
      if (msg.role !== 'assistant') continue;
      const live = bucket.liveRuns.get(msg.runId);
      if (!live) continue;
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
        }
        if (live.routeLabel) {
          msg.routeLabel = live.routeLabel;
        }
      }
    }
    return cloned;
  }

  async function tryClaimJob(auth, bucket) {
    return withClaimLock(bucket, async () => {
      await finalizeTimedOutCancellations(auth, bucket);
      const nowMs = now();
      const nowIso = new Date(nowMs).toISOString();
      const routes = getEffectiveRoutes(bucket);

      // 1. 优先从 Vault assistant_session.json 发现待执行（pending）或孤儿（running > 90s 无心跳）对话任务
      let claimedTurn = null;
      const sessionOutcome = await updateSessionWithRetry(auth, (session) => {
        const candidate = session.messages.find((m) => {
          if (m.role !== 'assistant') return false;
          if (m.status === 'pending') return true;
          if (m.status === 'running') {
            const live = bucket.liveRuns.get(m.runId);
            if (live) {
              if (live.cancelRequested) return false;
              const lastBeat = live.lastEventAt || live.claimedAt || 0;
              return (nowMs - lastBeat) > orphanClaimTimeoutMs;
            }
            const refTime = Date.parse(m.claimedAt || m.createdAt || '');
            return Number.isFinite(refTime) && (nowMs - refTime) > orphanClaimTimeoutMs;
          }
          return false;
        });

        if (!candidate) {
          return { skipWrite: true };
        }

        const userMsg = session.messages.find(
          (u) => u.role === 'user' && u.runId === candidate.runId,
        );
        candidate.status = 'running';
        candidate.claimedAt = nowIso;
        if (!candidate.statusDetail || candidate.statusDetail === '等待 Runner 接单…') {
          candidate.statusDetail = `正在通过 ${candidate.routeLabel || getAssistantRouteLabel(candidate.route, routes)} 思考…`;
        }
        claimedTurn = {
          runId: candidate.runId,
          assistantMessageId: candidate.id,
          route: candidate.route || session.selectedRoute || DEFAULT_ASSISTANT_ROUTE,
          routeLabel: candidate.routeLabel || getAssistantRouteLabel(candidate.route, routes),
          statusDetail: candidate.statusDetail,
          triggerSource: candidate.triggerSource || userMsg?.triggerSource || undefined,
          scheduleId: candidate.scheduleId || userMsg?.scheduleId || null,
          scheduleTitle: candidate.scheduleTitle || userMsg?.scheduleTitle || null,
          userMessage: userMsg
            ? {
                id: userMsg.id,
                content: userMsg.content,
                ...(Array.isArray(userMsg.attachments) && userMsg.attachments.length > 0
                  ? { attachments: userMsg.attachments }
                  : {}),
              }
            : { id: '', content: '' },
        };
        return { claimed: true };
      });

      if (claimedTurn) {
        const forceNewSession = Boolean(bucket.pendingForceNewSession.get(claimedTurn.runId));
        clearLiveRun(bucket, claimedTurn.runId);
        bucket.liveRuns.set(claimedTurn.runId, {
          runId: claimedTurn.runId,
          kind: 'turn',
          assistantMessageId: claimedTurn.assistantMessageId,
          route: claimedTurn.route,
          routeLabel: claimedTurn.routeLabel,
          scheduleId: claimedTurn.scheduleId,
          scheduleTitle: claimedTurn.scheduleTitle,
          forceNewSession,
          claimedAt: nowMs,
          lastEventAt: nowMs,
          streamedText: '',
          statusDetail: claimedTurn.statusDetail,
          cancelRequested: false,
          cancelAt: null,
          cancelFallbackTimer: null,
        });
        bucket.runnerState.activeRunId = claimedTurn.runId;

        const boardSnap = await readBoardSafe(auth);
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
        });

        return {
          kind: 'turn',
          runId: claimedTurn.runId,
          assistantMessageId: claimedTurn.assistantMessageId,
          route: claimedTurn.route,
          forceNewSession,
          ...(claimedTurn.triggerSource ? { triggerSource: claimedTurn.triggerSource } : {}),
          ...(claimedTurn.scheduleId ? { scheduleId: claimedTurn.scheduleId } : {}),
          ...(claimedTurn.scheduleTitle ? { scheduleTitle: claimedTurn.scheduleTitle } : {}),
          userMessage: claimedTurn.userMessage,
          session: sessionOutcome.session,
          board: boardSnap.board,
        };
      }

      // 2. 其次检查待执行的后台上下文压缩任务
      if (bucket.pendingCompactRunId) {
        const compactRunId = bucket.pendingCompactRunId;
        bucket.pendingCompactRunId = null;
        const [sessionSnap, boardSnap] = await Promise.all([
          readSessionSafe(auth),
          readBoardSafe(auth),
        ]);
        bucket.liveRuns.set(compactRunId, {
          runId: compactRunId,
          kind: 'compact',
          assistantMessageId: null,
          route: DEFAULT_ASSISTANT_ROUTE,
          routeLabel: getAssistantRouteLabel(DEFAULT_ASSISTANT_ROUTE, routes),
          forceNewSession: false,
          claimedAt: nowMs,
          lastEventAt: nowMs,
          streamedText: '',
          statusDetail: '正在压缩上下文…',
          cancelRequested: false,
          cancelAt: null,
          cancelFallbackTimer: null,
        });
        bucket.runnerState.activeRunId = compactRunId;
        broadcastSse(bucket, 'status', {
          runId: compactRunId,
          kind: 'compact',
          assistantMessageId: null,
          type: 'status',
          status: 'running',
          statusDetail: '正在压缩上下文…',
          detail: '正在压缩上下文…',
        });
        return {
          kind: 'compact',
          runId: compactRunId,
          session: sessionSnap.session,
          board: boardSnap.board,
        };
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
      const result = await withMcpVaultAuth(req, async (auth) => {
        const bucket = getBucket(auth.account.id);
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
          if (runnerInfo.activeRunId !== undefined) {
            bucket.runnerState.activeRunId = typeof runnerInfo.activeRunId === 'string' && runnerInfo.activeRunId.trim()
              ? runnerInfo.activeRunId.trim()
              : null;
          }
        }

        const runnerPayload = buildRunnerPayload(bucket);
        const effectiveRoutes = getEffectiveRoutes(bucket);
        const broadcastKey = JSON.stringify({
          online: runnerPayload.online,
          quotas: runnerPayload.quotas,
          activeRunId: runnerPayload.activeRunId,
          routeIds: effectiveRoutes.map((r) => `${r.id}:${r.available ?? ''}`),
        });
        if (broadcastKey !== bucket.runnerState.lastBroadcastKey) {
          bucket.runnerState.lastBroadcastKey = broadcastKey;
          broadcastSse(bucket, 'runner_status', {
            runner: runnerPayload,
            routes: effectiveRoutes,
          });
        }

        const initialSchedulesRev = bucket.schedulesRevision;
        const immediateJob = await tryClaimJob(auth, bucket);
        if (immediateJob) {
          const schedules = await readActiveSchedulesForRunner(auth);
          return { ok: true, job: immediateJob, schedules };
        }

        if (timeoutMs <= 0 || abortDisconnect || closed) {
          const schedules = await readActiveSchedulesForRunner(auth);
          return { ok: true, job: null, schedules };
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
          const wokenJob = await tryClaimJob(auth, bucket);
          if (wokenJob) {
            const schedules = await readActiveSchedulesForRunner(auth);
            return { ok: true, job: wokenJob, schedules };
          }
          if (bucket.schedulesRevision !== initialSchedulesRev) {
            const schedules = await readActiveSchedulesForRunner(auth);
            return { ok: true, job: null, schedules };
          }
        }

        const schedules = await readActiveSchedulesForRunner(auth);
        return { ok: true, job: null, schedules };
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

    const result = await withMcpVaultAuth(req, async (auth) => {
      const bucket = getBucket(auth.account.id);
      const nowMs = now();
      bucket.runnerState.lastSeenAt = nowMs;

      const live = bucket.liveRuns.get(runId);
      if (live) {
        live.lastEventAt = nowMs;
        if (typeof body.routeUsed === 'string' && body.routeUsed.trim()) {
          live.route = body.routeUsed.trim();
          live.routeLabel = typeof body.routeLabel === 'string' && body.routeLabel.trim()
            ? body.routeLabel.trim()
            : getAssistantRouteLabel(live.route, bucket.runnerState.routes);
        } else if (typeof body.routeLabel === 'string' && body.routeLabel.trim()) {
          live.routeLabel = body.routeLabel.trim();
        }

        if (type === 'delta' && typeof body.text === 'string' && body.text.length > 0) {
          if (live.streamedText.length < MAX_STREAMED_TEXT_CHARS) {
            const room = MAX_STREAMED_TEXT_CHARS - live.streamedText.length;
            live.streamedText += body.text.slice(0, room);
          }
          broadcastSse(bucket, 'delta', {
            runId,
            assistantMessageId: live.assistantMessageId,
            delta: body.text,
            content: live.streamedText,
            route: live.route,
            routeLabel: live.routeLabel,
          });
        } else if (type === 'status' || type === 'tool') {
          const detail = typeof body.detail === 'string'
            ? body.detail
            : (typeof body.text === 'string' ? body.text : '');
          live.statusDetail = detail;
          broadcastSse(bucket, 'status', {
            runId,
            kind: live.kind,
            assistantMessageId: live.assistantMessageId,
            type,
            status: 'running',
            statusDetail: detail,
            detail,
            route: live.route,
            routeLabel: live.routeLabel,
          });
        }
      }

      return {
        ok: true,
        cancelRequested: Boolean(live?.cancelRequested),
      };
    });

    sendJson(res, 200, result);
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

    const result = await withMcpVaultAuth(req, async (auth) => {
      const bucket = getBucket(auth.account.id);
      const nowMs = now();
      const nowIso = new Date(nowMs).toISOString();
      bucket.runnerState.lastSeenAt = nowMs;
      if (bucket.runnerState.activeRunId === runId) {
        bucket.runnerState.activeRunId = null;
      }

      const live = bucket.liveRuns.get(runId);
      const kind = body.kind === 'compact' || body.kind === 'turn'
        ? body.kind
        : (live?.kind || 'turn');

      const routeUsed = typeof body.routeUsed === 'string' && body.routeUsed.trim()
        ? body.routeUsed.trim()
        : null;
      const routeLabel = typeof body.routeLabel === 'string' && body.routeLabel.trim()
        ? body.routeLabel.trim()
        : null;

      const sessionRes = await updateSessionWithRetry(auth, (session) => {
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
            if (routeUsed) {
              msg.route = routeUsed;
              msg.routeLabel = routeLabel || getAssistantRouteLabel(routeUsed, bucket.runnerState.routes);
            } else if (routeLabel) {
              msg.routeLabel = routeLabel;
            } else if (!msg.routeLabel) {
              msg.routeLabel = getAssistantRouteLabel(msg.route, bucket.runnerState.routes);
            }
            if (body.usage !== undefined) {
              msg.usage = isPlainObject(body.usage) ? body.usage : null;
            }
            msg.completedAt = nowIso;
            updatedMessage = { ...msg };
          }
        }

        if (isPlainObject(body.cliSessionUpdate)) {
          const csRoute = typeof body.cliSessionUpdate.route === 'string'
            ? body.cliSessionUpdate.route.trim()
            : '';
          if (csRoute) {
            if (!isPlainObject(session.cliSessions)) session.cliSessions = {};
            session.cliSessions[csRoute] = { ...body.cliSessionUpdate, route: csRoute };
          }
        }

        if (isPlainObject(body.compactUpdate)) {
          if (typeof body.compactUpdate.compactSummary === 'string') {
            session.compactSummary = body.compactUpdate.compactSummary;
          }
          if (typeof body.compactUpdate.compactCursor === 'number' && Number.isFinite(body.compactUpdate.compactCursor)) {
            session.compactCursor = Math.max(0, Math.floor(body.compactUpdate.compactCursor));
          }
          if (body.compactUpdate.resetCliSessions === true) {
            session.cliSessions = {};
          }
        }

        return { updatedMessage };
      });

      let updatedBoard = null;
      if (typeof body.boardUpdate === 'string' && body.boardUpdate.trim()) {
        const boardContent = body.boardUpdate.slice(0, MAX_ASSISTANT_BOARD_CHARS);
        const boardRes = await updateBoardWithRetry(auth, boardContent);
        updatedBoard = boardRes.board;
      }

      const linkedScheduleId =
        sessionRes.updatedMessage?.scheduleId
        || live?.scheduleId
        || (isValidScheduleId(body.scheduleId) ? body.scheduleId : null);

      if (linkedScheduleId) {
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

      broadcastSse(bucket, 'complete', {
        runId,
        kind,
        status,
        message: sessionRes.updatedMessage ?? null,
        compactSummary: sessionRes.session.compactSummary,
        compactCursor: sessionRes.session.compactCursor,
        board: updatedBoard,
      });

      return { ok: true };
    });

    sendJson(res, 200, result);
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

    const result = await withMcpVaultAuth(req, async (auth) => {
      const bucket = getBucket(auth.account.id);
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

        const effectiveRoutes = getEffectiveRoutes(bucket);
        const runId = `run_${randomBytes(8).toString('hex')}`;
        const userMsgId = `msg_${randomBytes(8).toString('hex')}`;
        const assistantMsgId = `msg_${randomBytes(8).toString('hex')}`;
        const userContent = `[计划任务] ${target.title}\n${target.prompt}`;

        const sessionOutcome = await updateSessionWithRetry(auth, (session) => {
          const route = target.route && isKnownAssistantRoute(target.route, effectiveRoutes)
            ? target.route
            : (isKnownAssistantRoute(session.selectedRoute, effectiveRoutes)
                ? session.selectedRoute
                : DEFAULT_ASSISTANT_ROUTE);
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
          return { userMessage, assistantMessage, route, routeLabel, statusDetail };
        });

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
          runId,
          kind: 'turn',
          assistantMessageId: assistantMsgId,
          route: sessionOutcome.route,
          routeLabel: sessionOutcome.routeLabel,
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
        bucket.runnerState.activeRunId = runId;

        const boardSnap = await readBoardSafe(auth);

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
          session: sessionOutcome.session,
          board: boardSnap.board,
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

    const result = await withMcpVaultAuth(req, async (auth) => {
      const bucket = getBucket(auth.account.id);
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
    const result = await withVaultAuth(sessionToken, async (auth) => {
      const bucket = getBucket(auth.account.id);
      await finalizeTimedOutCancellations(auth, bucket);
      const [sessionSnap, boardSnap, schedulesSnap] = await Promise.all([
        readSessionSafe(auth),
        readBoardSafe(auth),
        readSchedulesSafe(auth),
      ]);
      const overlaidSession = overlayLiveRunsOnSession(sessionSnap.session, bucket);
      const page = sliceSessionMessagesPage(overlaidSession.messages, { limit });
      const pagedSession = {
        ...overlaidSession,
        messages: page.messages,
      };
      return {
        ok: true,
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
        board: boardSnap.board,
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
    const result = await withVaultAuth(sessionToken, async (auth) => {
      const bucket = getBucket(auth.account.id);
      await finalizeTimedOutCancellations(auth, bucket);
      const sessionSnap = await readSessionSafe(auth);
      const overlaidSession = overlayLiveRunsOnSession(sessionSnap.session, bucket);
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
    const initCtx = await withVaultAuth(sessionToken, async (auth) => {
      const bucket = getBucket(auth.account.id);
      await finalizeTimedOutCancellations(auth, bucket);
      const [sessionSnap, boardSnap, schedulesSnap] = await Promise.all([
        readSessionSafe(auth),
        readBoardSafe(auth),
        readSchedulesSafe(auth),
      ]);
      const overlaidSession = overlayLiveRunsOnSession(sessionSnap.session, bucket);
      const page = sliceSessionMessagesPage(overlaidSession.messages, { limit });
      const pagedSession = {
        ...overlaidSession,
        messages: page.messages,
      };
      return {
        bucket,
        payload: {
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
          board: boardSnap.board,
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
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    });
    res.flushHeaders?.();

    const { bucket, payload } = initCtx;
    const client = {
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

  async function handlePostMessage(req, res) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 512 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }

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

    const forceNewSession = Boolean(body.forceNewSession);
    const requestedRoute = body.route !== undefined && body.route !== null && body.route !== ''
      ? body.route
      : null;

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const bucket = getBucket(auth.account.id);
      await finalizeTimedOutCancellations(auth, bucket);
      const effectiveRoutes = getEffectiveRoutes(bucket);

      if (requestedRoute !== null && !isKnownAssistantRoute(requestedRoute, effectiveRoutes)) {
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

      const updated = await updateSessionWithRetry(auth, (session) => {
        const active = session.messages.find(
          (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'running'),
        );
        if (active) {
          throw new HttpError(409, 'run-in-progress', '当前有正在生成的回复，请等待完成或先点击停止生成。');
        }

        const route = requestedRoute
          ? String(requestedRoute).trim()
          : (isKnownAssistantRoute(session.selectedRoute, effectiveRoutes)
              ? session.selectedRoute
              : DEFAULT_ASSISTANT_ROUTE);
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

        session.selectedRoute = route;
        session.messages.push(userMessage, assistantMessage);

        return { userMessage, assistantMessage, route };
      });

      if (forceNewSession) {
        bucket.pendingForceNewSession.set(runId, true);
      }

      wakePollWaiters(bucket);
      broadcastSse(bucket, 'turn_created', {
        runId,
        userMessage: updated.userMessage,
        assistantMessage: updated.assistantMessage,
        selectedRoute: updated.route,
      });

      return {
        ok: true,
        runId,
        userMessage: updated.userMessage,
        assistantMessage: updated.assistantMessage,
      };
    });

    sendJson(res, 201, result);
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

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const bucket = getBucket(auth.account.id);

      // 情况 1：任务已被 Runner 认领正在运行（liveRuns 中存在）
      let live = targetRunId ? bucket.liveRuns.get(targetRunId) : null;
      if (!live && !targetRunId && bucket.liveRuns.size > 0) {
        live = bucket.liveRuns.values().next().value;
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
            void finalizeCanceledLiveRun(capturedAuth, bucket, capturedLive).catch(() => {});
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
            && (!targetRunId || m.runId === targetRunId),
        );
        if (!msg) {
          return { skipWrite: true, canceledMessage: null };
        }
        msg.status = 'canceled';
        msg.statusDetail = '';
        msg.completedAt = new Date(now()).toISOString();
        return { canceledMessage: { ...msg } };
      });

      if (updated.canceledMessage) {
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

      // 情况 3：待执行的压缩任务
      if (bucket.pendingCompactRunId && (!targetRunId || bucket.pendingCompactRunId === targetRunId)) {
        const runId = bucket.pendingCompactRunId;
        bucket.pendingCompactRunId = null;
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

    sendJson(res, 200, result);
  }

  async function handleSelectRoute(req, res) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 64 * 1024);
    if (!isPlainObject(body)) {
      throw new HttpError(400, 'bad-json', '请求体必须是 JSON 对象。');
    }
    const route = typeof body.route === 'string' ? body.route.trim() : '';

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const bucket = getBucket(auth.account.id);
      const effectiveRoutes = getEffectiveRoutes(bucket);
      if (!isKnownAssistantRoute(route, effectiveRoutes)) {
        throw new HttpError(400, 'bad-route', `未知的模型路由：${route || '(空)'}`);
      }

      await updateSessionWithRetry(auth, (session) => {
        session.selectedRoute = route;
        return {};
      });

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

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const bucket = getBucket(auth.account.id);
      await finalizeTimedOutCancellations(auth, bucket);

      if (clearMessages) {
        const updated = await updateSessionWithRetry(auth, (session) => {
          const active = session.messages.find(
            (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'running'),
          );
          if (active) {
            throw new HttpError(409, 'run-in-progress', '请先停止当前正在生成的回复再清空对话。');
          }
          session.messages = [];
          session.compactSummary = '';
          session.compactCursor = 0;
          session.cliSessions = {};
          return {};
        });

        broadcastSse(bucket, 'session_cleared', {
          session: updated.session,
        });

        return {
          ok: true,
          cleared: true,
          session: updated.session,
        };
      }

      const runId = `compact_${randomBytes(8).toString('hex')}`;
      bucket.pendingCompactRunId = runId;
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

  async function handlePutBoard(req, res) {
    const sessionToken = requireSessionAndCsrf(req, { requireJsonContentType: true });
    const body = await readJsonBodyWithLimit(req, 128 * 1024);
    if (!isPlainObject(body) || typeof body.content !== 'string') {
      throw new HttpError(400, 'bad-board-content', 'content 必须是字符串。');
    }
    if (body.content.length > MAX_ASSISTANT_BOARD_CHARS) {
      throw new HttpError(400, 'board-too-large', `态势板内容不能超过 ${MAX_ASSISTANT_BOARD_CHARS} 字符。`);
    }

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const bucket = getBucket(auth.account.id);
      const updated = await updateBoardWithRetry(auth, body.content);
      broadcastSse(bucket, 'board_updated', { board: updated.board });
      return { ok: true, board: updated.board };
    });

    sendJson(res, 200, result);
  }

  async function handleListSchedules(req, res) {
    const sessionToken = requireSessionToken(req);
    const result = await withVaultAuth(sessionToken, async (auth) => {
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

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const bucket = getBucket(auth.account.id);
      const effectiveRoutes = getEffectiveRoutes(bucket);
      if (requestedRoute !== null && !isKnownAssistantRoute(requestedRoute, effectiveRoutes)) {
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

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const bucket = getBucket(auth.account.id);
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
          } else if (isKnownAssistantRoute(body.route, effectiveRoutes)) {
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
    const id = decodeScheduleIdParam(rawId);

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const bucket = getBucket(auth.account.id);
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
    const id = decodeScheduleIdParam(rawId);

    const result = await withVaultAuth(sessionToken, async (auth) => {
      const bucket = getBucket(auth.account.id);
      await finalizeTimedOutCancellations(auth, bucket);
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

      const updated = await updateSessionWithRetry(auth, (session) => {
        const active = session.messages.find(
          (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'running'),
        );
        if (active) {
          throw new HttpError(409, 'run-in-progress', '当前有正在生成的回复，请等待完成或先点击停止生成。');
        }

        const route = target.route && isKnownAssistantRoute(target.route, effectiveRoutes)
          ? target.route
          : (isKnownAssistantRoute(session.selectedRoute, effectiveRoutes)
              ? session.selectedRoute
              : DEFAULT_ASSISTANT_ROUTE);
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
    if (!pathname.startsWith('/api/ai-desk/assistant/')) {
      return false;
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
    if (pathname === '/api/ai-desk/assistant/board') {
      if (req.method !== 'PUT') {
        sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '仅支持 PUT。' }, { allow: 'PUT' });
        return true;
      }
      await handlePutBoard(req, res);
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
    for (const bucket of accounts.values()) {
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
    accounts.clear();
  }

  return {
    handleRequest,
    close,
  };
}
