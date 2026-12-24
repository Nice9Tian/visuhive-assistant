// YouTube Music 的折叠态呈现组件（WebView 子插件的 presenter）。
// WebView 核心按适配器 id 动态 import 本文件并调用 mount()；页面状态和适配器上报都由核心转进来，
// 本组件不直接监听壳的事件，也不认网址：是不是 YouTube Music 由壳按 plugin.ini 的精确 host 判定。
export function createMusicMini({ host, pageId, adapter, send, onError = () => {}, now = Date.now }) {
  if (!host || !pageId || !adapter || typeof send !== 'function') throw new TypeError('Music mini requires host, pageId, adapter and transport');
  const root = document.createElement('div');
  root.className = 'music-mini';
  root.hidden = true;
  root.dataset.widgetFoldContent = '';
  root.innerHTML = `<div class="music-track"><div class="music-cover"><span aria-hidden="true">♪</span><img alt="" hidden></div><div class="music-meta"><div class="music-title">没有在放</div><div class="music-artist">展开分页，选择一首歌</div></div></div>
    <div class="music-transport"><button type="button" data-action="previous" aria-label="上一首"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h2v14H5zm14 0v14L8 12z"/></svg></button><button type="button" data-action="toggle" aria-label="播放"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg></button><button type="button" data-action="next" aria-label="下一首"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M17 5h2v14h-2zM5 5v14l11-7z"/></svg></button></div>
    <div class="music-volume"><button type="button" data-action="mute" aria-label="静音">♪</button><input type="range" min="0" max="100" step="1" aria-label="音量"><output aria-label="当前音量">—</output></div><div class="music-status" role="status"></div>`;
  host.append(root);
  const q = selector => root.querySelector(selector);
  const art = q('img'), title = q('.music-title'), artist = q('.music-artist');
  const toggle = q('[data-action="toggle"]'), mute = q('[data-action="mute"]');
  const slider = q('input'), output = q('output'), status = q('.music-status');
  let active = false, disposed = false, sampleAt = null, confirmed = null, epoch = 0, volumeSequence = 0, rememberedVolume = 50;
  let failedArtwork = null;
  // 网页还没加载过（一次状态都没收到，比如分页一直折叠、网页从没建过）：播放 / 上一首 / 下一首照样能点，
  // 点了由核心在后台把网页建出来再执行；waking 表示正在后台加载
  let waking = false;
  const unloaded = () => sampleAt === null;
  const validVolume = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
  const fresh = () => sampleAt !== null && now() - sampleAt < 6000;
  function render() {
    const ready = active && fresh() && typeof confirmed?.playing === 'boolean';
    const wakeable = active && unloaded() && !waking;
    for (const button of root.querySelectorAll('.music-transport button')) button.disabled = !(ready || wakeable);
    slider.disabled = !ready || !validVolume(confirmed?.volume);
    mute.disabled = slider.disabled;
    const playing = ready && confirmed.playing;
    toggle.setAttribute('aria-label', wakeable ? '播放（在后台加载网页）' : !ready ? '播放状态待确认' : playing ? '暂停' : '播放');
    toggle.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${playing ? 'M6 5h4v14H6zm8 0h4v14h-4z' : 'M8 5v14l11-7z'}"/></svg>`;
    status.textContent = !active || ready ? ''
      : waking ? '正在后台加载网页…'
      : unloaded() ? '点播放会在后台加载网页' : '播放器状态已过期，请展开查看';
    if (validVolume(confirmed?.volume)) {
      slider.value = String(Math.round(confirmed.volume));
      output.value = `${Math.round(confirmed.volume)}%`;
      mute.setAttribute('aria-label', confirmed.volume === 0 ? '取消静音' : '静音');
      mute.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9h4l5-4v14l-5-4H3z"/><path d="${confirmed.volume === 0 ? 'm16 9 5 6m0-6-5 6' : 'M16 8a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14'}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`;
    } else output.value = '—';
  }
  function reset() {
    epoch++; volumeSequence++; sampleAt = null; confirmed = null; rememberedVolume = 50;
    failedArtwork = null; art.hidden = true; art.removeAttribute('src');
    title.textContent = '没有在放'; title.title = '';
    artist.textContent = '展开分页，选择一首歌'; render();
  }
  async function command(action, args) {
    if (disposed || !active) return;
    if (unloaded()) {
      // 网页还没加载：只接受播放 / 切歌，状态未知时「切换」按「播放」发（放着的不会被暂停）
      if (waking || !['toggle', 'previous', 'next'].includes(action)) return;
      waking = true; render();
      try { await send(action === 'toggle' ? 'play' : action, {}); }
      catch (error) { if (!disposed) onError(String(error?.message || error)); }
      finally { waking = false; if (!disposed) render(); }
      return;
    }
    if (!fresh() || typeof confirmed?.playing !== 'boolean') return;
    const requestEpoch = epoch;
    try { await send(action, args || {}); }
    catch (error) { if (!disposed && requestEpoch === epoch) onError(String(error?.message || error)); }
  }
  for (const button of root.querySelectorAll('[data-action]')) button.addEventListener('click', () => {
    const action = button.dataset.action;
    if (action === 'mute') command('set_volume', { volume: confirmed?.volume === 0 ? rememberedVolume : 0 });
    else command(action);
  });
  slider.addEventListener('input', async () => {
    const sequence = ++volumeSequence;
    await command('set_volume', { volume: Number(slider.value) });
    if (!disposed && sequence === volumeSequence) render();
  });
  art.addEventListener('error', () => { failedArtwork = art.getAttribute('src'); art.hidden = true; });
  const timer = setInterval(render, 1000);
  render();
  return {
    element: root,
    /** 核心转来的页面状态 {pageId, url, adapter, phase}：adapter 等于本组件的适配器 id 才显示 */
    setPageState(state) {
      if (disposed || state?.pageId !== pageId) return;
      const next = state.adapter === adapter;
      if (next !== active || state.phase === 'started') reset();
      active = next; root.hidden = !active;
      host.classList.toggle('has-music-mini', active); render();
    },
    /** 核心转来的适配器上报 {pageId, adapter, active, state}；active=false 表示清空 */
    update(payload) {
      if (disposed || !active || payload?.pageId !== pageId) return;
      if (payload.active === false) { reset(); return; }
      if (payload.adapter !== adapter) return;
      const state = payload.state || {};
      confirmed = { ...state }; sampleAt = now();
      if (validVolume(state.volume) && state.volume > 0) rememberedVolume = state.volume;
      title.textContent = typeof state.title === 'string' && state.title ? state.title : '没有在放';
      title.title = title.textContent;
      artist.textContent = state.title ? (typeof state.artist === 'string' ? state.artist : '') : '展开分页，选择一首歌';
      const artwork = typeof state.artwork === 'string' ? state.artwork : '';
      if (artwork) { if (art.getAttribute('src') !== artwork) art.src = artwork; art.hidden = artwork === failedArtwork; }
      else { art.hidden = true; art.removeAttribute('src'); }
      render();
    },
    dispose() { disposed = true; epoch++; clearInterval(timer); root.remove(); host.classList.remove('has-music-mini'); },
  };
}

/** presenter 入口（WebView 子插件契约）：mount({host, pageId, adapter, send(action, args), onError}) */
export function mount(context) {
  return createMusicMini(context);
}
