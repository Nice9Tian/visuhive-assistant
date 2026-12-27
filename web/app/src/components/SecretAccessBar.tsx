import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  NotLoggedInError,
  approveSecretAccess,
  fetchSecretAccess,
  formatUpdatedAt,
  rejectSecretAccess,
  revokeSecretAccess,
} from '../api.ts';
import type { ManifestItemSummary, SecretAccessRecord, SecretAccessResponse } from '../types.ts';

interface SecretAccessBarProps {
  bootstrapped: boolean;
  csrfToken: string;
  items: ManifestItemSummary[];
  onOpenItem: (summary: ManifestItemSummary) => void;
  onOpenFileById?: (fileId: string) => void;
  onNotify?: (msg: string) => void;
}

function formatCountdown(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function SecretAccessBar({
  bootstrapped,
  csrfToken,
  items,
  onOpenItem,
  onOpenFileById,
  onNotify,
}: SecretAccessBarProps) {
  const [pending, setPending] = useState<SecretAccessRecord[]>([]);
  const [active, setActive] = useState<SecretAccessRecord[]>([]);
  const [syncedAtPerf, setSyncedAtPerf] = useState<number>(() => performance.now());
  const [nowPerf, setNowPerf] = useState<number>(() => performance.now());
  const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
  const [actionError, setActionError] = useState<string | null>(null);

  const reqSeqRef = useRef(0);
  const expirySyncKeyRef = useRef<number>(-1);

  const applySnapshot = useCallback((res: SecretAccessResponse) => {
    const perfNow = performance.now();
    setPending(Array.isArray(res.pending) ? res.pending : []);
    setActive(Array.isArray(res.active) ? res.active : []);
    setSyncedAtPerf(perfNow);
    setNowPerf(perfNow);
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    try {
      const res = await fetchSecretAccess();
      if (seq !== reqSeqRef.current) return;
      applySnapshot(res);
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      // 后台静默刷新失败不打断当前页面阅读
    }
  }, [applySnapshot]);

  // 1. 初始化加载 + 窗口 focus / visibilitychange 刷新
  useEffect(() => {
    if (!bootstrapped) return;
    void refresh();

    const onFocus = () => {
      if (document.visibilityState === 'visible') {
        void refresh();
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void refresh();
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [bootstrapped, refresh]);

  // 2. 轻量周期刷新（有卡片时 10s，空闲时 15s；页面隐藏时跳过）
  const hasCards = pending.length > 0 || active.length > 0;
  useEffect(() => {
    if (!bootstrapped) return;
    const intervalMs = hasCards ? 10_000 : 15_000;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refresh();
      }
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [bootstrapped, hasCards, refresh]);

  // 3. 本地平滑倒计时（基于 performance.now() 避免客户端时钟漂移）
  useEffect(() => {
    if (active.length === 0) return;
    const timer = window.setInterval(() => {
      setNowPerf(performance.now());
    }, 500);
    return () => window.clearInterval(timer);
  }, [active.length]);

  const visibleActive = useMemo(() => {
    const elapsed = Math.max(0, nowPerf - syncedAtPerf);
    return active
      .map((rec) => ({
        ...rec,
        liveRemainingMs: Math.max(0, rec.remainingMs - elapsed),
      }))
      .filter((rec) => rec.liveRemainingMs > 0);
  }, [active, nowPerf, syncedAtPerf]);

  // 4. 任一活跃票据倒计时归零后自动重拉一次服务端状态
  useEffect(() => {
    if (active.length > 0 && visibleActive.length < active.length) {
      if (expirySyncKeyRef.current !== syncedAtPerf) {
        expirySyncKeyRef.current = syncedAtPerf;
        void refresh();
      }
    }
  }, [active.length, refresh, syncedAtPerf, visibleActive.length]);

  const handleOpenTargetItem = useCallback(
    (rec: SecretAccessRecord) => {
      if ((rec.itemKind === 'file' || rec.itemId.startsWith('file_')) && onOpenFileById) {
        onOpenFileById(rec.itemId);
        return;
      }
      const existing = items.find((item) => item.id === rec.itemId);
      if (existing) {
        onOpenItem(existing);
        return;
      }
      const fallbackKind = rec.itemKind === 'file' ? 'doc' : rec.itemKind;
      onOpenItem({
        id: rec.itemId,
        title: rec.itemTitle,
        kind: fallbackKind,
        group: fallbackKind === 'doc' ? 'doc' : 'sheet',
        groupTitle: '',
        access: 'secret',
        version: 0,
        updatedAt: null,
        writer: null,
      });
    },
    [items, onOpenFileById, onOpenItem],
  );

  const runAction = useCallback(
    async (
      id: string,
      action: 'approve' | 'reject' | 'revoke',
    ) => {
      setBusyIds((prev) => ({ ...prev, [id]: true }));
      setActionError(null);
      try {
        const res = action === 'approve'
          ? await approveSecretAccess(id, { csrfToken })
          : action === 'reject'
            ? await rejectSecretAccess(id, { csrfToken })
            : await revokeSecretAccess(id, { csrfToken });
        applySnapshot(res);
        if (action === 'approve') onNotify?.('已批准 5 分钟限时只读');
        else if (action === 'reject') onNotify?.('已拒绝读取申请');
        else onNotify?.('已立即锁回保密条目');
      } catch (err) {
        if (err instanceof NotLoggedInError) return;
        setActionError(err instanceof ApiError ? err.message : '操作失败，请重试。');
        void refresh();
      } finally {
        setBusyIds((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
      }
    },
    [applySnapshot, csrfToken, onNotify, refresh],
  );

  if (pending.length === 0 && visibleActive.length === 0) {
    return null;
  }

  return (
    <section
      className="secret-access-bar"
      role="region"
      aria-label="保密条目临时读取授权"
      data-testid="secret-access-bar"
    >
      <div className="secret-access-bar__inner">
        {actionError && (
          <div className="secret-access-bar__error" role="alert">
            {actionError}
          </div>
        )}

        {pending.map((rec) => {
          const isBusy = Boolean(busyIds[rec.id]);
          const timeText = formatUpdatedAt(rec.requestedAt);
          return (
            <article
              key={rec.id}
              className="secret-access-card secret-access-card--pending"
              data-secret-access-status="pending"
              data-record-id={rec.id}
            >
              <div className="secret-access-card__head">
                <span className="secret-access-badge secret-access-badge--pending">
                  🔒 保密读取申请
                </span>
                {timeText && <span className="secret-access-card__time">{timeText}</span>}
              </div>
              <div className="secret-access-card__body">
                <button
                  type="button"
                  className="secret-access-card__item-link"
                  onClick={() => handleOpenTargetItem(rec)}
                >
                  {rec.itemTitle}
                </button>
                <span className="secret-access-card__meta">
                  请求密钥：{rec.keyName}
                </span>
              </div>
              <div className="secret-access-card__actions">
                <button
                  type="button"
                  className="btn btn--primary secret-access-card__btn"
                  disabled={isBusy}
                  onClick={() => void runAction(rec.id, 'approve')}
                >
                  {isBusy ? '处理中…' : '批准读取（5 分钟）'}
                </button>
                <button
                  type="button"
                  className="btn btn--secondary secret-access-card__btn"
                  disabled={isBusy}
                  onClick={() => void runAction(rec.id, 'reject')}
                >
                  拒绝
                </button>
              </div>
            </article>
          );
        })}

        {visibleActive.map((rec) => {
          const isBusy = Boolean(busyIds[rec.id]);
          const countdownText = formatCountdown(rec.liveRemainingMs);
          return (
            <article
              key={rec.id}
              className="secret-access-card secret-access-card--active"
              data-secret-access-status="approved"
              data-record-id={rec.id}
            >
              <div className="secret-access-card__head">
                <span className="secret-access-badge secret-access-badge--active">
                  🔓 保密条目临时开放中
                </span>
                <span
                  className="secret-access-countdown"
                  aria-label="剩余开放时间"
                  data-testid="secret-access-countdown"
                >
                  {countdownText}
                </span>
              </div>
              <div className="secret-access-card__body">
                <button
                  type="button"
                  className="secret-access-card__item-link"
                  onClick={() => handleOpenTargetItem(rec)}
                >
                  {rec.itemTitle}
                </button>
                <span className="secret-access-card__meta">
                  获批密钥：{rec.keyName}
                </span>
              </div>
              <div className="secret-access-card__actions">
                <button
                  type="button"
                  className="btn btn--danger secret-access-card__btn"
                  disabled={isBusy}
                  onClick={() => void runAction(rec.id, 'revoke')}
                >
                  {isBusy ? '锁回中…' : '立即锁回'}
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}
