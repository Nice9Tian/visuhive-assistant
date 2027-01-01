import { useLayoutEffect, useMemo, useRef, useState, type DragEvent as ReactDragEvent } from 'react';
import { getFileGroups, type NotebookGroup, type NotebookKind } from '@visuhive/assistant';
import { Action, DeskHeader, Icon, Menu } from './Desk.tsx';
import { formatFileSize, formatUpdatedAt, formatWriter, redirectToLogin } from '../api.ts';
import {
  buildDirectoryLevel,
  clampValidFolderPath,
  encodeUploadTargetPath,
  isPathPrefix,
  resolveFileHierarchyPath,
  splitPathSegments,
  type FolderCardNode,
} from '../fileHierarchy.ts';
import type {
  AccountInfo,
  BlobUsageInfo,
  FileAccess,
  FileBackend,
  FileListViewMode,
  FileManifestItem,
  ListSection,
  ManifestItemSummary,
  MemoryManifestItem,
  NecoDriveStatus,
} from '../types.ts';
import { useUploadQueue } from '../useUploadQueue.ts';
import { DeleteItemModal } from './DeleteItemModal.tsx';
import { getFileBackendLabel, getFileTypeBadge } from './FileView.tsx';
import { TransferFilesModal } from './TransferFilesModal.tsx';

