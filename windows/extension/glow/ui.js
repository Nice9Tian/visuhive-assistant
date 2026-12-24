import { call, on, connectionState } from '/api.js';
import { toast } from '/ui.js';
import { onApply } from '/layout.js';
import { ActivityStore } from './activity.js';
import { createResourceGlow } from './resource_view.js';

let dialog, settings = { enabled: true, excludedPages: [], excludedTools: [] };
let pageCatalog = [], toolCatalog = [];
let refreshVisual = () => {};

const labelFor = id => id === 'external-mcp' ? '外部 MCP' : id === 'external-cli' ? '外部 CLI' : id.startsWith('ai-chat:') ? `AI · ${id.slice(8, 14)}` : id;

export function init() {
  dialog = document.querySelector('#glow-dialog');
  const store = new ActivityStore();
  const layers = new Map();
  const buffers = new Set();
  let frame = null, fadeTimer, syncEpoch = 0, syncing = false;
  let preferencesRevision = 0;
  let connected = connectionState().connected;
  const resources = createResourceGlow(() => settings, schedule);
  let initialSettings = call('glow_settings_get').then(value => {
    if (!preferencesRevision) settings = value;
    schedule();
  }).catch(error => toast(`流光设置读取失败：${error.message}`));

  function visible(el) {
    const rect = el.getBoundingClientRect();
    return !document.hidden && !el.hidden && rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth;
  }
  function render() {
    frame = null;
    resources.render();
    clearTimeout(fadeTimer);
    const pages = store.pages(settings);
    for (const [id, value] of layers) {
      if (!pages.has(id) || !value.parent.isConnected) { value.layer.remove(); layers.delete(id); }
    }
    for (const [id, state] of pages) {
      const parent = document.querySelector(`[data-widget-id="${CSS.escape(id)}"]`);
      if (!parent) continue;
      let view = layers.get(id);
      if (!view) {
        const layer = document.createElement('div');
        layer.className = 'glow-layer';
        layer.setAttribute('role', 'img');
        for (const type of ['read', 'write', 'use']) {
          const edge = document.createElement('div'); edge.className = `glow-edge glow-${type}`; layer.append(edge);
        }
        const badge = document.createElement('div'); badge.className = 'glow-badge';
        const avatar = document.createElement('span'); avatar.className = 'glow-avatar';
        const label = document.createElement('span'); label.className = 'glow-label';
        badge.append(avatar, label); layer.append(badge); parent.append(layer);
        view = { parent, layer, badge, avatar, label }; layers.set(id, view);
      }
      const names = [...state.agents].map(labelFor);
      const identity = names.slice(0, 2).join(' · ') + (names.length > 2 ? ` +${names.length - 2}` : '');
      const action = state.uncertain ? '状态待确认' : (state.completed ? '已' : '') + [state.read && '读取', state.write && '写入', state.use && '操作'].filter(Boolean).join('＋');
      for (const type of ['read', 'write', 'use', 'uncertain']) view.layer.dataset[type] = String(state[type]);
      view.layer.dataset.visible = String(visible(parent));
      const full = `${identity} · ${action}`;
      if (view.label.textContent !== full) view.label.textContent = full;
      view.avatar.textContent = state.uncertain ? '?' : names.length > 1 ? String(names.length) : names[0]?.startsWith('AI') ? 'AI' : [...(names[0] || '?')][0].toUpperCase();
      view.layer.setAttribute('aria-label', `${full}；${[...state.tools].join('、')}`);
      view.badge.style.cssText = '';
      if (parent.classList.contains('folded')) {
        const heading = parent.querySelector('.table-head h2');
        const bounds = parent.getBoundingClientRect();
        if (heading) {
          const range = document.createRange(); range.selectNodeContents(heading);
          const textBounds = range.getBoundingClientRect();
          const firstControl = [...parent.querySelectorAll('.table-head button')].map(el => el.getBoundingClientRect()).filter(rect => rect.width > 0).sort((a, b) => a.left - b.left)[0];
          const left = Math.max(12, textBounds.right - bounds.left + 7);
          const room = (firstControl?.left ?? bounds.right - 32) - bounds.left - left - 7;
          if (room >= 24) Object.assign(view.badge.style, { left: `${left}px`, right: 'auto', top: `${Math.max(2, textBounds.top - bounds.top)}px`, bottom: 'auto', maxWidth: `${room}px` });
          else view.badge.style.display = 'none';
        } else view.badge.style.display = 'none';
      }
    }
    if (store.recent.size) fadeTimer = setTimeout(schedule, 100);
  }
  function schedule() { if (frame === null) frame = requestAnimationFrame(render); }
  refreshVisual = schedule;
  onApply(schedule);

  async function synchronize() {
    const own = ++syncEpoch;
    syncing = true;
    const replay = [];
    buffers.add(replay);
    try {
      const operations = await call('mcp_active_operations');
      if (own !== syncEpoch) return;
      if (!Array.isArray(operations)) throw new Error('宿主活动快照格式无效');
      store.reconcile(operations, replay);
      if (!connected) store.disconnected();
    } catch {
      if (own === syncEpoch) store.disconnected();
    } finally {
      buffers.delete(replay);
      if (own === syncEpoch) syncing = false;
      schedule();
    }
  }
  // Agent 经 MCP 改了设置：按后台存下的那份显示
  on('glow_settings', value => { preferencesRevision++; settings = value; schedule(); });
  on('mcp_activity', event => {
    for (const replay of buffers) replay.push(event);
    store.event(event); schedule();
  });
  on('api_connection', event => {
    connected = event.connected;
    if (connected) synchronize();
    else { syncEpoch++; syncing = false; store.disconnected(); schedule(); }
  });
  window.addEventListener('winauto-host-snapshot', event => {
    pageCatalog = event.detail.pages || [];
    schedule();
  });
  window.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule);
  document.addEventListener('visibilitychange', () => { schedule(); if (!document.hidden && connected) synchronize(); });
  // A low-frequency authoritative reconciliation repairs lost end events even
  // when the transport stayed open. It never fabricates an end by elapsed time.
  setInterval(() => { if (connected && !syncing && !document.hidden) synchronize(); }, 5000);
  synchronize();

  dialog.querySelector('#glow-save').addEventListener('click', async () => {
    const button = dialog.querySelector('#glow-save');
    const status = dialog.querySelector('.glow-setting-status');
    const excluded = (selector, existing) => {
      const values = new Set(existing);
      for (const input of dialog.querySelectorAll(`${selector} input`)) {
        if (input.checked) values.delete(input.value); else values.add(input.value);
      }
      return [...values];
    };
    const next = { enabled: dialog.querySelector('#glow-enabled').checked,
      excludedPages: excluded('#glow-pages', settings.excludedPages), excludedTools: excluded('#glow-tools', settings.excludedTools) };
    button.disabled = true;
    preferencesRevision++;
    try { settings = await call('glow_settings_set', next); schedule(); dialog.close(); }
    catch (error) { status.textContent = `设置未保存：${error.message}`; }
    finally { button.disabled = false; }
  });
  // Opening waits for preferences to avoid overwriting a saved exclusion list.
  dialog._glowReady = initialSettings;
}

