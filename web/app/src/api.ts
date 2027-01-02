import { DEFAULT_ASSISTANT_AGENT_ID, type NotebookGroup, type NotebookKind, type NotebookItemPayload } from '@visuhive/assistant';
import { Sha256Hasher } from './sha256.ts';
import type {
  AssistantAgentsResponse,
  AssistantBgCancelResponse,
  AssistantBgListResponse,
  AssistantBgSteerResponse,
  AssistantHostKind,
  AssistantMessagesResponse,
  AssistantMessage,
  AssistantScheduleStatus,
  AssistantScheduleTriggerType,
  AssistantSchedulesResponse,
  AssistantStateResponse,
  BootstrapResponse,
  CancelAssistantResponse,
  CompactAssistantResponse,
  CreateGroupResponse,
  DeleteAssistantScheduleResponse,
  DeleteFileResponse,
  DeleteItemResponse,
  DeleteMemoryResponse,
  FileAccess,
  FileBackend,
  FilesResponse,
  ItemDiffResponse,
  ItemHistoryResponse,
  ItemResponse,
  ItemVersionResponse,
  ManifestResponse,
  MemoriesResponse,
  MemoryDetailResponse,
  MutateAssistantAgentResponse,
  MutateAssistantScheduleResponse,
  PatchFileResponse,
  PatchItemMetaResponse,
  PostAssistantMessageResponse,
  PutAssistantBoardResponse,
  PutAssistantSysctxResponse,
  RestoreItemResponse,
  RunAssistantScheduleResponse,
  SecretAccessActionResponse,
  SecretAccessResponse,
  SelectAssistantRouteResponse,
  TransferFilesResponse,
  UploadFileResponse,
} from './types.ts';

export { Sha256Hasher };

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly currentVersion?: number;

  constructor(status: number, code: string, message: string, currentVersion?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.currentVersion = currentVersion;
  }
}

export class NotLoggedInError extends ApiError {
  constructor(message = '请先登录。') {
    super(401, 'not-logged-in', message);
    this.name = 'NotLoggedInError';
  }
}

export function redirectToLogin(): void {
  const next = `${window.location.pathname}${window.location.search}`;
  window.location.replace(`/login?next=${encodeURIComponent(next)}`);
}

async function requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      credentials: 'same-origin',
      ...init,
      headers: {
        accept: 'application/json',
        ...(init.headers || {}),
      },
    });
  } catch {
    throw new ApiError(0, 'network', '网络连接失败，请检查网络后重试。');
  }

  let data: Record<string, unknown> = {};
  try {
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    data = {};
  }

  if (res.status === 401 && (data.code === 'not-logged-in' || !data.code)) {
    redirectToLogin();
    throw new NotLoggedInError(String(data.message || '请先登录。'));
  }

  if (!res.ok || data.ok === false) {
    const code = String(data.code || `http-${res.status}`);
    const message = String(data.message || `请求失败（${res.status}）`);
    const currentVersion = typeof data.currentVersion === 'number' ? data.currentVersion : undefined;
    throw new ApiError(res.status, code, message, currentVersion);
  }

  return data as unknown as T;
}

export function fetchBootstrap(): Promise<BootstrapResponse> {
  return requestJson<BootstrapResponse>('/api/ai-desk/bootstrap');
}

export function fetchManifest(ifHead?: number): Promise<ManifestResponse> {
  const qs = typeof ifHead === 'number' ? `?ifHead=${encodeURIComponent(String(ifHead))}` : '';
  return requestJson<ManifestResponse>(`/api/ai-desk/manifest${qs}`);
}

export function fetchItem(id: string): Promise<ItemResponse> {
  return requestJson<ItemResponse>(`/api/ai-desk/items/${encodeURIComponent(id)}`);
}

