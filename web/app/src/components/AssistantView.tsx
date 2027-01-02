import { Fragment } from 'react';
import { Action, DeskHeader, Icon, Menu } from './Desk.tsx';
import { RoutePickers, Source, selectable } from './RoutePickers.tsx';
import { useTurnPreview } from '../useTurnPreview.ts';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  ASSISTANT_CHAT_UPLOAD_GROUP,
  DEFAULT_ASSISTANT_AGENT_ID,
  DEFAULT_ASSISTANT_ROUTE,
  MAX_ASSISTANT_AGENT_TITLE_CHARS,
  MAX_ASSISTANT_ATTACHMENTS,
  DEFAULT_ASSISTANT_ROUTES,
  MAX_ASSISTANT_SHAREBOARD_CHARS,
  MAX_ASSISTANT_SYSCTX_CHARS,
  MAX_ASSISTANT_MESSAGE_CHARS,
  getAssistantRouteLabel,
  matchSavedAssistantRoute,
  projectAssistantMessages,
} from '@visuhive/assistant';
import {
  ApiError,
  redirectToLogin,
  NotLoggedInError,
  buildFileContentUrl,
  cancelAssistantBackground,
  cancelAssistantRun,
  compactAssistantSession,
  createAssistantAgent,
  fetchAssistantAgents,
  fetchAssistantBoardDiff,
  fetchAssistantBoardHistory,
  fetchAssistantBoardVersion,
  fetchAssistantMessages,
  fetchAssistantSchedules,
  fetchAssistantState,
  fetchAssistantSysctxDiff,
  fetchAssistantSysctxHistory,
  fetchAssistantSysctxVersion,
  formatFileSize,
  formatUpdatedAt,
  listAssistantBackgrounds,
  postAssistantMessage,
  restoreAssistantBoard,
  restoreAssistantSysctx,
  setAssistantSecret,
  saveAssistantBoard,
  saveAssistantSysctx,
  selectAssistantRoute,
  steerAssistantBackground,
} from '../api.ts';
import { useUploadQueue, type UploadTask } from '../useUploadQueue.ts';
import type {
  AccountInfo,
  AssistantAgentInfo,
  AssistantAttachment,
  AssistantBackgroundState,
  AssistantBoardDoc,
  AssistantHostKind,
  AssistantMessage,
  AssistantMessagesPageInfo,
  AssistantMessagesResponse,
  AssistantRouteInfo,
  AssistantRunnerStatus,
  AssistantScheduleItem,
  AssistantSessionDoc,
  AssistantSubView,
  FileManifestItem,
} from '../types.ts';
import { BackgroundDrawer } from './BackgroundDrawer.tsx';
import { HistoryDrawer, type HistoryDrawerAdapter } from './HistoryDrawer.tsx';
import { MarkdownViewer } from './MarkdownViewer.tsx';
import { SchedulesView } from './SchedulesView.tsx';

interface AssistantViewProps {
  inputText: string;
  setInputText: React.Dispatch<React.SetStateAction<string>>;
  uploadQueue: ReturnType<typeof useUploadQueue>;
  detailMode?: boolean;
  account: AccountInfo | null;
  csrfToken: string;
  statusMessage: string | null;
  subView: AssistantSubView;
  onChangeSubView: (subView: AssistantSubView) => void;
  onFlashStatus: (msg: string) => void;
  /** 聊天上传完成后同步主列表的文件清单与配额，保证切回「文件」页立刻可见。 */
  onFilesChanged: () => void;
  /** 在文件详情页预览指定文件。 */
  onOpenFileById: (fileId: string) => void;
}

const INLINE_IMAGE_MIME_RE = /^image\/(?:png|jpeg|webp|gif)$/i;

function guessFileExtension(mime: string): string {
  const m = mime.toLowerCase();
  if (m === 'image/png') return 'png';
  if (m === 'image/jpeg') return 'jpg';
  if (m === 'image/webp') return 'webp';
  if (m === 'image/gif') return 'gif';
  if (m === 'application/pdf') return 'pdf';
  if (m === 'text/plain') return 'txt';
  return 'bin';
}

function buildPastedFileName(mime: string, now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `paste-${stamp}.${guessFileExtension(mime)}`;
}

function attachmentBadge(att: { fileName: string; mimeType: string }): string {
  const ext = att.fileName.includes('.') ? att.fileName.split('.').pop() ?? '' : '';
  const label = (ext || guessFileExtension(att.mimeType)).slice(0, 4).toUpperCase();
  return label || 'FILE';
}

/**
 * 待发附件缩略图。生产 CSP 为 `img-src 'self'`（不允许 blob:/data:），
 * 因此上传中只显示类型徽标，上传完成后再用同源内容接口渲染图片，加载失败回退徽标。
 */
