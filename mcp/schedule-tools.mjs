// 个人端在线 MCP 计划任务工具（visuhive_schedule_list / visuhive_schedule_create / visuhive_schedule_update / visuhive_schedule_delete）。
// 直接读写 Vault 加密键 assistant_schedules.json，与 AI Desk 前端计划表格和顶层 Runner 调度桥接严格对齐。
// 仅在账号鉴权模式（hasNotebookAuth）下激活；纯静态 Token 模式自动隐藏。
import { randomBytes } from 'node:crypto';
import { AuthError, ToolError, UpstreamError, defineTool } from 'visuhive-mcp';
import { DEFAULT_AIDESK_PUBLIC_BASE, hasNotebookAuth } from './notebook-tools.mjs';
import { Conflict, Unreadable, VaultError } from './vault.mjs';

export const ASSISTANT_SCHEDULES_KEY = 'assistant_schedules.json';
export const MAX_ASSISTANT_SCHEDULES = 100;
export const SCHEDULE_ID_RE = /^sched_[a-z0-9_-]{4,64}$/;
export const DEFAULT_SCHEDULE_TZ = 'Asia/Tokyo';
export const MAX_SCHEDULE_TITLE_CHARS = 120;
export const MAX_SCHEDULE_PROMPT_CHARS = 4_000;
export const MAX_SCHEDULE_LAST_RESULT_CHARS = 500;
export const MAX_SCHEDULE_INTERVAL_MINUTES = 43_200;

export const SCHEDULE_TRIGGER_TYPES = ['once', 'cron', 'interval'];
export const SCHEDULE_STATUSES = ['active', 'paused', 'done', 'failed', 'cancelled'];

const MAX_CAS_ATTEMPTS = 4;

const WEEKDAY_MAP = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const NAIVE_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/;
const HAS_TZ_OFFSET_RE = /(?:[Zz]|[+-]\d{2}(?::?\d{2})?)$/;

const str = (v) => (v === null || v === undefined ? '' : String(v));
const mdCell = (v) => str(v).replace(/\|/g, '\\|').replace(/\r\n/g, '\n').replace(/\n/g, ' ');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 生成计划任务管理页在线直达链接：${base}/schedules。 */
export function schedulesUrl(baseUrl) {
  const raw = baseUrl !== undefined && baseUrl !== null && String(baseUrl).trim()
    ? String(baseUrl).trim()
    : (process.env.AIDESK_PUBLIC_BASE || DEFAULT_AIDESK_PUBLIC_BASE).trim();
  const base = raw.replace(/\/+$/, '') || DEFAULT_AIDESK_PUBLIC_BASE;
  return `${base}/schedules`;
}

export function isValidScheduleId(id) {
  return typeof id === 'string' && SCHEDULE_ID_RE.test(id);
}

export function isValidIanaTimeZone(tz) {
  if (typeof tz !== 'string') return false;
  const trimmed = tz.trim();
  if (!trimmed || trimmed.length > 100 || /\s/.test(trimmed)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

function createZonedFormatter(tz) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
}

function getZonedDateParts(ms, formatter) {
  const parts = formatter.formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let dow = 0;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
    else if (part.type === 'weekday') dow = WEEKDAY_MAP[part.value] ?? 0;
  }
  return { year, month, day, hour, minute, second, dow };
}

function zonedWallTimeToUtcMs(year, month, day, hour, minute, second, ms, tz) {
  const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
  if (
    probe.getUTCFullYear() !== year
    || probe.getUTCMonth() + 1 !== month
    || probe.getUTCDate() !== day
    || probe.getUTCHours() !== hour
    || probe.getUTCMinutes() !== minute
    || probe.getUTCSeconds() !== second
  ) {
    return null;
  }

  const formatter = createZonedFormatter(tz);
  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, second, 0);

  const p1 = getZonedDateParts(guessUtc, formatter);
  const wall1 = Date.UTC(p1.year, p1.month - 1, p1.day, p1.hour, p1.minute, p1.second, 0);
  const candidate1 = guessUtc - (wall1 - guessUtc);

  const p2 = getZonedDateParts(candidate1, formatter);
  const wall2 = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute, p2.second, 0);
  const candidate2 = guessUtc - (wall2 - candidate1);

  return candidate2 + ms;
}

