import { call, on } from "/api.js";
import { $, toast } from "/ui.js";

let dialogEl = null;
let ac = null;
let unsubs = [];
let disposed = false;

const MODE_LABELS = {
  normal: "正常模式",
  game: "游戏模式（已暂停细分采集）",
  away: "离席中",
};

function fmtDuration(seconds) {
  const sec = Math.max(0, Math.round(Number(seconds) || 0));
  if (sec < 60) return `${sec} 秒`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins} 分钟`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
}

function fmtIsoTime(iso) {
  if (!iso) return "";
  const idx = iso.indexOf("T");
  return idx >= 0 ? iso.slice(idx + 1, idx + 6) : iso;
}

function fmtEpoch(ts) {
  if (!ts) return "";
  try {
    const d = new Date(Number(ts) * 1000);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  } catch {
    return "";
  }
}

function setFeedback(text, level = "") {
  if (!dialogEl) return;
  const el = dialogEl.querySelector("[data-am-feedback]");
  if (!el) return;
  el.textContent = text || "";
  if (level) el.dataset.level = level;
  else delete el.dataset.level;
}

function renderStatus(status) {
  if (!dialogEl || !status) return;
  const modeEl = dialogEl.querySelector("[data-am-mode]");
  const streakEl = dialogEl.querySelector("[data-am-streak]");
  const todayEl = dialogEl.querySelector("[data-am-today]");
  const appEl = dialogEl.querySelector("[data-am-current-app]");
  const metaEl = dialogEl.querySelector("[data-am-assistant-meta]");
  const colInput = dialogEl.querySelector("[data-am-collection]");
  const astInput = dialogEl.querySelector("[data-am-assistant]");

  const mode = status.mode || "normal";
  if (modeEl) {
    modeEl.textContent = MODE_LABELS[mode] || mode;
    modeEl.dataset.mode = mode;
  }
  if (streakEl) streakEl.textContent = `连续活跃：${fmtDuration(status.activeStreakSeconds)}`;
  if (todayEl) todayEl.textContent = `今日活跃：${fmtDuration(status.todayActiveSeconds)}`;
  if (appEl) {
    const cur = status.currentApp;
    if (cur && cur.process) {
      const titlePart = cur.title ? ` — ${cur.title}` : "";
      appEl.textContent = `当前前景：${cur.process}${titlePart}（${fmtDuration(cur.durationSeconds)}）`;
    } else {
      appEl.textContent = "当前前景：暂无记录";
    }
  }
  const ast = status.assistant || {};
  if (metaEl) {
    const parts = [];
    parts.push(ast.enabled !== false ? "时间助手：已启用" : "时间助手：已关闭");
    if (ast.snoozed && ast.snoozeUntil) {
      parts.push(`暂缓至 ${fmtIsoTime(ast.snoozeUntil)}${ast.snoozeReason ? `（${ast.snoozeReason}）` : ""}`);
    } else if (ast.nextCheckAt) {
      parts.push(`下次检查：${ast.nextCheckAt}`);
    }
    metaEl.textContent = parts.join(" · ");
  }
  if (colInput) colInput.checked = status.collectionEnabled !== false;
  if (astInput) astInput.checked = ast.enabled !== false;

  renderGameSessions(status.todayGameSessions || [], status.todayGameSeconds || 0);
}

function renderTop(top) {
  if (!dialogEl) return;
  const list = dialogEl.querySelector("[data-am-top-list]");
  const totalEl = dialogEl.querySelector("[data-am-top-total]");
  if (!list) return;
  const apps = (top && top.apps) || [];
  if (totalEl) totalEl.textContent = top ? `合计 ${fmtDuration(top.totalActiveSeconds)}` : "";
  list.replaceChildren();
  if (!apps.length) {
    const li = document.createElement("li");
    li.className = "am-empty";
    li.textContent = "最近 60 分钟暂无前台应用记录";
    list.append(li);
    return;
  }
  for (const app of apps) {
    const li = document.createElement("li");
    li.className = "am-item";
    const main = document.createElement("span");
    main.className = "am-item-main";
    const firstTitle = app.titles && app.titles[0] && app.titles[0].title;
    main.textContent = firstTitle ? `${app.process} · ${firstTitle}` : app.process;
    const meta = document.createElement("span");
    meta.className = "am-item-meta";
    meta.textContent = fmtDuration(app.seconds);
    li.append(main, meta);
    list.append(li);
  }
}

function renderGameSessions(sessions, totalSeconds) {
  if (!dialogEl) return;
  const list = dialogEl.querySelector("[data-am-game-list]");
  const totalEl = dialogEl.querySelector("[data-am-game-total]");
  if (!list) return;
  if (totalEl) totalEl.textContent = sessions.length ? `累计 ${fmtDuration(totalSeconds)}` : "今日无记录";
  list.replaceChildren();
  if (!sessions.length) {
    const li = document.createElement("li");
    li.className = "am-empty";
    li.textContent = "今日尚未进入游戏模式";
    list.append(li);
    return;
  }
  for (const s of sessions) {
    const li = document.createElement("li");
    li.className = "am-item";
    const main = document.createElement("span");
    main.className = "am-item-main";
    const startText = fmtIsoTime(s.start) || s.start;
    const endText = s.active ? "进行中" : (fmtIsoTime(s.end) || s.end);
    main.textContent = `${startText} ~ ${endText}`;
    const meta = document.createElement("span");
    meta.className = "am-item-meta";
    meta.textContent = fmtDuration(s.durationSeconds);
    li.append(main, meta);
    list.append(li);
  }
}

function renderBoard(board) {
  if (!dialogEl) return;
  const pre = dialogEl.querySelector("[data-am-board]");
  const timeEl = dialogEl.querySelector("[data-am-board-time]");
  const content = (board && board.content) ? String(board.content).trim() : "";
  if (pre) pre.textContent = content || "（当前工作板为空）";
  if (timeEl) {
    const t = board && board.updated_at ? fmtEpoch(board.updated_at) : "";
    timeEl.textContent = t ? `更新于 ${t}` : "";
  }
}

async function refresh() {
  if (!dialogEl) return;
  try {
    const data = await call("activity_summary", { minutes: 60, bucket_minutes: 10 });
    renderStatus(data.status);
    renderTop(data.top);
    renderBoard(data.board);
  } catch (error) {
    setFeedback(`读取活动监控数据失败：${error.message || error}`, "error");
  }
}

export function init() {
  disposed = false;
  dialogEl = $("#activity-monitor-dialog");
  if (!dialogEl) return;

  ac = new AbortController();
  const { signal } = ac;

  dialogEl.addEventListener("click", async (event) => {
    const closeBtn = event.target.closest("[data-close]");
    if (closeBtn) {
      dialogEl.close();
      return;
    }
    const refreshBtn = event.target.closest("[data-am-refresh]");
    if (refreshBtn) {
      setFeedback("");
      await refresh();
      return;
    }
    const checkBtn = event.target.closest("[data-am-check-now]");
    if (checkBtn) {
      try {
        await call("activity_assistant_check_now");
        setFeedback("已触发时间与活动助手立即检查。", "ok");
        toast("已触发时间助手检查");
      } catch (error) {
        setFeedback(error.message || String(error), "error");
      }
      return;
    }
    const openChatBtn = event.target.closest("[data-am-open-chat]");
    if (openChatBtn) {
      try {
        await call("activity_assistant_open_chat");
        dialogEl.close();
      } catch (error) {
        setFeedback(error.message || String(error), "error");
      }
      return;
    }
    const snoozeBtn = event.target.closest("[data-am-snooze]");
    if (snoozeBtn) {
      const minutes = Number(snoozeBtn.dataset.amSnooze || 30);
      try {
        await call("activity_snooze", { minutes, reason: "用户从活动监控面板暂缓" });
        setFeedback(`已暂缓提醒 ${minutes} 分钟。`, "ok");
        await refresh();
      } catch (error) {
        setFeedback(error.message || String(error), "error");
      }
    }
  }, { signal });

  dialogEl.addEventListener("change", async (event) => {
    if (event.target.matches("[data-am-collection]")) {
      const checked = Boolean(event.target.checked);
      try {
        await call("activity_settings_set", { collection_enabled: checked });
        setFeedback(checked ? "已开启活动采集。" : "已暂停活动采集。", "ok");
        await refresh();
      } catch (error) {
        event.target.checked = !checked;
        setFeedback(error.message || String(error), "error");
      }
      return;
    }
    if (event.target.matches("[data-am-assistant]")) {
      const checked = Boolean(event.target.checked);
      try {
        await call("activity_settings_set", { assistant_enabled: checked });
        setFeedback(checked ? "已启用时间与活动助手。" : "已关闭时间与活动助手。", "ok");
        await refresh();
      } catch (error) {
        event.target.checked = !checked;
        setFeedback(error.message || String(error), "error");
      }
    }
  }, { signal });

  unsubs.push(on("activity_monitor", (status) => {
    if (dialogEl && dialogEl.open) renderStatus(status);
  }));
  unsubs.push(on("activity_monitor_board", (board) => {
    if (dialogEl && dialogEl.open) renderBoard(board);
  }));
}

export async function open() {
  if (!dialogEl) return;
  setFeedback("");
  if (!dialogEl.open) dialogEl.showModal();
  await refresh();
}

export function onState(state) {
  if (state && state.activityMonitor && dialogEl && dialogEl.open) {
    renderStatus(state.activityMonitor);
  }
}

export function dispose() {
  if (disposed) return;
  disposed = true;
  if (ac) {
    ac.abort();
    ac = null;
  }
  for (const fn of unsubs) {
    try { fn(); } catch {}
  }
  unsubs = [];
  if (dialogEl && dialogEl.open) {
    try { dialogEl.close(); } catch {}
  }
  dialogEl = null;
}