export function saveItem(
  id: string,
  params: { baseVersion: number; payload: NotebookItemPayload; summary?: string; csrfToken: string },
): Promise<ItemResponse> {
  return requestJson<ItemResponse>(`/api/ai-desk/items/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify({
      baseVersion: params.baseVersion,
      payload: params.payload,
      ...(params.summary ? { summary: params.summary } : {}),
    }),
  });
}

export function fetchItemHistory(id: string, limit = 100): Promise<ItemHistoryResponse> {
  const qs = `?limit=${encodeURIComponent(String(limit))}`;
  return requestJson<ItemHistoryResponse>(`/api/ai-desk/items/${encodeURIComponent(id)}/history${qs}`);
}

export function fetchItemVersion(id: string, version: number): Promise<ItemVersionResponse> {
  return requestJson<ItemVersionResponse>(
    `/api/ai-desk/items/${encodeURIComponent(id)}/versions/${encodeURIComponent(String(version))}`,
  );
}

export function fetchItemDiff(
  id: string,
  params: { from: number; to?: number; context?: number },
): Promise<ItemDiffResponse> {
  const qs = new URLSearchParams({ from: String(params.from) });
  if (params.to !== undefined) qs.set('to', String(params.to));
  if (params.context !== undefined) qs.set('context', String(params.context));
  return requestJson<ItemDiffResponse>(
    `/api/ai-desk/items/${encodeURIComponent(id)}/diff?${qs.toString()}`,
  );
}

export function restoreItemVersion(
  id: string,
  params: { targetVersion: number; baseVersion?: number; summary?: string; csrfToken: string },
): Promise<RestoreItemResponse> {
  return requestJson<RestoreItemResponse>(`/api/ai-desk/items/${encodeURIComponent(id)}/restore`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify({
      targetVersion: params.targetVersion,
      ...(params.baseVersion !== undefined ? { baseVersion: params.baseVersion } : {}),
      ...(params.summary ? { summary: params.summary } : {}),
    }),
  });
}

export function patchItemMeta(
  id: string,
  params: { archived?: boolean; group?: string; title?: string; csrfToken: string },
): Promise<PatchItemMetaResponse> {
  const body: Record<string, unknown> = {};
  if (params.archived !== undefined) body.archived = params.archived;
  if (params.group !== undefined) body.group = params.group;
  if (params.title !== undefined) body.title = params.title;
  return requestJson<PatchItemMetaResponse>(`/api/ai-desk/items/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify(body),
  });
}

export function deleteItem(
  id: string,
  params: { csrfToken: string },
): Promise<DeleteItemResponse> {
  return requestJson<DeleteItemResponse>(`/api/ai-desk/items/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: {
      'x-csrf-token': params.csrfToken,
    },
  });
}

export function createNotebookItem(kind: NotebookKind, group: string, title: string, csrfToken: string) {
  return requestJson<ItemResponse & Pick<BootstrapResponse, 'items' | 'groups'>>('/api/ai-desk/items', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
    body: JSON.stringify({ kind, group, title }),
  });
}

export function saveNotebookGroup(params: {
  title: string;
  previous?: NotebookGroup;
  csrfToken: string;
}): Promise<CreateGroupResponse> {
  const { previous, title, csrfToken } = params;
  return requestJson<CreateGroupResponse>('/api/ai-desk/groups', {
    method: previous ? 'PATCH' : 'POST',
    headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
    body: JSON.stringify(previous ? { id: previous.id, previousTitle: previous.title, title } : { title }),
  });
}

export function fetchFiles(): Promise<FilesResponse> {
  return requestJson<FilesResponse>('/api/ai-desk/files');
}

export function patchFile(
  id: string,
  params: {
    title?: string;
    group?: string;
    summary?: string;
    protected?: boolean;
    access?: FileAccess;
    csrfToken: string;
  },
): Promise<PatchFileResponse> {
  const body: Record<string, string | boolean> = {};
  if (params.title !== undefined) body.title = params.title;
  if (params.group !== undefined) body.group = params.group;
  if (params.summary !== undefined) body.summary = params.summary;
  if (params.protected !== undefined) body.protected = params.protected;
  if (params.access !== undefined) body.access = params.access;
  return requestJson<PatchFileResponse>(`/api/ai-desk/files/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify(body),
  });
}

export function transferFiles(
  ids: string[],
  targetBackend: FileBackend,
  params: { csrfToken: string },
): Promise<TransferFilesResponse> {
  return requestJson<TransferFilesResponse>('/api/ai-desk/files/transfer', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify({ ids, targetBackend }),
  });
}

