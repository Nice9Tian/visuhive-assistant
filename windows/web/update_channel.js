// 设置里的「更新通道」：release（默认）/ beta 二选一，选中的高亮，另一个发灰但仍可点。
// 选择由壳记在用户数据目录的标记文件 update-channel 里，壳下次启动按它拉 release 或 main 分支
// （见 shell/src-tauri/src/main.rs 的 update_channel、shell/README.md）。不进 ui.json：这个设置由壳执行，就由壳自己记。
// 老壳没有 update_channel_get、纯浏览器打开时没有 __TAURI__：整行一直藏着、不报错（和顶栏「动态壁纸」按钮同一套做法）。
import { toast } from "./ui.js";

const CHANNELS = ["release", "beta"];

/** 有壳命令且查询成功才显示这一行；返回是否显示了 */
export async function setup(invoke = window.__TAURI__?.core?.invoke) {
  const label = document.querySelector("#settings-update-channel-label");
  const box = document.querySelector("#settings-update-channel-box");
  const row = document.querySelector("#settings-update-channel");
  if (!label || !box || !row) return false;
  label.hidden = box.hidden = true;
  if (typeof invoke !== "function") return false;

  let current;
  try {
    current = await invoke("update_channel_get");
  } catch {
    return false;
  }
  if (!CHANNELS.includes(current)) return false;

  const buttons = [...row.querySelectorAll("button[data-channel]")];
  const show = () => {
    for (const b of buttons) {
      const on = b.dataset.channel === current;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", String(on));
    }
  };
  show();
  label.hidden = box.hidden = false;

  for (const b of buttons) {
    b.addEventListener("click", async () => {
      const channel = b.dataset.channel;
      if (channel === current) return;
      try {
        await invoke("set_update_channel", { channel });
      } catch (e) {
        toast(`切换更新通道失败：${e?.message || e}`);
        return;
      }
      current = channel;
      show();
    });
  }
  return true;
}
