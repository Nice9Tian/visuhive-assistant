import type {
  AssistantAgentMeta,
  AssistantAttachment,
  AssistantBackgroundState,
  AssistantBoardDoc,
  AssistantHostKind,
  AssistantMessage,
  AssistantMessageStatus,
  AssistantRouteInfo,
  AssistantRunnerStatus,
  AssistantScheduleItem,
  AssistantScheduleStatus,
  AssistantScheduleTriggerType,
  AssistantSessionDoc,
  AssistantSteerRecord,
  BlobUsageInfo,
  FileAccess,
  FileBackend,
  FileCacheInfo,
  FileManifestItem,
  MemoryItemPayload,
  MemoryManifestItem,
  NormalizedFileManifestItem,
  NotebookAccess,
  NotebookGroup,
  NotebookItemPayload,
  NotebookKind,
} from '@visuhive/assistant';

export type {
  AssistantAgentMeta,
  AssistantAttachment,
  AssistantBackgroundState,
  AssistantBoardDoc,
  AssistantHostKind,
  AssistantMessage,
  AssistantMessageStatus,
  AssistantRouteInfo,
  AssistantRunnerStatus,
  AssistantScheduleItem,
  AssistantScheduleStatus,
  AssistantScheduleTriggerType,
  AssistantSessionDoc,
  AssistantSteerRecord,
  BlobUsageInfo,
  FileAccess,
  FileBackend,
  FileCacheInfo,
  FileManifestItem,
  MemoryItemPayload,
  MemoryManifestItem,
  NormalizedFileManifestItem,
};

export interface AccountInfo {
  id: string;
  name: string;
}

export interface WriterInfo {
  kind?: string;
  agentId?: string;
  loginId?: string;
  name?: string;
}

export interface ManifestItemSummary {
  id: string;
  title: string;
  kind: NotebookKind;
  group: string;
  groupTitle: string;
  access: NotebookAccess;
  archived?: boolean;
  archivedAt?: string | null;
  version: number;
  updatedAt: number | string | null;
  writer: WriterInfo | string | null;
}

export interface LoadedItem extends ManifestItemSummary {
  payload: NotebookItemPayload;
}

export interface BootstrapResponse {
  ok: true;
  account: AccountInfo;
  csrfToken: string;
  head: number;
  updateTime: string | null;
  groups: NotebookGroup[];
  items: ManifestItemSummary[];
}

export type ManifestResponse =
  | { ok: true; changed: false; head: number }
  | {
      ok: true;
      changed: true;
      head: number;
      updateTime: string | null;
      groups: NotebookGroup[];
      items: ManifestItemSummary[];
    };

export interface ItemResponse {
  ok: true;
  head: number;
  item: LoadedItem;
}

export interface PatchItemMetaResponse {
  ok: true;
  head: number;
  updateTime: string | null;
  groups: NotebookGroup[];
  items: ManifestItemSummary[];
  item: ManifestItemSummary;
}

export interface DeleteItemResponse {
  ok: true;
  deleted: true;
  id: string;
  version: number;
  head: number;
  updateTime: string | null;
  groups: NotebookGroup[];
  items: ManifestItemSummary[];
}

export interface CreateGroupResponse {
  ok: true;
  head: number;
  updateTime: string | null;
  groups: NotebookGroup[];
  items: ManifestItemSummary[];
  group: NotebookGroup;
}

export interface NecoDriveStatus {
  online: boolean;
  lastSeenAt: string | null;
  diskFreeBytes: number | null;
}

export interface FilesResponse {
  ok: true;
  files: FileManifestItem[];
  usage: BlobUsageInfo;
  necoDrive?: NecoDriveStatus;
  cacheUsageBytes?: number;
}

export interface TransferFilesResponse {
  ok: true;
  transferred: FileManifestItem[];
  skipped: string[];
  usage: BlobUsageInfo;
}

