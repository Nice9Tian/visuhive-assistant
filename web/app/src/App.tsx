import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_AIDESK_BASE_PATH,
  DEFAULT_MEMORY_CATEGORY,
  buildAiDeskAssistantPath,
  buildAiDeskFilePath,
  buildAiDeskItemPath,
  buildAiDeskMemoryPath,
  buildAiDeskSchedulesPath,
  itemPayloadToPlainText,
  normalizeMemoryCategory,
  normalizeMemoryTags,
  parseAiDeskRoute,
  plainTextToItemPayload,
  sortMemoryManifestItems,
  type NotebookGroup,
  type NotebookKind,
} from '@visuhive/assistant';
import {
  ApiError,
  NotLoggedInError,
  createMemory,
  saveNotebookGroup,
  createNotebookItem,
  deleteFile,
  deleteItem,
  deleteMemory,
  fetchBootstrap,
  fetchFiles,
  fetchItem,
  fetchManifest,
  fetchMemories,
  fetchMemory,
  patchFile,
  patchItemMeta,
  saveItem,
  transferFiles,
  updateMemory,
} from './api.ts';
import { useUploadQueue } from './useUploadQueue.ts';
import { AssistantView } from './components/AssistantView.tsx';
import { BottomNav } from './components/BottomNav.tsx';
import { FileView } from './components/FileView.tsx';
import { ItemView } from './components/ItemView.tsx';
import { ListView } from './components/ListView.tsx';
import { MemoryView } from './components/MemoryView.tsx';
import { SecretAccessBar } from './components/SecretAccessBar.tsx';
import type {
  AccountInfo,
  ActiveTab,
  AssistantSubView,
  BlobUsageInfo,
  FileAccess,
  FileBackend,
  FileListViewMode,
  FileManifestItem,
  ListSection,
  LoadedItem,
  ManifestItemSummary,
  MemoryDraft,
  MemoryItemPayload,
  MemoryManifestItem,
  NecoDriveStatus,
  RestoreItemResponse,
  ViewMode,
} from './types.ts';

const LIST_CANONICAL_PATH = `${DEFAULT_AIDESK_BASE_PATH}/`;
const MEMORY_LIST_CANONICAL_PATH = buildAiDeskMemoryPath();
const ASSISTANT_CANONICAL_PATH = buildAiDeskAssistantPath();
const SCHEDULES_CANONICAL_PATH = buildAiDeskSchedulesPath();

const EMPTY_MEMORY_DRAFT: MemoryDraft = {
  title: '',
  category: DEFAULT_MEMORY_CATEGORY,
  tagsInput: '',
  summary: '',
  pinned: false,
  content: '',
};

function memoryToDraft(mem: MemoryItemPayload): MemoryDraft {
  return {
    title: mem.title,
    category: mem.category || DEFAULT_MEMORY_CATEGORY,
    tagsInput: mem.tags.join(', '),
    summary: mem.summary || '',
    pinned: Boolean(mem.pinned),
    content: mem.content || '',
  };
}

function isMemoryDraftEqual(a: MemoryDraft, b: MemoryDraft): boolean {
  return (
    a.title === b.title
    && a.category === b.category
    && a.tagsInput === b.tagsInput
    && a.summary === b.summary
    && a.pinned === b.pinned
    && a.content === b.content
  );
}

function memoryPayloadToManifestItem(mem: MemoryItemPayload): MemoryManifestItem {
  return {
    id: mem.id,
    title: mem.title,
    category: mem.category,
    tags: mem.tags,
    summary: mem.summary,
    pinned: Boolean(mem.pinned),
    createdAt: mem.createdAt,
    updatedAt: mem.updatedAt,
  };
}

