interface DeleteItemModalProps {
  title: string;
  deleting: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}

export function DeleteItemModal({
  title,
  deleting,
  error,
  onCancel,
  onConfirm,
}: DeleteItemModalProps) {
  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="delete-item-dialog-title"
    >
      <div className="modal-card">
        <h2 id="delete-item-dialog-title" className="modal-card__title">
          永久删除「{title}」？
        </h2>
        <p className="modal-card__desc">
          即将永久删除「{title}」。永久删除不可恢复，将同步移除云端与桌面端数据。
        </p>
        {error && (
          <div className="alert-banner alert-banner--error modal-alert" role="alert">
            <span>{error}</span>
          </div>
        )}
        <div className="modal-card__actions">
          <button
            type="button"
            className="btn btn--secondary"
            onClick={onCancel}
            disabled={deleting}
          >
            取消
          </button>
          <button
            type="button"
            className="btn btn--danger"
            onClick={onConfirm}
            disabled={deleting}
          >
            {deleting ? '删除中…' : '确认永久删除'}
          </button>
        </div>
      </div>
    </div>
  );
}