function parseOnceAtToUtcIso(at, tz) {
  if (typeof at !== 'string') return null;
  const trimmed = at.trim();
  if (!trimmed) return null;

  if (HAS_TZ_OFFSET_RE.test(trimmed)) {
    const normalized = trimmed.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T');
    const ms = Date.parse(normalized);
    if (!Number.isFinite(ms)) return null;
    return new Date(ms).toISOString();
  }

  const match = NAIVE_DATETIME_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] !== undefined ? Number(match[4]) : 0;
  const minute = match[5] !== undefined ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const milli = match[7] !== undefined ? Number(match[7].padEnd(3, '0')) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const utcMs = zonedWallTimeToUtcMs(year, month, day, hour, minute, second, milli, tz);
  if (utcMs === null || !Number.isFinite(utcMs)) return null;
  return new Date(utcMs).toISOString();
}

function parseCronField(raw, min, max, normalizeValue) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const isWildcard = trimmed === '*';
  const values = new Set();
  for (const seg of trimmed.split(',')) {
    if (!seg) return null;
    const slashParts = seg.split('/');
    if (slashParts.length > 2) return null;
    const basePart = slashParts[0];
    if (!basePart) return null;
    let step = 1;
    if (slashParts.length === 2) {
      const stepPart = slashParts[1];
      if (!stepPart || !/^\d+$/.test(stepPart)) return null;
      step = Number(stepPart);
      if (!Number.isInteger(step) || step <= 0) return null;
    }

    let rangeStart;
    let rangeEnd;
    if (basePart === '*') {
      rangeStart = min;
      rangeEnd = max;
    } else if (basePart.includes('-')) {
      const dashParts = basePart.split('-');
      if (dashParts.length !== 2 || !/^\d+$/.test(dashParts[0]) || !/^\d+$/.test(dashParts[1])) {
        return null;
      }
      rangeStart = Number(dashParts[0]);
      rangeEnd = Number(dashParts[1]);
      if (rangeStart < min || rangeEnd > max || rangeStart > rangeEnd) return null;
    } else {
      if (!/^\d+$/.test(basePart)) return null;
      const single = Number(basePart);
      if (single < min || single > max) return null;
      rangeStart = single;
      rangeEnd = slashParts.length === 2 ? max : single;
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      values.add(normalizeValue ? normalizeValue(v) : v);
    }
  }
  if (values.size === 0) return null;
  return { values, isWildcard };
}

export function parseCronExpression(cron) {
  if (typeof cron !== 'string') return null;
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minute = parseCronField(fields[0], 0, 59);
  const hour = parseCronField(fields[1], 0, 23);
  const dom = parseCronField(fields[2], 1, 31);
  const mon = parseCronField(fields[3], 1, 12);
  const dow = parseCronField(fields[4], 0, 7, (v) => (v === 7 ? 0 : v));
  if (!minute || !hour || !dom || !mon || !dow) return null;
  return { minute, hour, dom, mon, dow };
}

function cronDayMatches(parsed, day, dow) {
  const domHit = parsed.dom.values.has(day);
  const dowHit = parsed.dow.values.has(dow);
  if (!parsed.dom.isWildcard && !parsed.dow.isWildcard) {
    return domHit || dowHit;
  }
  return domHit && dowHit;
}

