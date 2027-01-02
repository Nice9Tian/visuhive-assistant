import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DocPayload, TablePayload } from '@visuhive/assistant';
import {
  ApiError,
  NotLoggedInError,
  fetchItemDiff,
  fetchItemHistory,
  fetchItemVersion,
  formatUpdatedAt,
  restoreItemVersion,
} from '../api.ts';
import type {
  ItemDiffResponse,
  ItemDiffResult,
  ItemHistoryEntry,
  ItemHistoryResponse,
  ItemVersionResponse,
  LoadedItem,
  RestoreItemResponse,
} from '../types.ts';
import { MarkdownViewer } from './MarkdownViewer.tsx';
import { TableViewer } from './TableViewer.tsx';

type DetailTab = 'diff-current' | 'diff-prev' | 'preview';

export interface HistoryDrawerAdapter {
  adapterKey: string;
  title: string;
  currentVersion: number;
  fetchHistory: () => Promise<ItemHistoryResponse>;
  fetchVersion: (version: number) => Promise<ItemVersionResponse>;
  fetchDiff: (params: { from: number; to?: number; context?: number }) => Promise<ItemDiffResponse>;
  restoreVersion: (targetVersion: number) => Promise<void>;
}

type HistoryDrawerProps =
  | {
      item: LoadedItem;
      csrfToken: string;
      onClose: () => void;
      onRestored: (res: RestoreItemResponse) => void;
      adapter?: undefined;
    }
  | {
      adapter: HistoryDrawerAdapter;
      onClose: () => void;
      item?: undefined;
      csrfToken?: undefined;
      onRestored?: undefined;
    };

