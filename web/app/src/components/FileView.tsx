import { useRef, useState, type FormEvent } from 'react';
import {
  ApiError,
  NotLoggedInError,
  buildFileContentUrl,
  formatFileSize,
  formatUpdatedAt,
  uploadFileInChunks,
} from '../api.ts';
import { resolveFileHierarchyPath } from '../fileHierarchy.ts';
import type {
  BlobUsageInfo,
  FileAccess,
  FileBackend,
  FileManifestItem,
  NecoDriveStatus,
} from '../types.ts';
import { TransferFilesModal } from './TransferFilesModal.tsx';

interface FileViewProps {
  file: FileManifestItem | null;
  requestedFileId: string | null;
  necoDrive: NecoDriveStatus | null;
  csrfToken: string;
  loading: boolean;
  loadError: string | null;
  statusMessage: string | null;
  busy: boolean;
  actionError: string | null;
  onBackToList: () => void;
  onRetryLoad: () => void;
  onPatchFile: (
    id: string,
    patch: { title?: string; group?: string; summary?: string; protected?: boolean; access?: FileAccess },
  ) => Promise<boolean>;
  onTransferFiles: (ids: string[], targetBackend: FileBackend) => Promise<{ ok: true } | { ok: false; error: string }>;
  onFileUploaded: (file: FileManifestItem, usage: BlobUsageInfo) => void;
  onDeleteFile: (id: string) => Promise<void>;
}