export function computeNextScheduleRunAt(item, fromDate = new Date()) {
  if (!item || !SCHEDULE_TRIGGER_TYPES.includes(item.triggerType)) return null;

  const fromMs = fromDate instanceof Date
    ? fromDate.getTime()
    : (typeof fromDate === 'number' ? fromDate : Date.parse(String(fromDate)));
  if (!Number.isFinite(fromMs)) return null;

  const tz = typeof item.tz === 'string' && item.tz.trim() ? item.tz.trim() : DEFAULT_SCHEDULE_TZ;
  if (!isValidIanaTimeZone(tz)) return null;

  if (item.triggerType === 'once') {
    return parseOnceAtToUtcIso(item.at, tz);
  }

  if (item.triggerType === 'interval') {
    const mins = Number(item.intervalMinutes);
    if (!Number.isInteger(mins) || mins < 1 || mins > MAX_SCHEDULE_INTERVAL_MINUTES) {
      return null;
    }
    return new Date(fromMs + mins * 60_000).toISOString();
  }

  const parsed = parseCronExpression(item.cron);
  if (!parsed) return null;

  const formatter = createZonedFormatter(tz);
  let cursorMs = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const limitMs = fromMs + 366 * 24 * 60 * 60_000;

  while (cursorMs <= limitMs) {
    const p = getZonedDateParts(cursorMs, formatter);
    if (!parsed.mon.values.has(p.month) || !cronDayMatches(parsed, p.day, p.dow)) {
      if (p.hour < 20) {
        cursorMs += (20 - p.hour) * 60 * 60_000;
      } else if (p.hour < 22) {
        cursorMs += 60 * 60_000;
      } else if (p.hour === 22) {
        cursorMs += 15 * 60_000;
      } else if (p.minute < 55) {
        cursorMs += 5 * 60_000;
      } else {
        cursorMs += 60_000;
      }
      continue;
    }

    if (!parsed.hour.values.has(p.hour)) {
      const nextH1 = (p.hour + 1) % 24;
      const nextH2 = (p.hour + 2) % 24;
      if (p.minute < 58 && !parsed.hour.values.has(nextH1) && !parsed.hour.values.has(nextH2)) {
        cursorMs += (60 - p.minute) * 60_000;
      } else {
        cursorMs += 60_000;
      }
      continue;
    }

    if (!parsed.minute.values.has(p.minute)) {
      cursorMs += 60_000;
      continue;
    }

    return new Date(cursorMs).toISOString();
  }

  return null;
}