export function HistoryDrawer(props: HistoryDrawerProps) {
  const { onClose } = props;
  const item = props.item;
  const csrfToken = props.csrfToken;
  const onRestored = props.onRestored;

  const resolvedAdapter = useMemo<HistoryDrawerAdapter>(() => {
    if (props.adapter) return props.adapter;
    const loaded = item!;
    const token = csrfToken!;
    const handleRestored = onRestored!;
    return {
      adapterKey: `item:${loaded.id}`,
      title: loaded.title || loaded.id,
      currentVersion: loaded.version,
      fetchHistory: () => fetchItemHistory(loaded.id),
      fetchVersion: (version) => fetchItemVersion(loaded.id, version),
      fetchDiff: (params) => fetchItemDiff(loaded.id, params),
      restoreVersion: async (targetVersion) => {
        const res = await restoreItemVersion(loaded.id, {
          targetVersion,
          baseVersion: loaded.version,
          csrfToken: token,
        });
        handleRestored(res);
      },
    };
  }, [props.adapter, item, csrfToken, onRestored]);

  // Keep latest callbacks in a ref so parent re-renders (e.g. inline onRestored or
  // statusMessage timeouts) never re-fetch history or reset the user's selection.
  const adapterRef = useRef<HistoryDrawerAdapter>(resolvedAdapter);
  adapterRef.current = resolvedAdapter;
  const adapterKey = resolvedAdapter.adapterKey;

  const [versions, setVersions] = useState<ItemHistoryEntry[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedVersion, setSelectedVersion] = useState<number | null>(null);
  const [detailTab, setDetailTab] = useState<DetailTab>('diff-current');
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<ItemDiffResult | null>(null);
  const [previewData, setPreviewData] = useState<ItemVersionResponse | null>(null);

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const listSeqRef = useRef(0);
  const detailSeqRef = useRef(0);

  const loadList = useCallback(async () => {
    const seq = ++listSeqRef.current;
    setListLoading(true);
    setListError(null);
    try {
      const res = await adapterRef.current.fetchHistory();
      if (seq !== listSeqRef.current) return;
      setVersions(res.versions);
      const initial = res.versions.length > 1 ? res.versions[1] : res.versions[0];
      if (initial) {
        setSelectedVersion(initial.version);
        setDetailTab(res.versions.length > 1 ? 'diff-current' : 'preview');
      } else {
        setSelectedVersion(null);
      }
    } catch (err) {
      if (err instanceof NotLoggedInError || seq !== listSeqRef.current) return;
      setListError(err instanceof ApiError ? err.message : '加载历史版本失败，请重试。');
    } finally {
      if (seq === listSeqRef.current) {
        setListLoading(false);
      }
    }
  }, [adapterKey]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const selectedEntry = versions.find((v) => v.version === selectedVersion) ?? null;
  const latestVersion = versions[0]?.version ?? resolvedAdapter.currentVersion;
  const selectedIndex = versions.findIndex((v) => v.version === selectedVersion);
  const prevEntry = selectedIndex >= 0 && selectedIndex + 1 < versions.length
    ? versions.slice(selectedIndex + 1).find((v) => !v.deleted) ?? null
    : null;
  const prevVersion = prevEntry?.version ?? null;

  useEffect(() => {
    if (selectedVersion === null) return;
    const seq = ++detailSeqRef.current;
    setDetailLoading(true);
    setDetailError(null);
    setConfirmOpen(false);
    setRestoreError(null);

    const run = async () => {
      const adapter = adapterRef.current;
      try {
        if (detailTab === 'preview') {
          const res = await adapter.fetchVersion(selectedVersion);
          if (seq !== detailSeqRef.current) return;
          setPreviewData(res);
          setDiffData(null);
        } else if (detailTab === 'diff-current') {
          if (selectedVersion === latestVersion) {
            const res = await adapter.fetchVersion(selectedVersion);
            if (seq !== detailSeqRef.current) return;
            setPreviewData(res);
            setDiffData(null);
          } else {
            const res = await adapter.fetchDiff({ from: selectedVersion });
            if (seq !== detailSeqRef.current) return;
            setDiffData(res.diff);
            setPreviewData(null);
          }
        } else {
          if (prevVersion === null) {
            const res = await adapter.fetchVersion(selectedVersion);
            if (seq !== detailSeqRef.current) return;
            setPreviewData(res);
            setDiffData(null);
          } else {
            const res = await adapter.fetchDiff({
              from: prevVersion,
              to: selectedVersion,
            });
            if (seq !== detailSeqRef.current) return;
            setDiffData(res.diff);
            setPreviewData(null);
          }
        }
      } catch (err) {
        if (err instanceof NotLoggedInError || seq !== detailSeqRef.current) return;
        setDetailError(err instanceof ApiError ? err.message : '读取版本详情失败，请重试。');
        setDiffData(null);
        setPreviewData(null);
      } finally {
        if (seq === detailSeqRef.current) {
          setDetailLoading(false);
        }
      }
    };

    void run();
  }, [adapterKey, detailTab, latestVersion, prevVersion, selectedVersion]);

  const handleSelectVersion = (entry: ItemHistoryEntry) => {
    setSelectedVersion(entry.version);
    setConfirmOpen(false);
    setRestoreError(null);
    if (entry.deleted) {
      setDetailTab('preview');
    } else if (entry.version === latestVersion && detailTab === 'diff-current') {
      setDetailTab(versions.length > 1 ? 'diff-prev' : 'preview');
    }
  };

  const handleConfirmRestore = async () => {
    if (selectedVersion === null || restoring) return;
    setRestoring(true);
    setRestoreError(null);
    try {
      await adapterRef.current.restoreVersion(selectedVersion);
    } catch (err) {
      if (err instanceof NotLoggedInError) return;
      setRestoreError(err instanceof ApiError ? err.message : '恢复失败，请重试。');
    } finally {
      setRestoring(false);
    }
  };

  const canRestore =
    selectedEntry !== null
    && !selectedEntry.deleted
    && selectedEntry.version !== latestVersion;

  return (
    <div
      className="history-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="history-drawer-title"
      data-testid="history-drawer"
    >
      <div className="history-drawer">
        <header className="history-drawer__header">
          <div className="history-drawer__heading">
            <h2 id="history-drawer-title" className="history-drawer__title">
              历史版本 · {resolvedAdapter.title}
            </h2>
            <span className="history-drawer__count">共 {versions.length} 版</span>
          </div>
          <button
            type="button"
            className="btn btn--ghost btn--compact"
            onClick={onClose}
            disabled={restoring}
          >
            关闭
          </button>
        </header>

        <div className="history-drawer__body">
          <section className="history-list-pane" aria-label="版本列表">
            {listLoading ? (
              <p className="history-empty">正在读取历史版本…</p>
            ) : listError ? (
              <div className="history-error-box">
                <p>{listError}</p>
                <button type="button" className="btn btn--secondary btn--xs" onClick={() => void loadList()}>
                  重试
                </button>
              </div>
            ) : versions.length === 0 ? (
              <p className="history-empty">暂无历史版本记录。</p>
            ) : (
              <ul className="history-list" role="listbox" aria-label="历史版本列表">
                {versions.map((v, idx) => {
                  const active = v.version === selectedVersion;
                  const timeStr = formatUpdatedAt(v.updatedAt);
                  return (
                    <li key={v.version}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={active}
                        data-version={v.version}
                        className={`history-version-btn${active ? ' is-active' : ''}`}
                        onClick={() => handleSelectVersion(v)}
                      >
                        <div className="history-version-btn__top">
                          <span className="version-pill">v{v.version}</span>
                          {idx === 0 && <span className="history-current-tag">当前</span>}
                          {v.deleted && <span className="history-deleted-tag">已删除</span>}
                          {timeStr && <span className="history-version-btn__time">{timeStr}</span>}
                        </div>
                        <div className="history-version-btn__summary">
                          {v.summary || '历史同步快照'}
                        </div>
                        <div className="history-version-btn__who">
                          {v.who || '未记录'}
                          {v.writer?.agentId && !(v.who || '').includes(v.writer.agentId)
                            ? ` (${v.writer.agentId})`
                            : ''}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="history-detail-pane" aria-label="版本对比与预览">
            {selectedEntry ? (
              <>
                <div className="history-detail-toolbar">
                  <div className="history-mode-tabs" role="tablist" aria-label="查看模式">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={detailTab === 'diff-current'}
                      className={`history-tab-btn${detailTab === 'diff-current' ? ' is-active' : ''}`}
                      disabled={selectedEntry.version === latestVersion || selectedEntry.deleted}
                      onClick={() => setDetailTab('diff-current')}
                    >
                      与当前对比
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={detailTab === 'diff-prev'}
                      className={`history-tab-btn${detailTab === 'diff-prev' ? ' is-active' : ''}`}
                      disabled={!prevEntry || selectedEntry.deleted}
                      onClick={() => setDetailTab('diff-prev')}
                    >
                      与上一版对比
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={detailTab === 'preview'}
                      className={`history-tab-btn${detailTab === 'preview' ? ' is-active' : ''}`}
                      onClick={() => setDetailTab('preview')}
                    >
                      原文预览
                    </button>
                  </div>
                </div>

                <div className="history-detail-content">
                  {detailLoading ? (
                    <p className="history-empty">正在加载 v{selectedEntry.version}…</p>
                  ) : detailError ? (
                    <div className="alert-banner alert-banner--error" role="alert">
                      <span>{detailError}</span>
                    </div>
                  ) : diffData ? (
                    <DiffView diff={diffData} />
                  ) : previewData ? (
                    previewData.deleted || !previewData.payload ? (
                      <p className="history-empty">这一版是删除记录，没有正文内容。</p>
                    ) : previewData.kind === 'doc' ? (
                      <MarkdownViewer payload={previewData.payload as DocPayload} />
                    ) : (
                      <TableViewer kind={previewData.kind} payload={previewData.payload as TablePayload} />
                    )
                  ) : null}
                </div>

                <footer className="history-detail-footer">
                  {restoreError && (
                    <div className="alert-banner alert-banner--error" role="alert">
                      <span>{restoreError}</span>
                    </div>
                  )}
                  {confirmOpen ? (
                    <div className="history-confirm-bar">
                      <span className="history-confirm-bar__text">
                        确认将内容恢复到 v{selectedEntry.version}？当前内容会继续保留在历史中。
                      </span>
                      <div className="history-confirm-bar__actions">
                        <button
                          type="button"
                          className="btn btn--secondary btn--xs"
                          onClick={() => setConfirmOpen(false)}
                          disabled={restoring}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="btn btn--primary btn--xs"
                          onClick={() => void handleConfirmRestore()}
                          disabled={restoring}
                        >
                          {restoring ? '恢复中…' : '确认恢复'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="history-footer-row">
                      <span className="history-footer-meta">
                        v{selectedEntry.version} · {selectedEntry.summary || '历史同步快照'}
                      </span>
                      <button
                        type="button"
                        className="btn btn--primary btn--compact"
                        disabled={!canRestore || restoring}
                        onClick={() => setConfirmOpen(true)}
                      >
                        恢复到此版本
                      </button>
                    </div>
                  )}
                </footer>
              </>
            ) : (
              <p className="history-empty">选择一个历史版本查看对比或原文。</p>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

function DiffView({ diff }: { diff: ItemDiffResult }) {
  if (diff.identical) {
    return (
      <div className="diff-empty">
        v{diff.fromVersion} 与 v{diff.toVersion} 内容完全一致，没有差异。
      </div>
    );
  }

  if (diff.kind === 'doc') {
    return (
      <div className="diff-view" data-testid="doc-diff-view">
        <div className="diff-stats-bar">
          <span className="diff-range-label">v{diff.fromVersion} → v{diff.toVersion}</span>
          <span className="diff-stat diff-stat--add">+{diff.stats.added}</span>
          <span className="diff-stat diff-stat--del">-{diff.stats.removed}</span>
        </div>
        <div className="diff-hunks">
          {diff.hunks.map((hunk, hi) => (
            <div key={hi} className="diff-hunk">
              <div className="diff-hunk__header">{hunk.header}</div>
              <div className="diff-hunk__lines">
                {hunk.lines.map((line, li) => (
                  <div key={li} className={`diff-line diff-line--${line.type}`}>
                    <span className="diff-line__no">{line.oldLine ?? ''}</span>
                    <span className="diff-line__no">{line.newLine ?? ''}</span>
                    <span className="diff-line__sign">
                      {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                    </span>
                    <span className="diff-line__text">{line.text}</span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  const colNames = diff.newCols.length ? diff.newCols : diff.oldCols;
  return (
    <div className="diff-view" data-testid="table-diff-view">
      <div className="diff-stats-bar">
        <span className="diff-range-label">v{diff.fromVersion} → v{diff.toVersion}</span>
        {diff.stats.addedRows > 0 && (
          <span className="diff-stat diff-stat--add">+{diff.stats.addedRows} 行</span>
        )}
        {diff.stats.removedRows > 0 && (
          <span className="diff-stat diff-stat--del">-{diff.stats.removedRows} 行</span>
        )}
        {diff.stats.modifiedRows > 0 && (
          <span className="diff-stat diff-stat--mod">
            {diff.stats.modifiedRows} 行修改（{diff.stats.changedCells} 处单元格）
          </span>
        )}
      </div>

      {diff.colsChanged && (
        <div className="diff-cols-banner">
          表头变更：{diff.oldCols.join(' | ')} → {diff.newCols.join(' | ')}
        </div>
      )}

      <div className="diff-table-changes">
        {diff.changes.map((ch, idx) => {
          if (ch.type === 'added') {
            return (
              <div key={idx} className="diff-table-card diff-table-card--add">
                <div className="diff-table-card__head">新增 第 {ch.newRow} 行</div>
                <div className="diff-table-card__row">
                  {ch.values.map((val, ci) => (
                    <span key={ci} className="diff-cell-chip">
                      <strong>{colNames[ci] || `列${ci + 1}`}：</strong>
                      {val || '（空）'}
                    </span>
                  ))}
                </div>
              </div>
            );
          }
          if (ch.type === 'removed') {
            return (
              <div key={idx} className="diff-table-card diff-table-card--del">
                <div className="diff-table-card__head">删除 原第 {ch.oldRow} 行</div>
                <div className="diff-table-card__row">
                  {ch.values.map((val, ci) => (
                    <span key={ci} className="diff-cell-chip">
                      <strong>{colNames[ci] || `列${ci + 1}`}：</strong>
                      {val || '（空）'}
                    </span>
                  ))}
                </div>
              </div>
            );
          }
          return (
            <div key={idx} className="diff-table-card diff-table-card--mod">
              <div className="diff-table-card__head">修改 第 {ch.newRow} 行</div>
              <ul className="diff-cell-list">
                {ch.cells.map((cell, ci) => (
                  <li key={ci} className="diff-cell-item">
                    <span className="diff-cell-item__col">{cell.colName}</span>
                    <span className="diff-cell-item__old">{cell.oldVal || '（空）'}</span>
                    <span className="diff-cell-item__arrow">→</span>
                    <span className="diff-cell-item__new">{cell.newVal || '（空）'}</span>
                  </li>
                ))}
              </ul>
            </div>
          );
        })}
      </div>
    </div>
  );
}
