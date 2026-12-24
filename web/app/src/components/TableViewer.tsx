import { useCallback, useEffect, useRef, useState } from 'react';
import type { TablePayload } from '@visuhive/assistant';

interface TableViewerProps {
  kind: 'sheet' | 'plan';
  payload: TablePayload;
}

const PLAN_STATUS_CLASS: Record<string, string> = {
  待办: 'plan-badge--todo',
  进行中: 'plan-badge--doing',
  完成: 'plan-badge--done',
  取消: 'plan-badge--cancel',
};

export function TableViewer({ kind, payload }: TableViewerProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [hasRightShadow, setHasRightShadow] = useState(false);

  const cols = Array.isArray(payload.cols) ? payload.cols : [];
  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  const colCount = Math.max(cols.length, ...rows.map((r) => r.length), 0);

  const updateShadow = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const canScrollRight = el.scrollWidth - el.clientWidth - el.scrollLeft > 4;
    setHasRightShadow(canScrollRight);
  }, []);

  useEffect(() => {
    updateShadow();
    window.addEventListener('resize', updateShadow);
    return () => window.removeEventListener('resize', updateShadow);
  }, [updateShadow, cols.length, rows.length]);

  if (colCount === 0) {
    return (
      <div className="empty-card">
        <p className="empty-card__title">（空表格）</p>
        <p className="empty-card__desc">点击右上角「切换到编辑模式」添加表头和数据行。</p>
      </div>
    );
  }

  return (
    <div className={`table-card${hasRightShadow ? ' has-right-shadow' : ''}`}>
      <div
        ref={scrollRef}
        className="table-scroll"
        onScroll={updateShadow}
      >
        <table className={`data-table${kind === 'plan' ? ' data-table--plan' : ''}`}>
          <thead>
            <tr>
              {Array.from({ length: colCount }, (_, ci) => (
                <th key={ci} scope="col">
                  {cols[ci] || `列${ci + 1}`}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={colCount} className="data-table__empty">
                  还没有数据行，可点击右上角「切换到编辑模式」追加。
                </td>
              </tr>
            ) : (
              rows.map((row, ri) => (
                <tr key={ri}>
                  {Array.from({ length: colCount }, (_, ci) => {
                    const cell = row[ci] ?? '';
                    if (kind === 'plan' && ci === 0) {
                      const trimmed = cell.trim();
                      const badgeCls = PLAN_STATUS_CLASS[trimmed];
                      return (
                        <td key={ci} className="data-table__status-cell">
                          {trimmed ? (
                            <span className={`plan-badge ${badgeCls || 'plan-badge--other'}`}>
                              {trimmed}
                            </span>
                          ) : (
                            <span className="cell-placeholder">—</span>
                          )}
                        </td>
                      );
                    }
                    return (
                      <td key={ci}>
                        {cell !== '' ? cell : <span className="cell-placeholder">—</span>}
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <div className="table-card__footer">
        <span>共 {rows.length} 行 · {colCount} 列</span>
        {hasRightShadow && <span className="table-card__scroll-hint">← 左右滑动查看全部列 →</span>}
      </div>
    </div>
  );
}
