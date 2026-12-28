// 客户端加密增量历史账本（vh-hist-v1）、跨版本 Diff（Markdown Unified Diff + 表格行列单元格 Diff）与摘要生成。
// 本模块零外部依赖、零跨目录导入（供 mcp/ 稀疏检出与 web/server/bff.mjs 共同复用），
// 数据格式与 windows/extension/visuhive_account/vh_history.py 100% 互通。

export const HISTORY_FORMAT = 'vh-hist-v1';
export const HISTORY_KEY_PREFIX = 'hist_';
export const CHECKPOINT_INTERVAL = 20;
export const RECENT_FULL_WINDOW = 200;
export const MAX_TOTAL_COMMITS = 300;
export const MAX_SUMMARY_LEN = 120;
export const LEGACY_BACKFILL_SUMMARY = '历史同步快照';

const MAX_MYERS_D = 2000;

export function historyKey(itemId) {
  return `${HISTORY_KEY_PREFIX}${String(itemId)}`;
}

export function isHistoryKey(key) {
  return typeof key === 'string' && key.startsWith(HISTORY_KEY_PREFIX);
}

export function historyKindOf(itemKind) {
  return itemKind === 'doc' ? 'doc' : 'table';
}

export function sanitizeSummary(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/[\r\n\0]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > MAX_SUMMARY_LEN ? cleaned.slice(0, MAX_SUMMARY_LEN) : cleaned;
}

const str = (v) => (v === null || v === undefined ? '' : String(v));

export function normalizeHistoryPayload(kind, payload) {
  if (kind === 'doc') {
    return { text: str(payload?.text) };
  }
  const cols = Array.isArray(payload?.cols) ? payload.cols.map(str) : [];
  const rows = Array.isArray(payload?.rows)
    ? payload.rows.map((r) => (Array.isArray(r) ? r.map(str) : []))
    : [];
  return { cols, rows };
}

// Mirrored in vh_history.py. Never stringify or truncate an invalid identity.
const validAgentId = (v) => typeof v === 'string' && /^[a-z0-9][a-z0-9_-]{1,47}$/.test(v);

function sourceFields(ref) {
  if (!validAgentId(ref?.agentId)) return {};
  const sourceRef = { agentId: ref.agentId };
  for (const key of ['runId', 'messageId']) {
    const value = ref[key];
    if (typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value)) sourceRef[key] = value;
  }
  return { sourceRef };
}

export function normalizeWriter(writer) {
  if (!writer || typeof writer !== 'object' || Array.isArray(writer)) return null;
  const out = {};
  if (typeof writer.kind === 'string' && writer.kind.trim()) out.kind = writer.kind.trim();
  if (typeof writer.loginId === 'string' && writer.loginId.trim()) out.loginId = writer.loginId.trim();
  if (typeof writer.name === 'string' && writer.name.trim()) out.name = writer.name.trim();
  if (validAgentId(writer.agentId)) out.agentId = writer.agentId;
  return Object.keys(out).length ? out : null;
}

/**
 * 按行切分并保留行尾分隔符（仅按 \n 切分，保留 \r\n 与 \n）。
 * 不变量：splitLinesKeepEnds(text).join('') === text，且与 Python re.findall(r"[^\n]*\n|[^\n]+", text) 逐元素一致。
 */
export function splitLinesKeepEnds(text) {
  const s = str(text);
  if (!s) return [];
  return s.match(/[^\n]*\n|[^\n]+/g) || [];
}

/**
 * 使用前后缀裁剪 + Myers O((N+M)D) 最短编辑脚本算法计算两序列的编辑操作：
 * 返回 [{ type: 'equal' | 'delete' | 'insert', aIdx, bIdx, item }]。
 * 当编辑距离超过 MAX_MYERS_D 时优雅退化为整段替换，严格控制内存上限。
 */
export function diffSequence(a, b, keyFn = (x) => x) {
  const n = a.length;
  const m = b.length;

  let prefix = 0;
  const minLen = Math.min(n, m);
  while (prefix < minLen && keyFn(a[prefix]) === keyFn(b[prefix])) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix
    && keyFn(a[n - 1 - suffix]) === keyFn(b[m - 1 - suffix])
  ) {
    suffix += 1;
  }

  const ops = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: 'equal', aIdx: i, bIdx: i, item: a[i] });
  }

  const aMidStart = prefix;
  const aMidLen = n - prefix - suffix;
  const bMidStart = prefix;
  const bMidLen = m - prefix - suffix;

  if (aMidLen === 0 && bMidLen > 0) {
    for (let j = 0; j < bMidLen; j += 1) {
      ops.push({ type: 'insert', aIdx: aMidStart, bIdx: bMidStart + j, item: b[bMidStart + j] });
    }
  } else if (bMidLen === 0 && aMidLen > 0) {
    for (let i = 0; i < aMidLen; i += 1) {
      ops.push({ type: 'delete', aIdx: aMidStart + i, bIdx: bMidStart, item: a[aMidStart + i] });
    }
  } else if (aMidLen > 0 && bMidLen > 0) {
    const aKeys = new Array(aMidLen);
    const bKeys = new Array(bMidLen);
    for (let i = 0; i < aMidLen; i += 1) aKeys[i] = keyFn(a[aMidStart + i]);
    for (let j = 0; j < bMidLen; j += 1) bKeys[j] = keyFn(b[bMidStart + j]);

    const midOps = myersDiffKeys(aKeys, bKeys, a, b, aMidStart, bMidStart);
    for (const op of midOps) ops.push(op);
  }

  for (let s = 0; s < suffix; s += 1) {
    const ai = n - suffix + s;
    const bi = m - suffix + s;
    ops.push({ type: 'equal', aIdx: ai, bIdx: bi, item: a[ai] });
  }

  return ops;
}

function myersDiffKeys(aKeys, bKeys, origA, origB, aOffset, bOffset) {
  const N = aKeys.length;
  const M = bKeys.length;
  const maxD = Math.min(N + M, MAX_MYERS_D);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace = [];

  let foundD = -1;
  for (let d = 0; d <= maxD; d += 1) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < N && y < M && aKeys[x] === bKeys[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= N && y >= M) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }

  if (foundD < 0) {
    // 超过编辑距离上限：退化为整段删除+插入（保持绝对无损与有界内存）
    const fallback = [];
    for (let i = 0; i < N; i += 1) {
      fallback.push({ type: 'delete', aIdx: aOffset + i, bIdx: bOffset, item: origA[aOffset + i] });
    }
    for (let j = 0; j < M; j += 1) {
      fallback.push({ type: 'insert', aIdx: aOffset + N, bIdx: bOffset + j, item: origB[bOffset + j] });
    }
    return fallback;
  }

  // 回溯恢复编辑脚本
  const rev = [];
  let x = N;
  let y = M;
  for (let d = foundD; d > 0; d -= 1) {
    const snap = trace[d];
    const k = x - y;
    const prevIdx = (kk) => snap[kk + d];
    let prevK;
    if (k === -d || (k !== d && prevIdx(k - 1) < prevIdx(k + 1))) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prevIdx(prevK);
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      rev.push({ type: 'equal', aIdx: aOffset + x, bIdx: bOffset + y, item: origA[aOffset + x] });
    }
    if (x === prevX) {
      y -= 1;
      rev.push({ type: 'insert', aIdx: aOffset + x, bIdx: bOffset + y, item: origB[bOffset + y] });
    } else {
      x -= 1;
      rev.push({ type: 'delete', aIdx: aOffset + x, bIdx: bOffset + y, item: origA[aOffset + x] });
    }
  }
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    rev.push({ type: 'equal', aIdx: aOffset + x, bIdx: bOffset + y, item: origA[aOffset + x] });
  }
  rev.reverse();
  return rev;
}

