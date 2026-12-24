import { useState, type FormEvent } from 'react';
import { buildFileContentUrl, formatFileSize, formatUpdatedAt } from '../api.ts';
import type { FileManifestItem } from '../types.ts';

interface FileViewProps {
  file: FileManifestItem | null;
  requestedFileId: string | null;
  loading: boolean;
  loadError: string | null;
  statusMessage: string | null;
  busy: boolean;
  actionError: string | null;
  onBackToList: () => void;
  onRetryLoad: () => void;
  onRenameFile: (id: string, patch: { title: string; group: string; summary: string }) => Promise<boolean>;
  onDeleteFile: (id: string) => Promise<void>;
}

const IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

export function getFileTypeBadge(file: Pick<FileManifestItem, 'mimeType' | 'fileName'>): {
  label: string;
  tone: 'pdf' | 'image' | 'slide' | 'doc' | 'archive' | 'other';
} {
  const mime = (file.mimeType || '').split(';')[0]!.trim().toLowerCase();
  const ext = (file.fileName || '').split('.').pop()?.toLowerCase() || '';
  if (mime === 'application/pdf' || ext === 'pdf') return { label: 'PDF', tone: 'pdf' };
  if (IMAGE_MIMES.has(mime)) return { label: '图片', tone: 'image' };
  if (ext === 'pptx' || ext === 'ppt' || mime.includes('presentation')) return { label: 'PPTX', tone: 'slide' };
  if (ext === 'docx' || ext === 'doc' || mime.includes('wordprocessing')) return { label: 'DOCX', tone: 'doc' };
  if (ext === 'xlsx' || ext === 'xls' || ext === 'csv' || mime.includes('spreadsheet')) return { label: '表格', tone: 'doc' };
  if (ext === 'zip' || ext === 'gz' || ext === 'tar' || ext === '7z') return { label: '压缩包', tone: 'archive' };
  return { label: ext ? ext.toUpperCase().slice(0, 6) : '文件', tone: 'other' };
}

