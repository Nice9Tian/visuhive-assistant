import { useMemo } from 'react';
import { renderMarkdownSafe, type DocPayload } from '@visuhive/assistant';

interface MarkdownViewerProps {
  payload: DocPayload;
  emptyTitle?: string;
  emptyDesc?: string;
}

export function MarkdownViewer({
  payload,
  emptyTitle = '（空文档）',
  emptyDesc = '点击右上角「切换到编辑模式」开始编写 Markdown 或公式。',
}: MarkdownViewerProps) {
  const rawText = typeof payload?.text === 'string' ? payload.text : '';
  const html = useMemo(() => {
    if (!rawText.trim()) return '';
    return renderMarkdownSafe(rawText);
  }, [rawText]);

  if (!rawText.trim()) {
    return (
      <div className="empty-card">
        <p className="empty-card__title">{emptyTitle}</p>
        <p className="empty-card__desc">{emptyDesc}</p>
      </div>
    );
  }

  return (
    <article
      className="markdown-card markdown-body"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
