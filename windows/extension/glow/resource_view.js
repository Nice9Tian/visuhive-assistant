import { describeResources, describeWebAudio } from './resources.js';

export function createResourceGlow(getSettings, schedule) {
  const views = new Map();
  let bindings = new Map(), sampleRevision = 0;
  let pages = [], windows = [], samples = new Map(), sampledAt = 0, snapshotAt = 0, expiry;
  function expireLater() {
    clearTimeout(expiry);
    const next = Math.min(sampledAt + 4500, snapshotAt + 10000);
    if (next > Date.now()) expiry = setTimeout(schedule, next - Date.now() + 5);
  }
  window.addEventListener('winauto-host-snapshot', event => {
    pages = event.detail?.pages || [];
    windows = event.detail?.windows || [];
    snapshotAt = Date.now();
    const next = new Map();
    for (const page of pages) {
      const b = page.nativeWindow;
      if (!b || !windows.some(w => w.managed && w.pageId === page.id && w.hwnd === b.hwnd && w.pid === b.pid)) continue;
      const key = `${b.hwnd}:${b.pid}`;
      const previous = bindings.get(page.id);
      next.set(page.id, previous?.key === key ? previous : { key, after: sampleRevision, since: snapshotAt });
    }
    bindings = next;
    schedule();
  });
  window.addEventListener('winauto-process-telemetry', event => {
    const detail = event.detail;
    if (!Number.isFinite(detail?.sampledAtMs) || detail.sampledAtMs < sampledAt) return;
    sampledAt = detail.sampledAtMs;
    sampleRevision++;
    samples = new Map((detail.processes || []).map(sample => [sample.pid, sample]));
    schedule();
  });
  // WebView 分页的声音来自快照里的组件状态摘要 pages[].state.audio（宿主合并各组件的 state_changed），不读别的扩展的 DOM
  return {
    render() {
      const settings = getSettings(), keep = new Set();
      const fresh = Date.now() - sampledAt < 4500 && Date.now() - snapshotAt < 10000 && sampledAt <= Date.now() + 1000;
      if (settings.enabled) for (const page of pages) {
        if (settings.excludedPages.includes(page.id)) continue;
        const parent = document.querySelector(`[data-widget-id="${CSS.escape(page.id)}"]`);
        if (!parent) continue;
        const binding = page.nativeWindow;
        // Both ends must attest to the same live association. No exe/title guesses.
        const native = binding && windows.find(item => item.managed && item.pageId === page.id && item.hwnd === binding.hwnd && item.pid === binding.pid);
        const webAudio = !binding && page.state?.audio === 'playing';
        if (!native && !webAudio) continue;
        keep.add(page.id);
        let view = views.get(page.id);
        if (view && view.parent !== parent) { view.layer.remove(); views.delete(page.id); view = null; }
        if (!view) {
          const layer = document.createElement('div');
          layer.className = 'glow-resource'; layer.setAttribute('role', 'img');
          const memory = document.createElement('div'); memory.className = 'glow-resource-memory';
          const label = document.createElement('span'); label.className = 'glow-resource-label';
          layer.append(memory, label); parent.append(layer);
          view = { parent, layer, label }; views.set(page.id, view);
        }
        const bindingEpoch = bindings.get(page.id);
        const currentBindingSample = bindingEpoch && sampleRevision > bindingEpoch.after && sampledAt >= bindingEpoch.since;
        const state = webAudio ? describeWebAudio() : describeResources(currentBindingSample ? samples.get(binding.pid) : null, fresh);
        const rect = parent.getBoundingClientRect();
        view.layer.hidden = document.hidden || parent.hidden || rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth;
        view.layer.dataset.busy = String(state.busy);
        view.layer.dataset.playing = String(state.playing);
        view.layer.dataset.uncertain = String(state.uncertain);
        view.layer.style.setProperty('--resource-load', String(state.intensity));
        view.layer.style.setProperty('--resource-memory', String(state.memoryLevel));
        view.layer.setAttribute('aria-label', state.label);
        view.label.textContent = state.label;
        const head = parent.querySelector('.stick-head, .webview-head');
        const heading = head?.querySelector('h2');
        view.label.hidden = true;
        if (heading) {
          const range = document.createRange(); range.selectNodeContents(heading);
          const title = range.getBoundingClientRect();
          const controls = [...head.querySelectorAll('button')].map(el => el.getBoundingClientRect()).filter(r => r.width > 0);
          const right = controls.length ? Math.min(...controls.map(r => r.left)) : rect.right - 12;
          const left = title.right + 10, room = right - left - 8;
          if (room >= 48) {
            view.label.hidden = false;
            Object.assign(view.label.style, { left: `${left - rect.left}px`, top: `${title.top - rect.top}px`, maxWidth: `${room}px` });
          }
        }
      }
      for (const [id, view] of views) if (!keep.has(id)) { view.layer.remove(); views.delete(id); }
      expireLater();
    },
  };
}