export function getFileBackendLabel(backend?: FileBackend): string {
  if (backend === 'neco-linux') return 'neco-linux';
  if (backend === 'google-drive') return 'Google Drive';
  return 'VisuHive';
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
  necoDrive,
  csrfToken,
  loading,
  loadError,
  statusMessage,
  busy,
  actionError,
  onBackToList,
  onRetryLoad,
  onPatchFile,
  onTransferFiles,
  onFileUploaded,
  onDeleteFile,
}: FileViewProps) {
  const [renameOpen, setRenameOpen] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [groupDraft, setGroupDraft] = useState('');
  const [summaryDraft, setSummaryDraft] = useState('');
  const [renameLocalError, setRenameLocalError] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [transferOpen, setTransferOpen] = useState(false);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [replacing, setReplacing] = useState(false);
  const [replacePercent, setReplacePercent] = useState(0);
  const [replaceError, setReplaceError] = useState<string | null>(null);
  const replaceInputRef = useRef<HTMLInputElement | null>(null);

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
  const hierarchyPath = file ? resolveFileHierarchyPath(file) : null;
  const displayTitle = hierarchyPath
    ? hierarchyPath.leafTitle
    : (loading ? '加载中…' : requestedFileId);

  const downloadUrl = file ? buildFileContentUrl(file.id, { disposition: 'attachment' }) : '';
  const inlineUrl = file
    ? buildFileContentUrl(file.id, { disposition: 'inline', preview: usePreviewQuery })
    : '';

  const isProtected = Boolean(file?.protected);
  const isSecret = file?.access === 'secret';
  const backend: FileBackend = file?.backend || 'visuhive';
  const isNecoCached = backend === 'neco-linux' && file?.cache?.state === 'resident';
  const effectiveBusy = busy || replacing;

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
    if (!file || effectiveBusy) return;
    const trimmed = titleDraft.trim();
    if (!trimmed) {
      setRenameLocalError('标题不能为空。');
      return;
    }
    setRenameLocalError(null);
    const ok = await onPatchFile(file.id, {
      title: trimmed,
      group: groupDraft.trim(),
      summary: summaryDraft.trim(),
    });
    if (ok) {
      setRenameOpen(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!file || effectiveBusy || isProtected) return;
    await onDeleteFile(file.id);
    setDeleteOpen(false);
  };

  const handleToggleProtected = async () => {
    if (!file || effectiveBusy) return;
    await onPatchFile(file.id, { protected: !isProtected });
  };

  const handleToggleAccess = async () => {
    if (!file || effectiveBusy) return;
    const nextAccess: FileAccess = isSecret ? 'normal' : 'secret';
    await onPatchFile(file.id, { access: nextAccess });
  };

  const handleConfirmTransfer = async (targetBackend: FileBackend) => {
    if (!file || effectiveBusy) return;
    setTransferError(null);
    const res = await onTransferFiles([file.id], targetBackend);
    if (res.ok) {
      setTransferOpen(false);
    } else {
      setTransferError(res.error);
    }
  };

  const handleReplacePicked = async (picked: File | undefined) => {
    if (!file || !picked || effectiveBusy || isProtected) return;
    setReplacing(true);
    setReplacePercent(0);
    setReplaceError(null);
    try {
      const res = await uploadFileInChunks({
        file: picked,
        csrfToken,
        replaceId: file.id,
        title: file.title,
        ...(file.group ? { group: file.group } : {}),
        ...(file.summary ? { summary: file.summary } : {}),
        onProgress: (p) => setReplacePercent(p.percent),
      });
      onFileUploaded(res.file, res.usage);
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setReplaceError(err instanceof ApiError ? err.message : '替换新版本失败，请重试。');
    } finally {
      setReplacing(false);
    }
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
              {displayTitle}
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
                disabled={effectiveBusy}
              >
                重命名
              </button>
              <button
                type="button"
                className="btn btn--danger-outline btn--compact"
                onClick={() => setDeleteOpen(true)}
                disabled={effectiveBusy || isProtected}
                title={isProtected ? '需先解除防改保护' : '删除文件'}
              >
                删除
              </button>
            </>
          )}
        </div>
      </header>

      <div className="page-content">
        {(actionError || replaceError) && (
          <div className="alert-banner alert-banner--error" role="alert">
            <span>{actionError || replaceError}</span>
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
              <span className={`backend-badge backend-badge--${backend}`}>
                {getFileBackendLabel(backend)}
              </span>
              {backend === 'neco-linux' && (
                <span className={`cache-tag cache-tag--${isNecoCached ? 'resident' : 'local'}`}>
                  {isNecoCached ? '已缓存' : '本地源'}
                </span>
              )}
              {isProtected && (
                <span className="file-flag-badge file-flag-badge--protected">🔒 已保护</span>
              )}
              {isSecret && (
                <span className="access-tag access-tag--secret">保密</span>
              )}
              <span className="meta-chip">{file.fileName}</span>
              <span className="meta-chip">{formatFileSize(file.size)}</span>
              {hierarchyPath && hierarchyPath.folderSegments.length > 0 && (
                <span className="meta-chip meta-chip--folder" data-testid="file-detail-folder-path">
                  <span aria-hidden="true">📁 </span>
                  {hierarchyPath.folderSegments.join(' / ')}
                </span>
              )}
              {file.updatedAt && (
                <span className="meta-text">更新于 {formatUpdatedAt(file.updatedAt)}</span>
              )}
            </div>

            <div className="file-controls-bar" data-testid="file-controls-bar">
              <div className="file-controls-bar__toggles">
                <button
                  type="button"
                  role="switch"
                  aria-checked={isProtected}
                  className={`toggle-pill${isProtected ? ' is-on toggle-pill--warn' : ''}`}
                  onClick={() => void handleToggleProtected()}
                  disabled={effectiveBusy}
                  data-testid="file-protected-toggle"
                >
                  <span aria-hidden="true">{isProtected ? '🔒' : '🔓'}</span>
                  <span>防改保护：{isProtected ? '已开启' : '关闭'}</span>
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={isSecret}
                  className={`toggle-pill${isSecret ? ' is-on toggle-pill--secret' : ''}`}
                  onClick={() => void handleToggleAccess()}
                  disabled={effectiveBusy}
                  data-testid="file-access-toggle"
                >
                  <span>保密级别：{isSecret ? '保密' : '普通'}</span>
                </button>
              </div>
              <div className="file-controls-bar__actions">
                <button
                  type="button"
                  className="btn btn--secondary btn--compact"
                  onClick={() => {
                    setTransferError(null);
                    setTransferOpen(true);
                  }}
                  disabled={effectiveBusy}
                  data-testid="file-transfer-btn"
                >
                  云盘转移
                </button>
                <button
                  type="button"
                  className="btn btn--secondary btn--compact"
                  onClick={() => replaceInputRef.current?.click()}
                  disabled={effectiveBusy || isProtected}
                  title={isProtected ? '需先解除防改保护' : '上传新文件覆盖当前版本'}
                  data-testid="file-replace-btn"
                >
                  {replacing ? `替换中 ${replacePercent}%` : '替换新版本'}
                </button>
                <input
                  ref={replaceInputRef}
                  type="file"
                  hidden
                  onChange={(e) => {
                    const picked = e.target.files?.[0];
                    e.target.value = '';
                    void handleReplacePicked(picked);
                  }}
                />
              </div>
              {isProtected && (
                <p className="file-controls-bar__hint" data-testid="file-protected-hint">
                  已开启防改保护：删除与替换新版本已禁用（需先解除防改保护）。
                </p>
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
                  <h2 className="file-info-card__title" title={file.title}>
                    {hierarchyPath?.leafTitle || file.title}
                  </h2>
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
                  {hierarchyPath && hierarchyPath.folderSegments.length > 0 && (
                    <div>
                      <dt>所属目录</dt>
                      <dd>{hierarchyPath.folderSegments.join(' / ')}</dd>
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
              <span className="modal-field__hint">
                支持用「子目录/文件名」调整子层级路径（如：高中作品/作品/素描.jpg）
              </span>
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

      {transferOpen && file && (
        <TransferFilesModal
          title={file.title || file.fileName}
          count={1}
          defaultBackend={backend === 'visuhive' ? 'neco-linux' : 'visuhive'}
          necoDrive={necoDrive}
          busy={effectiveBusy}
          error={transferError}
          onCancel={() => setTransferOpen(false)}
          onConfirm={handleConfirmTransfer}
        />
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