export function normalizeAssistantScheduleDoc(raw, nowIso = new Date().toISOString()) {
  if (!isPlainObject(raw)) {
    return { version: 1, updatedAt: nowIso, items: [] };
  }
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
    ? raw.updatedAt.trim()
    : nowIso;
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const seen = new Set();
  const items = [];

  for (const entry of rawItems) {
    if (!isPlainObject(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!isValidScheduleId(id) || seen.has(id)) continue;
    if (!SCHEDULE_TRIGGER_TYPES.includes(entry.triggerType)) continue;

    const triggerType = entry.triggerType;
    const rawTitle = typeof entry.title === 'string'
      ? entry.title.replace(/[\r\n\0]+/g, ' ').trim()
      : '';
    const title = (rawTitle || id).slice(0, MAX_SCHEDULE_TITLE_CHARS);
    const tzCandidate = typeof entry.tz === 'string' ? entry.tz.trim() : '';
    const tz = isValidIanaTimeZone(tzCandidate) ? tzCandidate : DEFAULT_SCHEDULE_TZ;

    const at = triggerType === 'once' && typeof entry.at === 'string' && entry.at.trim()
      ? entry.at.trim()
      : null;
    const cron = triggerType === 'cron' && typeof entry.cron === 'string' && entry.cron.trim()
      ? entry.cron.trim().replace(/\s+/g, ' ')
      : null;
    const rawInterval = triggerType === 'interval' ? Number(entry.intervalMinutes) : null;
    const intervalMinutes =
      rawInterval !== null
      && Number.isInteger(rawInterval)
      && rawInterval >= 1
      && rawInterval <= MAX_SCHEDULE_INTERVAL_MINUTES
        ? rawInterval
        : null;

    const prompt = typeof entry.prompt === 'string'
      ? entry.prompt.slice(0, MAX_SCHEDULE_PROMPT_CHARS)
      : '';
    const route = typeof entry.route === 'string' && entry.route.trim()
      ? entry.route.trim().slice(0, 160)
      : null;
    const status = SCHEDULE_STATUSES.includes(entry.status) ? entry.status : 'active';
    const createdAt = typeof entry.createdAt === 'string' && entry.createdAt.trim()
      ? entry.createdAt.trim()
      : nowIso;
    const itemUpdatedAt = typeof entry.updatedAt === 'string' && entry.updatedAt.trim()
      ? entry.updatedAt.trim()
      : createdAt;

    let nextRunAt = null;
    if (status === 'active') {
      if (typeof entry.nextRunAt === 'string' && entry.nextRunAt.trim() && Number.isFinite(Date.parse(entry.nextRunAt))) {
        nextRunAt = new Date(Date.parse(entry.nextRunAt)).toISOString();
      } else {
        nextRunAt = computeNextScheduleRunAt({ triggerType, at, cron, intervalMinutes, tz }, nowIso);
      }
    }

    const rawRunCount = Number(entry.runCount);
    const runCount = Number.isFinite(rawRunCount) && rawRunCount >= 0 ? Math.floor(rawRunCount) : 0;
    const lastRunAt = typeof entry.lastRunAt === 'string' && entry.lastRunAt.trim()
      ? entry.lastRunAt.trim()
      : null;
    const lastStatus = entry.lastStatus === 'done' || entry.lastStatus === 'error'
      ? entry.lastStatus
      : null;
    const lastResult = typeof entry.lastResult === 'string' && entry.lastResult.trim()
      ? entry.lastResult.trim().slice(0, MAX_SCHEDULE_LAST_RESULT_CHARS)
      : null;
    const source = typeof entry.source === 'string' && entry.source.trim()
      ? entry.source.trim().slice(0, 64)
      : 'user';
    const sourceRef = typeof entry.sourceRef === 'string' && entry.sourceRef.trim()
      ? entry.sourceRef.trim().slice(0, 200)
      : null;

    seen.add(id);
    items.push({
      id,
      title,
      triggerType,
      at,
      cron,
      intervalMinutes,
      tz,
      prompt,
      route,
      status,
      nextRunAt,
      runCount,
      lastRunAt,
      lastStatus,
      lastResult,
      source,
      sourceRef,
      createdAt,
      updatedAt: itemUpdatedAt,
    });
    if (items.length >= MAX_ASSISTANT_SCHEDULES) break;
  }

  return { version: 1, updatedAt, items };
}

function generateScheduleId(existingIds) {
  for (let i = 0; i < 16; i++) {
    const candidate = `sched_${randomBytes(6).toString('hex')}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `sched_${randomBytes(8).toString('hex')}`;
}

function requireVault(ctx) {
  if (!ctx?.vault) {
    throw new ToolError('当前会话未启用 VisuHive 保险箱访问凭证，无法操作计划任务。', { code: 'NO_VAULT' });
  }
  return ctx.vault;
}

function getNowMs(ctx) {
  return typeof ctx?.now === 'function' ? ctx.now() : Date.now();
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

async function readSchedules(vault, nowIso) {
  const snap = await vault.read(ASSISTANT_SCHEDULES_KEY);
  if (!snap.exists || !isPlainObject(snap.payload)) {
    return {
      exists: false,
      version: snap.version,
      doc: { version: 1, updatedAt: nowIso, items: [] },
    };
  }
  return {
    exists: true,
    version: snap.version,
    doc: normalizeAssistantScheduleDoc(snap.payload, nowIso),
  };
}

async function mutateSchedulesWithRetry(vault, nowIso, mutator, maxAttempts = MAX_CAS_ATTEMPTS) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const snap = await readSchedules(vault, nowIso);
    const outcome = mutator(snap.doc.items, snap.doc);
    const nextDoc = {
      version: 1,
      updatedAt: outcome.updatedAt || nowIso,
      items: outcome.nextItems,
    };
    try {
      const putRes = await vault.write(ASSISTANT_SCHEDULES_KEY, snap.version, nextDoc);
      return { ...outcome, version: putRes.version, doc: nextDoc };
    } catch (err) {
      if (err instanceof Conflict && attempt < maxAttempts - 1) {
        continue;
      }
      if (err instanceof Conflict) {
        throw new ToolError('计划任务表 assistant_schedules.json 并发写入冲突过多，请稍后重试。', {
          code: 'SCHEDULES_CONFLICT',
        });
      }
      throw err;
    }
  }
  throw new ToolError('计划任务表 assistant_schedules.json 并发写入冲突过多，请稍后重试。', {
    code: 'SCHEDULES_CONFLICT',
  });
}

function validateTriggerSpec({ triggerType, at, cron, intervalMinutes, tz }, fromDate) {
  if (!SCHEDULE_TRIGGER_TYPES.includes(triggerType)) {
    throw new ToolError('triggerType 必须为 "once"、"cron" 或 "interval"。', { code: 'BAD_TRIGGER_TYPE' });
  }
  if (!isValidIanaTimeZone(tz)) {
    throw new ToolError(`无效的 IANA 时区：${String(tz)}（例如 Asia/Tokyo、Asia/Shanghai、UTC）。`, {
      code: 'BAD_TZ',
    });
  }

  let cleanAt = null;
  let cleanCron = null;
  let cleanInterval = null;

  if (triggerType === 'once') {
    if (typeof at !== 'string' || !at.trim()) {
      throw new ToolError('一次性计划任务（triggerType="once"）必须提供 at（ISO-8601 或本地时间，如 2026-12-27T09:00:00+09:00）。', {
        code: 'BAD_AT',
      });
    }
    cleanAt = at.trim();
  } else if (triggerType === 'cron') {
    if (typeof cron !== 'string' || !cron.trim()) {
      throw new ToolError('Cron 计划任务（triggerType="cron"）必须提供标准 5 段 cron 表达式（分 时 日 月 周）。', {
        code: 'BAD_CRON',
      });
    }
    cleanCron = cron.trim().replace(/\s+/g, ' ');
    if (!parseCronExpression(cleanCron)) {
      throw new ToolError(`无效的 5 段 Cron 表达式：${cleanCron}（格式：分 时 日 月 周，如 "0 9 * * *"）。`, {
        code: 'BAD_CRON',
      });
    }
  } else {
    const mins = Number(intervalMinutes);
    if (!Number.isInteger(mins) || mins < 1 || mins > MAX_SCHEDULE_INTERVAL_MINUTES) {
      throw new ToolError(`间隔计划任务（triggerType="interval"）的 intervalMinutes 必须为 1..${MAX_SCHEDULE_INTERVAL_MINUTES} 的整数。`, {
        code: 'BAD_INTERVAL',
      });
    }
    cleanInterval = mins;
  }

  const nextRunAt = computeNextScheduleRunAt(
    {
      triggerType,
      at: cleanAt,
      cron: cleanCron,
      intervalMinutes: cleanInterval,
      tz,
    },
    fromDate,
  );
  if (!nextRunAt) {
    throw new ToolError('无法根据提供的触发规则计算下一次执行时间，请检查时间或 Cron 表达式。', {
      code: 'UNCOMPUTABLE_NEXT_RUN',
    });
  }

  return {
    at: cleanAt,
    cron: cleanCron,
    intervalMinutes: cleanInterval,
    nextRunAt,
  };
}

function formatTriggerRule(item) {
  if (item.triggerType === 'once') {
    return `一次性 (${item.at || '-'}) [${item.tz}]`;
  }
  if (item.triggerType === 'cron') {
    return `Cron (${item.cron || '-'}) [${item.tz}]`;
  }
  return `每 ${item.intervalMinutes} 分钟 [${item.tz}]`;
}

function formatSchedulesTable(items) {
  const lines = [
    '| id | 状态 | 标题 | 触发规则 | 下次触发 (UTC) | 来源 | 已执行 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const it of items) {
    lines.push(
      `| ${mdCell(it.id)} | ${mdCell(it.status)} | ${mdCell(it.title)} | ${mdCell(formatTriggerRule(it))} | ${mdCell(it.nextRunAt || '-')} | ${mdCell(it.source)} | ${it.runCount} 次 |`,
    );
  }
  return lines.join('\n');
}

export const visuhiveScheduleListTool = defineTool({
  name: 'visuhive_schedule_list',
  title: 'VisuHive Schedule List',
  description:
    '列出用户在 AI Desk 计划任务表（assistant_schedules.json）中保存的全部提醒、闹钟与周期任务。'
    + '支持按 status（active / paused / done / failed / cancelled）筛选，并返回在线管理页直达链接 https://visuhive.com/ai-desk/schedules。',
  mode: 'read',
  inputSchema: {
    type: 'object',
    properties: {
      status: {
        type: 'string',
        enum: ['active', 'paused', 'done', 'failed', 'cancelled'],
        description: '可选：按状态筛选计划任务（不传则返回全部状态）',
      },
    },
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const vault = requireVault(ctx);
      const nowIso = new Date(getNowMs(ctx)).toISOString();
      const { doc } = await readSchedules(vault, nowIso);
      const url = schedulesUrl(ctx?.aideskPublicBase);

      const statusFilter = typeof args?.status === 'string' && args.status.trim()
        ? args.status.trim()
        : '';
      if (statusFilter && !SCHEDULE_STATUSES.includes(statusFilter)) {
        throw new ToolError(`无效的 status 筛选值：${statusFilter}。`, { code: 'BAD_STATUS' });
      }

      const items = statusFilter
        ? doc.items.filter((it) => it.status === statusFilter)
        : doc.items;

      if (doc.items.length === 0) {
        return `计划任务表当前为空，尚未设置任何计划任务。\n在线管理：${url}`;
      }
      if (items.length === 0) {
        return `没有状态为「${statusFilter}」的计划任务（总计 ${doc.items.length} 条）。\n在线管理：${url}`;
      }

      return [
        `共 ${items.length} 条计划任务（总计 ${doc.items.length} 条）：`,
        '',
        formatSchedulesTable(items),
        '',
        `在线管理：${url}`,
      ].join('\n');
    });
  },
});

export const visuhiveScheduleCreateTool = defineTool({
  name: 'visuhive_schedule_create',
  title: 'VisuHive Schedule Create',
  description:
    '在 AI Desk 计划任务表（assistant_schedules.json）中创建一条提醒、定时或周期任务（支持 once / cron / interval）。'
    + '凡涉及提醒、闹钟、定时任务或周期执行，必须使用本工具创建，禁止使用 CLI 内置的本地定时工具。'
    + '创建成功后自动计算下次触发时间并返回直达链接 https://visuhive.com/ai-desk/schedules。',
  mode: 'write-additive',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string', description: '简短任务标题（必填，≤120 字）' },
      triggerType: {
        type: 'string',
        enum: ['once', 'cron', 'interval'],
        description: '触发类型：once（一次性）/ cron（5 段 Cron）/ interval（固定间隔分钟）',
      },
      at: { type: 'string', description: 'triggerType="once" 时必填：ISO-8601 带时区（如 2026-12-27T09:00:00+09:00）或按 tz 解释的本地时间（如 2026-12-27 09:00）' },
      cron: { type: 'string', description: 'triggerType="cron" 时必填：标准 5 段 Cron 表达式（分 时 日 月 周），如 "0 9 * * *"' },
      intervalMinutes: { type: 'integer', description: 'triggerType="interval" 时必填：正整数间隔分钟数（1..43200）' },
      tz: { type: 'string', description: '可选：IANA 时区名称，默认 Asia/Tokyo' },
      prompt: { type: 'string', description: '到点注入给 Assistant 的执行指令（必填，≤4000 字）' },
      route: { type: ['string', 'null'], description: '可选：指定执行模型路由 ID，null 或省略表示跟随当前会话路由' },
    },
    required: ['title', 'triggerType', 'prompt'],
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const vault = requireVault(ctx);
      const nowMs = getNowMs(ctx);
      const nowIso = new Date(nowMs).toISOString();

      const rawTitle = typeof args?.title === 'string'
        ? args.title.replace(/[\r\n\0]+/g, ' ').trim()
        : '';
      if (!rawTitle) {
        throw new ToolError('创建计划任务必须提供非空的 title。', { code: 'BAD_TITLE' });
      }
      if (rawTitle.length > MAX_SCHEDULE_TITLE_CHARS) {
        throw new ToolError(`计划任务标题不能超过 ${MAX_SCHEDULE_TITLE_CHARS} 字。`, { code: 'BAD_TITLE' });
      }

      const rawPrompt = typeof args?.prompt === 'string' ? args.prompt.trim() : '';
      if (!rawPrompt) {
        throw new ToolError('创建计划任务必须提供非空的 prompt 执行指令。', { code: 'BAD_PROMPT' });
      }
      if (rawPrompt.length > MAX_SCHEDULE_PROMPT_CHARS) {
        throw new ToolError(`执行指令 prompt 不能超过 ${MAX_SCHEDULE_PROMPT_CHARS} 字。`, { code: 'BAD_PROMPT' });
      }

      const tz = typeof args?.tz === 'string' && args.tz.trim()
        ? args.tz.trim()
        : DEFAULT_SCHEDULE_TZ;
      const triggerType = typeof args?.triggerType === 'string' ? args.triggerType.trim() : '';

      const validatedTrigger = validateTriggerSpec(
        {
          triggerType,
          at: args?.at,
          cron: args?.cron,
          intervalMinutes: args?.intervalMinutes,
          tz,
        },
        nowMs,
      );

      let route = null;
      if (args?.route !== undefined && args?.route !== null && args?.route !== '') {
        if (typeof args.route !== 'string') {
          throw new ToolError('route 必须是字符串或 null。', { code: 'BAD_ROUTE' });
        }
        route = args.route.trim().slice(0, 160) || null;
      }

      const outcome = await mutateSchedulesWithRetry(vault, nowIso, (items) => {
        if (items.length >= MAX_ASSISTANT_SCHEDULES) {
          throw new ToolError(`计划任务数量已达上限（${MAX_ASSISTANT_SCHEDULES} 条），请先清理旧任务。`, {
            code: 'SCHEDULE_LIMIT',
          });
        }
        const existingIds = new Set(items.map((it) => it.id));
        const newItem = {
          id: generateScheduleId(existingIds),
          title: rawTitle,
          triggerType,
          at: validatedTrigger.at,
          cron: validatedTrigger.cron,
          intervalMinutes: validatedTrigger.intervalMinutes,
          tz,
          prompt: rawPrompt,
          route,
          status: 'active',
          nextRunAt: validatedTrigger.nextRunAt,
          runCount: 0,
          lastRunAt: null,
          lastStatus: null,
          lastResult: null,
          source: 'agent',
          sourceRef: null,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        return {
          created: newItem,
          nextItems: [...items, newItem],
          updatedAt: nowIso,
        };
      });

      const created = outcome.created;
      const url = schedulesUrl(ctx?.aideskPublicBase);
      return [
        `已创建计划任务「${created.title}」（id=${created.id}）。`,
        `- 触发规则：${formatTriggerRule(created)}`,
        `- 下次触发 (UTC)：${created.nextRunAt}`,
        `- 状态：${created.status}（来源：${created.source}）`,
        `在线管理：${url}`,
      ].join('\n');
    });
  },
});

export const visuhiveScheduleUpdateTool = defineTool({
  name: 'visuhive_schedule_update',
  title: 'VisuHive Schedule Update',
  description:
    '按 id 更新一条 AI Desk 计划任务的标题、触发规则、时区、执行指令、模型路由或状态（active / paused / done / failed / cancelled），'
    + '并自动重新计算 nextRunAt。',
  mode: 'write-additive',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '必填：计划任务 id（sched_...）' },
      title: { type: 'string', description: '可选：新标题（≤120 字）' },
      triggerType: {
        type: 'string',
        enum: ['once', 'cron', 'interval'],
        description: '可选：新触发类型',
      },
      at: { type: ['string', 'null'], description: '可选：once 触发时间' },
      cron: { type: ['string', 'null'], description: '可选：5 段 Cron 表达式' },
      intervalMinutes: { type: ['integer', 'null'], description: '可选：间隔分钟数（1..43200）' },
      tz: { type: 'string', description: '可选：IANA 时区' },
      prompt: { type: 'string', description: '可选：新执行指令（≤4000 字）' },
      route: { type: ['string', 'null'], description: '可选：模型路由 ID（null 表示跟随当前会话）' },
      status: {
        type: 'string',
        enum: ['active', 'paused', 'done', 'failed', 'cancelled'],
        description: '可选：新状态（如 paused 暂停、active 恢复、cancelled 取消）',
      },
    },
    required: ['id'],
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const vault = requireVault(ctx);
      const id = typeof args?.id === 'string' ? args.id.trim() : '';
      if (!isValidScheduleId(id)) {
        throw new ToolError(`非法的计划任务 id：${id || '(空)'}（应以 sched_ 开头）。`, {
          code: 'BAD_SCHEDULE_ID',
        });
      }

      const nowMs = getNowMs(ctx);
      const nowIso = new Date(nowMs).toISOString();

      const outcome = await mutateSchedulesWithRetry(vault, nowIso, (items) => {
        const idx = items.findIndex((it) => it.id === id);
        if (idx < 0) {
          throw new ToolError(`没有找到计划任务：${id}。请先用 visuhive_schedule_list 查看现有任务。`, {
            code: 'NOT_FOUND',
          });
        }
        const cur = items[idx];

        let title = cur.title;
        if (args.title !== undefined) {
          if (typeof args.title !== 'string') {
            throw new ToolError('title 必须是字符串。', { code: 'BAD_TITLE' });
          }
          const clean = args.title.replace(/[\r\n\0]+/g, ' ').trim();
          if (!clean || clean.length > MAX_SCHEDULE_TITLE_CHARS) {
            throw new ToolError(`title 必须非空且不超过 ${MAX_SCHEDULE_TITLE_CHARS} 字。`, { code: 'BAD_TITLE' });
          }
          title = clean;
        }

        let prompt = cur.prompt;
        if (args.prompt !== undefined) {
          if (typeof args.prompt !== 'string') {
            throw new ToolError('prompt 必须是字符串。', { code: 'BAD_PROMPT' });
          }
          const clean = args.prompt.trim();
          if (!clean || clean.length > MAX_SCHEDULE_PROMPT_CHARS) {
            throw new ToolError(`prompt 必须非空且不超过 ${MAX_SCHEDULE_PROMPT_CHARS} 字。`, { code: 'BAD_PROMPT' });
          }
          prompt = clean;
        }

        let route = cur.route;
        if (args.route !== undefined) {
          if (args.route === null || args.route === '') {
            route = null;
          } else if (typeof args.route === 'string') {
            route = args.route.trim().slice(0, 160) || null;
          } else {
            throw new ToolError('route 必须是字符串或 null。', { code: 'BAD_ROUTE' });
          }
        }

        let status = cur.status;
        if (args.status !== undefined) {
          if (typeof args.status !== 'string' || !SCHEDULE_STATUSES.includes(args.status.trim())) {
            throw new ToolError(`无效的状态 status：${String(args.status)}。`, { code: 'BAD_STATUS' });
          }
          status = args.status.trim();
        }

        const triggerType = args.triggerType !== undefined
          ? String(args.triggerType).trim()
          : cur.triggerType;
        const tz = args.tz !== undefined
          ? String(args.tz).trim()
          : cur.tz;
        const at = args.at !== undefined ? args.at : cur.at;
        const cron = args.cron !== undefined ? args.cron : cur.cron;
        const intervalMinutes = args.intervalMinutes !== undefined ? args.intervalMinutes : cur.intervalMinutes;

        const validatedTrigger = validateTriggerSpec(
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

        const nextItems = [...items];
        nextItems[idx] = nextItem;
        return {
          updated: nextItem,
          nextItems,
          updatedAt: nowIso,
        };
      });

      const updated = outcome.updated;
      const url = schedulesUrl(ctx?.aideskPublicBase);
      return [
        `已更新计划任务「${updated.title}」（id=${updated.id}）。`,
        `- 触发规则：${formatTriggerRule(updated)}`,
        `- 状态：${updated.status}`,
        `- 下次触发 (UTC)：${updated.nextRunAt || '（无）'}`,
        `在线管理：${url}`,
      ].join('\n');
    });
  },
});

export const visuhiveScheduleDeleteTool = defineTool({
  name: 'visuhive_schedule_delete',
  title: 'VisuHive Schedule Delete',
  description:
    '按 id 删除一条 AI Desk 计划任务；若传入 cancel=true，则将状态标记为 cancelled（保留记录但不再触发）。',
  mode: 'write-destructive',
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: '必填：计划任务 id（sched_...）' },
      cancel: {
        type: 'boolean',
        description: '可选：为 true 时仅标记为 cancelled 而非物理删除（默认 false，直接删除）',
      },
    },
    required: ['id'],
  },
  isVisible: hasNotebookAuth,
  async handler(args, ctx) {
    return runWithVaultErrors(async () => {
      const vault = requireVault(ctx);
      const id = typeof args?.id === 'string' ? args.id.trim() : '';
      if (!isValidScheduleId(id)) {
        throw new ToolError(`非法的计划任务 id：${id || '(空)'}（应以 sched_ 开头）。`, {
          code: 'BAD_SCHEDULE_ID',
        });
      }
      const cancelOnly = Boolean(args?.cancel);
      const nowIso = new Date(getNowMs(ctx)).toISOString();

      const outcome = await mutateSchedulesWithRetry(vault, nowIso, (items) => {
        const idx = items.findIndex((it) => it.id === id);
        if (idx < 0) {
          throw new ToolError(`没有找到计划任务：${id}。请先用 visuhive_schedule_list 查看现有任务。`, {
            code: 'NOT_FOUND',
          });
        }
        const target = items[idx];
        if (cancelOnly) {
          const cancelledItem = {
            ...target,
            status: 'cancelled',
            nextRunAt: null,
            updatedAt: nowIso,
          };
          const nextItems = [...items];
          nextItems[idx] = cancelledItem;
          return {
            target: cancelledItem,
            nextItems,
            updatedAt: nowIso,
          };
        }
        return {
          target,
          nextItems: items.filter((it) => it.id !== id),
          updatedAt: nowIso,
        };
      });

      const url = schedulesUrl(ctx?.aideskPublicBase);
      if (cancelOnly) {
        return `已取消计划任务「${outcome.target.title}」（id=${outcome.target.id}，状态已置为 cancelled）。\n在线管理：${url}`;
      }
      return `已删除计划任务「${outcome.target.title}」（id=${outcome.target.id}）。\n在线管理：${url}`;
    });
  },
});
