// 保密条目（access="secret"）临时只读授权账本（secret_access.json，格式 vh-secret-access-v1）。
// 零外部依赖、零跨目录导入（供 mcp/ 稀疏检出与 web/server/bff.mjs 共同复用）。
// 安全铁律：票据严格绑定每把 mcpk 独立唯一的 ctx.auth.keyId（绝不误绑账号共用的 dataKey.keyId），
// 且缺失/空 keyId 时 Fail-Closed 拒绝签发或放行。
import { randomBytes } from 'node:crypto';

export const SECRET_ACCESS_KEY = 'secret_access.json';
export const SECRET_ACCESS_FORMAT = 'vh-secret-access-v1';
export const SECRET_TICKET_TTL_MS = 5 * 60 * 1000; // 5 分钟 = 300,000 ms
export const SECRET_HISTORY_RETENTION_MS = 24 * 60 * 60 * 1000; // 24 小时
export const SECRET_ACCESS_MAX_RECORDS = 100;

const VALID_STATUSES = new Set(['pending', 'approved', 'rejected', 'revoked']);
const VALID_KINDS = new Set(['doc', 'sheet', 'plan', 'file']);
const MAX_TITLE_LEN = 80;
const MAX_KEY_NAME_LEN = 60;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function cleanText(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\r\n\0]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function normalizeTs(raw, fallback = null) {
  if (raw === null || raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback;
}

/** 格式化请求密钥展示名：优先 keyName，为空时回退 keyId 脱敏摘要。 */
export function formatKeyLabel(keyId, keyName = '') {
  const cleanName = cleanText(keyName, MAX_KEY_NAME_LEN);
  if (cleanName) return cleanName;
  const cleanId = cleanText(String(keyId ?? ''), 128);
  if (!cleanId) return '未知密钥';
  if (cleanId.length <= 8) return cleanId;
  return `${cleanId.slice(0, 4)}…${cleanId.slice(-4)}`;
}

export function createEmptySecretAccessLedger(nowMs = Date.now()) {
  return {
    format: SECRET_ACCESS_FORMAT,
    updatedAt: normalizeTs(nowMs, Date.now()),
    records: [],
  };
}

export function normalizeSecretAccessRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const id = cleanText(String(raw.id ?? ''), 80);
  const itemId = cleanText(String(raw.itemId ?? ''), 200);
  const keyId = cleanText(String(raw.keyId ?? ''), 128);
  const status = typeof raw.status === 'string' ? raw.status.trim() : '';
  if (!id || !itemId || !keyId || !VALID_STATUSES.has(status)) return null;

  const rawKind = typeof raw.itemKind === 'string' ? raw.itemKind.trim() : '';
  const itemKind = VALID_KINDS.has(rawKind) ? rawKind : 'doc';
  const itemTitle = cleanText(String(raw.itemTitle ?? ''), MAX_TITLE_LEN) || itemId;
  const keyName = formatKeyLabel(keyId, typeof raw.keyName === 'string' ? raw.keyName : '');

  const requestedAt = normalizeTs(raw.requestedAt, 0);
  const updatedAt = normalizeTs(raw.updatedAt, requestedAt);
  const approvedAt = normalizeTs(raw.approvedAt, null);
  const expiresAt = normalizeTs(raw.expiresAt, null);
  const revokedAt = normalizeTs(raw.revokedAt, null);

  return {
    id,
    itemId,
    itemTitle,
    itemKind,
    keyId,
    keyName,
    status,
    requestedAt,
    updatedAt,
    approvedAt,
    expiresAt,
    revokedAt,
  };
}

/** 判断记录是否属于已终结且超过 24 小时可清理的历史记录。 */
function isExpiredTerminalRecord(record, nowMs) {
  if (record.status === 'rejected') {
    return nowMs - record.updatedAt > SECRET_HISTORY_RETENTION_MS;
  }
  if (record.status === 'revoked') {
    const refTs = record.revokedAt ?? record.updatedAt;
    return nowMs - refTs > SECRET_HISTORY_RETENTION_MS;
  }
  if (record.status === 'approved') {
    if (record.expiresAt === null) return true;
    return nowMs - record.expiresAt > SECRET_HISTORY_RETENTION_MS;
  }
  return false;
}

/** 判断记录是否仍在有效放行期内。 */
export function isSecretTicketActive(record, nowMs = Date.now()) {
  return Boolean(
    record
    && record.status === 'approved'
    && typeof record.expiresAt === 'number'
    && Number.isFinite(record.expiresAt)
    && nowMs < record.expiresAt,
  );
}

