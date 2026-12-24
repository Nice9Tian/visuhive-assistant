import { useState } from 'react';
import { formatUpdatedAt } from '../api.ts';
import type { MemoryDraft, MemoryItemPayload } from '../types.ts';
import { MarkdownViewer } from './MarkdownViewer.tsx';

interface MemoryViewProps {
  memory: MemoryItemPayload | null;
  version: number;
  requestedMemoryId: string | null;
  loading: boolean;
  loadError: string | null;
  isCreating: boolean;
  isEditing: boolean;
  draft: MemoryDraft;
  saving: boolean;
  deleting: boolean;
  editError: string | null;
  conflictInfo: { currentVersion?: number; message: string } | null;
  statusMessage: string | null;
  onBackToList: () => void;
  onRetryLoad: () => void;
  onEnterEdit: () => void;
  onCancelEdit: () => void;
  onChangeDraft: (patch: Partial<MemoryDraft>) => void;
  onSave: () => void;
  onDiscardAndReloadLatest: () => void;
  onDelete: (id: string) => Promise<void>;
}

export function MemoryView({
  memory,
  version,
  requestedMemoryId,
  loading,
  loadError,
  isCreating,
  isEditing,
  draft,
  saving,
  deleting,
  editError,
  conflictInfo,
  statusMessage,
  onBackToList,
  onRetryLoad,
  onEnterEdit,
  onCancelEdit,
  onChangeDraft,
  onSave,
  onDiscardAndReloadLatest,
  onDelete,
}: MemoryViewProps) {
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [copiedDraft, setCopiedDraft] = useState(false);

  const inFormMode = isCreating || isEditing;
  const busy = saving || deleting;

  const handleCopyDraft = async () => {
    const text = [
      `# ${draft.title}`,
      `分类：${draft.category || 'general'}`,
      draft.tagsInput ? `标签：${draft.tagsInput}` : '',
      draft.summary ? `摘要：${draft.summary}` : '',
      '',
      draft.content,
    ]
      .filter((line, idx) => idx >= 4 || line !== '')
      .join('\n');
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const tmp = document.createElement('textarea');
        tmp.value = text;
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

  const handleConfirmDelete = async () => {
    if (!memory || busy) return;
    await onDelete(memory.id);
    setDeleteOpen(false);
  };

  if (!isCreating && !requestedMemoryId && !memory) {
    return (
      <div className="page-shell">
        <header className="top-bar">
          <div className="top-bar__left">
            <h1 className="top-bar__title">记忆</h1>
          </div>
        </header>
        <div className="page-content">
          <div className="empty-card empty-card--center">
            <p className="empty-card__title">尚未选择记忆</p>
            <p className="empty-card__desc">从记忆列表中选择一条查看，或点击「新建记忆」开始记录。</p>
            <button type="button" className="btn btn--primary" onClick={onBackToList}>
              去记忆列表
            </button>
          </div>
        </div>
      </div>
    );
  }

  const timeStr = memory ? formatUpdatedAt(memory.updatedAt || memory.createdAt) : '';

  return (
    <div className={`page-shell${inFormMode ? ' page-shell--editing' : ''}`}>
      <header className="top-bar top-bar--item">
        <div className="top-bar__left">
          <button
            type="button"
            className="icon-btn icon-btn--back"
            onClick={onBackToList}
            aria-label="返回记忆列表"
            title="返回记忆列表"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>

          <div className="top-bar__title-group">
            <h1 className="top-bar__title" title={isCreating ? '新建记忆' : (memory?.title || requestedMemoryId || '')}>
              {isCreating
                ? '新建记忆'
                : (isEditing ? '编辑记忆' : (memory ? memory.title : (loading ? '加载中…' : requestedMemoryId)))}
            </h1>
            <div className="top-bar__sub">
              {!isCreating && memory && version > 0 && (
                <span className="version-pill">v{version}</span>
              )}
              {!inFormMode && memory?.pinned && (
                <span className="memory-pin-badge">置顶</span>
              )}
              {statusMessage && <span className="status-pill">{statusMessage}</span>}
            </div>
          </div>
        </div>

        <div className="top-bar__actions">
          {inFormMode ? (
            <>
              <button
                type="button"
                className="btn btn--ghost btn--compact"
                onClick={onCancelEdit}
                disabled={busy}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn--primary btn--compact"
                onClick={onSave}
                disabled={busy}
              >
                {saving ? '保存中…' : '保存'}
              </button>
            </>
          ) : memory ? (
            <>
              <button
                type="button"
                className="btn btn--primary btn--compact"
                onClick={onEnterEdit}
                disabled={loading || busy}
              >
                编辑
              </button>
              <button
                type="button"
                className="btn btn--danger-outline btn--compact"
                onClick={() => setDeleteOpen(true)}
                disabled={loading || busy}
              >
                删除
              </button>
            </>
          ) : null}
        </div>
      </header>

      <div className={`page-content${inFormMode ? ' page-content--editor' : ''}`}>
        {!isCreating && loading && !memory ? (
          <div className="skeleton-list" aria-busy="true" aria-label="正在加载记忆内容">
            <div className="skeleton-card skeleton-card--tall" />
          </div>
        ) : !isCreating && loadError && !memory ? (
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
        ) : inFormMode ? (
          <div className="editor-panel memory-form">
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

            <div className="memory-form__card">
              <label className="memory-form__field" htmlFor="memory-title-input">
                <span className="modal-field__label">标题 *</span>
                <input
                  id="memory-title-input"
                  type="text"
                  className="modal-input"
                  value={draft.title}
                  onChange={(e) => onChangeDraft({ title: e.target.value })}
                  disabled={busy}
                  placeholder="例如：个人编码偏好、项目背景"
                  maxLength={200}
                />
              </label>

              <div className="memory-form__row">
                <label className="memory-form__field memory-form__field--grow" htmlFor="memory-category-input">
                  <span className="modal-field__label">分类</span>
                  <input
                    id="memory-category-input"
                    type="text"
                    className="modal-input"
                    value={draft.category}
                    onChange={(e) => onChangeDraft({ category: e.target.value })}
                    disabled={busy}
                    placeholder="general / profile / preferences / project"
                    maxLength={64}
                  />
                </label>

                <label className="memory-form__pin-toggle" htmlFor="memory-pinned-checkbox">
                  <input
                    id="memory-pinned-checkbox"
                    type="checkbox"
                    checked={draft.pinned}
                    onChange={(e) => onChangeDraft({ pinned: e.target.checked })}
                    disabled={busy}
                  />
                  <span>置顶核心记忆</span>
                </label>
              </div>

              <label className="memory-form__field" htmlFor="memory-tags-input">
                <span className="modal-field__label">标签（逗号分隔）</span>
                <input
                  id="memory-tags-input"
                  type="text"
                  className="modal-input"
                  value={draft.tagsInput}
                  onChange={(e) => onChangeDraft({ tagsInput: e.target.value })}
                  disabled={busy}
                  placeholder="例如：偏好, TypeScript, 工作流"
                />
              </label>

              <label className="memory-form__field" htmlFor="memory-summary-input">
                <span className="modal-field__label">单行摘要</span>
                <input
                  id="memory-summary-input"
                  type="text"
                  className="modal-input"
                  value={draft.summary}
                  onChange={(e) => onChangeDraft({ summary: e.target.value })}
                  disabled={busy}
                  placeholder="可选：简要概述这条记忆的核心内容"
                  maxLength={300}
                />
              </label>
            </div>

            <div className="editor-hint">
              Markdown 正文：支持 GFM 语法与 $...$ / $$...$$ 数学公式；采用服务端托管密钥的落盘加密（AES-256-GCM）存储于独立记忆空间（memory.json）。
            </div>

            <textarea
              id="memory-content-input"
              className="editor-textarea editor-textarea--doc memory-editor-textarea"
              value={draft.content}
              onChange={(e) => onChangeDraft({ content: e.target.value })}
              disabled={busy}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              aria-label="记忆 Markdown 正文"
              placeholder="在此输入 Markdown 长期记忆内容…"
            />
          </div>
        ) : memory ? (
          <div className="viewer-panel">
            {editError && (
              <div className="alert-banner alert-banner--error" role="alert">
                <span>{editError}</span>
              </div>
            )}

            <div className="item-meta-strip">
              {memory.pinned && (
                <span className="memory-pin-badge">置顶</span>
              )}
              <span className="kind-badge memory-cat-badge">{memory.category}</span>
              {memory.tags.map((tag) => (
                <span key={tag} className="meta-chip memory-tag-chip">#{tag}</span>
              ))}
              {timeStr && <span className="meta-text">更新于 {timeStr}</span>}
            </div>

            {memory.summary && (
              <p className="file-summary-banner">{memory.summary}</p>
            )}

            <MarkdownViewer
              payload={{ text: memory.content }}
              emptyTitle="（暂无正文）"
              emptyDesc="点击右上角「编辑」补充 Markdown 记忆内容。"
            />
          </div>
        ) : null}
      </div>

      {deleteOpen && memory && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="delete-memory-title">
          <div className="modal-card">
            <h2 id="delete-memory-title" className="modal-card__title">永久删除这条记忆？</h2>
            <p className="modal-card__desc">
              将从独立加密记忆空间中移除「{memory.title}」，AI 后续对话将不再读取该记忆。此操作不可撤销。
            </p>
            <div className="modal-card__actions">
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => setDeleteOpen(false)}
                disabled={deleting}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn--danger"
                onClick={() => void handleConfirmDelete()}
                disabled={deleting}
              >
                {deleting ? '删除中…' : '确认删除'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
