import { useState } from 'react';
import {
  PLAN_COLUMNS,
  type DocPayload,
  type NotebookKind,
  type TablePayload,
} from '@visuhive/assistant';
import { formatUpdatedAt, formatWriter } from '../api.ts';
import type { LoadedItem } from '../types.ts';
import { MarkdownViewer } from './MarkdownViewer.tsx';
import { TableViewer } from './TableViewer.tsx';

interface ItemViewProps {
  item: LoadedItem | null;
  requestedItemId: string | null;
  loading: boolean;
  loadError: string | null;
  isEditing: boolean;
  draftText: string;
  saving: boolean;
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
  requestedItemId,
  loading,
  loadError,
  isEditing,
  draftText,
  saving,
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
}: ItemViewProps) {
  const [copiedDraft, setCopiedDraft] = useState(false);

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
      <header className="top-bar top-bar--item">
        <div className="top-bar__left">
          <button
            type="button"
            className="icon-btn icon-btn--back"
            onClick={onBackToList}
            aria-label="返回列表"
            title="返回列表"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>

          <div className="top-bar__title-group">
            <h1 className="top-bar__title" title={item?.title || requestedItemId || ''}>
              {item ? item.title : (loading ? '加载中…' : requestedItemId)}
            </h1>
            <div className="top-bar__sub">
              {item && <span className="version-pill">v{item.version}</span>}
              {statusMessage && <span className="status-pill">{statusMessage}</span>}
            </div>
          </div>
        </div>

        <div className="top-bar__actions">
          {item && !isEditing && (
            <button
              type="button"
              className="btn btn--primary btn--compact"
              onClick={onEnterEdit}
              disabled={loading}
            >
              切换到编辑模式
            </button>
          )}
          {item && isEditing && (
            <>
              <button
                type="button"
                className="btn btn--ghost btn--compact"
                onClick={onCancelEdit}
                disabled={saving}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn--primary btn--compact"
                onClick={onSaveAndView}
                disabled={saving}
              >
                {saving ? '保存中…' : '查看模式'}
              </button>
            </>
          )}
        </div>
      </header>

      <div className={`page-content${isEditing ? ' page-content--editor' : ''}`}>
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
              <div className="item-meta-strip">
                <span className={`kind-badge kind-badge--${item.kind}`}>
                  {KIND_LABELS[item.kind]}
                </span>
                <span className="meta-chip">{item.groupTitle}</span>
                {item.access === 'read' && (
                  <span className="access-tag access-tag--read">AI 只读</span>
                )}
                {item.access === 'secret' && (
                  <span className="access-tag access-tag--secret">仅自己可见</span>
                )}
                {writerStr && <span className="meta-text">最后修改：{writerStr}</span>}
                {timeStr && <span className="meta-text">{timeStr}</span>}
              </div>

              {item.kind === 'doc' ? (
                <MarkdownViewer payload={item.payload as DocPayload} />
              ) : (
                <TableViewer kind={item.kind} payload={item.payload as TablePayload} />
              )}
            </div>
          )
        ) : null}
      </div>
    </div>
  );
}