/**
 * 清理与合并记录列表：
 * 1. 按 (itemId, keyId) 去重，保留 updatedAt 最新的记录；
 * 2. 移除超过 24 小时的已终结历史记录（rejected / revoked / 过期超 24h 的 approved）；
 * 3. 控制上限（默认 100 条），优先保留 pending 与活跃 approved，再按 updatedAt 降序保留最新历史。
 */
export function pruneSecretAccessRecords(records, nowMs = Date.now(), maxRecords = SECRET_ACCESS_MAX_RECORDS) {
  const byPair = new Map();
  for (const raw of Array.isArray(records) ? records : []) {
    const rec = normalizeSecretAccessRecord(raw);
    if (!rec) continue;
    const pairKey = `${rec.itemId}\u0000${rec.keyId}`;
    const prev = byPair.get(pairKey);
    if (!prev || rec.updatedAt >= prev.updatedAt) {
      byPair.set(pairKey, rec);
    }
  }

  const kept = [];
  for (const rec of byPair.values()) {
    if (isExpiredTerminalRecord(rec, nowMs)) continue;
    kept.push(rec);
  }

  const priorityOf = (rec) => {
    if (rec.status === 'pending') return 0;
    if (isSecretTicketActive(rec, nowMs)) return 1;
    return 2;
  };

  kept.sort((a, b) => {
    const pa = priorityOf(a);
    const pb = priorityOf(b);
    if (pa !== pb) return pa - pb;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  });

  if (kept.length > maxRecords) {
    return kept.slice(0, maxRecords);
  }
  return kept;
}

export function normalizeSecretAccessLedger(raw, nowMs = Date.now()) {
  if (!isPlainObject(raw)) {
    return createEmptySecretAccessLedger(nowMs);
  }
  const records = [];
  if (Array.isArray(raw.records)) {
    for (const item of raw.records) {
      const rec = normalizeSecretAccessRecord(item);
      if (rec) records.push(rec);
    }
  }
  return {
    format: SECRET_ACCESS_FORMAT,
    updatedAt: normalizeTs(raw.updatedAt, nowMs),
    records,
  };
}

/**
 * 严格校验是否存在匹配 (itemId, keyId) 且未过期的 approved 只读票据。
 * 任一参数缺失或为空一律 Fail-Closed 返回 null。
 */
export function findActiveSecretTicket(ledger, itemId, keyId, nowMs = Date.now()) {
  const cleanItemId = typeof itemId === 'string' ? itemId.trim() : String(itemId ?? '').trim();
  const cleanKeyId = typeof keyId === 'string' ? keyId.trim() : '';
  if (!cleanItemId || !cleanKeyId) return null;
  const records = Array.isArray(ledger?.records) ? ledger.records : [];
  for (const rec of records) {
    if (
      rec
      && rec.itemId === cleanItemId
      && rec.keyId === cleanKeyId
      && isSecretTicketActive(rec, nowMs)
    ) {
      return rec;
    }
  }
  return null;
}

/** 构造供 AI Desk Web 端展示的快照视图（仅含 pending 待批与尚在有效期内的 active 放行票据，附 serverNow 与 remainingMs）。 */
export function getVisibleSecretAccessSnapshot(ledger, nowMs = Date.now()) {
  const safeNow = normalizeTs(nowMs, Date.now());
  const records = Array.isArray(ledger?.records) ? ledger.records : [];
  const pending = [];
  const active = [];

  for (const raw of records) {
    const rec = normalizeSecretAccessRecord(raw);
    if (!rec) continue;
    if (rec.status === 'pending') {
      pending.push({ ...rec, remainingMs: 0 });
    } else if (isSecretTicketActive(rec, safeNow)) {
      active.push({
        ...rec,
        remainingMs: Math.max(0, rec.expiresAt - safeNow),
      });
    }
  }

  pending.sort((a, b) => b.updatedAt - a.updatedAt || b.requestedAt - a.requestedAt);
  active.sort((a, b) => a.expiresAt - b.expiresAt || b.approvedAt - a.approvedAt);

  return {
    serverNow: safeNow,
    pending,
    active,
  };
}

/** 从 Vault 读取并规范化 secret_access.json（不存在时返回空账本与版本 0）。 */
export async function loadSecretAccessLedger(store, nowMs = Date.now()) {
  const snap = await store.read(SECRET_ACCESS_KEY);
  if (!snap || !snap.exists || snap.payload == null) {
    return {
      version: Number(snap?.version ?? 0),
      exists: false,
      ledger: createEmptySecretAccessLedger(nowMs),
    };
  }
  return {
    version: Number(snap.version ?? 0),
    exists: true,
    ledger: normalizeSecretAccessLedger(snap.payload, nowMs),
  };
}