/** 将 diffSequence 的编辑操作合并为基于 baseSeq 原始坐标的紧凑 hunk 数组：[[start, deleteCount, insertItems], ...]。 */
export function computeSequenceHunks(baseSeq, targetSeq, keyFn = (x) => x) {
  const ops = diffSequence(baseSeq, targetSeq, keyFn);
  const hunks = [];
  let i = 0;
  let baseCursor = 0;
  while (i < ops.length) {
    if (ops[i].type === 'equal') {
      baseCursor += 1;
      i += 1;
      continue;
    }
    const start = baseCursor;
    let delCount = 0;
    const insItems = [];
    while (i < ops.length && ops[i].type !== 'equal') {
      if (ops[i].type === 'delete') {
        delCount += 1;
        baseCursor += 1;
      } else {
        insItems.push(ops[i].item);
      }
      i += 1;
    }
    hunks.push([start, delCount, insItems]);
  }
  return hunks;
}

function applySequenceHunks(baseSeq, hunks, cloneItem = (x) => x) {
  const out = [];
  let cursor = 0;
  for (const hunk of hunks) {
    if (!Array.isArray(hunk) || hunk.length < 3) {
      throw new Error('历史增量补丁格式损坏（hunk 无效）。');
    }
    const [start, delCount, insItems] = hunk;
    if (
      !Number.isInteger(start)
      || !Number.isInteger(delCount)
      || start < cursor
      || delCount < 0
      || start + delCount > baseSeq.length
      || !Array.isArray(insItems)
    ) {
      throw new Error('历史增量补丁坐标越界。');
    }
    for (let i = cursor; i < start; i += 1) {
      out.push(cloneItem(baseSeq[i]));
    }
    for (const item of insItems) {
      out.push(cloneItem(item));
    }
    cursor = start + delCount;
  }
  for (let i = cursor; i < baseSeq.length; i += 1) {
    out.push(cloneItem(baseSeq[i]));
  }
  return out;
}

// ---------------------------------------------------------------- Delta 编解码

export function createDocDelta(baseText, targetText) {
  const baseLines = splitLinesKeepEnds(baseText);
  const targetLines = splitLinesKeepEnds(targetText);
  const hunks = computeSequenceHunks(baseLines, targetLines);
  return { t: 'lines', hunks };
}

export function applyDocDelta(baseText, delta) {
  if (!delta || typeof delta !== 'object' || delta.t !== 'lines' || !Array.isArray(delta.hunks)) {
    throw new Error('文档增量补丁格式无效。');
  }
  const baseLines = splitLinesKeepEnds(baseText);
  const outLines = applySequenceHunks(baseLines, delta.hunks, str);
  return outLines.join('');
}

function rowKey(row) {
  return JSON.stringify(row);
}

function colsEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function createTableDelta(baseTable, targetTable) {
  const b = normalizeHistoryPayload('table', baseTable);
  const t = normalizeHistoryPayload('table', targetTable);
  const rowHunks = computeSequenceHunks(b.rows, t.rows, rowKey);
  return {
    t: 'table',
    cols: colsEqual(b.cols, t.cols) ? null : [...t.cols],
    rowHunks,
  };
}

export function applyTableDelta(baseTable, delta) {
  if (!delta || typeof delta !== 'object' || delta.t !== 'table' || !Array.isArray(delta.rowHunks)) {
    throw new Error('表格增量补丁格式无效。');
  }
  const b = normalizeHistoryPayload('table', baseTable);
  const cols = Array.isArray(delta.cols) ? delta.cols.map(str) : [...b.cols];
  const rows = applySequenceHunks(
    b.rows,
    delta.rowHunks,
    (row) => (Array.isArray(row) ? row.map(str) : []),
  );
  return { cols, rows };
}

export function createPayloadDelta(kind, basePayload, targetPayload) {
  if (kind === 'doc') {
    return createDocDelta(basePayload?.text ?? '', targetPayload?.text ?? '');
  }
  return createTableDelta(basePayload, targetPayload);
}

export function applyPayloadDelta(kind, basePayload, delta) {
  if (kind === 'doc') {
    return { text: applyDocDelta(basePayload?.text ?? '', delta) };
  }
  return applyTableDelta(basePayload, delta);
}

export function payloadsEqual(kind, a, b) {
  const na = normalizeHistoryPayload(kind, a);
  const nb = normalizeHistoryPayload(kind, b);
  if (kind === 'doc') return na.text === nb.text;
  if (!colsEqual(na.cols, nb.cols) || na.rows.length !== nb.rows.length) return false;
  for (let i = 0; i < na.rows.length; i += 1) {
    if (rowKey(na.rows[i]) !== rowKey(nb.rows[i])) return false;
  }
  return true;
}

// ---------------------------------------------------------------- 账本模型（vh-hist-v1）

export function createEmptyLedger(itemId, kind) {
  return {
    format: HISTORY_FORMAT,
    itemId: String(itemId),
    kind: historyKindOf(kind),
    commits: [],
  };
}

export function normalizeLedger(raw, itemId, kind) {
  const expectedKind = historyKindOf(kind);
  if (!raw || typeof raw !== 'object' || raw.format !== HISTORY_FORMAT || !Array.isArray(raw.commits)) {
    return createEmptyLedger(itemId, expectedKind);
  }
  const byVersion = new Map();
  for (const c of raw.commits) {
    if (!c || typeof c !== 'object') continue;
    const version = Number(c.version);
    if (!Number.isInteger(version) || version < 1) continue;
    const mode = c.mode === 'checkpoint' || c.mode === 'delta' ? c.mode : null;
    if (!mode) continue;
    if (mode === 'checkpoint' && (!c.snapshot || typeof c.snapshot !== 'object')) continue;
    if (mode === 'delta' && (!c.delta || typeof c.delta !== 'object')) continue;

    const normalized = {
      version,
      updatedAt: c.updatedAt ?? null,
      writer: normalizeWriter(c.writer),
      ...sourceFields(c.sourceRef),
      summary: sanitizeSummary(c.summary),
      mode,
    };
    if (mode === 'checkpoint') {
      normalized.snapshot = normalizeHistoryPayload(expectedKind, c.snapshot);
    } else {
      if (Number.isInteger(c.baseVersion) && c.baseVersion >= 1 && c.baseVersion < version) {
        normalized.baseVersion = c.baseVersion;
      }
      normalized.delta = structuredClone(c.delta);
    }
    byVersion.set(version, normalized);
  }
  const commits = [...byVersion.values()].sort((a, b) => a.version - b.version);
  return {
    format: HISTORY_FORMAT,
    itemId: String(itemId),
    kind: expectedKind,
    commits,
  };
}

