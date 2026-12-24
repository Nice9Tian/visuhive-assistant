import { call } from "/api.js";
import { toast, promptText, confirmText } from "/ui.js";

let panel;
let state = null;
let revision = 0;
let lastApplying = "";
let applyingSeq = 0;  // 每次推送改了 applying 就加一：切换请求返回前推送已经到了，就不再用返回值覆盖

const shortName = (device) => device?.name || "没有可用设备";

function setBusy(button, busy) {
  if (button) button.disabled = busy;
}

const connected = (device) => !device?.state || device.state === "active";

function option(device) {
  const item = document.createElement("option");
  item.value = device.id;
  item.textContent = connected(device) ? device.name : `${device.name}（未连接）`;
  return item;
}

function setStatus(text) {
  panel.querySelector(".audio-status").textContent = text;
}

function fillDialog(preset = null) {
  const dialog = document.querySelector("#audio-preset-dialog");
  const form = dialog.querySelector("form");
  const outputs = state.endpoints.filter((item) => item.flow === "output");
  const inputs = state.endpoints.filter((item) => item.flow === "input");
  form.elements.output_id.replaceChildren(...outputs.map(option));
  form.elements.input_id.replaceChildren(...inputs.map(option));
  form.elements.preset_id.value = preset?.id || "";
  form.elements.name.value = preset?.name || "";
  form.elements.output_id.value = preset?.outputId || state.defaults.output?.id || outputs[0]?.id || "";
  form.elements.input_id.value = preset?.inputId || state.defaults.input?.id || inputs[0]?.id || "";
  dialog.showModal();
  form.elements.name.focus();
}

/** 组合的一侧是不是当前默认设备：id 相同，或同一台蓝牙设备（按容器连上的真端点 id 可能和存的不同） */
function sameDevice(id, containerId, device) {
  if (!id || !device) return false;
  return id === device.id || Boolean(containerId && containerId === device.containerId);
}

/** 组合的扬声器、麦克风都等于 Windows 当前默认设备（回读结果），就是当前生效的组合 */
function isCurrent(preset) {
  return sameDevice(preset.outputId, preset.outputContainerId, state.defaults?.output)
    && sameDevice(preset.inputId, preset.inputContainerId, state.defaults?.input);
}

/** 这张卡片上的切换进度：正在连接 / 切换失败；切换成功不留在卡片上 */
function applyingOf(preset) {
  const applying = state.applying;
  return applying && applying.presetId === preset.id && applying.status !== "applied" && applying.message ? applying : null;
}

function presetCard(preset) {
  const card = document.createElement("article");
  card.className = "audio-preset";
  const current = isCurrent(preset);
  card.classList.toggle("is-current", current);
  if (current) card.setAttribute("aria-current", "true");
  const copy = document.createElement("div");
  const title = document.createElement("strong");
  title.textContent = preset.name;
  if (current) {
    const tag = document.createElement("span");
    tag.className = "audio-preset-tag";
    tag.textContent = "当前";
    title.append(tag);
  }
  const details = document.createElement("span");
  details.textContent = `${preset.outputName}  ·  ${preset.inputName}`;
  copy.append(title, details);
  const progress = applyingOf(preset);
  if (progress) {
    const note = document.createElement("span");
    note.className = "audio-preset-note";
    note.dataset.state = progress.status;
    note.textContent = progress.message;
    copy.append(note);
  }
  const actions = document.createElement("div");
  const apply = document.createElement("button");
  apply.type = "button"; apply.textContent = "切换";
  apply.disabled = progress?.status === "pending";
  apply.addEventListener("click", async () => {
    setBusy(apply, true);
    const seq = applyingSeq;
    setStatus(`正在切换到“${preset.name}”…`);
    try {
      const result = await call("audio_preset_apply", { preset_id: preset.id });
      if (result.status === "pending") {
        // 后台在开蓝牙、连设备；结果由状态推送（onState）带回来
        if (seq === applyingSeq) render({ ...state, applying: { presetId: preset.id, status: "pending", message: result.message, notice: result.notice || "" } });
        setStatus(result.notice || "");
        return;
      }
      setStatus([`已切换：${result.output.name} / ${result.input.name}`, result.notice].filter(Boolean).join("；"));
      await refresh();
    } catch (error) {
      setStatus(error.message);
      refresh().catch(() => {});
    } finally { if (apply.isConnected) setBusy(apply, applyingOf(preset)?.status === "pending"); }
  });
  const edit = document.createElement("button");
  edit.type = "button"; edit.textContent = "编辑";
  edit.addEventListener("click", () => fillDialog(preset));
  const remove = document.createElement("button");
  remove.type = "button"; remove.textContent = "删除";
  remove.addEventListener("click", async () => {
    if (!await confirmText({ title: "删除声音组合", text: `删除声音组合“${preset.name}”？`, okLabel: "删除" })) return;
    setBusy(remove, true);
    try { await call("audio_preset_delete", { preset_id: preset.id }); await refresh(); }
    catch (error) { toast(`没有删除：${error.message}`); }
    finally { setBusy(remove, false); }
  });
  actions.append(apply, edit, remove);
  card.append(copy, actions);
  return card;
}

