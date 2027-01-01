// Pure transitions on the working copy of one agent's session. No live state,
// SSE or process side effects here: a Vault CAS can replay any transition.
import { randomBytes } from 'node:crypto';
import {
  getAssistantRouteLabel, MAX_ASSISTANT_MESSAGES, normalizeAssistantFileSummaries,
  normalizeAssistantToolCalls, projectAssistantMessages, projectSessionForRunner,
} from '../../assistant/src/protocol/index.ts';

export const newId = prefix => `${prefix}_${randomBytes(8).toString('hex')}`;
export const unfinished = m => m.role === 'assistant' && ['pending', 'running'].includes(m.status);
export const foreground = s => s.messages.find(m => unfinished(m) && !m.handoffFromBgId);
export const workers = s => s.activeBackgrounds.filter(b => b.kind !== 'compact');
export const compact = s => s.activeBackgrounds.find(b => b.kind === 'compact');
export const stripBoard = text => String(text ?? '')
  .replace(/<secret_board_update\b[^>]*>[\s\S]*?(?:<\/secret_board_update>|$)/gi, '')
  .replace(/<board_update\b[^>]*>[\s\S]*?(?:<\/board_update>|$)/gi, '')
  .trim();

export function trimHistory(s) {
  const excess = s.messages.length - MAX_ASSISTANT_MESSAGES;
  if (excess <= 0) return;
  // Don't cut out a live turn, a promised sync, or an anchor while a base is
  // being built. Catch up on the next CAS once those pins are released.
  const pinned = new Set(s.messages.filter(unfinished).map(m => m.runId));
  const anchor = compact(s)?.snapshotMsgId || s.pendingBase?.snapshotMsgId;
  const first = s.messages.findIndex(m => pinned.has(m.runId) || anchor === m.id || s.pendingContextSync.includes(m.id));
  const drop = first < 0 ? excess : Math.min(first, excess);
  s.messages.splice(0, drop);
  s.compactCursor = Math.max(0, s.compactCursor - drop);
}

export function promote(s) {
  const base = s.pendingBase;
  if (!base || foreground(s)?.status === 'running') return false;
  const cursor = s.messages.findIndex(m => m.id === base.snapshotMsgId) + 1;
  s.pendingBase = null;
  if (!cursor) {
    s.needsRecompact = true;
    return false;
  }
  s.compactSummary = base.summary;
  s.compactSnapshotMsgId = base.snapshotMsgId;
  s.compactCursor = cursor;
  s.cliSessions = {};
  s.interactEpoch++;
  return true;
}

export function planCompact(s, now, { manual = false, switched = false } = {}) {
  if (compact(s) || s.pendingBase) return compact(s);
  // Freeze only a *closed prefix*. In-place demotions can still change an
  // earlier bubble, so stopping at the last done assistant is not sufficient.
  const open = new Set(s.messages.filter(unfinished).map(m => m.runId));
  const boundary = s.messages.findIndex(m => open.has(m.runId));
  const closed = s.messages.slice(0, boundary === -1 ? undefined : boundary);
  const snapshotMsgId = closed.at(-1)?.id ?? null;
  const delta = closed.slice(s.compactCursor);
  if (!manual && !s.needsRecompact) {
    if (!snapshotMsgId || snapshotMsgId === s.compactFailedAtMsgId) return;
    const seen = s.cliSessions[s.selectedRoute]?.lastSeenMessageId;
    const missed = delta.length - 1 - delta.findIndex(m => m.id === seen);
    if (delta.length < 24 && delta.reduce((n, m) => n + m.content.length, 0) < 48_000
      && !(switched && missed > 10)) return;
  }
  const runId = newId('compact');
  const task = { bgId: runId, kind: 'compact', runId, snapshotMsgId, status: 'pending', createdAt: now };
  s.activeBackgrounds.push(task);
  delete s.needsRecompact;
  return task;
}

export function compactContext(s, bg) {
  const doc = projectSessionForRunner(s);
  const end = doc.messages.findIndex(m => m.id === bg.snapshotMsgId) + 1;
  return { ...doc, messages: doc.messages.slice(0, end), cliSessions: {} };
}