/** O(1) 从账本无损还原任意指定整数版本（Checkpoint 直接返回，Delta 基于最近前序 Checkpoint 一步还原）。 */
export function reconstructVersion(ledger, targetVersion) {
  if (!ledger || !Array.isArray(ledger.commits)) return null;
  const ver = Number(targetVersion);
  if (!Number.isInteger(ver) || ver < 1) return null;
  const kind = historyKindOf(ledger.kind);

  const idx = ledger.commits.findIndex((c) => c.version === ver);
  if (idx < 0) return null;
  const commit = ledger.commits[idx];
  if (commit.mode === 'checkpoint') {
    return {
      commit,
      payload: normalizeHistoryPayload(kind, commit.snapshot),
    };
  }

  let baseCommit = null;
  if (Number.isInteger(commit.baseVersion)) {
    baseCommit = ledger.commits.find(
      (c) => c.version === commit.baseVersion && c.mode === 'checkpoint',
    ) || null;
  }
  if (!baseCommit) {
    for (let i = idx - 1; i >= 0; i -= 1) {
      if (ledger.commits[i].mode === 'checkpoint') {
        baseCommit = ledger.commits[i];
        break;
      }
    }
  }
  if (!baseCommit) return null;

  const payload = applyPayloadDelta(kind, baseCommit.snapshot, commit.delta);
  return { commit, payload };
}

function findPrecedingCheckpoint(commits, beforeVersion) {
  let latest = null;
  let countSince = 0;
  for (const c of commits) {
    if (c.version >= beforeVersion) break;
    if (c.mode === 'checkpoint') {
      latest = c;
      countSince = 0;
    } else if (latest) {
      countSince += 1;
    }
  }
  return { checkpoint: latest, countSince };
}

/**
 * 分层保留窗口裁剪：
 * - 最近 RECENT_FULL_WINDOW（200）版全量细粒度保留；
 * - 更早版本保留首版（必为 checkpoint）及周期性 checkpoint 里程碑；
 * - 总条数控制在 MAX_TOTAL_COMMITS（300）以内；
 * - 强制保证任意留存 delta 所依赖的 baseVersion checkpoint 绝不丢失（零断链）。
 */
export function pruneLedger(
  ledger,
  {
    recentWindow = RECENT_FULL_WINDOW,
    maxTotal = MAX_TOTAL_COMMITS,
  } = {},
) {
  const kind = historyKindOf(ledger.kind);
  const commits = ledger.commits;
  if (commits.length <= recentWindow) {
    return ensureChainIntegrity(ledger);
  }

  const splitIdx = commits.length - recentWindow;
  const older = commits.slice(0, splitIdx);
  const recent = commits.slice(splitIdx);

  // 收集 recent 中所有 delta 引用的 checkpoint 版本，防止被裁剪
  const pinnedVersions = new Set();
  for (const c of recent) {
    if (c.mode === 'delta' && Number.isInteger(c.baseVersion)) {
      pinnedVersions.add(c.baseVersion);
    }
  }

  // older[0] 作为历史起点必须保留为 checkpoint
  const firstReconstructed = reconstructVersion(ledger, older[0].version);
  const firstCommit = firstReconstructed
    ? {
        version: older[0].version,
        updatedAt: older[0].updatedAt ?? null,
        writer: older[0].writer ?? null,
        ...sourceFields(older[0].sourceRef),
        summary: older[0].summary || '',
        mode: 'checkpoint',
        snapshot: firstReconstructed.payload,
      }
    : older[0];

  const olderCheckpoints = [];
  const seenOlder = new Set();
  const pushOlder = (c) => {
    if (seenOlder.has(c.version)) return;
    seenOlder.add(c.version);
    olderCheckpoints.push(c);
  };

  pushOlder(firstCommit);
  for (let i = 1; i < older.length; i += 1) {
    const c = older[i];
    if (c.mode === 'checkpoint' || pinnedVersions.has(c.version)) {
      if (c.mode === 'checkpoint') {
        pushOlder(c);
      } else {
        const rec = reconstructVersion(ledger, c.version);
        if (rec) {
          pushOlder({
            version: c.version,
            updatedAt: c.updatedAt ?? null,
            writer: c.writer ?? null,
            ...sourceFields(c.sourceRef),
            summary: c.summary || '',
            mode: 'checkpoint',
            snapshot: rec.payload,
          });
        }
      }
    }
  }

  olderCheckpoints.sort((a, b) => a.version - b.version);

  const maxOlder = Math.max(1, maxTotal - recent.length);
  let keptOlder = olderCheckpoints;
  if (keptOlder.length > maxOlder) {
    // 永远保留首版与被 recent 引用的 checkpoint，其余按步长均匀抽稀
    const mustKeep = new Set([keptOlder[0].version, ...pinnedVersions]);
    const pinned = keptOlder.filter((c) => mustKeep.has(c.version));
    const optional = keptOlder.filter((c) => !mustKeep.has(c.version));
    const slots = Math.max(0, maxOlder - pinned.length);
    const chosen = [];
    if (slots > 0 && optional.length > 0) {
      if (slots >= optional.length) {
        chosen.push(...optional);
      } else {
        const step = optional.length / slots;
        for (let i = 0; i < slots; i += 1) {
          chosen.push(optional[Math.min(optional.length - 1, Math.floor(i * step))]);
        }
      }
    }
    keptOlder = [...pinned, ...chosen].sort((a, b) => a.version - b.version);
  }

  // 若 recent[0] 仍依赖被删的旧 checkpoint（极端边界），直接将其提升为 checkpoint
  const keptVersions = new Set(keptOlder.map((c) => c.version));
  const fixedRecent = recent.map((c) => {
    if (c.mode === 'delta') {
      const baseOk = Number.isInteger(c.baseVersion)
        && (keptVersions.has(c.baseVersion) || recent.some((r) => r.version === c.baseVersion && r.mode === 'checkpoint'));
      if (!baseOk) {
        const rec = reconstructVersion(ledger, c.version);
        if (rec) {
          return {
            version: c.version,
            updatedAt: c.updatedAt ?? null,
            writer: c.writer ?? null,
            ...sourceFields(c.sourceRef),
            summary: c.summary || '',
            mode: 'checkpoint',
            snapshot: rec.payload,
          };
        }
      }
    }
    return c;
  });

  const next = {
    format: HISTORY_FORMAT,
    itemId: ledger.itemId,
    kind,
    commits: [...keptOlder, ...fixedRecent].sort((a, b) => a.version - b.version),
  };
  return ensureChainIntegrity(next);
}

