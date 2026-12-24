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
  onOpenFile,
  onOpenMemory,
  onCreateMemory,
}: ListViewProps) {
  const [notebookQuery, setNotebookQuery] = useState('');
  const [fileQuery, setFileQuery] = useState('');
  const [memoryQuery, setMemoryQuery] = useState('');

  const filteredSections = useMemo(() => {
    const q = notebookQuery.trim().toLowerCase();
    const matched = q
      ? items.filter((item) => {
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
      : items;

    const buckets = new Map<string, ManifestItemSummary[]>();
    for (const item of matched) {
      const list = buckets.get(item.group) ?? [];
      list.push(item);
      buckets.set(item.group, list);
    }

    const ordered: Array<{ id: string; title: string; items: ManifestItemSummary[] }> = [];
    const usedGroupIds = new Set<string>();
    for (const g of groups) {
      const list = buckets.get(g.id);
      if (list && list.length > 0) {
        ordered.push({ id: g.id, title: g.title, items: list });
        usedGroupIds.add(g.id);
      }
    }
    for (const [gid, list] of buckets.entries()) {
      if (!usedGroupIds.has(gid) && list.length > 0) {
        ordered.push({ id: gid, title: list[0]?.groupTitle || gid, items: list });
      }
    }
    return ordered;
  }, [groups, items, notebookQuery]);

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
            <div className="search-wrap">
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

            {error && (
              <div className="alert-banner alert-banner--error" role="alert">
                <span>{error}</span>
                <button type="button" className="btn-link" onClick={onRefresh}>
                  重试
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
            ) : filteredSections.length === 0 ? (
              <div className="empty-card">
                <p className="empty-card__title">没有找到匹配「{notebookQuery.trim()}」的条目</p>
                <button type="button" className="btn btn--secondary" onClick={() => setNotebookQuery('')}>
                  清空搜索
                </button>
              </div>
            ) : (
              <div className="group-list">
                {filteredSections.map((section) => (
                  <section key={section.id} className="group-section">
                    <div className="group-section__header">
                      <h2 className="group-section__title">{section.title}</h2>
                      <span className="group-section__count">{section.items.length}</span>
                    </div>

                    <div className="item-card-list">
                      {section.items.map((item) => {
                        const timeStr = formatUpdatedAt(item.updatedAt);
                        const writerStr = formatWriter(item.writer);
                        const isSelected = selectedItemId === item.id;
                        return (
                          <button
                            key={item.id}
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
                        );
                      })}
                    </div>
                  </section>
                ))}
              </div>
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