/** 带 baseVersion CAS 409 重试（默认最多 4 次）与自动清理的账本更新原语。 */
export async function updateSecretAccessLedger(
  store,
  mutator,
  { now = Date.now, maxRetries = 4 } = {},
) {
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    const nowMs = now();
    const loaded = await loadSecretAccessLedger(store, nowMs);
    const outcome = mutator(loaded.ledger, nowMs);
    if (outcome.skipWrite) {
      return {
        ...outcome,
        ledger: loaded.ledger,
        version: loaded.version,
        snapshot: getVisibleSecretAccessSnapshot(loaded.ledger, nowMs),
      };
    }

    const nextRecords = pruneSecretAccessRecords(outcome.records, nowMs);
    const nextLedger = {
      format: SECRET_ACCESS_FORMAT,
      updatedAt: nowMs,
      records: nextRecords,
    };

    try {
      const writeRes = await store.write(SECRET_ACCESS_KEY, loaded.version, nextLedger);
      return {
        ...outcome,
        ledger: nextLedger,
        version: Number(writeRes?.version ?? loaded.version + 1),
        snapshot: getVisibleSecretAccessSnapshot(nextLedger, nowMs),
      };
    } catch (err) {
      if (typeof store.isConflict === 'function' && store.isConflict(err) && attempt < maxRetries - 1) {
        continue;
      }
      throw err;
    }
  }
  throw new Error('保密读取授权账本并发更新冲突，请稍后重试。');
}

function generateRequestId() {
  return `sreq_${randomBytes(8).toString('hex')}`;
}

/**
 * 幂等发起或刷新保密条目读取申请：
 * - 若 (itemId, keyId) 已有活跃 approved 票据（并发刚获批），不降级回 pending，直接返回 activeTicket；
 * - 若 (itemId, keyId) 已有 pending 记录，不新建第二张卡，仅刷新 updatedAt / itemTitle / keyName；
 * - 否则替换该 (itemId, keyId) 的已终结旧记录，写入新的 pending 申请。
 */
export async function requestSecretRead(
  store,
  { itemId, itemTitle, itemKind = 'doc', keyId, keyName = '' },
  { now = Date.now, maxRetries = 4 } = {},
) {
  const cleanItemId = cleanText(String(itemId ?? ''), 200);
  const cleanKeyId = cleanText(String(keyId ?? ''), 128);
  if (!cleanItemId) {
    throw new Error('requestSecretRead requires non-empty itemId.');
  }
  if (!cleanKeyId) {
    throw new Error('requestSecretRead requires non-empty keyId.');
  }
  const safeKind = VALID_KINDS.has(itemKind) ? itemKind : 'doc';
  const safeTitle = cleanText(String(itemTitle ?? ''), MAX_TITLE_LEN) || cleanItemId;
  const safeKeyName = formatKeyLabel(cleanKeyId, keyName);

  return updateSecretAccessLedger(
    store,
    (ledger, nowMs) => {
      const existingActive = findActiveSecretTicket(ledger, cleanItemId, cleanKeyId, nowMs);
      if (existingActive) {
        return {
          skipWrite: true,
          activeTicket: existingActive,
          record: existingActive,
          created: false,
        };
      }

      const records = [...ledger.records];
      const existingPendingIdx = records.findIndex(
        (r) => r.itemId === cleanItemId && r.keyId === cleanKeyId && r.status === 'pending',
      );

      if (existingPendingIdx >= 0) {
        const cur = records[existingPendingIdx];
        const refreshed = {
          ...cur,
          itemTitle: safeTitle,
          itemKind: safeKind,
          keyName: safeKeyName,
          updatedAt: nowMs,
        };
        const nextRecords = records.filter(
          (r, idx) => idx === existingPendingIdx || !(r.itemId === cleanItemId && r.keyId === cleanKeyId),
        );
        const targetIdx = nextRecords.findIndex((r) => r.id === cur.id);
        nextRecords[targetIdx] = refreshed;
        return {
          skipWrite: false,
          activeTicket: null,
          record: refreshed,
          created: false,
          records: nextRecords,
        };
      }

      const createdRecord = {
        id: generateRequestId(),
        itemId: cleanItemId,
        itemTitle: safeTitle,
        itemKind: safeKind,
        keyId: cleanKeyId,
        keyName: safeKeyName,
        status: 'pending',
        requestedAt: nowMs,
        updatedAt: nowMs,
        approvedAt: null,
        expiresAt: null,
        revokedAt: null,
      };
      const filtered = records.filter(
        (r) => !(r.itemId === cleanItemId && r.keyId === cleanKeyId),
      );
      filtered.push(createdRecord);
      return {
        skipWrite: false,
        activeTicket: null,
        record: createdRecord,
        created: true,
        records: filtered,
      };
    },
    { now, maxRetries },
  );
}

