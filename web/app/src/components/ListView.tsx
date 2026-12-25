import { useMemo, useState } from 'react';
import type { NotebookGroup, NotebookKind } from '@visuhive/assistant';
import { formatFileSize, formatUpdatedAt, formatWriter } from '../api.ts';
import type {
  AccountInfo,
  BlobUsageInfo,
  FileManifestItem,
  ListSection,
  ManifestItemSummary,
  MemoryManifestItem,
} from '../types.ts';
import { DeleteItemModal } from './DeleteItemModal.tsx';
import { getFileTypeBadge } from './FileView.tsx';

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
  selectedFileId: string | null;
  filesLoading: boolean;
  filesError: string | null;
  memories: MemoryManifestItem[];
  selectedMemoryId: string | null;
  memoriesLoading: boolean;
  memoriesError: string | null;
  statusMessage: string | null;
  onSelectListSection: (section: ListSection) => void;
  onRefresh: () => void;
  onOpenItem: (item: ManifestItemSummary) => void;
  onPatchItemMeta: (
    id: string,
    patch: { archived?: boolean; group?: string; title?: string },
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  onCreateGroup: (title: string) => Promise<{ ok: true } | { ok: false; error: string }>;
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
  selectedFileId,
  filesLoading,
  filesError,
  memories,
  selectedMemoryId,
  memoriesLoading,
  memoriesError,
  statusMessage,
  onSelectListSection,
  onRefresh,
  onOpenItem,
  onPatchItemMeta,
  onCreateGroup,
  onDeleteItem,
  onOpenFile,
  onOpenMemory,
  onCreateMemory,
}: ListViewProps) {
  const [notebookQuery, setNotebookQuery] = useState('');
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveQuery, setArchiveQuery] = useState('');
  const [fileQuery, setFileQuery] = useState('');
  const [memoryQuery, setMemoryQuery] = useState('');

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

  const activeItems = useMemo(() => items.filter((item) => !item.archived), [items]);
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
    for (const g of groups) {
      const list = buckets.get(g.id) ?? [];
      if (list.length > 0 || (!q && !g.builtin)) {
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
  }, [groups, activeItems, notebookQuery]);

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

  const handleSubmitNewGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newGroupTitle.trim();
    if (!clean) {
      setGroupModalError('分组名称不能为空。');
      return;
    }
    setGroupModalError(null);
    const res = await onCreateGroup(clean);
    if (res.ok) {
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

  const filteredFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    if (!q) return files;
    return files.filter((file) => {
      const badge = getFileTypeBadge(file);
      const hay = [
        file.title,
        file.fileName,
        file.mimeType,
        file.group || '',
        file.summary || '',
        file.id,
        badge.label,
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [fileQuery, files]);

  const filteredMemories = useMemo(() => {
    const q = memoryQuery.trim().toLowerCase();
    if (!q) return memories;
    return memories.filter((mem) => {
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
  }, [memories, memoryQuery]);

  const usedBytes = filesUsage?.usedBytes ?? 0;
  const limitBytes = filesUsage?.limitBytes || DEFAULT_LIMIT_BYTES;
  const quotaPercent = limitBytes > 0 ? Math.min(100, Math.round((usedBytes / limitBytes) * 1000) / 10) : 0;
  const quotaTone = quotaPercent >= 95 ? 'danger' : (quotaPercent >= 80 ? 'warn' : 'normal');

  return (
    <div className="page-shell">
      <header className="top-bar top-bar--list">
        <div className="brand-block">
          <span className="brand-mark" aria-hidden="true">AD</span>
          <div className="brand-text">
            <h1 className="brand-title">AI Desk</h1>
            {account && <span className="account-pill">{account.name}</span>}
          </div>
        </div>

        <div className="top-bar__actions">
          {statusMessage && <span className="status-pill">{statusMessage}</span>}
          <button
            type="button"
            className={`icon-btn${refreshing ? ' is-spinning' : ''}`}
            onClick={onRefresh}
            disabled={refreshing}
            aria-label="刷新列表"
            title="刷新列表"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="23 4 23 10 17 10" />
              <polyline points="1 20 1 14 7 14" />
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
            </svg>
          </button>
        </div>
      </header>

      <div className="page-content">
        <div className="segmented-control" role="tablist" aria-label="内容类型">
          <button
            type="button"
            role="tab"
            aria-selected={listSection === 'notebook'}
            className={`segmented-control__btn${listSection === 'notebook' ? ' is-active' : ''}`}
            onClick={() => onSelectListSection('notebook')}
          >
            记事本
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={listSection === 'files'}
            className={`segmented-control__btn${listSection === 'files' ? ' is-active' : ''}`}
            onClick={() => onSelectListSection('files')}
          >
            文件
            {files.length > 0 && <span className="segmented-control__badge">{files.length}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={listSection === 'memory'}
            className={`segmented-control__btn${listSection === 'memory' ? ' is-active' : ''}`}
            onClick={() => onSelectListSection('memory')}
          >
            记忆
            {memories.length > 0 && <span className="segmented-control__badge">{memories.length}</span>}
          </button>
        </div>

        {listSection === 'notebook' ? (
          <>
            <div className="memory-toolbar notebook-toolbar">
              <div className="search-wrap memory-toolbar__search">
                <svg className="search-wrap__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
                <input
                  type="search"
                  className="search-input"
                  value={notebookQuery}
                  onChange={(e) => setNotebookQuery(e.target.value)}
                  placeholder="搜索表格、计划表或文档…"
                  aria-label="搜索表格或文档"
                />
                {notebookQuery && (
                  <button
                    type="button"
                    className="search-clear"
                    onClick={() => setNotebookQuery('')}
                    aria-label="清空搜索"
                  >
                    ×
                  </button>
                )}
              </div>

              <button
                type="button"
                className="btn btn--secondary btn--compact memory-toolbar__create"
                onClick={() => {
                  setNewGroupTitle('');
                  setGroupModalError(null);
                  setGroupModalOpen(true);
                }}
                disabled={itemMetaBusy || (loading && items.length === 0)}
              >
                新建分组
              </button>
            </div>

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
            ) : items.length === 0 ? (
              <div className="empty-card">
                <p className="empty-card__title">还没有同步的表格或文档</p>
                <p className="empty-card__desc">
                  请先在桌面端 WinAuto 登录同一个 VisuHive 账号完成首次同步，随后即可在手机随时查看与编辑。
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
                        <div className="group-section__header">
                          <h2 className="group-section__title">{section.title}</h2>
                          <span className="group-section__count">{section.items.length}</span>
                        </div>

                        {section.items.length === 0 ? (
                          <p className="group-section__empty">暂无活跃条目，可在条目「管理」中移入此分组</p>
                        ) : (
                          <div className="item-card-list">
                            {section.items.map((item) => {
                              const timeStr = formatUpdatedAt(item.updatedAt);
                              const writerStr = formatWriter(item.writer);
                              const isSelected = selectedItemId === item.id;
                              return (
                                <div key={item.id} className={`item-card-row${isSelected ? ' is-selected' : ''}`}>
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
                                        <span className="item-card__title">{item.title || item.id}</span>
                                      </div>

                                      <div className="item-card__meta">
                                        {item.access === 'read' && (
                                          <span className="access-tag access-tag--read">AI 只读</span>
                                        )}
                                        {item.access === 'secret' && (
                                          <span className="access-tag access-tag--secret">仅自己可见</span>
                                        )}
                                        {item.version > 0 && (
                                          <span className="meta-chip">v{item.version}</span>
                                        )}
                                        {writerStr && <span className="meta-text">{writerStr}</span>}
                                        {timeStr && <span className="meta-text">{timeStr}</span>}
                                      </div>
                                    </div>

                                    <svg className="item-card__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                      <polyline points="9 18 15 12 9 6" />
                                    </svg>
                                  </button>

                                  <button
                                    type="button"
                                    className="item-card-more"
                                    data-manage-item={item.id}
                                    onClick={() => openManageModal(item)}
                                    disabled={itemMetaBusy}
                                    aria-label="更多操作"
                                    title="重命名、移动分组或归档"
                                  >
                                    ···
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </section>
                    ))}
                  </div>
                )}

                <section className="archive-box" aria-label="归档箱">
                  <button
                    type="button"
                    className="archive-box__toggle"
                    aria-expanded={archiveOpen}
                    onClick={() => setArchiveOpen((prev) => !prev)}
                  >
                    <span className="archive-box__title-wrap">
                      <svg
                        className={`archive-box__chevron${archiveOpen ? ' is-open' : ''}`}
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <polyline points="9 18 15 12 9 6" />
                      </svg>
                      <span className="archive-box__title">归档箱</span>
                    </span>
                    <span className="group-section__count archive-box__badge">{archivedItems.length}</span>
                  </button>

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
                  <h2 id="new-group-dialog-title" className="modal-card__title">新建自定义分组</h2>
                  <p className="modal-card__desc">用于整理记事本中的文档与表格，同步到桌面端与在线 MCP。</p>
                  <label className="modal-field">
                    <span className="modal-field__label">分组名称</span>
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
                      {itemMetaBusy ? '创建中…' : '创建'}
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
          <>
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
            </div>

            <div className="search-wrap">
              <svg className="search-wrap__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
              <input
                type="search"
                className="search-input"
                value={fileQuery}
                onChange={(e) => setFileQuery(e.target.value)}
                placeholder="搜索文件名、标题或类型…"
                aria-label="搜索文件"
              />
              {fileQuery && (
                <button
                  type="button"
                  className="search-clear"
                  onClick={() => setFileQuery('')}
                  aria-label="清空搜索"
                >
                  ×
                </button>
              )}
            </div>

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
                  可通过本机 MCP 工具 visuhive_file_upload 上传 PPT、PDF、图片或数据包，随后在此预览与下载。
                </p>
              </div>
            ) : filteredFiles.length === 0 ? (
              <div className="empty-card">
                <p className="empty-card__title">没有找到匹配「{fileQuery.trim()}」的文件</p>
                <button type="button" className="btn btn--secondary" onClick={() => setFileQuery('')}>
                  清空搜索
                </button>
              </div>
            ) : (
              <div className="item-card-list file-card-list">
                {filteredFiles.map((file) => {
                  const badge = getFileTypeBadge(file);
                  const timeStr = formatUpdatedAt(file.updatedAt || file.createdAt);
                  const isSelected = selectedFileId === file.id;
                  return (
                    <button
                      key={file.id}
                      type="button"
                      className={`item-card file-card${isSelected ? ' is-selected' : ''}`}
                      onClick={() => onOpenFile(file)}
                    >
                      <div className="item-card__main">
                        <div className="item-card__top">
                          <span className={`kind-badge file-badge--${badge.tone}`}>
                            {badge.label}
                          </span>
                          <span className="item-card__title">{file.title || file.fileName}</span>
                        </div>

                        <div className="item-card__meta">
                          <span className="meta-text file-card__name">{file.fileName}</span>
                          <span className="meta-chip">{formatFileSize(file.size)}</span>
                          {file.group && <span className="meta-chip">{file.group}</span>}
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
                    </button>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <>
            <div className="memory-toolbar">
              <div className="search-wrap memory-toolbar__search">
                <svg className="search-wrap__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
                <input
                  type="search"
                  className="search-input"
                  value={memoryQuery}
                  onChange={(e) => setMemoryQuery(e.target.value)}
                  placeholder="搜索标题、分类、标签或摘要…"
                  aria-label="搜索记忆"
                />
                {memoryQuery && (
                  <button
                    type="button"
                    className="search-clear"
                    onClick={() => setMemoryQuery('')}
                    aria-label="清空搜索"
                  >
                    ×
                  </button>
                )}
              </div>

              <button
                type="button"
                className="btn btn--primary btn--compact memory-toolbar__create"
                onClick={onCreateMemory}
              >
                新建记忆
              </button>
            </div>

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
              <div className="item-card-list memory-card-list">
                {filteredMemories.map((mem) => {
                  const timeStr = formatUpdatedAt(mem.updatedAt || mem.createdAt);
                  const isSelected = selectedMemoryId === mem.id;
                  return (
                    <button
                      key={mem.id}
                      type="button"
                      className={`item-card memory-card${isSelected ? ' is-selected' : ''}`}
                      onClick={() => onOpenMemory(mem)}
                    >
                      <div className="item-card__main">
                        <div className="item-card__top">
                          {mem.pinned && (
                            <span className="memory-pin-badge">置顶</span>
                          )}
                          <span className="kind-badge memory-cat-badge">
                            {mem.category}
                          </span>
                          <span className="item-card__title">{mem.title}</span>
                        </div>

                        <div className="item-card__meta">
                          {mem.tags.map((tag) => (
                            <span key={tag} className="meta-chip memory-tag-chip">#{tag}</span>
                          ))}
                          {timeStr && <span className="meta-text">{timeStr}</span>}
                        </div>

                        {mem.summary && (
                          <p className="file-card__summary">{mem.summary}</p>
                        )}
                      </div>

                      <svg className="item-card__chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <polyline points="9 18 15 12 9 6" />
                      </svg>
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