function ensureChainIntegrity(ledger) {
  const kind = historyKindOf(ledger.kind);
  const checkpoints = new Set();
  for (let i = 0; i < ledger.commits.length; i += 1) {
    const c = ledger.commits[i];
    if (c.mode === 'checkpoint') {
      checkpoints.add(c.version);
      continue;
    }
    if (!Number.isInteger(c.baseVersion) || !checkpoints.has(c.baseVersion)) {
      const rec = reconstructVersion(ledger, c.version);
      if (rec) {
        ledger.commits[i] = {
          version: c.version,
          updatedAt: c.updatedAt ?? null,
          writer: c.writer ?? null,
          ...sourceFields(c.sourceRef),
          summary: c.summary || '',
          mode: 'checkpoint',
          snapshot: rec.payload,
        };
        checkpoints.add(c.version);
      }
    }
  }
  ledger.kind = kind;
  return ledger;
}

/**
 * 向账本追加或更新一条指定整数版本的提交，自动选择 Checkpoint 或相对最近前序 Checkpoint 的紧凑 Delta，
 * 并自动执行分层裁剪保证链完整。
 */
export function appendCommitToLedger(
  rawLedger,
  {
    version,
    updatedAt = Date.now(),
    writer = null,
    sourceRef = null,
    summary = '',
    payload,
    forceCheckpoint = false,
    checkpointInterval = CHECKPOINT_INTERVAL,
    recentWindow = RECENT_FULL_WINDOW,
    maxTotal = MAX_TOTAL_COMMITS,
  },
) {
  const ver = Number(version);
  if (!Number.isInteger(ver) || ver < 1) {
    throw new Error(`无效的历史版本号：${version}`);
  }
  const ledger = normalizeLedger(rawLedger, rawLedger?.itemId ?? '', rawLedger?.kind ?? 'doc');
  const kind = ledger.kind;
  const cleanPayload = normalizeHistoryPayload(kind, payload);
  const cleanWriter = normalizeWriter(writer);
  const cleanSummary = sanitizeSummary(summary);

  // 若该版本已存在，先暂存其后可能依赖它的 delta 的明文，避免覆盖 checkpoint 造成断链
  const existingIdx = ledger.commits.findIndex((c) => c.version === ver);
  const dependentPlain = new Map();
  if (existingIdx >= 0) {
    for (const c of ledger.commits) {
      if (c.mode === 'delta' && c.baseVersion === ver) {
        const rec = reconstructVersion(ledger, c.version);
        if (rec) dependentPlain.set(c.version, rec.payload);
      }
    }
  }

  const others = ledger.commits.filter((c) => c.version !== ver);
  const { checkpoint, countSince } = findPrecedingCheckpoint(others, ver);

  let commit;
  const needCheckpoint =
    forceCheckpoint
    || !checkpoint
    || (countSince + 1) >= checkpointInterval;

  if (!needCheckpoint && checkpoint) {
    const delta = createPayloadDelta(kind, checkpoint.snapshot, cleanPayload);
    let verified = false;
    try {
      const rebuilt = applyPayloadDelta(kind, checkpoint.snapshot, delta);
      verified = payloadsEqual(kind, rebuilt, cleanPayload);
    } catch {
      verified = false;
    }
    const deltaBytes = JSON.stringify(delta).length;
    const snapBytes = JSON.stringify(cleanPayload).length;
    if (verified && deltaBytes < snapBytes) {
      commit = {
        version: ver,
        updatedAt: updatedAt ?? null,
        writer: cleanWriter,
        ...sourceFields(sourceRef),
        summary: cleanSummary,
        mode: 'delta',
        baseVersion: checkpoint.version,
        delta,
      };
    }
  }

  if (!commit) {
    commit = {
      version: ver,
      updatedAt: updatedAt ?? null,
      writer: cleanWriter,
      ...sourceFields(sourceRef),
      summary: cleanSummary,
      mode: 'checkpoint',
      snapshot: cleanPayload,
    };
  }

  ledger.commits = [...others, commit].sort((a, b) => a.version - b.version);

  // 若原有 checkpoint 被覆盖，重新确保依赖它的 delta 有效
  if (dependentPlain.size > 0) {
    for (let i = 0; i < ledger.commits.length; i += 1) {
      const c = ledger.commits[i];
      if (!dependentPlain.has(c.version)) continue;
      const targetPayload = dependentPlain.get(c.version);
      if (commit.mode === 'checkpoint') {
        const delta = createPayloadDelta(kind, commit.snapshot, targetPayload);
        ledger.commits[i] = { ...c, baseVersion: commit.version, delta };
      } else {
        ledger.commits[i] = {
          version: c.version,
          updatedAt: c.updatedAt,
          writer: c.writer,
          ...sourceFields(c.sourceRef),
          summary: c.summary,
          mode: 'checkpoint',
          snapshot: targetPayload,
        };
      }
    }
  }

  return pruneLedger(ledger, { recentWindow, maxTotal });
}

/** 合并两份账本（用于 CAS 409 重试）：按 version 升序去重重建，保留非空摘要与最新元信息。 */
export function mergeLedgers(baseLedger, incomingLedger) {
  const itemId = baseLedger?.itemId || incomingLedger?.itemId || '';
  const kind = historyKindOf(baseLedger?.kind || incomingLedger?.kind || 'doc');
  const normBase = normalizeLedger(baseLedger, itemId, kind);
  const normInc = normalizeLedger(incomingLedger, itemId, kind);

  const byVersion = new Map();
  for (const ledger of [normBase, normInc]) {
    for (const c of ledger.commits) {
      const rec = reconstructVersion(ledger, c.version);
      if (!rec) continue;
      const prev = byVersion.get(c.version);
      if (!prev) {
        byVersion.set(c.version, {
          version: c.version,
          updatedAt: c.updatedAt ?? null,
          writer: c.writer ?? null,
          ...sourceFields(c.sourceRef),
          summary: c.summary || '',
          payload: rec.payload,
        });
      } else {
        byVersion.set(c.version, {
          version: c.version,
          updatedAt: c.updatedAt ?? prev.updatedAt,
          writer: c.writer || prev.writer,
          ...sourceFields(c.sourceRef ?? prev.sourceRef),
          summary: (c.summary && c.summary !== LEGACY_BACKFILL_SUMMARY) ? c.summary : (prev.summary || c.summary),
          payload: rec.payload,
        });
      }
    }
  }

  let merged = createEmptyLedger(itemId, kind);
  const sorted = [...byVersion.values()].sort((a, b) => a.version - b.version);
  for (const item of sorted) {
    merged = appendCommitToLedger(merged, item);
  }
  return merged;
}

// ---------------------------------------------------------------- Diff 引擎（Markdown Unified Diff + 表格结构化 Diff）

function splitPlainLines(text) {
  const s = str(text);
  if (!s) return [];
  return s.replace(/\r\n/g, '\n').split('\n');
}

