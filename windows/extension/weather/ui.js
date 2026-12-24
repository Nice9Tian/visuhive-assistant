import { call, on } from "/api.js";
import { setVisible } from "/layout.js";

const icons = {
  sun: '<circle class="weather-sun" cx="40" cy="40" r="16"/><path class="weather-sun" d="M40 10v6m0 48v6M10 40h6m48 0h6M19 19l5 5m32 32 5 5M19 61l5-5m32-32 5-5"/>',
  moon: '<path d="M51 13a28 28 0 1 0 16 43A29 29 0 0 1 51 13Z"/>',
  cloud: '<path d="M23 56h34a13 13 0 0 0 1-26 20 20 0 0 0-38 7 10 10 0 0 0 3 19Z"/>',
  rain: '<path d="M22 47h37a11 11 0 0 0-3-22 18 18 0 0 0-34 7 8 8 0 0 0 0 15ZM26 56l-4 9m20-9-4 9m20-9-4 9"/>',
  snow: '<path d="M40 12v56M16 26l48 28M16 54l48-28M33 18l7 7 7-7M33 62l7-7 7 7M17 35l10-3-2-10M55 58l-2-10 10-3M17 45l10 3-2 10M55 22l-2 10 10 3"/>',
  storm: '<path d="M21 45h38a12 12 0 0 0-3-24 18 18 0 0 0-33 10 8 8 0 0 0-2 14Z"/><path class="weather-sun" d="m42 48-9 14h10l-5 12 16-19H43l5-7"/>',
  fog: '<path d="M23 40h34a10 10 0 0 0-2-20 17 17 0 0 0-32 9 6 6 0 0 0 0 11ZM15 51h50M22 60h36M30 69h20"/>',
  unknown: '<circle cx="40" cy="40" r="26"/><path d="M33 31c0-10 17-10 17 0 0 7-10 6-10 15m0 8v1"/>',
};