export function finishCompact(s, bg, status, update, now) {
  s.activeBackgrounds = s.activeBackgrounds.filter(b => b !== bg);
  const summary = stripBoard(update?.compactSummary);
  if (status !== 'done' || !summary || !bg.snapshotMsgId
    || (update?.snapshotMsgId !== undefined && update.snapshotMsgId !== bg.snapshotMsgId)) {
    // A failed CLI must not cause a hot loop of automatic retries.
    if (bg.snapshotMsgId) s.compactFailedAtMsgId = bg.snapshotMsgId;
    return;
  }
  delete s.compactFailedAtMsgId;
  s.pendingBase = { summary, snapshotMsgId: bg.snapshotMsgId, createdAt: now };
  promote(s);
}

export function userInput(s, runId) {
  const users = s.messages.filter(m => m.role === 'user' && m.runId === runId);
  const attachments = [...new Map(users.flatMap(u => u.attachments || []).map(a => [a.fileId, a])).values()];
  return {
    id: users[0]?.id || '',
    content: s.wakeInput && s.wakeInput.runId === runId ? s.wakeInput.content : users.map(u => u.content).join('\n\n'),
    ...(attachments.length ? { attachments } : {}),
  };
}

export function backgroundView(bg, live) {
  const { bgId, runId, kind, route, status, createdAt, completedAt, messageId, summary, snapshotMsgId } = bg;
  const pageIds = live?.pageIds ? [...live.pageIds] : bg.pageIds ?? [];
  const detail = live?.statusDetail || bg.detail || '';
  const preview = live?.streamedText ? live.streamedText.slice(-160) : (bg.preview || '');
  const steerRecords = Array.isArray(bg.steerRecords) && bg.steerRecords.length ? bg.steerRecords.slice(-20) : undefined;
  return {
    bgId, runId, kind, route, status, createdAt, completedAt, messageId, summary, snapshotMsgId,
    toolSteps: (bg.toolSteps || 0) + (live?.toolCalls?.length || 0), pageIds, pageId: pageIds[0] ?? null,
    queued: bg.followups?.length || 0,
    ...(bg.steered ? { steered: true } : {}),
    ...(bg.inPlace ? { inPlace: true } : {}),
    ...(detail ? { detail } : {}),
    ...(preview ? { preview } : {}),
    ...(steerRecords ? { steerCount: steerRecords.length, steerRecords } : {}),
  };
}

export function interactContext(s, bucket, { includeSecret = false } = {}) {
  const doc = projectSessionForRunner(s, { includeSecret });
  doc.activeBackgrounds = workers(s).map(b => backgroundView(b, bucket.liveRuns.get(b.runId)));
  doc.pendingContextSync = [...s.pendingContextSync];
  // The next queued batch may not enter the current CLI's history.
  const front = foreground(s);
  const queued = new Set(s.messages.filter(m => unfinished(m) && m !== front && !m.handoffFromBgId).map(m => m.runId));
  doc.messages = doc.messages.filter(m => !queued.has(m.runId));
  return doc;
}

export function demote(s, active, live, now) {
  const instruction = userInput(s, active.runId).content;
  const bg = {
    bgId: newId('bg'), kind: 'demoted', runId: active.runId, sourceRunId: active.runId,
    route: live.route, messageId: active.id, status: 'running', createdAt: now, claimedAt: now,
    summary: instruction.slice(0, 240), instruction, inPlace: Boolean(live.streamedText),
    pageIds: [...(live.pageIds || [])], followups: [], cliSession: s.cliSessions[live.route],
  };
  if (bg.inPlace) {
    active.handoffFromBgId = bg.bgId;
    active.content = live.streamedText;
  } else {
    s.messages.splice(s.messages.indexOf(active), 1);
  }
  s.activeBackgrounds.push(bg);
  if (!promote(s)) {
    s.cliSessions = {};
    s.interactEpoch++;
  }
  return bg;
}

// No fake user messages: results are appended as-is, only explicit requests
// for a decision (or future mailbox tasks) create another Interact call.
export function settle(s, now) {
  const delivered = [];
  if (foreground(s)?.status === 'running') return { delivered };
  promote(s);
  const wakes = [];
  for (const env of s.handoffInbox) {
    if (!env.message) {
      wakes.push(env);
      continue;
    }
    const msg = env.message;
    s.messages.push(msg);
    s.pendingContextSync.push(msg.id);
    delivered.push(msg);
  }
  s.handoffInbox = wakes;
  if (foreground(s) || !wakes.length) return { delivered };
  const first = wakes[0];
  const triggerSource = first.triggerSource || 'handoff';
  const wake = { role: 'assistant', route: s.selectedRoute, id: newId('msg'), runId: newId('run'),
    content: '', status: 'pending', createdAt: now, triggerSource,
    ...(triggerSource === 'mailbox' ? { mailId: first.mailId, fromAgentId: first.fromAgentId } : {}) };
  const batch = wakes.filter(w => (w.triggerSource || 'handoff') === triggerSource);
  s.handoffInbox = wakes.filter(w => !batch.includes(w));
  s.wakeInput = { runId: wake.runId, content: batch.map(w => w.summary).join('\n\n') };
  s.messages.push(wake);
  return { delivered, wake };
}