export function computeDocDiff(fromText, toText, { fromVersion = 0, toVersion = 0, contextLines = 3 } = {}) {
  const ctx = Math.max(0, Math.min(20, Number.isInteger(contextLines) ? contextLines : 3));
  const aLines = splitPlainLines(fromText);
  const bLines = splitPlainLines(toText);

  if (str(fromText).replace(/\r\n/g, '\n') === str(toText).replace(/\r\n/g, '\n')) {
    return {
      kind: 'doc',
      fromVersion,
      toVersion,
      identical: true,
      stats: { added: 0, removed: 0 },
      hunks: [],
      unified: '',
    };
  }

  const ops = diffSequence(aLines, bLines);
  let added = 0;
  let removed = 0;
  const enriched = [];
  let oldNo = 1;
  let newNo = 1;
  for (const op of ops) {
    if (op.type === 'equal') {
      enriched.push({ type: 'context', oldLine: oldNo, newLine: newNo, text: op.item });
      oldNo += 1;
      newNo += 1;
    } else if (op.type === 'delete') {
      removed += 1;
      enriched.push({ type: 'del', oldLine: oldNo, newLine: null, text: op.item });
      oldNo += 1;
    } else {
      added += 1;
      enriched.push({ type: 'add', oldLine: null, newLine: newNo, text: op.item });
      newNo += 1;
    }
  }

  // 按 contextLines 聚类生成标准 Unified Diff hunks
  const changeIndices = [];
  for (let i = 0; i < enriched.length; i += 1) {
    if (enriched[i].type !== 'context') changeIndices.push(i);
  }

  const ranges = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(enriched.length - 1, idx + ctx);
    if (ranges.length === 0 || start > ranges[ranges.length - 1][1] + 1) {
      ranges.push([start, end]);
    } else {
      ranges[ranges.length - 1][1] = end;
    }
  }

  const hunks = [];
  const unifiedLines = [`--- v${fromVersion}`, `+++ v${toVersion}`];

  for (const [start, end] of ranges) {
    const slice = enriched.slice(start, end + 1);
    let oldCount = 0;
    let newCount = 0;
    let oldStart = null;
    let newStart = null;

    for (const line of slice) {
      if (line.type === 'context' || line.type === 'del') {
        if (oldStart === null) oldStart = line.oldLine;
        oldCount += 1;
      }
      if (line.type === 'context' || line.type === 'add') {
        if (newStart === null) newStart = line.newLine;
        newCount += 1;
      }
    }
    if (oldStart === null) {
      oldStart = Math.max(0, (slice[0]?.newLine ?? 1) - 1);
    }
    if (newStart === null) {
      newStart = Math.max(0, (slice[0]?.oldLine ?? 1) - 1);
    }

    const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
    unifiedLines.push(header);
    for (const line of slice) {
      const prefix = line.type === 'add' ? '+' : (line.type === 'del' ? '-' : ' ');
      unifiedLines.push(`${prefix}${line.text}`);
    }
    hunks.push({
      oldStart,
      oldCount,
      newStart,
      newCount,
      header,
      lines: slice,
    });
  }

  return {
    kind: 'doc',
    fromVersion,
    toVersion,
    identical: false,
    stats: { added, removed },
    hunks,
    unified: unifiedLines.join('\n'),
  };
}

export function computeTableDiff(fromTable, toTable, { fromVersion = 0, toVersion = 0 } = {}) {
  const oldT = normalizeHistoryPayload('table', fromTable);
  const newT = normalizeHistoryPayload('table', toTable);
  const colsChanged = !colsEqual(oldT.cols, newT.cols);
  const ops = diffSequence(oldT.rows, newT.rows, rowKey);

  const changes = [];
  let addedRows = 0;
  let removedRows = 0;
  let modifiedRows = 0;
  let changedCells = 0;

  let i = 0;
  let oldRowNo = 1;
  let newRowNo = 1;
  while (i < ops.length) {
    if (ops[i].type === 'equal') {
      oldRowNo += 1;
      newRowNo += 1;
      i += 1;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < ops.length && ops[i].type !== 'equal') {
      if (ops[i].type === 'delete') {
        dels.push({ rowNo: oldRowNo, values: ops[i].item });
        oldRowNo += 1;
      } else {
        adds.push({ rowNo: newRowNo, values: ops[i].item });
        newRowNo += 1;
      }
      i += 1;
    }

    const paired = Math.min(dels.length, adds.length);
    for (let p = 0; p < paired; p += 1) {
      const d = dels[p];
      const a = adds[p];
      const width = Math.max(oldT.cols.length, newT.cols.length, d.values.length, a.values.length);
      const cellDiffs = [];
      for (let c = 0; c < width; c += 1) {
        const oldVal = d.values[c] ?? '';
        const newVal = a.values[c] ?? '';
        if (oldVal !== newVal) {
          cellDiffs.push({
            colIndex: c,
            colName: newT.cols[c] || oldT.cols[c] || `列${c + 1}`,
            oldVal,
            newVal,
          });
        }
      }
      modifiedRows += 1;
      changedCells += cellDiffs.length;
      changes.push({
        type: 'modified',
        oldRow: d.rowNo,
        newRow: a.rowNo,
        oldValues: d.values,
        newValues: a.values,
        cells: cellDiffs,
      });
    }
    for (let p = paired; p < dels.length; p += 1) {
      removedRows += 1;
      changes.push({
        type: 'removed',
        oldRow: dels[p].rowNo,
        values: dels[p].values,
      });
    }
    for (let p = paired; p < adds.length; p += 1) {
      addedRows += 1;
      changes.push({
        type: 'added',
        newRow: adds[p].rowNo,
        values: adds[p].values,
      });
    }
  }

  const identical = !colsChanged && changes.length === 0;
  const diff = {
    kind: 'table',
    fromVersion,
    toVersion,
    identical,
    colsChanged,
    oldCols: oldT.cols,
    newCols: newT.cols,
    stats: { addedRows, removedRows, modifiedRows, changedCells },
    changes,
  };
  diff.summaryText = formatTableDiffMarkdown(diff);
  return diff;
}

export function computePayloadDiff(kind, fromPayload, toPayload, opts = {}) {
  const k = historyKindOf(kind);
  if (k === 'doc') {
    return computeDocDiff(fromPayload?.text ?? '', toPayload?.text ?? '', opts);
  }
  return computeTableDiff(fromPayload, toPayload, opts);
}

const inlineClip = (s, max = 80) => {
  const clean = str(s).replace(/\r?\n/g, '↵');
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};

function formatTableDiffMarkdown(diff) {
  if (diff.identical) {
    return '两版表格内容完全一致，没有差异。';
  }
  const lines = [];
  if (diff.colsChanged) {
    lines.push(`- 表头变更：\`[${diff.oldCols.join(' | ')}]\` → \`[${diff.newCols.join(' | ')}]\``);
  }
  const colNames = diff.newCols.length ? diff.newCols : diff.oldCols;
  const formatRowBrief = (values) => values
    .map((val, idx) => `${colNames[idx] || `列${idx + 1}`}=${inlineClip(val, 40)}`)
    .join(' | ');

  for (const ch of diff.changes) {
    if (ch.type === 'added') {
      lines.push(`- [新增 第 ${ch.newRow} 行] ${formatRowBrief(ch.values)}`);
    } else if (ch.type === 'removed') {
      lines.push(`- [删除 原第 ${ch.oldRow} 行] ${formatRowBrief(ch.values)}`);
    } else if (ch.type === 'modified') {
      for (const cell of ch.cells) {
        lines.push(`- [行 ${ch.newRow} · ${cell.colName}]: ${inlineClip(cell.oldVal)} → ${inlineClip(cell.newVal)}`);
      }
    }
  }
  return lines.join('\n');
}

