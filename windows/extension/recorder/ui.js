// 录音机：「录音机」按钮打开的对话框——录音区、录音列表（播放 / 引用 / 编辑 / 删除）、修剪编辑器。
// 录音状态放在模块作用域，不绑在 <dialog> 上：关对话框照样录，按钮的「正在录音」由后台状态 recorder_recording 点亮。
// MediaRecorder 每秒吐一块，按顺序 POST /recorder/chunk 追加到后台的分块文件（带偏移量，重发不会写两遍）；
// 停止时 recorder_finish 转成 m4a。页面重载 / 退出时没收尾的分块，由下一个页面 init 时的 recorder_recover
// 或后台启动钩子转成「未完成」的录音。机制见 docs/extension_mechanism/recorder.md。
import { call } from "/api.js";
import { confirmText, showMessage, toast } from "/ui.js";

const TIMESLICE_MS = 1000;
const MIN_CLIP = 0.1;
const MIME = "audio/webm;codecs=opus";

let dialog = null;
let els = {};
let moduleAbort = null;
let disposed = false;
let token = null;

let rec = null;          // 正在录的一条：{ id, stream, recorder, ctx, analyser, buffer, startedAt, elapsed, paused, pending, offset, flushing, failed }
let tick = null;         // 计时 / 音量刷新
let items = [];          // 列表（后台顺序：最新在前）
const urls = new Map();  // 录音 id → blob URL
let player = null;       // 列表播放和修剪试听共用一个 <audio>
let playingId = null;
let editor = null;       // 正在修剪的一条：{ id, item, li, start, end, duration, abort, previewTimer }

// ---------------------------------------------------------------- 小工具

const round1 = (t) => Math.round(t * 10) / 10;
const two = (n) => String(n).padStart(2, "0");

