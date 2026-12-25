import type {
  BlobUsageInfo,
  FileManifestItem,
  MemoryItemPayload,
  MemoryManifestItem,
  NotebookAccess,
  NotebookGroup,
  NotebookItemPayload,
  NotebookKind,
} from '@visuhive/assistant';

export type { BlobUsageInfo, FileManifestItem, MemoryItemPayload, MemoryManifestItem };

export interface AccountInfo {
  id: string;
  name: string;
}

export interface WriterInfo {
  kind?: string;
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

export interface FilesResponse {
  ok: true;
  files: FileManifestItem[];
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

export type ActiveTab = 'list' | 'view';
export type ListSection = 'notebook' | 'files' | 'memory';
export type ViewMode = 'item' | 'file' | 'memory';