export function deleteFile(
  id: string,
  params: { csrfToken: string },
): Promise<DeleteFileResponse> {
  return requestJson<DeleteFileResponse>(`/api/ai-desk/files/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: {
      'x-csrf-token': params.csrfToken,
    },
  });
}

/** 单个云盘文件上限（与服务端 `MAX_FILE_BYTES` 对齐）。 */
export const MAX_UPLOAD_FILE_BYTES = 512 * 1024 * 1024;
/** 默认分块明文字节数；实际以服务端 `init` 返回的 `chunkPlainBytes` 为准。 */
export const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;

export interface UploadProgressInfo {
  loadedBytes: number;
  totalBytes: number;
  percent: number;
}

interface UploadInitResponse {
  ok: true;
  uploadId: string;
  blobId: string;
  chunkCount: number;
  chunkPlainBytes: number;
}

function abortError(): ApiError {
  return new ApiError(0, 'aborted', '已取消上传。');
}

/**
 * 浏览器同域 4 MiB 分块加密上传：每次只 `slice` 一块并增量计算 SHA-256，
 * 不会一次性把整个文件读入内存。中途取消或任一分块失败都会尽力回收服务端 `.part`。
 */
export async function uploadFileInChunks(params: {
  file: File;
  csrfToken: string;
  replaceId?: string;
  group?: string;
  title?: string;
  summary?: string;
  signal?: AbortSignal;
  onProgress?: (info: UploadProgressInfo) => void;
}): Promise<UploadFileResponse> {
  const { file, csrfToken, signal } = params;
  if (file.size > MAX_UPLOAD_FILE_BYTES) {
    throw new ApiError(413, 'blob-too-large', '文件大小不能超过 512 MB');
  }
  if (signal?.aborted) throw abortError();

  const fileName = (file.name || 'upload.bin').replace(/[\r\n\0]/g, '').trim().slice(0, 260) || 'upload.bin';
  const mimeType = /^[A-Za-z0-9][\w.+-]*\/[A-Za-z0-9][\w.+-]*$/.test(file.type) ? file.type : undefined;
  const authHeaders = { 'x-csrf-token': csrfToken };

  const init = await requestJson<UploadInitResponse>('/api/ai-desk/files/uploads/init', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders },
    body: JSON.stringify({
      fileName,
      ...(mimeType ? { mimeType } : {}),
      size: file.size,
      ...(params.replaceId ? { replaceId: params.replaceId } : {}),
    }),
    ...(signal ? { signal } : {}),
  });

  const abortRemote = () => {
    void fetch(`/api/ai-desk/files/uploads/${encodeURIComponent(init.uploadId)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: authHeaders,
    }).catch(() => {});
  };

  try {
    const chunkBytes = Number.isSafeInteger(init.chunkPlainBytes) && init.chunkPlainBytes > 0
      ? init.chunkPlainBytes
      : UPLOAD_CHUNK_BYTES;
    const hasher = new Sha256Hasher();
    const report = (loadedBytes: number) => {
      params.onProgress?.({
        loadedBytes,
        totalBytes: file.size,
        percent: file.size === 0 ? 100 : Math.min(100, Math.floor((loadedBytes / file.size) * 100)),
      });
    };
    report(0);

    for (let index = 0; index < init.chunkCount; index++) {
      if (signal?.aborted) throw abortError();
      const start = index * chunkBytes;
      const end = Math.min(file.size, start + chunkBytes);
      const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
      hasher.update(bytes);
      const isLast = index === init.chunkCount - 1;
      await requestJson<{ ok: true }>(
        `/api/ai-desk/files/uploads/${encodeURIComponent(init.uploadId)}/chunk/${index}?blobId=${encodeURIComponent(init.blobId)}&isLast=${isLast ? 1 : 0}`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream', ...authHeaders },
          body: bytes,
          ...(signal ? { signal } : {}),
        },
      );
      report(end);
    }

    if (signal?.aborted) throw abortError();
    return await requestJson<UploadFileResponse>('/api/ai-desk/files/uploads/complete', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        uploadId: init.uploadId,
        blobId: init.blobId,
        fileName,
        size: file.size,
        sha256: hasher.digestHex(),
        ...(params.replaceId ? { replaceId: params.replaceId } : {}),
        ...(mimeType ? { mimeType } : {}),
        ...(params.group ? { group: params.group } : {}),
        ...(params.title ? { title: params.title } : {}),
        ...(params.summary ? { summary: params.summary } : {}),
      }),
    });
  } catch (err) {
    abortRemote();
    if (signal?.aborted) throw abortError();
    throw err;
  }
}

export function fetchMemories(): Promise<MemoriesResponse> {
  return requestJson<MemoriesResponse>('/api/ai-desk/memories');
}

export function fetchMemory(id: string): Promise<MemoryDetailResponse> {
  return requestJson<MemoryDetailResponse>(`/api/ai-desk/memories/${encodeURIComponent(id)}`);
}