/** 批准指定待批申请：写入 approvedAt = now，expiresAt = now + 5 分钟（300,000 ms）。 */
export async function approveSecretAccessRequest(
  store,
  requestId,
  { now = Date.now, maxRetries = 4, ttlMs = SECRET_TICKET_TTL_MS } = {},
) {
  const wantId = cleanText(String(requestId ?? ''), 80);
  if (!wantId) {
    return { found: false, invalidState: false, record: null, snapshot: null };
  }
  return updateSecretAccessLedger(
    store,
    (ledger, nowMs) => {
      const idx = ledger.records.findIndex((r) => r.id === wantId);
      if (idx < 0) {
        return { skipWrite: true, found: false, invalidState: false, record: null };
      }
      const cur = ledger.records[idx];
      if (cur.status === 'approved' && isSecretTicketActive(cur, nowMs)) {
        return { skipWrite: true, found: true, invalidState: false, record: cur };
      }
      if (cur.status !== 'pending') {
        return { skipWrite: true, found: true, invalidState: true, currentStatus: cur.status, record: cur };
      }
      const approved = {
        ...cur,
        status: 'approved',
        approvedAt: nowMs,
        expiresAt: nowMs + ttlMs,
        revokedAt: null,
        updatedAt: nowMs,
      };
      const nextRecords = [...ledger.records];
      nextRecords[idx] = approved;
      return {
        skipWrite: false,
        found: true,
        invalidState: false,
        record: approved,
        records: nextRecords,
      };
    },
    { now, maxRetries },
  );
}

/** 拒绝指定待批申请（置为 rejected）。 */
export async function rejectSecretAccessRequest(
  store,
  requestId,
  { now = Date.now, maxRetries = 4 } = {},
) {
  const wantId = cleanText(String(requestId ?? ''), 80);
  if (!wantId) {
    return { found: false, invalidState: false, record: null, snapshot: null };
  }
  return updateSecretAccessLedger(
    store,
    (ledger, nowMs) => {
      const idx = ledger.records.findIndex((r) => r.id === wantId);
      if (idx < 0) {
        return { skipWrite: true, found: false, invalidState: false, record: null };
      }
      const cur = ledger.records[idx];
      if (cur.status === 'rejected') {
        return { skipWrite: true, found: true, invalidState: false, record: cur };
      }
      if (cur.status !== 'pending') {
        return { skipWrite: true, found: true, invalidState: true, currentStatus: cur.status, record: cur };
      }
      const rejected = {
        ...cur,
        status: 'rejected',
        updatedAt: nowMs,
      };
      const nextRecords = [...ledger.records];
      nextRecords[idx] = rejected;
      return {
        skipWrite: false,
        found: true,
        invalidState: false,
        record: rejected,
        records: nextRecords,
      };
    },
    { now, maxRetries },
  );
}

/** 一键立即锁回：将指定 approved 票据立即置为 revoked（revokedAt = now, expiresAt = now）。 */
export async function revokeSecretAccessTicket(
  store,
  requestId,
  { now = Date.now, maxRetries = 4 } = {},
) {
  const wantId = cleanText(String(requestId ?? ''), 80);
  if (!wantId) {
    return { found: false, invalidState: false, record: null, snapshot: null };
  }
  return updateSecretAccessLedger(
    store,
    (ledger, nowMs) => {
      const idx = ledger.records.findIndex((r) => r.id === wantId);
      if (idx < 0) {
        return { skipWrite: true, found: false, invalidState: false, record: null };
      }
      const cur = ledger.records[idx];
      if (cur.status === 'revoked') {
        return { skipWrite: true, found: true, invalidState: false, record: cur };
      }
      if (cur.status !== 'approved') {
        return { skipWrite: true, found: true, invalidState: true, currentStatus: cur.status, record: cur };
      }
      const revoked = {
        ...cur,
        status: 'revoked',
        revokedAt: nowMs,
        expiresAt: nowMs,
        updatedAt: nowMs,
      };
      const nextRecords = [...ledger.records];
      nextRecords[idx] = revoked;
      return {
        skipWrite: false,
        found: true,
        invalidState: false,
        record: revoked,
        records: nextRecords,
      };
    },
    { now, maxRetries },
  );
}
