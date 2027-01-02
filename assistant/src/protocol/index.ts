/**
 * AI Desk 跨端协议类型与运行时校验辅助函数。
 * 与仓库根目录 `mcp/notebook-tools.mjs` 及桌面端 `windows/extension/table/main.py` 严格对齐。
 */

export const MANIFEST_KEY = 'notebook.json';
export const FILES_MANIFEST_KEY = 'files.json';
export const MEMORY_MANIFEST_KEY = 'memory.json';
export const ASSISTANT_SESSION_KEY = 'assistant_session.json';
export const ASSISTANT_BOARD_KEY = 'assistant_board.json';
export const DEFAULT_ASSISTANT_AGENT_ID = 'cloud-main';
export const ASSISTANT_AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;
export const ASSISTANT_AGENTS_KEY = 'assistant_agents.json';
export const ASSISTANT_GLOBAL_BOARD_KEY = 'assistant_global_board.json';
export const MAX_ASSISTANT_AGENTS = 16;
export const MAX_ASSISTANT_AGENT_TITLE_CHARS = 48;
export const MAX_ASSISTANT_AGENT_DEVICE_SLUG_CHARS = 64;
export const ASSISTANT_HOST_KINDS = ['cloud', 'windows', 'custom'] as const;
export type AssistantHostKind = (typeof ASSISTANT_HOST_KINDS)[number];
export const MAX_ASSISTANT_SHAREBOARD_CHARS = 4_000;
export const MAX_ASSISTANT_SYSCTX_CHARS = 8_000;
export const MAX_ASSISTANT_GLOBAL_BOARD_CHARS = 8_000;

export function isAssistantHostKind(value: unknown): value is AssistantHostKind {
  return value === 'cloud' || value === 'windows' || value === 'custom';
}

export function normalizeAssistantAgentId(raw?: unknown): string {
  if (raw == null || raw === '') return DEFAULT_ASSISTANT_AGENT_ID;
  if (typeof raw !== 'string' || !ASSISTANT_AGENT_ID_RE.test(raw)) {
    throw new TypeError('agentId 必须为 2–48 位小写字母、数字、下划线或短横线，以字母或数字开头。');
  }
  return raw;
}

export const assistantSessionKey = (agentId?: string) => `assistant_session_${normalizeAssistantAgentId(agentId)}.json`;
export const assistantShareboardKey = (agentId?: string) => `assistant_shareboard_${normalizeAssistantAgentId(agentId)}.json`;
export const assistantSecretboardKey = (agentId?: string) => `assistant_secretboard_${normalizeAssistantAgentId(agentId)}.json`;
export const assistantSysctxKey = (agentId?: string) => `assistant_sysctx_${normalizeAssistantAgentId(agentId)}.json`;
export const assistantMailboxKey = (agentId?: string) => `assistant_mailbox_${normalizeAssistantAgentId(agentId)}.json`;

export const ASSISTANT_SCHEDULES_KEY = 'assistant_schedules.json';
export const MAX_ASSISTANT_SCHEDULES = 100;
export const SCHEDULE_ID_RE = /^sched_[a-z0-9_-]{4,64}$/;
export const DEFAULT_SCHEDULE_TZ = 'Asia/Tokyo';
export const MAX_SCHEDULE_TITLE_CHARS = 120;
export const MAX_SCHEDULE_PROMPT_CHARS = 4_000;
export const MAX_SCHEDULE_LAST_RESULT_CHARS = 500;
export const MAX_SCHEDULE_INTERVAL_MINUTES = 43_200;
export const DEFAULT_ASSISTANT_ROUTE = 'opencode:deepseek/deepseek-flash#high';
export const MAX_ASSISTANT_MESSAGES = 200;
export const MAX_ASSISTANT_MESSAGE_CHARS = 32_000;
export const MAX_ASSISTANT_BOARD_CHARS = 8_000;
/** 单条聊天消息最多携带的附件数。 */
export const MAX_ASSISTANT_ATTACHMENTS = 10;
export const MAX_ASSISTANT_TOOL_CALLS = 30;
export const MAX_ASSISTANT_TOOL_NAME_CHARS = 120;
export const MAX_ASSISTANT_TOOL_ID_CHARS = 120;
export const MAX_ASSISTANT_TOOL_SUMMARY_CHARS = 300;
/** 聊天界面上传的文件统一归入的云盘文件夹组。 */
export const ASSISTANT_CHAT_UPLOAD_GROUP = 'temp';
/** 单个云盘文件上限（与 `mcp/blob-crypto.mjs` 的 `MAX_FILE_BYTES` 对齐）。 */
export const MAX_ASSISTANT_ATTACHMENT_BYTES = 512 * 1024 * 1024;
function cleanAssistantPlainText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, maxChars)
    .replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

export function normalizeAssistantToolCalls(raw: unknown): AssistantToolCallSummary[] {
  if (!Array.isArray(raw)) return [];
  const result: AssistantToolCallSummary[] = [];
  let overflowCount = 0;
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const name = cleanAssistantPlainText(entry.name, MAX_ASSISTANT_TOOL_NAME_CHARS);
    if (!name) continue;
    if (result.length >= MAX_ASSISTANT_TOOL_CALLS) {
      overflowCount += 1;
      continue;
    }
    const tool: AssistantToolCallSummary = { name };
    const id = cleanAssistantPlainText(entry.id, MAX_ASSISTANT_TOOL_ID_CHARS);
    if (id) tool.id = id;
    if (entry.status === 'ok' || entry.status === 'error') tool.status = entry.status;
    if (typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) && entry.durationMs >= 0) {
      tool.durationMs = Math.round(entry.durationMs);
    }
    const summary = cleanAssistantPlainText(entry.summary, MAX_ASSISTANT_TOOL_SUMMARY_CHARS);
    if (summary) tool.summary = summary;
    result.push(tool);
  }
  if (overflowCount > 0) {
    const omitted = overflowCount + 1;
    result.splice(MAX_ASSISTANT_TOOL_CALLS - 1, 1, {
      name: '…（已截断）',
      status: 'ok',
      summary: `共省略 ${omitted} 条后续工具调用`,
    });
  }
  return result;
}

export function normalizeAssistantFileSummaries(raw: unknown, allowed?: ReadonlySet<string>): AssistantFileSummary[] {
  if (!Array.isArray(raw)) return [];
  const result: AssistantFileSummary[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const { fileId, summary } = entry;
    if (typeof fileId !== 'string' || !ASSISTANT_ATTACHMENT_FILE_ID_RE.test(fileId)
      || seen.has(fileId) || (allowed && !allowed.has(fileId)) || typeof summary !== 'string') continue;
    const text = summary.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, 1000)
      .replace(/[\uD800-\uDBFF]$/, '').trimEnd();
    if (!text) continue;
    result.push({ fileId, summary: text });
    seen.add(fileId);
    if (result.length >= MAX_ASSISTANT_ATTACHMENTS) break;
  }
  return result;
}

const ASSISTANT_ATTACHMENT_FILE_ID_RE = /^file_[a-zA-Z0-9_-]{4,80}$/;
export const MEMORY_ID_RE = /^mem_[a-z0-9_-]{4,64}$/;
export const DEFAULT_MEMORY_CATEGORY = 'general';
export const MAX_MEMORY_CONTENT_BYTES = 256 * 1024;
export const DEFAULT_AIDESK_BASE_PATH = '/ai-desk';
export const DEFAULT_AIDESK_PUBLIC_ORIGIN = 'https://visuhive.com';

export const NOTEBOOK_ACCESS_VALUES = ['write', 'read', 'secret'] as const;
export type NotebookAccess = (typeof NOTEBOOK_ACCESS_VALUES)[number];

export const NOTEBOOK_KIND_VALUES = ['sheet', 'plan', 'doc'] as const;
export type NotebookKind = (typeof NOTEBOOK_KIND_VALUES)[number];

export const PLAN_COLUMNS = ['状态', '任务', '时间', '备注'] as const;
export type PlanColumn = (typeof PLAN_COLUMNS)[number];