export function createMemory(params: {
  title: string;
  content: string;
  category?: string;
  tags?: string[];
  summary?: string;
  pinned?: boolean;
  csrfToken: string;
}): Promise<MemoryDetailResponse> {
  return requestJson<MemoryDetailResponse>('/api/ai-desk/memories', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify({
      title: params.title,
      content: params.content,
      category: params.category,
      tags: params.tags,
      summary: params.summary,
      pinned: params.pinned,
    }),
  });
}

export function updateMemory(
  id: string,
  params: {
    baseVersion: number;
    title?: string;
    content?: string;
    category?: string;
    tags?: string[];
    summary?: string;
    pinned?: boolean;
    csrfToken: string;
  },
): Promise<MemoryDetailResponse> {
  const body: Record<string, unknown> = {
    baseVersion: params.baseVersion,
  };
  if (params.title !== undefined) body.title = params.title;
  if (params.content !== undefined) body.content = params.content;
  if (params.category !== undefined) body.category = params.category;
  if (params.tags !== undefined) body.tags = params.tags;
  if (params.summary !== undefined) body.summary = params.summary;
  if (params.pinned !== undefined) body.pinned = params.pinned;
  return requestJson<MemoryDetailResponse>(`/api/ai-desk/memories/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify(body),
  });
}

export function deleteMemory(
  id: string,
  params: { csrfToken: string },
): Promise<DeleteMemoryResponse> {
  return requestJson<DeleteMemoryResponse>(`/api/ai-desk/memories/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: {
      'x-csrf-token': params.csrfToken,
    },
  });
}

function withAgentQuery(qs: URLSearchParams, agentId?: string): string {
  const clean = agentId?.trim();
  if (clean && clean !== DEFAULT_ASSISTANT_AGENT_ID) qs.set('agentId', clean);
  const text = qs.toString();
  return text ? `?${text}` : '';
}

export function fetchAssistantAgents(): Promise<AssistantAgentsResponse> {
  return requestJson<AssistantAgentsResponse>('/api/ai-desk/assistant/agents');
}

export function createAssistantAgent(params: {
  agentId?: string;
  title: string;
  hostKind?: AssistantHostKind;
  deviceSlug?: string;
  csrfToken: string;
}): Promise<MutateAssistantAgentResponse> {
  const body: Record<string, unknown> = { title: params.title };
  if (params.agentId?.trim()) body.agentId = params.agentId.trim();
  if (params.hostKind) body.hostKind = params.hostKind;
  if (params.deviceSlug?.trim()) body.deviceSlug = params.deviceSlug.trim();
  return requestJson<MutateAssistantAgentResponse>('/api/ai-desk/assistant/agents', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify(body),
  });
}

export function updateAssistantAgent(
  agentId: string,
  params: {
    title?: string;
    hostKind?: AssistantHostKind;
    deviceSlug?: string | null;
    setDefault?: boolean;
    csrfToken: string;
  },
): Promise<MutateAssistantAgentResponse> {
  const body: Record<string, unknown> = {};
  if (params.title !== undefined) body.title = params.title;
  if (params.hostKind !== undefined) body.hostKind = params.hostKind;
  if (params.deviceSlug !== undefined) body.deviceSlug = params.deviceSlug;
  if (params.setDefault !== undefined) body.setDefault = params.setDefault;
  return requestJson<MutateAssistantAgentResponse>(
    `/api/ai-desk/assistant/agents/${encodeURIComponent(agentId)}`,
    {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': params.csrfToken,
      },
      body: JSON.stringify(body),
    },
  );
}

export function fetchAssistantState(params?: {
  agentId?: string;
  includeSecret?: boolean;
  limit?: number;
}): Promise<AssistantStateResponse> {
  const qs = new URLSearchParams();
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  if (params?.includeSecret) qs.set('includeSecret', '1');
  return requestJson<AssistantStateResponse>(`/api/ai-desk/assistant/state${withAgentQuery(qs, params?.agentId)}`);
}

export function fetchAssistantMessages(params?: {
  agentId?: string;
  includeSecret?: boolean;
  before?: string;
  limit?: number;
}): Promise<AssistantMessagesResponse> {
  const qs = new URLSearchParams();
  if (params?.before) qs.set('before', params.before);
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  if (params?.includeSecret) qs.set('includeSecret', '1');
  return requestJson<AssistantMessagesResponse>(`/api/ai-desk/assistant/messages${withAgentQuery(qs, params?.agentId)}`);
}