export function FileView({
  file,
  requestedFileId,
  loading,
  loadError,
  statusMessage,
  busy,
  actionError,
  onBackToList,
  onRetryLoad,
  onRenameFile,
  onDeleteFile,
}: FileViewProps) {
  const [renameOpen, setRenameOpen] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [groupDraft, setGroupDraft] = useState('');
  const [summaryDraft, setSummaryDraft] = useState('');
  const [renameLocalError, setRenameLocalError] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  if (!requestedFileId && !file) {
    return (
      <div className="page-shell">
        <header className="top-bar">
          <div className="top-bar__left">
            <h1 className="top-bar__title">文件</h1>
          </div>
        </header>
        <div className="page-content">
          <div className="empty-card empty-card--center">
            <p className="empty-card__title">尚未选择文件</p>
            <p className="empty-card__desc">从文件列表中选择一项查看预览或下载。</p>
            <button type="button" className="btn btn--primary" onClick={onBackToList}>
              去列表选择
            </button>
          </div>
        </div>
      </div>
    );
  }

  const normalizedMime = (file?.mimeType || '').split(';')[0]!.trim().toLowerCase();
  const isPdf = normalizedMime === 'application/pdf';
  const isImage = IMAGE_MIMES.has(normalizedMime);
  const hasPdfPreview = Boolean(file?.previewBlobId);
  const canInlinePdf = Boolean(file && (isPdf || hasPdfPreview));
  const usePreviewQuery = Boolean(file && !isPdf && hasPdfPreview);
  const badge = file ? getFileTypeBadge(file) : null;

  const downloadUrl = file ? buildFileContentUrl(file.id, { disposition: 'attachment' }) : '';
  const inlineUrl = file
    ? buildFileContentUrl(file.id, { disposition: 'inline', preview: usePreviewQuery })
    : '';

  const openRenameDialog = () => {
    if (!file) return;
    setTitleDraft(file.title || file.fileName);
    setGroupDraft(file.group || '');
    setSummaryDraft(file.summary || '');
    setRenameLocalError(null);
    setRenameOpen(true);
  };

  const handleRenameSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!file || busy) return;
    const trimmed = titleDraft.trim();
    if (!trimmed) {
      setRenameLocalError('标题不能为空。');
      return;
    }
    setRenameLocalError(null);
    const ok = await onRenameFile(file.id, {
      title: trimmed,
      group: groupDraft.trim(),
      summary: summaryDraft.trim(),
    });
    if (ok) {
      setRenameOpen(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!file || busy) return;
    await onDeleteFile(file.id);
    setDeleteOpen(false);
  };

  return (
    <div className="page-shell">
      <header className="top-bar top-bar--item">
        <div className="top-bar__left">
          <button
            type="button"
            className="icon-btn icon-btn--back"
            onClick={onBackToList}
            aria-label="返回文件列表"
            title="返回文件列表"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>

          <div className="top-bar__title-group">
            <h1 className="top-bar__title" title={file?.title || requestedFileId || ''}>
              {file ? file.title : (loading ? '加载中…' : requestedFileId)}
            </h1>
            <div className="top-bar__sub">
              {file && <span className="version-pill">{formatFileSize(file.size)}</span>}
              {statusMessage && <span className="status-pill">{statusMessage}</span>}
            </div>
          </div>
        </div>

        <div className="top-bar__actions">
          {file && (
            <>
              <button
                type="button"
                className="btn btn--secondary btn--compact"
                onClick={openRenameDialog}
                disabled={busy}
              >
                重命名
              </button>
              <button
                type="button"
                className="btn btn--danger-outline btn--compact"
                onClick={() => setDeleteOpen(true)}
                disabled={busy}
              >
                删除
              </button>
            </>
          )}
        </div>
      </header>

      <div className="page-content">
        {actionError && (
          <div className="alert-banner alert-banner--error" role="alert">
            <span>{actionError}</span>
          </div>
        )}

        {loading && !file ? (
          <div className="skeleton-list" aria-busy="true" aria-label="正在加载文件信息">
            <div className="skeleton-card skeleton-card--tall" />
          </div>
        ) : loadError && !file ? (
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
        ) : !file ? (
          <div className="empty-card empty-card--center">
            <p className="empty-card__title">找不到该文件</p>
            <p className="empty-card__desc">文件可能已被删除或链接已失效。</p>
            <button type="button" className="btn btn--primary" onClick={onBackToList}>
              返回文件列表
            </button>
          </div>
        ) : (
          <div className="viewer-panel">
            <div className="item-meta-strip">
              {badge && (
                <span className={`kind-badge file-badge--${badge.tone}`}>
                  {badge.label}
                </span>
              )}
              <span className="meta-chip">{file.fileName}</span>
              <span className="meta-chip">{formatFileSize(file.size)}</span>
              {file.group && <span className="meta-chip">{file.group}</span>}
              {file.updatedAt && (
                <span className="meta-text">更新于 {formatUpdatedAt(file.updatedAt)}</span>
              )}
            </div>

            {file.summary && (
              <p className="file-summary-banner">{file.summary}</p>
            )}

            {canInlinePdf ? (
              <div className="file-preview-card">
                <div className="file-toolbar">
                  <span className="file-toolbar__hint">
                    {usePreviewQuery ? 'PDF 在线预览（点击右侧下载原文件）' : 'PDF 在线预览'}
                  </span>
                  <div className="file-toolbar__actions">
                    <a
                      href={downloadUrl}
                      download={file.fileName}
                      className="btn btn--primary btn--compact file-download-link"
                    >
                      下载原文件
                    </a>
                  </div>
                </div>
                <iframe
                  className="file-preview-iframe"
                  src={inlineUrl}
                  title={file.title || file.fileName}
                />
              </div>
            ) : isImage ? (
              <div className="file-preview-card">
                <div className="file-toolbar">
                  <span className="file-toolbar__hint">图片预览</span>
                  <div className="file-toolbar__actions">
                    <a
                      href={downloadUrl}
                      download={file.fileName}
                      className="btn btn--primary btn--compact file-download-link"
                    >
                      下载原文件
                    </a>
                  </div>
                </div>
                <div className="file-preview-image-wrap">
                  <img
                    className="file-preview-image"
                    src={inlineUrl}
                    alt={file.title || file.fileName}
                  />
                </div>
              </div>
            ) : (
              <div className="file-info-card">
                <div className="file-info-card__header">
                  {badge && (
                    <span className={`kind-badge file-badge--${badge.tone}`}>
                      {badge.label}
                    </span>
                  )}
                  <h2 className="file-info-card__title">{file.title}</h2>
                  <p className="file-info-card__filename">{file.fileName}</p>
                </div>

                <dl className="file-info-grid">
                  <div>
                    <dt>文件大小</dt>
                    <dd>{formatFileSize(file.size)}</dd>
                  </div>
                  <div>
                    <dt>MIME 类型</dt>
                    <dd>{file.mimeType}</dd>
                  </div>
                  {file.group && (
                    <div>
                      <dt>分组</dt>
                      <dd>{file.group}</dd>
                    </div>
                  )}
                  {file.updatedAt && (
                    <div>
                      <dt>更新时间</dt>
                      <dd>{formatUpdatedAt(file.updatedAt)}</dd>
                    </div>
                  )}
                  {file.sha256 && (
                    <div>
                      <dt>SHA-256</dt>
                      <dd className="mono-text">{file.sha256.slice(0, 16)}…</dd>
                    </div>
                  )}
                </dl>

                <p className="file-info-card__note">
                  该文件类型不直接内嵌渲染以保障安全，请点击下方按钮解密下载到本地查看。
                </p>

                <div className="file-info-card__actions">
                  <a
                    href={downloadUrl}
                    download={file.fileName}
                    className="btn btn--primary file-download-link"
                  >
                    下载文件
                  </a>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {renameOpen && file && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="rename-file-title">
          <form className="modal-card" onSubmit={(e) => void handleRenameSubmit(e)}>
            <h2 id="rename-file-title" className="modal-card__title">编辑文件信息</h2>
            <div className="modal-field">
              <label htmlFor="file-title-input" className="modal-field__label">显示标题</label>
              <input
                id="file-title-input"
                type="text"
                className="modal-input"
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                disabled={busy}
                maxLength={200}
                autoFocus
              />
            </div>
            <div className="modal-field">
              <label htmlFor="file-group-input" className="modal-field__label">分组（可选）</label>
              <input
                id="file-group-input"
                type="text"
                className="modal-input"
                value={groupDraft}
                onChange={(e) => setGroupDraft(e.target.value)}
                disabled={busy}
                maxLength={80}
                placeholder="例如：汇报、资料、图片"
              />
            </div>
            <div className="modal-field">
              <label htmlFor="file-summary-input" className="modal-field__label">摘要（可选）</label>
              <textarea
                id="file-summary-input"
                className="modal-textarea"
                rows={3}
                value={summaryDraft}
                onChange={(e) => setSummaryDraft(e.target.value)}
                disabled={busy}
                maxLength={1000}
                placeholder="简短说明文件用途…"
              />
            </div>
            {renameLocalError && (
              <p className="modal-error" role="alert">{renameLocalError}</p>
            )}
            <div className="modal-card__actions">
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => setRenameOpen(false)}
                disabled={busy}
              >
                取消
              </button>
              <button
                type="submit"
                className="btn btn--primary"
                disabled={busy}
              >
                {busy ? '保存中…' : '保存'}
              </button>
            </div>
          </form>
        </div>
      )}

      {deleteOpen && file && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="delete-file-title">
          <div className="modal-card">
            <h2 id="delete-file-title" className="modal-card__title">永久删除文件？</h2>
            <p className="modal-card__desc">
              确认删除「{file.title}」（{file.fileName}，{formatFileSize(file.size)}）？删除后将立即释放空间且无法恢复。
            </p>
            <div className="modal-card__actions">
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => setDeleteOpen(false)}
                disabled={busy}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn--danger"
                onClick={() => void handleConfirmDelete()}
                disabled={busy}
              >
                {busy ? '删除中…' : '确认删除'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