function DraftThumb({ task }: { task: UploadTask }) {
  const [broken, setBroken] = useState(false);
  const fileId = task.status === 'done' && task.file ? task.file.id : null;
  if (fileId && !broken && INLINE_IMAGE_MIME_RE.test(task.file?.mimeType ?? task.mimeType)) {
    return (
      <img
        className="assistant-draft-chip__thumb"
        src={buildFileContentUrl(fileId, { disposition: 'inline' })}
        alt=""
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <span className="assistant-attachment__badge">
      {attachmentBadge({ fileName: task.name, mimeType: task.mimeType })}
    </span>
  );
}

function AttachmentItem({
  att,
  includeSecret,
  onOpen,
}: {
  att: AssistantAttachment;
  includeSecret: boolean;
  onOpen: (fileId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [imageMissing, setImageMissing] = useState(false);
  const isImage = INLINE_IMAGE_MIME_RE.test(att.mimeType);
  if (isImage && !imageMissing) {
    return (
      <button
        type="button"
        className="assistant-attachment assistant-attachment--image"
        data-testid="assistant-attachment-image"
        title={att.fileName}
        onClick={() => includeSecret ? setExpanded(!expanded) : onOpen(att.fileId)}
      >
        <img
          src={buildFileContentUrl(att.fileId, { disposition: 'inline', includeSecret })}
          style={expanded ? { maxWidth: '100%', maxHeight: '70vh' } : undefined}
          alt={att.fileName}
          loading="lazy"
          onError={() => setImageMissing(true)}
        />
      </button>
    );
  }
  if (isImage && imageMissing) {
    return (
      <div className="assistant-attachment assistant-attachment--missing" data-testid="assistant-attachment-missing">
        <span className="assistant-attachment__badge">IMG</span>
        <span className="assistant-attachment__text">
          <span className="assistant-attachment__name">{att.fileName}</span>
          <span className="assistant-attachment__meta">图片已从云盘移除</span>
        </span>
      </div>
    );
  }
  return (
    <div className="assistant-attachment assistant-attachment--file" data-testid="assistant-attachment-file">
      <span className="assistant-attachment__badge">{attachmentBadge(att)}</span>
      <span className="assistant-attachment__text">
        <span className="assistant-attachment__name" title={att.fileName}>{att.fileName}</span>
        <span className="assistant-attachment__meta">{formatFileSize(att.size)}</span>
      </span>
      {!includeSecret && <button type="button" className="btn btn--ghost btn--xs" onClick={() => onOpen(att.fileId)}>
        预览
      </button>}
      <a
        className="btn btn--ghost btn--xs"
        href={buildFileContentUrl(att.fileId, { disposition: 'attachment', includeSecret })}
        download={att.fileName}
      >
        下载
      </a>
    </div>
  );
}

function dayLabel(iso: string) {
  const day = new Date(iso);
  if (Number.isNaN(day.valueOf())) return '';
  const now = new Date();
  if (day.toDateString() === now.toDateString()) return '今天';
  now.setDate(now.getDate() - 1);
  if (day.toDateString() === now.toDateString()) return '昨天';
  return day.toLocaleDateString('zh-CN', { dateStyle: 'medium' });
}

function formatPct(val: unknown): string | null {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return `${Math.round(val)}%`;
  }
  if (typeof val === 'string' && val.trim()) {
    const t = val.trim();
    return t.endsWith('%') ? t : (/^\d+(?:\.\d+)?$/.test(t) ? `${Math.round(Number(t))}%` : t);
  }
  return null;
}

function formatRunnerQuota(quotas: Record<string, unknown> | null | undefined): string | null {
  if (!quotas || typeof quotas !== 'object') return null;
  const g = (quotas.gemini && typeof quotas.gemini === 'object' && !Array.isArray(quotas.gemini))
    ? (quotas.gemini as Record<string, unknown>)
    : quotas;

  const weekly = formatPct(
    g.weeklyRemainingPct ?? g.weeklyPct ?? g.weekly ?? g.week ?? g.weeklyRemaining,
  );
  const fiveHour = formatPct(
    g.fiveHourRemainingPct ?? g.fiveHourPct ?? g.fiveHour ?? g.h5 ?? g.session5h ?? g.fiveHourRemaining,
  );

  const parts: string[] = [];
  if (weekly) parts.push(`周 ${weekly}`);
  if (fiveHour) parts.push(`5h ${fiveHour}`);
  if (parts.length > 0) {
    return `Gemini ${parts.join(' · ')}`;
  }
  if (typeof quotas.summary === 'string' && quotas.summary.trim()) {
    return quotas.summary.trim();
  }
  if (typeof quotas.label === 'string' && quotas.label.trim()) {
    return quotas.label.trim();
  }
  return null;
}

function statusRank(status: AssistantMessage['status']): number {
  if (status === 'pending') return 0;
  if (status === 'running') return 1;
  return 2;
}

interface MessageListState {
  messages: AssistantMessage[];
  hasMore: boolean;
  total: number;
  prependSeq: number;
}

const EMPTY_BOARD_DOC: AssistantBoardDoc = {
  version: 0,
  updatedAt: '',
  content: '',
};

const DEFAULT_AGENT_FALLBACK: AssistantAgentInfo = {
  agentId: DEFAULT_ASSISTANT_AGENT_ID,
  title: '云端助手',
  hostKind: 'cloud',
  createdAt: '',
  updatedAt: '',
  lastSeenAt: null,
  online: false,
  runnerLastSeenAt: null,
  activeRunsCount: 0,
  hasForegroundRun: false,
};

type BoardModalTab = 'normal' | 'sysctx' | 'secret';

function agentHostIcon(hostKind: AssistantHostKind): string {
  if (hostKind === 'windows') return 'workers';
  if (hostKind === 'custom') return 'spark';
  return 'cloud';
}

const EMPTY_MESSAGE_LIST_STATE: MessageListState = {
  messages: [],
  hasMore: false,
  total: 0,
  prependSeq: 0,
};

function applyTurnCreated(
  prev: AssistantMessage[],
  payload: {
    runId?: string;
    replacesRunId?: string | null;
    incoming: AssistantMessage[];
    fromHttp?: boolean;
  },
): AssistantMessage[] {
  const { replacesRunId, incoming, fromHttp } = payload;
  const existingAssistant = incoming.find(
    (inc) => inc.role === 'assistant' && prev.some((m) => m.id === inc.id),
  );
  const safeIncoming = !replacesRunId && fromHttp
    // A delayed HTTP 201 must never overwrite messages whose runId has already
    // rotated due to a subsequent unproductive restart.
    ? incoming.filter((inc) => {
        const cur = prev.find((m) => m.id === inc.id);
        return !cur || cur.runId === inc.runId;
      })
    : incoming;

  let next: AssistantMessage[];
  if (replacesRunId) {
    const nextRunId = payload.runId || safeIncoming.find((m) => m.role === 'assistant')?.runId || '';
    next = prev.map((m) => {
      if (m.runId !== replacesRunId) return m;
      const replacement = safeIncoming.find((inc) => inc.id === m.id);
      if (replacement) return replacement;
      return nextRunId ? { ...m, runId: nextRunId } : m;
    });
  } else {
    next = prev.map((m) => {
      const replacement = safeIncoming.find((inc) => inc.id === m.id);
      return replacement ? mergeSingleMessage(m, replacement) : m;
    });
  }

  const fresh = safeIncoming.filter((inc) => !next.some((m) => m.id === inc.id));
  if (fresh.length === 0) return next;

  // Short-window batching splices new user follow-ups directly before the reused
  // assistant bubble so timeline order matches the server ([U0, U1, A0]).
  if (existingAssistant) {
    const batchIdx = next.findIndex((m) => m.id === existingAssistant.id);
    if (batchIdx >= 0) {
      const batchUsers = fresh.filter((m) => m.role === 'user');
      const others = fresh.filter((m) => m.role !== 'user');
      if (batchUsers.length > 0) {
        next.splice(batchIdx, 0, ...batchUsers);
      }
      if (others.length > 0) {
        next.push(...others);
      }
      return next;
    }
  }

  return [...next, ...fresh];
}

function patchMessageByTarget(
  messages: AssistantMessage[],
  msgId: string,
  runId: string,
  updater: (msg: AssistantMessage) => AssistantMessage,
): AssistantMessage[] {
  return messages.map((m) => {
    if (m.role !== 'assistant') return m;
    // Always target by exact messageId when present so dual streams, canceled
    // drafts, and handoff bubbles sharing a sourceRunId never cross-talk.
    const matched = msgId ? m.id === msgId : Boolean(runId && m.runId === runId);
    return matched ? updater(m) : m;
  });
}

type TimelineItem =
  | { kind: 'msg'; msg: AssistantMessage }
  | { kind: 'secret'; group: [AssistantMessage, ...AssistantMessage[]] };

/**
 * Normal view only: fold adjacent private messages into one row so long private runs do not
 * flood the timeline. A public message ends the run. Private view keeps every message.
 */
function buildTimelineItems(messages: AssistantMessage[], includeSecret: boolean, pair: ReturnType<typeof useTurnPreview>['pair']): TimelineItem[] {
  if (includeSecret) return messages.map(msg => ({ kind: 'msg', msg }));
  const items: TimelineItem[] = [];
  for (const msg of messages) {
    if (msg.secret && pair && msg.runId === pair.runId) {
      if (msg.role === 'user' && msg.id === pair.userId) {
        items.push({ kind: 'msg', msg: { ...msg, content: pair.question } });
        continue;
      }
      if (msg.role === 'assistant' && msg.id === pair.replyId) {
        items.push({ kind: 'msg', msg: { ...msg, content: '', ...pair.reply } });
        continue;
      }
    }
    if (!msg.secret) { items.push({ kind: 'msg', msg }); continue; }
    const last = items[items.length - 1];
    if (last?.kind === 'secret') last.group.push(msg);
    else items.push({ kind: 'secret', group: [msg] });
  }
  return items;
}

/** Label text comes only from redactedContent (server-side topic whitelist) and counts. */
function describePrivateRun(group: [AssistantMessage, ...AssistantMessage[]]): { label: string; rounds: number } {
  const runs = new Set<string>();
  let unkeyed = 0;
  const topics: string[] = [];
  for (const m of group) {
    if (m.runId) runs.add(m.runId); else unkeyed += 1;
    const topic = /^\[保密(?:提问|回复)：(.+)\]$/.exec((m.redactedContent || '').trim())?.[1];
    if (topic && !topics.includes(topic)) topics.push(topic);
  }
  const rounds = runs.size + unkeyed;
  if (group.length === 1) return { label: `${group[0].redactedContent || '[保密内容]'} · 开启私密模式查看原文`, rounds };
  const label = topics.length
    ? `${topics.slice(0, 2).join('、')}${topics.length > 2 ? ' 等' : ''}（${rounds} 轮 · ${group.length} 条） · 开启私密模式`
    : `已隐藏 ${rounds} 轮私密对话（${group.length} 条） · 开启私密模式`;
  return { label, rounds };
}

function mergeSingleMessage(
  cur: AssistantMessage | undefined,
  msg: AssistantMessage,
): AssistantMessage {
  // Never merge across a change in privacy; stale detail fields must disappear.
  if (!cur || Boolean(cur.secret) !== Boolean(msg.secret)) return msg;
  // 防止 POST /messages 的 HTTP 201 响应晚于 SSE delta/complete 到达时把已流式接收的内容与状态回退成 pending/空串
  if (cur.role === 'assistant' && msg.role === 'assistant') {
    const curRank = statusRank(cur.status);
    const incRank = statusRank(msg.status);
    if (incRank < curRank) {
      return cur;
    }
    // Within the same view, status ordering also applies to private turns. For
    // current/newer snapshots replace rather than copying private-only fields.
    if (msg.secret) return msg;
    const mergedContent =
      msg.content.length > 0 || incRank > curRank
        ? msg.content
        : cur.content;
    return { ...cur, ...msg, content: mergedContent };
  }
  return msg.secret ? msg : { ...cur, ...msg };
}

function upsertMessages(prev: AssistantMessage[], incoming: AssistantMessage[]): AssistantMessage[] {
  const next = [...prev];
  for (const msg of incoming) {
    const idx = next.findIndex((m) => m.id === msg.id);
    if (idx >= 0) {
      next[idx] = mergeSingleMessage(next[idx], msg);
    } else {
      next.push(msg);
    }
  }
  return next;
}

function mergeStateSnapshot(
  prev: MessageListState,
  incoming: AssistantMessage[],
  pageMeta: {
    messagesPage?: AssistantMessagesPageInfo;
    hasMoreMessages?: boolean;
    totalMessages?: number;
  },
): MessageListState {
  const rawTotal = pageMeta.messagesPage?.total ?? pageMeta.totalMessages;
  const serverTotal =
    typeof rawTotal === 'number' && Number.isFinite(rawTotal)
      ? Math.max(0, Math.floor(rawTotal))
      : incoming.length;
  const rawHasMore = pageMeta.messagesPage?.hasMore ?? pageMeta.hasMoreMessages;
  const serverHasMore =
    typeof rawHasMore === 'boolean'
      ? rawHasMore
      : serverTotal > incoming.length;

  // 服务端会话已被清空时同步清空本地消息与分页状态
  if (serverTotal === 0 || incoming.length === 0) {
    return {
      messages: [],
      hasMore: false,
      total: 0,
      prependSeq: prev.prependSeq,
    };
  }

  // 首次加载或本地尚无消息
  if (prev.messages.length === 0) {
    return {
      messages: incoming,
      hasMore: serverHasMore,
      total: Math.max(serverTotal, incoming.length),
      prependSeq: prev.prependSeq,
    };
  }

  const prevById = new Map(prev.messages.map((m) => [m.id, m]));
  const incomingIdSet = new Set(incoming.map((m) => m.id));
  const mergedIncoming = incoming.map((m) => mergeSingleMessage(prevById.get(m.id), m));

  // 保留用户此前通过“加载更多”展开的更早历史消息
  const firstOverlapInPrev = prev.messages.findIndex((m) => incomingIdSet.has(m.id));
  if (firstOverlapInPrev < 0) {
    return {
      messages: mergedIncoming,
      hasMore: serverHasMore,
      total: Math.max(serverTotal, mergedIncoming.length),
      prependSeq: prev.prependSeq,
    };
  }

  const preservedHistory = prev.messages.slice(0, firstOverlapInPrev);
  const merged =
    preservedHistory.length > 0
      ? [...preservedHistory, ...mergedIncoming]
      : mergedIncoming;
  const total = Math.max(serverTotal, merged.length);
  const hasMore = serverHasMore && merged.length < serverTotal;

  return {
    messages: merged,
    hasMore,
    total,
    prependSeq: prev.prependSeq,
  };
}

function prependHistoryMessages(
  prev: MessageListState,
  res: AssistantMessagesResponse,
): MessageListState {
  const existingIds = new Set(prev.messages.map((m) => m.id));
  const freshOlder = res.messages.filter((m) => !existingIds.has(m.id));
  const merged = freshOlder.length > 0 ? [...freshOlder, ...prev.messages] : prev.messages;
  const total = Math.max(
    merged.length,
    typeof res.total === 'number' && Number.isFinite(res.total) ? Math.floor(res.total) : merged.length,
  );
  const hasMore = Boolean(res.hasMore) && merged.length < total;
  return {
    messages: merged,
    hasMore,
    total,
    prependSeq: prev.prependSeq + 1,
  };
}

const AUTO_SCROLL_BOTTOM_THRESHOLD = 72;
const TOP_LOAD_MORE_THRESHOLD = 24;
const NO_OVERFLOW_EPSILON = 4;
const ASSISTANT_MESSAGE_PAGE_SIZE = 20;
const DETAIL_MODE_STORAGE_KEY = 'visuhive:assistant:detailMode';

function formatToolDuration(durationMs?: number): string | null {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) {
    return null;
  }
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(durationMs >= 10000 ? 0 : 1)}s`;
}

function readStoredDetailMode(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(DETAIL_MODE_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function AssistantView({
  inputText, setInputText, uploadQueue,
  detailMode: detailModeProp,
  account,
  csrfToken,
  statusMessage,
  subView,
  onChangeSubView,
  onFlashStatus,
  onFilesChanged,
  onOpenFileById,
}: AssistantViewProps) {
  const [detailModeState, setDetailModeState] = useState<boolean>(readStoredDetailMode);
  const detailMode = detailModeProp ?? detailModeState;
  const toggleDetailMode = useCallback(() => {
    setDetailModeState((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(DETAIL_MODE_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // ignore storage quota/privacy mode failures
      }
      return next;
    });
  }, []);
  const [agents, setAgents] = useState<AssistantAgentInfo[]>([DEFAULT_AGENT_FALLBACK]);
  const [selectedAgentId, setSelectedAgentId] = useState<string>(DEFAULT_ASSISTANT_AGENT_ID);
  const selectedAgent = useMemo(
    () => agents.find((a) => a.agentId === selectedAgentId) ?? { ...DEFAULT_AGENT_FALLBACK, agentId: selectedAgentId, title: selectedAgentId },
    [agents, selectedAgentId],
  );
  const isDesktopMirror = selectedAgent.hostKind === 'windows';

  const [createAgentOpen, setCreateAgentOpen] = useState(false);
  const [newAgentTitle, setNewAgentTitle] = useState('');
  const [newAgentId, setNewAgentId] = useState('');
  const [newAgentHostKind, setNewAgentHostKind] = useState<AssistantHostKind>('cloud');
  const [creatingAgent, setCreatingAgent] = useState(false);
  const [createAgentError, setCreateAgentError] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [routes, setRoutes] = useState<AssistantRouteInfo[]>(
    () => DEFAULT_ASSISTANT_ROUTES.map((r) => ({ ...r })),
  );
  const [selectedRoute, setSelectedRoute] = useState<string>(DEFAULT_ASSISTANT_ROUTE);
  const [messageState, setMessageState] = useState<MessageListState>(EMPTY_MESSAGE_LIST_STATE);
  const {
    messages,
    hasMore: hasMoreMessages,
    total: totalMessages,
    prependSeq,
  } = messageState;
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [atTimelineTop, setAtTimelineTop] = useState(false);
  const [compactSummary, setCompactSummary] = useState<string>('');
  const [compactCursor, setCompactCursor] = useState<number>(0);
  const [compactSnapshotMsgId, setCompactSnapshotMsgId] = useState<string | null>(null);
  const [interactEpoch, setInteractEpoch] = useState<number>(1);
  const [handoffInboxCount, setHandoffInboxCount] = useState<number>(0);
  const [activeBackgrounds, setActiveBackgrounds] = useState<AssistantBackgroundState[]>([]);
  const [recentBackgrounds, setRecentBackgrounds] = useState<AssistantBackgroundState[]>([]);
  const [backgroundLimit, setBackgroundLimit] = useState<number>(3);
  const [bgDrawerOpen, setBgDrawerOpen] = useState<boolean>(false);
  const [bgDrawerLoading, setBgDrawerLoading] = useState<boolean>(false);
  const [bgDrawerError, setBgDrawerError] = useState<string | null>(null);
  const [hasUnreadBelow, setHasUnreadBelow] = useState<boolean>(false);
  const [board, setBoard] = useState<AssistantBoardDoc>(EMPTY_BOARD_DOC);
  const [sysctx, setSysctx] = useState<AssistantBoardDoc>(EMPTY_BOARD_DOC);
  const [secretBoard, setSecretBoard] = useState<AssistantBoardDoc>(EMPTY_BOARD_DOC);
  const [schedules, setSchedules] = useState<AssistantScheduleItem[]>([]);
  const [runner, setRunner] = useState<AssistantRunnerStatus>({
    online: false,
    lastSeenAt: null,
    quotas: null,
    activeRunId: null,
  });

  const [sending, setSending] = useState(false);
  const [cancelingRunId, setCancelingRunId] = useState<string | null>(null);
  const [compacting, setCompacting] = useState(false);
  const [compactStatusText, setCompactStatusText] = useState<string | null>(null);
  const [routeSaving, setRouteSaving] = useState(false);

  const [boardOpen, setBoardOpen] = useState(false);
  const [boardTab, setBoardTab] = useState<BoardModalTab>('normal');
  const [boardBaseVersion, setBoardBaseVersion] = useState(0);
  const [boardDraft, setBoardDraft] = useState('');
  const [boardSummaryDraft, setBoardSummaryDraft] = useState('');
  const [boardSaving, setBoardSaving] = useState(false);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [historyTarget, setHistoryTarget] = useState<BoardModalTab | null>(null);
  const boardTabRef = useRef<BoardModalTab>('normal');
  boardTabRef.current = boardTab;
  const historyTargetRef = useRef<BoardModalTab | null>(null);
  historyTargetRef.current = historyTarget;

  const [clearDialogOpen, setClearDialogOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  const [shellDragActive, setShellDragActive] = useState(false);
  const attachInputRef = useRef<HTMLInputElement | null>(null);
  const shellDragDepthRef = useRef(0);
  const draftTasks = uploadQueue.tasks;
  const draftRef = useRef(draftTasks);
  draftRef.current = draftTasks;
  const removeDraft = uploadQueue.remove;
  const readyAttachments = useMemo(
    () => draftTasks.filter((t) => t.status === 'done' && t.file),
    [draftTasks],
  );
  const hasUploadingAttachment = draftTasks.some((t) => t.status === 'uploading');

  const isComposingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const timelineInnerRef = useRef<HTMLDivElement | null>(null);
  const autoScrollRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const sessionEpochRef = useRef(0);
  const [includeSecret, setIncludeSecret] = useState(false);
  const [armed, setArmed] = useState(false);
  const armedRef = useRef(false);
  armedRef.current = armed;
  const { pair, begin, accept, hide, tokenFor, seconds } = useTurnPreview(csrfToken, subView === 'chat', selectedAgentId);
  const longPress = useRef<number | undefined>(undefined);
  const stopPress = useCallback(() => window.clearTimeout(longPress.current), []);
  const revealRef = useRef(false);
  const loaded = useRef(0);
  loaded.current = messages.length;
  const messageIdsRef = useRef<Set<string>>(new Set());
  messageIdsRef.current = new Set(messages.map((m) => m.id));
  const viewEpoch = useRef(0);
  const switchView = useCallback((reveal: boolean) => {
    if (reveal === revealRef.current) return;
    revealRef.current = reveal;
    viewEpoch.current++;
    sessionEpochRef.current++;
    stopPress();
    setArmed(false);
    hide();
    setIncludeSecret(reveal);
    if (!reveal) {
      // Erase immediately, even offline. Never merge these replacements over plaintext.
      setMessageState(prev => ({ ...prev, messages: projectAssistantMessages(prev.messages) }));
      setRecentBackgrounds([]);
      setCompactSnapshotMsgId(null);
      setSecretBoard(EMPTY_BOARD_DOC);
      if (historyTargetRef.current === 'secret') {
        setHistoryTarget(null);
      }
      if (boardTabRef.current === 'secret') {
        setBoardOpen(false);
        setBoardDraft('');
        setBoardSummaryDraft('');
        setBoardBaseVersion(0);
        setBoardError(null);
      }
      setBoardTab((cur) => (cur === 'secret' ? 'normal' : cur));
      setInputText('');
      for (const task of draftRef.current) removeDraft(task.key);
    }
  }, [stopPress, removeDraft, hide, setInputText]);

  const loadAgents = useCallback(async () => {
    try {
      const res = await fetchAssistantAgents();
      if (Array.isArray(res.agents) && res.agents.length > 0) {
        setAgents(res.agents);
      }
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      // Keep fallback default agent list if transient error
    }
  }, []);

  useEffect(() => {
    void loadAgents();
  }, [loadAgents]);

  const handleSelectAgent = useCallback((nextAgentId: string) => {
    if (!nextAgentId || nextAgentId === selectedAgentId) return;
    const wasPrivate = revealRef.current || armedRef.current;
    revealRef.current = false;
    viewEpoch.current++;
    sessionEpochRef.current++;
    stopPress();
    setIncludeSecret(false);
    setArmed(false);
    hide();
    if (wasPrivate) {
      setInputText('');
      for (const task of draftRef.current) removeDraft(task.key);
    }
    prependAnchorRef.current = null;
    loaded.current = 0;
    setMessageState(EMPTY_MESSAGE_LIST_STATE);
    setLoadMoreError(null);
    setAtTimelineTop(false);
    setCompactSummary('');
    setCompactCursor(0);
    setCompactSnapshotMsgId(null);
    setActiveBackgrounds([]);
    setRecentBackgrounds([]);
    setHandoffInboxCount(0);
    setHasUnreadBelow(false);
    setCancelingRunId(null);
    setCompacting(false);
    setCompactStatusText(null);
    prevActiveBgCountRef.current = 0;
    setBoard(EMPTY_BOARD_DOC);
    setSysctx(EMPTY_BOARD_DOC);
    setSecretBoard(EMPTY_BOARD_DOC);
    setBoardOpen(false);
    setBoardTab('normal');
    setBoardDraft('');
    setBoardSummaryDraft('');
    setBoardBaseVersion(0);
    setBoardError(null);
    setHistoryTarget(null);
    setBgDrawerOpen(false);
    setClearDialogOpen(false);
    setSchedules([]);
    setRoutes(DEFAULT_ASSISTANT_ROUTES.map((r) => ({ ...r })));
    setSelectedRoute(DEFAULT_ASSISTANT_ROUTE);
    setRunner({ online: false, lastSeenAt: null, quotas: null, activeRunId: null });
    setLoadError(null);
    setActionError(null);
    setLoading(true);
    setSelectedAgentId(nextAgentId);
  }, [hide, removeDraft, selectedAgentId, setInputText, stopPress]);

  const handleOpenCreateAgent = useCallback(() => {
    setNewAgentTitle('');
    setNewAgentId('');
    setNewAgentHostKind('cloud');
    setCreateAgentError(null);
    setCreateAgentOpen(true);
  }, []);

  const handleCreateAgentSubmit = useCallback(async () => {
    if (creatingAgent) return;
    const title = newAgentTitle.trim();
    if (!title) {
      setCreateAgentError('请填写助手名称。');
      return;
    }
    setCreatingAgent(true);
    setCreateAgentError(null);
    try {
      const res = await createAssistantAgent({
        title,
        ...(newAgentId.trim() ? { agentId: newAgentId.trim() } : {}),
        hostKind: newAgentHostKind,
        csrfToken,
      });
      setAgents(res.agents);
      setCreateAgentOpen(false);
      handleSelectAgent(res.agent.agentId);
      onFlashStatus(`已创建长期助手「${res.agent.title}」`);
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setCreateAgentError(err instanceof ApiError ? err.message : '创建长期助手失败，请重试。');
    } finally {
      setCreatingAgent(false);
    }
  }, [creatingAgent, csrfToken, handleSelectAgent, newAgentHostKind, newAgentId, newAgentTitle, onFlashStatus]);

  useLayoutEffect(() => {
    // Never restore a formerly private draft in an ordinary composer.
    return () => {
      viewEpoch.current++;
      sessionEpochRef.current++;
      if (revealRef.current || armedRef.current) {
        setInputText('');
        for (const task of draftRef.current) removeDraft(task.key);
      }
    };
  }, [removeDraft, setInputText]);

  useLayoutEffect(() => {
    if (subView !== 'chat') switchView(false);
  }, [subView, switchView]);

  useEffect(() => {
    if (!includeSecret) return;
    if (subView !== 'chat') { switchView(false); return; }
    let timer: number;
    const lock = () => switchView(false);
    const activity = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(lock, 5 * 60_000);
    };
    const hidden = () => { if (document.hidden || document.visibilityState === 'hidden') lock(); };
    const events = ['keydown', 'pointerdown', 'scroll', 'input'];
    events.forEach(e => window.addEventListener(e, activity, true));
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', lock);
    activity();
    return () => {
      window.clearTimeout(timer);
      events.forEach(e => window.removeEventListener(e, activity, true));
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', lock);
    };
  }, [includeSecret, subView, switchView]);
  useEffect(() => stopPress, [stopPress]);

  const replacePrivate = useCallback((incoming: AssistantMessage[]) => {
    sessionEpochRef.current++;
    onFilesChanged();
    const byId = new Map(incoming.map(m => [m.id, m]));
    setMessageState(prev => ({ ...prev, messages: prev.messages.map(m => byId.get(m.id) ?? m) }));
    setRecentBackgrounds([]);
    setCompactSnapshotMsgId(null);
    setActiveBackgrounds((prev) => {
      const next = prev.filter((b) => b.kind !== 'compact');
      prevActiveBgCountRef.current = next.length;
      return next;
    });
    setCompacting(false);
    setCompactStatusText(null);
  }, [onFilesChanged]);

  const changeSecret = async (msg: AssistantMessage, single: boolean, secret: boolean, regenerate = false) => {
    const epoch = sessionEpochRef.current;
    setActionError(null);
    try {
      const result = await setAssistantSecret(csrfToken, {
        agentId: selectedAgentId,
        ...(single ? { messageIds: [msg.id] } : { runId: msg.runId }),
        secret, regenerate, includeSecret, previewToken: tokenFor(msg),
      });
      if (epoch === sessionEpochRef.current) replacePrivate(result.messages);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : '私密设置未更新，请重试。');
    }
  };
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const routesRef = useRef(routes);
  routesRef.current = routes;
  const bgDrawerOpenRef = useRef(false);
  bgDrawerOpenRef.current = bgDrawerOpen;
  const prevActiveBgCountRef = useRef(0);

  const activeAssistantMsg = useMemo(
    () =>
      [...messages]
        .reverse()
        .find((m) => m.role === 'assistant' && !m.handoffFromBgId && (m.status === 'pending' || m.status === 'running'))
      ?? null,
    [messages],
  );
  const isCancelingCurrent = cancelingRunId !== null && cancelingRunId === activeAssistantMsg?.runId;
  const hasActiveDemoted = useMemo(
    () =>
      messages.some((m) => m.role === 'assistant' && Boolean(m.handoffFromBgId) && (m.status === 'pending' || m.status === 'running'))
      || activeBackgrounds.some((b) => b.kind === 'demoted'),
    [messages, activeBackgrounds],
  );
  const activeWorkerCount = useMemo(
    () => activeBackgrounds.filter((b) => b.kind !== 'compact').length,
    [activeBackgrounds],
  );
  const activeCompactBg = useMemo(
    () => activeBackgrounds.find((b) => b.kind === 'compact') ?? null,
    [activeBackgrounds],
  );
  const isGenerating = Boolean(activeAssistantMsg);
  const isPrivacyLockedTurn = Boolean(isGenerating && (includeSecret || armed || activeAssistantMsg?.secret));
  const isSecretMutateBlocked = isGenerating || hasActiveDemoted;
  const isClearBlocked = isGenerating || activeWorkerCount > 0 || (messages.length === 0 && !compactSummary);

  const choices = useMemo(() => selectable(routes), [routes]);
  const selected = matchSavedAssistantRoute(choices, selectedRoute) ?? choices.find(r => r.default) ?? choices[0];
  const noChoices = !runner.routesReported || !runner.online;
  const quotaText = selected?.cli === 'agy' ? formatRunnerQuota(runner.quotas) : null;
  const activeScheduleCount = useMemo(
    () => schedules.filter((s) => s.status === 'active').length,
    [schedules],
  );

  const applyStateSnapshot = useCallback(
    (snap: {
      session: AssistantSessionDoc;
      messagesPage?: AssistantMessagesPageInfo;
      hasMoreMessages?: boolean;
      totalMessages?: number;
      board: AssistantBoardDoc;
      sysctx?: AssistantBoardDoc;
      secretBoard?: AssistantBoardDoc;
      schedules?: AssistantScheduleItem[];
      routes: AssistantRouteInfo[];
      runner: AssistantRunnerStatus;
    }) => {
      const incomingMessages = Array.isArray(snap.session?.messages) ? snap.session.messages : [];
      setMessageState((prev) =>
        mergeStateSnapshot(prev, incomingMessages, {
          messagesPage: snap.messagesPage,
          hasMoreMessages: snap.hasMoreMessages,
          totalMessages: snap.totalMessages,
        }),
      );
      if (
        (snap.messagesPage?.total === 0 || snap.totalMessages === 0)
        || incomingMessages.length === 0
      ) {
        setLoadMoreError(null);
      }
      setSelectedRoute(snap.session?.selectedRoute || DEFAULT_ASSISTANT_ROUTE);
      setCompactSummary(snap.session?.compactSummary || '');
      setCompactCursor(Number(snap.session?.compactCursor) || 0);
      setCompactSnapshotMsgId(snap.session?.compactSnapshotMsgId ?? null);
      if (typeof snap.session?.interactEpoch === 'number' && Number.isFinite(snap.session.interactEpoch)) {
        setInteractEpoch(snap.session.interactEpoch);
      }
      const nextActiveBackgrounds = Array.isArray(snap.session?.activeBackgrounds)
        ? snap.session.activeBackgrounds
        : [];
      setActiveBackgrounds(nextActiveBackgrounds);
      prevActiveBgCountRef.current = nextActiveBackgrounds.length;
      setCompacting(nextActiveBackgrounds.some((b) => b.kind === 'compact'));
      setRecentBackgrounds(
        Array.isArray(snap.session?.recentBackgrounds) ? snap.session.recentBackgrounds : [],
      );
      setHandoffInboxCount(
        Array.isArray(snap.session?.handoffInbox) ? snap.session.handoffInbox.length : 0,
      );
      setBoard(snap.board || EMPTY_BOARD_DOC);
      if (snap.sysctx) {
        setSysctx(snap.sysctx);
      }
      if (revealRef.current && snap.secretBoard) {
        setSecretBoard(snap.secretBoard);
      } else if (!revealRef.current) {
        setSecretBoard(EMPTY_BOARD_DOC);
      }
      if (Array.isArray(snap.schedules)) {
        setSchedules(snap.schedules);
      }
      if (Array.isArray(snap.routes)) {
        setRoutes(snap.routes);
      }
      if (snap.runner) {
        setRunner(snap.runner);
      }
    },
    [],
  );

  const refreshBackgrounds = useCallback(async () => {
    const epoch = sessionEpochRef.current;
    setBgDrawerLoading(true);
    setBgDrawerError(null);
    try {
      const res = await listAssistantBackgrounds({ agentId: selectedAgentId, csrfToken });
      // Drop stale snapshots if privacy mode toggled or a message was privatized mid-flight.
      if (epoch !== sessionEpochRef.current) return;
      setBackgroundLimit(res.limit);
      setActiveBackgrounds(res.active);
      setRecentBackgrounds(res.recent);
      prevActiveBgCountRef.current = res.active.length;
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      if (epoch !== sessionEpochRef.current) return;
      setBgDrawerError(err instanceof ApiError ? err.message : '加载后台任务失败，请重试。');
    } finally {
      if (epoch === sessionEpochRef.current) setBgDrawerLoading(false);
    }
  }, [csrfToken, selectedAgentId]);

  const handleOpenBgDrawer = useCallback(() => {
    setBgDrawerOpen(true);
    void refreshBackgrounds();
  }, [refreshBackgrounds]);

  const handleSteerBackground = useCallback(
    async (bgId: string, message: string, mode: 'followup' | 'interrupt'): Promise<boolean> => {
      setBgDrawerError(null);
      try {
        const res = await steerAssistantBackground({ agentId: selectedAgentId, bgId, message, mode, csrfToken });
        if (res.status === 'already_completed') {
          onFlashStatus('该后台任务已完工，可在时间线查看结果');
        } else {
          onFlashStatus(mode === 'interrupt' ? '已发送纠偏指令' : '已追加补充指令');
        }
        await refreshBackgrounds();
        return true;
      } catch (err) {
        if (err instanceof NotLoggedInError) return false;
        setBgDrawerError(err instanceof ApiError ? err.message : '发送后台指令失败，请重试。');
        return false;
      }
    },
    [csrfToken, onFlashStatus, refreshBackgrounds, selectedAgentId],
  );

  const handleCancelBackground = useCallback(
    async (bgId: string) => {
      setBgDrawerError(null);
      try {
        const res = await cancelAssistantBackground({ agentId: selectedAgentId, bgId, csrfToken });
        if (res.status === 'already_completed') {
          onFlashStatus('该后台任务已完工');
        } else {
          onFlashStatus('已停止后台任务');
        }
        await refreshBackgrounds();
      } catch (err) {
        if (err instanceof NotLoggedInError) return;
        setBgDrawerError(err instanceof ApiError ? err.message : '停止后台任务失败，请重试。');
      }
    },
    [csrfToken, onFlashStatus, refreshBackgrounds, selectedAgentId],
  );

  const refreshSchedules = useCallback(async () => {
    const res = await fetchAssistantSchedules({ agentId: selectedAgentId });
    setSchedules(res.schedules);
  }, [selectedAgentId]);

  const loadState = useCallback(
    async ({ silent = false }: { silent?: boolean } = {}) => {
      if (!silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const epoch = sessionEpochRef.current;
        const need = loaded.current;
        const res = await fetchAssistantState({
          agentId: selectedAgentId,
          includeSecret,
          limit: need > ASSISTANT_MESSAGE_PAGE_SIZE ? need : undefined,
        });
        if (epoch !== sessionEpochRef.current) return;
        // Preserve the anchor when changing modes even beyond the server's 100-message cap.
        while (res.session.messages.length < need && res.messagesPage?.hasMore) {
          const before = res.session.messages[0]?.id;
          if (!before) break;
          const older = await fetchAssistantMessages({
            agentId: selectedAgentId,
            includeSecret,
            before,
            limit: need - res.session.messages.length,
          });
          if (epoch !== sessionEpochRef.current || !older.messages.length) return;
          res.session.messages.unshift(...older.messages);
          res.messagesPage = older;
        }
        applyStateSnapshot(res);
        setLoadError(null);
      } catch (err) {
        if (err instanceof NotLoggedInError) return;
        if (!silent) {
          setLoadError(err instanceof ApiError ? err.message : '加载 Assistant 状态失败，请重试。');
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [applyStateSnapshot, includeSecret, selectedAgentId],
  );

  // 初始拉取完整状态
  useEffect(() => {
    void loadState({ silent: loaded.current > 0 });
  }, [loadState]);

  const resetConversation = useCallback(() => {
    hide();
    setArmed(false);
    sessionEpochRef.current += 1;
    prependAnchorRef.current = null;
    setMessageState(EMPTY_MESSAGE_LIST_STATE);
    setLoadMoreError(null);
    setAtTimelineTop(false);
    setCompactSummary('');
    setCompactCursor(0);
    setCompactSnapshotMsgId(null);
    setActiveBackgrounds([]);
    setRecentBackgrounds([]);
    setHandoffInboxCount(0);
    setHasUnreadBelow(false);
    setCancelingRunId(null);
    prevActiveBgCountRef.current = 0;
    onFilesChanged();
  }, [onFilesChanged, hide]);

  // 建立同域 SSE 实时推送订阅
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const epoch = viewEpoch.current;
    const streamQs = new URLSearchParams();
    if (includeSecret) streamQs.set('includeSecret', '1');
    streamQs.set('agentId', selectedAgentId);
    const es = new EventSource(`/api/ai-desk/assistant/stream?${streamQs.toString()}`, { withCredentials: true });

    const parseJson = (raw: string): Record<string, unknown> | null => {
      if (epoch !== viewEpoch.current) return null;
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    };

    const onInit = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (!data) return;
      if (data.session && data.board && data.runner) {
        applyStateSnapshot({
          session: data.session as AssistantSessionDoc,
          messagesPage:
            data.messagesPage && typeof data.messagesPage === 'object'
              ? (data.messagesPage as AssistantMessagesPageInfo)
              : undefined,
          hasMoreMessages:
            typeof data.hasMoreMessages === 'boolean' ? data.hasMoreMessages : undefined,
          totalMessages:
            typeof data.totalMessages === 'number' ? data.totalMessages : undefined,
          board: data.board as AssistantBoardDoc,
          sysctx:
            data.sysctx && typeof data.sysctx === 'object'
              ? (data.sysctx as AssistantBoardDoc)
              : undefined,
          secretBoard:
            revealRef.current && data.secretBoard && typeof data.secretBoard === 'object'
              ? (data.secretBoard as AssistantBoardDoc)
              : undefined,
          schedules: Array.isArray(data.schedules)
            ? (data.schedules as AssistantScheduleItem[])
            : undefined,
          routes: Array.isArray(data.routes)
            ? (data.routes as AssistantRouteInfo[])
            : routesRef.current,
          runner: data.runner as AssistantRunnerStatus,
        });
        setLoading(false);
      }
    };

    const onRunnerStatus = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (!data) return;
      if (data.runner && typeof data.runner === 'object') {
        const nextRunner = data.runner as AssistantRunnerStatus;
        setRunner(nextRunner);
        setAgents((prev) =>
          prev.map((a) =>
            a.agentId === selectedAgentId
              ? {
                  ...a,
                  online: Boolean(nextRunner.online),
                  runnerLastSeenAt: nextRunner.lastSeenAt,
                  activeRunsCount: nextRunner.activeRuns?.length ?? 0,
                  hasForegroundRun: Boolean(nextRunner.activeRunId),
                }
              : a,
          ),
        );
      }
      if (Array.isArray(data.routes)) {
        setRoutes(data.routes as AssistantRouteInfo[]);
      }
    };

    const onTurnCreated = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (!data) return;
      const incoming: AssistantMessage[] = [];
      if (data.userMessage && typeof data.userMessage === 'object') {
        incoming.push(data.userMessage as AssistantMessage);
      }
      if (data.assistantMessage && typeof data.assistantMessage === 'object') {
        incoming.push(data.assistantMessage as AssistantMessage);
      }
      if (incoming.length > 0) {
        if (incoming.some(m => m.secret)) onFilesChanged();
        const runId = typeof data.runId === 'string' ? data.runId : undefined;
        const replacesRunId = typeof data.replacesRunId === 'string' ? data.replacesRunId : null;
        if (!autoScrollRef.current) setHasUnreadBelow(true);
        setMessageState((prev) => {
          const nextMessages = applyTurnCreated(prev.messages, { runId, replacesRunId, incoming });
          const added = Math.max(0, nextMessages.length - prev.messages.length);
          return {
            ...prev,
            messages: nextMessages,
            total: Math.max(nextMessages.length, prev.total + added),
          };
        });
      }
      if (typeof data.selectedRoute === 'string' && data.selectedRoute) {
        setSelectedRoute(data.selectedRoute);
      }
    };

    const onTurnDemoted = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (!data) return;
      const msgId = typeof data.assistantMessageId === 'string' ? data.assistantMessageId : '';
      const bgId = typeof data.bgId === 'string' ? data.bgId : '';
      const inPlace = Boolean(data.inPlace);
      if (!msgId) return;
      setMessageState((prev) => {
        if (!inPlace) {
          const nextMessages = prev.messages.filter((m) => m.id !== msgId);
          if (nextMessages.length === prev.messages.length) return prev;
          return {
            ...prev,
            messages: nextMessages,
            total: Math.max(nextMessages.length, prev.total - 1),
          };
        }
        return {
          ...prev,
          messages: prev.messages.map((m) =>
            m.id === msgId ? { ...m, handoffFromBgId: bgId || m.handoffFromBgId } : m,
          ),
        };
      });
    };

    const onInteractWake = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (!data || !data.assistantMessage || typeof data.assistantMessage !== 'object') return;
      const wakeMsg = data.assistantMessage as AssistantMessage;
      if (!autoScrollRef.current) setHasUnreadBelow(true);
      setMessageState((prev) => {
        const nextMessages = upsertMessages(prev.messages, [wakeMsg]);
        const added = Math.max(0, nextMessages.length - prev.messages.length);
        return {
          ...prev,
          messages: nextMessages,
          total: Math.max(nextMessages.length, prev.total + added),
        };
      });
    };

    const onBackgroundsChanged = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (!data) return;
      if (typeof data.interactEpoch === 'number' && Number.isFinite(data.interactEpoch)) {
        setInteractEpoch(data.interactEpoch);
      }
      if ('compactSnapshotMsgId' in data) {
        setCompactSnapshotMsgId(typeof data.compactSnapshotMsgId === 'string' ? data.compactSnapshotMsgId : null);
      }
      if (typeof data.inboxCount === 'number' && Number.isFinite(data.inboxCount)) {
        setHandoffInboxCount(data.inboxCount);
      }
      if (Array.isArray(data.activeBackgrounds)) {
        const nextActive = data.activeBackgrounds as AssistantBackgroundState[];
        const dropped = nextActive.length < prevActiveBgCountRef.current;
        prevActiveBgCountRef.current = nextActive.length;
        setActiveBackgrounds(nextActive);
        if (!nextActive.some((b) => b.kind === 'compact')) {
          setCompacting(false);
          setCompactStatusText(null);
        }
        if (bgDrawerOpenRef.current || dropped) {
          void refreshBackgrounds();
        }
      }
    };

    const onBackgroundProgress = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (!data) return;
      const bgId = typeof data.bgId === 'string' ? data.bgId : '';
      if (!bgId) return;
      setActiveBackgrounds((prev) =>
        prev.map((bg) => {
          if (bg.bgId !== bgId) return bg;
          return {
            ...bg,
            ...(typeof data.toolSteps === 'number' ? { toolSteps: data.toolSteps } : {}),
            ...(typeof data.detail === 'string' ? { detail: data.detail } : {}),
            ...(typeof data.preview === 'string' ? { preview: data.preview } : {}),
            ...(Array.isArray(data.pageIds) ? { pageIds: data.pageIds as string[], pageId: (data.pageIds[0] as string) ?? null } : {}),
          };
        }),
      );
    };

    const onDelta = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (!data) return;
      const runId = typeof data.runId === 'string' ? data.runId : '';
      const msgId = typeof data.assistantMessageId === 'string' ? data.assistantMessageId : '';
      const fullContent = typeof data.content === 'string' ? data.content : null;
      const deltaText = typeof data.delta === 'string' ? data.delta : '';
      const route = typeof data.route === 'string' && data.route ? data.route : undefined;
      const routeLabel = typeof data.routeLabel === 'string' && data.routeLabel ? data.routeLabel : undefined;

      if (!runId && !msgId) return;
      setMessageState((prev) => ({
        ...prev,
        messages: patchMessageByTarget(prev.messages, msgId, runId, (m) => ({
          ...m,
          status: 'running',
          content: fullContent !== null ? fullContent : `${m.content}${deltaText}`,
          ...(route ? { route, routeSource: data.routeSource as AssistantMessage['routeSource'] } : {}),
          ...(routeLabel ? { routeLabel } : {}),
        })),
      }));
    };

    const onStatus = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (!data) return;
      const kind = typeof data.kind === 'string' ? data.kind : 'turn';
      const detail = typeof data.statusDetail === 'string'
        ? data.statusDetail
        : (typeof data.detail === 'string' ? data.detail : '');
      if (kind === 'compact') {
        setCompacting(true);
        setCompactStatusText(detail || '正在压缩上下文…');
        return;
      }
      const runId = typeof data.runId === 'string' ? data.runId : '';
      const msgId = typeof data.assistantMessageId === 'string' ? data.assistantMessageId : '';
      const route = typeof data.route === 'string' && data.route ? data.route : undefined;
      const routeLabel = typeof data.routeLabel === 'string' && data.routeLabel ? data.routeLabel : undefined;
      const incomingToolCalls = Array.isArray(data.toolCalls) ? (data.toolCalls as AssistantMessage['toolCalls']) : undefined;

      if (!runId && !msgId) return;
      setMessageState((prev) => ({
        ...prev,
        messages: patchMessageByTarget(prev.messages, msgId, runId, (m) => ({
          ...m,
          status: m.status === 'pending' ? 'running' : m.status,
          statusDetail: detail,
          ...(route ? { route, routeSource: data.routeSource as AssistantMessage['routeSource'] } : {}),
          ...(routeLabel ? { routeLabel } : {}),
          ...(incomingToolCalls ? { toolCalls: incomingToolCalls } : {}),
        })),
      }));
    };

    const onComplete = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (!data) return;
      const kind = typeof data.kind === 'string' ? data.kind : 'turn';
      if (kind === 'compact') {
        setCompacting(false);
        setCompactStatusText(null);
        if (typeof data.compactSummary === 'string') {
          setCompactSummary(data.compactSummary);
        }
        if (typeof data.compactCursor === 'number') {
          setCompactCursor(data.compactCursor);
        }
        if (data.board && typeof data.board === 'object') {
          setBoard(data.board as AssistantBoardDoc);
        }
        if (data.status === 'done') {
          onFlashStatus('上下文已压缩');
        }
        return;
      }

      if (typeof data.runId === 'string' && data.runId) {
        setCancelingRunId((cur) => (cur === data.runId ? null : cur));
      } else {
        setCancelingRunId(null);
      }
      if (data.message && typeof data.message === 'object') {
        const finalMsg = data.message as AssistantMessage;
        const isNew = !messageIdsRef.current.has(finalMsg.id);
        messageIdsRef.current.add(finalMsg.id);
        if (isNew && !autoScrollRef.current) {
          setHasUnreadBelow(true);
        }
        setMessageState((prev) => {
          const nextMessages = upsertMessages(prev.messages, [finalMsg]);
          const added = Math.max(0, nextMessages.length - prev.messages.length);
          return {
            ...prev,
            messages: nextMessages,
            total: Math.max(nextMessages.length, prev.total + added),
          };
        });
      }
      if (typeof data.compactSummary === 'string') {
        setCompactSummary(data.compactSummary);
      }
      if (typeof data.compactCursor === 'number') {
        setCompactCursor(data.compactCursor);
      }
      if (data.board && typeof data.board === 'object') {
        setBoard(data.board as AssistantBoardDoc);
      }
      if (revealRef.current && data.secretBoard && typeof data.secretBoard === 'object') {
        setSecretBoard(data.secretBoard as AssistantBoardDoc);
      }
    };

    const onRouteChanged = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (data && typeof data.selectedRoute === 'string' && data.selectedRoute) {
        setSelectedRoute(data.selectedRoute);
      }
    };

    const onBoardUpdated = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (data && data.board && typeof data.board === 'object') {
        setBoard(data.board as AssistantBoardDoc);
      }
    };

    const onSysctxUpdated = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (data && data.sysctx && typeof data.sysctx === 'object') {
        setSysctx(data.sysctx as AssistantBoardDoc);
      }
    };

    const onSecretBoardUpdated = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (revealRef.current && data && data.board && typeof data.board === 'object') {
        setSecretBoard(data.board as AssistantBoardDoc);
      }
    };

    const onSchedulesUpdated = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (data && Array.isArray(data.schedules)) {
        setSchedules(data.schedules as AssistantScheduleItem[]);
      }
    };

    const onSessionCleared = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (!data) return;
      resetConversation();
      if (data.session && typeof data.session === 'object') {
        const s = data.session as AssistantSessionDoc;
        if (s.selectedRoute) setSelectedRoute(s.selectedRoute);
      }
    };

    es.addEventListener('messages_secret_changed', evt => {
      const data = parseJson(evt.data);
      if (!data || !Array.isArray(data.messages)) return;
      replacePrivate(data.messages as AssistantMessage[]);
      setCompactSummary(String(data.compactSummary || ''));
      setCompactCursor(Number(data.compactCursor) || 0);
    });
    es.addEventListener('init', onInit);
    es.addEventListener('runner_status', onRunnerStatus);
    es.addEventListener('turn_created', onTurnCreated);
    es.addEventListener('turn_demoted', onTurnDemoted);
    es.addEventListener('interact_wake', onInteractWake);
    es.addEventListener('backgrounds_changed', onBackgroundsChanged);
    es.addEventListener('background_progress', onBackgroundProgress);
    es.addEventListener('delta', onDelta);
    es.addEventListener('status', onStatus);
    es.addEventListener('complete', onComplete);
    es.addEventListener('route_changed', onRouteChanged);
    es.addEventListener('board_updated', onBoardUpdated);
    es.addEventListener('sysctx_updated', onSysctxUpdated);
    es.addEventListener('secret_board_updated', onSecretBoardUpdated);
    es.addEventListener('schedules_updated', onSchedulesUpdated);
    es.addEventListener('session_cleared', onSessionCleared);

    return () => {
      es.close();
    };
  }, [applyStateSnapshot, onFlashStatus, includeSecret, replacePrivate, onFilesChanged, resetConversation, refreshBackgrounds, selectedAgentId]);

  // 手机锁屏切回页面时静默刷新一次完整状态，保证不丢半截流式内容
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        void loadState({ silent: true });
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [loadState]);

  // 从已向下滚动的其他页签切入时归零外层窗口滚动
  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  const syncTimelineTopState = useCallback((el?: HTMLDivElement | null) => {
    const target = el ?? timelineRef.current;
    if (!target) return;
    const noOverflow = target.scrollHeight <= target.clientHeight + NO_OVERFLOW_EPSILON;
    const isAtTop = target.scrollTop <= TOP_LOAD_MORE_THRESHOLD || noOverflow;
    setAtTimelineTop((prev) => (prev === isAtTop ? prev : isAtTop));
  }, []);

  const scrollTimelineToBottom = useCallback(() => {
    const el = timelineRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
    syncTimelineTopState(el);
  }, [syncTimelineTopState]);

  // 历史消息前插后，在浏览器绘制前立即恢复滚动锚点，保持原消息停留在视口同一位置
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    const el = timelineRef.current;
    if (!anchor || !el) return;
    prependAnchorRef.current = null;
    autoScrollRef.current = false;
    const heightDiff = el.scrollHeight - anchor.scrollHeight;
    el.scrollTop = Math.max(0, anchor.scrollTop + heightDiff);
    lastScrollTopRef.current = el.scrollTop;
    syncTimelineTopState(el);
  }, [prependSeq, syncTimelineTopState]);

  // 流式输出与状态更新时仅在内部容器贴底（用户手动向上滚动查看历史时不强行打断）
  useEffect(() => {
    if (subView !== 'chat') return;
    if (!autoScrollRef.current) {
      syncTimelineTopState();
      return;
    }
    scrollTimelineToBottom();
  }, [subView, messages, loading, isGenerating, compactStatusText, loadError, actionError, scrollTimelineToBottom, syncTimelineTopState]);

  // 监听时间线容器与内容区尺寸变化（停止栏显隐、输入框多行增高、顶栏授权卡、KaTeX/代码块撑高）
  useEffect(() => {
    if (subView !== 'chat') return;
    if (typeof ResizeObserver === 'undefined') return;
    const timelineEl = timelineRef.current;
    const innerEl = timelineInnerRef.current;
    if (!timelineEl && !innerEl) return;

    let rafId: number | null = null;
    const syncBottom = () => {
      if (!autoScrollRef.current) {
        syncTimelineTopState();
        return;
      }
      scrollTimelineToBottom();
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        if (autoScrollRef.current) {
          scrollTimelineToBottom();
        } else {
          syncTimelineTopState();
        }
      });
    };

    const observer = new ResizeObserver(syncBottom);
    if (timelineEl) observer.observe(timelineEl);
    if (innerEl) observer.observe(innerEl);

    return () => {
      observer.disconnect();
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [subView, scrollTimelineToBottom, syncTimelineTopState]);

  const handleTimelineScroll = useCallback(() => {
    stopPress();
    const el = timelineRef.current;
    if (!el) return;
    const currentTop = el.scrollTop;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = currentTop;

    const distanceFromBottom = el.scrollHeight - currentTop - el.clientHeight;
    if (distanceFromBottom < AUTO_SCROLL_BOTTOM_THRESHOLD) {
      autoScrollRef.current = true;
      setHasUnreadBelow(false);
    } else if (currentTop < prevTop) {
      autoScrollRef.current = false;
    }
    syncTimelineTopState(el);
  }, [syncTimelineTopState, stopPress]);

  const handleJumpToBottom = useCallback(() => {
    autoScrollRef.current = true;
    setHasUnreadBelow(false);
    scrollTimelineToBottom();
  }, [scrollTimelineToBottom]);

  const handleLoadMore = useCallback(async () => {
    if (loadingMoreRef.current || !hasMoreMessages) return;
    const oldestId = messages[0]?.id;
    if (!oldestId) return;

    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreError(null);
    autoScrollRef.current = false;
    const capturedEpoch = sessionEpochRef.current;

    try {
      let before = oldestId;
      let res: AssistantMessagesResponse;
      const pages: AssistantMessage[] = [];
      do {
        res = await fetchAssistantMessages({ agentId: selectedAgentId, before, includeSecret, limit: ASSISTANT_MESSAGE_PAGE_SIZE });
        if (capturedEpoch !== sessionEpochRef.current) return;
        pages.unshift(...res.messages);
        if (!res.oldestMessageId || res.oldestMessageId === before) break;
        before = res.oldestMessageId;
      } while (!includeSecret && res.hasMore && res.messages.length && res.messages.every(m => m.secret));
      res = { ...res, messages: pages };
      if (capturedEpoch !== sessionEpochRef.current) return;
      const el = timelineRef.current;
      if (el) {
        prependAnchorRef.current = {
          scrollHeight: el.scrollHeight,
          scrollTop: el.scrollTop,
        };
      }
      setMessageState((prev) => prependHistoryMessages(prev, res));
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      if (capturedEpoch !== sessionEpochRef.current) return;
      setLoadMoreError(err instanceof ApiError ? err.message : '加载历史消息失败，请重试。');
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [hasMoreMessages, messages, includeSecret, selectedAgentId]);

  const timelineItems = useMemo(() => buildTimelineItems(messages, includeSecret, pair), [messages, includeSecret, pair]);
  useLayoutEffect(() => {
    if (!pair) return;
    if (!messages.some(m => m.secret && m.runId === pair.runId && (m.id === pair.userId || m.id === pair.replyId))) hide();
  }, [messages, pair, hide]);

  // 输入框自适应高度
  const syncTextareaHeight = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(144, Math.max(28, ta.scrollHeight))}px`;
  }, []);

  useLayoutEffect(() => {
    if (subView !== 'chat') return;
    syncTextareaHeight();
    if (autoScrollRef.current) scrollTimelineToBottom();
  }, [subView, inputText, syncTextareaHeight]);

  const handleRouteChange = useCallback(
    async (nextRoute: string) => {
      const prevRoute = selectedRoute;
      setSelectedRoute(nextRoute);
      setActionError(null);
      setRouteSaving(true);
      try {
        const res = await selectAssistantRoute({ agentId: selectedAgentId, route: nextRoute, csrfToken });
        setSelectedRoute(res.selectedRoute);
        onFlashStatus(`已切换至 ${getAssistantRouteLabel(res.selectedRoute, routesRef.current)}`);
      } catch (err) {
        if (err instanceof NotLoggedInError) return;
        setSelectedRoute(prevRoute);
        setActionError(err instanceof ApiError ? err.message : '切换模型失败，请重试。');
      } finally {
        setRouteSaving(false);
      }
    },
    [csrfToken, onFlashStatus, selectedAgentId, selectedRoute],
  );

  const handleAddFiles = useCallback((picked: File[]) => {
    if (picked.length === 0) return;
    const used = draftTasks.filter((t) => t.status !== 'error').length;
    const slots = Math.max(0, MAX_ASSISTANT_ATTACHMENTS - used);
    if (picked.length > slots) {
      setActionError(`单条消息最多携带 ${MAX_ASSISTANT_ATTACHMENTS} 个附件。`);
    } else {
      setActionError(null);
    }
    const accepted = picked.slice(0, slots).map((f) =>
      f.name ? f : new File([f], buildPastedFileName(f.type), { type: f.type }),
    );
    // 聊天里上传的文件一律归入云盘 temp 文件夹组。
    uploadQueue.addFiles(accepted, { group: ASSISTANT_CHAT_UPLOAD_GROUP });
  }, [draftTasks, uploadQueue]);

  const handleInputPaste = useCallback((e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = Array.from(e.clipboardData?.files ?? []);
    if (pasted.length === 0) return;
    // 剪贴板仅含文件/截图时拦截默认粘贴；同时含文本时保留文本粘贴。
    if (!e.clipboardData.getData('text/plain')) e.preventDefault();
    handleAddFiles(pasted);
  }, [handleAddFiles]);

  const hasFilesInDrag = (e: ReactDragEvent<HTMLElement>) =>
    Array.from(e.dataTransfer?.types ?? []).includes('Files');

  const handleSend = useCallback(async () => {
    if (isDesktopMirror) return;
    const submittedText = inputText;
    const trimmed = submittedText.trim();
    const attachmentRefs = readyAttachments.map((t) => ({ fileId: (t.file as FileManifestItem).id }));
    if (routeSaving || !selected || (!trimmed && attachmentRefs.length === 0) || sending || isPrivacyLockedTurn || hasUploadingAttachment) return;
    if (trimmed.length > MAX_ASSISTANT_MESSAGE_CHARS) {
      setActionError(`单条消息不能超过 ${MAX_ASSISTANT_MESSAGE_CHARS} 字符。`);
      return;
    }
    const ticket = armed && !includeSecret ? begin() : null;
    if (ticket) setInputText('');
    setSending(true);
    setActionError(null);
    autoScrollRef.current = true;
    setHasUnreadBelow(false);
    scrollTimelineToBottom();
    try {
      const epoch = sessionEpochRef.current;
      const res = await postAssistantMessage({
        agentId: selectedAgentId,
        secret: includeSecret || !!ticket,
        oneShot: !!ticket,
        content: trimmed,
        route: selected.id,
        ...(attachmentRefs.length > 0 ? { attachments: attachmentRefs } : {}),
        csrfToken,
      });
      if (ticket) {
        setArmed(false);
        accept(ticket, res, trimmed, readyAttachments.map(task => task.name));
      }
      setInputText((cur) => (cur === submittedText ? '' : cur));
      for (const task of readyAttachments) removeDraft(task.key);
      if (epoch !== sessionEpochRef.current) return;
      setMessageState((prev) => {
        const nextMessages = applyTurnCreated(prev.messages, {
          runId: res.runId,
          replacesRunId: res.replacesRunId ?? null,
          incoming: [res.userMessage, res.assistantMessage],
          fromHttp: true,
        });
        const added = Math.max(0, nextMessages.length - prev.messages.length);
        return {
          ...prev,
          messages: nextMessages,
          total: Math.max(nextMessages.length, prev.total + added),
        };
      });
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      if (ticket) {
        if (ticket.controller.signal.aborted) return;
        setInputText(submittedText);
        hide();
      }
      setActionError(err instanceof ApiError ? err.message : '发送失败，请重试。');
    } finally {
      setSending(false);
    }
  }, [csrfToken, includeSecret, isDesktopMirror, hasUploadingAttachment, inputText, isPrivacyLockedTurn, readyAttachments, scrollTimelineToBottom, selected, selectedAgentId, sending, armed, accept, begin, hide, routeSaving, removeDraft, setInputText]);

  const handleCancel = useCallback(async () => {
    const targetRunId = activeAssistantMsg?.runId;
    if (!targetRunId || cancelingRunId === targetRunId) return;
    setCancelingRunId(targetRunId);
    setActionError(null);
    try {
      const res = await cancelAssistantRun({
        agentId: selectedAgentId,
        runId: targetRunId,
        csrfToken,
      });
      if (res.status === 'canceled') {
        setMessageState((prev) => ({
          ...prev,
          messages: prev.messages.map((m) =>
            m.id === activeAssistantMsg.id
              ? { ...m, status: 'canceled', statusDetail: '' }
              : m,
          ),
        }));
        setCancelingRunId((cur) => (cur === targetRunId ? null : cur));
        onFlashStatus('已停止生成');
      } else {
        onFlashStatus('正在停止生成…');
      }
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setCancelingRunId((cur) => (cur === targetRunId ? null : cur));
      setActionError(err instanceof ApiError ? err.message : '停止生成失败，请重试。');
    }
  }, [activeAssistantMsg, cancelingRunId, csrfToken, onFlashStatus, selectedAgentId]);

  const handleTriggerCompact = useCallback(async () => {
    if (compacting || messages.length === 0) return;
    setCompacting(true);
    setActionError(null);
    setCompactStatusText('正在请求压缩上下文…');
    try {
      await compactAssistantSession({ agentId: selectedAgentId, clearMessages: false, csrfToken });
      onFlashStatus('已触发上下文压缩');
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setCompacting(false);
      setCompactStatusText(null);
      setActionError(err instanceof ApiError ? err.message : '压缩上下文失败，请重试。');
    }
  }, [compacting, csrfToken, messages.length, onFlashStatus, selectedAgentId]);

  const handleConfirmClear = useCallback(async () => {
    if (clearing) return;
    setClearing(true);
    setActionError(null);
    try {
      await compactAssistantSession({ agentId: selectedAgentId, clearMessages: true, csrfToken });
      resetConversation();
      setClearDialogOpen(false);
      onFlashStatus('已清空对话（态势板已保留）');
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setActionError(err instanceof ApiError ? err.message : '清空对话失败，请重试。');
    } finally {
      setClearing(false);
    }
  }, [clearing, csrfToken, onFlashStatus, resetConversation, selectedAgentId]);

  const boardUnavailable = loading || Boolean(loadError);
  const getDocForTab = useCallback((tab: BoardModalTab): AssistantBoardDoc => {
    if (tab === 'secret') return secretBoard;
    if (tab === 'sysctx') return sysctx;
    return board;
  }, [board, secretBoard, sysctx]);

  const handleCloseBoard = useCallback(() => {
    setBoardOpen(false);
    setBoardDraft('');
    setBoardSummaryDraft('');
    setBoardBaseVersion(0);
    setBoardError(null);
    setHistoryTarget(null);
  }, []);

  const handleOpenBoard = useCallback((preferredTab?: BoardModalTab) => {
    if (boardUnavailable) return;
    const initialTab: BoardModalTab =
      preferredTab && (preferredTab !== 'secret' || includeSecret)
        ? preferredTab
        : (includeSecret ? 'secret' : 'normal');
    const target = getDocForTab(initialTab);
    setBoardTab(initialTab);
    setBoardBaseVersion(target.version);
    setBoardDraft(target.content);
    setBoardSummaryDraft('');
    setBoardError(null);
    setBoardOpen(true);
  }, [boardUnavailable, getDocForTab, includeSecret]);

  const handleSwitchBoardTab = useCallback((nextTab: BoardModalTab) => {
    if (nextTab === 'secret' && !includeSecret) return;
    if (nextTab === boardTab) return;
    const target = getDocForTab(nextTab);
    setBoardTab(nextTab);
    setBoardBaseVersion(target.version);
    setBoardDraft(target.content);
    setBoardSummaryDraft('');
    setBoardError(null);
  }, [boardTab, getDocForTab, includeSecret]);

  const activeBoardMaxChars = boardTab === 'sysctx' ? MAX_ASSISTANT_SYSCTX_CHARS : MAX_ASSISTANT_SHAREBOARD_CHARS;

  const handleSaveBoard = useCallback(async () => {
    if (boardSaving) return;
    const savingTab: BoardModalTab =
      boardTab === 'secret' && includeSecret
        ? 'secret'
        : boardTab === 'sysctx'
          ? 'sysctx'
          : 'normal';
    const maxChars = savingTab === 'sysctx' ? MAX_ASSISTANT_SYSCTX_CHARS : MAX_ASSISTANT_SHAREBOARD_CHARS;
    if (boardDraft.length > maxChars) {
      setBoardError(`${savingTab === 'sysctx' ? '私有设定' : '态势板'}内容不能超过 ${maxChars} 字符。`);
      return;
    }
    setBoardSaving(true);
    setBoardError(null);
    const summary = boardSummaryDraft.trim() || undefined;
    try {
      if (savingTab === 'sysctx') {
        const res = await saveAssistantSysctx({
          agentId: selectedAgentId,
          content: boardDraft,
          ifVersion: boardBaseVersion,
          summary,
          csrfToken,
        });
        setSysctx(res.sysctx);
        onFlashStatus('私有设定已保存');
      } else {
        const res = await saveAssistantBoard({
          agentId: selectedAgentId,
          content: boardDraft,
          ifVersion: boardBaseVersion,
          summary,
          scope: savingTab,
          includeSecret: savingTab === 'secret',
          csrfToken,
        });
        if (savingTab === 'secret') {
          if (revealRef.current) setSecretBoard(res.board);
          onFlashStatus('私密态势板已保存');
        } else {
          setBoard(res.board);
          onFlashStatus('普通态势板已保存');
        }
      }
      handleCloseBoard();
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setBoardError(err instanceof ApiError ? err.message : '保存失败，请重试。');
    } finally {
      setBoardSaving(false);
    }
  }, [boardBaseVersion, boardDraft, boardSaving, boardSummaryDraft, boardTab, csrfToken, handleCloseBoard, includeSecret, onFlashStatus, selectedAgentId]);

  const historyDrawerAdapter = useMemo<HistoryDrawerAdapter | null>(() => {
    if (!historyTarget) return null;
    if (historyTarget === 'secret' && !includeSecret) return null;
    const doc = getDocForTab(historyTarget);
    const agentLabel = selectedAgent.title || selectedAgentId;
    if (historyTarget === 'sysctx') {
      return {
        adapterKey: `assistant:${selectedAgentId}:sysctx`,
        title: `私有设定 · ${agentLabel}`,
        currentVersion: doc.version,
        fetchHistory: () => fetchAssistantSysctxHistory({ agentId: selectedAgentId }),
        fetchVersion: (version) => fetchAssistantSysctxVersion({ agentId: selectedAgentId, version }),
        fetchDiff: (params) => fetchAssistantSysctxDiff({ agentId: selectedAgentId, ...params }),
        restoreVersion: async (targetVersion) => {
          const res = await restoreAssistantSysctx({
            agentId: selectedAgentId,
            version: targetVersion,
            ifVersion: doc.version,
            csrfToken,
          });
          setSysctx(res.sysctx);
          if (boardTabRef.current === 'sysctx') {
            setBoardDraft(res.sysctx.content);
            setBoardBaseVersion(res.sysctx.version);
            setBoardError(null);
          }
          setHistoryTarget(null);
          onFlashStatus(`已恢复私有设定至 v${targetVersion}`);
        },
      };
    }
    const scope: 'normal' | 'secret' = historyTarget === 'secret' ? 'secret' : 'normal';
    const isSecretScope = scope === 'secret';
    return {
      adapterKey: `assistant:${selectedAgentId}:board:${scope}`,
      title: `${isSecretScope ? '私密态势板' : '普通态势板'} · ${agentLabel}`,
      currentVersion: doc.version,
      fetchHistory: () => fetchAssistantBoardHistory({
        agentId: selectedAgentId,
        scope,
        includeSecret: isSecretScope,
      }),
      fetchVersion: (version) => fetchAssistantBoardVersion({
        agentId: selectedAgentId,
        version,
        scope,
        includeSecret: isSecretScope,
      }),
      fetchDiff: (params) => fetchAssistantBoardDiff({
        agentId: selectedAgentId,
        ...params,
        scope,
        includeSecret: isSecretScope,
      }),
      restoreVersion: async (targetVersion) => {
        const res = await restoreAssistantBoard({
          agentId: selectedAgentId,
          version: targetVersion,
          ifVersion: doc.version,
          scope,
          includeSecret: isSecretScope,
          csrfToken,
        });
        if (isSecretScope) {
          if (revealRef.current) setSecretBoard(res.board);
        } else {
          setBoard(res.board);
        }
        if (boardTabRef.current === scope) {
          setBoardDraft(res.board.content);
          setBoardBaseVersion(res.board.version);
          setBoardError(null);
        }
        setHistoryTarget(null);
        onFlashStatus(`已恢复${isSecretScope ? '私密态势板' : '普通态势板'}至 v${targetVersion}`);
      },
    };
  }, [csrfToken, getDocForTab, historyTarget, includeSecret, onFlashStatus, selectedAgent.title, selectedAgentId]);

  const handleInputKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key !== 'Enter') return;
      if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
      const nativeEvt = e.nativeEvent as KeyboardEvent;
      if (isComposingRef.current || nativeEvt.isComposing || nativeEvt.keyCode === 229) {
        return;
      }
      e.preventDefault();
      void handleSend();
    },
    [handleSend],
  );

  const handleScheduleTurnTriggered = useCallback(
    (userMessage: AssistantMessage, assistantMessage: AssistantMessage) => {
      setMessageState((prev) => {
        const nextMessages = upsertMessages(prev.messages, [userMessage, assistantMessage]);
        const added = Math.max(0, nextMessages.length - prev.messages.length);
        return {
          ...prev,
          messages: nextMessages,
          total: Math.max(nextMessages.length, prev.total + added),
        };
      });
    },
    [],
  );

  const lockLabel = includeSecret ? '退出私密模式' : armed ? '取消单轮私密' : '仅下一轮设为私密';
  const agentBar = (
    <div className="wrap agent-bar__inner" data-testid="assistant-agent-bar">
      <div className="agent-bar__tabs" role="tablist" aria-label="长期助手切换">
        {agents.map((agent) => {
          const active = agent.agentId === selectedAgentId;
          const isOnline = active ? runner.online : agent.online;
          const isWin = agent.hostKind === 'windows';
          const statusTitle = isWin
            ? `桌面助手镜像${agent.lastSeenAt ? ` · 最近同步 ${formatUpdatedAt(agent.lastSeenAt)}` : ''}`
            : (isOnline ? 'Runner 在线' : 'Runner 离线');
          return (
            <button
              key={agent.agentId}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`agent-tab-${agent.agentId}`}
              data-host-kind={agent.hostKind}
              className={`agent-pill${active ? ' is-active' : ''}${isWin ? ' is-windows' : ''}`}
              title={`${agent.title} (${agent.agentId}) · ${statusTitle}`}
              onClick={() => handleSelectAgent(agent.agentId)}
            >
              <Icon name={agentHostIcon(agent.hostKind)} />
              <span className="agent-pill__title">{agent.title}</span>
              <span
                className={`agent-pill__dot${isWin ? ' is-mirror' : isOnline ? ' is-online' : ' is-offline'}`}
                aria-hidden="true"
              />
            </button>
          );
        })}
      </div>
      <button
        type="button"
        className="agent-add-btn"
        data-testid="agent-create-btn"
        title="新建长期助手"
        aria-label="新建长期助手"
        onClick={handleOpenCreateAgent}
      >
        <Icon name="plus" />
        <span>新建</span>
      </button>
    </div>
  );

  const header = <DeskHeader agentBar={agentBar} settings={
    <Menu id="settings" label="设置" className={`picker settings${includeSecret ? ' on' : ''}`} icon="gear">
      <Action icon="lockIcon" tone="primary" pressed={includeSecret} testId="secret-mode" disabled={sending || subView !== 'chat'}
        hint={includeSecret ? '退出后隐藏所有私密消息' : '查看全部私密消息'} onClick={() => switchView(!includeSecret)}>
        {includeSecret ? '退出私密模式' : '私密模式'}
      </Action>
      <hr/>
      <Action icon="workers" testId="assistant-bg-drawer-btn" disabled={subView !== 'chat'} onClick={handleOpenBgDrawer}>
        后台{activeWorkerCount > 0 ? ` ${activeWorkerCount}` : (activeCompactBg ? ' 压缩中' : '')}
      </Action>
      <Action icon="detail" testId="assistant-detail-mode-toggle" pressed={detailMode} disabled={detailModeProp !== undefined}
        onClick={toggleDetailMode}>详细模式</Action>
      <Action icon="calendar" testId="assistant-schedules-btn" onClick={() => onChangeSubView(subView === 'chat' ? 'schedules' : 'chat')}>
        {subView === 'chat' ? `计划任务 (${activeScheduleCount})` : '返回对话'}
      </Action>
      <Action icon="board" disabled={boardUnavailable || subView !== 'chat'} onClick={() => handleOpenBoard()}>态势板 (Board)</Action>
      <Action icon="compact" disabled={compacting || isDesktopMirror || !messages.length || subView !== 'chat'} onClick={handleTriggerCompact}>
        {compacting ? '压缩中…' : '压缩上下文'}
      </Action>
      <hr/>
      <Action icon="trash" tone="danger" disabled={isClearBlocked || subView !== 'chat'} onClick={() => setClearDialogOpen(true)}>清空</Action>
      <hr/>
      <div className="menuTitle">{account?.name} · {selectedAgent.title} · {isDesktopMirror ? '桌面镜像' : runner.online ? 'Runner 在线' : 'Runner 离线'}
        {!isDesktopMirror && !runner.routesReported && ' · 尚未上报模型'}{quotaText && <div>{quotaText}</div>}
      </div>
      <Action icon="refresh" onClick={() => { void loadAgents(); void loadState(); }}>刷新</Action>
      <Action icon="lockIcon" onClick={redirectToLogin}>登录 / 切换账号</Action>
    </Menu>
  }>
    <RoutePickers choices={routes} selected={selected} onChange={handleRouteChange} disabled={routeSaving || noChoices || isDesktopMirror}/>
  </DeskHeader>;

  const privateActions = (msg: AssistantMessage) => {
    const all = messages.filter(m => m.runId === msg.runId).every(m => m.secret);
    return <Menu label={msg.role === 'user' ? '消息更多操作' : '回复更多操作'}>
      <div className="menuTitle">{formatUpdatedAt(msg.completedAt || msg.createdAt)}</div>
      <Action icon="single" hint={msg.role === 'user' ? '仅这条消息' : '仅这条回复'} disabled={isSecretMutateBlocked}
        onClick={() => changeSecret(msg, true, !msg.secret)}>{msg.secret ? '解除私密' : '设为私密'}</Action>
      <hr/>
      <Action icon="pair" hint="本轮提问和回复" disabled={isSecretMutateBlocked}
        onClick={() => changeSecret(msg, false, !all)}>{all ? '整轮解除私密' : '整轮设为私密'}</Action>
      {msg.secret && <>
        <hr/>
        <div className="menuTitle">助手可见摘要：{msg.redactedContent}</div>
        <Action icon="refresh" disabled={isSecretMutateBlocked} onClick={() => changeSecret(msg, false, true, true)}>重新脱敏</Action>
      </>}
    </Menu>;
  };

  if (subView === 'schedules') {
    return (
      <SchedulesView
        agentId={selectedAgentId}
        header={header}
        schedules={schedules}
        loading={loading}
        csrfToken={csrfToken}
        routes={noChoices ? [] : choices}
        statusMessage={statusMessage}
        onBackToChat={() => onChangeSubView('chat')}
        onRefresh={refreshSchedules}
        onSchedulesChange={setSchedules}
        onTurnTriggered={handleScheduleTurnTriggered}
        onFlashStatus={onFlashStatus}
      />
    );
  }

  return (
    <div
      data-chat=""
      className={`page-shell assistant-shell${shellDragActive ? ' is-drag-active' : ''}`}
      onDragEnter={(e) => {
        if (!hasFilesInDrag(e)) return;
        e.preventDefault();
        shellDragDepthRef.current += 1;
        setShellDragActive(true);
      }}
      onDragOver={(e) => {
        if (!hasFilesInDrag(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(e) => {
        if (!hasFilesInDrag(e)) return;
        shellDragDepthRef.current = Math.max(0, shellDragDepthRef.current - 1);
        if (shellDragDepthRef.current === 0) setShellDragActive(false);
      }}
      onDrop={(e) => {
        if (!hasFilesInDrag(e)) return;
        e.preventDefault();
        shellDragDepthRef.current = 0;
        setShellDragActive(false);
        handleAddFiles(Array.from(e.dataTransfer.files));
      }}
    >
      {header}

      <div
        ref={timelineRef}
        className="assistant-timeline" aria-label="聊天记录"
        onScroll={handleTimelineScroll}
      >
        <div ref={timelineInnerRef} id="feed" className="wrap assistant-timeline__inner">
          {loadError && (
            <div className="alert-banner alert-banner--error" role="alert">
              <span>{loadError}</span>
              <button
                type="button"
                className="btn btn--secondary btn--xs"
                onClick={() => void loadState()}
              >
                重试
              </button>
            </div>
          )}

          {actionError && (
            <div className="alert-banner alert-banner--error" role="alert">
              <span>{actionError}</span>
              <button
                type="button"
                className="btn btn--ghost btn--xs"
                onClick={() => setActionError(null)}
              >
                关闭
              </button>
            </div>
          )}

          {compactStatusText && (
            <div className="assistant-compact-banner" role="status">
              {compactStatusText}
            </div>
          )}

          {loading ? (
            <div className="skeleton-list" aria-label="正在加载对话">
              <div className="skeleton-card" />
              <div className="skeleton-card skeleton-card--tall" />
            </div>
          ) : messages.length === 0 ? (
            <div className="empty assistant-empty">
              <span className="avatar"><Icon name={agentHostIcon(selectedAgent.hostKind)}/></span>
              <b>{isDesktopMirror ? `${selectedAgent.title} · 远端镜像` : '今天想聊点什么？'}</b>
              <p>
                {isDesktopMirror
                  ? '该助手运行于本地 Windows 客户端，同步的对话与工具调用轨迹将显示在此处。'
                  : '在下方输入消息，开始新对话。'}
              </p>
              {(board.content.trim() || sysctx.content.trim()) && (
                <button
                  type="button"
                  className="btn btn--secondary btn--compact"
                  disabled={boardUnavailable}
                  onClick={() => handleOpenBoard()}
                >
                  查看当前态势板
                </button>
              )}
            </div>
          ) : (
            <>
              {hasMoreMessages && (
                <div className="assistant-load-more-slot">
                  {(atTimelineTop || loadingMore || loadMoreError) && (
                    <div className="assistant-load-more">
                      <button
                        type="button"
                        className="assistant-load-more__btn"
                        data-testid="assistant-load-more-btn"
                        aria-busy={loadingMore}
                        aria-label={
                          loadingMore
                            ? '正在加载更早的历史消息'
                            : `加载更多历史消息（已加载 ${messages.length} / ${totalMessages} 条）`
                        }
                        disabled={loadingMore}
                        onClick={() => void handleLoadMore()}
                      >
                        <svg
                          className={`assistant-load-more__icon${loadingMore ? ' is-spinning' : ''}`}
                          viewBox="0 0 20 20"
                          fill="none"
                          aria-hidden="true"
                        >
                          {loadingMore ? (
                            <path
                              d="M10 3a7 7 0 1 1-6.3 3.94"
                              stroke="currentColor"
                              strokeWidth="1.8"
                              strokeLinecap="round"
                            />
                          ) : (
                            <>
                              <path
                                d="M10 15V5"
                                stroke="currentColor"
                                strokeWidth="1.8"
                                strokeLinecap="round"
                              />
                              <path
                                d="M6.25 8.75 10 5l3.75 3.75"
                                stroke="currentColor"
                                strokeWidth="1.8"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            </>
                          )}
                        </svg>
                        <span>{loadingMore ? '加载中…' : '加载更多'}</span>
                      </button>
                      {loadMoreError && (
                        <div className="assistant-load-more__error" role="alert">
                          <span>{loadMoreError}</span>
                          <button
                            type="button"
                            className="btn btn--ghost btn--xs"
                            disabled={loadingMore}
                            onClick={() => void handleLoadMore()}
                          >
                            重试
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
              <div className="day assistant-messages">
                {timelineItems.map((item, index) => {
                  if (item.kind === 'secret') {
                    const { group } = item;
                    const { label, rounds } = describePrivateRun(group);
                    return <button type="button" key={group[0].id} className="assistant-private-card"
                      data-msg-id={group[0].id} data-secret-count={group.length} data-secret-rounds={rounds}
                      onClick={() => switchView(true)} title={`${label}（私密内容，开启私密模式查看原文）`}><Icon name="lockIcon"/>{label}</button>;
                  }
                  const { msg } = item;
                  const previous = timelineItems[index - 1];
                  const date = dayLabel(msg.createdAt);
                  const showDate = !previous || (previous.kind === 'msg' && date !== dayLabel(previous.msg.createdAt));
                  const isUser = msg.role === 'user';
                  const routeLabel = msg.routeLabel || getAssistantRouteLabel(msg.route, routes);
                  const isActive = !isUser && (msg.status === 'pending' || msg.status === 'running');
                  const isDemotedInPlace = !isUser && Boolean(msg.handoffFromBgId) && isActive;
                  const isBgDirectDone = !isUser && !isActive && (msg.triggerSource === 'handoff' || Boolean(msg.handoffFromBgId));
                  const isCompactAnchor = detailMode && Boolean(compactSnapshotMsgId && msg.id === compactSnapshotMsgId);
                  return (
                    <Fragment key={msg.id}>
                    {showDate && <div className="date">{date}</div>}
                    <div
                      className={`assistant-msg ${isUser ? 'assistant-msg--user me' : 'assistant-msg--assistant bot'}${msg.secret ? ' private' : ''}`}
                      data-msg-id={msg.id}
                      data-bg-id={msg.handoffFromBgId || undefined}
                      data-secret={msg.secret || undefined}
                      onPointerDown={e => {
                        if (e.pointerType === 'mouse') return;
                        stopPress();
                        const anchor = e.currentTarget.querySelector<HTMLButtonElement>('button.more');
                        longPress.current = window.setTimeout(() => {
                          if (!window.getSelection()?.toString()) anchor?.click();
                        }, 500);
                      }}
                      onPointerMove={stopPress} onPointerUp={stopPress} onPointerCancel={stopPress}
                      onContextMenu={e => {
                        if (window.getSelection()?.toString()) return;
                        e.preventDefault();
                        e.currentTarget.querySelector<HTMLButtonElement>('button.more')?.click();
                      }}
                      data-msg-role={msg.role}
                      data-msg-status={msg.status || 'done'}
                    >
                    {isUser ? (
                      <>
                      {privateActions(msg)}
                      <div className={`bubble assistant-bubble assistant-bubble--user${msg.triggerSource === 'schedule' ? ' assistant-bubble--scheduled' : ''}`}>
                        {msg.secret && <span className="badge"><Icon name="lockIcon"/>私密</span>}
                        {pair?.userId === msg.id && pair.fileNames.map((name, i) => (
                          <div key={i} className="preview-file"><Icon name="paperclip"/>{name}</div>
                        ))}
                        {msg.triggerSource === 'schedule' && (
                          <div className="assistant-schedule-tag" data-testid="schedule-msg-badge">
                            <Icon name="calendar"/>计划任务：{msg.scheduleTitle || msg.scheduleId || '定时触发'}
                          </div>
                        )}
                        {msg.content.trim() !== '' && (
                          <div className="assistant-user-text copy">{msg.content}</div>
                        )}
                        {msg.attachments && msg.attachments.length > 0 && (
                          <div className="assistant-msg-attachments">
                            {msg.attachments.map((att) => (
                              <AttachmentItem key={att.fileId} att={att} includeSecret={Boolean(includeSecret && msg.secret)} onOpen={onOpenFileById} />
                            ))}
                          </div>
                        )}
                      </div>
                      </>
                    ) : (
                      <>
                      <span className="avatar"><Icon name="spark"/></span>
                      <div className="meta">
                        <b>VisuHive</b>
                        <Source message={msg}/>
                        {msg.secret && <span className="badge"><Icon name="lockIcon"/>私密</span>}
                        {privateActions(msg)}
                      </div>
                      <div className="answer assistant-bubble assistant-bubble--assistant">
                        <div className="reply-status">
                          {msg.triggerSource === 'schedule' && (
                            <span className="assistant-schedule-pill">
                              <Icon name="calendar"/>计划任务：{msg.scheduleTitle || msg.scheduleId || '定时触发'}
                            </span>
                          )}
                          {isDemotedInPlace && (
                            <span
                              className="assistant-handoff-pill assistant-handoff-pill--live"
                              data-testid="assistant-demoted-badge"
                              title={msg.handoffFromBgId ? `后台任务：${msg.handoffFromBgId}` : undefined}
                            >
                              后台继续生成
                            </span>
                          )}
                          {isBgDirectDone && (
                            <span
                              className="assistant-handoff-pill"
                              data-testid="assistant-handoff-badge"
                              title={msg.handoffFromBgId ? `来自后台任务：${msg.handoffFromBgId}` : undefined}
                            >
                              后台任务完成
                            </span>
                          )}
                          {msg.status === 'canceled' && (
                            <span className="assistant-state-tag assistant-state-tag--canceled">
                              已停止
                            </span>
                          )}
                          {msg.status === 'error' && (
                            <span className="assistant-state-tag assistant-state-tag--error">
                              执行失败
                            </span>
                          )}
                          {isActive && (
                            <span className="assistant-state-tag assistant-state-tag--running">
                              生成中
                            </span>
                          )}
                        </div>

                        {isActive && (
                          <div className="assistant-streaming-bar" role="status">
                            <span className="assistant-pulse-dot" aria-hidden="true" />
                            <span className="assistant-streaming-bar__text">
                              {msg.statusDetail || `正在通过 ${routeLabel} 思考…`}
                            </span>
                          </div>
                        )}

                        {msg.content ? (
                          <div className="assistant-bubble__markdown">
                            <MarkdownViewer
                              payload={{ text: msg.content }}
                              emptyTitle=""
                              emptyDesc=""
                            />
                          </div>
                        ) : !isActive && msg.status === 'canceled' ? (
                          <p className="assistant-muted-note">已取消本次生成。</p>
                        ) : null}

                        {msg.attachments && msg.attachments.length > 0 && (
                          <div className="assistant-msg-attachments">
                            {msg.attachments.map((att) => (
                              <AttachmentItem key={att.fileId} att={att} includeSecret={Boolean(includeSecret && msg.secret)} onOpen={onOpenFileById} />
                            ))}
                          </div>
                        )}

                        {/* #29: unified detail panel; hidden when detailMode is off. */}
                        {detailMode && (
                          (msg.toolCalls && msg.toolCalls.length > 0)
                          || (msg.fileSummaries && msg.fileSummaries.length > 0)
                          || (msg.steerRecords && msg.steerRecords.length > 0)
                          || msg.triggerSource === 'handoff'
                          || Boolean(msg.handoffFromBgId)
                        ) && (
                          <details className="assistant-detail-panel" data-testid="assistant-detail-panel">
                            <summary className="assistant-detail-panel__summary">
                              <span>技术明细</span>
                              {msg.toolCalls && msg.toolCalls.length > 0 && (
                                <span className="assistant-detail-panel__chip">工具 {msg.toolCalls.length}</span>
                              )}
                              {msg.fileSummaries && msg.fileSummaries.length > 0 && (
                                <span className="assistant-detail-panel__chip">摘要 {msg.fileSummaries.length}</span>
                              )}
                              {msg.steerRecords && msg.steerRecords.length > 0 && (
                                <span className="assistant-detail-panel__chip">转交 {msg.steerRecords.length}</span>
                              )}
                              {(msg.triggerSource === 'handoff' || msg.handoffFromBgId) && (
                                <span className="assistant-detail-panel__chip">后台交接</span>
                              )}
                            </summary>
                            <div className="assistant-detail-panel__body">
                              {(msg.triggerSource === 'handoff' || msg.handoffFromBgId) && (
                                <div className="assistant-detail-section" data-testid="assistant-detail-handoff">
                                  <div className="assistant-detail-section__title">后台交接</div>
                                  <div className="assistant-detail-handoff-row">
                                    来源：{msg.handoffFromBgId || '后台任务'}
                                  </div>
                                </div>
                              )}
                              {msg.steerRecords && msg.steerRecords.length > 0 && (
                                <div className="assistant-detail-section" data-testid="assistant-detail-steers">
                                  <div className="assistant-detail-section__title">bg_steer 转交记录</div>
                                  <ul className="assistant-detail-list">
                                    {msg.steerRecords.map((rec, idx) => (
                                      <li key={`${rec.at}-${idx}`} className="assistant-detail-file-item">
                                        <span className="assistant-detail-file-item__id">
                                          {rec.mode === 'interrupt' ? 'interrupt (纠偏)' : 'followup (补充)'}
                                          {rec.at ? ` · ${formatUpdatedAt(rec.at)}` : ''}
                                        </span>
                                        <span className="assistant-detail-file-item__summary">{rec.summary}</span>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              )}
                              {msg.toolCalls && msg.toolCalls.length > 0 && (
                                <div className="assistant-detail-section" data-testid="assistant-detail-tools">
                                  <div className="assistant-detail-section__title">工具调用轨迹</div>
                                  <ul className="assistant-detail-list">
                                    {msg.toolCalls.map((tool, idx) => {
                                      const dur = formatToolDuration(tool.durationMs);
                                      return (
                                        <li key={tool.id || `${idx}-${tool.name}`} className="assistant-detail-tool-item">
                                          <div className="assistant-detail-tool-item__head">
                                            <span className="assistant-detail-tool-item__name">{tool.name}</span>
                                            {tool.status && (
                                              <span
                                                className={`assistant-detail-status assistant-detail-status--${tool.status}`}
                                              >
                                                {tool.status === 'error' ? '失败' : '成功'}
                                              </span>
                                            )}
                                            {dur && <span className="assistant-detail-tool-item__dur">{dur}</span>}
                                          </div>
                                          {tool.summary && (
                                            <div className="assistant-detail-tool-item__summary">{tool.summary}</div>
                                          )}
                                        </li>
                                      );
                                    })}
                                  </ul>
                                </div>
                              )}
                              {msg.fileSummaries && msg.fileSummaries.length > 0 && (
                                <div className="assistant-detail-section" data-testid="assistant-detail-files">
                                  <div className="assistant-detail-section__title">文件读取摘要</div>
                                  <ul className="assistant-detail-list">
                                    {msg.fileSummaries.map(({ fileId, summary }) => (
                                      <li key={fileId} className="assistant-detail-file-item">
                                        <span className="assistant-detail-file-item__id">{fileId}</span>
                                        <span className="assistant-detail-file-item__summary">{summary}</span>
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              )}
                            </div>
                          </details>
                        )}

                        {msg.status === 'error' && msg.error && (
                          <div className="assistant-msg-error" role="alert">
                            {msg.error}
                          </div>
                        )}
                      </div>
                      </>
                    )}
                    {isCompactAnchor && (
                      <div className="assistant-compact-anchor" data-testid="assistant-compact-snapshot-marker">
                        无感接班锚点 · {compactSnapshotMsgId} · Epoch #{interactEpoch}
                      </div>
                    )}
                  </div>
                  </Fragment>
                );
                })}
              </div>
            </>
          )}
        </div>
      </div>

      <footer className="assistant-composer">
        <div className="wrap">
          {hasUnreadBelow && (
            <div className="assistant-jump-bottom-wrap">
              <button
                type="button"
                className="btn btn--secondary btn--xs assistant-jump-bottom-btn"
                data-testid="assistant-scroll-bottom-btn"
                onClick={handleJumpToBottom}
              >
                ↓ 有新消息，回到底部
              </button>
            </div>
          )}
          {seconds > 0 && <div className="lock-status">
            <Icon name="lockIcon"/>本轮私密 · <span className="clock">{String(Math.floor(seconds / 60)).padStart(2, '0')}:{String(seconds % 60).padStart(2, '0')}</span> 后隐藏
            <button onClick={hide}><Icon name="eyeOff"/>立即隐藏</button>
          </div>}
          {isGenerating && (
            <div className="assistant-stop-row">
              <span className="assistant-stop-row__hint">
                {activeAssistantMsg?.statusDetail
                  || `正在通过 ${activeAssistantMsg?.routeLabel || getAssistantRouteLabel(selectedRoute, routes)} 生成回复…`}
                {!isPrivacyLockedTurn && '（可直接补充或插话）'}
              </span>
              <button
                type="button"
                className="btn btn--danger btn--compact"
                disabled={isCancelingCurrent}
                onClick={() => void handleCancel()}
              >
                {isCancelingCurrent ? '正在停止…' : '停止生成'}
              </button>
            </div>
          )}
          {isDesktopMirror && (
            <div className="desktop-mirror-banner" data-testid="desktop-mirror-banner" role="status">
              <div className="desktop-mirror-banner__head">
                <Icon name="workers" />
                <strong>桌面助手远端镜像视图</strong>
                {selectedAgent.lastSeenAt && (
                  <span className="desktop-mirror-banner__sync">
                    最近同步 {formatUpdatedAt(selectedAgent.lastSeenAt)}
                  </span>
                )}
              </div>
              <p className="desktop-mirror-banner__desc">
                该助手运行在本地 Windows 客户端。可在此完整查看对话、开启详细模式检查工具轨迹、切换私密模式，或编辑/回滚态势板与私有设定；后续 Wave 3 将支持通过跨助手信箱远程派单。
              </p>
            </div>
          )}
          <div className={`composer${armed || includeSecret ? ' secret' : ''}${isDesktopMirror ? ' is-mirror' : ''}`}>
          {draftTasks.length > 0 && (
            <div className="assistant-draft-attachments" data-testid="assistant-draft-attachments">
              {draftTasks.map((task) => (
                <div
                  key={task.key}
                  className={`assistant-draft-chip assistant-draft-chip--${task.status}`}
                  data-upload-status={task.status}
                >
                  <DraftThumb task={task} />
                  <span className="assistant-draft-chip__text">
                    <span className="assistant-draft-chip__name" title={task.name}>{task.name}</span>
                    {task.status === 'uploading' ? (
                      <span
                        className="assistant-draft-chip__progress"
                        role="progressbar"
                        aria-valuenow={task.percent}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-label={`${task.name} 上传进度`}
                      >
                        <span style={{ width: `${task.percent}%` }} />
                      </span>
                    ) : task.status === 'error' ? (
                      <span className="assistant-draft-chip__meta assistant-draft-chip__meta--error" role="alert">
                        {task.error}
                      </span>
                    ) : (
                      <span className="assistant-draft-chip__meta">
                        {formatFileSize(task.size)} · <span className="assistant-draft-chip__temp">{ASSISTANT_CHAT_UPLOAD_GROUP}</span>
                      </span>
                    )}
                  </span>
                  {task.status === 'uploading' ? (
                    <button
                      type="button"
                      className="btn btn--ghost btn--xs"
                      onClick={() => uploadQueue.remove(task.key)}
                    >
                      取消
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="assistant-draft-chip__remove"
                      aria-label={`移除 ${task.name}`}
                      onClick={() => uploadQueue.remove(task.key)}
                    >
                      ×
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
            <textarea
              ref={textareaRef}
              id="assistant-message-input"
              className="chat-input" autoComplete="off" readOnly={isDesktopMirror || (sending && (armed || includeSecret))}
              disabled={isDesktopMirror}
              rows={1}
              placeholder={
                isDesktopMirror
                  ? '该助手运行在本地 Windows 客户端（远端镜像视图；Wave 3 将支持跨助手信箱派单）'
                  : '输入消息…（Enter 发送，Shift+Enter 换行）'
              }
              aria-label="输入消息"
              value={inputText}
              maxLength={MAX_ASSISTANT_MESSAGE_CHARS}
              onChange={(e) => setInputText(e.target.value)}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                isComposingRef.current = false;
              }}
              onKeyDown={handleInputKeyDown}
              onPaste={handleInputPaste}
            />
          <div className="tools">
            <input
              ref={attachInputRef}
              id="assistant-file-input"
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                e.target.value = '';
                handleAddFiles(picked);
              }}
            />
            <button type="button" id="assistant-attach-btn" className="tool" aria-label="上传图片或文件" title="上传图片或文件"
              disabled={isDesktopMirror}
              onClick={() => attachInputRef.current?.click()}><Icon name="paperclip"/></button>
            <button id="lock" className="tool" aria-label={lockLabel} title={lockLabel} aria-pressed={armed || includeSecret}
              disabled={sending || (isDesktopMirror && !includeSecret)} onClick={() => {
                if (includeSecret) switchView(false);
                else setArmed(value => !value);
                textareaRef.current?.focus({ preventScroll: true });
              }}>
              <Icon name="lockIcon"/><span>{includeSecret ? '退出私密模式' : armed ? '已锁定' : '单轮私密'}</span>
            </button>
            {(armed || includeSecret) && <span className="lock-hint">{includeSecret ? '私密模式 · 新问答均为私密' : '仅下一轮 · 刷新或 5 分钟后隐藏'}</span>}
            <button type="button" className="send assistant-send-btn" aria-label={sending ? '发送中' : '发送'}
              disabled={isDesktopMirror || sending || isPrivacyLockedTurn || routeSaving || !selected || hasUploadingAttachment || (!inputText.trim() && !readyAttachments.length)}
              onClick={() => void handleSend()}><Icon name="plane"/></button>
          </div>
          </div>
          <div className="runner-info">
            {isDesktopMirror ? (
              <span className="runner-badge is-mirror">
                <span className="runner-badge__dot"/>Windows 桌面助手远端镜像
                {selectedAgent.lastSeenAt ? ` · ${formatUpdatedAt(selectedAgent.lastSeenAt)}` : ''}
              </span>
            ) : (
              <>
                <span className={`runner-badge ${runner.online ? 'is-online' : 'is-offline'}`}>
                  <span className="runner-badge__dot"/>{runner.online ? 'Runner 在线' : 'Runner 离线'}
                </span>
                {!runner.routesReported ? '尚未上报模型' : !selected ? '没有可用模型' : quotaText && <span className="quota-pill">{quotaText}</span>}
              </>
            )}
          </div>
        </div>
      </footer>

      <BackgroundDrawer
        open={bgDrawerOpen}
        loading={bgDrawerLoading}
        error={bgDrawerError}
        limit={backgroundLimit}
        active={activeBackgrounds}
        recent={recentBackgrounds}
        routes={routes}
        compactSnapshotMsgId={compactSnapshotMsgId}
        interactEpoch={interactEpoch}
        handoffInboxCount={handoffInboxCount}
        onClose={() => setBgDrawerOpen(false)}
        onRefresh={() => void refreshBackgrounds()}
        onSteer={handleSteerBackground}
        onCancel={handleCancelBackground}
      />

      {boardOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="board-dialog-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !boardSaving) handleCloseBoard();
          }}
        >
          <div className="modal-card assistant-board-modal">
            <div className="assistant-board-modal__head">
              <div className="assistant-board-modal__title-wrap">
                <h2 id="board-dialog-title" className="modal-card__title">
                  {includeSecret && boardTab === 'secret'
                    ? '私密态势板'
                    : boardTab === 'sysctx'
                      ? '私有设定 (SystemContext)'
                      : '普通态势板 (Board)'}
                </h2>
                <span className="version-pill">v{getDocForTab(boardTab).version}</span>
              </div>
              <div className="assistant-board-modal__head-right">
                <button
                  type="button"
                  className="btn btn--secondary btn--xs"
                  data-testid="board-history-btn"
                  disabled={boardSaving}
                  onClick={() => setHistoryTarget(boardTab)}
                >
                  历史记录
                </button>
                <span className="assistant-char-count">
                  {boardDraft.length} / {activeBoardMaxChars}
                </span>
              </div>
            </div>
            <div className="assistant-board-tabs" role="tablist" aria-label="态势板与设定切换">
              {includeSecret && (
                <button
                  type="button"
                  role="tab"
                  data-testid="board-tab-secret"
                  aria-selected={boardTab === 'secret'}
                  disabled={boardSaving}
                  className={`assistant-board-tab assistant-board-tab--secret${boardTab === 'secret' ? ' is-active' : ''}`}
                  onClick={() => handleSwitchBoardTab('secret')}
                >
                  私密态势板
                </button>
              )}
              <button
                type="button"
                role="tab"
                data-testid="board-tab-normal"
                aria-selected={boardTab === 'normal'}
                disabled={boardSaving}
                className={`assistant-board-tab${boardTab === 'normal' ? ' is-active' : ''}`}
                onClick={() => handleSwitchBoardTab('normal')}
              >
                普通态势板
              </button>
              <button
                type="button"
                role="tab"
                data-testid="board-tab-sysctx"
                aria-selected={boardTab === 'sysctx'}
                disabled={boardSaving}
                className={`assistant-board-tab${boardTab === 'sysctx' ? ' is-active' : ''}`}
                onClick={() => handleSwitchBoardTab('sysctx')}
              >
                私有设定
              </button>
            </div>
            <p className="modal-card__desc">
              {includeSecret && boardTab === 'secret'
                ? '仅在私密模式下可见并注入私密轮上下文，普通模式、后台压缩与历史查询均不可见（端到端加密存于 Vault）。'
                : boardTab === 'sysctx'
                  ? `仅注入当前助手「${selectedAgent.title}」自身系统上下文（Layer 1），其他长期助手与跨助手互看 MCP 均不可见（上限 ${MAX_ASSISTANT_SYSCTX_CHARS} 字）。`
                  : includeSecret
                    ? '私密模式下普通态势板也可编辑，方便手动清理误写的敏感内容或同步脱敏进展（端到端加密存于 Vault）。'
                    : '跨模型、跨对话持续保留的公开工作态势、当前目标与关键约定；同账号其他长期助手可只读互看（端到端加密存于 Vault）。'}
            </p>
            <div className="modal-field">
              <label className="modal-field__label" htmlFor="assistant-board-input">
                {includeSecret && boardTab === 'secret'
                  ? '私密态势板内容'
                  : boardTab === 'sysctx'
                    ? '私有设定内容'
                    : '态势板内容'}
              </label>
              <textarea
                id="assistant-board-input"
                className="modal-textarea assistant-board-textarea"
                rows={8}
                maxLength={activeBoardMaxChars}
                placeholder={
                  includeSecret && boardTab === 'secret'
                    ? '仅私密模式可见的长期记忆、敏感备忘与约束…'
                    : boardTab === 'sysctx'
                      ? '例如：该助手的专属角色定位、输出风格、工作目录规范与禁止事项…'
                      : '例如：当前重点项目、待办事项、偏好与约束…'
                }
                value={boardDraft}
                onChange={(e) => setBoardDraft(e.target.value)}
              />
            </div>

            <div className="modal-field">
              <label className="modal-field__label" htmlFor="assistant-board-summary-input">
                变更摘要（可选）
              </label>
              <input
                id="assistant-board-summary-input"
                type="text"
                className="modal-input"
                maxLength={120}
                placeholder="简述本次修改原因，将记录到历史版本列表"
                value={boardSummaryDraft}
                onChange={(e) => setBoardSummaryDraft(e.target.value)}
              />
            </div>

            {boardTab === 'normal' && (
              <div className="assistant-summary-box">
                <div className="assistant-summary-box__head">
                  <span>上下文压缩摘要</span>
                  {compactCursor > 0 && (
                    <span className="version-pill">已压缩前 {compactCursor} 条</span>
                  )}
                </div>
                <p className="assistant-summary-box__body">
                  {compactSummary.trim() ? compactSummary : '暂无压缩摘要。点击顶部「压缩上下文」可由默认模型提炼长对话摘要。'}
                </p>
              </div>
            )}

            {boardError && (
              <p className="modal-error" role="alert">
                {boardError}
              </p>
            )}

            <div className="modal-card__actions">
              <button
                type="button"
                className="btn btn--secondary"
                disabled={boardSaving}
                onClick={handleCloseBoard}
              >
                关闭
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={boardSaving}
                onClick={() => void handleSaveBoard()}
              >
                {boardSaving
                  ? '保存中…'
                  : includeSecret && boardTab === 'secret'
                    ? '保存私密态势板'
                    : boardTab === 'sysctx'
                      ? '保存私有设定'
                      : '保存态势板'}
              </button>
            </div>
          </div>
        </div>
      )}

      {historyDrawerAdapter && (
        <HistoryDrawer
          adapter={historyDrawerAdapter}
          onClose={() => setHistoryTarget(null)}
        />
      )}

      {createAgentOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-agent-dialog-title"
          data-testid="create-agent-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget && !creatingAgent) setCreateAgentOpen(false);
          }}
        >
          <div className="modal-card">
            <h2 id="create-agent-dialog-title" className="modal-card__title">
              新建长期助手
            </h2>
            <p className="modal-card__desc">
              每个长期助手拥有独立的对话流、公开态势板（ShareBoard）与专属私有设定（SystemContext），同账号助手间可只读互看公开态势板与脱敏历史。
            </p>
            <div className="modal-field">
              <label className="modal-field__label" htmlFor="new-agent-title-input">
                助手名称
              </label>
              <input
                id="new-agent-title-input"
                type="text"
                className="modal-input"
                maxLength={MAX_ASSISTANT_AGENT_TITLE_CHARS}
                placeholder="例如：科研写作助手、运维巡检助手"
                value={newAgentTitle}
                onChange={(e) => setNewAgentTitle(e.target.value)}
              />
            </div>
            <div className="modal-field">
              <label className="modal-field__label" htmlFor="new-agent-id-input">
                助手 ID（可选，留空自动生成）
              </label>
              <input
                id="new-agent-id-input"
                type="text"
                className="modal-input"
                maxLength={48}
                placeholder="例如：cloud-research（小写字母/数字/短横线）"
                value={newAgentId}
                onChange={(e) => setNewAgentId(e.target.value)}
              />
            </div>
            <div className="modal-field">
              <label className="modal-field__label" htmlFor="new-agent-host-kind">
                宿主类型
              </label>
              <select
                id="new-agent-host-kind"
                className="modal-input"
                value={newAgentHostKind}
                onChange={(e) => setNewAgentHostKind(e.target.value as AssistantHostKind)}
              >
                <option value="cloud">云端长期助手 (cloud)</option>
                <option value="custom">自定义长期助手 (custom)</option>
                <option value="windows">Windows 桌面助手镜像 (windows)</option>
              </select>
            </div>
            {createAgentError && (
              <p className="modal-error" role="alert">
                {createAgentError}
              </p>
            )}
            <div className="modal-card__actions">
              <button
                type="button"
                className="btn btn--secondary"
                disabled={creatingAgent}
                onClick={() => setCreateAgentOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn--primary"
                data-testid="create-agent-submit-btn"
                disabled={creatingAgent}
                onClick={() => void handleCreateAgentSubmit()}
              >
                {creatingAgent ? '创建中…' : '创建并切换'}
              </button>
            </div>
          </div>
        </div>
      )}

      {clearDialogOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="clear-dialog-title"
        >
          <div className="modal-card">
            <h2 id="clear-dialog-title" className="modal-card__title">
              清空当前对话记录？
            </h2>
            <p className="modal-card__desc">
              将清空当前对话消息、上下文摘要并重置各 CLI 会话，态势板会完整保留。临时附件保留私密设置，最后一条关联私密消息清除后可在文件页管理。
            </p>
            <div className="modal-card__actions">
              <button
                type="button"
                className="btn btn--secondary"
                disabled={clearing}
                onClick={() => setClearDialogOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn--danger"
                disabled={clearing}
                onClick={() => void handleConfirmClear()}
              >
                {clearing ? '清空中…' : '确认清空'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