export function setAssistantSecret(csrfToken: string, params: {
  agentId?: string;
  previewToken?: string; runId?: string; messageIds?: string[]; secret: boolean; regenerate?: boolean; includeSecret: boolean;
}) {
  return requestJson<{ messages: AssistantMessage[] }>('/api/ai-desk/assistant/messages/secret', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
    body: JSON.stringify(params),
  });
}

export function readTurnPreview(
  csrfToken: string,
  token: string,
  options: { agentId?: string; signal?: AbortSignal; hide?: boolean },
) {
  return requestJson<Pick<AssistantMessage, 'runId' | 'id' | 'route' | 'routeLabel' | 'routeSource' | 'routeLabelOnly' | 'routeUnknown' | 'status' | 'content'> & { remainingMs: number }>(
    '/api/ai-desk/assistant/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
      signal: options.signal, keepalive: options.hide, cache: 'no-store',
      body: JSON.stringify({
        token,
        hide: options.hide,
        ...(options.agentId ? { agentId: options.agentId } : {}),
      }),
    });
}

export function postAssistantMessage(params: {
  agentId?: string;
  oneShot?: boolean;
  secret?: boolean;
  content: string;
  route?: string;
  forceNewSession?: boolean;
  attachments?: Array<{ fileId: string }>;
  csrfToken: string;
}): Promise<PostAssistantMessageResponse> {
  const body: Record<string, unknown> = { content: params.content };
  if (params.agentId) body.agentId = params.agentId;
  if (params.attachments && params.attachments.length > 0) {
    body.attachments = params.attachments.map((a) => ({ fileId: a.fileId }));
  }
  if (params.route) body.route = params.route;
  if (params.forceNewSession) body.forceNewSession = true;
  if (params.secret) body.secret = true;
  if (params.oneShot) body.oneShot = true;
  const qs = new URLSearchParams();
  if (params.secret && !params.oneShot) qs.set('includeSecret', '1');
  return requestJson<PostAssistantMessageResponse>(`/api/ai-desk/assistant/messages${withAgentQuery(qs, params.agentId)}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify(body),
  });
}

export function cancelAssistantRun(params: {
  agentId?: string;
  runId?: string;
  csrfToken: string;
}): Promise<CancelAssistantResponse> {
  const body: Record<string, unknown> = {};
  if (params.runId) body.runId = params.runId;
  if (params.agentId) body.agentId = params.agentId;
  return requestJson<CancelAssistantResponse>('/api/ai-desk/assistant/cancel', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify(body),
  });
}

export function listAssistantBackgrounds(params: {
  agentId?: string;
  csrfToken: string;
}): Promise<AssistantBgListResponse> {
  return requestJson<AssistantBgListResponse>('/api/ai-desk/assistant/bg_list', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify(params.agentId ? { agentId: params.agentId } : {}),
  });
}

export function steerAssistantBackground(params: {
  agentId?: string;
  bgId: string;
  message: string;
  mode: 'followup' | 'interrupt';
  csrfToken: string;
}): Promise<AssistantBgSteerResponse> {
  return requestJson<AssistantBgSteerResponse>('/api/ai-desk/assistant/bg_steer', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify({
      ...(params.agentId ? { agentId: params.agentId } : {}),
      bgId: params.bgId,
      message: params.message,
      mode: params.mode,
    }),
  });
}

export function cancelAssistantBackground(params: {
  agentId?: string;
  bgId: string;
  reason?: string;
  csrfToken: string;
}): Promise<AssistantBgCancelResponse> {
  return requestJson<AssistantBgCancelResponse>('/api/ai-desk/assistant/bg_cancel', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify({
      ...(params.agentId ? { agentId: params.agentId } : {}),
      bgId: params.bgId,
      ...(params.reason ? { reason: params.reason } : {}),
    }),
  });
}

export function selectAssistantRoute(params: {
  agentId?: string;
  route: string;
  csrfToken: string;
}): Promise<SelectAssistantRouteResponse> {
  return requestJson<SelectAssistantRouteResponse>('/api/ai-desk/assistant/route', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify({
      ...(params.agentId ? { agentId: params.agentId } : {}),
      route: params.route,
    }),
  });
}

export function compactAssistantSession(params: {
  agentId?: string;
  clearMessages?: boolean;
  csrfToken: string;
}): Promise<CompactAssistantResponse> {
  return requestJson<CompactAssistantResponse>('/api/ai-desk/assistant/compact', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify({
      ...(params.agentId ? { agentId: params.agentId } : {}),
      clearMessages: Boolean(params.clearMessages),
    }),
  });
}

export function saveAssistantBoard(params: {
  agentId?: string;
  ifVersion?: number;
  content: string;
  summary?: string;
  scope?: 'normal' | 'secret';
  includeSecret?: boolean;
  csrfToken: string;
}): Promise<PutAssistantBoardResponse> {
  const isSecret = params.scope === 'secret';
  const qs = new URLSearchParams();
  if (isSecret) qs.set('scope', 'secret');
  if (isSecret && params.includeSecret) qs.set('includeSecret', '1');
  return requestJson<PutAssistantBoardResponse>(`/api/ai-desk/assistant/board${withAgentQuery(qs, params.agentId)}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify({
      ...(params.agentId ? { agentId: params.agentId } : {}),
      content: params.content,
      ifVersion: params.ifVersion,
      ...(params.summary ? { summary: params.summary } : {}),
      scope: isSecret ? 'secret' : 'normal',
      ...(isSecret && params.includeSecret ? { includeSecret: true } : {}),
    }),
  });
}