export interface UploadFileResponse {
  ok: true;
  file: FileManifestItem;
  url: string;
  usage: BlobUsageInfo;
}

export interface PatchFileResponse {
  ok: true;
  file: FileManifestItem;
}

export interface DeleteFileResponse {
  ok: true;
  deleted: true;
  id: string;
  usage: BlobUsageInfo;
}

export interface MemoriesResponse {
  ok: true;
  memories: MemoryManifestItem[];
}

export interface MemoryDetailResponse {
  ok: true;
  memory: MemoryItemPayload;
  version: number;
}

export interface DeleteMemoryResponse {
  ok: true;
  deleted: true;
  id: string;
}

export interface MemoryDraft {
  title: string;
  category: string;
  tagsInput: string;
  summary: string;
  pinned: boolean;
  content: string;
}

export interface AssistantMessagesPageInfo {
  hasMore: boolean;
  total: number;
  oldestMessageId: string | null;
  limit: number;
}

export interface AssistantAgentInfo extends AssistantAgentMeta {
  online: boolean;
  runnerLastSeenAt: number | null;
  activeRunsCount: number;
  hasForegroundRun: boolean;
}

export interface AssistantAgentsResponse {
  ok: true;
  defaultAgentId: string;
  updatedAt: string;
  agents: AssistantAgentInfo[];
}

export interface MutateAssistantAgentResponse {
  ok: true;
  agent: AssistantAgentInfo;
  defaultAgentId: string;
  updatedAt: string;
  agents: AssistantAgentInfo[];
}

export interface AssistantStateResponse {
  ok: true;
  agentId?: string;
  session: AssistantSessionDoc;
  messagesPage?: AssistantMessagesPageInfo;
  hasMoreMessages?: boolean;
  totalMessages?: number;
  oldestMessageId?: string | null;
  board: AssistantBoardDoc;
  sysctx?: AssistantBoardDoc;
  secretBoard?: AssistantBoardDoc;
  schedules?: AssistantScheduleItem[];
  schedulesUpdatedAt?: string;
  routes: AssistantRouteInfo[];
  runner: AssistantRunnerStatus;
}

export interface AssistantSchedulesResponse {
  ok: true;
  schedules: AssistantScheduleItem[];
  updatedAt: string;
}

export interface MutateAssistantScheduleResponse {
  ok: true;
  schedule: AssistantScheduleItem;
  schedules: AssistantScheduleItem[];
  updatedAt: string;
}

export interface DeleteAssistantScheduleResponse {
  ok: true;
  deleted: true;
  id: string;
  schedules: AssistantScheduleItem[];
  updatedAt: string;
}

export interface RunAssistantScheduleResponse {
  ok: true;
  runId: string;
  userMessage: AssistantMessage;
  assistantMessage: AssistantMessage;
  schedule: AssistantScheduleItem;
}

export type AssistantSubView = 'chat' | 'schedules';

export interface AssistantMessagesResponse {
  ok: true;
  messages: AssistantMessage[];
  hasMore: boolean;
  total: number;
  oldestMessageId: string | null;
  limit: number;
}

export interface PostAssistantMessageResponse {
  preview?: { token: string; remainingMs: number };
  ok: true;
  runId: string;
  merged?: boolean;
  replacesRunId?: string;
  userMessage: AssistantMessage;
  assistantMessage: AssistantMessage;
}

export interface AssistantBgListResponse {
  ok: true;
  limit: number;
  active: AssistantBackgroundState[];
  recent: AssistantBackgroundState[];
}

export type AssistantBgSteerResponse =
  | { ok: true; status: 'queued'; mode: 'followup' | 'interrupt' }
  | { ok: true; status: 'already_completed'; finalOutput: string; messageId: string | null };

export type AssistantBgCancelResponse =
  | { ok: true; status: 'canceled' }
  | { ok: true; status: 'already_completed'; finalOutput: string; messageId: string | null };