export function formatDiffMarkdown(kind, diff) {
  const k = historyKindOf(kind);
  if (diff.identical) {
    return k === 'doc' ? '两版文档内容完全一致，没有差异。' : '两版表格内容完全一致，没有差异。';
  }
  if (k === 'doc') {
    const stats = `变更统计：+${diff.stats.added} / -${diff.stats.removed} 行`;
    return `${stats}\n\n\`\`\`diff\n${diff.unified}\n\`\`\``;
  }
  const s = diff.stats;
  const parts = [];
  if (diff.colsChanged) parts.push('表头已修改');
  if (s.addedRows) parts.push(`+${s.addedRows} 行`);
  if (s.removedRows) parts.push(`-${s.removedRows} 行`);
  if (s.modifiedRows) parts.push(`${s.modifiedRows} 行修改（${s.changedCells} 处单元格变更）`);
  const statsLine = `变更统计：${parts.join('，') || '有变更'}`;
  return `${statsLine}\n\n${diff.summaryText || formatTableDiffMarkdown(diff)}`;
}

// ---------------------------------------------------------------- 精确改动行号 / 行范围提取（供跨条目最近改动总览使用）

const MAX_DISPLAY_SPANS = 4;

function formatSpanList(labels, emptyFallback) {
  if (!labels.length) return emptyFallback;
  if (labels.length <= MAX_DISPLAY_SPANS) return labels.join('、');
  return `${labels.slice(0, MAX_DISPLAY_SPANS).join('、')} 等 ${labels.length} 处`;
}

/**
 * 从 Markdown 文档 Diff 中提取零上下文的精确增删改连续行区间（不受 Unified Diff 的 contextLines 扩展影响）。
 * 返回数组每项为 { type: 'change' | 'delete', oldStart, oldCount, newStart, newCount, label }。
 */
export function extractDocChangeSpans(diff) {
  if (!diff || diff.identical || !Array.isArray(diff.hunks) || diff.hunks.length === 0) {
    return [];
  }
  const spans = [];
  const pushSpan = (oldStart, oldCount, newStart, newCount) => {
    if (newCount > 0) {
      const label = newCount === 1
        ? `第 ${newStart} 行`
        : `第 ${newStart}~${newStart + newCount - 1} 行`;
      spans.push({ type: 'change', oldStart, oldCount, newStart, newCount, label });
    } else if (oldCount > 0) {
      const label = oldCount === 1
        ? `原第 ${oldStart} 行删除`
        : `原第 ${oldStart}~${oldStart + oldCount - 1} 行删除`;
      spans.push({ type: 'delete', oldStart, oldCount, newStart, newCount, label });
    }
  };

  for (const hunk of diff.hunks) {
    if (Array.isArray(hunk.lines) && hunk.lines.length > 0) {
      let i = 0;
      while (i < hunk.lines.length) {
        if (hunk.lines[i].type === 'context') {
          i += 1;
          continue;
        }
        let oldStart = 0;
        let oldCount = 0;
        let newStart = 0;
        let newCount = 0;
        while (i < hunk.lines.length && hunk.lines[i].type !== 'context') {
          const line = hunk.lines[i];
          if (line.type === 'del') {
            if (oldCount === 0) oldStart = Number(line.oldLine ?? 0);
            oldCount += 1;
          } else if (line.type === 'add') {
            if (newCount === 0) newStart = Number(line.newLine ?? 0);
            newCount += 1;
          }
          i += 1;
        }
        pushSpan(oldStart, oldCount, newStart, newCount);
      }
    } else {
      pushSpan(
        Number(hunk.oldStart ?? 0),
        Number(hunk.oldCount ?? 0),
        Number(hunk.newStart ?? 0),
        Number(hunk.newCount ?? 0),
      );
    }
  }
  return spans;
}

/**
 * 从表格 / 计划表 Diff 中聚合表头变更与连续行号区间。
 * 返回数组每项为 { type: 'cols' | 'modified' | 'added' | 'removed', start?, end?, label }。
 */
export function extractTableChangeSpans(diff) {
  if (!diff || diff.identical) return [];
  const spans = [];
  if (diff.colsChanged) {
    spans.push({ type: 'cols', label: '表头' });
  }
  const changes = Array.isArray(diff.changes) ? diff.changes : [];
  const runs = [];
  for (const ch of changes) {
    const type = ch?.type;
    if (type !== 'modified' && type !== 'added' && type !== 'removed') continue;
    const rowNo = Number(type === 'removed' ? ch.oldRow : ch.newRow);
    if (!Number.isInteger(rowNo) || rowNo < 1) continue;
    const last = runs[runs.length - 1];
    if (last && last.type === type && rowNo === last.end + 1) {
      last.end = rowNo;
    } else {
      runs.push({ type, start: rowNo, end: rowNo });
    }
  }
  for (const run of runs) {
    const range = run.start === run.end ? `${run.start}` : `${run.start}~${run.end}`;
    let label;
    if (run.type === 'modified') label = `第 ${range} 行`;
    else if (run.type === 'added') label = `新增第 ${range} 行`;
    else label = `删除原第 ${range} 行`;
    spans.push({ type: run.type, start: run.start, end: run.end, label });
  }
  return spans;
}

/** 为新建 v1（无前置版本）生成精确改动位置与增删统计。 */
export function summarizeNewPayloadLocation(kind, payload) {
  const k = historyKindOf(kind);
  if (k === 'doc') {
    const text = str(payload?.text);
    const lines = splitPlainLines(text);
    const n = lines.length;
    if (n === 0) {
      return { location: '空文档（新建）', statsText: '+0 / -0 行', spans: [] };
    }
    if (n === 1) {
      return {
        location: '第 1 行（新建）',
        statsText: '+1 / -0 行',
        spans: [{ type: 'new', newStart: 1, newCount: 1, label: '第 1 行（新建）' }],
      };
    }
    const label = `第 1~${n} 行（新建）`;
    return {
      location: label,
      statsText: `+${n} / -0 行`,
      spans: [{ type: 'new', newStart: 1, newCount: n, label }],
    };
  }
  const norm = normalizeHistoryPayload('table', payload);
  const label = `新建表格（${norm.cols.length} 列，${norm.rows.length} 行）`;
  return {
    location: label,
    statsText: `+${norm.rows.length} 行`,
    spans: [{ type: 'new', label }],
  };
}