export function fetchAssistantBoardHistory(params: {
  agentId?: string;
  scope?: 'normal' | 'secret';
  includeSecret?: boolean;
}): Promise<ItemHistoryResponse> {
  const isSecret = params.scope === 'secret';
  const qs = new URLSearchParams();
  if (isSecret) qs.set('scope', 'secret');
  if (isSecret && params.includeSecret) qs.set('includeSecret', '1');
  return requestJson<ItemHistoryResponse>(`/api/ai-desk/assistant/board/history${withAgentQuery(qs, params.agentId)}`);
}

export function fetchAssistantBoardVersion(params: {
  agentId?: string;
  version: number;
  scope?: 'normal' | 'secret';
  includeSecret?: boolean;
}): Promise<ItemVersionResponse> {
  const isSecret = params.scope === 'secret';
  const qs = new URLSearchParams();
  if (isSecret) qs.set('scope', 'secret');
  if (isSecret && params.includeSecret) qs.set('includeSecret', '1');
  return requestJson<ItemVersionResponse>(
    `/api/ai-desk/assistant/board/versions/${encodeURIComponent(String(params.version))}${withAgentQuery(qs, params.agentId)}`,
  );
}

export function fetchAssistantBoardDiff(params: {
  agentId?: string;
  from: number;
  to?: number;
  context?: number;
  scope?: 'normal' | 'secret';
  includeSecret?: boolean;
}): Promise<ItemDiffResponse> {
  const isSecret = params.scope === 'secret';
  const qs = new URLSearchParams({ from: String(params.from) });
  if (params.to !== undefined) qs.set('to', String(params.to));
  if (params.context !== undefined) qs.set('context', String(params.context));
  if (isSecret) qs.set('scope', 'secret');
  if (isSecret && params.includeSecret) qs.set('includeSecret', '1');
  return requestJson<ItemDiffResponse>(`/api/ai-desk/assistant/board/diff${withAgentQuery(qs, params.agentId)}`);
}

export function restoreAssistantBoard(params: {
  agentId?: string;
  version: number;
  ifVersion?: number;
  summary?: string;
  scope?: 'normal' | 'secret';
  includeSecret?: boolean;
  csrfToken: string;
}): Promise<PutAssistantBoardResponse> {
  const isSecret = params.scope === 'secret';
  const qs = new URLSearchParams();
  if (isSecret) qs.set('scope', 'secret');
  if (isSecret && params.includeSecret) qs.set('includeSecret', '1');
  return requestJson<PutAssistantBoardResponse>(`/api/ai-desk/assistant/board/restore${withAgentQuery(qs, params.agentId)}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify({
      ...(params.agentId ? { agentId: params.agentId } : {}),
      version: params.version,
      ...(params.ifVersion !== undefined ? { ifVersion: params.ifVersion } : {}),
      ...(params.summary ? { summary: params.summary } : {}),
      scope: isSecret ? 'secret' : 'normal',
      ...(isSecret && params.includeSecret ? { includeSecret: true } : {}),
    }),
  });
}

export function saveAssistantSysctx(params: {
  agentId?: string;
  ifVersion?: number;
  content: string;
  summary?: string;
  csrfToken: string;
}): Promise<PutAssistantSysctxResponse> {
  const qs = new URLSearchParams();
  return requestJson<PutAssistantSysctxResponse>(`/api/ai-desk/assistant/sysctx${withAgentQuery(qs, params.agentId)}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify({
      ...(params.agentId ? { agentId: params.agentId } : {}),
      content: params.content,
      ifVersion: params.ifVersion,
      ...(params.summary ? { summary: params.summary } : {}),
    }),
  });
}

