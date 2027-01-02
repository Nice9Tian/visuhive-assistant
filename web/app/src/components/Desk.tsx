import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

const key = 'visuhive.desk.theme.v1';
const system = matchMedia('(prefers-color-scheme: dark)');
let choice: string | null = null;
try { choice = localStorage.getItem(key); } catch { /* Storage is optional. */ }
const listeners = new Set<() => void>();
function apply() {
  const theme = choice === 'light' || choice === 'dark' ? choice : system.matches ? 'dark' : 'light';
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#0f141d' : '#f4f7fb');
  listeners.forEach(fn => fn());
}
system.addEventListener('change', apply);
window.addEventListener('storage', event => {
  if (event.key === key) { choice = event.newValue; apply(); }
});
apply();
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function Icon({ name, className = '' }: { name: string; className?: string }) {
  return <svg className={`i ${className}`} aria-hidden="true"><use href={`#vh-${name}`} /></svg>;
}

export function DeskHeader({ children, settings, agentBar }: { children: ReactNode; settings?: ReactNode; agentBar?: ReactNode }) {
  const dark = useSyncExternalStore(subscribe, () => document.documentElement.dataset.theme === 'dark');
  const label = dark ? '切换到浅色模式' : '切换到深色模式';
  return <header className="desk-head">
    <div className="bar">
      <div className="brand">
        <svg className="logo" aria-hidden="true"><use href="#vh-logo" /></svg>
        <strong>VisuHive <span className="sub">AI Desk</span></strong>
        <h1>{settings ? '助手' : '空间'}</h1>
      </div>
      <button type="button" className="theme" aria-label={label} title={label} onClick={() => {
        choice = dark ? 'light' : 'dark';
        apply();
        try { localStorage.setItem(key, choice); } catch { /* Keep in memory. */ }
      }}><svg className="i" aria-hidden="true"><use href="#vh-sun"/><use href="#vh-moon"/></svg></button>
      {settings}
    </div>
    {agentBar && <div className="agent-bar">{agentBar}</div>}
    <div className="subbar">{children}</div>
  </header>;
}

export function ReaderHeader(props: {
  location: string; onBack: () => void; backLabel: string; children: ReactNode;
  wide?: boolean; busy?: boolean;
}) {
  return <DeskHeader><div className={`wrap readerTools${props.wide ? ' wide' : ''}`}>
    <button className="desk-back" disabled={props.busy} onClick={props.onBack} aria-label={props.backLabel} title={props.backLabel}>
      <Icon name="backIcon" />
    </button>
    <span className="ell location" title={props.location}>{props.location}</span>
    <div className="reader-actions">{props.children}</div>
  </div></DeskHeader>;
}

export function Menu({ label, icon = 'dots', className = 'more', children, trigger, disabled, id }: {
  label: string; icon?: string; className?: string; children: ReactNode; trigger?: ReactNode;
  disabled?: boolean; id?: string;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const close = () => { setOpen(false); anchor.current?.focus({ preventScroll: true }); };
  useLayoutEffect(() => {
    const panel = popup.current;
    if (!open || !panel || !anchor.current) return;
    const r = anchor.current.getBoundingClientRect();
    const above = r.top - 17, below = innerHeight - r.bottom - 17;
    const up = below < panel.offsetHeight && above > below;
    panel.style.maxHeight = `${Math.max(64, up ? above : below)}px`;
    panel.style.left = `${Math.max(10, Math.min(innerWidth - panel.offsetWidth - 10, r.left > innerWidth / 2 ? r.right - panel.offsetWidth : r.left))}px`;
    panel.style.top = `${Math.max(10, up ? r.top - panel.offsetHeight - 7 : r.bottom + 7)}px`;
    panel.querySelector('button:not(:disabled)')?.scrollIntoView({ block: 'nearest' });
    panel.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && (popup.current?.contains(event.target) || anchor.current?.contains(event.target))) return;
      setOpen(false);
    };
    const keydown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Tab') { close(); return; }
      if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
      e.preventDefault();
      const items = Array.from(popup.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []);
      const index = items.findIndex(el => el === document.activeElement);
      items[(index + items.length + (e.key === 'ArrowDown' ? 1 : -1)) % items.length]?.focus();
    };
    const checkAnchor = () => {
      const el = anchor.current;
      if (!el) return;
      const box = el.getBoundingClientRect();
      const rect = el.closest('#library,.assistant-timeline')?.getBoundingClientRect();
      if (rect && (box.bottom < rect.top || box.top > rect.bottom)) setOpen(false);
    };
    window.addEventListener('scroll', checkAnchor, true);
    window.addEventListener('click', dismiss, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('popstate', dismiss);
    window.addEventListener('keydown', keydown);
    return () => {
      window.removeEventListener('scroll', checkAnchor, true);
      window.removeEventListener('click', dismiss, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('popstate', dismiss);
      window.removeEventListener('keydown', keydown);
    };
  }, [open]);
  return <>
    <button type="button" id={id} ref={anchor} className={className} aria-expanded={open} aria-label={label}
      title={label} disabled={disabled} onClick={() => setOpen(v => !v)}>
      <Icon name={icon}/>{trigger}
    </button>
    {open && createPortal(<div role="group" className="desk-menu" ref={popup} aria-label={label}
      onClick={event => { if ((event.target as HTMLElement).closest('button')) close(); }}>
      {children}
    </div>, document.body)}
  </>;
}

export function Action({ icon, children, onClick, selected, tone = '', disabled, hint, pressed, testId }: {
  icon?: string; children: ReactNode; onClick: () => void; selected?: boolean; tone?: string;
  disabled?: boolean; hint?: string; pressed?: boolean; testId?: string;
}) {
  return <button type="button" className={`item ${tone}${selected ? ' current' : ''}`} data-testid={testId}
    onClick={onClick} disabled={disabled} aria-pressed={pressed ?? selected}>
    {icon && <Icon name={icon}/>}
    <span><span>{children}</span>{hint && <small>{hint}</small>}</span>
    {selected && <span className="end"><Icon name="check"/></span>}
    {pressed !== undefined && <span className={`toggle${pressed ? ' yes' : ''}`} />}
  </button>;
}
