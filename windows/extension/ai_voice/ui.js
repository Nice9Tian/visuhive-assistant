// 定时播报子窗口；开启时按钮显示间隔，顶栏标签和窗口标题显示距离下次播报的分钟数。
// AI 对话（AI_chat 分页、记事本底下的输入框）在 chat.js。
// 真正出声时（tts_speaking，不是等 AI 生成讲稿的时候）AI 记事本标题栏里冒出一个带极光动画的喇叭，点一下声音渐弱、打断这次播报（narrate_stop）；
// 平时不显示，也没有静音开关——免得不小心静音后错过之后的播报。
// 配置 子窗口：路线（API / Claude CLI / Codex CLI / Antigravity CLI）；API 填厂商、地址、模型（| 分隔多个）、最大输出、Key
// （存后台加密，界面只看得到后四位）；CLI 显示有没有装、有没有登录，填模型（agy 能直接从 CLI 读模型清单）。

import { call } from "/api.js";
import { $, bind, extensionButton, run, setLocked, showMessage, topbarChip } from "/ui.js";
import * as chat from "./chat.js";

let state = {};

const PLACEHOLDERS = {
  openai: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o|gpt-4o-mini" },
  anthropic: { baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-5|claude-haiku-4-5" },
  gemini: { baseUrl: "https://generativelanguage.googleapis.com", model: "gemini-2.5-flash|gemini-2.5-pro" },
};

function apiField(name) {
  return $(`#api-dialog [name=${name}]`);
}

function apiResult(text, ok = true) {
  const el = $("#api-result");
  el.textContent = text;
  el.classList.toggle("on", ok && !!text);
  el.classList.toggle("bad", !ok);
}

function showKey(config, editing = false) {
  const saved = config.apiKey.set && !editing;
  $("#api-key-saved").hidden = !saved;
  $("#api-key-saved").textContent = saved ? `已保存 ••••${config.apiKey.last4}` : "";
  $("#api-key-change").hidden = !saved;
  $("#api-key-clear").hidden = !saved || config.source !== "ai.json";
  apiField("apiKey").hidden = saved;
  apiField("apiKey").value = "";
}

const CLI_TIPS = {
  claude: "用命令行里登录的 Claude 账号。模型写 opus、sonnet、haiku 或完整名字，多个用 | 分开；留空用 CLI 默认。",
  codex: "用命令行里登录的 Codex（ChatGPT）账号。模型写完整名字，多个用 | 分开；留空用 CLI 默认。",
  agy: "用命令行里登录的 Antigravity（Google）账号。模型写 agy models 里的名字（如 gemini-3.8-flash-low，后缀就是思考档），多个用 | 分开；留空用 CLI 默认。第一次对话时会自动把 WinAuto 登记成它的 MCP 服务并授权工具。",
};
const ROUTE_NAMES = { api: "API", claude: "Claude CLI", codex: "Codex CLI", agy: "Antigravity CLI" };
const CLI_PLACEHOLDERS = { claude: "opus|sonnet|haiku", codex: "留空用 CLI 默认模型", agy: "gemini-3.8-flash-low|gemini-3.1-pro-high" };
let route = "api";
let cliModels = { claude: "", codex: "", agy: "" };

function showRoute(next) {
  // 切换前把正在填的 CLI 模型记下来
  if (route !== "api") cliModels[route] = apiField("cliModel").value;
  route = next;
  for (const b of document.querySelectorAll("#api-route button")) b.classList.toggle("is-active", b.dataset.route === route);
  for (const el of document.querySelectorAll("#api-dialog [data-route-section]")) {
    el.hidden = el.dataset.routeSection !== (route === "api" ? "api" : "cli");
  }
  if (route === "api") return;
  apiField("cliModel").value = cliModels[route];
  apiField("cliModel").placeholder = CLI_PLACEHOLDERS[route];
  $("#cli-tip").textContent = CLI_TIPS[route];
  $("#cli-fetch-models").hidden = route !== "agy";
  const status = $("#cli-status");
  status.textContent = "检查中…";
  status.className = "cli-status";
  const checking = route;
  call("ai_cli_status", { route: checking }).then((s) => {
    if (route !== checking) return;
    status.textContent = !s.found ? `${s.detail}。安装后在命令行登录一次。`
      : `${s.version || "已安装"} · ${s.detail}`;
    status.title = s.path;
    status.classList.add(s.found && s.loggedIn ? "ok" : "bad");
  }).catch((e) => {
    status.textContent = e.message;
    status.classList.add("bad");
  });
}

function fillApi(config) {
  cliModels = { claude: config.claudeModel, codex: config.codexModel, agy: config.agyModel || "" };
  route = config.route;
  showRoute(config.route);
  apiField("vendor").value = config.vendor;
  apiField("baseUrl").value = config.baseUrl;
  apiField("model").value = config.model;
  apiField("maxTokens").value = config.maxTokens;
  updatePlaceholders();
  showKey(config);
  $("#api-source").textContent = config.source === "key.txt"
    ? "现在用的是老的 key.txt 里的配置，保存后改用这里的设置。"
    : config.source ? "" : "还没配置。讲述、工作总结和 AI 记事本的对话都用这里的接口。";
}

function updatePlaceholders() {
  const p = PLACEHOLDERS[apiField("vendor").value];
  apiField("baseUrl").placeholder = p.baseUrl;
  apiField("model").placeholder = p.model;
}

function initApi() {
  let config = null;
  apiField("vendor").addEventListener("change", updatePlaceholders);
  for (const b of document.querySelectorAll("#api-route button")) b.addEventListener("click", () => showRoute(b.dataset.route));
  $("#api-key-change").addEventListener("click", () => {
    showKey(config, true);
    apiField("apiKey").focus();
  });
  $("#api-key-clear").addEventListener("click", () => run($("#api-key-clear"), async () => {
    if (!confirm("确定删掉保存的 API Key？")) return;
    config = await call("ai_config_clear_key");
    showKey(config);
    apiResult("已清理密钥");
  }, "清理失败"));
  $("#api-fetch-models").addEventListener("click", () => {
    const button = $("#api-fetch-models");
    button.textContent = "读取中…";
    run(button, async () => {
      try {
        const models = await call("ai_models_fetch", {
          vendor: apiField("vendor").value, baseUrl: apiField("baseUrl").value, apiKey: apiField("apiKey").value,
        });
        apiField("model").value = models.join("|");
        apiResult(`读到 ${models.length} 个模型，删掉不用的，确认后点保存`);
      } catch (e) {
        apiResult(e.message, false);
      } finally {
        button.textContent = "从接口读取";
      }
    });
  });
  $("#cli-fetch-models").addEventListener("click", () => {
    const button = $("#cli-fetch-models");
    button.textContent = "读取中…";
    run(button, async () => {
      try {
        const models = await call("ai_cli_models", { route });
        apiField("cliModel").value = models.join("|");
        apiResult(`读到 ${models.length} 个模型，删掉不用的，确认后点保存`);
      } catch (e) {
        apiResult(e.message, false);
      } finally {
        button.textContent = "从 CLI 读取";
      }
    });
  });
  bind("#api-save", async () => {
    try {
      if (route !== "api") cliModels[route] = apiField("cliModel").value;
      config = await call("ai_config_set", {
        route,
        claudeModel: cliModels.claude,
        codexModel: cliModels.codex,
        agyModel: cliModels.agy,
        vendor: apiField("vendor").value,
        baseUrl: apiField("baseUrl").value,
        model: apiField("model").value,
        maxTokens: apiField("maxTokens").value,
        apiKey: apiField("apiKey").hidden ? null : apiField("apiKey").value,
      });
      fillApi(config);
      apiResult(`已保存，现在走 ${ROUTE_NAMES[config.route]}`);
    } catch (e) {
      apiResult(e.message, false);
    }
  });
  return async () => {
    config = await call("ai_config_get");
    fillApi(config);
    apiResult("");
    $("#api-dialog").showModal();
  };
}

let openApi = null;

// ---------------------------------------------------------------- 播报中的喇叭

const SPEAKER_ICON = `
  <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path fill="currentColor" d="M4 9h4l5-4.5v15L8 15H4z"/><path class="tts-wave tts-wave-1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M16 9a4 4 0 0 1 0 6"/><path class="tts-wave tts-wave-2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M18.5 6.5a7.5 7.5 0 0 1 0 11"/></svg>`;
const FADE_MS = 600;       // 和后台 main.py 的 FADE_MS 一致：声音渐弱、喇叭淡出用同样的时长
const GAP_MS = 800;        // 长文分段朗读时两段之间会短暂停声：停声这么久还没接上才收起喇叭
let speaker = null;
let hideTimer = null;
let leaveTimer = null;

function initSpeaker() {
  const head = document.querySelector(".notebook .table-head");
  if (!head) return;
  speaker = document.createElement("button");
  speaker.type = "button";
  speaker.className = "tts-speaker";
  speaker.title = "正在播报，点一下打断";
  speaker.setAttribute("aria-label", "打断播报");
  speaker.innerHTML = SPEAKER_ICON;
  speaker.hidden = true;
  head.insertBefore(speaker, head.querySelector("[data-widget-fold]"));
  speaker.addEventListener("click", () => {
    if (speaker.classList.contains("is-stopping")) return;
    speaker.classList.add("is-stopping");
    run(null, () => call("narrate_stop"), "打断播报");
  });
}

function renderSpeaker() {
  if (!speaker) return;
  if (state.tts_speaking) {
    clearTimeout(leaveTimer);
    clearTimeout(hideTimer);
    leaveTimer = hideTimer = null;
    if (speaker.hidden || speaker.classList.contains("is-leaving")) {
      speaker.classList.remove("is-stopping", "is-leaving");
      speaker.hidden = false;
      // 先挂上再加 is-on，淡入动画才会生效
      requestAnimationFrame(() => speaker.classList.add("is-on"));
    }
    return;
  }
  if (speaker.hidden || leaveTimer || hideTimer) return;
  // 用户点了打断就直接收；自然停声先等一下，分段朗读的下一段可能马上接上
  const wait = speaker.classList.contains("is-stopping") || !state.narrating ? 0 : GAP_MS;
  leaveTimer = setTimeout(() => {
    leaveTimer = null;
    speaker.classList.remove("is-on");
    speaker.classList.add("is-leaving");
    hideTimer = setTimeout(() => {
      hideTimer = null;
      speaker.hidden = true;
      speaker.classList.remove("is-stopping", "is-leaving");
    }, FADE_MS);
  }, wait);
}

export async function init() {
  openApi = initApi();
  initSpeaker();
  if (document.querySelector("#ai-chat-log, [data-chat-composer]")) {
    chat.init().catch((e) => console.error("AI 对话初始化失败", e));
  }
  const dlg = $("#broadcast-dialog");
  bind("#broadcast-start", async () => {
    const text = await call("broadcast_start", {
      hours: $("[name=hours]", dlg).value,
      minutes: $("[name=minutes]", dlg).value,
    });
    showMessage({ title: "已设置", text });
  }, "错误");
  bind("#broadcast-stop", async () => {
    showMessage({ title: "已停止", text: await call("broadcast_stop") });
  });
  setInterval(render, 15000);
}

export function open(key) {
  if (key === "api") return openApi();
  const dlg = $("#broadcast-dialog");
  $("[name=hours]", dlg).value = "0";
  $("[name=minutes]", dlg).value = "30";
  render();
  dlg.showModal();
}

export function onState(next) {
  state = next;
  chat.setBusy(state.ai_chat_busy);
  render();
  renderSpeaker();
}

function render() {
  const broadcast = state.broadcast || {};
  const active = !!broadcast.active;
  const status = $("#broadcast-status");
  status.textContent = active ? "当前状态：已开启" : "当前状态：未开启";
  status.classList.toggle("on", active);
  setLocked($("#broadcast-stop"), !active);

  const button = extensionButton("ai_voice", "broadcast");
  const chip = topbarChip("broadcast");
  if (!active) {
    if (button) {
      button.textContent = "定时播报";
      button.classList.remove("is-active");
    }
    if (chip) {
      chip.hidden = true;
      document.title = "自动化工具";
    }
    return;
  }
  const remaining = broadcast.next_at - Date.now();
  const text = remaining > 0 ? `${Math.max(1, Math.round(remaining / 60000))}分钟` : "<1分钟";
  if (button) {
    button.textContent = `定时播报(${broadcast.hours}h${broadcast.minutes}m)`;
    button.classList.add("is-active");
  }
  if (chip) {
    chip.hidden = false;
    chip.textContent = `下次播报：${text}`;
    document.title = `自动化工具（${text}）`;
  }
}