export function fetchAssistantSysctxHistory(params: {
  agentId?: string;
}): Promise<ItemHistoryResponse> {
  return requestJson<ItemHistoryResponse>(`/api/ai-desk/assistant/sysctx/history${withAgentQuery(new URLSearchParams(), params.agentId)}`);
}

export function fetchAssistantSysctxVersion(params: {
  agentId?: string;
  version: number;
}): Promise<ItemVersionResponse> {
  return requestJson<ItemVersionResponse>(
    `/api/ai-desk/assistant/sysctx/versions/${encodeURIComponent(String(params.version))}${withAgentQuery(new URLSearchParams(), params.agentId)}`,
  );
}

export function fetchAssistantSysctxDiff(params: {
  agentId?: string;
  from: number;
  to?: number;
  context?: number;
}): Promise<ItemDiffResponse> {
  const qs = new URLSearchParams({ from: String(params.from) });
  if (params.to !== undefined) qs.set('to', String(params.to));
  if (params.context !== undefined) qs.set('context', String(params.context));
  return requestJson<ItemDiffResponse>(`/api/ai-desk/assistant/sysctx/diff${withAgentQuery(qs, params.agentId)}`);
}

export function restoreAssistantSysctx(params: {
  agentId?: string;
  version: number;
  ifVersion?: number;
  summary?: string;
  csrfToken: string;
}): Promise<PutAssistantSysctxResponse> {
  return requestJson<PutAssistantSysctxResponse>(`/api/ai-desk/assistant/sysctx/restore${withAgentQuery(new URLSearchParams(), params.agentId)}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify({
      ...(params.agentId ? { agentId: params.agentId } : {}),
      version: params.version,
      ...(params.ifVersion !== undefined ? { ifVersion: params.ifVersion } : {}),
      ...(params.summary ? { summary: params.summary } : {}),
    }),
  });
}

export function fetchAssistantSchedules(params?: { agentId?: string }): Promise<AssistantSchedulesResponse> {
  return requestJson<AssistantSchedulesResponse>(`/api/ai-desk/assistant/schedules${withAgentQuery(new URLSearchParams(), params?.agentId)}`);
}

export function createAssistantSchedule(params: {
  agentId?: string;
  title: string;
  triggerType: AssistantScheduleTriggerType;
  at?: string | null;
  cron?: string | null;
  intervalMinutes?: number | null;
  tz?: string;
  prompt: string;
  route?: string | null;
  csrfToken: string;
}): Promise<MutateAssistantScheduleResponse> {
  return requestJson<MutateAssistantScheduleResponse>(`/api/ai-desk/assistant/schedules${withAgentQuery(new URLSearchParams(), params.agentId)}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': params.csrfToken,
    },
    body: JSON.stringify({
      ...(params.agentId ? { agentId: params.agentId } : {}),
      title: params.title,
      triggerType: params.triggerType,
      at: params.at ?? null,
      cron: params.cron ?? null,
      intervalMinutes: params.intervalMinutes ?? null,
      tz: params.tz,
      prompt: params.prompt,
      route: params.route ?? null,
    }),
  });
}

export function updateAssistantSchedule(
  id: string,
  params: {
    agentId?: string;
    title?: string;
    triggerType?: AssistantScheduleTriggerType;
    at?: string | null;
    cron?: string | null;
    intervalMinutes?: number | null;
    tz?: string;
    prompt?: string;
    route?: string | null;
    status?: AssistantScheduleStatus;
    csrfToken: string;
  },
): Promise<MutateAssistantScheduleResponse> {
  const body: Record<string, unknown> = {};
  if (params.agentId) body.agentId = params.agentId;
  if (params.title !== undefined) body.title = params.title;
  if (params.triggerType !== undefined) body.triggerType = params.triggerType;
  if (params.at !== undefined) body.at = params.at;
  if (params.cron !== undefined) body.cron = params.cron;
  if (params.intervalMinutes !== undefined) body.intervalMinutes = params.intervalMinutes;
  if (params.tz !== undefined) body.tz = params.tz;
  if (params.prompt !== undefined) body.prompt = params.prompt;
  if (params.route !== undefined) body.route = params.route;
  if (params.status !== undefined) body.status = params.status;
  return requestJson<MutateAssistantScheduleResponse>(
    `/api/ai-desk/assistant/schedules/${encodeURIComponent(id)}${withAgentQuery(new URLSearchParams(), params.agentId)}`,
    {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': params.csrfToken,
      },
      body: JSON.stringify(body),
    },
  );
}

