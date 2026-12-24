// YouTube Music 网页适配脚本：由壳包在「host 精确匹配才运行」的外壳里，作为 initialization script 注入。
// 外壳传进来的 `adapter` 是唯一的宿主通道：
//   adapter.report(state)  上报播放状态；壳按 plugin.ini 的字段白名单和大小上限校验，旧文档迟到的上报会被丢掉
//   adapter.handle(fn)     登记动作处理函数 fn(action, args)，动作名见 plugin.ini 的 [method.*]
//   adapter.onReport(fn)   宿主主动要一次状态（折叠时原生子页会隐藏，Chromium 可能节流定时器）
const bar = () => document.querySelector("ytmusic-player-bar");
const player = () => document.querySelector("#movie_player");
let last = "";

const volume = (video) => {
  const p = player();
  if (p?.getVolume) return p.isMuted?.() ? 0 : Math.round(p.getVolume());
  return video ? Math.round(video.muted ? 0 : video.volume * 100) : null;
};
const report = (force = false) => {
  const video = document.querySelector("video");
  const meta = navigator.mediaSession?.metadata;
  const title = meta?.title || bar()?.querySelector(".title")?.textContent?.trim() || "";
  const artwork = meta?.artwork?.length ? meta.artwork[meta.artwork.length - 1].src : "";
  const state = { title, artist: meta?.artist || "", artwork,
    playing: !!title && !!video && !video.paused && !video.ended, volume: volume(video) };
  const text = JSON.stringify(state);
  if (!force && text === last) return;
  last = text;
  adapter.report(state).then((sent) => { if (!sent) last = ""; }, () => { last = ""; });
};
const click = (selector) => {
  const element = bar()?.querySelector(selector);
  if (!element) return false;
  element.click();
  return true;
};
const play = () => {
  const video = document.querySelector("video");
  const p = player();
  if (p?.playVideo) p.playVideo();
  else if (video) video.play().catch(() => {});
  else if (!click("#play-pause-button")) throw new Error("还没有可播放的歌曲");
};
const pause = () => {
  const video = document.querySelector("video");
  const p = player();
  if (p?.pauseVideo) p.pauseVideo();
  else if (video) video.pause();
  else throw new Error("还没有在播放");
};

adapter.handle((action, args) => {
  if (action === "play") play();
  else if (action === "pause") pause();
  else if (action === "toggle") {
    const video = document.querySelector("video");
    if (!video) { if (!click("#play-pause-button")) throw new Error("还没有可播放的歌曲"); }
    else if (video.paused || video.ended) play();
    else pause();
  } else if (action === "next") { if (!click(".next-button")) throw new Error("找不到下一首按钮"); }
  else if (action === "previous") { if (!click(".previous-button")) throw new Error("找不到上一首按钮"); }
  else if (action === "set_volume") {
    const next = Math.max(0, Math.min(100, Math.round(Number(args?.volume) || 0)));
    const p = player();
    if (p?.setVolume) {
      p.setVolume(next);
      if (next > 0 && p.isMuted?.()) p.unMute();
    } else {
      const video = document.querySelector("video");
      if (!video) throw new Error("还没有播放器");
      video.volume = next / 100;
    }
  } else throw new Error(`不支持的动作：${action}`);
  setTimeout(report, 300);
  setTimeout(report, 1200);
  return { action };
});
adapter.onReport(() => report(true));
document.addEventListener("play", () => report(), true);
document.addEventListener("pause", () => report(), true);
setInterval(report, 1000);
