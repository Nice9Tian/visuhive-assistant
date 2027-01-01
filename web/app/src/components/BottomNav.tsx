import type { ActiveTab } from '../types.ts';
import { Icon } from './Desk.tsx';

interface BottomNavProps {
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  hasDirtyDraft: boolean;
}

export function BottomNav({ activeTab, onSelectTab, hasDirtyDraft }: BottomNavProps) {
  const chat = activeTab === 'assistant';
  return <nav id="nav" className="desk-nav" aria-label="主导航">
    <button aria-current={chat ? undefined : 'page'} onClick={() => onSelectTab('list')}>
      <Icon name="spaces"/>空间{hasDirtyDraft && <span aria-label="有未保存改动">•</span>}
    </button>
    <button aria-current={chat ? 'page' : undefined} onClick={() => onSelectTab('assistant')}>
      <Icon name="ask"/>助手
    </button>
  </nav>;
}
