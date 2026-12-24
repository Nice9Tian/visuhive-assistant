/** Nonmodal decisions. The caller supplies authoritative snapshots and response transport. */
export function createDecisionView({ host, navigate, respond }) {
  const root = document.createElement('aside');
  root.className = 'viewport-decisions';
  root.dataset.hostOverlay = '';
  root.setAttribute('aria-label', '待决策请求');
  root.hidden = true;
  const badge = document.createElement('button');
  badge.type = 'button'; badge.className = 'decision-badge';
  const panel = document.createElement('section');
  panel.className = 'decision-panel';
  const header = document.createElement('div'); header.className = 'decision-header';
  const heading = document.createElement('strong'); heading.textContent = '需要你的选择';
  const close = document.createElement('button'); close.type = 'button'; close.textContent = '收起';
  const list = document.createElement('div'); list.className = 'decision-list';
  const announcement = document.createElement('span');
  announcement.className = 'viewport-nav-status'; announcement.setAttribute('role', 'status');
  header.append(heading, close); panel.append(header, list); root.append(badge, panel, announcement); host.append(root);
  let expanded = true, disposed = false, returnFocus = null, available = true;
  const records = new Map();
  root.addEventListener('focusin', event => {
    if (event.relatedTarget instanceof HTMLElement && !root.contains(event.relatedTarget)) returnFocus = event.relatedTarget;
  });
  function fold(value, focusBadge = false) {
    expanded = value; panel.hidden = !value;
    badge.setAttribute('aria-expanded', String(value));
    if (focusBadge) badge.focus({ preventScroll: true });
  }
  badge.onclick = () => fold(!expanded);
  close.onclick = () => fold(false, true);
  root.addEventListener('keydown', event => {
    if (event.key === 'Escape' && expanded) { event.preventDefault(); fold(false, true); }
  });
  function totals() {
    root.hidden = records.size === 0;
    badge.textContent = String(records.size);
    badge.setAttribute('aria-label', `${records.size} 个待决策请求`);
    fold(expanded);
  }
  function make(request) {
    const el = document.createElement('article'); el.className = 'decision-card';
    const source = document.createElement('div'); source.className = 'decision-source';
    const prompt = document.createElement('p'); prompt.className = 'decision-prompt';
    const options = document.createElement('div'); options.className = 'decision-options';
    const jump = document.createElement('button'); jump.type = 'button'; jump.className = 'decision-jump'; jump.textContent = '跳转到分页';
    const status = document.createElement('p'); status.className = 'decision-status'; status.setAttribute('role', 'status');
    el.append(source, prompt, options, jump, status);
    const record = { request, el, source, prompt, options, jump, status, busy: false };
    jump.onclick = () => {
      if (!navigate(record.request.pageId)) status.textContent = '目标分页已隐藏或移除';
      else status.textContent = '';
    };
    return record;
  }
  function render(record) {
    const request = record.request;
    const focusedOption = record.options.contains(document.activeElement) ? document.activeElement.dataset.optionId : null;
    record.source.textContent = request.agentName || 'Agent';
    record.prompt.textContent = request.prompt;
    record.jump.hidden = !request.pageId;
    record.options.replaceChildren(...request.options.map(option => {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = option.label;
      button.dataset.optionId = option.id;
      button.disabled = record.busy || !available;
      button.onclick = async () => {
        if (!available || record.busy || records.get(request.requestId) !== record) return;
        record.busy = true;
        for (const child of record.options.children) child.disabled = true;
        record.status.textContent = '正在提交…';
        try {
          // Resolution is supplied through setRequests, never inferred from a click.
          await respond({ requestId: request.requestId, optionId: option.id });
          if (!disposed && records.get(request.requestId) === record) record.status.textContent = '已提交，等待确认';
        } catch (error) {
          if (disposed || records.get(request.requestId) !== record) return;
          record.busy = false;
          for (const child of record.options.children) child.disabled = !available;
          record.status.textContent = `未能提交：${error?.message || '请重试'}`;
        }
      };
      return button;
    }));
    if (focusedOption) {
      const replacement = [...record.options.children].find(button => button.dataset.optionId === focusedOption && !button.disabled);
      (replacement || badge).focus({ preventScroll: true });
    }
  }
  function setRequests(requests) {
    if (disposed || !Array.isArray(requests)) return;
    const accepted = new Map();
    for (const request of requests) {
      if (!request || typeof request.requestId !== 'string' || !request.requestId || accepted.has(request.requestId)) continue;
      if (request.status !== 'pending' || typeof request.prompt !== 'string' || !Array.isArray(request.options) || !request.options.length) continue;
      const ids = new Set();
      if (!request.options.every(o => o && typeof o.id === 'string' && o.id && typeof o.label === 'string' && o.label && !ids.has(o.id) && ids.add(o.id))) continue;
      accepted.set(request.requestId, structuredClone(request));
    }
    let added = 0;
    const restoreFocus = !accepted.size && root.contains(document.activeElement);
    for (const [id, record] of records) {
      if (!accepted.has(id)) {
        const hadFocus = record.el.contains(document.activeElement);
        record.el.remove(); records.delete(id);
        if (hadFocus && accepted.size) badge.focus({ preventScroll: true });
      }
    }
    for (const [id, request] of accepted) {
      let record = records.get(id);
      if (!record) { record = make(request); records.set(id, record); list.append(record.el); render(record); added++; }
      else if (JSON.stringify(record.request) !== JSON.stringify(request)) {
        record.request = request; render(record);
      }
    }
    totals();
    if (restoreFocus && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    if (added) announcement.textContent = `新增 ${added} 个待决策请求`;
  }
  totals();
  function setAvailable(value) {
    available = value === true;
    for (const record of records.values()) for (const button of record.options.children) button.disabled = record.busy || !available;
    heading.textContent = available ? '需要你的选择' : '正在确认请求状态…';
  }
  return { element: root, setRequests, setAvailable, dispose() { disposed = true; records.clear(); root.remove(); } };
}
