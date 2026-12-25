import type { ActiveTab } from '../types.ts';

interface BottomNavProps {
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  hasDirtyDraft: boolean;
}

export function BottomNav({ activeTab, onSelectTab, hasDirtyDraft }: BottomNavProps) {
  return (
    <nav className="bottom-nav" aria-label="主导航">
      <button
        type="button"
        className={`bottom-nav__btn${activeTab === 'list' ? ' is-active' : ''}`}
        aria-current={activeTab === 'list' ? 'page' : undefined}
        onClick={() => onSelectTab('list')}
      >
        <svg className="bottom-nav__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <line x1="8" y1="6" x2="20" y2="6" />
          <line x1="8" y1="12" x2="20" y2="12" />
          <line x1="8" y1="18" x2="20" y2="18" />
          <circle cx="4" cy="6" r="1.25" fill="currentColor" stroke="none" />
          <circle cx="4" cy="12" r="1.25" fill="currentColor" stroke="none" />
          <circle cx="4" cy="18" r="1.25" fill="currentColor" stroke="none" />
        </svg>
        <span className="bottom-nav__label">列表</span>
      </button>

      <button
        type="button"
        className={`bottom-nav__btn${activeTab === 'view' ? ' is-active' : ''}`}
        aria-current={activeTab === 'view' ? 'page' : undefined}
        onClick={() => onSelectTab('view')}
      >
        <span className="bottom-nav__icon-wrap">
          <svg className="bottom-nav__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
            <line x1="8" y1="13" x2="16" y2="13" />
            <line x1="8" y1="17" x2="13" y2="17" />
          </svg>
          {hasDirtyDraft && <span className="bottom-nav__dot" aria-label="有未保存改动" />}
        </span>
        <span className="bottom-nav__label">查看</span>
      </button>

      <button
        type="button"
        className={`bottom-nav__btn${activeTab === 'assistant' ? ' is-active' : ''}`}
        aria-current={activeTab === 'assistant' ? 'page' : undefined}
        onClick={() => onSelectTab('assistant')}
      >
        <svg className="bottom-nav__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M21 12a8 8 0 0 1-8 8H7l-4 2 1.5-4.5A8 8 0 1 1 21 12z" />
          <path d="M12 8.2l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2z" fill="currentColor" stroke="none" />
        </svg>
        <span className="bottom-nav__label">Assistant</span>
      </button>
    </nav>
  );
}