export interface CancelAssistantResponse {
  ok: true;
  runId: string | null;
  status: 'canceling' | 'canceled' | 'idle';
  cancelRequested: boolean;
}

export interface SelectAssistantRouteResponse {
  ok: true;
  selectedRoute: string;
}

export interface CompactAssistantResponse {
  ok: true;
  runId?: string;
  cleared?: boolean;
  session?: AssistantSessionDoc;
}

export interface PutAssistantBoardResponse {
  ok: true;
  scope?: 'normal' | 'secret';
  restoredFrom?: number;
  board: AssistantBoardDoc;
}

export interface PutAssistantSysctxResponse {
  ok: true;
  agentId: string;
  restoredFrom?: number;
  sysctx: AssistantBoardDoc;
}

export type ActiveTab = 'list' | 'view' | 'assistant';
export type ListSection = 'notebook' | 'files' | 'memory';
export type ViewMode = 'item' | 'file' | 'memory';
export type FileListViewMode = 'tree' | 'flat';

export interface ItemHistoryEntry {
  version: number;
  updatedAt: number | string | null;
  writer: WriterInfo | null;
  who: string;
  summary: string;
  deleted: boolean;
  source: 'ledger' | 'vault';
}

export interface ItemHistoryResponse {
  ok: true;
  id: string;
  kind: NotebookKind;
  title: string;
  total: number;
  versions: ItemHistoryEntry[];
}

export interface ItemVersionResponse {
  ok: true;
  id: string;
  kind: NotebookKind;
  version: number;
  updatedAt: number | string | null;
  writer: WriterInfo | null;
  who: string;
  summary: string;
  deleted: boolean;
  source: 'ledger' | 'vault';
  payload: NotebookItemPayload | null;
}

export interface DocDiffLine {
  type: 'context' | 'add' | 'del';
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface DocDiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: DocDiffLine[];
}

export interface DocDiffResult {
  kind: 'doc';
  fromVersion: number;
  toVersion: number;
  identical: boolean;
  stats: { added: number; removed: number };
  hunks: DocDiffHunk[];
  unified: string;
}

export interface TableCellDiff {
  colIndex: number;
  colName: string;
  oldVal: string;
  newVal: string;
}

export type TableDiffChange =
  | { type: 'added'; newRow: number; values: string[] }
  | { type: 'removed'; oldRow: number; values: string[] }
  | {
      type: 'modified';
      oldRow: number;
      newRow: number;
      oldValues: string[];
      newValues: string[];
      cells: TableCellDiff[];
    };

export interface TableDiffResult {
  kind: 'table';
  fromVersion: number;
  toVersion: number;
  identical: boolean;
  colsChanged: boolean;
  oldCols: string[];
  newCols: string[];
  stats: {
    addedRows: number;
    removedRows: number;
    modifiedRows: number;
    changedCells: number;
  };
  changes: TableDiffChange[];
  summaryText: string;
}

export type ItemDiffResult = DocDiffResult | TableDiffResult;

export interface ItemDiffResponse {
  ok: true;
  id: string;
  kind: NotebookKind;
  fromVersion: number;
  toVersion: number;
  diff: ItemDiffResult;
}

export interface RestoreItemResponse {
  ok: true;
  head: number;
  restoredFrom: number;
  item: LoadedItem;
}

export type SecretAccessStatus = 'pending' | 'approved' | 'rejected' | 'revoked';

export interface SecretAccessRecord {
  id: string;
  itemId: string;
  itemTitle: string;
  itemKind: NotebookKind | 'file';
  keyId: string;
  keyName: string;
  status: SecretAccessStatus;
  requestedAt: number;
  updatedAt: number;
  approvedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
  remainingMs: number;
}

export interface SecretAccessResponse {
  ok: true;
  serverNow: number;
  pending: SecretAccessRecord[];
  active: SecretAccessRecord[];
}

export interface SecretAccessActionResponse extends SecretAccessResponse {
  record: SecretAccessRecord;
}