export function init() {
  const panel = document.querySelector('.weather-panel');
  const dialog = document.querySelector('#weather-dialog');
  const query = dialog.querySelector('input');
  const form = dialog.querySelector('form');
  const results = dialog.querySelector('.weather-results');
  const searchStatus = dialog.querySelector('.weather-search-status');
  const status = panel.querySelector('.weather-status');
  const refreshButton = panel.querySelector('[data-weather-refresh]');
  const text = (selector, value) => { panel.querySelector(selector).textContent = value; };
  const number = value => typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : '—';
  let current = null, revision = 0, searchRevision = 0, onScreen = true, loading = false, lastRequest = 0;
  let refreshTimer;
  // 数据抓来满 9 分钟就更新（后台缓存也是 9 分钟过期），每分钟检查一次，所以大约每 10 分钟一次；
  // 超过 15 分钟还没更新成功才标「已过期」，正常的更新间隙里不会闪出过期提示
  const REFRESH_AFTER_S = 540, STALE_AFTER_S = 900, RETRY_MS = 60000;

  function render(result) {
    current = result;
    const { location, data, error } = result;
    const age = data ? Date.now() / 1000 - data.observed_at : 0;
    const stale = !!data && (result.stale || age > 7200 || age < -1800 || Date.now() / 1000 - data.fetched_at > STALE_AFTER_S);
    panel.dataset.stale = String(stale);
    text('.weather-location', location?.name || '天气');
    text('.weather-region', [location?.region, location?.country].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(' · '));
    panel.querySelector('.weather-content').hidden = !data;
    panel.querySelector('.weather-empty').hidden = !!location;
    refreshButton.disabled = !location || loading;
    status.textContent = error || (stale ? '数据已过期，等待更新' : location && !data ? '暂时没有天气数据，点击刷新重试' : '');
    if (!data) return;
    panel.querySelector('.weather-icon').innerHTML = icons[data.icon] || icons.unknown;
    text('.weather-temperature', number(data.temperature));
    text('.weather-condition', `${data.condition} · 体感 ${number(data.apparent)}°`);
    text('.weather-range', `最高 ${number(data.high)}° / 最低 ${number(data.low)}°`);
    text('.weather-rain', `降水概率 ${number(data.rain_probability)}%`);
    text('.weather-wind', `风速 ${number(data.wind)} km/h`);
    panel.querySelector('.weather-clothes').hidden = stale;
    panel.querySelector('.weather-outdated').hidden = !stale;
    text('.weather-clothing-now', data.clothing_now || '暂无建议');
    text('.weather-clothing-day', `白天 ${data.clothing_day || '暂无依据'} · 低温时 ${data.clothing_cool || '暂无依据'}`);
    text('.weather-notes', (data.notes || []).join('；'));
    const local = new Date((data.observed_at + data.utc_offset_seconds) * 1000);
    const stamp = `${local.getUTCMonth() + 1}月${local.getUTCDate()}日 ${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')}`;
    text('.weather-updated', `${stale ? '上次天气' : '天气时刻'} ${stamp} · ${data.timezone || '地点当地时间'}`);
  }

  async function refresh(force = false) {
    const own = ++revision;
    loading = true;
    refreshButton.disabled = true;
    status.textContent = current?.data ? '正在更新天气…' : '正在获取天气…';
    lastRequest = Date.now();
    try {
      const result = await call('weather_get', { force });
      if (own === revision) { loading = false; render(result); }
    } catch (error) {
      if (own === revision) {
        loading = false;
        render({ ...(current || { location: null, data: null }), stale: true, error: `天气更新失败：${error.message}` });
      }
    } finally {
      if (own === revision) refreshButton.disabled = !current?.location;
    }
  }
  for (const button of panel.querySelectorAll('[data-weather-settings]')) button.addEventListener('click', () => {
    if (!dialog.open) dialog.showModal();
    query.focus();
  });
  refreshButton.addEventListener('click', () => refresh(true));
  panel.querySelector('[data-weather-remove]').addEventListener('click', () => setVisible(panel.dataset.widgetId, false));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const own = ++searchRevision;
    const button = form.querySelector('button');
    button.disabled = true;
    results.replaceChildren();
    searchStatus.textContent = '正在搜索城市…';
    try {
      const list = await call('weather_search', { query: query.value.trim() });
      if (own !== searchRevision) return;
      searchStatus.textContent = list.length ? '选择城市与地区' : '没有找到城市，试试当地名称或英文名称。';
      for (const location of list) {
        const choice = document.createElement('button');
        choice.type = 'button';
        const name = document.createElement('span'); name.textContent = location.name;
        const region = document.createElement('small'); region.textContent = [location.region, location.country].filter(Boolean).join(' · ');
        choice.append(name, region);
        choice.addEventListener('click', async () => {
          revision++; // Ignore old location requests, including one still in flight.
          for (const b of results.querySelectorAll('button')) b.disabled = true;
          form.querySelector('button').disabled = true;
          searchStatus.textContent = '正在保存地点…';
          try {
            const saved = await call('weather_location_set', { location_id: location.id });
            loading = false;
            render({ location: saved.location, data: null, stale: false, error: null });
            dialog.close();
            searchStatus.textContent = '';
            await refresh(true);
          } catch (error) {
            searchStatus.textContent = error.message;
            loading = false;
            if (current) render(current);
          } finally {
            for (const b of results.querySelectorAll('button')) b.disabled = false;
            form.querySelector('button').disabled = false;
          }
        });
        results.append(choice);
      }
    } catch (error) { if (own === searchRevision) searchStatus.textContent = error.message; }
    finally { button.disabled = false; }
  });
  // 每 10 分钟自动更新一次，不管面板看不看得见（钉在桌面被别的窗口挡住、滚出视口时也要是新的）；
  // 看不见时只取数不重绘，看得见时每分钟重绘一次，让「几分钟前」之类的相对时间跟着走
  function tick() {
    clearTimeout(refreshTimer);
    if (!panel.isConnected) return;
    const fetchedAt = current?.data?.fetched_at;
    const due = !current?.location ? false : typeof fetchedAt !== 'number' || Date.now() / 1000 - fetchedAt >= REFRESH_AFTER_S;
    // 按数据本身的年龄算，而不是按上次请求：启动时拿到的是几分钟前的缓存，要在它过期时就更新
    if (!loading && due && Date.now() - lastRequest >= RETRY_MS) refresh();
    else if (!loading && current && !panel.hidden && !document.hidden && onScreen) render(current);
    refreshTimer = setTimeout(tick, 60000);
  }
  // Agent / 计划任务经 MCP 换了地点或刷新：直接显示后台给的结果，作废还在路上的旧请求
  on('weather_location', (result) => {
    revision++;
    loading = false;
    lastRequest = Date.now();
    render(result);
    refreshButton.disabled = !current?.location;
  });
  new IntersectionObserver(([entry]) => { onScreen = entry.isIntersecting; tick(); }).observe(panel);
  new MutationObserver(tick).observe(panel, { attributes: true, attributeFilter: ['hidden'] });
  document.addEventListener('visibilitychange', tick);
  refresh();
  tick();
}
