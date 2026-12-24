// 左侧任务栏：列出系统里真实可以钉住的窗口。上半是已经钉住的（按分页在长卷里的纵向位置排），
// 分隔线下是还没钉住的（按壳枚举的顺序）。窗口名单只读宿主快照 winauto-host-snapshot 的 windows[]，
// 钉住关系只读 /stick.js，不按标题、exe 猜。
//   - 点已钉住的：视口平滑滚到它的分页；点没钉住的：钉成分页再滚过去
//   - 右键：钉成分页 / 跳转到分页、发送到 Hub（没钉住的先钉住）、引用到 AI 对话（document 上的 winauto-chat-quote 事件，
//     接收方 preventDefault 表示收下了）
// 决策气泡也挂在这里，见 decisions.js。
import * as layout from '/layout.js';
import * as stick from '/stick.js';
import { toast } from '/ui.js';
import { call, on } from '/api.js';
import { createDecisionView } from './decisions.js';
import { connectDecisions } from './decision_connector.js';

const HOME_ID = 'stick:home';
const APP_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 8h18M6 6h.1m3 0h.1"/></svg>';
const exeName = exe => (exe || '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
const iconUrl = exe => `/stick/icon?exe=${encodeURIComponent(exe || '')}`;
const motion = () => matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';

/** 快照里没钉住的窗口能不能列出来：壳判定可钉住的，加上最小化了的（钉住时壳会先还原它） */
function pinnable(w) {
  if (!w || w.managed || !w.hwnd) return false;
  return !!w.attachable || !!(w.minimized && w.visible && !w.toolWindow && !w.owned && !w.cloaked && String(w.title || '').trim());
}

export function init() {
  const nav = document.querySelector('.viewport-nav');
  const list = nav.querySelector('.viewport-nav-list');
  const menu = document.querySelector('.viewport-window-menu');
  const tooltip = document.querySelector('#viewport-nav-tooltip');
  const status = document.querySelector('.viewport-nav-status');
  const buttons = new Map();   // item.key -> button
  const busy = new Set();      // 正在钉住的 item.key，防止连点钉出两块底板
  const separator = document.createElement('div');
  separator.className = 'viewport-nav-sep'; separator.setAttribute('role', 'separator');
  let items = [], windows = [], pendingId = null, activeId = null, frame = null;
  let tooltipButton = null, arrival = null, arrivalTimer, menuItem = null;

  const decisions = createDecisionView({
    host: document.body,
    navigate: id => layout.navigateTo(id, motion()),
    respond: value => decisionConnection.respond(value),
  });
  const decisionConnection = connectDecisions({ view: decisions, call, on, onError: error => toast(`待决策请求读取失败：${error.message}`) });

  // The host owns reserved space. Until that API exists, don't cover page content.
  if (typeof layout.setHostInsets !== 'function') {
    toast('左侧任务栏需要宿主的左侧留白接口，请更新宿主页面。');
    return;
  }
  layout.setHostInsets('navigation', { left: 54 });
  nav.hidden = false;

  function target(id) { return document.querySelector(`[data-widget-id="${CSS.escape(id)}"]`); }
  function hideTooltip() { tooltip.hidden = true; tooltipButton = null; }
  function showTooltip(button) {
    tooltipButton = button;
    tooltip.textContent = button.dataset.label;
    tooltip.hidden = false;
    const bounds = button.getBoundingClientRect();
    tooltip.style.left = `${nav.getBoundingClientRect().right + 9}px`;
    tooltip.style.top = `${Math.max(4, Math.min(bounds.top, innerHeight - tooltip.offsetHeight - 4))}px`;
  }
  function removeArrival() { clearTimeout(arrivalTimer); arrival?.remove(); arrival = null; }
  function indicate(id) {
    removeArrival();
    const el = target(id);
    if (!el || el.hidden) return;
    arrival = document.createElement('span'); arrival.className = 'viewport-arrival'; arrival.setAttribute('aria-hidden', 'true'); el.append(arrival);
    arrivalTimer = setTimeout(removeArrival, 1050);
  }
  function activate(id) {
    hideTooltip();
    removeArrival();
    pendingId = id;
    if (!layout.navigateTo(id, motion())) {
      pendingId = null;
      status.textContent = '该分页已隐藏或移除';
      update();
      return;
    }
    update();
  }
  /** 没钉住的先钉成分页；返回分页 id */
  async function ensurePage(item) {
    if (item.pageId) return item.pageId;
    if (busy.has(item.key)) return null;
    busy.add(item.key);
    try { return await stick.pinWindow(item.hwnd); }
    finally { busy.delete(item.key); rebuild(); }
  }
  async function open(item) {
    const pageId = await ensurePage(item);
    if (pageId) activate(pageId);
  }
  async function sendToHub(item) {
    const pageId = await ensurePage(item);
    if (!pageId) return;
    const label = layout.snapshot().find(page => page.id === pageId)?.label || item.label;
    document.dispatchEvent(new CustomEvent('winauto-hub-send-request', { detail: { id: pageId, label } }));
  }
  function quote(item) {
    const where = [`程序 ${exeName(item.exe) || '未知'}`];
    if (item.hwnd) where.push(`hwnd ${item.hwnd}`);
    where.push(item.pageId ? `分页 ${item.pageId}` : '还没钉住');
    const text = `窗口：${item.title || item.label}\n${where.join('，')}`;
    const event = new CustomEvent('winauto-chat-quote', { cancelable: true, detail: {
      text, window: { hwnd: item.hwnd || null, pageId: item.pageId || null, title: item.title || '', exe: item.exe || '' },
    } });
    if (document.dispatchEvent(event)) toast('没有可用的 AI 对话输入框：先打开 AI_chat 或 AI 记事本');
  }
  function attempt(work, what) {
    work().catch(error => toast(`${what}失败：${error?.message || error}`));
  }

  function hideMenu() { menu.hidden = true; menuItem = null; }
  function showMenu(item, x, y) {
    hideTooltip();
    menuItem = item;
    menu.querySelector('[data-menu-title]').textContent = item.title || item.label;
    menu.querySelector('[data-action="open"]').textContent = item.pageId ? '跳转到分页' : '钉成分页';
    menu.hidden = false;
    const r = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
    menu.querySelector('button')?.focus({ preventScroll: true });
  }
  menu.addEventListener('click', event => {
    const action = event.target.closest('button')?.dataset.action;
    const item = menuItem;
    hideMenu();
    if (!action || !item) return;
    if (action === 'open') attempt(() => open(item), item.pageId ? '跳转' : '钉住窗口');
    if (action === 'hub') attempt(() => sendToHub(item), '发送到 Hub');
    if (action === 'quote') quote(item);
  });
  menu.addEventListener('keydown', event => {
    const all = [...menu.querySelectorAll('button')];
    const current = all.indexOf(document.activeElement);
    if (event.key === 'Escape') { event.preventDefault(); const back = buttons.get(menuItem?.key); hideMenu(); back?.focus({ preventScroll: true }); }
    if (event.key === 'ArrowDown') { event.preventDefault(); all[(current + 1) % all.length]?.focus(); }
    if (event.key === 'ArrowUp') { event.preventDefault(); all[(current - 1 + all.length) % all.length]?.focus(); }
  });
  document.addEventListener('pointerdown', event => { if (!menu.hidden && !menu.contains(event.target)) hideMenu(); });
  window.addEventListener('blur', hideMenu);

  function update() {
    frame = null;
    let best = null;
    for (const item of items) {
      if (!item.pageId) continue;
      const el = target(item.pageId);
      if (!el || el.hidden) continue;
      const r = el.getBoundingClientRect();
      if (r.bottom <= 0 || r.top >= innerHeight) continue;
      const distance = Math.abs(Math.min(r.bottom, innerHeight) + Math.max(r.top, 0) - innerHeight);
      if (!best || distance < best.distance) best = { id: item.pageId, distance };
    }
    activeId = best?.id || null;
    for (const item of items) {
      const button = buttons.get(item.key);
      if (!button) continue;
      if (item.pageId && activeId === item.pageId) button.setAttribute('aria-current', 'location'); else button.removeAttribute('aria-current');
      button.dataset.pending = String(!!item.pageId && item.pageId === pendingId);
      button.setAttribute('aria-busy', String(busy.has(item.key)));
    }
    if (tooltipButton?.isConnected) showTooltip(tooltipButton);
  }
  function schedule() { if (frame === null) frame = requestAnimationFrame(update); }

  /** 钉住的（stick 状态机）+ 快照里没钉住、能钉的窗口；同一个句柄只出现一次 */
  function collect() {
    const pages = new Map(layout.snapshot().map(page => [page.id, page]));
    const live = new Map(windows.map(w => [w.hwnd, w]));
    const all = stick.pinnedWindows();
    const pinned = all
      .filter(p => p.pageId !== HOME_ID && pages.get(p.pageId)?.visible)
      .map(p => {
        const page = pages.get(p.pageId);
        const w = p.hwnd ? live.get(p.hwnd) : null;
        const state = p.released ? 'released' : p.dead ? 'offline' : 'pinned';
        return { key: p.pageId, pageId: p.pageId, hwnd: p.hwnd, exe: p.exe || w?.exe || '', label: page.label || p.label,
          title: w?.title || p.title || page.label || p.label, state, folded: !!page.folded, rect: page.rect };
      })
      .sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x || a.key.localeCompare(b.key));
    const taken = new Set(all.map(p => p.hwnd).filter(Boolean));
    const free = windows.filter(w => pinnable(w) && !taken.has(w.hwnd))
      .map(w => ({ key: `hwnd:${w.hwnd}`, pageId: null, hwnd: w.hwnd, exe: w.exe || '', label: exeName(w.exe) || w.title,
        title: String(w.title || '').trim(), state: 'free' }));
    return [...pinned, ...free];
  }
  const STATE_TEXT = { pinned: '已钉住', released: '已钉住 · 独立窗口', offline: '已钉住 · 程序没在运行', free: '没钉住 · 点一下钉成分页' };
  function makeButton(item) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'viewport-anchor';
    const icon = document.createElement('img');
    icon.alt = ''; icon.src = iconUrl(item.exe);
    icon.onerror = () => icon.replaceWith(document.createRange().createContextualFragment(APP_ICON));
    const mark = document.createElement('span'); mark.className = 'viewport-pin-mark'; mark.setAttribute('aria-hidden', 'true');
    button.append(icon, mark);
    button.addEventListener('click', () => {
      const current = items.find(entry => buttons.get(entry.key) === button);
      if (current) attempt(() => open(current), current.pageId ? '跳转' : '钉住窗口');
    });
    button.addEventListener('contextmenu', event => {
      const current = items.find(entry => buttons.get(entry.key) === button);
      if (!current) return;
      event.preventDefault();
      showMenu(current, event.clientX, event.clientY);
    });
    button.addEventListener('pointerenter', () => showTooltip(button));
    button.addEventListener('pointerleave', hideTooltip);
    button.addEventListener('focus', () => showTooltip(button));
    button.addEventListener('blur', hideTooltip);
    return button;
  }
  function rebuild() {
    items = collect();
    const keys = new Set(items.map(item => item.key));
    for (const [key, button] of buttons) if (!keys.has(key)) { button.remove(); buttons.delete(key); }
    if (pendingId && !items.some(item => item.pageId === pendingId)) pendingId = null;
    if (menuItem && !keys.has(menuItem.key)) hideMenu();
    const order = [];
    items.forEach((item, index) => {
      if (item.state === 'free' && index > 0 && items[index - 1].state !== 'free') order.push(separator);
      let button = buttons.get(item.key);
      if (!button) { button = makeButton(item); buttons.set(item.key, button); }
      button.dataset.pageId = item.pageId || '';
      button.dataset.hwnd = item.hwnd ? String(item.hwnd) : '';
      button.dataset.state = item.state;
      const name = item.state === 'free' ? item.title : item.label;
      button.dataset.label = `${name}${item.state !== 'free' && item.title && item.title !== name ? ` — ${item.title}` : ''} · ${STATE_TEXT[item.state]}${item.folded ? ' · 已折叠' : ''}`;
      button.setAttribute('aria-label', item.pageId ? `跳转到${item.label}` : `钉住${item.title}`);
      button.setAttribute('aria-describedby', 'viewport-nav-tooltip');
      order.push(button);
    });
    if (!order.includes(separator)) separator.remove();
    order.forEach((node, index) => { if (list.children[index] !== node) list.insertBefore(node, list.children[index] || null); });
    nav.querySelector('.viewport-nav-count').textContent = String(items.length);
    if (tooltipButton && !tooltipButton.isConnected) hideTooltip();
    schedule();
  }
  list.addEventListener('keydown', event => {
    const all = [...list.querySelectorAll('button')];
    const current = all.indexOf(document.activeElement);
    let next = null;
    if (event.key === 'ArrowDown') next = Math.min(all.length - 1, current + 1);
    if (event.key === 'ArrowUp') next = Math.max(0, current - 1);
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = all.length - 1;
    if (event.key === 'Escape') hideTooltip();
    if ((event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) && current >= 0) {
      event.preventDefault();
      const item = items.find(entry => buttons.get(entry.key) === all[current]);
      const r = all[current].getBoundingClientRect();
      if (item) showMenu(item, r.right + 6, r.top);
    }
    if (next !== null && all[next]) { event.preventDefault(); all[next].focus({ preventScroll: true }); all[next].scrollIntoView({ block: 'nearest' }); }
  });
  list.addEventListener('scroll', () => { hideTooltip(); hideMenu(); }, { passive: true });
  layout.onApply(rebuild);
  window.addEventListener('winauto-host-snapshot', event => {
    if (Array.isArray(event.detail?.windows)) windows = event.detail.windows;
    rebuild();
  });
  window.addEventListener('winauto-stick-ready', rebuild);
  window.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule);
  window.addEventListener('blur', hideTooltip);
  // All navigation sources receive the same target acknowledgement.
  document.addEventListener('winauto-navigation-start', event => {
    pendingId = event.detail.id;
    removeArrival();
    schedule();
  });
  document.addEventListener('winauto-navigation-end', event => {
    const { id, status: result } = event.detail || {};
    pendingId = null;
    if (result === 'completed') { indicate(id); status.textContent = `已到达${items.find(item => item.pageId === id)?.label || '目标分页'}`; }
    else removeArrival();
    schedule();
  });
  rebuild();
}