function render(next) {
  if (!next || !panel) return;
  const before = lastApplying;
  state = next;
  const applying = state.applying;
  lastApplying = applying ? `${applying.presetId}|${applying.status}` : "";
  if (lastApplying !== before) applyingSeq += 1;
  // 后台连上并切换完成：状态栏报一句，卡片上的文字清掉、高亮按新的默认设备重算
  if (applying?.status === "applied" && before === `${applying.presetId}|pending`) {
    setStatus([applying.message, applying.notice].filter(Boolean).join("；"));
  }
  panel.querySelector("[data-audio-output]").textContent = shortName(state.defaults.output);
  panel.querySelector("[data-audio-input]").textContent = shortName(state.defaults.input);
  const bluetooth = state.bluetooth || {};
  const bluetoothLabel = bluetooth.available === false ? "不可用" : bluetooth.state === "On" ? "已开启"
    : bluetooth.state === "Off" ? "已关闭" : bluetooth.state || "未知";
  panel.querySelector("[data-bluetooth-state]").textContent = bluetoothLabel;
  const toggle = panel.querySelector("[data-bluetooth-toggle]");
  toggle.disabled = bluetooth.available === false;
  toggle.textContent = bluetooth.state === "On" ? "关闭蓝牙" : "开启蓝牙";
  const note = panel.querySelector("[data-broadcast-note]");
  note.hidden = !state.broadcast?.installed;
  note.textContent = state.broadcast?.installed
    ? "已检测到 NVIDIA Broadcast 虚拟设备。可把它选入组合；Broadcast 内部物理源请在其应用中设为“Default device”，当前没有厂商公开的外部源切换接口。"
    : "";
  const list = panel.querySelector("[data-audio-presets]");
  list.replaceChildren(...state.presets.map(presetCard));
  if (!state.presets.length) {
    const empty = document.createElement("p"); empty.className = "muted";
    empty.textContent = "还没有设备组合。可以标记当前设备，或从列表选择扬声器与麦克风。";
    list.append(empty);
  }
}

async function refresh() {
  const own = ++revision;
  const result = await call("audio_control_get");
  if (own === revision) render(result);
  return result;
}

export function init() {
  panel = document.querySelector(".audio-panel");
  const dialog = document.querySelector("#audio-preset-dialog");
  const form = dialog.querySelector("form");
  panel.querySelector("[data-audio-refresh]").addEventListener("click", async (event) => {
    // 先存下按钮：await 之后 event.currentTarget 已是 null，按钮会一直停在禁用
    const button = event.currentTarget;
    setBusy(button, true);
    try { await refresh(); setStatus("设备状态已刷新"); }
    catch (error) { setStatus(error.message); }
    finally { setBusy(button, false); }
  });
  panel.querySelector("[data-preset-new]").addEventListener("click", () => state && fillDialog());
  panel.querySelector("[data-preset-current]").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    const name = await promptText({ title: "标记当前设备", label: "给当前扬声器和麦克风组合起一个名称" });
    if (!name) return;
    setBusy(button, true);
    try { await call("audio_preset_mark_current", { name }); await refresh(); }
    catch (error) { toast(`没有标记：${error.message}`); }
    finally { setBusy(button, false); }
  });
  panel.querySelector("[data-bluetooth-toggle]").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    const enabled = state?.bluetooth?.state !== "On";
    const verb = enabled ? "开启" : "关闭";
    if (!await confirmText({ title: `${verb}蓝牙`, text: `${verb}蓝牙？当前蓝牙设备可能会${enabled ? "重新连接" : "断开"}。`, okLabel: verb })) return;
    setBusy(button, true);
    panel.querySelector(".audio-status").textContent = `正在${enabled ? "开启" : "关闭"}蓝牙…`;
    try { await call("audio_bluetooth_set", { enabled }); await refresh(); panel.querySelector(".audio-status").textContent = `蓝牙已${enabled ? "开启" : "关闭"}`; }
    catch (error) { panel.querySelector(".audio-status").textContent = error.message; }
    finally { setBusy(button, false); }
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = form.querySelector('[type="submit"]'); setBusy(submit, true);
    try {
      await call("audio_preset_save", { name: form.elements.name.value.trim(),
        output_id: form.elements.output_id.value, input_id: form.elements.input_id.value,
        preset_id: form.elements.preset_id.value });
      dialog.close(); await refresh();
    } catch (error) { toast(`组合没有保存：${error.message}`); }
    finally { setBusy(submit, false); }
  });
  refresh().catch((error) => { panel.querySelector(".audio-status").textContent = error.message; });
}

export function onState(next) {
  if (next?.audioControl) render(next.audioControl);
}