export function deleteAssistantSchedule(
  id: string,
  params: { agentId?: string; csrfToken: string },
): Promise<DeleteAssistantScheduleResponse> {
  return requestJson<DeleteAssistantScheduleResponse>(
    `/api/ai-desk/assistant/schedules/${encodeURIComponent(id)}${withAgentQuery(new URLSearchParams(), params.agentId)}`,
    {
      method: 'DELETE',
      headers: {
        'x-csrf-token': params.csrfToken,
      },
    },
  );
}

export function runAssistantScheduleNow(
  id: string,
  params: { agentId?: string; csrfToken: string },
): Promise<RunAssistantScheduleResponse> {
  return requestJson<RunAssistantScheduleResponse>(
    `/api/ai-desk/assistant/schedules/${encodeURIComponent(id)}/run${withAgentQuery(new URLSearchParams(), params.agentId)}`,
    {
      method: 'POST',
      headers: {
        'x-csrf-token': params.csrfToken,
      },
    },
  );
}

export function buildFileContentUrl(
  id: string,
  opts: { disposition?: 'inline' | 'attachment'; preview?: boolean; includeSecret?: boolean } = {},
): string {
  const params = new URLSearchParams();
  if (opts.disposition) params.set('disposition', opts.disposition);
  if (opts.preview) params.set('preview', '1');
  if (opts.includeSecret) params.set('includeSecret', '1');
  const qs = params.toString();
  return `/api/ai-desk/files/${encodeURIComponent(id)}/content${qs ? `?${qs}` : ''}`;
}

export function formatFileSize(bytes: number | null | undefined): string {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n < 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = n / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  const digits = val >= 100 ? 1 : (val >= 10 ? 1 : 2);
  return `${val.toFixed(digits)} ${units[idx]}`;
}

export function formatUpdatedAt(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '';
  let date: Date;
  if (typeof value === 'number') {
    const ms = value < 1e12 ? value * 1000 : value;
    date = new Date(ms);
  } else {
    const num = Number(value);
    if (Number.isFinite(num) && /^\d+$/.test(value.trim())) {
      date = new Date(num < 1e12 ? num * 1000 : num);
    } else {
      date = new Date(value.replace(' ', 'T'));
    }
  }
  if (Number.isNaN(date.getTime())) {
    return typeof value === 'string' ? value : '';
  }

  const now = new Date();
  const diffSec = Math.floor((now.getTime() - date.getTime()) / 1000);
  if (diffSec >= 0 && diffSec < 60) return '刚刚';
  if (diffSec >= 60 && diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;

  const pad = (n: number) => String(n).padStart(2, '0');
  const sameYear = date.getFullYear() === now.getFullYear();
  const sameDay = sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) {
    return `今天 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  if (sameYear) {
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatWriter(writer: { name?: string } | string | null | undefined): string {
  if (!writer) return '';
  if (typeof writer === 'string') return writer;
  return writer.name ? String(writer.name) : '';
}

export function fetchSecretAccess(): Promise<SecretAccessResponse> {
  return requestJson<SecretAccessResponse>('/api/ai-desk/secret-access');
}

export function approveSecretAccess(
  id: string,
  params: { csrfToken: string },
): Promise<SecretAccessActionResponse> {
  return requestJson<SecretAccessActionResponse>(
    `/api/ai-desk/secret-access/${encodeURIComponent(id)}/approve`,
    {
      method: 'POST',
      headers: {
        'x-csrf-token': params.csrfToken,
      },
    },
  );
}

export function rejectSecretAccess(
  id: string,
  params: { csrfToken: string },
): Promise<SecretAccessActionResponse> {
  return requestJson<SecretAccessActionResponse>(
    `/api/ai-desk/secret-access/${encodeURIComponent(id)}/reject`,
    {
      method: 'POST',
      headers: {
        'x-csrf-token': params.csrfToken,
      },
    },
  );
}

export function revokeSecretAccess(
  id: string,
  params: { csrfToken: string },
): Promise<SecretAccessActionResponse> {
  return requestJson<SecretAccessActionResponse>(
    `/api/ai-desk/secret-access/${encodeURIComponent(id)}/revoke`,
    {
      method: 'POST',
      headers: {
        'x-csrf-token': params.csrfToken,
      },
    },
  );
}
