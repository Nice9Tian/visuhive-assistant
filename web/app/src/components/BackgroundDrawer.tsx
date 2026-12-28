import { useState } from 'react';
import { getAssistantRouteLabel } from '@visuhive/assistant';
import { formatUpdatedAt } from '../api.ts';
import type { AssistantBackgroundState, AssistantRouteInfo } from '../types.ts';

interface BackgroundDrawerProps {
  open: boolean;
  loading: boolean;
  error: string | null;
  limit: number;
  active: AssistantBackgroundState[];
  recent: AssistantBackgroundState[];
  routes: AssistantRouteInfo[];
  compactSnapshotMsgId: string | null;
  interactEpoch: number;
  handoffInboxCount: number;
  onClose: () => void;
  onRefresh: () => void;
  onSteer: (bgId: string, message: string, mode: 'followup' | 'interrupt') => Promise<boolean>;
  onCancel: (bgId: string) => Promise<void>;
}

function kindLabel(bg: AssistantBackgroundState): string {
  if (bg.kind === 'compact') return '上下文压缩';
  if (bg.kind === 'demoted') return bg.inPlace ? '原位续吐' : '降级后台';
  return 'Worker 任务';
}

function statusLabel(status?: string): string {
  if (status === 'pending') return '排队中';
  if (status === 'running') return '运行中';
  if (status === 'canceled') return '已停止';
  if (status === 'error') return '执行失败';
  return '已完成';
}