/** 从 computePayloadDiff 的结果提取精确改动位置与增删统计。 */
export function summarizeDiffLocation(kind, diff) {
  const k = historyKindOf(kind);
  if (k === 'doc') {
    if (!diff || diff.identical) {
      return { location: '无行级变化', statsText: '+0 / -0 行', spans: [] };
    }
    const spans = extractDocChangeSpans(diff);
    const added = Number(diff.stats?.added ?? 0);
    const removed = Number(diff.stats?.removed ?? 0);
    return {
      location: formatSpanList(spans.map((s) => s.label), '无行级变化'),
      statsText: `+${added} / -${removed} 行`,
      spans,
    };
  }
  if (!diff || diff.identical) {
    return { location: '无行级变化', statsText: '+0 / -0 / ~0 行', spans: [] };
  }
  const spans = extractTableChangeSpans(diff);
  const addedRows = Number(diff.stats?.addedRows ?? 0);
  const removedRows = Number(diff.stats?.removedRows ?? 0);
  const modifiedRows = Number(diff.stats?.modifiedRows ?? 0);
  const changedCells = Number(diff.stats?.changedCells ?? 0);
  const rowStats = `+${addedRows} / -${removedRows} / ~${modifiedRows} 行${changedCells > 0 ? `（${changedCells} 处单元格）` : ''}`;
  let statsText;
  if (diff.colsChanged && !addedRows && !removedRows && !modifiedRows) {
    statsText = '表头变更';
  } else if (diff.colsChanged) {
    statsText = `表头变更，${rowStats}`;
  } else {
    statsText = rowStats;
  }
  return {
    location: formatSpanList(spans.map((s) => s.label), '无行级变化'),
    statsText,
    spans,
  };
}

/** 统一入口：传 diff 按版本对比提取，否则按新建 v1 payload 提取。 */
export function summarizeChangeLocation(kind, { diff = null, payload = null } = {}) {
  if (diff) return summarizeDiffLocation(kind, diff);
  return summarizeNewPayloadLocation(kind, payload);
}

// ---------------------------------------------------------------- 自动变更摘要生成

export function generateChangeSummary(kind, prevPayload, nextPayload, { explicitSummary, fallbackAction } = {}) {
  const explicit = sanitizeSummary(explicitSummary);
  if (explicit) return explicit;

  const k = historyKindOf(kind);
  const nextNorm = normalizeHistoryPayload(k, nextPayload);

  if (prevPayload === null || prevPayload === undefined) {
    if (fallbackAction) return sanitizeSummary(fallbackAction);
    if (k === 'doc') {
      const lineCount = nextNorm.text ? splitPlainLines(nextNorm.text).length : 0;
      return `新建文档（${lineCount} 行）`;
    }
    return `新建表格（${nextNorm.cols.length} 列，${nextNorm.rows.length} 行）`;
  }

  const prevNorm = normalizeHistoryPayload(k, prevPayload);
  if (k === 'doc') {
    const diff = computeDocDiff(prevNorm.text, nextNorm.text);
    if (diff.identical) return '保存文档（内容无变更）';
    const { added, removed } = diff.stats;
    if (removed === 0 && added > 0) {
      const trimmedPrev = prevNorm.text.replace(/\r\n/g, '\n').replace(/\n+$/, '');
      const normNext = nextNorm.text.replace(/\r\n/g, '\n');
      if (!trimmedPrev || normNext.startsWith(trimmedPrev)) {
        return `追加内容（+${added} 行）`;
      }
    }
    return `局部修改（+${added}/-${removed} 行）`;
  }

  const diff = computeTableDiff(prevNorm, nextNorm);
  if (diff.identical) return '保存表格（内容无变更）';
  const { addedRows, removedRows, modifiedRows, changedCells } = diff.stats;
  if (!diff.colsChanged && addedRows > 0 && removedRows === 0 && modifiedRows === 0) {
    return `追加 ${addedRows} 行`;
  }
  if (!diff.colsChanged && addedRows === 0 && removedRows === 0 && modifiedRows === 1) {
    const mod = diff.changes.find((c) => c.type === 'modified');
    if (mod && mod.cells.length > 0) {
      const detail = mod.cells
        .slice(0, 3)
        .map((c) => `${c.colName}: ${inlineClip(c.oldVal, 20)} → ${inlineClip(c.newVal, 20)}`)
        .join('，');
      const more = mod.cells.length > 3 ? ` 等 ${mod.cells.length} 项` : '';
      return sanitizeSummary(`更新第 ${mod.newRow} 行（${detail}${more}）`);
    }
  }
  const parts = [];
  if (diff.colsChanged) parts.push('表头变更');
  if (addedRows || removedRows) parts.push(`+${addedRows}/-${removedRows} 行`);
  if (changedCells) parts.push(`${changedCells} 处单元格变更`);
  return sanitizeSummary(`修改表格（${parts.join('，') || '内容更新'}）`);
}

// ---------------------------------------------------------------- 高层 Vault 历史编排（供 MCP 与 Web BFF 共用）

/**
 * store 接口约定：
 *   read(key) -> Promise<{ version, exists, payload }>
 *   write(key, baseVersion, payload) -> Promise<{ version }>
 *   versions(key) -> Promise<Array<{ version, updatedAt, deleted, writer, size? }>>
 *   version(key, n) -> Promise<{ version, updatedAt, deleted, writer, payload } | null>
 *   isConflict(err) -> boolean
 */

export async function loadHistoryLedger(store, itemId, kind) {
  const hKey = historyKey(itemId);
  const hKind = historyKindOf(kind);
  try {
    const snap = await store.read(hKey);
    if (!snap || !snap.exists || !snap.payload) {
      return {
        version: Number(snap?.version ?? 0),
        exists: false,
        ledger: createEmptyLedger(itemId, hKind),
      };
    }
    return {
      version: Number(snap.version ?? 0),
      exists: true,
      ledger: normalizeLedger(snap.payload, itemId, hKind),
    };
  } catch {
    return {
      version: 0,
      exists: false,
      ledger: createEmptyLedger(itemId, hKind),
    };
  }
}

export async function listMergedHistory(store, itemId, kind) {
  const hKind = historyKindOf(kind);
  const [ledgerRes, vaultVersions] = await Promise.all([
    loadHistoryLedger(store, itemId, hKind),
    store.versions(itemId).catch(() => []),
  ]);

  const byVersion = new Map();
  for (const c of ledgerRes.ledger.commits) {
    byVersion.set(c.version, {
      version: c.version,
      updatedAt: c.updatedAt ?? null,
      writer: normalizeWriter(c.writer),
      ...sourceFields(c.sourceRef),
      summary: c.summary || LEGACY_BACKFILL_SUMMARY,
      deleted: false,
      mode: c.mode,
      source: 'ledger',
    });
  }

  for (const v of Array.isArray(vaultVersions) ? vaultVersions : []) {
    const ver = Number(v?.version);
    if (!Number.isInteger(ver) || ver < 1) continue;
    const existing = byVersion.get(ver);
    const writer = normalizeWriter(v.writer);
    if (existing) {
      if (existing.updatedAt == null && v.updatedAt != null) existing.updatedAt = v.updatedAt;
      if (!existing.writer && writer) existing.writer = writer;
    } else {
      byVersion.set(ver, {
        version: ver,
        updatedAt: v.updatedAt ?? null,
        writer,
        summary: v.deleted ? '已删除' : LEGACY_BACKFILL_SUMMARY,
        deleted: Boolean(v.deleted),
        mode: 'vault',
        source: 'vault',
      });
    }
  }

  const versions = [...byVersion.values()].sort((a, b) => b.version - a.version);
  return { ledger: ledgerRes.ledger, versions };
}

