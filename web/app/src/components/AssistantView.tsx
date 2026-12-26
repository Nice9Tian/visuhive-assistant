import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  DEFAULT_ASSISTANT_ROUTE,
  DEFAULT_ASSISTANT_ROUTES,
  MAX_ASSISTANT_BOARD_CHARS,
  MAX_ASSISTANT_MESSAGE_CHARS,
  getAssistantRouteLabel,
} from '@visuhive/assistant';
import {
  ApiError,
  NotLoggedInError,
  cancelAssistantRun,
  compactAssistantSession,
  fetchAssistantMessages,
  fetchAssistantSchedules,
  fetchAssistantState,
  formatUpdatedAt,
  postAssistantMessage,
  saveAssistantBoard,
  selectAssistantRoute,
} from '../api.ts';
import type {
  AccountInfo,
  AssistantBoardDoc,
  AssistantMessage,
  AssistantMessagesPageInfo,
  AssistantMessagesResponse,
  AssistantRouteInfo,
  AssistantRunnerStatus,
  AssistantScheduleItem,
  AssistantSessionDoc,
  AssistantSubView,
} from '../types.ts';
import { MarkdownViewer } from './MarkdownViewer.tsx';
import { SchedulesView } from './SchedulesView.tsx';

interface AssistantViewProps {
  account: AccountInfo | null;
  csrfToken: string;
  statusMessage: string | null;
  subView: AssistantSubView;
  onChangeSubView: (subView: AssistantSubView) => void;
  onFlashStatus: (msg: string) => void;
}

interface RouteGroup {
  label: string;
  routes: AssistantRouteInfo[];
}

