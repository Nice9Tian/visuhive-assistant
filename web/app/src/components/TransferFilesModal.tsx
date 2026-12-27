import { useState, type FormEvent } from 'react';
import type { FileBackend, NecoDriveStatus } from '../types.ts';

interface TransferFilesModalProps {
  title: string;
  count: number;
  defaultBackend: FileBackend;
  necoDrive: NecoDriveStatus | null;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: (targetBackend: FileBackend) => Promise<void>;
}

export function TransferFilesModal({
  title,
  count,
  defaultBackend,
  necoDrive,
  busy,
  error,
  onCancel,
  onConfirm,
}: TransferFilesModalProps) {
  const [targetBackend, setTargetBackend] = useState<FileBackend>(
    defaultBackend === 'neco-linux' ? 'neco-linux' : 'visuhive',
  );
  const necoOnline = Boolean(necoDrive?.online);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    await onConfirm(targetBackend);
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="transfer-files-title">
      <form className="modal-card" onSubmit={(e) => void handleSubmit(e)}>
        <h2 id="transfer-files-title" className="modal-card__title">云盘转移</h2>
        <p className="modal-card__desc">
          {count > 1 ? `已选择 ${count} 个文件。` : `将「${title}」转移至目标云盘。`}
          转移后文件 ID、深链、防改保护与保密设置均保持不变。
        </p>

        <div className="transfer-options" role="radiogroup" aria-label="目标云盘">
          <label className={`transfer-option${targetBackend === 'visuhive' ? ' is-selected' : ''}`}>
            <input
              type="radio"
              name="transfer-backend"
              value="visuhive"
              checked={targetBackend === 'visuhive'}
              onChange={() => setTargetBackend('visuhive')}
              disabled={busy}
            />
            <span className="transfer-option__body">
              <span className="transfer-option__title">VisuHive 云端主存</span>
              <span className="transfer-option__desc">云端加密主存，多端随时快速预览与下载</span>
            </span>
          </label>

          <label className={`transfer-option${targetBackend === 'neco-linux' ? ' is-selected' : ''}`}>
            <input
              type="radio"
              name="transfer-backend"
              value="neco-linux"
              checked={targetBackend === 'neco-linux'}
              onChange={() => setTargetBackend('neco-linux')}
              disabled={busy}
            />
            <span className="transfer-option__body">
              <span className="transfer-option__title">
                neco-linux 本机云盘
                <span className={`drive-dot drive-dot--${necoOnline ? 'online' : 'offline'}`}>
                  {necoOnline ? '在线' : '离线'}
                </span>
              </span>
              <span className="transfer-option__desc">
                宿主机本地存储；≤ 32 MiB 自动保留云端加密缓存，超出释放云端配额
              </span>
            </span>
          </label>

          <label className="transfer-option is-disabled" aria-disabled="true">
            <input
              type="radio"
              name="transfer-backend"
              value="google-drive"
              checked={false}
              disabled
              readOnly
            />
            <span className="transfer-option__body">
              <span className="transfer-option__title">Google Drive（即将支持）</span>
              <span className="transfer-option__desc">外部云盘即将开放，保密文件不可存至 Google Drive</span>
            </span>
          </label>
        </div>

        {error && (
          <div className="alert-banner alert-banner--error" role="alert">
            <span>{error}</span>
          </div>
        )}

        <div className="modal-card__actions">
          <button
            type="button"
            className="btn btn--secondary"
            onClick={onCancel}
            disabled={busy}
          >
            取消
          </button>
          <button
            type="submit"
            className="btn btn--primary"
            disabled={busy}
          >
            {busy ? '转移中…' : '确认转移'}
          </button>
        </div>
      </form>
    </div>
  );
}