export function App() {
  const initialRouteRef = useRef(
    parseAiDeskRoute(window.location.pathname, window.location.search),
  );

  const [activeTab, setActiveTab] = useState<ActiveTab>(() => {
    const v = initialRouteRef.current.view;
    if (v === 'assistant' || v === 'schedules') return 'assistant';
    if (v === 'list') return 'list';
    return 'view';
  });
  const [assistantSubView, setAssistantSubView] = useState<AssistantSubView>(() =>
    initialRouteRef.current.view === 'schedules' ? 'schedules' : 'chat',
  );
  const [listSection, setListSection] = useState<ListSection>(() => {
    const r = initialRouteRef.current;
    if (r.view === 'file') return 'files';
    if (r.view === 'memory') return 'memory';
    if (r.view === 'list' && r.section === 'memory') return 'memory';
    return 'notebook';
  });
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    const r = initialRouteRef.current;
    if (r.view === 'file') return 'file';
    if (r.view === 'memory') return 'memory';
    return 'item';
  });
  const [selectedItemId, setSelectedItemId] = useState<string | null>(
    initialRouteRef.current.view === 'item' ? initialRouteRef.current.itemId : null,
  );
  const [selectedFileId, setSelectedFileId] = useState<string | null>(
    initialRouteRef.current.view === 'file' ? initialRouteRef.current.fileId : null,
  );
  const [selectedMemoryId, setSelectedMemoryId] = useState<string | null>(
    initialRouteRef.current.view === 'memory' ? initialRouteRef.current.memoryId : null,
  );

  const [chatDraft, setChatDraft] = useState('');
  const [bootstrapped, setBootstrapped] = useState(false);
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [csrfToken, setCsrfToken] = useState<string>('');
  const [head, setHead] = useState<number>(0);
  const [groups, setGroups] = useState<NotebookGroup[]>([]);
  const [items, setItems] = useState<ManifestItemSummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listRefreshing, setListRefreshing] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const [files, setFiles] = useState<FileManifestItem[]>([]);
  const [filesUsage, setFilesUsage] = useState<BlobUsageInfo | null>(null);
  const [necoDrive, setNecoDrive] = useState<NecoDriveStatus | null>(null);
  const [cacheUsageBytes, setCacheUsageBytes] = useState<number>(0);
  const [filesLoaded, setFilesLoaded] = useState(false);
  const [filesLoading, setFilesLoading] = useState(initialRouteRef.current.view === 'file');
  const [filesError, setFilesError] = useState<string | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const [fileActionError, setFileActionError] = useState<string | null>(null);
  const [fileViewMode, setFileViewMode] = useState<FileListViewMode>('tree');
  const [fileFolderPath, setFileFolderPath] = useState<string[]>([]);

  const [loadedItem, setLoadedItem] = useState<LoadedItem | null>(null);
  const [itemLoading, setItemLoading] = useState(initialRouteRef.current.view === 'item');
  const [itemLoadError, setItemLoadError] = useState<string | null>(null);
  const [itemMetaBusy, setItemMetaBusy] = useState(false);
  const [itemDeleting, setItemDeleting] = useState(false);

  const [memories, setMemories] = useState<MemoryManifestItem[]>([]);
  const [memoriesLoaded, setMemoriesLoaded] = useState(false);
  const [memoriesLoading, setMemoriesLoading] = useState(
    initialRouteRef.current.view === 'list' && initialRouteRef.current.section === 'memory',
  );
  const [memoriesError, setMemoriesError] = useState<string | null>(null);

  const [loadedMemory, setLoadedMemory] = useState<MemoryItemPayload | null>(null);
  const [loadedMemoryVersion, setLoadedMemoryVersion] = useState<number>(0);
  const [memoryLoading, setMemoryLoading] = useState(initialRouteRef.current.view === 'memory');
  const [memoryLoadError, setMemoryLoadError] = useState<string | null>(null);
  const [memoryCreating, setMemoryCreating] = useState(false);
  const [memoryEditing, setMemoryEditing] = useState(false);
  const [originalMemoryDraft, setOriginalMemoryDraft] = useState<MemoryDraft>(EMPTY_MEMORY_DRAFT);
  const [memoryDraft, setMemoryDraft] = useState<MemoryDraft>(EMPTY_MEMORY_DRAFT);
  const [memorySaving, setMemorySaving] = useState(false);
  const [memoryDeleting, setMemoryDeleting] = useState(false);
  const [memoryEditError, setMemoryEditError] = useState<string | null>(null);
  const [memoryConflictInfo, setMemoryConflictInfo] = useState<{ currentVersion?: number; message: string } | null>(null);

  const [isEditing, setIsEditing] = useState(false);
  const [originalEditText, setOriginalEditText] = useState('');
  const [draftText, setDraftText] = useState('');
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [conflictInfo, setConflictInfo] = useState<{ currentVersion?: number; message: string } | null>(null);

  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [pendingLeaveAction, setPendingLeaveAction] = useState<(() => void) | null>(null);

  const itemLoadSeqRef = useRef(0);
  const filesLoadSeqRef = useRef(0);
  const memoriesLoadSeqRef = useRef(0);
  const memoryDetailSeqRef = useRef(0);
  const statusTimerRef = useRef<number | null>(null);
  const headRef = useRef(head);
  headRef.current = head;
  const isEditingRef = useRef(isEditing || memoryEditing || memoryCreating);
  isEditingRef.current = isEditing || memoryEditing || memoryCreating;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const selectedItemIdRef = useRef(selectedItemId);
  selectedItemIdRef.current = selectedItemId;
  const selectedMemoryIdRef = useRef(selectedMemoryId);
  selectedMemoryIdRef.current = selectedMemoryId;

  const isDirty =
    (isEditing && draftText !== originalEditText)
    || ((memoryCreating || memoryEditing) && !isMemoryDraftEqual(memoryDraft, originalMemoryDraft));
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;

  const selectedFile = useMemo(
    () => (selectedFileId ? files.find((f) => f.id === selectedFileId) ?? null : null),
    [files, selectedFileId],
  );

  const flashStatus = useCallback((msg: string) => {
    setStatusMessage(msg);
    if (statusTimerRef.current !== null) {
      window.clearTimeout(statusTimerRef.current);
    }
    statusTimerRef.current = window.setTimeout(() => {
      setStatusMessage(null);
      statusTimerRef.current = null;
    }, 2600);
  }, []);

  useEffect(() => {
    return () => {
      if (statusTimerRef.current !== null) {
        window.clearTimeout(statusTimerRef.current);
      }
    };
  }, []);

  const loadFilesList = useCallback(async ({ silent = false }: { silent?: boolean } = {}) => {
    const seq = ++filesLoadSeqRef.current;
    if (!silent) {
      setFilesLoading(true);
      setFilesError(null);
    }
    try {
      const res = await fetchFiles();
      if (seq !== filesLoadSeqRef.current) return;
      setFiles(res.files);
      setFilesUsage(res.usage);
      setNecoDrive(res.necoDrive ?? null);
      setCacheUsageBytes(typeof res.cacheUsageBytes === 'number' ? res.cacheUsageBytes : 0);
      setFilesLoaded(true);
      setFilesError(null);
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      if (seq !== filesLoadSeqRef.current) return;
      setFilesError(err instanceof ApiError ? err.message : '加载文件列表失败，请重试。');
    } finally {
      if (seq === filesLoadSeqRef.current) {
        setFilesLoading(false);
      }
    }
  }, []);

  const loadMemoriesList = useCallback(async ({ silent = false }: { silent?: boolean } = {}) => {
    const seq = ++memoriesLoadSeqRef.current;
    if (!silent) {
      setMemoriesLoading(true);
      setMemoriesError(null);
    }
    try {
      const res = await fetchMemories();
      if (seq !== memoriesLoadSeqRef.current) return;
      setMemories(sortMemoryManifestItems(res.memories));
      setMemoriesLoaded(true);
      setMemoriesError(null);
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      if (seq !== memoriesLoadSeqRef.current) return;
      setMemoriesError(err instanceof ApiError ? err.message : '加载记忆列表失败，请重试。');
    } finally {
      if (seq === memoriesLoadSeqRef.current) {
        setMemoriesLoading(false);
      }
    }
  }, []);

  const loadMemoryById = useCallback(async (id: string, { silent = false }: { silent?: boolean } = {}) => {
    const seq = ++memoryDetailSeqRef.current;
    if (!silent) {
      setMemoryLoading(true);
      setMemoryLoadError(null);
    }
    try {
      const res = await fetchMemory(id);
      if (seq !== memoryDetailSeqRef.current) return;
      setLoadedMemory(res.memory);
      setLoadedMemoryVersion(res.version);
      setMemoryLoadError(null);
      setMemories((prev) => {
        const entry = memoryPayloadToManifestItem(res.memory);
        const exists = prev.some((m) => m.id === entry.id);
        return sortMemoryManifestItems(
          exists ? prev.map((m) => (m.id === entry.id ? entry : m)) : [...prev, entry],
        );
      });
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      if (seq !== memoryDetailSeqRef.current) return;
      const msg = err instanceof ApiError ? err.message : '加载记忆失败，请重试。';
      setMemoryLoadError(msg);
      if (!silent) {
        setLoadedMemory((prev) => (prev?.id === id ? prev : null));
      }
    } finally {
      if (seq === memoryDetailSeqRef.current) {
        setMemoryLoading(false);
      }
    }
  }, []);

  const loadItemById = useCallback(async (id: string, { silent = false }: { silent?: boolean } = {}) => {
    const seq = ++itemLoadSeqRef.current;
    if (!silent) {
      setItemLoading(true);
      setItemLoadError(null);
    }
    try {
      const res = await fetchItem(id);
      if (seq !== itemLoadSeqRef.current) return;
      setLoadedItem(res.item);
      setHead((prev) => Math.max(prev, res.head));
      setItemLoadError(null);
      setItems((prev) =>
        prev.map((entry) =>
          entry.id === res.item.id
            ? {
                ...entry,
                version: res.item.version,
                updatedAt: res.item.updatedAt,
                writer: res.item.writer,
              }
            : entry,
        ),
      );
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      if (seq !== itemLoadSeqRef.current) return;
      const msg = err instanceof ApiError ? err.message : '加载条目失败，请重试。';
      setItemLoadError(msg);
      if (!silent) {
        setLoadedItem((prev) => (prev?.id === id ? prev : null));
      }
    } finally {
      if (seq === itemLoadSeqRef.current) {
        setItemLoading(false);
      }
    }
  }, []);

  const entry = useRef({ path: initialRouteRef.current.canonicalPath, section: listSection, reader: false, chatDepth: 0 });
  const locationId = useRef(0);
  const writeRoute = useCallback((path: string, section: ListSection, reader = false, chatDepth = 0, replace = false) => {
    entry.current = { path, section, reader, chatDepth };
    window.history[replace ? 'replaceState' : 'pushState']({ section, reader, chatDepth }, '', path);
    locationId.current++;
  }, []);

  // Give even direct reader links a real back target. No queries, drafts or
  // credentials are serialized into history.state.
  useLayoutEffect(() => {
    const r = initialRouteRef.current;
    const reader = r.view === 'file' || r.view === 'item' || r.view === 'memory';
    const section = entry.current.section;
    if (reader && !history.state?.reader) {
      writeRoute(section === 'memory' ? MEMORY_LIST_CANONICAL_PATH : LIST_CANONICAL_PATH, section, false, 0, true);
      writeRoute(r.canonicalPath, section, true);
    } else {
      writeRoute(r.canonicalPath, section, reader, 0, true);
    }
  }, [writeRoute]);

  // 启动加载：并发 bootstrap + （若深链直达）单条目内容或文件列表
  useEffect(() => {
    let cancelled = false;
    const initRoute = initialRouteRef.current;

    const runBootstrap = async () => {
      setListLoading(true);
      setListError(null);
      try {
        const res = await fetchBootstrap();
        if (cancelled) return;
        setAccount(res.account);
        setCsrfToken(res.csrfToken);
        setHead(res.head);
        setGroups(res.groups);
        setItems(res.items);
        setBootstrapped(true);

      } catch (err) {
        if (err instanceof NotLoggedInError || cancelled) return;
        setListError(err instanceof ApiError ? err.message : '加载清单失败，请重试。');
      } finally {
        if (!cancelled) setListLoading(false);
      }
    };

    void runBootstrap();
    if (initRoute.view === 'item' && initRoute.itemId) {
      void loadItemById(initRoute.itemId);
    } else if (initRoute.view === 'file' && initRoute.fileId) {
      void loadFilesList();
    } else if (initRoute.view === 'memory' && initRoute.memoryId) {
      void loadMemoryById(initRoute.memoryId);
    } else if (initRoute.view === 'list' && initRoute.section === 'memory') {
      void loadMemoriesList();
    }

    return () => {
      cancelled = true;
    };
  }, [loadFilesList, loadItemById, loadMemoriesList, loadMemoryById]);

  // 未保存改动时拦截关闭/刷新标签页
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty]);

  // 后台切回自动增量同步（仅查看模式下触发，不干扰编辑中的草稿）
  useEffect(() => {
    if (!bootstrapped) return;
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if (isEditingRef.current) return;

      void (async () => {
        try {
          const res = await fetchManifest(headRef.current);
          if (!res.changed) return;
          setHead(res.head);
          setGroups(res.groups);
          setItems(res.items);
          if (
            activeTabRef.current === 'view'
            && viewModeRef.current === 'item'
            && selectedItemIdRef.current
            && !isEditingRef.current
          ) {
            await loadItemById(selectedItemIdRef.current, { silent: true });
          } else if (
            activeTabRef.current === 'view'
            && viewModeRef.current === 'memory'
            && selectedMemoryIdRef.current
            && !isEditingRef.current
          ) {
            await loadMemoryById(selectedMemoryIdRef.current, { silent: true });
          }
          flashStatus('已同步最新内容');
        } catch (err) {
          if (err instanceof NotLoggedInError) return;
          // 后台静默同步失败不打断阅读
        }
      })();
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [bootstrapped, flashStatus, loadItemById, loadMemoryById]);

  const resetEditState = useCallback(() => {
    setIsEditing(false);
    setOriginalEditText('');
    setDraftText('');
    setEditError(null);
    setConflictInfo(null);
    setSaving(false);
    setMemoryCreating(false);
    setMemoryEditing(false);
    setOriginalMemoryDraft(EMPTY_MEMORY_DRAFT);
    setMemoryDraft(EMPTY_MEMORY_DRAFT);
    setMemoryEditError(null);
    setMemoryConflictInfo(null);
    setMemorySaving(false);
  }, []);

  const savingRef = useRef(false);
  savingRef.current = saving || memorySaving;
  const guardUnsavedLeave = useCallback((action: () => void) => {
    if (savingRef.current) return;
    if (isDirtyRef.current) {
      setPendingLeaveAction(() => action);
      return;
    }
    resetEditState();
    action();
  }, [resetEditState]);

  // 响应浏览器前进/后退
  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      const previous = entry.current;
      if (isDirtyRef.current || savingRef.current) {
        writeRoute(previous.path, previous.section, previous.reader, previous.chatDepth);
        guardUnsavedLeave(() => { isDirtyRef.current = false; history.back(); });
        return;
      }
      setPendingLeaveAction(null);
      locationId.current++;
      entry.current = { path: location.pathname, section: event.state?.section ?? 'notebook',
        reader: Boolean(event.state?.reader), chatDepth: event.state?.chatDepth ?? 0 };
      const route = parseAiDeskRoute(window.location.pathname, window.location.search);
      resetEditState();
      setFileActionError(null);
      if (route.view === 'schedules') {
        setActiveTab('assistant');
        setAssistantSubView('schedules');
      } else if (route.view === 'assistant') {
        setActiveTab('assistant');
        setAssistantSubView('chat');
      } else if (route.view === 'memory' && route.memoryId) {
        setLoadedMemory(prev => prev?.id === route.memoryId ? prev : null);
        setSelectedMemoryId(route.memoryId);
        setListSection('memory');
        setViewMode('memory');
        setActiveTab('view');
        void loadMemoryById(route.memoryId);
      } else if (route.view === 'file' && route.fileId) {
        setSelectedFileId(route.fileId);
        setListSection('files');
        setViewMode('file');
        setActiveTab('view');
        void loadFilesList({ silent: filesLoaded });
      } else if (route.view === 'item' && route.itemId) {
        setLoadedItem(prev => prev?.id === route.itemId ? prev : null);
        setSelectedItemId(route.itemId);
        setListSection('notebook');
        setViewMode('item');
        setActiveTab('view');
        void loadItemById(route.itemId);
      } else {
        if (route.view === 'list' && route.section === 'memory') {
          setListSection('memory');
          if (!memoriesLoaded) void loadMemoriesList();
        } else if (event.state?.section === 'files') {
          setListSection('files');
          if (!filesLoaded) void loadFilesList();
        } else setListSection('notebook');
        setActiveTab('list');
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [filesLoaded, loadFilesList, loadItemById, loadMemoriesList, loadMemoryById, memoriesLoaded, resetEditState, guardUnsavedLeave, writeRoute]);

  const handleSelectListSection = useCallback((section: ListSection) => {
    setListSection(section);
    const targetPath = section === 'memory' ? MEMORY_LIST_CANONICAL_PATH : LIST_CANONICAL_PATH;
    if (section !== entry.current.section) writeRoute(targetPath, section);
    if (section === 'files' && !filesLoaded && !filesLoading) {
      void loadFilesList();
    } else if (section === 'memory' && !memoriesLoaded && !memoriesLoading) {
      void loadMemoriesList();
    }
  }, [filesLoaded, filesLoading, loadFilesList, loadMemoriesList, memoriesLoaded, memoriesLoading]);

  const handleManualRefresh = useCallback(async () => {
    setListRefreshing(true);
    setListError(null);
    try {
      if (listSection === 'files') {
        await loadFilesList();
        flashStatus('已刷新');
      } else if (listSection === 'memory') {
        await loadMemoriesList();
        flashStatus('已刷新');
      } else {
        const res = await fetchManifest();
        if (res.changed) {
          setHead(res.head);
          setGroups(res.groups);
          setItems(res.items);
        }
        flashStatus('已刷新');
      }
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setListError(err instanceof ApiError ? err.message : '刷新失败，请稍后重试。');
    } finally {
      setListRefreshing(false);
    }
  }, [flashStatus, listSection, loadFilesList, loadMemoriesList]);

  const openReader = useCallback((path: string, section: ListSection) => {
    if (activeTabRef.current !== 'list') {
      writeRoute(section === 'memory' ? MEMORY_LIST_CANONICAL_PATH : LIST_CANONICAL_PATH, section);
    }
    writeRoute(path, section, true);
    setListSection(section);
    setActiveTab('view');
    setPendingLeaveAction(null);
  }, [writeRoute]);

  const handleOpenItem = useCallback((summary: ManifestItemSummary) => {
    const targetPath = buildAiDeskItemPath(summary.id);
    openReader(targetPath, 'notebook');
    resetEditState();
    setSelectedItemId(summary.id);
    setViewMode('item');
    setActiveTab('view');
    if (loadedItem?.id !== summary.id) {
      setLoadedItem(null);
    }
    void loadItemById(summary.id);
  }, [loadItemById, loadedItem?.id, resetEditState]);

  const handleOpenFile = useCallback((file: FileManifestItem) => {
    const targetPath = buildAiDeskFilePath(file.id);
    openReader(targetPath, 'files');
    resetEditState();
    setFileActionError(null);
    setSelectedFileId(file.id);
    setViewMode('file');
    setActiveTab('view');
  }, [resetEditState]);

  const handleFileUploaded = useCallback((file: FileManifestItem, usage: BlobUsageInfo) => {
    setFiles((prev) => {
      const idx = prev.findIndex((f) => f.id === file.id);
      if (idx >= 0) {
        const next = prev.slice();
        next[idx] = file;
        return next;
      }
      return [...prev, file];
    });
    setFilesUsage(usage);
  }, []);

  // Chat attachments can become private after upload. Refresh on next file navigation
  // instead of keeping stale titles or pre-lock metadata in the Files view.
  const invalidateChatFiles = useCallback(() => {
    filesLoadSeqRef.current++;
    setFiles([]);
    setFilesLoaded(false);
    setFilesLoading(false);
  }, []);

  const chatQueue = useUploadQueue({ csrfToken, onUploaded: invalidateChatFiles });

  const handleOpenFileById = useCallback((fileId: string) => {
    if (!files.some((f) => f.id === fileId) && !filesLoading) {
      void loadFilesList();
    }
    handleOpenFile({ id: fileId } as FileManifestItem);
  }, [files, filesLoading, handleOpenFile, loadFilesList]);

  const handleOpenMemory = useCallback((summary: MemoryManifestItem) => {
    const targetPath = buildAiDeskMemoryPath(summary.id);
    openReader(targetPath, 'memory');
    resetEditState();
    setSelectedMemoryId(summary.id);
    setListSection('memory');
    setViewMode('memory');
    setActiveTab('view');
    if (loadedMemory?.id !== summary.id) {
      setLoadedMemory(null);
      setLoadedMemoryVersion(0);
    }
    void loadMemoryById(summary.id);
  }, [loadMemoryById, loadedMemory?.id, resetEditState]);

  const handleStartCreateMemory = useCallback(() => {
    openReader(MEMORY_LIST_CANONICAL_PATH, 'memory');
    resetEditState();
    setMemoryCreating(true);
    setOriginalMemoryDraft(EMPTY_MEMORY_DRAFT);
    setMemoryDraft(EMPTY_MEMORY_DRAFT);
    setListSection('memory');
    setViewMode('memory');
    setActiveTab('view');
  }, [resetEditState]);

  const navigateToList = useCallback((targetSection?: ListSection) => {
    const effective = targetSection ?? listSection;
    const targetPath = effective === 'memory' ? MEMORY_LIST_CANONICAL_PATH : LIST_CANONICAL_PATH;
    writeRoute(targetPath, effective, false, 0, true);
    if (targetSection) {
      setListSection(targetSection);
    }
    if (effective === 'memory' && !memoriesLoaded && !memoriesLoading) {
      void loadMemoriesList();
    } else if (effective === 'files' && !filesLoaded && !filesLoading) {
      void loadFilesList();
    }
    setActiveTab('list');
  }, [filesLoaded, filesLoading, listSection, loadFilesList, loadMemoriesList, memoriesLoaded, memoriesLoading]);

  const handleBackToList = useCallback(() => {
    guardUnsavedLeave(() => history.back());
  }, [guardUnsavedLeave, navigateToList]);

  const handleBackToFilesList = useCallback(() => {
    setFileActionError(null);
    history.back();
  }, []);

  const handleBackToMemoryList = useCallback(() => {
    guardUnsavedLeave(() => history.back());
  }, [guardUnsavedLeave, navigateToList]);

  const handleChangeAssistantSubView = useCallback((next: AssistantSubView) => {
    setAssistantSubView(next);
    const target = next === 'schedules' ? SCHEDULES_CANONICAL_PATH : ASSISTANT_CANONICAL_PATH;
    if (window.location.pathname !== target) {
      writeRoute(target, listSection, false, entry.current.chatDepth ? entry.current.chatDepth + 1 : 0);
    }
  }, [listSection, writeRoute]);

  const handleSelectTab = (tab: ActiveTab) => {
    if (tab === 'assistant') {
      if (activeTab === 'assistant') {
        if (assistantSubView === 'schedules') handleChangeAssistantSubView('chat');
        return;
      }
      guardUnsavedLeave(() => {
        setAssistantSubView('chat');
        writeRoute(ASSISTANT_CANONICAL_PATH, listSection, false, 1);
        setActiveTab('assistant');
      });
    } else if (activeTab === 'assistant') {
      if (entry.current.chatDepth) history.go(-entry.current.chatDepth);
      else navigateToList();
    }
  };

  const handlePatchFile = useCallback(async (
    id: string,
    patch: { title?: string; group?: string; summary?: string; protected?: boolean; access?: FileAccess },
  ): Promise<boolean> => {
    setFileBusy(true);
    setFileActionError(null);
    try {
      const res = await patchFile(id, { ...patch, csrfToken });
      setFiles((prev) => prev.map((f) => (f.id === id ? res.file : f)));
      if (patch.protected === true) flashStatus('已开启防改保护');
      else if (patch.protected === false) flashStatus('已解除防改保护');
      else if (patch.access === 'secret') flashStatus('已设为保密文件');
      else if (patch.access === 'normal') flashStatus('已取消保密');
      else flashStatus('已更新');
      return true;
    } catch (err) {
      if (err instanceof NotLoggedInError) return false;
      setFileActionError(err instanceof ApiError ? err.message : '更新文件信息失败，请重试。');
      return false;
    } finally {
      setFileBusy(false);
    }
  }, [csrfToken, flashStatus]);

  const handleTransferFiles = useCallback(async (
    ids: string[],
    targetBackend: FileBackend,
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    setFileBusy(true);
    setFileActionError(null);
    try {
      const res = await transferFiles(ids, targetBackend, { csrfToken });
      const updatedMap = new Map(res.transferred.map((f) => [f.id, f]));
      setFiles((prev) => prev.map((f) => updatedMap.get(f.id) ?? f));
      if (res.usage) {
        setFilesUsage(res.usage);
      }
      void loadFilesList({ silent: true });
      const label = targetBackend === 'neco-linux' ? 'neco-linux' : 'VisuHive';
      flashStatus(
        res.transferred.length > 0
          ? `已转移 ${res.transferred.length} 个文件至 ${label}`
          : `所选文件已在 ${label}`,
      );
      return { ok: true };
    } catch (err) {
      if (err instanceof NotLoggedInError) return { ok: false, error: '请先登录。' };
      const msg = err instanceof ApiError ? err.message : '云盘转移失败，请重试。';
      setFileActionError(msg);
      return { ok: false, error: msg };
    } finally {
      setFileBusy(false);
    }
  }, [csrfToken, flashStatus, loadFilesList]);

  const handleDeleteFile = useCallback(async (id: string) => {
    setFileBusy(true);
    setFileActionError(null);
    try {
      const res = await deleteFile(id, { csrfToken });
      setFiles((prev) => prev.filter((f) => f.id !== id));
      if (res.usage) {
        setFilesUsage(res.usage);
      }
      setSelectedFileId((prev) => (prev === id ? null : prev));
      navigateToList('files');
      flashStatus('已删除文件');
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setFileActionError(err instanceof ApiError ? err.message : '删除文件失败，请重试。');
    } finally {
      setFileBusy(false);
    }
  }, [csrfToken, flashStatus, navigateToList]);

  const handleEnterEdit = useCallback(() => {
    if (!loadedItem) return;
    itemLoadSeqRef.current++;
    const plain = itemPayloadToPlainText(loadedItem.kind, loadedItem.payload);
    setOriginalEditText(plain);
    setDraftText(plain);
    setEditError(null);
    setConflictInfo(null);
    setIsEditing(true);
  }, [loadedItem]);

  const handleCancelEdit = useCallback(() => {
    guardUnsavedLeave(resetEditState);
  }, [guardUnsavedLeave, resetEditState]);

  const handleChangeDraft = useCallback((text: string) => {
    setDraftText(text);
    setEditError(null);
  }, []);

  const handleSaveAndView = useCallback(async () => {
    if (!loadedItem || saving) return;

    if (draftText === originalEditText) {
      resetEditState();
      return;
    }

    const decoded = plainTextToItemPayload(loadedItem.kind, draftText);
    if (!decoded.ok) {
      setEditError(decoded.error);
      setConflictInfo(null);
      return;
    }

    setSaving(true);
    setEditError(null);
    setConflictInfo(null);

    try {
      const res = await saveItem(loadedItem.id, {
        baseVersion: loadedItem.version,
        payload: decoded.payload,
        csrfToken,
      });
      setLoadedItem(res.item);
      setHead((prev) => Math.max(prev, res.head));
      setItems((prev) =>
        prev.map((entry) =>
          entry.id === res.item.id
            ? {
                ...entry,
                version: res.item.version,
                updatedAt: res.item.updatedAt,
                writer: res.item.writer,
              }
            : entry,
        ),
      );
      resetEditState();
      flashStatus('已保存');
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      if (err instanceof ApiError && err.status === 409 && err.code === 'conflict') {
        setConflictInfo({
          currentVersion: err.currentVersion,
          message: err.message,
        });
      } else {
        setEditError(err instanceof ApiError ? err.message : '保存失败，请重试。');
      }
    } finally {
      setSaving(false);
    }
  }, [csrfToken, draftText, flashStatus, loadedItem, originalEditText, resetEditState, saving]);

  const handleDiscardAndReloadLatest = useCallback(() => {
    if (!loadedItem) return;
    resetEditState();
    void loadItemById(loadedItem.id);
    flashStatus('已加载云端最新版');
  }, [flashStatus, loadItemById, loadedItem, resetEditState]);

  const handleRestoredItem = useCallback((res: RestoreItemResponse) => {
    setLoadedItem(res.item);
    setHead((prev) => Math.max(prev, res.head));
    setItems((prev) =>
      prev.map((entry) =>
        entry.id === res.item.id
          ? {
              ...entry,
              version: res.item.version,
              updatedAt: res.item.updatedAt,
              writer: res.item.writer,
            }
          : entry,
      ),
    );
    resetEditState();
    flashStatus(`已恢复到 v${res.restoredFrom}`);
  }, [flashStatus, resetEditState]);

  const handleEnterMemoryEdit = useCallback(() => {
    if (!loadedMemory) return;
    memoryDetailSeqRef.current++;
    const initial = memoryToDraft(loadedMemory);
    setOriginalMemoryDraft(initial);
    setMemoryDraft(initial);
    setMemoryEditError(null);
    setMemoryConflictInfo(null);
    setMemoryCreating(false);
    setMemoryEditing(true);
  }, [loadedMemory]);

  const handleCancelMemoryEdit = useCallback(() => {
    guardUnsavedLeave(() => { if (memoryCreating) history.back(); });
  }, [memoryCreating, guardUnsavedLeave]);

  const handleChangeMemoryDraft = useCallback((patch: Partial<MemoryDraft>) => {
    setMemoryDraft((prev) => ({ ...prev, ...patch }));
    setMemoryEditError(null);
  }, []);

  const handleSaveMemory = useCallback(async () => {
    if (memorySaving || memoryDeleting) return;
    const cleanTitle = memoryDraft.title.trim();
    if (!cleanTitle) {
      setMemoryEditError('记忆标题不能为空。');
      setMemoryConflictInfo(null);
      return;
    }

    const category = normalizeMemoryCategory(memoryDraft.category);
    const tags = normalizeMemoryTags(memoryDraft.tagsInput);
    const summary = memoryDraft.summary.trim();

    if (memoryCreating) {
      setMemorySaving(true);
      setMemoryEditError(null);
      setMemoryConflictInfo(null);
      try {
        const res = await createMemory({
          title: cleanTitle,
          category,
          tags,
          summary,
          pinned: memoryDraft.pinned,
          content: memoryDraft.content,
          csrfToken,
        });
        const entry = memoryPayloadToManifestItem(res.memory);
        setMemories((prev) =>
          sortMemoryManifestItems([...prev.filter((m) => m.id !== entry.id), entry]),
        );
        setMemoriesLoaded(true);
        setSelectedMemoryId(res.memory.id);
        setLoadedMemory(res.memory);
        setLoadedMemoryVersion(res.version);
        const targetPath = buildAiDeskMemoryPath(res.memory.id);
        writeRoute(targetPath, 'memory', true, 0, true);
        resetEditState();
        flashStatus('已新建记忆');
      } catch (err) {
        if (err instanceof NotLoggedInError) return;
        setMemoryEditError(err instanceof ApiError ? err.message : '新建记忆失败，请重试。');
      } finally {
        setMemorySaving(false);
      }
      return;
    }

    if (!loadedMemory) return;
    if (isMemoryDraftEqual(memoryDraft, originalMemoryDraft)) {
      resetEditState();
      return;
    }

    setMemorySaving(true);
    setMemoryEditError(null);
    setMemoryConflictInfo(null);
    try {
      const res = await updateMemory(loadedMemory.id, {
        baseVersion: loadedMemoryVersion,
        title: cleanTitle,
        category,
        tags,
        summary,
        pinned: memoryDraft.pinned,
        content: memoryDraft.content,
        csrfToken,
      });
      const entry = memoryPayloadToManifestItem(res.memory);
      setLoadedMemory(res.memory);
      setLoadedMemoryVersion(res.version);
      setMemories((prev) =>
        sortMemoryManifestItems([...prev.filter((m) => m.id !== entry.id), entry]),
      );
      resetEditState();
      flashStatus('已保存');
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      if (err instanceof ApiError && err.status === 409 && err.code === 'conflict') {
        setMemoryConflictInfo({
          currentVersion: err.currentVersion,
          message: err.message,
        });
      } else {
        setMemoryEditError(err instanceof ApiError ? err.message : '保存记忆失败，请重试。');
      }
    } finally {
      setMemorySaving(false);
    }
  }, [
    csrfToken,
    flashStatus,
    loadedMemory,
    loadedMemoryVersion,
    memoryCreating,
    memoryDeleting,
    memoryDraft,
    memorySaving,
    originalMemoryDraft,
    resetEditState,
  ]);

  const handleDiscardMemoryAndReload = useCallback(() => {
    if (!loadedMemory) return;
    resetEditState();
    void loadMemoryById(loadedMemory.id);
    flashStatus('已加载云端最新版');
  }, [flashStatus, loadMemoryById, loadedMemory, resetEditState]);

  const handleDeleteMemory = useCallback(async (id: string) => {
    setMemoryDeleting(true);
    setMemoryEditError(null);
    try {
      await deleteMemory(id, { csrfToken });
      setMemories((prev) => prev.filter((m) => m.id !== id));
      setSelectedMemoryId((prev) => (prev === id ? null : prev));
      setLoadedMemory((prev) => (prev?.id === id ? null : prev));
      setLoadedMemoryVersion(0);
      resetEditState();
      navigateToList('memory');
      flashStatus('已删除记忆');
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setMemoryEditError(err instanceof ApiError ? err.message : '删除记忆失败，请重试。');
    } finally {
      setMemoryDeleting(false);
    }
  }, [csrfToken, flashStatus, navigateToList, resetEditState]);

  const handlePatchItemMeta = useCallback(async (
    id: string,
    patch: { archived?: boolean; group?: string; title?: string },
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    setItemMetaBusy(true);
    try {
      const res = await patchItemMeta(id, { ...patch, csrfToken });
      setHead((prev) => Math.max(prev, res.head));
      setGroups(res.groups);
      setItems(res.items);
      if (res.item) {
        setLoadedItem((prev) =>
          prev && prev.id === id
            ? {
                ...prev,
                title: res.item.title,
                group: res.item.group,
                groupTitle: res.item.groupTitle,
                archived: res.item.archived,
                archivedAt: res.item.archivedAt,
              }
            : prev,
        );
      }
      if (patch.archived === true) flashStatus('已移入归档箱');
      else if (patch.archived === false) flashStatus('已恢复至原分组');
      else if (patch.group !== undefined && patch.title === undefined) flashStatus('已移动分组');
      else if (patch.title !== undefined && patch.group === undefined) flashStatus('已重命名');
      else flashStatus('已更新');
      return { ok: true };
    } catch (err) {
      if (err instanceof NotLoggedInError) return { ok: false, error: '请先登录。' };
      return { ok: false, error: err instanceof ApiError ? err.message : '操作失败，请重试。' };
    } finally {
      setItemMetaBusy(false);
    }
  }, [csrfToken, flashStatus]);

  const handleCreateItem = async (kind: NotebookKind, group: string, title: string) => {
    const start = locationId.current;
    setItemMetaBusy(true);
    try {
      const res = await createNotebookItem(kind, group, title, csrfToken);
      setHead(prev => Math.max(prev, res.head));
      setGroups(res.groups);
      setItems(res.items);
      if (start === locationId.current) {
        itemLoadSeqRef.current++;
        setItemLoading(false);
        setItemLoadError(null);
        setSelectedItemId(res.item.id);
        setLoadedItem(res.item);
        setViewMode('item');
        resetEditState();
        openReader(buildAiDeskItemPath(res.item.id), 'notebook');
        const text = itemPayloadToPlainText(kind, res.item.payload);
        setOriginalEditText(text);
        setDraftText(text);
        setIsEditing(true);
      }
      return { ok: true as const, id: res.item.id };
    } catch (e) {
      return { ok: false as const, error: e instanceof ApiError ? e.message : '创建失败，请刷新后重试。' };
    } finally { setItemMetaBusy(false); }
  };

  const handleCreateGroup = useCallback(async (
    title: string, previous?: NotebookGroup,
  ): Promise<{ ok: true; id: string } | { ok: false; error: string }> => {
    setItemMetaBusy(true);
    try {
      const res = await saveNotebookGroup({ title, previous, csrfToken });
      setHead((prev) => Math.max(prev, res.head));
      setGroups(res.groups);
      setItems(res.items);
      flashStatus(`已${previous ? '重命名' : '新建'}分组「${res.group.title}」`);
      return { ok: true, id: res.group.id };
    } catch (err) {
      if (err instanceof NotLoggedInError) return { ok: false, error: '请先登录。' };
      return { ok: false, error: err instanceof ApiError ? err.message : '新建分组失败，请重试。' };
    } finally {
      setItemMetaBusy(false);
    }
  }, [csrfToken, flashStatus]);

  const handleDeleteItem = useCallback(async (
    id: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    setItemDeleting(true);
    try {
      const wasViewingDeleted =
        activeTabRef.current === 'view'
        && viewModeRef.current === 'item'
        && selectedItemIdRef.current === id;
      const res = await deleteItem(id, { csrfToken });
      setHead((prev) => Math.max(prev, res.head));
      setGroups(res.groups);
      setItems(res.items);
      setSelectedItemId((prev) => (prev === id ? null : prev));
      setLoadedItem((prev) => (prev?.id === id ? null : prev));
      if (wasViewingDeleted) {
        resetEditState();
        navigateToList('notebook');
      }
      flashStatus('已永久删除');
      return { ok: true };
    } catch (err) {
      if (err instanceof NotLoggedInError) return { ok: false, error: '请先登录。' };
      return { ok: false, error: err instanceof ApiError ? err.message : '永久删除失败，请重试。' };
    } finally {
      setItemDeleting(false);
    }
  }, [csrfToken, flashStatus, navigateToList, resetEditState]);

  const handleConfirmLeave = useCallback(() => {
    const action = pendingLeaveAction;
    setPendingLeaveAction(null);
    isDirtyRef.current = false;
    resetEditState();
    action?.();
  }, [pendingLeaveAction, resetEditState]);

  return (
    <div className={`app-root${activeTab === 'assistant' ? ' app-root--assistant' : ''}`}>
      <SecretAccessBar
        bootstrapped={bootstrapped}
        csrfToken={csrfToken}
        items={items}
        onOpenItem={item => guardUnsavedLeave(() => handleOpenItem(item))}
        onOpenFileById={id => guardUnsavedLeave(() => handleOpenFileById(id))}
        onNotify={flashStatus}
      />
      <main className="app-main">
          <ListView
            active={activeTab === 'list'}
            onCreateItem={handleCreateItem}
            account={account}
            listSection={listSection}
            groups={groups}
            items={items}
            selectedItemId={selectedItemId}
            loading={listLoading}
            refreshing={listRefreshing}
            error={listError}
            itemMetaBusy={itemMetaBusy}
            itemDeleting={itemDeleting}
            csrfToken={csrfToken}
            onFileUploaded={handleFileUploaded}
            onPatchFile={handlePatchFile}
            onTransferFiles={handleTransferFiles}
            files={files}
            filesUsage={filesUsage}
            necoDrive={necoDrive}
            cacheUsageBytes={cacheUsageBytes}
            fileBusy={fileBusy}
            selectedFileId={selectedFileId}
            filesLoading={filesLoading}
            filesError={filesError}
            fileViewMode={fileViewMode}
            fileFolderPath={fileFolderPath}
            onChangeFileViewMode={setFileViewMode}
            onChangeFileFolderPath={setFileFolderPath}
            memories={memories}
            selectedMemoryId={selectedMemoryId}
            memoriesLoading={memoriesLoading}
            memoriesError={memoriesError}
            statusMessage={statusMessage}
            onSelectListSection={handleSelectListSection}
            onRefresh={() => void handleManualRefresh()}
            onOpenItem={handleOpenItem}
            onPatchItemMeta={handlePatchItemMeta}
            onCreateGroup={handleCreateGroup}
            onDeleteItem={handleDeleteItem}
            onOpenFile={handleOpenFile}
            onOpenMemory={handleOpenMemory}
            onCreateMemory={handleStartCreateMemory}
          />
        {activeTab === 'assistant' && (
          <AssistantView
            inputText={chatDraft}
            setInputText={setChatDraft}
            uploadQueue={chatQueue}
            account={account}
            csrfToken={csrfToken}
            statusMessage={statusMessage}
            onFilesChanged={invalidateChatFiles}
            onOpenFileById={handleOpenFileById}
            subView={assistantSubView}
            onChangeSubView={handleChangeAssistantSubView}
            onFlashStatus={flashStatus}
          />
        )}
        {activeTab === 'view' && (
          viewMode === 'memory' ? (
          <MemoryView key={selectedMemoryId}
            memory={loadedMemory}
            version={loadedMemoryVersion}
            requestedMemoryId={selectedMemoryId}
            loading={memoryLoading}
            loadError={memoryLoadError}
            isCreating={memoryCreating}
            isEditing={memoryEditing}
            draft={memoryDraft}
            saving={memorySaving}
            deleting={memoryDeleting}
            editError={memoryEditError}
            conflictInfo={memoryConflictInfo}
            statusMessage={statusMessage}
            onBackToList={handleBackToMemoryList}
            onRetryLoad={() => {
              if (selectedMemoryId) void loadMemoryById(selectedMemoryId);
            }}
            onEnterEdit={handleEnterMemoryEdit}
            onCancelEdit={handleCancelMemoryEdit}
            onChangeDraft={handleChangeMemoryDraft}
            onSave={() => void handleSaveMemory()}
            onDiscardAndReloadLatest={handleDiscardMemoryAndReload}
            onDelete={handleDeleteMemory}
          />
        ) : viewMode === 'file' ? (
          <FileView key={selectedFileId}
            file={selectedFile}
            requestedFileId={selectedFileId}
            necoDrive={necoDrive}
            csrfToken={csrfToken}
            loading={filesLoading}
            loadError={filesError}
            statusMessage={statusMessage}
            busy={fileBusy}
            actionError={fileActionError}
            onBackToList={handleBackToFilesList}
            onRetryLoad={() => void loadFilesList()}
            onPatchFile={handlePatchFile}
            onTransferFiles={handleTransferFiles}
            onFileUploaded={handleFileUploaded}
            onDeleteFile={handleDeleteFile}
          />
        ) : (
          <ItemView key={selectedItemId}
            item={loadedItem}
            groups={groups}
            csrfToken={csrfToken}
            requestedItemId={selectedItemId}
            loading={itemLoading}
            loadError={itemLoadError}
            isEditing={isEditing}
            draftText={draftText}
            saving={saving}
            metaBusy={itemMetaBusy}
            deleting={itemDeleting}
            editError={editError}
            conflictInfo={conflictInfo}
            statusMessage={statusMessage}
            onBackToList={handleBackToList}
            onRetryLoad={() => {
              if (selectedItemId) void loadItemById(selectedItemId);
            }}
            onEnterEdit={handleEnterEdit}
            onCancelEdit={handleCancelEdit}
            onSaveAndView={() => void handleSaveAndView()}
            onChangeDraft={handleChangeDraft}
            onDiscardAndReloadLatest={handleDiscardAndReloadLatest}
            onRestoredItem={handleRestoredItem}
            onPatchItemMeta={handlePatchItemMeta}
            onDeleteItem={handleDeleteItem}
          />
        ))}
      </main>
      {statusMessage && <div className="desk-notice" role="status">{statusMessage}</div>}

      <BottomNav
        activeTab={activeTab}
        onSelectTab={handleSelectTab}
        hasDirtyDraft={isDirty}
      />

      {pendingLeaveAction && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="leave-dialog-title">
          <div className="modal-card">
            <h2 id="leave-dialog-title" className="modal-card__title">放弃未保存的修改？</h2>
            <p className="modal-card__desc">
              你刚才编辑的内容还没有保存。离开后未保存的草稿会丢失。
            </p>
            <div className="modal-card__actions">
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => setPendingLeaveAction(null)}
              >
                继续编辑
              </button>
              <button
                type="button"
                className="btn btn--danger"
                onClick={handleConfirmLeave}
              >
                放弃修改
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