export function formatClock(sec) {
  const s = Math.max(0, Math.floor(sec + 1e-6));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${two(m)}:${two(s % 60)}`;
}

export function formatTenth(sec) {
  const t = Math.max(0, round1(sec));
  const m = Math.floor(t / 60);
  const rest = (t - m * 60).toFixed(1).padStart(4, "0");
  return `${two(m)}:${rest}`;
}

/** 把手在轨道上的横坐标换算成秒，取 0.1 秒 */
export function secondsAt(x, width, duration) {
  if (!(width > 0) || !(duration > 0)) return 0;
  return round1(Math.min(duration, Math.max(0, (x / width) * duration)));
}

const q = (sel, root = dialog) => root?.querySelector(sel);

function status(text = "", level = "") {
  if (!els.status) return;
  els.status.textContent = text;
  els.status.dataset.level = level;
}

async function ensureToken() {
  token ??= await call("recorder_token");
  return token;
}

// ---------------------------------------------------------------- 录音

function elapsedOf(r) {
  return r.elapsed + (r.paused || !r.startedAt ? 0 : (performance.now() - r.startedAt) / 1000);
}

function level(r) {
  if (!r?.analyser || r.paused) return 0;
  r.analyser.getFloatTimeDomainData(r.buffer);
  let sum = 0;
  for (const v of r.buffer) sum += v * v;
  const rms = Math.sqrt(sum / r.buffer.length);
  return Math.min(1, Math.sqrt(rms) * 1.6);
}

function renderDeck() {
  if (!dialog) return;
  const recording = !!rec;
  els.main.dataset.mode = recording ? "recording" : "idle";
  els.mainLabel.textContent = recording ? "停止" : "录音";
  els.main.setAttribute("aria-label", recording ? "停止录音" : "开始录音");
  els.main.disabled = !!rec?.stopping;
  els.pause.hidden = !recording;
  els.pause.textContent = rec?.paused ? "继续" : "暂停";
  els.pause.disabled = !!rec?.stopping;
  dialog.dataset.recording = recording ? (rec.paused ? "paused" : "on") : "off";
  els.clock.textContent = formatClock(recording ? elapsedOf(rec) : 0);
  const value = recording ? level(rec) : 0;
  els.meter.style.setProperty("--level", value.toFixed(3));
  els.meter.setAttribute("aria-valuenow", String(Math.round(value * 100)));
}

function micError(error) {
  const name = error?.name || "";
  if (name === "NotAllowedError" || name === "SecurityError") return "没有麦克风权限：系统或界面拒绝了使用麦克风，没有开始录音。";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "没有找到麦克风，没有开始录音。";
  if (name === "NotReadableError") return "麦克风被别的程序占着，没有开始录音。";
  return `打不开麦克风（${error?.message || name || "未知原因"}），没有开始录音。`;
}

async function startRecording() {
  if (rec) return;
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    status("这个界面不支持录音（没有 MediaRecorder），没有开始录音。", "error");
    return;
  }
  status("正在打开麦克风……");
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    status(micError(error), "error");
    return;
  }
  let begun;
  try {
    await ensureToken();
    begun = await call("recorder_begin");
  } catch (error) {
    stream.getTracks().forEach((t) => t.stop());
    status(`没有开始录音：${error.message}`, "error");
    return;
  }
  const options = MediaRecorder.isTypeSupported?.(MIME) ? { mimeType: MIME } : {};
  let recorder;
  try {
    recorder = new MediaRecorder(stream, options);
  } catch (error) {
    stream.getTracks().forEach((t) => t.stop());
    await call("recorder_finish", { id: begun.id }).catch(() => {});   // 空分块：后台丢掉它并复位「正在录音」
    status(`没有开始录音：${error.message}`, "error");
    return;
  }
  const r = {
    id: begun.id, name: begun.name, stream, recorder, ctx: null, analyser: null, buffer: null,
    startedAt: performance.now(), elapsed: 0, paused: false, pending: [], offset: 0, flushing: Promise.resolve(),
    failed: "", stopping: false,
  };
  try {
    r.ctx = new AudioContext();
    const source = r.ctx.createMediaStreamSource(stream);
    r.analyser = r.ctx.createAnalyser();
    r.analyser.fftSize = 1024;
    r.buffer = new Float32Array(r.analyser.fftSize);
    source.connect(r.analyser);
  } catch {
    r.analyser = null; // 没有音量条照样录
  }
  recorder.addEventListener("dataavailable", (event) => {
    if (event.data?.size && !r.lost) {
      r.pending.push(event.data);
      flush(r);
    }
  });
  rec = r;
  recorder.start(TIMESLICE_MS);
  status(`正在录音：${r.name}`);
  startTick();
  renderDeck();
}

/** 把攒着的分块按顺序送给后台。失败的留着，和下一块合并重发。 */
function flush(r) {
  r.flushing = r.flushing.then(async () => {
    if (!r.pending.length) return;
    const parts = r.pending.slice();
    const blob = new Blob(parts, { type: "audio/webm" });
    try {
      const res = await fetch("/recorder/chunk", {
        method: "POST",
        headers: { "X-Recorder-Token": token, "X-Recorder-Id": r.id, "X-Recorder-Offset": String(r.offset),
                   "Content-Type": "application/octet-stream" },
        body: blob,
      });
      const body = await res.json().catch(() => ({}));
      const size = Number(body.size);
      if (res.ok || (res.status === 409 && size === r.offset + blob.size)) {
        // 409 且大小正好多出这一块：上一次其实已经写进去了，只是回复丢了
        r.offset += blob.size;
        r.pending.splice(0, parts.length);
        r.failed = "";
      } else if (res.status === 409 && size > r.offset && size < r.offset + blob.size) {
        // 前面一部分上次已经写进去了（回复丢了）：只补发后面没写的，不写两遍
        r.pending.splice(0, parts.length, blob.slice(size - r.offset));
        r.offset = size;
        r.failed = "";
        flush(r);
      } else if (res.status === 409) {
        r.failed = "分块对不上，中间一段可能丢了";
        r.offset = size;          // 从后台的位置接着写
      } else if (res.status === 400) {
        // 后台说这条不在录（比如被收尾成了「未完成」）：别再重发，免得越攒越多
        r.failed = body.error || "后台不再接收这条录音";
        r.lost = true;
        r.pending.splice(0, parts.length);
      } else {
        r.failed = body.error || `HTTP ${res.status}`;
      }
    } catch (error) {
      r.failed = error.message || "网络错误";
    }
    if (r.failed && rec === r) status(`分块暂时没存上（${r.failed}）${r.lost ? "" : "，稍后重发"}`, "warning");
    if (r.failed && !r.lost && r.pending.length) setTimeout(() => flush(r), 1000);   // 暂停时没有新块，也要补发
  });
  return r.flushing;
}

function releaseRecording(r) {
  r.stream?.getTracks().forEach((t) => t.stop());
  if (r.ctx && r.ctx.state !== "closed") r.ctx.close().catch(() => {});
  r.ctx = null;
  r.analyser = null;
}

function stopRecorder(r, timeout = 4000) {
  return new Promise((resolve) => {
    if (r.recorder.state === "inactive") return resolve();
    const timer = setTimeout(resolve, timeout);
    r.recorder.addEventListener("stop", () => { clearTimeout(timer); resolve(); }, { once: true });
    try { r.recorder.stop(); } catch { clearTimeout(timer); resolve(); }
  });
}

async function stopRecording() {
  const r = rec;
  if (!r || r.stopping) return;
  r.stopping = true;
  if (!r.paused) r.elapsed = elapsedOf(r);
  r.paused = true;
  renderDeck();
  status("正在保存……");
  await stopRecorder(r);
  await flush(r);
  if (r.pending.length) await flush(r);   // 最后再补发一次
  releaseRecording(r);
  rec = null;
  stopTick();
  renderDeck();
  try {
    const item = await call("recorder_finish", { id: r.id });
    if (item) upsert(item, true);
    status(r.pending.length ? `已保存「${item?.name}」，但最后 ${r.pending.length} 块没送到后台` : `已保存「${item?.name}」`,
      r.pending.length ? "warning" : "");
  } catch (error) {
    status(`保存失败：${error.message}`, "error");
  }
}

function togglePause() {
  const r = rec;
  if (!r || r.stopping) return;
  if (r.paused) {
    r.recorder.resume();
    r.startedAt = performance.now();
    r.paused = false;
    status(`正在录音：${r.name}`);
  } else {
    r.recorder.pause();
    r.elapsed = elapsedOf(r);
    r.paused = true;
    status("已暂停");
  }
  renderDeck();
}

function startTick() {
  stopTick();
  tick = setInterval(() => { if (dialog?.open) renderDeck(); }, 100);
}

function stopTick() {
  clearInterval(tick);
  tick = null;
}

// ---------------------------------------------------------------- 列表

async function refresh() {
  try {
    items = await call("recorder_list");
  } catch (error) {
    status(`读不到录音列表：${error.message}`, "error");
    return;
  }
  renderList();
}

function renderList() {
  if (!dialog) return;
  closeEditor();
  els.list.replaceChildren(...items.map(itemEl));
  syncEmpty();
  markPlaying();
}

function syncEmpty() {
  els.empty.hidden = items.length > 0;
}

/** 新录音或剪辑放最上面；已在列表里的就地更新 */
function upsert(item, top) {
  const index = items.findIndex((i) => i.id === item.id);
  if (index >= 0) items[index] = item;
  else if (top) items.unshift(item);
  else items.push(item);
  if (!dialog) return;
  const old = els.list.querySelector(`[data-id="${item.id}"]`);
  const li = itemEl(item);
  if (old) old.replaceWith(li);
  else els.list.prepend(li);
  syncEmpty();
}

function itemEl(item) {
  const li = document.createElement("li");
  li.className = "rec-item";
  li.dataset.id = item.id;
  li.innerHTML = `
    <div class="rec-row">
      <button type="button" class="rec-play" aria-label="播放">▶</button>
      <span class="rec-title"><span class="rec-name" title="双击改名"></span><span class="rec-flag" hidden>（未完成）</span></span>
      <span class="rec-duration"></span>
      <span class="rec-actions">
        <button type="button" class="rec-cite">引用</button>
        <button type="button" class="rec-edit">编辑</button>
        <button type="button" class="rec-delete danger">删除</button>
      </span>
    </div>
    <div class="rec-progress" hidden>
      <input type="range" class="rec-seek" min="0" step="0.1" value="0" aria-label="播放进度">
      <span class="rec-position">00:00</span>
    </div>`;
  q(".rec-name", li).textContent = item.name;
  q(".rec-flag", li).hidden = !item.unfinished;
  q(".rec-duration", li).textContent = formatClock(item.duration);
  q(".rec-seek", li).max = String(item.duration || 0);
  return li;
}

function itemOf(li) {
  return items.find((i) => i.id === li?.dataset.id);
}

async function onListClick(event) {
  const button = event.target.closest("button");
  const li = event.target.closest(".rec-item");
  const item = itemOf(li);
  if (!button || !item || !li.contains(button) || button.closest(".rec-editor")) return;
  if (button.classList.contains("rec-play")) return togglePlay(item);
  if (button.classList.contains("rec-cite")) return cite(item, button);
  if (button.classList.contains("rec-edit")) return editor?.id === item.id ? closeEditor() : openEditor(item, li);
  if (button.classList.contains("rec-delete")) return remove(item, button);
}

async function cite(item, button) {
  button.disabled = true;
  try {
    toast(await call("recorder_copy_path", { id: item.id }));
  } catch (error) {
    showMessage({ title: "引用", text: error.message, level: "warning" });
  } finally {
    button.disabled = false;
  }
}

async function remove(item, button) {
  const ok = await confirmText({
    title: "删除录音",
    text: `删除「${item.name}」？录音文件会一起删掉，不进回收站，不能撤回。别的录音不受影响。`,
    okLabel: "删除",
  });
  if (!ok) return;
  button.disabled = true;
  try {
    await call("recorder_delete", { id: item.id });
  } catch (error) {
    button.disabled = false;
    showMessage({ title: "删除录音", text: error.message, level: "warning" });
    return;
  }
  if (playingId === item.id) stopPlayback();
  if (editor?.id === item.id) closeEditor();
  const url = urls.get(item.id);
  if (url) URL.revokeObjectURL(url);
  urls.delete(item.id);
  items = items.filter((i) => i.id !== item.id);
  els.list.querySelector(`[data-id="${item.id}"]`)?.remove();
  syncEmpty();
  status(`已删除「${item.name}」`);
}

// 双击名称改名
function onListDblClick(event) {
  const name = event.target.closest(".rec-name");
  const li = name?.closest(".rec-item");
  const item = itemOf(li);
  if (!item || q(".rec-rename", li)) return;
  const input = document.createElement("input");
  input.className = "rec-rename";
  input.value = item.name;
  input.maxLength = 60;
  input.setAttribute("aria-label", "录音名称");
  name.hidden = true;
  name.after(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    input.remove();
    name.hidden = false;
    if (!save || !value || value === item.name) return;
    try {
      const updated = await call("recorder_rename", { id: item.id, name: value });
      Object.assign(item, updated);
      name.textContent = updated.name;
    } catch (error) {
      showMessage({ title: "改名", text: error.message, level: "warning" });
    }
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); }
  });
  input.addEventListener("blur", () => finish(true));
}

// ---------------------------------------------------------------- 播放

async function urlOf(id) {
  if (urls.has(id)) return urls.get(id);
  await ensureToken();
  const res = await fetch("/recorder/file", {
    method: "POST",
    headers: { "X-Recorder-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ id }),
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
  const url = URL.createObjectURL(await res.blob());
  urls.set(id, url);
  return url;
}

function ensurePlayer() {
  if (player) return player;
  player = new Audio();
  player.preload = "auto";
  player.addEventListener("timeupdate", onTime);
  player.addEventListener("ended", () => { stopPreview(); markPlaying(); });
  player.addEventListener("pause", markPlaying);
  player.addEventListener("play", markPlaying);
  return player;
}

async function load(id) {
  const audio = ensurePlayer();
  const url = await urlOf(id);
  if (playingId !== id || audio.src !== url) {
    playingId = id;
    audio.src = url;
    await new Promise((resolve, reject) => {
      if (audio.readyState >= 1) return resolve();
      audio.addEventListener("loadedmetadata", resolve, { once: true });
      audio.addEventListener("error", () => reject(new Error("这条录音放不了")), { once: true });
    });
  }
  return audio;
}

async function togglePlay(item) {
  stopPreview();
  try {
    const audio = await load(item.id);
    if (audio.paused) await audio.play();
    else audio.pause();
  } catch (error) {
    showMessage({ title: "播放", text: error.message, level: "warning" });
  }
  markPlaying();
}

function stopPlayback() {
  stopPreview();
  if (player) {
    player.pause();
    player.removeAttribute("src");
    player.load();
  }
  playingId = null;
  markPlaying();
}

function markPlaying() {
  if (!dialog) return;
  for (const li of els.list.querySelectorAll(".rec-item")) {
    const current = li.dataset.id === playingId && !editor?.previewing;
    const playing = current && player && !player.paused;
    const button = q(".rec-play", li);
    button.textContent = playing ? "❚❚" : "▶";
    button.setAttribute("aria-label", playing ? "暂停" : "播放");
    q(".rec-progress", li).hidden = !current;
    li.classList.toggle("playing", playing);
  }
  if (editor) q(".trim-play", editor.el).textContent = editor.previewing && player && !player.paused ? "停止" : "播放";
}

function onTime() {
  if (!dialog || !player) return;
  const li = els.list.querySelector(`[data-id="${playingId}"]`);
  if (li && !editor?.previewing) {
    const seek = q(".rec-seek", li);
    if (document.activeElement !== seek) seek.value = String(player.currentTime);
    q(".rec-position", li).textContent = `${formatClock(player.currentTime)} / ${formatClock(itemOf(li)?.duration || player.duration || 0)}`;
  }
}

function onSeek(event) {
  const seek = event.target.closest(".rec-seek");
  const li = seek?.closest(".rec-item");
  if (!seek || !player || li?.dataset.id !== playingId) return;
  player.currentTime = Number(seek.value);
  onTime();
}

// ---------------------------------------------------------------- 修剪

const EDITOR_HTML = `
  <div class="trim-times">
    <span>起点 <b class="trim-start">00:00.0</b></span>
    <span>终点 <b class="trim-end">00:00.0</b></span>
    <span>长度 <b class="trim-length">0.0 秒</b></span>
  </div>
  <div class="trim-track">
    <canvas class="trim-wave" aria-hidden="true"></canvas>
    <div class="trim-shade trim-shade-left"></div>
    <div class="trim-shade trim-shade-right"></div>
    <div class="trim-frame"></div>
    <div class="trim-playhead" hidden></div>
    <div class="trim-handle trim-handle-start" role="slider" tabindex="0" aria-label="起点"></div>
    <div class="trim-handle trim-handle-end" role="slider" tabindex="0" aria-label="终点"></div>
  </div>
  <p class="trim-note hint">正在读取波形……</p>
  <div class="trim-buttons">
    <button type="button" class="trim-play">播放</button>
    <span class="spacer"></span>
    <button type="button" class="trim-cancel">取消</button>
    <button type="button" class="trim-done primary">完成</button>
  </div>`;

async function openEditor(item, li) {
  closeEditor();
  if (playingId === item.id) stopPlayback();
  const el = document.createElement("div");
  el.className = "rec-editor";
  el.innerHTML = EDITOR_HTML;
  li.append(el);
  li.classList.add("editing");
  const abort = new AbortController();
  const ed = editor = { id: item.id, item, li, el, start: 0, end: item.duration, duration: item.duration, abort, previewing: false, previewTimer: null, peaks: null };
  const { signal } = abort;
  for (const side of ["start", "end"]) {
    const handle = q(`.trim-handle-${side}`, el);
    handle.addEventListener("pointerdown", (e) => dragHandle(e, side), { signal });
    handle.addEventListener("keydown", (e) => nudge(e, side), { signal });
  }
  q(".trim-play", el).addEventListener("click", () => togglePreview(), { signal });
  q(".trim-cancel", el).addEventListener("click", () => closeEditor(), { signal });
  q(".trim-done", el).addEventListener("click", (e) => completeTrim(e.currentTarget), { signal });
  ed.resize = new ResizeObserver(() => drawWave());
  ed.resize.observe(q(".trim-track", el));
  layoutEditor();
  try {
    const url = await urlOf(item.id);
    const data = await (await fetch(url)).arrayBuffer();
    if (editor !== ed) return;
    const ctx = new (window.OfflineAudioContext || window.AudioContext)(1, 1, 44100);
    const buffer = await ctx.decodeAudioData(data);
    if (editor !== ed) return;
    ed.peaks = peaksOf(buffer, 400);
    if (!(ed.duration > 0)) { ed.duration = round1(buffer.duration); ed.end = ed.duration; }
    q(".trim-note", el).textContent = "拖动两头的黄色把手框住要留下的一段；「完成」存成一条新录音，原录音不动。";
  } catch (error) {
    if (editor === ed) q(".trim-note", el).textContent = `读不出波形（${error.message}），把手照样能拖。`;
  }
  layoutEditor();
}

function peaksOf(buffer, count) {
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
  const size = Math.max(1, Math.floor(buffer.length / count));
  const peaks = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    let max = 0;
    const from = i * size;
    const to = Math.min(buffer.length, from + size);
    for (const data of channels) for (let j = from; j < to; j++) max = Math.max(max, Math.abs(data[j]));
    peaks[i] = max;
  }
  const top = Math.max(...peaks, 1e-4);
  return peaks.map((p) => p / top);
}

function drawWave() {
  if (!editor) return;
  const canvas = q(".trim-wave", editor.el);
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  const g = canvas.getContext("2d");
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, width, height);
  g.fillStyle = getComputedStyle(canvas).color;
  const peaks = editor.peaks;
  const bars = Math.max(1, Math.floor(width / 3));
  for (let i = 0; i < bars; i++) {
    const p = peaks ? peaks[Math.min(peaks.length - 1, Math.floor((i / bars) * peaks.length))] : 0.04;
    const h = Math.max(1, p * (height - 6));
    g.fillRect(i * 3, (height - h) / 2, 2, h);
  }
}

function layoutEditor() {
  const ed = editor;
  if (!ed) return;
  const d = ed.duration || 1;
  const a = (ed.start / d) * 100;
  const b = (ed.end / d) * 100;
  const track = q(".trim-track", ed.el);
  track.style.setProperty("--start", `${a}%`);
  track.style.setProperty("--end", `${b}%`);
  q(".trim-start", ed.el).textContent = formatTenth(ed.start);
  q(".trim-end", ed.el).textContent = formatTenth(ed.end);
  q(".trim-length", ed.el).textContent = `${(ed.end - ed.start).toFixed(1)} 秒`;
  for (const [side, value] of [["start", ed.start], ["end", ed.end]]) {
    const handle = q(`.trim-handle-${side}`, ed.el);
    handle.setAttribute("aria-valuemin", "0");
    handle.setAttribute("aria-valuemax", String(d));
    handle.setAttribute("aria-valuenow", String(value));
    handle.setAttribute("aria-valuetext", formatTenth(value));
  }
  q(".trim-done", ed.el).disabled = !(ed.end - ed.start >= MIN_CLIP - 1e-9) || !(ed.duration > 0);
  drawWave();
}

function setEdge(side, t) {
  const ed = editor;
  if (side === "start") ed.start = round1(Math.max(0, Math.min(t, ed.end - MIN_CLIP)));
  else ed.end = round1(Math.min(ed.duration, Math.max(t, ed.start + MIN_CLIP)));
  if (ed.previewing) stopPreview();
  layoutEditor();
}

function dragHandle(event, side) {
  const ed = editor;
  if (!ed || event.button !== 0) return;
  event.preventDefault();
  const handle = event.currentTarget;
  const track = q(".trim-track", ed.el);
  handle.setPointerCapture(event.pointerId);
  handle.classList.add("dragging");
  const move = (e) => {
    const box = track.getBoundingClientRect();
    setEdge(side, secondsAt(e.clientX - box.left, box.width, ed.duration));
  };
  const up = () => {
    handle.classList.remove("dragging");
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", up);
    handle.removeEventListener("pointercancel", up);
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", up);
  handle.addEventListener("pointercancel", up);
}

function nudge(event, side) {
  const step = { ArrowLeft: -0.1, ArrowDown: -0.1, ArrowRight: 0.1, ArrowUp: 0.1, PageDown: -1, PageUp: 1 }[event.key];
  if (step === undefined) return;
  event.preventDefault();
  setEdge(side, (side === "start" ? editor.start : editor.end) + step);
}

async function togglePreview() {
  const ed = editor;
  if (!ed) return;
  if (ed.previewing) { stopPreview(); return; }
  try {
    const audio = await load(ed.id);
    if (editor !== ed) return;
    ed.previewing = true;
    audio.currentTime = ed.start;
    await audio.play();
    const head = q(".trim-playhead", ed.el);
    head.hidden = false;
    ed.previewTimer = setInterval(() => {
      if (audio.currentTime >= ed.end - 0.02 || audio.paused) return stopPreview();
      head.style.left = `${(audio.currentTime / (ed.duration || 1)) * 100}%`;
    }, 30);
  } catch (error) {
    stopPreview();
    showMessage({ title: "试听", text: error.message, level: "warning" });
  }
  markPlaying();
}

function stopPreview() {
  const ed = editor;
  if (!ed?.previewing) return;
  ed.previewing = false;
  clearInterval(ed.previewTimer);
  ed.previewTimer = null;
  player?.pause();
  const head = q(".trim-playhead", ed.el);
  if (head) head.hidden = true;
  markPlaying();
}

function closeEditor() {
  const ed = editor;
  if (!ed) return;
  stopPreview();
  editor = null;
  ed.abort.abort();
  ed.resize?.disconnect();
  ed.el.remove();
  ed.li.classList.remove("editing");
  markPlaying();
}

async function completeTrim(button) {
  const ed = editor;
  if (!ed) return;
  stopPreview();
  button.disabled = true;
  status("正在剪辑……");
  try {
    const clip = await call("recorder_trim", { id: ed.id, start: ed.start, end: ed.end });
    closeEditor();
    upsert(clip, true);
    status(`已存成新录音「${clip.name}」，原录音保留`);
  } catch (error) {
    button.disabled = false;
    status("");
    showMessage({ title: "修剪", text: error.message, level: "warning" });
  }
}

// ---------------------------------------------------------------- 宿主接口

export function init() {
  disposed = false;
  moduleAbort = new AbortController();
  const { signal } = moduleAbort;
  dialog = document.querySelector("#recorder-dialog");
  if (dialog) {
    els = {
      main: q(".rec-main"), mainLabel: q(".rec-main-label"), pause: q(".rec-pause"), clock: q(".rec-clock"),
      meter: q(".rec-meter"), status: q(".rec-status"), list: q(".rec-list"), empty: q(".rec-empty"),
    };
    els.main.addEventListener("click", () => (rec ? stopRecording() : startRecording()), { signal });
    els.pause.addEventListener("click", togglePause, { signal });
    els.list.addEventListener("click", onListClick, { signal });
    els.list.addEventListener("dblclick", onListDblClick, { signal });
    els.list.addEventListener("input", onSeek, { signal });
    dialog.addEventListener("close", () => { stopPreview(); player?.pause(); }, { signal });
    renderDeck();
  }
  // 新页面手上没有正在录的录音：上一个页面没收尾的分块转成「未完成」（独立工具窗不做，免得收掉主界面的）
  if (!/\/(detached|wallpaper)\.html$/.test(location.pathname)) {
    call("recorder_recover").catch((error) => console.warn("录音机收尾未完成的录音失败", error));
  }
}

export function open() {
  if (!dialog) return;
  if (!dialog.open) dialog.showModal();
  renderDeck();
  refresh();
}

export async function dispose() {
  if (disposed) return;
  disposed = true;
  moduleAbort?.abort();
  moduleAbort = null;
  stopTick();
  closeEditor();
  const r = rec;
  rec = null;
  if (r) {
    // 尽量把最后一块送出去；送不到的那一秒以内，留在分块里的部分照样会被收尾成「未完成」
    await stopRecorder(r, 1500);
    await Promise.race([flush(r), new Promise((resolve) => setTimeout(resolve, 1500))]);
    releaseRecording(r);
  }
  if (player) {
    player.pause();
    player.removeAttribute("src");
    player = null;
  }
  playingId = null;
  for (const url of urls.values()) URL.revokeObjectURL(url);
  urls.clear();
}
