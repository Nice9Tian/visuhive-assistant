import { Action, Icon, Menu, ReaderHeader } from './Desk.tsx';
import { useState } from 'react';
import {
  PLAN_COLUMNS,
  type DocPayload,
  type NotebookGroup,
  type NotebookKind,
  type TablePayload,
} from '@visuhive/assistant';
import { formatUpdatedAt, formatWriter } from '../api.ts';
import type { LoadedItem, RestoreItemResponse } from '../types.ts';
import { DeleteItemModal } from './DeleteItemModal.tsx';
import { HistoryDrawer } from './HistoryDrawer.tsx';
import { MarkdownViewer } from './MarkdownViewer.tsx';
import { TableViewer } from './TableViewer.tsx';

interface ItemViewProps {
  item: LoadedItem | null;
  groups: NotebookGroup[];
  csrfToken: string;
  requestedItemId: string | null;
  loading: boolean;
  loadError: string | null;
  isEditing: boolean;
  draftText: string;
  saving: boolean;
  metaBusy: boolean;
  deleting: boolean;
  editError: string | null;
  conflictInfo: { currentVersion?: number; message: string } | null;
  statusMessage: string | null;
  onBackToList: () => void;
  onRetryLoad: () => void;
  onEnterEdit: () => void;
  onCancelEdit: () => void;
  onSaveAndView: () => void;
  onChangeDraft: (text: string) => void;
  onDiscardAndReloadLatest: () => void;
  onRestoredItem: (res: RestoreItemResponse) => void;
  onPatchItemMeta: (
    id: string,
    patch: { archived?: boolean; group?: string; title?: string },
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  onDeleteItem: (id: string) => Promise<{ ok: true } | { ok: false; error: string }>;
}

const KIND_LABELS: Record<NotebookKind, string> = {
  plan: '计划表',
  sheet: '表格',
  doc: '文档',
};

function getEditorHelperText(kind: NotebookKind): string {
  if (kind === 'doc') {
    return 'Markdown 纯文本编辑：支持 GFM 语法与 $...$ / $$...$$ 数学公式';
  }
  if (kind === 'plan') {
    return `CSV 纯文本编辑：首行为表头，英文逗号分隔；含逗号或换行的单元格请用英文双引号包裹 · 表头保持：${PLAN_COLUMNS.join(',')}`;
  }
  return 'CSV 纯文本编辑：首行为表头，英文逗号分隔；含逗号或换行的单元格请用英文双引号包裹';
}

export function ItemView({
  item,
  groups,
  csrfToken,
  requestedItemId,
  loading,
  loadError,
  isEditing,
  draftText,
  saving,
  metaBusy,
  deleting,
  editError,
  conflictInfo,
  statusMessage,
  onBackToList,
  onRetryLoad,
  onEnterEdit,
  onCancelEdit,
  onSaveAndView,
  onChangeDraft,
  onDiscardAndReloadLatest,
  onRestoredItem,
  onPatchItemMeta,
  onDeleteItem,
}: ItemViewProps) {
  const [copiedDraft, setCopiedDraft] = useState(false);
  const [manageOpen, setManageOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editGroup, setEditGroup] = useState('');
  const [metaError, setMetaError] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const actionBusy = metaBusy || deleting;

  const openManage = () => {
    if (!item) return;
    setEditTitle(item.title || item.id);
    setEditGroup(item.group);
    setMetaError(null);
    setManageOpen(true);
  };

  const handleSaveMeta = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!item) return;
    const cleanTitle = editTitle.trim();
    if (!cleanTitle) {
      setMetaError('标题不能为空。');
      return;
    }
    const patch: { title?: string; group?: string } = {};
    if (cleanTitle !== item.title) patch.title = cleanTitle;
    if (editGroup && editGroup !== item.group) patch.group = editGroup;
    if (patch.title === undefined && patch.group === undefined) {
      setManageOpen(false);
      return;
    }
    setMetaError(null);
    const res = await onPatchItemMeta(item.id, patch);
    if (res.ok) setManageOpen(false);
    else setMetaError(res.error);
  };

  const handleToggleArchive = async () => {
    if (!item) return;
    setMetaError(null);
    const res = await onPatchItemMeta(item.id, { archived: !item.archived });
    if (!res.ok) setMetaError(res.error);
  };

  const handleConfirmDelete = async () => {
    if (!item || deleting) return;
    setDeleteError(null);
    const res = await onDeleteItem(item.id);
    if (res.ok) {
      setDeleteOpen(false);
    } else {
      setDeleteError(res.error);
    }
  };

  const handleCopyDraft = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(draftText);
      } else {
        const tmp = document.createElement('textarea');
        tmp.value = draftText;
        tmp.style.position = 'fixed';
        tmp.style.opacity = '0';
        document.body.appendChild(tmp);
        tmp.select();
        document.execCommand('copy');
        document.body.removeChild(tmp);
      }
      setCopiedDraft(true);
      window.setTimeout(() => setCopiedDraft(false), 2000);
    } catch {
      setCopiedDraft(false);
    }
  };

  if (!requestedItemId && !item) {
    return (
      <div className="page-shell">
        <header className="top-bar">
          <div className="top-bar__left">
            <h1 className="top-bar__title">查看</h1>
          </div>
        </header>
        <div className="page-content">
          <div className="empty-card empty-card--center">
            <p className="empty-card__title">尚未选择条目</p>
            <p className="empty-card__desc">从列表选择一项表格或文档查看与编辑。</p>
            <button type="button" className="btn btn--primary" onClick={onBackToList}>
              去列表选择
            </button>
          </div>
        </div>
      </div>
    );
  }

  const timeStr = item ? formatUpdatedAt(item.updatedAt) : '';
  const writerStr = item ? formatWriter(item.writer) : '';

  return (
    <div className={`page-shell${isEditing ? ' page-shell--editing' : ''}`}>
      <ReaderHeader location={item?.groupTitle || '记事本'} backLabel="返回列表" onBack={onBackToList}
        wide={item?.kind !== 'doc'} busy={saving}>
        {item && (isEditing ? <>
          <button className="plain" onClick={onCancelEdit} disabled={saving}>取消</button>
          <button className="new" onClick={onSaveAndView} disabled={saving}><Icon name="check"/>{saving ? '保存中…' : '保存'}</button>
        </> : <>
          {!item.archived && <button className="neutral" onClick={onEnterEdit} disabled={loading}><Icon name="editIcon"/>编辑</button>}
          {item.archived && <button className="neutral" onClick={handleToggleArchive} disabled={actionBusy}><Icon name="archive"/>恢复</button>}
          <Menu label="更多操作" disabled={actionBusy || loading}>
            <Action icon="clock" onClick={() => setHistoryOpen(true)}>历史</Action>
            <Action icon="folder" onClick={openManage}>重命名 / 分组</Action>
            {item.id !== 'plan' && item.kind !== 'plan' && (item.archived
              ? <Action tone="danger" icon="trash" onClick={() => { setDeleteError(null); setDeleteOpen(true); }}>永久删除</Action>
              : <Action icon="archive" onClick={handleToggleArchive}>归档</Action>)}
          </Menu>
        </>)}
      </ReaderHeader>

      <div className="reader-scroll">
      <div className={`page-content${item?.kind !== 'doc' ? ' wide' : ''}`}>
        <h2 className="reader-title">{item?.title}</h2>
        {loading && !item ? (
          <div className="skeleton-list" aria-busy="true" aria-label="正在加载条目内容">
            <div className="skeleton-card skeleton-card--tall" />
          </div>
        ) : loadError && !item ? (
          <div className="empty-card empty-card--center">
            <p className="empty-card__title">加载失败</p>
            <p className="empty-card__desc">{loadError}</p>
            <div className="btn-row">
              <button type="button" className="btn btn--secondary" onClick={onBackToList}>
                返回列表
              </button>
              <button type="button" className="btn btn--primary" onClick={onRetryLoad}>
                重试
              </button>
            </div>
          </div>
        ) : item ? (
          isEditing ? (
            <div className="editor-panel">
              {conflictInfo && (
                <div className="alert-banner alert-banner--conflict" role="alert">
                  <div className="alert-banner__body">
                    <strong>云端版本已更新{conflictInfo.currentVersion ? `（当前 v${conflictInfo.currentVersion}）` : ''}</strong>
                    <p>{conflictInfo.message}</p>
                  </div>
                  <div className="alert-banner__actions">
                    <button type="button" className="btn btn--secondary btn--xs" onClick={handleCopyDraft}>
                      {copiedDraft ? '已复制草稿' : '复制当前草稿'}
                    </button>
                    <button
                      type="button"
                      className="btn btn--danger-outline btn--xs"
                      onClick={onDiscardAndReloadLatest}
                    >
                      放弃草稿加载云端最新版
                    </button>
                  </div>
                </div>
              )}

              {editError && !conflictInfo && (
                <div className="alert-banner alert-banner--error" role="alert">
                  <span>{editError}</span>
                </div>
              )}

              <div className="editor-hint">
                {getEditorHelperText(item.kind)}
              </div>

              <textarea
                className={`editor-textarea${item.kind === 'doc' ? ' editor-textarea--doc' : ' editor-textarea--csv'}`}
                value={draftText}
                onChange={(e) => onChangeDraft(e.target.value)}
                disabled={saving}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                aria-label={item.kind === 'doc' ? 'Markdown 纯文本编辑器' : 'CSV 纯文本编辑器'}
                placeholder={item.kind === 'doc' ? '在此输入 Markdown 内容…' : '首行为表头，每行用英文逗号分隔…'}
              />
            </div>
          ) : (
            <div className="viewer-panel">
              <div className="byline">
                <Icon name={item.kind}/>{KIND_LABELS[item.kind]} · <span className="version-pill">v{item.version}</span>
                {timeStr && ` · ${timeStr} 更新`}{writerStr && ` · ${writerStr}`}
                {item.archived && <span className="archive-tag">已归档</span>}
                {item.access === 'read' && <span className="flag">AI 只读</span>}
                {item.access === 'secret' && <span className="badge"><Icon name="lockIcon"/>仅自己可见</span>}
              </div>

              {metaError && !manageOpen && (
                <div className="alert-banner alert-banner--error" role="alert">
                  <span>{metaError}</span>
                </div>
              )}

              {item.kind === 'doc' ? (
                <MarkdownViewer payload={item.payload as DocPayload} />
              ) : (
                <TableViewer kind={item.kind} payload={item.payload as TablePayload} />
              )}

              {historyOpen && (
                <HistoryDrawer
                  item={item}
                  csrfToken={csrfToken}
                  onClose={() => setHistoryOpen(false)}
                  onRestored={(res) => {
                    setHistoryOpen(false);
                    onRestoredItem(res);
                  }}
                />
              )}

              {manageOpen && (
                <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="item-meta-dialog-title">
                  <form className="modal-card" onSubmit={(e) => void handleSaveMeta(e)}>
                    <h2 id="item-meta-dialog-title" className="modal-card__title">重命名与移动分组</h2>
                    <label className="modal-field">
                      <span className="modal-field__label">标题</span>
                      <input
                        id="item-meta-title-input"
                        type="text"
                        className="modal-input"
                        value={editTitle}
                        onChange={(e) => {
                          setEditTitle(e.target.value);
                          setMetaError(null);
                        }}
                        maxLength={40}
                      />
                    </label>
                    <label className="modal-field">
                      <span className="modal-field__label">所属分组</span>
                      <select
                        id="item-meta-group-select"
                        className="modal-input"
                        value={editGroup}
                        onChange={(e) => {
                          setEditGroup(e.target.value);
                          setMetaError(null);
                        }}
                      >
                        {groups.map((g) => (
                          <option key={g.id} value={g.id}>
                            {g.title}
                          </option>
                        ))}
                      </select>
                    </label>
                    {metaError && (
                      <div className="alert-banner alert-banner--error" role="alert">
                        <span>{metaError}</span>
                      </div>
                    )}
                    <div className="modal-card__actions">
                      <button
                        type="button"
                        className="btn btn--secondary btn--compact"
                        onClick={() => setManageOpen(false)}
                        disabled={metaBusy}
                      >
                        取消
                      </button>
                      <button type="submit" className="btn btn--primary btn--compact" disabled={metaBusy}>
                        {metaBusy ? '保存中…' : '保存'}
                      </button>
                    </div>
                  </form>
                </div>
              )}

              {deleteOpen && item.id !== 'plan' && item.kind !== 'plan' && (
                <DeleteItemModal
                  title={item.title || item.id}
                  deleting={deleting}
                  error={deleteError}
                  onCancel={() => {
                    if (!deleting) {
                      setDeleteOpen(false);
                      setDeleteError(null);
                    }
                  }}
                  onConfirm={() => void handleConfirmDelete()}
                />
              )}
            </div>
          )
        ) : null}
      </div>
      </div>
    </div>
  );
}