interface ListViewProps {
  account: AccountInfo | null;
  listSection: ListSection;
  groups: NotebookGroup[];
  items: ManifestItemSummary[];
  selectedItemId: string | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  itemMetaBusy: boolean;
  itemDeleting: boolean;
  files: FileManifestItem[];
  filesUsage: BlobUsageInfo | null;
  necoDrive: NecoDriveStatus | null;
  cacheUsageBytes: number;
  fileBusy: boolean;
  selectedFileId: string | null;
  filesLoading: boolean;
  filesError: string | null;
  fileViewMode: FileListViewMode;
  fileFolderPath: string[];
  onChangeFileViewMode: (mode: FileListViewMode) => void;
  onChangeFileFolderPath: (path: string[]) => void;
  memories: MemoryManifestItem[];
  selectedMemoryId: string | null;
  memoriesLoading: boolean;
  memoriesError: string | null;
  statusMessage: string | null;
  csrfToken: string;
  onFileUploaded: (file: FileManifestItem, usage: BlobUsageInfo) => void;
  onPatchFile: (
    id: string,
    patch: { title?: string; group?: string; summary?: string; protected?: boolean; access?: FileAccess },
  ) => Promise<boolean>;
  onTransferFiles: (ids: string[], targetBackend: FileBackend) => Promise<{ ok: true } | { ok: false; error: string }>;
  onSelectListSection: (section: ListSection) => void;
  onRefresh: () => void;
  onOpenItem: (item: ManifestItemSummary) => void;
  onPatchItemMeta: (
    id: string,
    patch: { archived?: boolean; group?: string; title?: string },
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  active: boolean;
  onCreateItem: (kind: NotebookKind, group: string, title: string) => Promise<{ ok: true; id: string } | { ok: false; error: string }>;
  onCreateGroup: (title: string, previous?: NotebookGroup) => Promise<{ ok: true; id: string } | { ok: false; error: string }>;
  onDeleteItem: (id: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  onOpenFile: (file: FileManifestItem) => void;
  onOpenMemory: (memory: MemoryManifestItem) => void;
  onCreateMemory: () => void;
}

const KIND_LABELS: Record<NotebookKind, string> = {
  plan: '计划表',
  sheet: '表格',
  doc: '文档',
};

const DEFAULT_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
const sorts = ['最近更新', '名称排序', '最早更新'];
function timestamp(value: string | number | null | undefined) {
  if (!value) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(String(value)) || 0;
}
function compare(mode: number, a: {title: string; updatedAt?: string | number | null}, b: typeof a) {
  if (mode === 1) return a.title.localeCompare(b.title, 'zh-CN');
  return (mode === 0 ? -1 : 1) * (timestamp(a.updatedAt) - timestamp(b.updatedAt));
}
const FILTER_ALL = '__all__';
const FILTER_UNGROUPED = '__ungrouped__';

export function ListView({
  account,
  listSection,
  groups,
  items,
  selectedItemId,
  loading,
  refreshing,
  error,
  itemMetaBusy,
  itemDeleting,
  files,
  filesUsage,
  necoDrive,
  cacheUsageBytes,
  fileBusy,
  selectedFileId,
  filesLoading,
  filesError,
  fileViewMode,
  fileFolderPath,
  onChangeFileViewMode,
  onChangeFileFolderPath,
  memories,
  selectedMemoryId,
  memoriesLoading,
  memoriesError,
  statusMessage,
  csrfToken,
  onFileUploaded,
  onPatchFile: _onPatchFile,
  onTransferFiles,
  onSelectListSection,
  onRefresh,
  onOpenItem,
  onPatchItemMeta,
  active, onCreateItem, onCreateGroup,
  onDeleteItem,
  onOpenFile,
  onOpenMemory,
  onCreateMemory,
}: ListViewProps) {
  const [notebookQuery, setNotebookQuery] = useState('');
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveQuery, setArchiveQuery] = useState('');
  const [fileQuery, setFileQuery] = useState('');
  const [fileGroupFilter, setFileGroupFilter] = useState<string>(FILTER_ALL);
  const [uploadGroup, setUploadGroup] = useState('');
  const [fileDragActive, setFileDragActive] = useState(false);
  const [fileSelectMode, setFileSelectMode] = useState(false);
  const [selectedTransferIds, setSelectedTransferIds] = useState<string[]>([]);
  const [batchTransferOpen, setBatchTransferOpen] = useState(false);
  const [batchTransferError, setBatchTransferError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const uploadQueue = useUploadQueue({ csrfToken, onUploaded: onFileUploaded });
  const [memoryQuery, setMemoryQuery] = useState('');

  const [ordering, setOrdering] = useState({ notebook: 0, files: 0, memory: 0 });
  const [kindFilter, setKindFilter] = useState('');
  const [fileType, setFileType] = useState('');
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [renaming, setRenaming] = useState<NotebookGroup>();
  const [newItem, setNewItem] = useState<{ kind: NotebookKind; group: string; folder: string }>();
  const [locate, setLocate] = useState<string>();
  const library = useRef<HTMLDivElement>(null);
  const scroll = useRef({ notebook: 0, memory: 0, files: 0 });
  useLayoutEffect(() => {
    if (!active || !library.current) return;
    library.current.scrollTop = scroll.current[listSection];
    if (locate && listSection === 'notebook') {
      library.current.querySelector<HTMLElement>(locate)?.scrollIntoView({ block: 'center' });
      // Clearing locate reruns this effect before the browser dispatches scroll.
      scroll.current[listSection] = library.current.scrollTop;
      setLocate(undefined);
    }
  }, [active, listSection, locate]);
  const toggle = (id: string) => setCollapsed(old => {
    const next = new Set(old);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const sort = ordering[listSection];
  const [query, setQuery, label, placeholder] = listSection === 'notebook'
    ? [notebookQuery, setNotebookQuery, '搜索表格或文档', '搜索记事本'] as const
    : listSection === 'memory' ? [memoryQuery, setMemoryQuery, '搜索记忆', '搜索记忆'] as const
    : [fileQuery, setFileQuery, '搜索文件', '搜索云盘'] as const;

  // 新建分组弹窗
  const [groupModalOpen, setGroupModalOpen] = useState(false);
  const [newGroupTitle, setNewGroupTitle] = useState('');
  const [groupModalError, setGroupModalError] = useState<string | null>(null);

  // 条目管理弹窗（重命名、移动分组、归档/恢复、永久删除）
  const [managingItem, setManagingItem] = useState<ManifestItemSummary | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editGroup, setEditGroup] = useState('');
  const [manageError, setManageError] = useState<string | null>(null);
  const [quickError, setQuickError] = useState<string | null>(null);

  // 永久删除二次确认弹窗
  const [deletingTarget, setDeletingTarget] = useState<ManifestItemSummary | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const itemBusy = itemMetaBusy || itemDeleting;

  const activeItems = useMemo(() => items.filter(item => !item.archived && (!kindFilter || item.kind === kindFilter))
    .sort((a, b) => compare(ordering.notebook, a, b)), [items, kindFilter, ordering]);
  const archivedItems = useMemo(() => items.filter((item) => Boolean(item.archived)), [items]);

  const filteredSections = useMemo(() => {
    const q = notebookQuery.trim().toLowerCase();
    const matched = q
      ? activeItems.filter((item) => {
          const hay = [
            item.title,
            item.id,
            item.groupTitle,
            KIND_LABELS[item.kind],
          ]
            .join(' ')
            .toLowerCase();
          return hay.includes(q);
        })
      : activeItems;

    const buckets = new Map<string, ManifestItemSummary[]>();
    for (const item of matched) {
      const list = buckets.get(item.group) ?? [];
      list.push(item);
      buckets.set(item.group, list);
    }

    const ordered: Array<{ id: string; title: string; items: ManifestItemSummary[]; builtin?: boolean }> = [];
    const usedGroupIds = new Set<string>();
    for (const g of groups.length ? groups : getFileGroups(null)) {
      const list = buckets.get(g.id) ?? [];
      if (list.length > 0 || (!q && !kindFilter)) {
        ordered.push({ id: g.id, title: g.title, items: list, builtin: g.builtin });
        usedGroupIds.add(g.id);
      }
    }
    for (const [gid, list] of buckets.entries()) {
      if (!usedGroupIds.has(gid) && list.length > 0) {
        ordered.push({ id: gid, title: list[0]?.groupTitle || gid, items: list });
      }
    }
    return ordered;
  }, [groups, activeItems, notebookQuery, kindFilter]);

  const filteredArchivedItems = useMemo(() => {
    const q = archiveQuery.trim().toLowerCase();
    if (!q) return archivedItems;
    return archivedItems.filter((item) => {
      const hay = [
        item.title,
        item.id,
        item.groupTitle,
        KIND_LABELS[item.kind],
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [archiveQuery, archivedItems]);

  const openManageModal = (item: ManifestItemSummary) => {
    setManagingItem(item);
    setEditTitle(item.title || item.id);
    setEditGroup(item.group);
    setManageError(null);
  };

  const askName = (item?: typeof newItem, folder?: NotebookGroup) => {
    setNewGroupTitle(folder?.title ?? '');
    setRenaming(folder);
    setNewItem(item);
    setGroupModalError(null);
    setGroupModalOpen(true);
  };
  const handleSubmitNewGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (itemBusy) return;
    const clean = newGroupTitle.trim();
    if (!clean) {
      setGroupModalError('名称不能为空。');
      return;
    }
    setGroupModalError(null);
    const res = newItem ? await onCreateItem(newItem.kind, newItem.group, clean) : await onCreateGroup(clean, renaming);
    if (res.ok) {
      setNotebookQuery('');
      setKindFilter('');
      setCollapsed(old => {
        const next = new Set(old);
        next.delete(newItem?.group ?? res.id);
        return next;
      });
      setLocate(`[${newItem ? 'data-record' : 'data-group-id'}="${CSS.escape(res.id)}"]`);
      setNewGroupTitle('');
      setGroupModalOpen(false);
    } else {
      setGroupModalError(res.error);
    }
  };

  const handleSaveManageItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!managingItem) return;
    const cleanTitle = editTitle.trim();
    if (!cleanTitle) {
      setManageError('标题不能为空。');
      return;
    }
    const patch: { title?: string; group?: string } = {};
    if (cleanTitle !== managingItem.title) patch.title = cleanTitle;
    if (editGroup && editGroup !== managingItem.group) patch.group = editGroup;
    if (patch.title === undefined && patch.group === undefined) {
      setManagingItem(null);
      return;
    }
    setManageError(null);
    const res = await onPatchItemMeta(managingItem.id, patch);
    if (res.ok) {
      setManagingItem(null);
    } else {
      setManageError(res.error);
    }
  };

  const handleToggleArchiveFromModal = async () => {
    if (!managingItem) return;
    setManageError(null);
    const res = await onPatchItemMeta(managingItem.id, { archived: !managingItem.archived });
    if (res.ok) {
      setManagingItem(null);
    } else {
      setManageError(res.error);
    }
  };

  const handleQuickRestore = async (item: ManifestItemSummary) => {
    setQuickError(null);
    const res = await onPatchItemMeta(item.id, { archived: false });
    if (!res.ok) {
      setQuickError(res.error);
    }
  };

  const openDeleteConfirm = (item: ManifestItemSummary) => {
    if (item.id === 'plan' || item.kind === 'plan') return;
    setDeleteError(null);
    setDeletingTarget(item);
  };

  const handleConfirmDeleteItem = async () => {
    if (!deletingTarget || itemDeleting) return;
    setDeleteError(null);
    const res = await onDeleteItem(deletingTarget.id);
    if (res.ok) {
      setDeletingTarget(null);
    } else {
      setDeleteError(res.error);
    }
  };

  const fileGroupStats = useMemo(() => {
    const counts = new Map<string, number>();
    let ungrouped = 0;
    for (const file of files) {
      const g = (file.group || '').trim();
      if (!g) ungrouped += 1;
      else counts.set(g, (counts.get(g) ?? 0) + 1);
    }
    const groupsSorted = [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
    return { groups: groupsSorted, ungrouped };
  }, [files]);

  // 当前筛选的分组已无文件时自动回到「全部」，避免出现空白列表。
  const effectiveGroupFilter = useMemo(() => {
    if (fileGroupFilter === FILTER_ALL) return FILTER_ALL;
    if (fileGroupFilter === FILTER_UNGROUPED) {
      return fileGroupStats.ungrouped > 0 ? FILTER_UNGROUPED : FILTER_ALL;
    }
    return fileGroupStats.groups.some((g) => g.name === fileGroupFilter) ? fileGroupFilter : FILTER_ALL;
  }, [fileGroupFilter, fileGroupStats]);

  const effectiveFolderPath = useMemo(
    () => clampValidFolderPath(files, fileFolderPath),
    [fileFolderPath, files],
  );

  const visibleFiles = useMemo(() => files.filter(file => !fileType || getFileTypeBadge(file).label === fileType)
    .sort((a, b) => compare(ordering.files, a, b)), [files, fileType, ordering]);
  const directoryLevel = useMemo(() => {
    const level = buildDirectoryLevel(visibleFiles, effectiveFolderPath);
    level.directFiles.sort((a, b) => compare(ordering.files, a.file, b.file));
    return level;
  }, [effectiveFolderPath, visibleFiles, ordering]);

  const isTreeMode = fileViewMode === 'tree';
  const trimmedFileQuery = fileQuery.trim();
  const isTreeSearching = isTreeMode && trimmedFileQuery.length > 0;

  const uploadPreviewSegments = useMemo(
    () => [...effectiveFolderPath, ...splitPathSegments(uploadGroup)],
    [effectiveFolderPath, uploadGroup],
  );

  const handleStartUpload = (picked: File[]) => {
    if (picked.length === 0) return;
    const typed = uploadGroup.trim();
    const basePath = isTreeMode
      ? effectiveFolderPath
      : (!typed && effectiveGroupFilter !== FILTER_ALL && effectiveGroupFilter !== FILTER_UNGROUPED
        ? [effectiveGroupFilter]
        : []);
    const extraInput = typed;

    uploadQueue.clearFinished();
    uploadQueue.addFiles(picked, {
      resolveTarget: (file) => {
        const encoded = encodeUploadTargetPath(basePath, extraInput, file.name);
        return {
          group: encoded.group,
          title: encoded.title,
          targetPathLabel: encoded.targetSegments.length > 0 ? encoded.targetSegments.join('/') : undefined,
        };
      },
    });
    if (typed) {
      setUploadGroup('');
    }
  };

  const hasFilesInDrag = (e: ReactDragEvent<HTMLElement>) =>
    Array.from(e.dataTransfer?.types ?? []).includes('Files');

  const matchesFileQuery = (file: FileManifestItem, qLower: string): boolean => {
    const badge = getFileTypeBadge(file);
    const resolved = resolveFileHierarchyPath(file);
    const hay = [
      file.title,
      resolved.leafTitle,
      resolved.folderPathKey,
      file.fileName,
      file.mimeType,
      file.group || '',
      file.summary || '',
      file.id,
      badge.label,
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(qLower);
  };

  const filteredFiles = useMemo(() => {
    const q = trimmedFileQuery.toLowerCase();
    const byGroup = effectiveGroupFilter === FILTER_ALL
      ? visibleFiles
      : visibleFiles.filter((file) => {
          const g = (file.group || '').trim();
          return effectiveGroupFilter === FILTER_UNGROUPED ? !g : g === effectiveGroupFilter;
        });
    if (!q) return byGroup;
    return byGroup.filter((file) => matchesFileQuery(file, q));
  }, [effectiveGroupFilter, visibleFiles, trimmedFileQuery]);

  const treeSearchResult = useMemo(() => {
    if (!isTreeSearching) {
      return {
        scopedMatches: [] as Array<{ file: FileManifestItem; resolved: ReturnType<typeof resolveFileHierarchyPath> }>,
        allMatchCount: 0,
      };
    }
    const q = trimmedFileQuery.toLowerCase();
    const allMatches: Array<{ file: FileManifestItem; resolved: ReturnType<typeof resolveFileHierarchyPath> }> = [];
    for (const file of visibleFiles) {
      if (matchesFileQuery(file, q)) {
        allMatches.push({ file, resolved: resolveFileHierarchyPath(file) });
      }
    }
    if (effectiveFolderPath.length === 0) {
      return { scopedMatches: allMatches, allMatchCount: allMatches.length };
    }
    const scopedMatches = allMatches.filter((entry) =>
      isPathPrefix(entry.resolved.folderSegments, effectiveFolderPath),
    );
    return { scopedMatches, allMatchCount: allMatches.length };
  }, [effectiveFolderPath, visibleFiles, isTreeSearching, trimmedFileQuery]);

  const validSelectedTransferIds = useMemo(() => {
    if (selectedTransferIds.length === 0) return [];
    const existingIds = new Set(files.map((f) => f.id));
    return selectedTransferIds.filter((id) => existingIds.has(id));
  }, [files, selectedTransferIds]);

  const selectedIdSet = useMemo(
    () => new Set(validSelectedTransferIds),
    [validSelectedTransferIds],
  );

  const currentScopeFileIds = useMemo(() => {
    if (isTreeMode) {
      return isTreeSearching
        ? treeSearchResult.scopedMatches.map((entry) => entry.file.id)
        : directoryLevel.descendantIds;
    }
    return filteredFiles.map((f) => f.id);
  }, [directoryLevel.descendantIds, filteredFiles, isTreeMode, isTreeSearching, treeSearchResult.scopedMatches]);

  const allCurrentScopeSelected =
    currentScopeFileIds.length > 0 && currentScopeFileIds.every((id) => selectedIdSet.has(id));

  const toggleSingleTransferId = (fileId: string) => {
    setSelectedTransferIds((prev) =>
      prev.includes(fileId) ? prev.filter((id) => id !== fileId) : [...prev, fileId],
    );
  };

  const toggleFolderTransferIds = (folder: FolderCardNode) => {
    const allSelected =
      folder.descendantIds.length > 0
      && folder.descendantIds.every((id) => selectedIdSet.has(id));
    const idSet = new Set(folder.descendantIds);
    setSelectedTransferIds((prev) => {
      if (allSelected) {
        return prev.filter((id) => !idSet.has(id));
      }
      const next = new Set(prev);
      for (const id of folder.descendantIds) next.add(id);
      return [...next];
    });
  };

  const renderFileCard = (
    file: FileManifestItem,
    opts: {
      displayTitle: string;
      pathSegmentsForChip?: string[];
      showGroupChip: boolean;
      hideRedundantFileName: boolean;
    },
  ) => {
    const badge = getFileTypeBadge(file);
    const timeStr = formatUpdatedAt(file.updatedAt || file.createdAt);
    const isSelected = selectedFileId === file.id;
    const backend: FileBackend = file.backend || 'visuhive';
    const isNecoCached = backend === 'neco-linux' && file.cache?.state === 'resident';
    const isChecked = selectedIdSet.has(file.id);
    const hasPathChip = Boolean(opts.pathSegmentsForChip && opts.pathSegmentsForChip.length > 0);
    const onActivate = () => (fileSelectMode ? toggleSingleTransferId(file.id) : onOpenFile(file));

    const cardBody = (
      <>
        <div className="item-card__main">
          <div className="item-card__top">
            <span className={`fileTile ${badge.tone}Tile`}><Icon name={badge.tone === 'image' ? 'photo' : 'doc'}/></span>
            <span className={`kind-badge file-badge--${badge.tone}`}>
              {badge.label}
            </span>
            <span className="item-card__title" title={file.title || file.fileName}>
              {opts.displayTitle}
            </span>
          </div>

          <div className="item-card__meta">
            <span className={`backend-badge backend-badge--${backend}`}>
              {getFileBackendLabel(backend)}
            </span>
            {backend === 'neco-linux' && (
              <span className={`cache-tag cache-tag--${isNecoCached ? 'resident' : 'local'}`}>
                {isNecoCached ? '已缓存' : '本地源'}
              </span>
            )}
            {file.protected && (
              <span className="file-flag-badge file-flag-badge--protected"><Icon name="lockIcon"/> 已保护</span>
            )}
            {file.access === 'secret' && (
              <span className="access-tag access-tag--secret">保密</span>
            )}
            {hasPathChip && opts.pathSegmentsForChip && (
              <button
                type="button"
                className="meta-chip meta-chip--folder-link"
                data-testid="file-search-path-chip"
                onClick={(e) => {
                  e.stopPropagation();
                  setFileQuery('');
                  onChangeFileFolderPath(opts.pathSegmentsForChip!);
                }}
              >
                <span aria-hidden="true"><Icon name="folder"/> </span>
                {opts.pathSegmentsForChip.join(' / ')}
              </button>
            )}
            {(!opts.hideRedundantFileName || file.fileName !== opts.displayTitle) && (
              <span className="meta-text file-card__name">{file.fileName}</span>
            )}
            <span className="meta-chip">{formatFileSize(file.size)}</span>
            {opts.showGroupChip && file.group && <span className="meta-chip">{file.group}</span>}
            {file.previewBlobId && <span className="meta-chip meta-chip--accent">可预览</span>}
            {timeStr && <span className="meta-text">{timeStr}</span>}
          </div>

          {file.summary && (
            <p className="file-card__summary">{file.summary}</p>
          )}
        </div>

        <svg className="item-card__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <polyline points="9 18 15 12 9 6" />
        </svg>
      </>
    );

    return (
      <div key={file.id} className={`file-card-wrap${fileSelectMode ? ' is-selectable' : ''}`}>
        {fileSelectMode && (
          <label className="file-select-check">
            <input
              type="checkbox"
              checked={isChecked}
              onChange={() => toggleSingleTransferId(file.id)}
              aria-label={`选择 ${opts.displayTitle}`}
            />
          </label>
        )}
        {hasPathChip ? (
          <div
            className={`item-card file-card${isSelected ? ' is-selected' : ''}`}
            role="button"
            tabIndex={0}
            onClick={onActivate}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onActivate();
              }
            }}
          >
            {cardBody}
          </div>
        ) : (
          <button
            type="button"
            className={`item-card file-card${isSelected ? ' is-selected' : ''}`}
            onClick={onActivate}
          >
            {cardBody}
          </button>
        )}
      </div>
    );
  };

  const filteredMemories = useMemo(() => {
    const q = memoryQuery.trim().toLowerCase();
    const sorted = memories.slice().sort((a, b) => Number(b.pinned) - Number(a.pinned) || compare(ordering.memory, a, b));
    if (!q) return sorted;
    return sorted.filter((mem) => {
      const hay = [
        mem.title,
        mem.category,
        mem.tags.join(' '),
        mem.summary,
        mem.id,
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [memories, memoryQuery, ordering]);

  const usedBytes = filesUsage?.usedBytes ?? 0;
  const limitBytes = filesUsage?.limitBytes || DEFAULT_LIMIT_BYTES;
  const quotaPercent = limitBytes > 0 ? Math.min(100, Math.round((usedBytes / limitBytes) * 1000) / 10) : 0;
  const quotaTone = quotaPercent >= 95 ? 'danger' : (quotaPercent >= 80 ? 'warn' : 'normal');

  return (
    <div className="page-shell" hidden={!active}>
      <DeskHeader>
        <div className="wrap" id="categories" role="tablist" aria-label="内容类型">
          {(['notebook', 'files', 'memory'] as const).map((tab, index) => (
            <button key={tab} role="tab" aria-selected={listSection === tab}
              onClick={() => listSection === tab ? library.current?.scrollTo(0, 0) : onSelectListSection(tab)}>
              <Icon name={tab === 'files' ? 'cloud' : tab}/>{['记事本', '云盘', 'AI 记忆'][index]}
            </button>
          ))}
        </div>
      </DeskHeader>
      <div id="library" ref={library} onScroll={e => {
        if (active) scroll.current[listSection] = e.currentTarget.scrollTop;
      }}>
        <div className="wrap" id="listing">
          <div id="toolbar">
            <div className="find"><Icon name="searchIcon"/>
              <input type="search" autoComplete="off" value={query} onChange={e => setQuery(e.target.value)}
                aria-label={label} placeholder={placeholder}/>
              {query && <button id="clear" aria-label="清空搜索" onClick={() => setQuery('')}><Icon name="x"/></button>}
            </div>
            <Menu label="排序与筛选" id="order" icon="sortIcon" className={`neutral${sort || (listSection === 'notebook' ? kindFilter : listSection === 'files' && fileType) ? ' filtered' : ''}`}
              trigger={<span>{sorts[sort]}</span>}>
              <div className="menuTitle">排序方式</div>
              {sorts.map((name, i) => <Action key={name} selected={i === sort}
                onClick={() => setOrdering({ ...ordering, [listSection]: i })}>{name}</Action>)}
              {listSection === 'notebook' && <><hr/>{['', 'doc', 'sheet', 'plan'].map(k =>
                <Action key={k} icon={k} onClick={() => setKindFilter(k)} selected={kindFilter === k}>
                  {KIND_LABELS[k as NotebookKind] || '全部类型'}
                </Action>)}</>}
              {listSection === 'files' && <><hr/>{['', ...new Set(files.map(f => getFileTypeBadge(f).label))].map(k =>
                <Action key={k} onClick={() => setFileType(k)} selected={fileType === k}>{k || '全部类型'}</Action>)}</>}
              <hr/><div className="menuTitle">{account?.name}</div>
              <Action icon="refresh" disabled={refreshing} onClick={onRefresh}>刷新列表</Action>
              <Action icon="lockIcon" onClick={redirectToLogin}>登录 / 切换账号</Action>
            </Menu>
            {listSection === 'notebook' ? (
              <button className="neutral addHere folderAdd" aria-label="新建文件夹" title="新建文件夹"
                disabled={loading || itemBusy || !csrfToken} onClick={() => askName()}><Icon name="folderPlus"/></button>
            ) : listSection === 'files' ? (
              <button className="neutral addHere" id="files-upload-btn" aria-label="上传文件" title="上传文件"
                disabled={!csrfToken} onClick={() => fileInputRef.current?.click()}><Icon name="upload"/></button>
            ) : <button className="neutral addHere" aria-label="新建记忆" title="新建记忆" disabled={!csrfToken}
              onClick={onCreateMemory}><Icon name="plus"/></button>}
          </div>
          {listSection === 'files' && fileType && <button className="plain" onClick={() => setFileType('')}>{fileType}<Icon name="x"/></button>}
          {listSection === 'notebook' && kindFilter && <button className="plain" onClick={() => setKindFilter('')}>{KIND_LABELS[kindFilter as NotebookKind]}<Icon name="x"/></button>}
          {listSection === 'notebook' ? (
            <>
            {error && (
              <div className="alert-banner alert-banner--error" role="alert">
                <span>{error}</span>
                <button type="button" className="btn-link" onClick={onRefresh}>
                  重试
                </button>
              </div>
            )}

            {quickError && (
              <div className="alert-banner alert-banner--error" role="alert">
                <span>{quickError}</span>
                <button type="button" className="btn-link" onClick={() => setQuickError(null)}>
                  关闭
                </button>
              </div>
            )}

            {loading && items.length === 0 ? (
              <div className="skeleton-list" aria-busy="true" aria-label="正在加载列表">
                <div className="skeleton-card" />
                <div className="skeleton-card" />
                <div className="skeleton-card" />
              </div>
            ) : !csrfToken ? (
              <div className="empty-card">
                <p className="empty-card__title">记事本尚未加载</p>
                <p className="empty-card__desc">
                  请刷新页面后重试。
                </p>
              </div>
            ) : (
              <>
                {filteredSections.length === 0 ? (
                  <div className="empty-card">
                    <p className="empty-card__title">
                      {notebookQuery.trim()
                        ? `没有找到匹配「${notebookQuery.trim()}」的活跃条目`
                        : '当前没有活跃条目（其余条目在归档箱中）'}
                    </p>
                    {notebookQuery.trim() && (
                      <button type="button" className="btn btn--secondary" onClick={() => setNotebookQuery('')}>
                        清空搜索
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="group-list">
                    {filteredSections.map((section) => (
                      <section key={section.id} className="group-section" data-group-id={section.id}>
                        <div className="sectionHead">
                          <button aria-expanded={!collapsed.has(section.id)} onClick={() => toggle(section.id)}>
                            <Icon name="down"/><span className="ell">{section.title}</span>
                            <span className="total">{section.items.length}</span>
                          </button>
                          <div className="folderTools">
                            <button className="addNote" aria-label={`在「${section.title}」中新建笔记`} title="新建笔记"
                              disabled={itemBusy} onClick={() => askName({ kind: 'doc', group: section.id, folder: section.title })}>
                              <Icon name="plus"/>
                            </button>
                            <Menu label={`管理文件夹 ${section.title}`} icon="verticalDots" disabled={itemBusy}>
                              {(['sheet', 'plan'] as const).map(kind => (
                                <Action key={kind} icon={kind} onClick={() => askName({ kind, group: section.id, folder: section.title })}>
                                  新建{KIND_LABELS[kind]}
                                </Action>
                              ))}
                              <hr/><Action icon="editIcon" onClick={() => askName(undefined, { id: section.id, title: section.title, builtin: !!section.builtin })}>
                                重命名文件夹
                              </Action>
                            </Menu>
                          </div>
                        </div>
                        {!collapsed.has(section.id) && <div className="groupBody">
                          {!section.items.length && <div className="blank">这个文件夹还是空的</div>}
                          {section.items.map(item => {
                            const time = formatUpdatedAt(item.updatedAt);
                            return <div className="record" key={item.id} data-record={item.id}>
                              <button className="fileInfo" title={[item.title, formatWriter(item.writer), time].filter(Boolean).join(' · ')}
                                onClick={() => onOpenItem(item)}>
                                <span className={`fileTile ${item.kind}Tile`}><Icon name={item.kind}/></span>
                                <span className="fileText">
                                  <span className="fileName"><span className="ell">{item.title || item.id}</span>
                                    {item.access === 'secret' && <Icon name="lockIcon" className="confidential"/>}
                                  </span>
                                  <span className="subtitle">
                                    <span className="ell">{KIND_LABELS[item.kind]}
                                      {item.access !== 'write' && <span>{item.access === 'read' ? ' · AI 只读' : ' · 仅自己可见'}</span>}
                                      {item.version > 0 && ` · v${item.version}`}
                                    </span>
                                    {time && <span className="tinyDate">· {time}</span>}
                                  </span>
                                </span>
                                <span className="when">{time}</span>
                              </button>
                              <button className="more" data-manage-item={item.id} disabled={itemBusy} aria-label="更多操作"
                                title="重命名、移动分组或归档" onClick={() => openManageModal(item)}><Icon name="dots"/></button>
                            </div>;
                          })}
                        </div>}
                      </section>
                    ))}
                  </div>
                )}

                <section className="archive-box" aria-label="归档箱">
                  <div className="sectionHead">
                    <button className="archive-box__toggle" aria-expanded={archiveOpen} onClick={() => setArchiveOpen(prev => !prev)}>
                      <Icon name="down"/><Icon name="archive"/>归档箱 <span className="total archive-box__badge">{archivedItems.length}</span>
                    </button>
                  </div>
                  {archiveOpen && (
                    <div className="archive-box__body">
                      {archivedItems.length === 0 ? (
                        <p className="archive-box__empty">归档箱为空。归档条目不会删除底层内容或历史版本，随时可恢复回原分组。</p>
                      ) : (
                        <>
                          <div className="search-wrap archive-box__search">
                            <svg className="search-wrap__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <circle cx="11" cy="11" r="8" />
                              <line x1="21" y1="21" x2="16.65" y2="16.65" />
                            </svg>
                            <input
                              type="search"
                              className="search-input"
                              value={archiveQuery}
                              onChange={(e) => setArchiveQuery(e.target.value)}
                              placeholder="搜索归档箱中的条目…"
                              aria-label="搜索归档箱"
                            />
                            {archiveQuery && (
                              <button
                                type="button"
                                className="search-clear"
                                onClick={() => setArchiveQuery('')}
                                aria-label="清空归档搜索"
                              >
                                ×
                              </button>
                            )}
                          </div>

                          {filteredArchivedItems.length === 0 ? (
                            <p className="archive-box__empty">归档箱里没有匹配「{archiveQuery.trim()}」的条目</p>
                          ) : (
                            <div className="item-card-list">
                              {filteredArchivedItems.map((item) => {
                                const timeStr = formatUpdatedAt(item.archivedAt || item.updatedAt);
                                const isSelected = selectedItemId === item.id;
                                return (
                                  <div key={item.id} className={`item-card-row item-card-row--archived${isSelected ? ' is-selected' : ''}`}>
                                    <button
                                      type="button"
                                      className={`item-card${isSelected ? ' is-selected' : ''}`}
                                      onClick={() => onOpenItem(item)}
                                    >
                                      <div className="item-card__main">
                                        <div className="item-card__top">
                                          <span className={`kind-badge kind-badge--${item.kind}`}>
                                            {KIND_LABELS[item.kind]}
                                          </span>
                                          <span className="archive-tag">已归档</span>
                                          <span className="item-card__title">{item.title || item.id}</span>
                                        </div>

                                        <div className="item-card__meta">
                                          <span className="meta-chip">原分组：{item.groupTitle}</span>
                                          {item.access === 'read' && (
                                            <span className="access-tag access-tag--read">AI 只读</span>
                                          )}
                                          {item.access === 'secret' && (
                                            <span className="access-tag access-tag--secret">仅自己可见</span>
                                          )}
                                          {timeStr && <span className="meta-text">{timeStr}</span>}
                                        </div>
                                      </div>
                                    </button>

                                    <div className="item-card-actions">
                                      <button
                                        type="button"
                                        className="btn btn--secondary btn--xs"
                                        onClick={() => void handleQuickRestore(item)}
                                        disabled={itemBusy}
                                      >
                                        恢复
                                      </button>
                                      {item.id !== 'plan' && item.kind !== 'plan' && (
                                        <button
                                          type="button"
                                          className="btn btn--danger-outline btn--xs"
                                          data-delete-item={item.id}
                                          onClick={() => openDeleteConfirm(item)}
                                          disabled={itemBusy}
                                        >
                                          删除
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        className="item-card-more"
                                        data-manage-item={item.id}
                                        onClick={() => openManageModal(item)}
                                        disabled={itemBusy}
                                        aria-label="更多操作"
                                        title="重命名或移动分组"
                                      >
                                        ···
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </section>
              </>
            )}

            {groupModalOpen && (
              <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="new-group-dialog-title">
                <form className="modal-card" onSubmit={(e) => void handleSubmitNewGroup(e)}>
                  <h2 id="new-group-dialog-title" className="modal-card__title">{newItem ? `新建${newItem.kind === 'doc' ? '笔记' : KIND_LABELS[newItem.kind]}` : renaming ? '重命名文件夹' : '新建文件夹'}</h2>
                  <p className="modal-card__desc">{newItem ? `所在文件夹：「${newItem.folder}」 · 默认允许 AI 读写${newItem.kind === 'plan' ? ' · 计划表不可删除或归档' : ''}` : '记事本分组，同步到桌面端与在线 MCP。'}</p>
                  <label className="modal-field">
                    <span className="modal-field__label">{newItem ? (newItem.kind === 'doc' ? '笔记名称' : '名称') : '文件夹名称'}</span>
                    <input
                      id="new-group-title-input"
                      type="text"
                      className="modal-input"
                      value={newGroupTitle}
                      onChange={(e) => {
                        setNewGroupTitle(e.target.value);
                        setGroupModalError(null);
                      }}
                      maxLength={40}
                      placeholder="例如：项目归档、研究笔记"
                      autoFocus
                    />
                  </label>
                  {groupModalError && (
                    <div className="alert-banner alert-banner--error" role="alert">
                      <span>{groupModalError}</span>
                    </div>
                  )}
                  <div className="modal-card__actions">
                    <button
                      type="button"
                      className="btn btn--secondary"
                      onClick={() => setGroupModalOpen(false)}
                      disabled={itemMetaBusy}
                    >
                      取消
                    </button>
                    <button type="submit" className="btn btn--primary" disabled={itemMetaBusy}>
                      {itemMetaBusy ? '保存中…' : renaming ? '保存' : '创建'}
                    </button>
                  </div>
                </form>
              </div>
            )}

            {managingItem && (
              <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="manage-item-dialog-title">
                <form className="modal-card" onSubmit={(e) => void handleSaveManageItem(e)}>
                  <h2 id="manage-item-dialog-title" className="modal-card__title">管理条目</h2>
                  <label className="modal-field">
                    <span className="modal-field__label">标题</span>
                    <input
                      id="manage-item-title-input"
                      type="text"
                      className="modal-input"
                      value={editTitle}
                      onChange={(e) => {
                        setEditTitle(e.target.value);
                        setManageError(null);
                      }}
                      maxLength={40}
                    />
                  </label>
                  <label className="modal-field">
                    <span className="modal-field__label">所属分组</span>
                    <select
                      id="manage-item-group-select"
                      className="modal-input"
                      value={editGroup}
                      onChange={(e) => {
                        setEditGroup(e.target.value);
                        setManageError(null);
                      }}
                    >
                      {groups.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.title}
                        </option>
                      ))}
                    </select>
                  </label>

                  {manageError && (
                    <div className="alert-banner alert-banner--error" role="alert">
                      <span>{manageError}</span>
                    </div>
                  )}

                  <div className="modal-card__footer-split">
                    {managingItem.id !== 'plan' && managingItem.kind !== 'plan' ? (
                      <div className="modal-card__footer-left">
                        <button
                          type="button"
                          className="btn btn--ghost btn--compact"
                          onClick={() => void handleToggleArchiveFromModal()}
                          disabled={itemBusy}
                        >
                          {managingItem.archived ? '恢复到原分组' : '移入归档箱'}
                        </button>
                        {managingItem.archived && (
                          <button
                            type="button"
                            className="btn btn--danger-outline btn--compact"
                            onClick={() => {
                              const target = managingItem;
                              setManagingItem(null);
                              openDeleteConfirm(target);
                            }}
                            disabled={itemBusy}
                          >
                            永久删除
                          </button>
                        )}
                      </div>
                    ) : (
                      <span className="meta-text">计划表不可归档</span>
                    )}

                    <div className="modal-card__actions">
                      <button
                        type="button"
                        className="btn btn--secondary btn--compact"
                        onClick={() => setManagingItem(null)}
                        disabled={itemBusy}
                      >
                        取消
                      </button>
                      <button type="submit" className="btn btn--primary btn--compact" disabled={itemBusy}>
                        {itemMetaBusy ? '保存中…' : '保存'}
                      </button>
                    </div>
                  </div>
                </form>
              </div>
            )}

            {deletingTarget && (
              <DeleteItemModal
                title={deletingTarget.title || deletingTarget.id}
                deleting={itemDeleting}
                error={deleteError}
                onCancel={() => {
                  if (!itemDeleting) {
                    setDeletingTarget(null);
                    setDeleteError(null);
                  }
                }}
                onConfirm={() => void handleConfirmDeleteItem()}
              />
            )}
          </>
        ) : listSection === 'files' ? (
          <div
            className={`files-dropzone${fileDragActive ? ' is-drag-active' : ''}`}
            data-testid="files-dropzone"
            onDragEnter={(e) => {
              if (!hasFilesInDrag(e)) return;
              e.preventDefault();
              dragDepthRef.current += 1;
              setFileDragActive(true);
            }}
            onDragOver={(e) => {
              if (!hasFilesInDrag(e)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
            }}
            onDragLeave={(e) => {
              if (!hasFilesInDrag(e)) return;
              dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
              if (dragDepthRef.current === 0) setFileDragActive(false);
            }}
            onDrop={(e) => {
              if (!hasFilesInDrag(e)) return;
              e.preventDefault();
              dragDepthRef.current = 0;
              setFileDragActive(false);
              handleStartUpload(Array.from(e.dataTransfer.files));
            }}
          >
            {fileDragActive && <div className="files-dropzone__hint" aria-hidden="true">松开上传到云盘</div>}
            <div className="quota-card" aria-label="存储配额">
              <div className="quota-card__top">
                <span className="quota-card__label">
                  已用 {formatFileSize(usedBytes)} / {formatFileSize(limitBytes)}
                </span>
                <span className="quota-card__meta">
                  {files.length} 个文件 · {quotaPercent.toFixed(1)}%
                </span>
              </div>
              <div
                className="quota-bar"
                role="progressbar"
                aria-valuenow={Math.round(quotaPercent)}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="存储空间使用比例"
              >
                <div
                  className={`quota-bar__fill quota-bar__fill--${quotaTone}`}
                  style={{ width: `${Math.max(usedBytes > 0 ? 2 : 0, quotaPercent)}%` }}
                />
              </div>
              <div className="quota-card__sub" data-testid="neco-drive-status">
                <span className={`drive-dot drive-dot--${necoDrive?.online ? 'online' : 'offline'}`}>
                  neco-linux {necoDrive?.online ? '在线' : '离线'}
                </span>
                {necoDrive?.online && necoDrive.diskFreeBytes !== null && (
                  <span className="quota-card__meta">
                    本机余量 {formatFileSize(necoDrive.diskFreeBytes)}
                  </span>
                )}
                {cacheUsageBytes > 0 && (
                  <span className="quota-card__meta">
                    外部缓存 {formatFileSize(cacheUsageBytes)}
                  </span>
                )}
              </div>
            </div>

            <div className="files-upload-bar">
              <input
                id="files-upload-group-input"
                type="text"
                className="search-input files-upload-bar__group"
                list="files-upload-group-list"
                value={uploadGroup}
                maxLength={150}
                onChange={(e) => setUploadGroup(e.target.value)}
                placeholder={
                  isTreeMode
                    ? (effectiveFolderPath.length === 0
                      ? '目录路径（可选，如 作品归档/高中作品）'
                      : `在「${effectiveFolderPath.join('/')}」下新建子目录（可选，如 作品）`)
                    : '分组（可选，如 docs）'
                }
                aria-label={isTreeMode ? '上传目标目录' : '上传到分组'}
              />
              <datalist id="files-upload-group-list">
                {isTreeMode
                  ? directoryLevel.folders.map((folder) => (
                      <option key={folder.pathKey} value={folder.name} />
                    ))
                  : fileGroupStats.groups.map((g) => (
                      <option key={g.name} value={g.name} />
                    ))}
              </datalist>
              {files.length > 0 && (
                <button
                  type="button"
                  className={`btn btn--secondary btn--compact${fileSelectMode ? ' is-active' : ''}`}
                  data-testid="files-batch-transfer-toggle"
                  onClick={() => {
                    setFileSelectMode((prev) => {
                      if (prev) setSelectedTransferIds([]);
                      return !prev;
                    });
                  }}
                >
                  {fileSelectMode ? '退出多选' : '云盘转移'}
                </button>
              )}
              <input
                ref={fileInputRef}
                id="files-upload-input"
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  const picked = Array.from(e.target.files ?? []);
                  e.target.value = '';
                  handleStartUpload(picked);
                }}
              />
            </div>

            {isTreeMode && (effectiveFolderPath.length > 0 || uploadGroup.trim().length > 0) && (
              <div className="files-upload-target" data-testid="files-upload-target">
                <span className="files-upload-target__label">上传目标：</span>
                <span className="files-upload-target__path">
                  {uploadPreviewSegments.length > 0 ? uploadPreviewSegments.join(' / ') : '根目录（未分组）'}
                </span>
              </div>
            )}

            {fileSelectMode && files.length > 0 && (
              <div className="files-batch-bar" data-testid="files-batch-bar">
                <div className="files-batch-bar__left">
                  <button
                    type="button"
                    className="btn btn--ghost btn--xs"
                    data-testid="files-batch-select-all"
                    onClick={() => {
                      if (allCurrentScopeSelected) {
                        const scopeSet = new Set(currentScopeFileIds);
                        setSelectedTransferIds((prev) => prev.filter((id) => !scopeSet.has(id)));
                      } else {
                        setSelectedTransferIds((prev) => {
                          const next = new Set(prev);
                          for (const id of currentScopeFileIds) next.add(id);
                          return [...next];
                        });
                      }
                    }}
                  >
                    {allCurrentScopeSelected ? '取消全选' : '全选当前'}
                  </button>
                  <span className="meta-text">已选 {validSelectedTransferIds.length} 项</span>
                </div>
                <button
                  type="button"
                  className="btn btn--primary btn--compact"
                  disabled={validSelectedTransferIds.length === 0 || fileBusy}
                  data-testid="files-batch-transfer-submit"
                  onClick={() => {
                    setBatchTransferError(null);
                    setBatchTransferOpen(true);
                  }}
                >
                  转移所选（{validSelectedTransferIds.length}）
                </button>
              </div>
            )}

            {uploadQueue.tasks.length > 0 && (
              <ul className="upload-queue" aria-label="上传队列" data-testid="files-upload-queue">
                {uploadQueue.tasks.map((task) => {
                  const targetLabel = task.targetPathLabel || task.group;
                  return (
                    <li key={task.key} className={`upload-queue__item upload-queue__item--${task.status}`} data-upload-status={task.status}>
                      <div className="upload-queue__row">
                        <span className="upload-queue__name">{task.name}</span>
                        <span className="upload-queue__meta">
                          {formatFileSize(task.size)}
                          {targetLabel ? ` · ${targetLabel}` : ''}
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
                            className="btn btn--ghost btn--xs"
                            aria-label={`移除 ${task.name}`}
                            onClick={() => uploadQueue.remove(task.key)}
                          >
                            ×
                          </button>
                        )}
                      </div>
                      {task.status === 'uploading' ? (
                        <div
                          className="quota-bar upload-queue__bar"
                          role="progressbar"
                          aria-valuenow={task.percent}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-label={`${task.name} 上传进度`}
                        >
                          <div className="quota-bar__fill quota-bar__fill--normal" style={{ width: `${task.percent}%` }} />
                        </div>
                      ) : task.status === 'error' ? (
                        <div className="upload-queue__error" role="alert">{task.error}</div>
                      ) : (
                        <div className="upload-queue__done">已上传完成</div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            <div className="files-nav-bar" data-testid="files-nav-bar">
              <div className="files-nav-bar__left">
                {isTreeMode && !isTreeSearching ? (
                  <>
                    {effectiveFolderPath.length > 0 && (
                      <button
                        type="button"
                        className="btn btn--ghost btn--xs files-up-btn"
                        data-testid="files-up-btn"
                        onClick={() => onChangeFileFolderPath(effectiveFolderPath.slice(0, -1))}
                      >
                        ← 上一级
                      </button>
                    )}
                    <nav className="files-breadcrumbs" aria-label="文件目录路径" data-testid="files-breadcrumbs">
                      <button
                        type="button"
                        className={`files-breadcrumb__btn${effectiveFolderPath.length === 0 ? ' is-current' : ''}`}
                        data-breadcrumb-depth="0"
                        aria-current={effectiveFolderPath.length === 0 ? 'location' : undefined}
                        onClick={() => onChangeFileFolderPath([])}
                      >
                        <span aria-hidden="true"><Icon name="folder"/> </span>
                        全部文件
                      </button>
                      {effectiveFolderPath.map((seg, idx) => {
                        const isLast = idx === effectiveFolderPath.length - 1;
                        return (
                          <span key={`${idx}-${seg}`} className="files-breadcrumb__item">
                            <span className="files-breadcrumb__sep" aria-hidden="true">/</span>
                            <button
                              type="button"
                              className={`files-breadcrumb__btn${isLast ? ' is-current' : ''}`}
                              data-breadcrumb-depth={idx + 1}
                              aria-current={isLast ? 'location' : undefined}
                              onClick={() => onChangeFileFolderPath(effectiveFolderPath.slice(0, idx + 1))}
                            >
                              {seg}
                            </button>
                          </span>
                        );
                      })}
                    </nav>
                  </>
                ) : isTreeSearching ? (
                  <span className="files-nav-scope">
                    {effectiveFolderPath.length > 0
                      ? `搜索「${effectiveFolderPath.join(' / ')}」内文件（${treeSearchResult.scopedMatches.length} 项）`
                      : `搜索全部文件（${treeSearchResult.scopedMatches.length} 项）`}
                  </span>
                ) : (
                  <span className="files-nav-scope">
                    平铺视图（共 {files.length} 个文件）
                  </span>
                )}
              </div>

              <div className="files-view-toggle" role="group" aria-label="文件展示方式" data-testid="files-view-toggle">
                <button
                  type="button"
                  className={`files-view-toggle__btn${isTreeMode ? ' is-active' : ''}`}
                  data-testid="files-view-mode-tree"
                  aria-pressed={isTreeMode}
                  onClick={() => onChangeFileViewMode('tree')}
                >
                  目录
                </button>
                <button
                  type="button"
                  className={`files-view-toggle__btn${!isTreeMode ? ' is-active' : ''}`}
                  data-testid="files-view-mode-flat"
                  aria-pressed={!isTreeMode}
                  onClick={() => onChangeFileViewMode('flat')}
                >
                  平铺
                </button>
              </div>
            </div>

            {!isTreeMode && files.length > 0 && (
              <div className="file-group-chips" role="group" aria-label="按文件夹组筛选" data-testid="file-group-chips">
                <button
                  type="button"
                  className={`file-group-chip${effectiveGroupFilter === FILTER_ALL ? ' is-active' : ''}`}
                  data-group-chip="all"
                  aria-pressed={effectiveGroupFilter === FILTER_ALL}
                  onClick={() => setFileGroupFilter(FILTER_ALL)}
                >
                  全部
                  <span className="file-group-chip__count">{files.length}</span>
                </button>
                {fileGroupStats.groups.map((g) => (
                  <button
                    key={g.name}
                    type="button"
                    className={`file-group-chip${effectiveGroupFilter === g.name ? ' is-active' : ''}`}
                    data-group-chip={g.name}
                    aria-pressed={effectiveGroupFilter === g.name}
                    onClick={() => setFileGroupFilter(g.name)}
                  >
                    <span aria-hidden="true"><Icon name="folder"/> </span>
                    {g.name}
                    <span className="file-group-chip__count">{g.count}</span>
                  </button>
                ))}
                {fileGroupStats.ungrouped > 0 && (
                  <button
                    type="button"
                    className={`file-group-chip${effectiveGroupFilter === FILTER_UNGROUPED ? ' is-active' : ''}`}
                    data-group-chip="ungrouped"
                    aria-pressed={effectiveGroupFilter === FILTER_UNGROUPED}
                    onClick={() => setFileGroupFilter(FILTER_UNGROUPED)}
                  >
                    未分组
                    <span className="file-group-chip__count">{fileGroupStats.ungrouped}</span>
                  </button>
                )}
              </div>
            )}

            {filesError && (
              <div className="alert-banner alert-banner--error" role="alert">
                <span>{filesError}</span>
                <button type="button" className="btn-link" onClick={onRefresh}>
                  重试
                </button>
              </div>
            )}

            {filesLoading && files.length === 0 ? (
              <div className="skeleton-list" aria-busy="true" aria-label="正在加载文件列表">
                <div className="skeleton-card" />
                <div className="skeleton-card" />
              </div>
            ) : files.length === 0 ? (
              <div className="empty-card">
                <p className="empty-card__title">还没有上传的文件</p>
                <p className="empty-card__desc">
                  点击上方「上传文件」或把文件拖进来即可上传（单文件最大 512 MB，加密保存）；也可通过本机 MCP 工具 visuhive_file_upload 上传 PPT、PDF、图片或数据包，随后在此预览与下载。
                </p>
              </div>
            ) : isTreeSearching ? (
              <>
                {effectiveFolderPath.length > 0
                  && treeSearchResult.scopedMatches.length > 0
                  && treeSearchResult.allMatchCount > treeSearchResult.scopedMatches.length && (
                  <div className="files-search-scope-banner">
                    <span className="meta-text">
                      当前目录下找到 {treeSearchResult.scopedMatches.length} 项，全盘共有 {treeSearchResult.allMatchCount} 项匹配
                    </span>
                    <button
                      type="button"
                      className="btn btn--secondary btn--xs"
                      data-testid="files-search-all-btn"
                      onClick={() => onChangeFileFolderPath([])}
                    >
                      在全部文件中搜索（共 {treeSearchResult.allMatchCount} 项）
                    </button>
                  </div>
                )}

                {treeSearchResult.scopedMatches.length === 0 ? (
                  <div className="empty-card">
                    <p className="empty-card__title">
                      {effectiveFolderPath.length > 0
                        ? `在「${effectiveFolderPath.join(' / ')}」中没有找到匹配「${trimmedFileQuery}」的文件`
                        : `没有找到匹配「${trimmedFileQuery}」的文件`}
                    </p>
                    <div className="btn-row">
                      {effectiveFolderPath.length > 0 && treeSearchResult.allMatchCount > 0 && (
                        <button
                          type="button"
                          className="btn btn--primary btn--compact"
                          data-testid="files-search-all-btn"
                          onClick={() => onChangeFileFolderPath([])}
                        >
                          在全部文件中搜索（共 {treeSearchResult.allMatchCount} 项）
                        </button>
                      )}
                      <button type="button" className="btn btn--secondary" onClick={() => setFileQuery('')}>
                        清空搜索
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="item-card-list file-card-list">
                    {treeSearchResult.scopedMatches.map(({ file, resolved }) =>
                      renderFileCard(file, {
                        displayTitle: resolved.leafTitle,
                        pathSegmentsForChip: resolved.folderSegments,
                        showGroupChip: false,
                        hideRedundantFileName: true,
                      }),
                    )}
                  </div>
                )}
              </>
            ) : isTreeMode ? (
              <div className="item-card-list file-card-list">
                {directoryLevel.folders.map((folder) => {
                  const folderTimeStr = formatUpdatedAt(folder.latestUpdatedAt);
                  const selectedCount = folder.descendantIds.filter((id) => selectedIdSet.has(id)).length;
                  const allSelected = folder.descendantIds.length > 0 && selectedCount === folder.descendantIds.length;
                  const someSelected = selectedCount > 0 && selectedCount < folder.descendantIds.length;
                  return (
                    <div
                      key={folder.pathKey}
                      className={`file-card-wrap file-folder-wrap${fileSelectMode ? ' is-selectable' : ''}`}
                      data-folder-wrap={folder.pathKey}
                    >
                      {fileSelectMode && (
                        <label className="file-select-check">
                          <input
                            type="checkbox"
                            checked={allSelected}
                            ref={(el) => {
                              if (el) el.indeterminate = someSelected;
                            }}
                            onChange={() => toggleFolderTransferIds(folder)}
                            aria-label={`选择目录 ${folder.name}`}
                            data-testid="folder-select-checkbox"
                          />
                        </label>
                      )}
                      <div
                        className={`item-card file-folder-card${allSelected ? ' is-selected' : ''}`}
                        data-testid="file-folder-card"
                        data-folder-path={folder.pathKey}
                        role="button"
                        tabIndex={0}
                        onClick={() => (fileSelectMode ? toggleFolderTransferIds(folder) : onChangeFileFolderPath(folder.path))}
                        onKeyDown={(e) => {
                          if (e.target !== e.currentTarget) return;
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            if (fileSelectMode) toggleFolderTransferIds(folder);
                            else onChangeFileFolderPath(folder.path);
                          }
                        }}
                      >
                        <div className="item-card__main">
                          <div className="item-card__top file-folder-card__top">
                            <span className="fileTile folderTile"><Icon name="folder"/></span>
                            <span className="kind-badge file-folder-badge">文件夹</span>
                            <span className="item-card__title file-folder-card__name" title={folder.name}>
                              {folder.name}
                            </span>
                            <span className="file-folder-card__count">{folder.fileCount} 个文件</span>
                          </div>

                          <div className="item-card__meta">
                            {folder.backends.map((b) => (
                              <span key={b} className={`backend-badge backend-badge--${b}`}>
                                {getFileBackendLabel(b)}
                              </span>
                            ))}
                            <span className="meta-chip">{formatFileSize(folder.totalBytes)}</span>
                            {folder.subfolderCount > 0 && (
                              <span className="meta-chip">{folder.subfolderCount} 个子目录</span>
                            )}
                            {folder.hasProtected && (
                              <span className="file-flag-badge file-flag-badge--protected"><Icon name="lockIcon"/> 含受保护</span>
                            )}
                            {folder.hasSecret && (
                              <span className="access-tag access-tag--secret">含保密</span>
                            )}
                            {folderTimeStr && <span className="meta-text">{folderTimeStr}</span>}
                          </div>

                          {folder.previewNames.length > 0 && (
                            <p className="file-card__summary file-folder-card__preview">
                              包含：{folder.previewNames.join('、')}
                              {folder.directEntryCount > folder.previewNames.length ? ' 等' : ''}
                            </p>
                          )}
                        </div>

                        {fileSelectMode ? (
                          <button
                            type="button"
                            className="btn btn--secondary btn--xs folder-enter-btn"
                            data-testid="folder-enter-in-select"
                            onClick={(e) => {
                              e.stopPropagation();
                              onChangeFileFolderPath(folder.path);
                            }}
                          >
                            进入 ›
                          </button>
                        ) : (
                          <svg className="item-card__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <polyline points="9 18 15 12 9 6" />
                          </svg>
                        )}
                      </div>
                    </div>
                  );
                })}

                {directoryLevel.directFiles.map(({ file, leafTitle }) =>
                  renderFileCard(file, {
                    displayTitle: leafTitle,
                    showGroupChip: false,
                    hideRedundantFileName: true,
                  }),
                )}
              </div>
            ) : filteredFiles.length === 0 ? (
              <div className="empty-card">
                <p className="empty-card__title">没有找到匹配「{trimmedFileQuery}」的文件</p>
                <button type="button" className="btn btn--secondary" onClick={() => setFileQuery('')}>
                  清空搜索
                </button>
              </div>
            ) : (
              <div className="item-card-list file-card-list">
                {filteredFiles.map((file) =>
                  renderFileCard(file, {
                    displayTitle: file.title || file.fileName,
                    showGroupChip: true,
                    hideRedundantFileName: false,
                  }),
                )}
              </div>
            )}

            {batchTransferOpen && validSelectedTransferIds.length > 0 && (
              <TransferFilesModal
                title={
                  validSelectedTransferIds.length === 1
                    ? (files.find((f) => f.id === validSelectedTransferIds[0])?.title || validSelectedTransferIds[0] || '')
                    : `${validSelectedTransferIds.length} 个文件`
                }
                count={validSelectedTransferIds.length}
                defaultBackend={
                  files.find((f) => f.id === validSelectedTransferIds[0])?.backend === 'neco-linux'
                    ? 'visuhive'
                    : 'neco-linux'
                }
                necoDrive={necoDrive}
                busy={fileBusy}
                error={batchTransferError}
                onCancel={() => setBatchTransferOpen(false)}
                onConfirm={async (targetBackend) => {
                  setBatchTransferError(null);
                  const res = await onTransferFiles(validSelectedTransferIds, targetBackend);
                  if (res.ok) {
                    setBatchTransferOpen(false);
                    setSelectedTransferIds([]);
                    setFileSelectMode(false);
                  } else {
                    setBatchTransferError(res.error);
                  }
                }}
              />
            )}
          </div>
        ) : (
          <>
            {memoriesError && (
              <div className="alert-banner alert-banner--error" role="alert">
                <span>{memoriesError}</span>
                <button type="button" className="btn-link" onClick={onRefresh}>
                  重试
                </button>
              </div>
            )}

            {memoriesLoading && memories.length === 0 ? (
              <div className="skeleton-list" aria-busy="true" aria-label="正在加载记忆列表">
                <div className="skeleton-card" />
                <div className="skeleton-card" />
              </div>
            ) : memories.length === 0 ? (
              <div className="empty-card empty-card--center">
                <p className="empty-card__title">独立加密记忆空间为空</p>
                <p className="empty-card__desc">
                  这里专门存放 AI 长期记忆（个人偏好、画像、项目背景），与普通记事本和文件彻底隔离。你可以手动新建，或在对话中让 AI 通过 visuhive_memory_write 记住。
                </p>
                <button type="button" className="btn btn--primary" onClick={onCreateMemory}>
                  新建第一条记忆
                </button>
              </div>
            ) : filteredMemories.length === 0 ? (
              <div className="empty-card">
                <p className="empty-card__title">没有找到匹配「{memoryQuery.trim()}」的记忆</p>
                <button type="button" className="btn btn--secondary" onClick={() => setMemoryQuery('')}>
                  清空搜索
                </button>
              </div>
            ) : (
              <div className="memory-card-list">
                {[true, false].map(pinned => {
                  const subset = filteredMemories.filter(mem => Boolean(mem.pinned) === pinned);
                  if (!subset.length) return null;
                  const id = `memory:${pinned}`;
                  return <section key={id}>
                    <div className="sectionHead">
                      <button aria-expanded={!collapsed.has(id)} onClick={() => toggle(id)}>
                        <Icon name="down"/>{pinned ? '核心记忆' : '其他记忆'}<span className="total">{subset.length}</span>
                      </button>
                    </div>
                    {!collapsed.has(id) && <div className="groupBody">
                      {subset.map(mem => <div className="record" key={mem.id}>
                        <button className="fileInfo memory-card" onClick={() => onOpenMemory(mem)}>
                          <span className="fileTile memoryTile"><Icon name="memory"/></span>
                          <span className="fileText">
                            <span className="fileName"><span className="ell">{mem.title}</span>{mem.pinned && <Icon name="tack"/>}</span>
                            {mem.summary && <span className="summary ell">{mem.summary}</span>}
                            <span className="subtitle"><span className="ell memTag">{[mem.category, ...mem.tags.map(t => '#' + t)].join(' · ')}</span>
                              <span className="tinyDate">· {formatUpdatedAt(mem.updatedAt)}</span>
                            </span>
                          </span>
                          <span className="when">{formatUpdatedAt(mem.updatedAt)}</span>
                        </button>
                      </div>)}
                    </div>}
                  </section>;
                })}
              </div>
            )}
          </>
        )}
        </div>
      </div>
    </div>
  );
}