export function completedOutput(s, bgId) {
  const bg = s.recentBackgrounds?.find(b => b.bgId === bgId);
  if (!bg) return null;
  const message = projectAssistantMessages(s.messages).find(m => m.id === bg.messageId)
    ?? s.handoffInbox.find(h => h.fromBgId === bgId)?.message;
  return { status: 'already_completed', finalOutput: message?.content ?? '', messageId: message?.id ?? null };
}

export function freezeDraft(s, bg, text, now) {
  if (!bg.inPlace) return;
  const draft = s.messages.find(m => m.id === bg.messageId);
  bg.inPlace = false;
  bg.messageId = newId('msg');
  if (draft) {
    Object.assign(draft, { content: stripBoard(text || draft.content), status: 'canceled', statusDetail: '', completedAt: now });
    return { ...draft };
  }
}

export function finishBackground(s, bg, live, body, now) {
  const content = stripBoard(body.content || live?.streamedText);
  const status = body.status;
  const tools = normalizeAssistantToolCalls(body.toolCalls || live?.toolCalls);
  bg.toolSteps = (bg.toolSteps || 0) + tools.length;
  if (body.routeUsed && body.routeUsed !== bg.route) {
    bg.route = body.routeUsed;
    delete bg.cliSession;
  }
  if (bg.followups?.length && (status !== 'canceled' || bg.interrupt)) {
    // Fence this step before polling a new one. Even late duplicate completes
    // can no longer publish the intermediate answer or consume another steer.
    bg.status = 'pending';
    bg.runId = newId('run');
    if (body.cliSessionUpdate?.sessionId && body.cliSessionUpdate.route === bg.route) {
      bg.cliSession = body.cliSessionUpdate;
    }
    bg.interrupt = false;
    bg.previousOutput = content;
    bg.step = bg.followups.join('\n\n');
    bg.followups = [];
    return { continued: true };
  }
  s.activeBackgrounds = s.activeBackgrounds.filter(b => b !== bg);
  const recentSummary = status === 'canceled'
    ? (bg.summary || content.slice(0, 240))
    : (content.slice(0, 240) || bg.summary || '');
  const recent = { ...backgroundView(bg), status, completedAt: now, summary: recentSummary };
  s.recentBackgrounds = [...(s.recentBackgrounds || []), recent].slice(-20);
  const message = {
    id: bg.messageId, role: 'assistant', runId: bg.sourceRunId || bg.runId, route: bg.route,
    routeLabel: body.routeLabel || getAssistantRouteLabel(bg.route), routeSource: body.routeSource, status, statusDetail: '',
    createdAt: now, completedAt: now, content, error: body.error || null,
    triggerSource: 'handoff', handoffFromBgId: bg.bgId,
  };
  if (!body.routeUsed) {
    if (body.routeLabel) message.routeLabelOnly = true;
    else message.routeUnknown = true;
  }
  if (tools.length) message.toolCalls = tools;
  if (Array.isArray(bg.steerRecords) && bg.steerRecords.length) {
    message.steerRecords = bg.steerRecords.slice(-20);
  }
  const allowed = new Set(userInput(s, bg.sourceRunId).attachments?.map(a => a.fileId));
  const summaries = normalizeAssistantFileSummaries(body.fileSummaries, allowed);
  if (summaries.length) message.fileSummaries = summaries;
  let updatedMessage;
  if (bg.inPlace && !bg.steered) {
    const draft = s.messages.find(m => m.id === bg.messageId);
    if (draft) {
      Object.assign(draft, { ...message, createdAt: draft.createdAt });
      updatedMessage = draft;
      if (status === 'done') s.pendingContextSync.push(draft.id);
    }
  } else if (status !== 'canceled' && !body.needInput) {
    s.handoffInbox.push({ fromBgId: bg.bgId, createdAt: now, summary: recent.summary, message });
  }
  if (body.needInput && status !== 'canceled') {
    s.handoffInbox.push({ fromBgId: bg.bgId, createdAt: now, summary: content || String(body.error || '后台需要协助') });
  }
  return { updatedMessage, ...settle(s, now) };
}