function ActiveBgCard({
  bg,
  routes,
  onSteer,
  onCancel,
}: {
  bg: AssistantBackgroundState;
  routes: AssistantRouteInfo[];
  onSteer: (bgId: string, message: string, mode: 'followup' | 'interrupt') => Promise<boolean>;
  onCancel: (bgId: string) => Promise<void>;
}) {
  const [text, setText] = useState('');
  const [mode, setMode] = useState<'followup' | 'interrupt'>('followup');
  const [submitting, setSubmitting] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const isCompact = bg.kind === 'compact';
  const routeLabel = bg.route ? getAssistantRouteLabel(bg.route, routes) : '默认路由';
  const toolSteps = Number(bg.toolSteps) || 0;
  const queued = Number(bg.queued) || 0;
  const steerRecords = Array.isArray(bg.steerRecords) ? bg.steerRecords : [];

  const handleSubmit = async () => {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    try {
      const ok = await onSteer(bg.bgId, trimmed, mode);
      if (ok) setText('');
    } finally {
      setSubmitting(false);
    }
  };

  const handleStop = async () => {
    if (canceling) return;
    setCanceling(true);
    try {
      await onCancel(bg.bgId);
    } finally {
      setCanceling(false);
    }
  };

  return (
    <div className="bg-card" data-testid="bg-active-card" data-bg-id={bg.bgId} data-bg-kind={bg.kind}>
      <div className="bg-card__head">
        <span className={`bg-kind-pill bg-kind-pill--${bg.kind}`}>{kindLabel(bg)}</span>
        <span className={`assistant-state-tag ${bg.status === 'running' ? 'assistant-state-tag--running' : ''}`}>
          {statusLabel(bg.status)}
        </span>
        {queued > 0 && (
          <span className="bg-meta-pill" data-testid="bg-queued-pill">
            待补充 {queued}
          </span>
        )}
        {bg.pageId && (
          <span className="bg-meta-pill" title={`Chrome 标签页租约：${bg.pageId}`}>
            标签 {bg.pageId}
          </span>
        )}
        <span className="bg-card__time">{formatUpdatedAt(bg.createdAt)}</span>
      </div>

      <div className="bg-card__summary">{bg.summary || (isCompact ? '后台生成无感压缩底座…' : '执行中…')}</div>

      <div className="bg-card__meta">
        <span>{routeLabel}</span>
        {toolSteps > 0 && <span>· 工具 {toolSteps} 步</span>}
        {bg.steerCount ? <span>· 转交 {bg.steerCount} 次</span> : null}
        <span className="bg-card__id">· {bg.bgId}</span>
      </div>

      {isCompact && bg.snapshotMsgId && (
        <div className="bg-card__progress">锚点：{bg.snapshotMsgId}</div>
      )}

      {(bg.detail || bg.preview) && (
        <div className="bg-card__progress" data-testid="bg-card-progress">
          {bg.detail && <div className="bg-card__detail">{bg.detail}</div>}
          {bg.preview && <div className="bg-card__preview">{bg.preview}</div>}
        </div>
      )}

      {steerRecords.length > 0 && (
        <details className="bg-card__steers">
          <summary>转交 / 补充记录 ({steerRecords.length})</summary>
          <ul>
            {steerRecords.map((rec, idx) => (
              <li key={`${rec.at}-${idx}`}>
                <span className="bg-steer-mode">
                  {rec.mode === 'interrupt' ? '纠偏' : '补充'}
                </span>
                <span>{rec.summary}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {!isCompact && (
        <div className="bg-card__controls">
          <input
            type="text"
            className="bg-steer-input"
            data-testid="bg-steer-input"
            placeholder="补充条件或纠偏方向…"
            aria-label={`向任务 ${bg.bgId} 追加指令`}
            value={text}
            maxLength={4000}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey) return;
              const nativeEvt = e.nativeEvent as KeyboardEvent;
              if (nativeEvt.isComposing || nativeEvt.keyCode === 229) return;
              e.preventDefault();
              void handleSubmit();
            }}
          />
          <div className="bg-card__control-row">
            <select
              className="bg-steer-mode-select"
              data-testid="bg-steer-mode"
              aria-label="转交模式"
              value={mode}
              onChange={(e) => setMode(e.target.value === 'interrupt' ? 'interrupt' : 'followup')}
            >
              <option value="followup">追加补充 (followup)</option>
              <option value="interrupt">打断纠偏 (interrupt)</option>
            </select>
            <button
              type="button"
              className="btn btn--primary btn--xs"
              data-testid="bg-steer-submit"
              disabled={submitting || !text.trim()}
              onClick={() => void handleSubmit()}
            >
              {submitting ? '发送中…' : '发送'}
            </button>
            <button
              type="button"
              className="btn btn--danger btn--xs"
              data-testid="bg-cancel-btn"
              disabled={canceling}
              onClick={() => void handleStop()}
            >
              {canceling ? '停止中…' : '紧急停止'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function BackgroundDrawer({
  open,
  loading,
  error,
  limit,
  active,
  recent,
  routes,
  compactSnapshotMsgId,
  interactEpoch,
  handoffInboxCount,
  onClose,
  onRefresh,
  onSteer,
  onCancel,
}: BackgroundDrawerProps) {
  if (!open) return null;
  const workerCount = active.filter((b) => b.kind !== 'compact').length;
  const compactTask = active.find((b) => b.kind === 'compact') ?? null;

  return (
    <div
      className="modal-backdrop bg-drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="bg-drawer-title"
      data-testid="assistant-bg-drawer"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-drawer-panel">
        <div className="bg-drawer-panel__head">
          <div className="bg-drawer-panel__title-wrap">
            <h2 id="bg-drawer-title" className="bg-drawer-panel__title">后台任务池</h2>
            <span className="version-pill">
              运行中 {workerCount} / {limit}
            </span>
          </div>
          <div className="bg-drawer-panel__actions">
            <button type="button" className="btn btn--ghost btn--xs" disabled={loading} onClick={onRefresh}>
              {loading ? '刷新中…' : '刷新'}
            </button>
            <button type="button" className="btn btn--secondary btn--xs" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>

        <div className="bg-drawer-panel__meta">
          <span>Epoch #{interactEpoch}</span>
          {handoffInboxCount > 0 && <span>· 待投递交接 {handoffInboxCount}</span>}
          {compactSnapshotMsgId && (
            <span className="bg-drawer-panel__anchor" title={compactSnapshotMsgId}>
              · 底座锚点 {compactSnapshotMsgId}
            </span>
          )}
        </div>

        {error && (
          <div className="alert-banner alert-banner--error" role="alert">
            <span>{error}</span>
          </div>
        )}

        <div className="bg-drawer-panel__body">
          <section className="bg-drawer-section">
            <h3 className="bg-drawer-section__title">活跃任务 ({active.length})</h3>
            {active.length === 0 ? (
              <p className="bg-drawer-empty">当前没有运行中的后台任务。</p>
            ) : (
              <div className="bg-card-list">
                {active.map((bg) => (
                  <ActiveBgCard
                    key={bg.bgId}
                    bg={bg}
                    routes={routes}
                    onSteer={onSteer}
                    onCancel={onCancel}
                  />
                ))}
              </div>
            )}
            {compactTask && (
              <p className="bg-drawer-hint">正在后台无感生成上下文压缩底座，不会阻塞前台对话。</p>
            )}
          </section>

          <section className="bg-drawer-section">
            <h3 className="bg-drawer-section__title">近期完成 ({recent.length})</h3>
            {recent.length === 0 ? (
              <p className="bg-drawer-empty">暂无近期完成的后台任务。</p>
            ) : (
              <div className="bg-card-list">
                {[...recent].reverse().slice(0, 12).map((bg) => (
                  <div
                    key={`${bg.bgId}-${bg.completedAt || ''}`}
                    className="bg-card bg-card--recent"
                    data-testid="bg-recent-card"
                    data-bg-id={bg.bgId}
                  >
                    <div className="bg-card__head">
                      <span className={`bg-kind-pill bg-kind-pill--${bg.kind}`}>{kindLabel(bg)}</span>
                      <span
                        className={`assistant-state-tag ${
                          bg.status === 'canceled'
                            ? 'assistant-state-tag--canceled'
                            : bg.status === 'error'
                              ? 'assistant-state-tag--error'
                              : ''
                        }`}
                      >
                        {statusLabel(bg.status)}
                      </span>
                      <span className="bg-card__time">{formatUpdatedAt(bg.completedAt || bg.createdAt)}</span>
                    </div>
                    <div className="bg-card__summary">{bg.summary || '（无摘要）'}</div>
                    <div className="bg-card__meta">
                      <span>{bg.route ? getAssistantRouteLabel(bg.route, routes) : '默认路由'}</span>
                      {(Number(bg.toolSteps) || 0) > 0 && <span>· 工具 {bg.toolSteps} 步</span>}
                      {bg.steerCount ? <span>· 转交 {bg.steerCount} 次</span> : null}
                      <span className="bg-card__id">· {bg.bgId}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