export const PLAN_STATUSES = ['待办', '进行中', '完成', '取消'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export const BUILTIN_GROUP_TITLES = {
  sheet: '表格',
  doc: 'MD',
} as const;

export const NON_FILE_GROUP_IDS = ['schedule', 'hub', 'agent'] as const;
const NON_FILE_GROUP_SET: ReadonlySet<string> = new Set(NON_FILE_GROUP_IDS);

export interface NotebookGroup {
  id: string;
  title: string;
  builtin?: boolean;
}

export interface NotebookManifestItem {
  id: string;
  kind: NotebookKind;
  title: string;
  group?: string;
  access?: NotebookAccess;
  archived?: boolean;
  archived_at?: string;
}

export interface NotebookManifest {
  update_time?: string;
  items: NotebookManifestItem[];
  groups?: NotebookGroup[];
  deleted?: string[];
  deleted_groups?: string[];
}

export interface TablePayload {
  cols: string[];
  rows: string[][];
}

export interface DocPayload {
  text: string;
}

export type NotebookItemPayload = TablePayload | DocPayload;

export const FILE_BACKEND_VALUES = ['visuhive', 'neco-linux', 'google-drive'] as const;
export type FileBackend = (typeof FILE_BACKEND_VALUES)[number];

export const FILE_ACCESS_VALUES = ['normal', 'secret'] as const;
export type FileAccess = (typeof FILE_ACCESS_VALUES)[number];

export const NECO_DRIVE_SOURCE_REF_RE = /^[0-9a-f]{2}\/[0-9a-f]{64}$/;
export const FILE_SHA256_RE = /^[0-9a-f]{64}$/;

export interface FileCacheInfo {
  state: 'none' | 'resident';
  blobId: string | null;
  cachedSha256: string | null;
  cachedAt: string | null;
  lastAccessedAt: string | null;
}

export interface FileManifestItem {
  id: string;
  blobId: string | null;
  backend?: FileBackend;
  sourceRef?: string | null;
  rev?: number;
  protected?: boolean;
  access?: FileAccess;
  /** Managed by Assistant; don't downgrade a pre-existing manual lock on release. */
  assistantLocks?: string[];
  assistantRestoreNormal?: boolean;
  cache?: FileCacheInfo | null;
  title: string;
  fileName: string;
  mimeType: string;
  size: number;
  sha256: string;
  group?: string;
  summary?: string;
  previewBlobId?: string | null;
  previewSize?: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface NormalizedFileManifestItem extends FileManifestItem {
  backend: FileBackend;
  sourceRef: string | null;
  blobId: string | null;
  rev: number;
  protected: boolean;
  access: FileAccess;
  cache: FileCacheInfo | null;
}

export interface FilesManifest {
  version?: number;
  updatedAt?: string;
  files: ReadonlyArray<FileManifestItem | Record<string, unknown>>;
}

export interface BlobUsageInfo {
  usedBytes: number;
  limitBytes: number;
  blobCount: number;
  maxFileBytes: number;
}

export interface MemoryManifestItem {
  id: string;
  title: string;
  category: string;
  tags: string[];
  summary: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryManifest {
  version: number;
  updatedAt?: string;
  entries: MemoryManifestItem[];
}

export interface MemoryItemPayload extends MemoryManifestItem {
  content: string;
}

// Until a runner reports, only queue the default. An explicit empty report overrides this too.
export const DEFAULT_ASSISTANT_ROUTES = [
  { id: DEFAULT_ASSISTANT_ROUTE, cli: 'opencode', model: 'deepseek/deepseek-flash', effort: 'high', label: 'DeepSeek V4 Flash · high (OpenCode)', provider: 'OpenCode', default: true, verified: true },
] as const;

// Read-only compatibility metadata, not a list of currently runnable models.
export const LEGACY_ASSISTANT_ROUTES = [
  { id: 'opencode:deepseek/deepseek-flash', cli: 'opencode', model: 'deepseek/deepseek-flash', label: 'DeepSeek V4 Flash (OpenCode)', provider: 'OpenCode', default: true, verified: true },
  { id: 'opencode:deepseek/deepseek-v4-pro', cli: 'opencode', model: 'deepseek/deepseek-v4-pro', label: 'DeepSeek V4 Pro (OpenCode)', provider: 'OpenCode', default: false, verified: true },
  { id: 'agy:gemini-4-neon-medium', cli: 'agy', model: 'gemini-4-neon-medium', label: 'Gemini Neon (agy CLI)', provider: 'Antigravity', default: false, verified: true },
  { id: 'agy:gemini-4-neon-high', cli: 'agy', model: 'gemini-4-neon-high', label: 'Gemini Neon High (agy CLI)', provider: 'Antigravity', default: false, verified: true },
  { id: 'agy:gemini-4-carbon-medium', cli: 'agy', model: 'gemini-4-carbon-medium', label: 'Gemini Carbon (agy CLI)', provider: 'Antigravity', default: false, verified: true },
  { id: 'agy:gemini-4-carbon-high', cli: 'agy', model: 'gemini-4-carbon-high', label: 'Gemini Carbon High (agy CLI)', provider: 'Antigravity', default: false, verified: true },
  { id: 'agy:gemini-helium-medium', cli: 'agy', model: 'gemini-helium-medium', label: 'Gemini Helium (agy CLI)', provider: 'Antigravity', default: false, verified: true },
  { id: 'claude:sonnet', cli: 'claude', model: 'sonnet', label: 'Claude Sonnet (Claude Code)', provider: 'Claude Code', default: false, verified: false },
  { id: 'claude:opus', cli: 'claude', model: 'opus', label: 'Claude Opus (Claude Code)', provider: 'Claude Code', default: false, verified: false },
  { id: 'codex:default', cli: 'codex', model: '', label: 'Codex (OpenAI Codex CLI)', provider: 'Codex', default: false, verified: false },
] as const;

export interface AssistantRouteInfo {
  id: string;
  cli: string;
  model: string;
  label: string;
  provider: string;
  default?: boolean;
  verified?: boolean;
  available?: boolean;
  unavailableReason?: string;
  effort?: string;
}

const legacyTargets = new Map([
  ['opencode:deepseek/deepseek-flash', DEFAULT_ASSISTANT_ROUTE],
  ['claude:sonnet', 'claude:sonnet#high'],
  ['claude:opus', 'claude:opus#high'],
  ['codex:default', 'codex:gpt-6.3-astra#high'],
]);

/** For saved preferences and schedules only. Never apply aliases to history or CLI handles. */
export function matchSavedAssistantRoute(routes: readonly AssistantRouteInfo[], id: string) {
  return routes.find(r => r.id === id) ?? routes.find(r => r.id === legacyTargets.get(id));
}

/** Selection policy only. Never discard legacy routes when reading history. */
export function isRetiredAssistantRoute(route: Pick<AssistantRouteInfo, 'id' | 'cli' | 'model' | 'label'>): boolean {
  const cli = route.cli.trim().toLowerCase();
  const text = `${route.id} ${route.model} ${route.label}`.toLowerCase().replace(/[^a-z0-9]/g, '');
  return (cli === 'opencode' && text.includes('deepseekv4pro'))
    || (cli === 'codex' && /62astra/.test(text))
    || (cli === 'agy' && text.includes('hydrogen'));
}

export type AssistantMessageStatus = 'pending' | 'running' | 'done' | 'error' | 'canceled';

export interface AssistantCliSessionState {
  route?: string;
  sessionId: string;
  lastActiveAt: string;
  turnCount: number;
  lastSeenMessageId: string;
}

/** 聊天消息附件：仅保存云盘文件引用（二进制走 Vault Blob，不进入会话文档）。 */
export interface AssistantAttachment {
  fileId: string;
  fileName: string;
  title?: string;
  mimeType: string;
  size: number;
  group?: string;
}

export interface AssistantAgentMeta {
  agentId: string;
  title: string;
  hostKind: AssistantHostKind;
  deviceSlug?: string | null;
  createdAt: string;
  updatedAt: string;
  lastSeenAt?: string | null;
}

export interface AssistantAgentsRegistryDoc {
  version: number;
  defaultAgentId: string;
  updatedAt: string;
  agents: AssistantAgentMeta[];
}

export interface AssistantBoardSourceRef {
  agentId: string;
  runId?: string | null;
  messageId?: string | null;
}

export interface TrackedBoardDoc {
  text: string;
  updatedAt: string;
  updatedBy?: { kind: string; agentId?: string; loginId?: string; name?: string } | null;
  lastSummary?: string;
  sourceRef?: AssistantBoardSourceRef | null;
  synthesizedAt?: string | null;
  sourceBoardVersions?: Record<string, number> | null;
}

export type AssistantMailKind = 'task' | 'report' | 'fyi';
export interface AssistantMailItem {
  id: string;
  threadId: string;
  fromAgentId: string;
  toAgentId: string;
  kind: AssistantMailKind;
  subject: string;
  content: string;
  wake: boolean;
  hopCount: number;
  createdAt: string;
  readAt?: string | null;
}

export interface AssistantMailboxDoc {
  version: number;
  agentId: string;
  updatedAt: string;
  items: AssistantMailItem[];
}

export interface AssistantSteerRecord {
  mode: 'followup' | 'interrupt';
  summary: string;
  at: string;
}

export function normalizeAssistantSteerRecords(raw: unknown): AssistantSteerRecord[] {
  if (!Array.isArray(raw)) return [];
  const result: AssistantSteerRecord[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    if (entry.mode !== 'followup' && entry.mode !== 'interrupt') continue;
    const summary = cleanAssistantPlainText(entry.summary, 240);
    if (!summary) continue;
    const at = typeof entry.at === 'string' && entry.at.trim() ? entry.at.trim().slice(0, 64) : '';
    result.push({ mode: entry.mode, summary, at });
  }
  return result.slice(-20);
}

export interface AssistantBackgroundState {
  bgId: string;
  kind: 'worker' | 'demoted' | 'compact';
  status?: AssistantMessageStatus;
  sourceRunId?: string;
  messageId?: string;
  summary?: string;
  instruction?: string;
  subdir?: string;
  step?: string;
  detail?: string;
  preview?: string;
  previousOutput?: string;
  cliSession?: AssistantCliSessionState;
  followups?: string[];
  steered?: boolean;
  steerCount?: number;
  steerRecords?: AssistantSteerRecord[];
  interrupt?: boolean;
  inPlace?: boolean;
  toolSteps?: number;
  pageIds?: string[];
  pageId?: string | null;
  queued?: number;
  claimedAt?: string;
  completedAt?: string;
  runId?: string;
  route?: string;
  snapshotMsgId?: string | null;
  createdAt?: string;
}

export interface AssistantHandoffEnvelope {
  triggerSource?: 'handoff' | 'mailbox';
  message?: AssistantMessage; // direct delivery; absent for decision/mailbox wakes
  mailId?: string;
  fromAgentId?: string;
  fromBgId: string;
  summary: string;
  createdAt?: string;
}

export interface AssistantFileSummary {
  fileId: string;
  summary: string;
}

export interface AssistantToolCallSummary {
  id?: string;
  name: string;
  status?: 'ok' | 'error';
  durationMs?: number;
  summary?: string;
}

export interface AssistantMessage {
  id: string;
  runId: string;
  role: 'user' | 'assistant';
  content: string;
  route: string;
  routeLabel?: string;
  /** Older documents sometimes have no source. The compatibility route is not evidence. */
  routeUnknown?: boolean;
  routeLabelOnly?: boolean;
  /** Frozen at execution, not inferred from a future runner catalog. */
  routeSource?: Pick<AssistantRouteInfo, 'cli' | 'model' | 'effort'>;
  /** A one-shot private turn must never update the normal board. */
  oneShot?: boolean;
  status?: AssistantMessageStatus;
  statusDetail?: string;
  error?: string | null;
  usage?: Record<string, unknown> | null;
  createdAt: string;
  completedAt?: string | null;
  claimedAt?: string | null;
  triggerSource?: 'user' | 'schedule' | 'handoff' | 'mailbox';
  handoffFromBgId?: string | null;
  mailId?: string | null;
  fromAgentId?: string | null;
  secret?: boolean;
  redactedContent?: string;
  desensitizeClaim?: { id: string; at: number };
  desensitizeStatus?: 'pending' | 'done' | 'error';
  fileSummaries?: AssistantFileSummary[];
  toolCalls?: AssistantToolCallSummary[];
  steerRecords?: AssistantSteerRecord[];
  scheduleId?: string | null;
  scheduleTitle?: string | null;
  attachments?: AssistantAttachment[];
}

export const ASSISTANT_SCHEDULE_TRIGGER_TYPES = ['once', 'cron', 'interval'] as const;
export type AssistantScheduleTriggerType = (typeof ASSISTANT_SCHEDULE_TRIGGER_TYPES)[number];

export const ASSISTANT_SCHEDULE_STATUSES = ['active', 'paused', 'done', 'failed', 'cancelled'] as const;
export type AssistantScheduleStatus = (typeof ASSISTANT_SCHEDULE_STATUSES)[number];

export interface AssistantScheduleItem {
  id: string;
  title: string;
  triggerType: AssistantScheduleTriggerType;
  at: string | null;
  cron: string | null;
  intervalMinutes: number | null;
  tz: string;
  prompt: string;
  route: string | null;
  status: AssistantScheduleStatus;
  nextRunAt: string | null;
  runCount: number;
  lastRunAt: string | null;
  lastStatus: 'done' | 'error' | null;
  lastResult: string | null;
  source: string;
  sourceRef: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AssistantScheduleDoc {
  version: 1;
  updatedAt: string;
  items: AssistantScheduleItem[];
}

export interface AssistantSessionDoc {
  agentId: string;
  interactEpoch: number;
  needsRecompact?: boolean;
  compactSnapshotMsgId: string | null;
  pendingBase?: { summary: string; snapshotMsgId: string; createdAt: string } | null;
  activeBackgrounds?: AssistantBackgroundState[];
  recentBackgrounds?: AssistantBackgroundState[];
  handoffInbox?: AssistantHandoffEnvelope[];
  wakeInput?: { runId: string; content: string };
  compactFailedAtMsgId?: string;
  pendingContextSync?: string[];
  lastSeenBoardVersion: number;
  lastSeenSecretBoardVersion?: number;
  lastSeenSysctxVersion?: number;
  lastDreamedMessageId: string | null;
  version: number;
  updatedAt: string;
  selectedRoute: string;
  compactSummary: string;
  compactCursor: number;
  cliSessions: Record<string, AssistantCliSessionState>;
  messages: AssistantMessage[];
}

export interface AssistantBoardDoc {
  version: number;
  updatedAt: string;
  content: string;
  text?: string;
  updatedBy?: { kind: string; agentId?: string; loginId?: string; name?: string } | null;
  lastSummary?: string;
  sourceRef?: AssistantBoardSourceRef | null;
}

export interface AssistantRunnerStatus {
  routesReported?: boolean;
  online: boolean;
  lastSeenAt: number | null;
  quotas: Record<string, unknown> | null;
  activeRunId: string | null;
  activeRuns?: { runId: string; kind: 'turn' | AssistantBackgroundState['kind']; bgId?: string }[];
}

export type AiDeskRoute =
  | {
      view: 'list';
      itemId: null;
      fileId?: null;
      memoryId?: null;
      section?: 'notebook' | 'files' | 'memory';
      canonicalPath: string;
      needsNormalize: boolean;
    }
  | {
      view: 'item';
      itemId: string;
      fileId?: null;
      memoryId?: null;
      canonicalPath: string;
      needsNormalize: boolean;
    }
  | {
      view: 'file';
      itemId: null;
      fileId: string;
      memoryId?: null;
      canonicalPath: string;
      needsNormalize: boolean;
    }
  | {
      view: 'memory';
      itemId: null;
      fileId?: null;
      memoryId: string;
      canonicalPath: string;
      needsNormalize: boolean;
    }
  | {
      view: 'assistant';
      itemId: null;
      fileId?: null;
      memoryId?: null;
      canonicalPath: string;
      needsNormalize: boolean;
    }
  | {
      view: 'schedules';
      itemId: null;
      fileId?: null;
      memoryId?: null;
      canonicalPath: string;
      needsNormalize: boolean;
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isNotebookKind(value: unknown): value is NotebookKind {
  return value === 'sheet' || value === 'plan' || value === 'doc';
}

export function isNotebookAccess(value: unknown): value is NotebookAccess {
  return value === 'write' || value === 'read' || value === 'secret';
}

/** 缺省/空串按 write；无法识别的值按只读 read 处理（与 mcp/notebook-tools.mjs 一致）。 */
export function normalizeAccess(raw: unknown): NotebookAccess {
  if (raw === undefined || raw === null || raw === '' || raw === 'write') return 'write';
  if (raw === 'read' || raw === 'secret') return raw;
  return 'read';
}

/** 内置核心单例计划表（id === "plan" 或 kind === "plan"）禁止归档。 */
export function isPlanItem(
  item: Pick<NotebookManifestItem, 'id' | 'kind'> | null | undefined,
): boolean {
  return Boolean(item && (item.id === 'plan' || item.kind === 'plan'));
}

/** 判断清单条目是否处于归档状态（内置计划表始终视为未归档）。 */
export function isItemArchived(
  item: Pick<NotebookManifestItem, 'id' | 'kind' | 'archived'> | null | undefined,
): boolean {
  return Boolean(item && item.archived === true && !isPlanItem(item));
}

/**
 * 解析清单 update_time 为毫秒时间戳（兼容带 Z、带 ±HH:MM 偏移量及旧桌面端无时区本地时间字符串）。
 */
export function parseUpdateTimeMs(value: unknown): number {
  if (typeof value !== 'string') return NaN;
  const trimmed = value.trim();
  if (!trimmed) return NaN;
  const normalized = trimmed.replace(/^(\d{4}-\d{2}-\d{2})\s+/, '$1T');
  return Date.parse(normalized);
}

/**
 * 生成严格单调推进的清单 update_time（ISO-8601 UTC 字符串）。
 * 若原 update_time 解析出的时间 >= nowMs，则取原时间 + 1000ms，确保多端合并时本次元数据修改必胜。
 */
export function advanceManifestUpdateTime(prevUpdateTime: unknown, nowMs = Date.now()): string {
  const prevMs = parseUpdateTimeMs(prevUpdateTime);
  const nextMs = Number.isFinite(prevMs) && prevMs >= nowMs ? prevMs + 1000 : nowMs;
  return new Date(nextMs).toISOString();
}

export function isPlanStatus(value: unknown): value is PlanStatus {
  return typeof value === 'string' && (PLAN_STATUSES as readonly string[]).includes(value);
}

export function hasValidPlanColumns(cols: readonly string[]): boolean {
  return cols.length === PLAN_COLUMNS.length && PLAN_COLUMNS.every((col, index) => cols[index] === col);
}

export function isTablePayload(value: unknown): value is TablePayload {
  if (!isPlainObject(value)) return false;
  if (!Array.isArray(value.cols) || !Array.isArray(value.rows)) return false;
  if (!value.cols.every((c) => typeof c === 'string')) return false;
  return value.rows.every((row) => Array.isArray(row) && row.every((cell) => typeof cell === 'string'));
}

export function isDocPayload(value: unknown): value is DocPayload {
  return isPlainObject(value) && typeof value.text === 'string';
}

export function normalizeTablePayload(raw: unknown): TablePayload {
  if (!isPlainObject(raw)) return { cols: [], rows: [] };
  const cols = Array.isArray(raw.cols) ? raw.cols.map((c) => (c == null ? '' : String(c))) : [];
  const rows = Array.isArray(raw.rows)
    ? raw.rows.map((r) => (Array.isArray(r) ? r.map((c) => (c == null ? '' : String(c))) : []))
    : [];
  return { cols, rows };
}

export function normalizeDocPayload(raw: unknown): DocPayload {
  if (!isPlainObject(raw)) return { text: '' };
  return { text: raw.text == null ? '' : String(raw.text) };
}

/**
 * 过滤出清单中全部未删除的有效条目（含 write / read / secret）。
 * 人类本人在 AI Desk 中可见并可编辑自己全部条目。
 */
export function getValidManifestItems(manifest: NotebookManifest | null | undefined): NotebookManifestItem[] {
  if (!manifest || !Array.isArray(manifest.items)) return [];
  const deleted = new Set((manifest.deleted ?? []).map(String));
  const result: NotebookManifestItem[] = [];
  for (const raw of manifest.items) {
    if (!isPlainObject(raw)) continue;
    const id = typeof raw.id === 'string' ? raw.id : String(raw.id ?? '');
    if (!id || !isNotebookKind(raw.kind) || deleted.has(id)) continue;
    const entry: NotebookManifestItem = {
      id,
      kind: raw.kind,
      title: typeof raw.title === 'string' ? raw.title : id,
      group: typeof raw.group === 'string' && raw.group.trim() ? raw.group.trim() : undefined,
      access: normalizeAccess(raw.access),
    };
    if (raw.archived === true && !isPlanItem({ id, kind: raw.kind })) {
      entry.archived = true;
      if (typeof raw.archived_at === 'string' && raw.archived_at.trim()) {
        entry.archived_at = raw.archived_at.trim();
      }
    }
    result.push(entry);
  }
  return result;
}

/** 过滤出大模型/MCP 可见的条目（排除 secret）。 */
export function getAiVisibleManifestItems(manifest: NotebookManifest | null | undefined): NotebookManifestItem[] {
  return getValidManifestItems(manifest).filter((item) => normalizeAccess(item.access) !== 'secret');
}

/** 提取可放置文件/表格的分组列表：内置「表格」「MD」加未删除的自定义分组。 */
export function getFileGroups(manifest: NotebookManifest | null | undefined): NotebookGroup[] {
  const raw = Array.isArray(manifest?.groups) ? manifest.groups : [];
  const deletedGroups = new Set((manifest?.deleted_groups ?? []).map(String));
  const titles: { sheet: string; doc: string } = { ...BUILTIN_GROUP_TITLES };
  const custom: NotebookGroup[] = [];

  for (const g of raw) {
    if (!isPlainObject(g)) continue;
    const id = String(g.id ?? '').trim();
    const title = String(g.title ?? '').trim().slice(0, 40);
    if (!id || !title) continue;
    if (id === 'sheet') {
      titles.sheet = title;
      continue;
    }
    if (id === 'doc') {
      titles.doc = title;
      continue;
    }
    if (NON_FILE_GROUP_SET.has(id) || deletedGroups.has(id) || custom.some((c) => c.id === id)) continue;
    custom.push({ id, title, builtin: false });
  }

  return [
    { id: 'sheet', title: titles.sheet, builtin: true },
    { id: 'doc', title: titles.doc, builtin: true },
    ...custom,
  ];
}

export function resolveItemGroupTitle(
  manifest: NotebookManifest | null | undefined,
  item: Pick<NotebookManifestItem, 'kind' | 'group'>,
): string {
  const groups = getFileGroups(manifest);
  const gid = String(item.group ?? '').trim();
  const fallbackId = item.kind === 'doc' ? 'doc' : 'sheet';
  const hit = groups.find((g) => g.id === gid) ?? groups.find((g) => g.id === fallbackId);
  return hit ? hit.title : BUILTIN_GROUP_TITLES[fallbackId];
}

/** 构造规范的站内单条目深链路径：`/ai-desk/item/<encodeURIComponent(id)>`。 */
export function buildAiDeskItemPath(id: string): string {
  return `${DEFAULT_AIDESK_BASE_PATH}/item/${encodeURIComponent(String(id))}`;
}

/** 构造完整的公网单条目深链 URL。 */
export function buildAiDeskItemUrl(
  id: string,
  baseUrl = `${DEFAULT_AIDESK_PUBLIC_ORIGIN}${DEFAULT_AIDESK_BASE_PATH}`,
): string {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '') || `${DEFAULT_AIDESK_PUBLIC_ORIGIN}${DEFAULT_AIDESK_BASE_PATH}`;
  return `${cleanBase}/item/${encodeURIComponent(String(id))}`;
}

/** 构造规范的站内文件深链路径：`/ai-desk/file/<encodeURIComponent(fileId)>`。 */
export function buildAiDeskFilePath(fileId: string): string {
  return `${DEFAULT_AIDESK_BASE_PATH}/file/${encodeURIComponent(String(fileId))}`;
}

/** 构造完整的公网文件深链 URL（同时兼容传入 origin 或含 /ai-desk 的 baseUrl）。 */
export function buildAiDeskFileUrl(
  fileId: string,
  originOrBase = DEFAULT_AIDESK_PUBLIC_ORIGIN,
): string {
  const clean = String(originOrBase || '').trim().replace(/\/+$/, '') || DEFAULT_AIDESK_PUBLIC_ORIGIN;
  const base = clean.endsWith(DEFAULT_AIDESK_BASE_PATH)
    ? clean
    : `${clean}${DEFAULT_AIDESK_BASE_PATH}`;
  return `${base}/file/${encodeURIComponent(String(fileId))}`;
}

/** 构造规范的站内记忆路径：`/ai-desk/memory` 或 `/ai-desk/memory/<encodeURIComponent(id)>`。 */
export function buildAiDeskMemoryPath(memoryId?: string | null): string {
  const cleanId = memoryId === undefined || memoryId === null ? '' : String(memoryId).trim();
  if (!cleanId) return `${DEFAULT_AIDESK_BASE_PATH}/memory`;
  return `${DEFAULT_AIDESK_BASE_PATH}/memory/${encodeURIComponent(cleanId)}`;
}

/** 构造完整的公网记忆深链 URL（同时兼容传入 origin 或含 /ai-desk 的 baseUrl）。 */
export function buildAiDeskMemoryUrl(
  memoryId: string,
  originOrBase = DEFAULT_AIDESK_PUBLIC_ORIGIN,
): string {
  const clean = String(originOrBase || '').trim().replace(/\/+$/, '') || DEFAULT_AIDESK_PUBLIC_ORIGIN;
  const base = clean.endsWith(DEFAULT_AIDESK_BASE_PATH)
    ? clean
    : `${clean}${DEFAULT_AIDESK_BASE_PATH}`;
  return `${base}/memory/${encodeURIComponent(String(memoryId))}`;
}

/** 构造规范的站内 Assistant 视图路径：`/ai-desk/assistant`。 */
export function buildAiDeskAssistantPath(): string {
  return `${DEFAULT_AIDESK_BASE_PATH}/assistant`;
}

/** 构造完整的公网 Assistant 视图 URL（同时兼容传入 origin 或含 /ai-desk 的 baseUrl）。 */
export function buildAiDeskAssistantUrl(
  originOrBase = DEFAULT_AIDESK_PUBLIC_ORIGIN,
): string {
  const clean = String(originOrBase || '').trim().replace(/\/+$/, '') || DEFAULT_AIDESK_PUBLIC_ORIGIN;
  const base = clean.endsWith(DEFAULT_AIDESK_BASE_PATH)
    ? clean
    : `${clean}${DEFAULT_AIDESK_BASE_PATH}`;
  return `${base}/assistant`;
}

/** 构造规范的站内计划任务表格路径：`/ai-desk/schedules`。 */
export function buildAiDeskSchedulesPath(): string {
  return `${DEFAULT_AIDESK_BASE_PATH}/schedules`;
}

/** 构造完整的公网计划任务表格 URL（同时兼容传入 origin 或含 /ai-desk 的 baseUrl）。 */
export function buildAiDeskSchedulesUrl(
  originOrBase = DEFAULT_AIDESK_PUBLIC_ORIGIN,
): string {
  const clean = String(originOrBase || '').trim().replace(/\/+$/, '') || DEFAULT_AIDESK_PUBLIC_ORIGIN;
  const base = clean.endsWith(DEFAULT_AIDESK_BASE_PATH)
    ? clean
    : `${clean}${DEFAULT_AIDESK_BASE_PATH}`;
  return `${base}/schedules`;
}

/** 根据路由 ID 解析显示名称（优先匹配动态路由表，其次内置路由目录，兜底返回路由 ID 本身）。 */
export function getAssistantRouteLabel(
  routeId: string,
  routes?: readonly AssistantRouteInfo[] | null,
): string {
  const clean = String(routeId || '').trim();
  if (!clean) return DEFAULT_ASSISTANT_ROUTES[0].label;
  if (Array.isArray(routes)) {
    const hit = routes.find((r) => r && r.id === clean);
    if (hit && typeof hit.label === 'string' && hit.label.trim()) return hit.label.trim();
  }
  const builtin = DEFAULT_ASSISTANT_ROUTES.find((r) => r.id === clean)
    ?? LEGACY_ASSISTANT_ROUTES.find((r) => r.id === clean);
  if (builtin) return builtin.label;
  return clean;
}

/** 校验路由 ID 是否存在于内置路由目录或当前 Runner 上报的动态路由列表中。 */
export function isKnownAssistantRoute(
  routeId: unknown,
  routes?: readonly AssistantRouteInfo[] | null,
): routeId is string {
  if (typeof routeId !== 'string') return false;
  const clean = routeId.trim();
  if (!clean || clean.length > 160) return false;
  if (DEFAULT_ASSISTANT_ROUTES.some((r) => r.id === clean) || LEGACY_ASSISTANT_ROUTES.some((r) => r.id === clean)) return true;
  if (Array.isArray(routes) && routes.some((r) => r && r.id === clean)) return true;
  return false;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function validAgentId(value: unknown): value is string {
  return typeof value === 'string' && ASSISTANT_AGENT_ID_RE.test(value);
}

function counter(value: unknown, minimum = 0): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum ? value : minimum;
}

export function normalizeAssistantAgentMeta(
  raw: unknown,
  nowIso = new Date().toISOString(),
): AssistantAgentMeta | null {
  if (!isPlainObject(raw)) return null;
  if (!validAgentId(raw.agentId)) return null;
  const agentId = raw.agentId;
  const rawTitle = cleanAssistantPlainText(raw.title, MAX_ASSISTANT_AGENT_TITLE_CHARS);
  const title = rawTitle || (agentId === DEFAULT_ASSISTANT_AGENT_ID ? '云端助手' : agentId);
  const hostKind: AssistantHostKind = isAssistantHostKind(raw.hostKind)
    ? raw.hostKind
    : (agentId === DEFAULT_ASSISTANT_AGENT_ID ? 'cloud' : 'custom');
  const deviceSlug = typeof raw.deviceSlug === 'string' && raw.deviceSlug.trim()
    ? cleanAssistantPlainText(raw.deviceSlug, MAX_ASSISTANT_AGENT_DEVICE_SLUG_CHARS)
    : null;
  const createdAt = stringOrNull(raw.createdAt) || nowIso;
  const updatedAt = stringOrNull(raw.updatedAt) || createdAt;
  const lastSeenAt = stringOrNull(raw.lastSeenAt);
  return {
    agentId,
    title,
    hostKind,
    ...(deviceSlug ? { deviceSlug } : {}),
    createdAt,
    updatedAt,
    ...(lastSeenAt ? { lastSeenAt } : {}),
  };
}

export function normalizeAssistantAgentsRegistry(
  raw: unknown,
  nowIso = new Date().toISOString(),
): AssistantAgentsRegistryDoc {
  const doc = isPlainObject(raw) ? raw : {};
  const agents: AssistantAgentMeta[] = [];
  const seen = new Set<string>();
  if (Array.isArray(doc.agents)) {
    for (const item of doc.agents) {
      const normalized = normalizeAssistantAgentMeta(item, nowIso);
      if (!normalized || seen.has(normalized.agentId)) continue;
      seen.add(normalized.agentId);
      agents.push(normalized);
      if (agents.length >= MAX_ASSISTANT_AGENTS) break;
    }
  }
  if (!seen.has(DEFAULT_ASSISTANT_AGENT_ID)) {
    agents.unshift({
      agentId: DEFAULT_ASSISTANT_AGENT_ID,
      title: '云端助手',
      hostKind: 'cloud',
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }
  const rawDefault = validAgentId(doc.defaultAgentId) ? doc.defaultAgentId : DEFAULT_ASSISTANT_AGENT_ID;
  const defaultAgentId = agents.some((a) => a.agentId === rawDefault)
    ? rawDefault
    : DEFAULT_ASSISTANT_AGENT_ID;
  return {
    version: 1,
    defaultAgentId,
    updatedAt: stringOrNull(doc.updatedAt) || nowIso,
    agents,
  };
}

export function normalizeTrackedBoardDoc(raw: unknown, nowIso = new Date().toISOString()): TrackedBoardDoc {
  const doc = isPlainObject(raw) ? raw : {};
  // Never truncate an existing (possibly 8k legacy) board on read/migration.
  const board: TrackedBoardDoc = {
    text: stringOrNull(doc.text) ?? stringOrNull(doc.content) ?? '',
    updatedAt: stringOrNull(doc.updatedAt) || nowIso,
  };
  const by = doc.updatedBy;
  if (isPlainObject(by) && typeof by.kind === 'string' && by.kind) {
    board.updatedBy = { kind: by.kind };
    if (validAgentId(by.agentId)) board.updatedBy.agentId = by.agentId;
    if (typeof by.loginId === 'string') board.updatedBy.loginId = by.loginId;
    if (typeof by.name === 'string') board.updatedBy.name = by.name;
  } else if (by === null) board.updatedBy = null;
  if (typeof doc.lastSummary === 'string') board.lastSummary = doc.lastSummary;
  const ref = doc.sourceRef;
  if (isPlainObject(ref) && validAgentId(ref.agentId)) {
    board.sourceRef = { agentId: ref.agentId };
    if ('runId' in ref) board.sourceRef.runId = stringOrNull(ref.runId);
    if ('messageId' in ref) board.sourceRef.messageId = stringOrNull(ref.messageId);
  } else if (ref === null) board.sourceRef = null;
  if ('synthesizedAt' in doc) board.synthesizedAt = stringOrNull(doc.synthesizedAt);
  if (isPlainObject(doc.sourceBoardVersions)) {
    board.sourceBoardVersions = Object.fromEntries(Object.entries(doc.sourceBoardVersions)
      .filter(([id, v]) => validAgentId(id) && counter(v) === v).map(([id, v]) => [id, counter(v)]));
  } else if (doc.sourceBoardVersions === null) board.sourceBoardVersions = null;
  return board;
}

export function normalizeAssistantMessage(
  m: unknown, selectedRoute = DEFAULT_ASSISTANT_ROUTE, nowIso = new Date().toISOString(),
): AssistantMessage | null {
  if (!isPlainObject(m) || (m.role !== 'user' && m.role !== 'assistant')) return null;
  const id = stringOrNull(m.id)?.trim();
  const runId = stringOrNull(m.runId)?.trim();
  if (!id || !runId) return null;
  const route = stringOrNull(m.route)?.trim() || selectedRoute;
  const msg: AssistantMessage = {
    id, runId, role: m.role, route, content: stringOrNull(m.content) ?? '', createdAt: stringOrNull(m.createdAt) ?? nowIso,
  };
  if (m.role === 'assistant') {
    const label = stringOrNull(m.routeLabel)?.trim();
    if (m.routeUnknown === true || (!stringOrNull(m.route)?.trim() && !label)) msg.routeUnknown = true;
    else if (m.routeLabelOnly === true || !stringOrNull(m.route)?.trim()) msg.routeLabelOnly = true;
    msg.routeLabel = msg.routeUnknown ? '来源未记录' : label || getAssistantRouteLabel(route);
    const source = m.routeSource;
    if (!msg.routeUnknown && !msg.routeLabelOnly && isPlainObject(source)
        && typeof source.cli === 'string' && typeof source.model === 'string') {
      msg.routeSource = { cli: source.cli, model: source.model };
      if (typeof source.effort === 'string') msg.routeSource.effort = source.effort;
    }
    const status = m.status;
    msg.status = status === 'pending' || status === 'running' || status === 'error' || status === 'canceled' ? status : 'done';
    msg.statusDetail = stringOrNull(m.statusDetail) ?? '';
    msg.error = m.error == null ? null : String(m.error);
    msg.usage = isPlainObject(m.usage) ? m.usage : null;
    msg.completedAt = stringOrNull(m.completedAt);
    if (typeof m.claimedAt === 'string') msg.claimedAt = m.claimedAt;
  }
  const attachments = normalizeAssistantAttachments(m.attachments);
  if (attachments.length) msg.attachments = attachments;
  const trigger = m.triggerSource;
  if (trigger === 'user' || trigger === 'schedule' || trigger === 'mailbox' || trigger === 'handoff') msg.triggerSource = trigger;
  for (const field of ['scheduleId', 'scheduleTitle', 'handoffFromBgId', 'mailId'] as const) {
    if (field in m) msg[field] = stringOrNull(m[field])?.trim() || null;
  }
  if (m.fromAgentId === null || validAgentId(m.fromAgentId)) msg.fromAgentId = m.fromAgentId;
  if (typeof m.secret === 'boolean') msg.secret = m.secret;
  if (msg.secret) {
    if (m.oneShot === true) msg.oneShot = true;
    msg.redactedContent = secretPlaceholder(msg.role, m.redactedContent);
    const claim = m.desensitizeClaim;
    if (isPlainObject(claim) && typeof claim.id === 'string' && Number.isFinite(claim.at)) {
      msg.desensitizeClaim = { id: claim.id, at: claim.at as number };
    }
  }
  const state = m.desensitizeStatus;
  if (state === 'pending' || state === 'done' || state === 'error') msg.desensitizeStatus = state;
  if (m.role === 'assistant') {
    const summaries = normalizeAssistantFileSummaries(m.fileSummaries);
    if (summaries.length) msg.fileSummaries = summaries;
    const toolCalls = normalizeAssistantToolCalls(m.toolCalls);
    if (toolCalls.length) msg.toolCalls = toolCalls;
    const steerRecords = normalizeAssistantSteerRecords(m.steerRecords);
    if (steerRecords.length) msg.steerRecords = steerRecords;
  }
  return msg;
}

export function normalizeAssistantSessionDoc(raw: unknown, nowIso = new Date().toISOString()): AssistantSessionDoc {
  const doc = isPlainObject(raw) ? raw : {};
  const session = createEmptyAssistantSession(nowIso, normalizeAssistantAgentId(doc.agentId));
  if (doc.needsRecompact === true) session.needsRecompact = true;
  session.updatedAt = stringOrNull(doc.updatedAt) || nowIso;
  session.selectedRoute = stringOrNull(doc.selectedRoute)?.trim() || DEFAULT_ASSISTANT_ROUTE;
  session.compactSummary = stringOrNull(doc.compactSummary) ?? '';
  session.compactCursor = counter(Math.floor(Number(doc.compactCursor)));
  session.interactEpoch = counter(doc.interactEpoch, 1);
  session.compactSnapshotMsgId = stringOrNull(doc.compactSnapshotMsgId);
  session.lastSeenBoardVersion = counter(doc.lastSeenBoardVersion);
  session.lastSeenSecretBoardVersion = counter(doc.lastSeenSecretBoardVersion);
  session.lastSeenSysctxVersion = counter(doc.lastSeenSysctxVersion);
  session.lastDreamedMessageId = stringOrNull(doc.lastDreamedMessageId);
  const base = doc.pendingBase;
  if (isPlainObject(base) && typeof base.summary === 'string' && typeof base.snapshotMsgId === 'string'
    && typeof base.createdAt === 'string') {
    session.pendingBase = { summary: base.summary, snapshotMsgId: base.snapshotMsgId, createdAt: base.createdAt };
  }
  if (typeof doc.compactFailedAtMsgId === 'string') session.compactFailedAtMsgId = doc.compactFailedAtMsgId;
  const wake = doc.wakeInput;
  if (isPlainObject(wake) && typeof wake.runId === 'string' && typeof wake.content === 'string') {
    session.wakeInput = { runId: wake.runId, content: wake.content };
  }
  if (Array.isArray(doc.recentBackgrounds)) {
    session.recentBackgrounds = doc.recentBackgrounds.filter(b => isPlainObject(b) && typeof b.bgId === 'string'
      && (b.kind === 'worker' || b.kind === 'demoted')).slice(-20);
  }
  if (Array.isArray(doc.activeBackgrounds)) {
    session.activeBackgrounds = doc.activeBackgrounds.filter(b => isPlainObject(b) && typeof b.bgId === 'string'
      && (b.kind === 'worker' || b.kind === 'demoted' || b.kind === 'compact'));
  }
  if (Array.isArray(doc.handoffInbox)) {
    session.handoffInbox = doc.handoffInbox.filter(h => isPlainObject(h) && typeof h.fromBgId === 'string' && typeof h.summary === 'string');
  }
  if (Array.isArray(doc.pendingContextSync)) {
    session.pendingContextSync = doc.pendingContextSync.filter(x => typeof x === 'string');
  }
  if (isPlainObject(doc.cliSessions)) {
    for (const [key, value] of Object.entries(doc.cliSessions)) {
      if (!key.trim() || key === '__proto__' || !isPlainObject(value)) continue;
      session.cliSessions[key] = {
        ...(typeof value.route === 'string' ? { route: value.route } : {}), sessionId: stringOrNull(value.sessionId) ?? '', lastActiveAt: stringOrNull(value.lastActiveAt) ?? '',
        turnCount: counter(value.turnCount), lastSeenMessageId: stringOrNull(value.lastSeenMessageId) ?? '',
      };
    }
  }
  if (Array.isArray(doc.messages)) {
    for (const m of doc.messages) {
      const msg = normalizeAssistantMessage(m, session.selectedRoute, nowIso);
      if (msg) session.messages.push(msg);
    }
  }
  return session;
}

export function createEmptyAssistantSession(nowIso = new Date().toISOString(), agentId?: string): AssistantSessionDoc {
  return {
    agentId: normalizeAssistantAgentId(agentId),
    interactEpoch: 1,
    compactSnapshotMsgId: null,
    pendingBase: null,
    activeBackgrounds: [],
    handoffInbox: [],
    pendingContextSync: [],
    lastSeenBoardVersion: 0,
    lastSeenSecretBoardVersion: 0,
    lastSeenSysctxVersion: 0,
    lastDreamedMessageId: null,
    version: 1,
    updatedAt: nowIso,
    selectedRoute: DEFAULT_ASSISTANT_ROUTE,
    compactSummary: '',
    compactCursor: 0,
    cliSessions: {},
    messages: [],
  };
}

/** 生成空的 `assistant_board.json` 文档（404 首次读取兜底）。 */
export function createEmptyAssistantBoard(nowIso = new Date().toISOString()): AssistantBoardDoc {
  return {
    version: 1,
    updatedAt: nowIso,
    content: '',
  };
}

/** 生成空的 `assistant_schedules.json` 文档（404 首次读取兜底）。 */
export function createEmptyAssistantSchedules(nowIso = new Date().toISOString()): AssistantScheduleDoc {
  return {
    version: 1,
    updatedAt: nowIso,
    items: [],
  };
}

export function isValidScheduleId(id: unknown): id is string {
  return typeof id === 'string' && SCHEDULE_ID_RE.test(id);
}

export function isAssistantScheduleTriggerType(value: unknown): value is AssistantScheduleTriggerType {
  return value === 'once' || value === 'cron' || value === 'interval';
}

export function isAssistantScheduleStatus(value: unknown): value is AssistantScheduleStatus {
  return (
    value === 'active'
    || value === 'paused'
    || value === 'done'
    || value === 'failed'
    || value === 'cancelled'
  );
}

export function isValidIanaTimeZone(tz: unknown): tz is string {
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

const WEEKDAY_MAP: Record<string, number> = {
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

interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  dow: number;
}

function getZonedDateParts(ms: number, formatter: Intl.DateTimeFormat): ZonedDateParts {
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

function createZonedFormatter(tz: string): Intl.DateTimeFormat {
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

function zonedWallTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  tz: string,
): number | null {
  // 校验公历日期真实存在（防止 2026-02-30 自动滚到 3 月）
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

function parseOnceAtToUtcIso(at: unknown, tz: string): string | null {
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

interface ParsedCronField {
  values: Set<number>;
  isWildcard: boolean;
}

export interface ParsedCronExpression {
  minute: ParsedCronField;
  hour: ParsedCronField;
  dom: ParsedCronField;
  mon: ParsedCronField;
  dow: ParsedCronField;
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  normalizeValue?: (v: number) => number,
): ParsedCronField | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const isWildcard = trimmed === '*';
  const values = new Set<number>();
  const segments = trimmed.split(',');

  for (const seg of segments) {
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

    let rangeStart: number;
    let rangeEnd: number;

    if (basePart === '*') {
      rangeStart = min;
      rangeEnd = max;
    } else if (basePart.includes('-')) {
      const dashParts = basePart.split('-');
      const startPart = dashParts[0];
      const endPart = dashParts[1];
      if (dashParts.length !== 2 || !startPart || !endPart || !/^\d+$/.test(startPart) || !/^\d+$/.test(endPart)) {
        return null;
      }
      rangeStart = Number(startPart);
      rangeEnd = Number(endPart);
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

/** 解析并校验标准 5 段 Cron 表达式（min hour dom mon dow）。 */
export function parseCronExpression(cron: unknown): ParsedCronExpression | null {
  if (typeof cron !== 'string') return null;
  const fields = cron.trim().split(/\s+/);
  const [fMin, fHour, fDom, fMon, fDow] = fields;
  if (fields.length !== 5 || !fMin || !fHour || !fDom || !fMon || !fDow) return null;
  const minute = parseCronField(fMin, 0, 59);
  const hour = parseCronField(fHour, 0, 23);
  const dom = parseCronField(fDom, 1, 31);
  const mon = parseCronField(fMon, 1, 12);
  const dow = parseCronField(fDow, 0, 7, (v) => (v === 7 ? 0 : v));
  if (!minute || !hour || !dom || !mon || !dow) return null;
  return { minute, hour, dom, mon, dow };
}

function cronDayMatches(parsed: ParsedCronExpression, day: number, dow: number): boolean {
  const domHit = parsed.dom.values.has(day);
  const dowHit = parsed.dow.values.has(dow);
  if (!parsed.dom.isWildcard && !parsed.dow.isWildcard) {
    return domHit || dowHit;
  }
  return domHit && dowHit;
}

/**
 * 计算计划任务的下一次触发 UTC ISO-8601 时刻：
 * - `once`：解析 `at`（无时区偏移时按 `tz` 解释），返回 UTC ISO 字符串；
 * - `interval`：从 `fromDate` 起加 `intervalMinutes` 分钟；
 * - `cron`：按标准 5 段 cron（支持通配、步进、范围、列表与单值）在指定 IANA `tz` 下向后查找（上限 366 天）。
 */
export function computeNextScheduleRunAt(
  item: {
    triggerType: AssistantScheduleTriggerType;
    at?: string | null;
    cron?: string | null;
    intervalMinutes?: number | null;
    tz?: string | null;
  },
  fromDate: Date | number | string = new Date(),
): string | null {
  if (!item || !isAssistantScheduleTriggerType(item.triggerType)) return null;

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

  // cron
  const parsed = parseCronExpression(item.cron);
  if (!parsed) return null;

  const formatter = createZonedFormatter(tz);
  // 严格从 fromDate 之后的下一个整分钟开始查找
  let cursorMs = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const limitMs = fromMs + 366 * 24 * 60 * 60_000;

  while (cursorMs <= limitMs) {
    const p = getZonedDateParts(cursorMs, formatter);
    if (!parsed.mon.values.has(p.month) || !cronDayMatches(parsed, p.day, p.dow)) {
      // 安全跨越不匹配的日期，同时对任意 ≤2 小时 DST 跳变零漏检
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

/** 归一化 `assistant_schedules.json` 文档，过滤非法条目、按 id 去重并补全缺省字段。 */
export function normalizeAssistantScheduleDoc(
  raw: unknown,
  nowIso = new Date().toISOString(),
): AssistantScheduleDoc {
  const base = createEmptyAssistantSchedules(nowIso);
  if (!isPlainObject(raw)) return base;

  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
    ? raw.updatedAt.trim()
    : nowIso;
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const seen = new Set<string>();
  const items: AssistantScheduleItem[] = [];

  for (const entry of rawItems) {
    if (!isPlainObject(entry)) continue;
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!isValidScheduleId(id) || seen.has(id)) continue;

    if (!isAssistantScheduleTriggerType(entry.triggerType)) continue;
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

    const status: AssistantScheduleStatus = isAssistantScheduleStatus(entry.status)
      ? entry.status
      : 'active';

    const createdAt = typeof entry.createdAt === 'string' && entry.createdAt.trim()
      ? entry.createdAt.trim()
      : nowIso;
    const itemUpdatedAt = typeof entry.updatedAt === 'string' && entry.updatedAt.trim()
      ? entry.updatedAt.trim()
      : createdAt;

    let nextRunAt: string | null = null;
    if (status === 'active') {
      if (typeof entry.nextRunAt === 'string' && entry.nextRunAt.trim() && Number.isFinite(Date.parse(entry.nextRunAt))) {
        nextRunAt = new Date(Date.parse(entry.nextRunAt)).toISOString();
      } else {
        nextRunAt = computeNextScheduleRunAt(
          { triggerType, at, cron, intervalMinutes, tz },
          nowIso,
        );
      }
    }

    const rawRunCount = Number(entry.runCount);
    const runCount = Number.isFinite(rawRunCount) && rawRunCount >= 0 ? Math.floor(rawRunCount) : 0;

    const lastRunAt = typeof entry.lastRunAt === 'string' && entry.lastRunAt.trim()
      ? entry.lastRunAt.trim()
      : null;

    const lastStatus: 'done' | 'error' | null =
      entry.lastStatus === 'done' || entry.lastStatus === 'error'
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

  return {
    version: 1,
    updatedAt,
    items,
  };
}

export function isValidMemoryId(value: unknown): value is string {
  return typeof value === 'string' && MEMORY_ID_RE.test(value);
}

const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(?:\s*;.*)?$/i;

/** 规范化单个聊天附件；任一必需字段非法时返回 `null`。 */
export function normalizeAssistantAttachment(raw: unknown): AssistantAttachment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.fileId !== 'string') return null;
  const fileId = r.fileId.trim();
  if (!fileId || !ASSISTANT_ATTACHMENT_FILE_ID_RE.test(fileId)) return null;
  if (typeof r.fileName !== 'string') return null;
  const fileName = r.fileName.replace(/[\r\n\0]/g, '').trim().slice(0, 260);
  if (!fileName) return null;
  const size = r.size;
  if (
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > MAX_ASSISTANT_ATTACHMENT_BYTES
  ) {
    return null;
  }
  let mimeType = 'application/octet-stream';
  if (typeof r.mimeType === 'string') {
    const cleaned = r.mimeType.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 160);
    if (cleaned && MIME_RE.test(cleaned)) mimeType = cleaned;
  }
  const out: AssistantAttachment = { fileId, fileName, mimeType, size };
  if (typeof r.title === 'string') {
    const title = r.title.replace(/[\r\n\0]+/g, ' ').trim().slice(0, 200);
    if (title) out.title = title;
  }
  if (typeof r.group === 'string') {
    const group = r.group.replace(/[\r\n\0]+/g, ' ').trim().slice(0, 80);
    if (group) out.group = group;
  }
  return out;
}

/** 规范化附件数组：非法项丢弃、按 `fileId` 去重、最多保留 `MAX_ASSISTANT_ATTACHMENTS` 项。 */
export function normalizeAssistantAttachments(raw: unknown): AssistantAttachment[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AssistantAttachment[] = [];
  for (const item of raw) {
    const att = normalizeAssistantAttachment(item);
    if (!att || seen.has(att.fileId)) continue;
    seen.add(att.fileId);
    out.push(att);
    if (out.length >= MAX_ASSISTANT_ATTACHMENTS) break;
  }
  return out;
}

/** 规范化记忆分类：去控制字符、收尾去空白、缺省回退 `'general'`。 */
export function normalizeMemoryCategory(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_MEMORY_CATEGORY;
  const cleaned = raw.replace(/[\r\n\0\t]+/g, ' ').trim().slice(0, 64);
  return cleaned || DEFAULT_MEMORY_CATEGORY;
}

/** 规范化记忆标签数组：支持数组或逗号分隔字符串，去空白、去控制字符、大小写不敏感去重并保留首次出现的大小写。 */
export function normalizeMemoryTags(raw: unknown): string[] {
  let parts: unknown[];
  if (Array.isArray(raw)) {
    parts = raw;
  } else if (typeof raw === 'string') {
    parts = raw.split(/[,，]/);
  } else {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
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

/** 规范化单行记忆摘要。 */
export function normalizeMemorySummary(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\r\n\0]+/g, ' ').trim().slice(0, 300);
}

/** 归一化记忆清单 `memory.json` 中的有效条目数组。 */
export function getValidMemoryManifestItems(
  manifest: MemoryManifest | null | undefined,
): MemoryManifestItem[] {
  if (!manifest || !Array.isArray(manifest.entries)) return [];
  const byId = new Map<string, MemoryManifestItem>();
  for (const raw of manifest.entries) {
    if (!isPlainObject(raw)) continue;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!isValidMemoryId(id)) continue;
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

/** 对记忆清单排序：置顶（pinned: true）优先，同级按 `updatedAt` 倒序。 */
export function sortMemoryManifestItems(
  items: readonly MemoryManifestItem[],
): MemoryManifestItem[] {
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

/** 归一化单条记忆载荷（合并元信息与 Markdown 正文）。 */
export function normalizeMemoryItemPayload(
  raw: unknown,
  fallbackMeta?: Partial<MemoryManifestItem>,
): MemoryItemPayload {
  const obj = isPlainObject(raw) ? raw : {};
  const id = typeof obj.id === 'string' && obj.id.trim()
    ? obj.id.trim()
    : (fallbackMeta?.id ?? '');
  const titleRaw = typeof obj.title === 'string' && obj.title.trim()
    ? obj.title
    : (fallbackMeta?.title ?? id);
  const createdAt = typeof obj.createdAt === 'string' && obj.createdAt
    ? obj.createdAt
    : (fallbackMeta?.createdAt ?? '');
  const updatedAt = typeof obj.updatedAt === 'string' && obj.updatedAt
    ? obj.updatedAt
    : (fallbackMeta?.updatedAt ?? createdAt);
  return {
    id,
    title: titleRaw.replace(/[\r\n\0]+/g, ' ').trim() || id,
    category: normalizeMemoryCategory(obj.category ?? fallbackMeta?.category),
    tags: normalizeMemoryTags(obj.tags !== undefined ? obj.tags : fallbackMeta?.tags),
    summary: normalizeMemorySummary(obj.summary !== undefined ? obj.summary : fallbackMeta?.summary),
    pinned: obj.pinned !== undefined ? Boolean(obj.pinned) : Boolean(fallbackMeta?.pinned),
    createdAt,
    updatedAt,
    content: typeof obj.content === 'string' ? obj.content : '',
  };
}

export function isFileBackend(value: unknown): value is FileBackend {
  return value === 'visuhive' || value === 'neco-linux' || value === 'google-drive';
}

export function isFileAccess(value: unknown): value is FileAccess {
  return value === 'normal' || value === 'secret';
}

export function isValidNecoDriveSourceRef(value: unknown): value is string {
  return typeof value === 'string' && NECO_DRIVE_SOURCE_REF_RE.test(value);
}

/** 禁止将 secret 保密文件存放至 google-drive。 */
export function isForbiddenSecretBackend(access: FileAccess, backend: FileBackend): boolean {
  return access === 'secret' && backend === 'google-drive';
}

function normalizeFileCache(raw: unknown): FileCacheInfo {
  if (!isPlainObject(raw)) {
    return {
      state: 'none',
      blobId: null,
      cachedSha256: null,
      cachedAt: null,
      lastAccessedAt: null,
    };
  }
  const blobId = typeof raw.blobId === 'string' && raw.blobId.trim() ? raw.blobId.trim() : null;
  const state: 'none' | 'resident' = raw.state === 'resident' && blobId ? 'resident' : 'none';
  const cachedSha256 =
    state === 'resident' && typeof raw.cachedSha256 === 'string' && raw.cachedSha256.trim()
      ? raw.cachedSha256.trim().toLowerCase()
      : null;
  const cachedAt =
    state === 'resident' && typeof raw.cachedAt === 'string' && raw.cachedAt.trim()
      ? raw.cachedAt.trim()
      : null;
  const lastAccessedAt =
    state === 'resident' && typeof raw.lastAccessedAt === 'string' && raw.lastAccessedAt.trim()
      ? raw.lastAccessedAt.trim()
      : null;
  return {
    state,
    blobId: state === 'resident' ? blobId : null,
    cachedSha256,
    cachedAt,
    lastAccessedAt,
  };
}

/** 归一化文件清单 `files.json` 中的条目数组（兼容 v1/v2 多云盘真相源、保护锁、保密分级与外部缓存信息）。 */
export function getValidFileManifestItems(
  manifest: FilesManifest | null | undefined,
): NormalizedFileManifestItem[] {
  if (!manifest || !Array.isArray(manifest.files)) return [];
  const out: NormalizedFileManifestItem[] = [];
  for (const raw of manifest.files) {
    if (!isPlainObject(raw)) continue;
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    const fileName = typeof raw.fileName === 'string' ? raw.fileName.trim() : '';
    if (!id || !fileName) continue;
    const size = Number(raw.size);
    if (!Number.isFinite(size) || size < 0) continue;

    // 后端校验：缺省回退 'visuhive'；显式传入未知后端一律丢弃
    let backend: FileBackend;
    if (raw.backend === undefined || raw.backend === null || raw.backend === '') {
      backend = 'visuhive';
    } else if (isFileBackend(raw.backend)) {
      backend = raw.backend;
    } else {
      continue;
    }

    const rawBlobId = typeof raw.blobId === 'string' && raw.blobId.trim() ? raw.blobId.trim() : null;
    if (backend === 'visuhive' && !rawBlobId) continue;

    const sha256 = typeof raw.sha256 === 'string' ? raw.sha256.trim().toLowerCase() : '';

    let sourceRef: string | null = null;
    if (backend === 'neco-linux') {
      if (!isValidNecoDriveSourceRef(raw.sourceRef)) continue;
      if (sha256 && FILE_SHA256_RE.test(sha256) && raw.sourceRef !== `${sha256.slice(0, 2)}/${sha256}`) {
        continue;
      }
      sourceRef = raw.sourceRef;
    } else if (backend === 'google-drive') {
      sourceRef = typeof raw.sourceRef === 'string' && raw.sourceRef.trim() ? raw.sourceRef.trim() : null;
    }

    // 保密级别：缺省 'normal'；无法识别的值 Fail-Closed 按 'secret' 处理
    let access: FileAccess;
    if (raw.access === undefined || raw.access === null || raw.access === '' || raw.access === 'normal') {
      access = 'normal';
    } else {
      access = 'secret';
    }

    // 硬拦截：禁止 secret 文件落在 google-drive
    if (isForbiddenSecretBackend(access, backend)) continue;

    const revRaw = Number(raw.rev);
    const rev = Number.isSafeInteger(revRaw) && revRaw >= 1 ? revRaw : 1;
    const isProtected = raw.protected === true;
    const cache: FileCacheInfo | null = backend === 'visuhive' ? null : normalizeFileCache(raw.cache);

    const item: NormalizedFileManifestItem = {
      id,
      backend,
      sourceRef,
      blobId: backend === 'visuhive' ? rawBlobId : null,
      rev,
      protected: isProtected,
      access,
      cache,
      title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : fileName,
      fileName,
      mimeType: typeof raw.mimeType === 'string' && raw.mimeType.trim()
        ? raw.mimeType.trim()
        : 'application/octet-stream',
      size,
      sha256,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    };
    if (Array.isArray(raw.assistantLocks) && raw.assistantLocks.length) {
      item.assistantLocks = raw.assistantLocks.filter((x): x is string => typeof x === 'string');
      item.assistantRestoreNormal = raw.assistantRestoreNormal === true;
      item.access = 'secret';
    }
    if (typeof raw.group === 'string' && raw.group.trim()) {
      item.group = raw.group.trim();
    }
    if (typeof raw.summary === 'string' && raw.summary.trim()) {
      item.summary = raw.summary.trim();
    }
    if (typeof raw.previewBlobId === 'string' && raw.previewBlobId.trim()) {
      item.previewBlobId = raw.previewBlobId.trim();
    } else if (raw.previewBlobId === null) {
      item.previewBlobId = null;
    }
    if (typeof raw.previewSize === 'number' && Number.isFinite(raw.previewSize) && raw.previewSize >= 0) {
      item.previewSize = raw.previewSize;
    }
    out.push(item);
  }
  return out;
}

function safeDecodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/**
 * 解析 AI Desk 前端路由，同时兼容：
 * - 规范条目路径：`/ai-desk/item/<encodeURIComponent(id)>`
 * - 规范文件路径：`/ai-desk/file/<encodeURIComponent(fileId)>`
 * - 规范记忆列表/详情路径：`/ai-desk/memory`、`/ai-desk/memory/<encodeURIComponent(memoryId)>`
 * - 兼容查询参数：`/ai-desk/?item=<id>`、`/ai-desk/?file=<fileId>`、`/ai-desk/?memory=<id>`（标记 `needsNormalize: true`）
 * - 列表页：`/ai-desk/` 或 `/ai-desk`
 */
export function parseAiDeskRoute(pathname: string, search = ''): AiDeskRoute {
  const rawPath = String(pathname || '/ai-desk/');
  const rawSearch = String(search || '');
  const queryString = rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch;
  const params = new URLSearchParams(queryString);

  if (rawPath === `${DEFAULT_AIDESK_BASE_PATH}/schedules` || rawPath === `${DEFAULT_AIDESK_BASE_PATH}/schedules/`) {
    const canonicalPath = buildAiDeskSchedulesPath();
    const needsNormalize = rawPath !== canonicalPath || params.has('item') || params.has('file') || params.has('memory');
    return {
      view: 'schedules',
      itemId: null,
      canonicalPath,
      needsNormalize,
    };
  }

  if (rawPath === `${DEFAULT_AIDESK_BASE_PATH}/assistant` || rawPath === `${DEFAULT_AIDESK_BASE_PATH}/assistant/`) {
    const canonicalPath = buildAiDeskAssistantPath();
    const needsNormalize = rawPath !== canonicalPath || params.has('item') || params.has('file') || params.has('memory');
    return {
      view: 'assistant',
      itemId: null,
      canonicalPath,
      needsNormalize,
    };
  }

  if (rawPath === `${DEFAULT_AIDESK_BASE_PATH}/memory` || rawPath === `${DEFAULT_AIDESK_BASE_PATH}/memory/`) {
    const canonicalPath = buildAiDeskMemoryPath();
    const needsNormalize = rawPath !== canonicalPath || params.has('item') || params.has('file') || params.has('memory');
    return {
      view: 'list',
      itemId: null,
      section: 'memory',
      canonicalPath,
      needsNormalize,
    };
  }

  const memoryPathMatch = /^\/ai-desk\/memory\/([^/]+)\/?$/.exec(rawPath);
  if (memoryPathMatch && memoryPathMatch[1]) {
    const decoded = safeDecodeSegment(memoryPathMatch[1]);
    if (decoded !== null && decoded.length > 0) {
      const canonicalPath = buildAiDeskMemoryPath(decoded);
      const needsNormalize = rawPath !== canonicalPath || params.has('memory') || params.has('item') || params.has('file');
      return {
        view: 'memory',
        itemId: null,
        memoryId: decoded,
        canonicalPath,
        needsNormalize,
      };
    }
    return {
      view: 'list',
      itemId: null,
      section: 'memory',
      canonicalPath: buildAiDeskMemoryPath(),
      needsNormalize: true,
    };
  }

  const filePathMatch = /^\/ai-desk\/file\/([^/]+)\/?$/.exec(rawPath);
  if (filePathMatch && filePathMatch[1]) {
    const decoded = safeDecodeSegment(filePathMatch[1]);
    if (decoded !== null && decoded.length > 0) {
      const canonicalPath = buildAiDeskFilePath(decoded);
      const needsNormalize = rawPath !== canonicalPath || params.has('file') || params.has('item') || params.has('memory');
      return {
        view: 'file',
        itemId: null,
        fileId: decoded,
        canonicalPath,
        needsNormalize,
      };
    }
    return {
      view: 'list',
      itemId: null,
      canonicalPath: `${DEFAULT_AIDESK_BASE_PATH}/`,
      needsNormalize: true,
    };
  }

  const pathMatch = /^\/ai-desk\/item\/([^/]+)\/?$/.exec(rawPath);
  if (pathMatch && pathMatch[1]) {
    const decoded = safeDecodeSegment(pathMatch[1]);
    if (decoded !== null && decoded.length > 0) {
      const canonicalPath = buildAiDeskItemPath(decoded);
      const needsNormalize = rawPath !== canonicalPath || params.has('item') || params.has('file') || params.has('memory');
      return {
        view: 'item',
        itemId: decoded,
        canonicalPath,
        needsNormalize,
      };
    }
    return {
      view: 'list',
      itemId: null,
      canonicalPath: `${DEFAULT_AIDESK_BASE_PATH}/`,
      needsNormalize: true,
    };
  }

  const isRootDesk = rawPath === DEFAULT_AIDESK_BASE_PATH || rawPath === `${DEFAULT_AIDESK_BASE_PATH}/`;
  const queryMemory = params.get('memory');
  if (isRootDesk && queryMemory !== null && queryMemory.length > 0) {
    return {
      view: 'memory',
      itemId: null,
      memoryId: queryMemory,
      canonicalPath: buildAiDeskMemoryPath(queryMemory),
      needsNormalize: true,
    };
  }

  const queryFile = params.get('file');
  if (isRootDesk && queryFile !== null && queryFile.length > 0) {
    return {
      view: 'file',
      itemId: null,
      fileId: queryFile,
      canonicalPath: buildAiDeskFilePath(queryFile),
      needsNormalize: true,
    };
  }

  const queryItem = params.get('item');
  if (isRootDesk && queryItem !== null && queryItem.length > 0) {
    return {
      view: 'item',
      itemId: queryItem,
      canonicalPath: buildAiDeskItemPath(queryItem),
      needsNormalize: true,
    };
  }

  return {
    view: 'list',
    itemId: null,
    canonicalPath: `${DEFAULT_AIDESK_BASE_PATH}/`,
    needsNormalize: rawPath !== `${DEFAULT_AIDESK_BASE_PATH}/` || params.has('item') || params.has('file') || params.has('memory'),
  };
}

export const parseAiDeskLocation = parseAiDeskRoute;

// A length/Han check alone still permits names, addresses and spelled-out account numbers.
// Model output is a selection, never free text. Recheck on read (old clients / corrupted output).
export const ASSISTANT_TOPICS = [
  '咨询医疗健康问题', '咨询医疗建议', '提供健康参考', '核对账号财务账单', '个人财务咨询', '提供财务参考',
  '网购信息查询', '提供选购参考', '工作事务咨询', '学习教育咨询', '技术问题咨询', '生活事务咨询',
  '人际关系咨询', '交通出行咨询', '文化娱乐交流', '法律事务咨询', '一般信息咨询', '其他私人话题',
];

export function secretPlaceholder(role: AssistantMessage['role'], raw?: unknown): string {
  const label = role === 'user' ? '保密提问' : '保密回复';
  const topic = typeof raw === 'string' ? raw.trim().replace(/^\[保密(?:提问|回复)：(.+)\]$/, '$1') : '';
  return /^[\u4e00-\u9fff]{4,8}$/.test(topic) && ASSISTANT_TOPICS.includes(topic)
    ? `[${label}：${topic}]` : `[${label}]`;
}

/** Positive selection: never spread a private message into a public frame (error, usage, etc.). */
export function projectAssistantMessages(messages: AssistantMessage[], reveal = false): AssistantMessage[] {
  const restricted = new Set(messages.filter(m => m.secret).map(m => m.runId));
  return messages.map(m => {
    if (m.secret && !reveal) {
      const content = secretPlaceholder(m.role, m.redactedContent);
      return { id: m.id, runId: m.runId, role: m.role, createdAt: m.createdAt, status: m.status,
        route: m.route, secret: true, desensitizeStatus: m.desensitizeStatus, redactedContent: content, content };
    }
    const copy = { ...m };
    delete copy.desensitizeClaim;
    if (!reveal && restricted.has(m.runId)) {
      delete copy.fileSummaries;
      delete copy.toolCalls;
      delete copy.steerRecords;
      delete copy.attachments;
    }
    return copy;
  });
}

/** Single projection for cold prompts, incremental sync, compaction and history tools.
 *  Private turns explicitly opt into `{ includeSecret: true }` so only the uncompressed
 *  window (`index >= compactCursor`) reveals secret message content, attachments, fileSummaries, and toolCalls. */
export function projectSessionForRunner(
  session: AssistantSessionDoc,
  options?: { includeSecret?: boolean },
): AssistantSessionDoc {
  const { recentBackgrounds, wakeInput, ...safe } = session;
  const includeSecret = options?.includeSecret === true;
  if (!includeSecret) {
    return {
      ...safe,
      messages: projectAssistantMessages(session.messages, false),
      pendingBase: null,
      pendingContextSync: [],
      handoffInbox: [],
      activeBackgrounds: [],
    };
  }
  const rawCursor = Math.floor(Number(session.compactCursor) || 0);
  const cursor = Math.max(0, Math.min(session.messages.length, rawCursor));
  const messages = cursor > 0
    ? [
        ...projectAssistantMessages(session.messages.slice(0, cursor), false),
        ...projectAssistantMessages(session.messages.slice(cursor), true),
      ]
    : projectAssistantMessages(session.messages, true);
  return {
    ...safe,
    messages,
    pendingBase: null,
    pendingContextSync: [],
    handoffInbox: [],
    activeBackgrounds: [],
  };
}
