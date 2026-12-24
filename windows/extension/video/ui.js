// Video Toolkits 子窗口：导入视频、预览分段、切割进度。

import { call, on } from "/api.js";
import { $, bind, setLocked, showMessage } from "/ui.js";

let state = {};
let videoDuration = null;
let planTimer = null;

function videoLog(text) {
  const box = $("#video-log");
  box.value += (box.value ? "\n" : "") + text;
  box.scrollTop = box.scrollHeight;
}

async function refreshPlan() {
  const plan = $("#video-plan");
  if (videoDuration === null) {
    plan.textContent = "";
    return;
  }
  plan.textContent = await call("video_plan", {
    duration: videoDuration,
    segment: $("#video-segment").value,
    overlap: $("#video-overlap").value,
  }).catch((e) => e.message);
}

export function init() {
  const dlg = $("#video-dialog");
  on("video_log", videoLog);
  on("video_done", () => setLocked($("#video-open"), false));

  bind("#video-import", async () => {
    const info = await call("video_pick_file");
    if (!info) return;
    $("#video-file").value = info.path;
    if (!$("#video-out").value.trim()) $("#video-out").value = info.default_out;
    $("#video-duration").textContent = info.duration_text ?? "—";
    videoDuration = info.duration;
    if (info.duration !== null) videoLog(`已导入: ${info.name}（${info.duration_text}）`);
    if (info.error) showMessage({ title: "读取失败", text: info.error, level: "warning" });
    refreshPlan();
  });

  bind("#video-browse", async () => {
    const dir = await call("video_pick_folder");
    if (dir) $("#video-out").value = dir;
  });

  for (const id of ["#video-segment", "#video-overlap"]) {
    $(id).addEventListener("input", () => {
      clearTimeout(planTimer);
      planTimer = setTimeout(refreshPlan, 200);
    });
  }

  bind("#video-start", async () => {
    setLocked($("#video-open"), true);
    $("#video-out").value = await call("video_start", {
      src: $("#video-file").value,
      out_dir: $("#video-out").value,
      segment: $("#video-segment").value,
      overlap: $("#video-overlap").value,
      duration: videoDuration,
    });
  });
  bind("#video-stop", () => call("video_stop"));
  bind("#video-open", () => call("open_path", { path: $("#video-out").value.trim() }));
  $("#video-close").onclick = () => dlg.close();
  // 关窗（含 Esc）时停止切割（当前段切完后停）
  dlg.addEventListener("close", () => {
    if (state.video_running) call("video_stop").catch(() => {});
  });
}

export async function open() {
  videoDuration = null;
  $("#video-file").value = "";
  $("#video-duration").textContent = "—";
  $("#video-segment").value = "10";
  $("#video-overlap").value = "0.5";
  $("#video-out").value = "";
  $("#video-plan").textContent = "";
  $("#video-log").value = "";
  setLocked($("#video-open"), true);
  onState(state);
  $("#video-dialog").showModal();
  const info = await call("video_info");
  if (!info.ffmpeg) videoLog("警告: 找不到 ffmpeg，请运行 pip install imageio-ffmpeg");
}

export function onState(next) {
  state = next;
  const running = !!state.video_running;
  setLocked($("#video-start"), running);
  setLocked($("#video-import"), running);
  setLocked($("#video-stop"), !running);
}