export async function resolveVersionPayload(store, itemId, kind, targetVersion, { ledger: preloadedLedger } = {}) {
  const ver = Number(targetVersion);
  if (!Number.isInteger(ver) || ver < 1) return null;
  const hKind = historyKindOf(kind);

  const ledger = preloadedLedger || (await loadHistoryLedger(store, itemId, hKind)).ledger;
  const fromLedger = reconstructVersion(ledger, ver);
  if (fromLedger) {
    return {
      version: ver,
      updatedAt: fromLedger.commit.updatedAt ?? null,
      writer: normalizeWriter(fromLedger.commit.writer),
      ...sourceFields(fromLedger.commit.sourceRef),
      summary: fromLedger.commit.summary || LEGACY_BACKFILL_SUMMARY,
      deleted: false,
      payload: fromLedger.payload,
      source: 'ledger',
    };
  }

  const fromVault = await store.version(itemId, ver);
  if (!fromVault) return null;
  if (fromVault.deleted || fromVault.payload == null) {
    return {
      version: Number(fromVault.version ?? ver),
      updatedAt: fromVault.updatedAt ?? null,
      writer: normalizeWriter(fromVault.writer),
      summary: '已删除',
      deleted: true,
      payload: null,
      source: 'vault',
    };
  }
  const raw = fromVault.payload;
  const rawObj = raw && typeof raw === 'object' && !Array.isArray(raw);
  const kindMatches = hKind === 'doc'
    ? (rawObj && typeof raw.text === 'string' && !Array.isArray(raw.rows))
    : (rawObj && Array.isArray(raw.cols) && Array.isArray(raw.rows));
  return {
    version: Number(fromVault.version ?? ver),
    updatedAt: fromVault.updatedAt ?? null,
    writer: normalizeWriter(fromVault.writer),
    summary: LEGACY_BACKFILL_SUMMARY,
    deleted: false,
    kindMismatch: !kindMatches,
    payload: kindMatches ? normalizeHistoryPayload(hKind, raw) : null,
    source: 'vault',
  };
}

async function backfillMissingVaultVersions(store, ledger, itemId, kind, { beforeVersion, prevVersion, prevPayload }) {
  const existingVersions = new Set(ledger.commits.map((c) => c.version));
  const lastLedgerVersion = ledger.commits.length ? ledger.commits[ledger.commits.length - 1].version : 0;

  // 若账本已紧接上一版且非空，则无需额外拉取 Vault versions 列表
  if (ledger.commits.length > 0 && lastLedgerVersion >= beforeVersion - 1) {
    return ledger;
  }

  let updated = ledger;
  let fetchedAny = false;
  if (beforeVersion > 1) {
    let vaultMeta = [];
    try {
      vaultMeta = await store.versions(itemId);
    } catch {
      vaultMeta = [];
    }
    const candidates = (Array.isArray(vaultMeta) ? vaultMeta : [])
      .filter((v) => Number.isInteger(Number(v?.version)) && Number(v.version) >= 1 && Number(v.version) < beforeVersion && !v.deleted)
      .sort((a, b) => Number(a.version) - Number(b.version));

    for (const entry of candidates) {
      const v = Number(entry.version);
      if (existingVersions.has(v)) continue;
      if (prevVersion && v === prevVersion && prevPayload != null) {
        updated = appendCommitToLedger(updated, {
          version: v,
          updatedAt: entry.updatedAt ?? null,
          writer: normalizeWriter(entry.writer),
          summary: LEGACY_BACKFILL_SUMMARY,
          payload: prevPayload,
        });
        existingVersions.add(v);
        fetchedAny = true;
        continue;
      }
      try {
        const snap = await store.version(itemId, v);
        if (snap && !snap.deleted && snap.payload != null) {
          updated = appendCommitToLedger(updated, {
            version: v,
            updatedAt: snap.updatedAt ?? entry.updatedAt ?? null,
            writer: normalizeWriter(snap.writer ?? entry.writer),
            summary: LEGACY_BACKFILL_SUMMARY,
            payload: snap.payload,
          });
          existingVersions.add(v);
          fetchedAny = true;
        }
      } catch {
        // 忽略单个旧版本拉取失败（如已被裁剪或无法解密），不影响主链路
      }
    }
  }

  // 若 Vault versions 不可用但调用方已知写入前快照，也补入 prevVersion 避免丢基线
  if (!fetchedAny && prevVersion && prevVersion >= 1 && prevVersion < beforeVersion && prevPayload != null && !existingVersions.has(prevVersion)) {
    updated = appendCommitToLedger(updated, {
      version: prevVersion,
      updatedAt: null,
      writer: null,
      summary: LEGACY_BACKFILL_SUMMARY,
      payload: prevPayload,
    });
  }

  return updated;
}

/**
 * 在主条目写入成功后，将新版本提交追加写入加密伴随键 `hist_<id>`：
 * - 自动回填缺失的既有 Vault 活跃版本（摘要 `"历史同步快照"`）；
 * - 遇到 `hist_<id>` 409 Conflict 时自动重读合并 commits 并重试（最多 4 次）；
 * - 绝不阻断已成功的主条目写入。
 */
export async function recordHistoryWrite(
  store,
  {
    itemId,
    kind,
    newVersion,
    payload,
    prevVersion = 0,
    prevPayload = null,
    updatedAt = Date.now(),
    writer = null,
    sourceRef = null,
    summary = '',
    fallbackAction = '',
    maxRetries = 4,
  },
) {
  const ver = Number(newVersion);
  if (!Number.isInteger(ver) || ver < 1) return { ok: false, version: 0 };

  const hKey = historyKey(itemId);
  const hKind = historyKindOf(kind);
  const cleanPayload = normalizeHistoryPayload(hKind, payload);
  const finalSummary = generateChangeSummary(hKind, prevPayload, cleanPayload, {
    explicitSummary: summary,
    fallbackAction,
  });

  let localDraft = null;
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    const loaded = await loadHistoryLedger(store, itemId, hKind);
    let ledger = loaded.ledger;
    if (attempt === 0) {
      ledger = await backfillMissingVaultVersions(store, ledger, itemId, hKind, {
        beforeVersion: ver,
        prevVersion,
        prevPayload,
      });
    } else if (localDraft) {
      ledger = mergeLedgers(ledger, localDraft);
    }

    ledger = appendCommitToLedger(ledger, {
      version: ver,
      updatedAt,
      writer,
      sourceRef,
      summary: finalSummary,
      payload: cleanPayload,
    });
    localDraft = ledger;

    try {
      const writeRes = await store.write(hKey, loaded.version, ledger);
      return {
        ok: true,
        historyVersion: Number(writeRes?.version ?? loaded.version + 1),
        summary: finalSummary,
        ledger,
      };
    } catch (err) {
      if (store.isConflict(err) && attempt < maxRetries - 1) {
        continue;
      }
      return { ok: false, error: err, summary: finalSummary };
    }
  }
  return { ok: false, summary: finalSummary };
}