function groupAssistantRoutes(routes: readonly AssistantRouteInfo[]): RouteGroup[] {
  const openCode: AssistantRouteInfo[] = [];
  const antigravity: AssistantRouteInfo[] = [];
  const claudeCodex: AssistantRouteInfo[] = [];
  const otherMap = new Map<string, AssistantRouteInfo[]>();

  for (const r of routes) {
    if (r.cli === 'opencode') {
      openCode.push(r);
    } else if (r.cli === 'agy') {
      antigravity.push(r);
    } else if (r.cli === 'claude' || r.cli === 'codex') {
      claudeCodex.push(r);
    } else {
      const key = r.provider || r.cli || '其他';
      const list = otherMap.get(key) ?? [];
      list.push(r);
      otherMap.set(key, list);
    }
  }

  const groups: RouteGroup[] = [];
  if (openCode.length > 0) groups.push({ label: 'OpenCode (默认)', routes: openCode });
  if (antigravity.length > 0) groups.push({ label: 'Antigravity (agy CLI)', routes: antigravity });
  if (claudeCodex.length > 0) groups.push({ label: 'Claude Code / Codex', routes: claudeCodex });
  for (const [label, list] of otherMap.entries()) {
    groups.push({ label, routes: list });
  }
  return groups;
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

const EMPTY_MESSAGE_LIST_STATE: MessageListState = {
  messages: [],
  hasMore: false,
  total: 0,
  prependSeq: 0,
};

function mergeSingleMessage(
  cur: AssistantMessage | undefined,
  msg: AssistantMessage,
): AssistantMessage {
  if (!cur) return msg;
  // 防止 POST /messages 的 HTTP 201 响应晚于 SSE delta/complete 到达时把已流式接收的内容与状态回退成 pending/空串
  if (cur.role === 'assistant' && msg.role === 'assistant') {
    const curRank = statusRank(cur.status);
    const incRank = statusRank(msg.status);
    if (incRank < curRank) {
      return cur;
    }
    const mergedContent =
      msg.content.length > 0 || incRank > curRank
        ? msg.content
        : cur.content;
    return { ...cur, ...msg, content: mergedContent };
  }
  return { ...cur, ...msg };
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

export function AssistantView({
  account,
  csrfToken,
  statusMessage,
  subView,
  onChangeSubView,
  onFlashStatus,
}: AssistantViewProps) {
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
  const [board, setBoard] = useState<AssistantBoardDoc>({
    version: 1,
    updatedAt: '',
    content: '',
  });
  const [schedules, setSchedules] = useState<AssistantScheduleItem[]>([]);
  const [runner, setRunner] = useState<AssistantRunnerStatus>({
    online: false,
    lastSeenAt: null,
    quotas: null,
    activeRunId: null,
  });

  const [inputText, setInputText] = useState('');
  const [sending, setSending] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [compactStatusText, setCompactStatusText] = useState<string | null>(null);
  const [routeSaving, setRouteSaving] = useState(false);

  const [boardOpen, setBoardOpen] = useState(false);
  const [boardDraft, setBoardDraft] = useState('');
  const [boardSaving, setBoardSaving] = useState(false);
  const [boardError, setBoardError] = useState<string | null>(null);

  const [clearDialogOpen, setClearDialogOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  const isComposingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const timelineInnerRef = useRef<HTMLDivElement | null>(null);
  const autoScrollRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const sessionEpochRef = useRef(0);
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const routesRef = useRef(routes);
  routesRef.current = routes;

  const activeAssistantMsg = useMemo(
    () =>
      [...messages]
        .reverse()
        .find((m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'running'))
      ?? null,
    [messages],
  );
  const isGenerating = Boolean(activeAssistantMsg);

  const routeGroups = useMemo(() => groupAssistantRoutes(routes), [routes]);
  const quotaText = useMemo(() => formatRunnerQuota(runner.quotas), [runner.quotas]);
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
      setBoard(snap.board || { version: 1, updatedAt: '', content: '' });
      if (Array.isArray(snap.schedules)) {
        setSchedules(snap.schedules);
      }
      if (Array.isArray(snap.routes) && snap.routes.length > 0) {
        setRoutes(snap.routes);
      }
      if (snap.runner) {
        setRunner(snap.runner);
      }
    },
    [],
  );

  const refreshSchedules = useCallback(async () => {
    const res = await fetchAssistantSchedules();
    setSchedules(res.schedules);
  }, []);

  const loadState = useCallback(
    async ({ silent = false }: { silent?: boolean } = {}) => {
      if (!silent) {
        setLoading(true);
        setLoadError(null);
      }
      try {
        const res = await fetchAssistantState();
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
    [applyStateSnapshot],
  );

  // 初始拉取完整状态
  useEffect(() => {
    void loadState();
  }, [loadState]);

  // 建立同域 SSE 实时推送订阅
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const es = new EventSource('/api/ai-desk/assistant/stream', { withCredentials: true });

    const parseJson = (raw: string): Record<string, unknown> | null => {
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
        setRunner(data.runner as AssistantRunnerStatus);
      }
      if (Array.isArray(data.routes) && data.routes.length > 0) {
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
        setMessageState((prev) => {
          const nextMessages = upsertMessages(prev.messages, incoming);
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
        messages: prev.messages.map((m) => {
          if (m.role !== 'assistant') return m;
          if ((msgId && m.id === msgId) || (runId && m.runId === runId)) {
            return {
              ...m,
              status: 'running',
              content: fullContent !== null ? fullContent : `${m.content}${deltaText}`,
              ...(route ? { route } : {}),
              ...(routeLabel ? { routeLabel } : {}),
            };
          }
          return m;
        }),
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

      if (!runId && !msgId) return;
      setMessageState((prev) => ({
        ...prev,
        messages: prev.messages.map((m) => {
          if (m.role !== 'assistant') return m;
          if ((msgId && m.id === msgId) || (runId && m.runId === runId)) {
            return {
              ...m,
              status: m.status === 'pending' ? 'running' : m.status,
              statusDetail: detail,
              ...(route ? { route } : {}),
              ...(routeLabel ? { routeLabel } : {}),
            };
          }
          return m;
        }),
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

      setCanceling(false);
      if (data.message && typeof data.message === 'object') {
        const finalMsg = data.message as AssistantMessage;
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

    const onSchedulesUpdated = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      if (data && Array.isArray(data.schedules)) {
        setSchedules(data.schedules as AssistantScheduleItem[]);
      }
    };

    const onSessionCleared = (evt: MessageEvent) => {
      const data = parseJson(evt.data);
      sessionEpochRef.current += 1;
      prependAnchorRef.current = null;
      setMessageState(EMPTY_MESSAGE_LIST_STATE);
      setLoadMoreError(null);
      setAtTimelineTop(false);
      setCompactSummary('');
      setCompactCursor(0);
      if (data && data.session && typeof data.session === 'object') {
        const s = data.session as AssistantSessionDoc;
        if (s.selectedRoute) setSelectedRoute(s.selectedRoute);
      }
    };

    es.addEventListener('init', onInit);
    es.addEventListener('runner_status', onRunnerStatus);
    es.addEventListener('turn_created', onTurnCreated);
    es.addEventListener('delta', onDelta);
    es.addEventListener('status', onStatus);
    es.addEventListener('complete', onComplete);
    es.addEventListener('route_changed', onRouteChanged);
    es.addEventListener('board_updated', onBoardUpdated);
    es.addEventListener('schedules_updated', onSchedulesUpdated);
    es.addEventListener('session_cleared', onSessionCleared);

    return () => {
      es.close();
    };
  }, [applyStateSnapshot, onFlashStatus]);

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
    const el = timelineRef.current;
    if (!el) return;
    const currentTop = el.scrollTop;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = currentTop;

    const distanceFromBottom = el.scrollHeight - currentTop - el.clientHeight;
    if (distanceFromBottom < AUTO_SCROLL_BOTTOM_THRESHOLD) {
      autoScrollRef.current = true;
    } else if (currentTop < prevTop) {
      autoScrollRef.current = false;
    }
    syncTimelineTopState(el);
  }, [syncTimelineTopState]);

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
      const res = await fetchAssistantMessages({
        before: oldestId,
        limit: ASSISTANT_MESSAGE_PAGE_SIZE,
      });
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
  }, [hasMoreMessages, messages]);

  // 输入框自适应高度
  const syncTextareaHeight = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(144, Math.max(42, ta.scrollHeight))}px`;
  }, []);

  useEffect(() => {
    if (subView !== 'chat') return;
    syncTextareaHeight();
  }, [subView, inputText, syncTextareaHeight]);

  const handleRouteChange = useCallback(
    async (nextRoute: string) => {
      const prevRoute = selectedRoute;
      setSelectedRoute(nextRoute);
      setActionError(null);
      setRouteSaving(true);
      try {
        const res = await selectAssistantRoute({ route: nextRoute, csrfToken });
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
    [csrfToken, onFlashStatus, selectedRoute],
  );

  const handleSend = useCallback(async () => {
    const trimmed = inputText.trim();
    if (!trimmed || sending || isGenerating) return;
    if (trimmed.length > MAX_ASSISTANT_MESSAGE_CHARS) {
      setActionError(`单条消息不能超过 ${MAX_ASSISTANT_MESSAGE_CHARS} 字符。`);
      return;
    }
    setSending(true);
    setActionError(null);
    autoScrollRef.current = true;
    scrollTimelineToBottom();
    try {
      const res = await postAssistantMessage({
        content: trimmed,
        route: selectedRoute,
        csrfToken,
      });
      setInputText('');
      setMessageState((prev) => {
        const nextMessages = upsertMessages(prev.messages, [res.userMessage, res.assistantMessage]);
        const added = Math.max(0, nextMessages.length - prev.messages.length);
        return {
          ...prev,
          messages: nextMessages,
          total: Math.max(nextMessages.length, prev.total + added),
        };
      });
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setActionError(err instanceof ApiError ? err.message : '发送失败，请重试。');
    } finally {
      setSending(false);
    }
  }, [csrfToken, inputText, isGenerating, scrollTimelineToBottom, selectedRoute, sending]);

  const handleCancel = useCallback(async () => {
    if (canceling || !activeAssistantMsg) return;
    setCanceling(true);
    setActionError(null);
    try {
      const res = await cancelAssistantRun({
        runId: activeAssistantMsg.runId,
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
        setCanceling(false);
        onFlashStatus('已停止生成');
      } else {
        onFlashStatus('正在停止生成…');
      }
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setCanceling(false);
      setActionError(err instanceof ApiError ? err.message : '停止生成失败，请重试。');
    }
  }, [activeAssistantMsg, canceling, csrfToken, onFlashStatus]);

  const handleTriggerCompact = useCallback(async () => {
    if (compacting || isGenerating) return;
    setCompacting(true);
    setActionError(null);
    setCompactStatusText('正在请求压缩上下文…');
    try {
      await compactAssistantSession({ clearMessages: false, csrfToken });
      onFlashStatus('已触发上下文压缩');
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setCompacting(false);
      setCompactStatusText(null);
      setActionError(err instanceof ApiError ? err.message : '压缩上下文失败，请重试。');
    }
  }, [compacting, csrfToken, isGenerating, onFlashStatus]);

  const handleConfirmClear = useCallback(async () => {
    if (clearing) return;
    setClearing(true);
    setActionError(null);
    try {
      await compactAssistantSession({ clearMessages: true, csrfToken });
      sessionEpochRef.current += 1;
      prependAnchorRef.current = null;
      setMessageState(EMPTY_MESSAGE_LIST_STATE);
      setLoadMoreError(null);
      setAtTimelineTop(false);
      setCompactSummary('');
      setCompactCursor(0);
      setClearDialogOpen(false);
      onFlashStatus('已清空对话（态势板已保留）');
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setActionError(err instanceof ApiError ? err.message : '清空对话失败，请重试。');
    } finally {
      setClearing(false);
    }
  }, [clearing, csrfToken, onFlashStatus]);

  const handleOpenBoard = useCallback(() => {
    setBoardDraft(board.content);
    setBoardError(null);
    setBoardOpen(true);
  }, [board.content]);

  const handleSaveBoard = useCallback(async () => {
    if (boardSaving) return;
    if (boardDraft.length > MAX_ASSISTANT_BOARD_CHARS) {
      setBoardError(`态势板内容不能超过 ${MAX_ASSISTANT_BOARD_CHARS} 字符。`);
      return;
    }
    setBoardSaving(true);
    setBoardError(null);
    try {
      const res = await saveAssistantBoard({ content: boardDraft, csrfToken });
      setBoard(res.board);
      setBoardOpen(false);
      onFlashStatus('态势板已保存');
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setBoardError(err instanceof ApiError ? err.message : '保存态势板失败，请重试。');
    } finally {
      setBoardSaving(false);
    }
  }, [boardDraft, boardSaving, csrfToken, onFlashStatus]);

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

  if (subView === 'schedules') {
    return (
      <SchedulesView
        schedules={schedules}
        loading={loading}
        csrfToken={csrfToken}
        routes={routes}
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
    <div className="page-shell assistant-shell">
      <header className="top-bar assistant-topbar">
        <div className="assistant-topbar__row">
          <div className="assistant-status-group">
            <span
              className={`runner-badge ${runner.online ? 'is-online' : 'is-offline'}`}
              title={
                runner.lastSeenAt
                  ? `最近心跳：${formatUpdatedAt(runner.lastSeenAt)}`
                  : '尚未检测到宿主机 Runner 连接'
              }
            >
              <span className="runner-badge__dot" aria-hidden="true" />
              <span>{runner.online ? 'Runner 在线' : 'Runner 离线'}</span>
            </span>
            {quotaText && (
              <span className="quota-pill" aria-label="模型额度">
                {quotaText}
              </span>
            )}
            {statusMessage && <span className="status-pill">{statusMessage}</span>}
          </div>

          <div className="assistant-topbar__actions">
            <button
              type="button"
              className="btn btn--secondary btn--xs"
              data-testid="assistant-schedules-btn"
              onClick={() => onChangeSubView('schedules')}
            >
              计划任务 ({activeScheduleCount})
            </button>
            <button
              type="button"
              className="btn btn--secondary btn--xs"
              onClick={handleOpenBoard}
            >
              态势板 (Board)
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--xs"
              disabled={compacting || isGenerating || messages.length === 0}
              onClick={() => void handleTriggerCompact()}
            >
              {compacting ? '压缩中…' : '压缩上下文'}
            </button>
            <button
              type="button"
              className="btn btn--ghost btn--xs"
              disabled={isGenerating || (messages.length === 0 && !compactSummary)}
              onClick={() => setClearDialogOpen(true)}
            >
              清空
            </button>
          </div>
        </div>

        <div className="assistant-topbar__route-row">
          <label className="assistant-route-label" htmlFor="assistant-route-select">
            模型
          </label>
          <select
            id="assistant-route-select"
            className="assistant-route-select"
            aria-label="选择模型与运行器"
            value={selectedRoute}
            disabled={routeSaving || isGenerating}
            onChange={(e) => void handleRouteChange(e.target.value)}
          >
            {routeGroups.map((group) => (
              <optgroup key={group.label} label={group.label}>
                {group.routes.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                    {r.available === false ? ' (离线)' : ''}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          {account && <span className="account-pill assistant-account-pill">{account.name}</span>}
        </div>
      </header>

      <div
        ref={timelineRef}
        className="assistant-timeline"
        onScroll={handleTimelineScroll}
      >
        <div ref={timelineInnerRef} className="assistant-timeline__inner">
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
            <div className="empty-card empty-card--center assistant-empty">
              <p className="empty-card__title">VisuHive Assistant 常驻对话</p>
              <p className="empty-card__desc">
                支持随时在 DeepSeek (OpenCode)、Gemini (agy CLI)、Claude Code 与 Codex 间无缝切换，所有对话与全局态势板（Board）均以端到端密文存放在你的个人保险箱中。
              </p>
              {board.content.trim() && (
                <button
                  type="button"
                  className="btn btn--secondary btn--compact"
                  onClick={handleOpenBoard}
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
              <div className="assistant-messages">
                {messages.map((msg) => {
                  const isUser = msg.role === 'user';
                  const routeLabel = msg.routeLabel || getAssistantRouteLabel(msg.route, routes);
                  const isActive = !isUser && (msg.status === 'pending' || msg.status === 'running');
                  return (
                    <div
                      key={msg.id}
                      className={`assistant-msg ${isUser ? 'assistant-msg--user' : 'assistant-msg--assistant'}`}
                      data-msg-id={msg.id}
                      data-msg-role={msg.role}
                      data-msg-status={msg.status || 'done'}
                    >
                    {isUser ? (
                      <div className={`assistant-bubble assistant-bubble--user${msg.triggerSource === 'schedule' ? ' assistant-bubble--scheduled' : ''}`}>
                        {msg.triggerSource === 'schedule' && (
                          <div className="assistant-schedule-tag" data-testid="schedule-msg-badge">
                            ⏰ 计划任务：{msg.scheduleTitle || msg.scheduleId || '定时触发'}
                          </div>
                        )}
                        <div className="assistant-user-text">{msg.content}</div>
                        <div className="assistant-bubble__foot">
                          <span>{formatUpdatedAt(msg.createdAt)}</span>
                        </div>
                      </div>
                    ) : (
                      <div className="assistant-bubble assistant-bubble--assistant">
                        <div className="assistant-bubble__head">
                          <span className="assistant-model-tag">{routeLabel}</span>
                          {msg.triggerSource === 'schedule' && (
                            <span className="assistant-schedule-pill">
                              ⏰ 计划任务：{msg.scheduleTitle || msg.scheduleId || '定时触发'}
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
                          <span className="assistant-bubble__time">
                            {formatUpdatedAt(msg.completedAt || msg.createdAt)}
                          </span>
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

                        {msg.status === 'error' && msg.error && (
                          <div className="assistant-msg-error" role="alert">
                            {msg.error}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
                })}
              </div>
            </>
          )}
        </div>
      </div>

      <div className="assistant-composer">
        <div className="assistant-composer__inner">
          {isGenerating && (
            <div className="assistant-stop-row">
              <span className="assistant-stop-row__hint">
                {activeAssistantMsg?.statusDetail
                  || `正在通过 ${activeAssistantMsg?.routeLabel || getAssistantRouteLabel(selectedRoute, routes)} 生成回复…`}
              </span>
              <button
                type="button"
                className="btn btn--danger btn--compact"
                disabled={canceling}
                onClick={() => void handleCancel()}
              >
                {canceling ? '正在停止…' : '停止生成'}
              </button>
            </div>
          )}
          <div className="assistant-input-row">
            <textarea
              ref={textareaRef}
              id="assistant-message-input"
              className="assistant-textarea"
              rows={1}
              placeholder="输入消息…（Enter 发送，Shift+Enter 换行）"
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
            />
            <button
              type="button"
              className="btn btn--primary assistant-send-btn"
              disabled={sending || isGenerating || !inputText.trim()}
              onClick={() => void handleSend()}
            >
              {sending ? '发送中' : '发送'}
            </button>
          </div>
        </div>
      </div>

      {boardOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="board-dialog-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !boardSaving) setBoardOpen(false);
          }}
        >
          <div className="modal-card assistant-board-modal">
            <div className="assistant-board-modal__head">
              <h2 id="board-dialog-title" className="modal-card__title">
                全局态势板 (Board)
              </h2>
              <span className="assistant-char-count">
                {boardDraft.length} / {MAX_ASSISTANT_BOARD_CHARS}
              </span>
            </div>
            <p className="modal-card__desc">
              跨模型、跨对话持续保留的工作态势、当前目标与关键约定（端到端加密存于 Vault）。
            </p>
            <div className="modal-field">
              <label className="modal-field__label" htmlFor="assistant-board-input">
                态势板内容
              </label>
              <textarea
                id="assistant-board-input"
                className="modal-textarea assistant-board-textarea"
                rows={8}
                maxLength={MAX_ASSISTANT_BOARD_CHARS}
                placeholder="例如：当前重点项目、待办事项、偏好与约束…"
                value={boardDraft}
                onChange={(e) => setBoardDraft(e.target.value)}
              />
            </div>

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
                onClick={() => setBoardOpen(false)}
              >
                关闭
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={boardSaving}
                onClick={() => void handleSaveBoard()}
              >
                {boardSaving ? '保存中…' : '保存态势板'}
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
              将清空当前对话消息、上下文摘要并重置各 CLI 会话，全局态势板（Board）会完整保留。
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