function choices(container, list, excluded) {
  container.replaceChildren();
  for (const item of list) {
    const label = document.createElement('label'); label.className = 'glow-choice';
    const input = document.createElement('input'); input.type = 'checkbox'; input.value = item.id; input.checked = !excluded.includes(item.id);
    const name = document.createElement('span'); name.textContent = item.label;
    label.append(input, name); container.append(label);
  }
  if (!list.length) container.textContent = '当前没有可选项';
}

export async function open() {
  await dialog._glowReady;
  const status = dialog.querySelector('.glow-setting-status');
  status.textContent = '正在读取分页与工具…';
  dialog.querySelector('#glow-enabled').checked = settings.enabled;
  dialog.showModal();
  try {
    const [catalog, snapshot] = await Promise.all([call('host_catalog'), call('host_snapshot')]);
    pageCatalog = snapshot.pages || pageCatalog;
    toolCatalog = catalog.mcp || [];
    // Native chat generation uses the same host lifecycle but is not an MCP tool.
    if (!toolCatalog.some(tool => tool.name === 'ai_chat_stream')) toolCatalog.push({ name: 'ai_chat_stream', description: 'AI 对话生成' });
    choices(dialog.querySelector('#glow-pages'), pageCatalog.map(page => ({ id: page.id, label: page.label || page.id })), settings.excludedPages);
    choices(dialog.querySelector('#glow-tools'), toolCatalog.map(tool => ({ id: tool.name, label: `${tool.description || tool.name} · ${tool.name}` })), settings.excludedTools);
    status.textContent = '';
  } catch (error) { status.textContent = `目录暂时不可用：${error.message}`; }
  refreshVisual();
}
