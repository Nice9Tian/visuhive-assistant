// 顶栏「更新」：不用关掉 WinAuto 就能用上新版本，只重新加载变了的那部分。
//
// 两个来源，定时查：
//   远端：壳 code_update_check 查更新通道的分支有没有新提交（git fetch，不弹登录框；开发模式和纯浏览器里没有）
//   本地：后台 code_changes 比磁盘上的代码和正在运行的版本（开发时直接改了仓库、改了导入插件的文件夹、或者刚拉下来）
// 有一项就在顶栏露出「更新」按钮；点开列出要更新什么、各自怎么生效，用户点「更新」才动手：
//   1. 远端有新提交：壳 code_update_apply 把代码目录更新到那个提交
//   2. 问后台 code_changes 现在差在哪，按最重的一档处理：
//        后台（backend/、根目录共享模块、依赖清单）变了 → 壳 restart_app 重启 WinAuto（启动时装依赖）
//        界面（web/、theme/ 的代码）变了、扩展多了或少了、有扩展没挂上 → 后台重新挂载变了的扩展，页面整体重新加载；
//          动态壁纸的代码（web/wallpaper.html、web/wallpaper/）变了、壁纸又开着，先关掉再打开底图窗口（它是另一个页面）
//        只有扩展变了 → 后台重新挂载这些扩展（连同依赖它们的），页面里就地换掉它们，别的分页不动；
//          换不了（结构变了、旧脚本没有 dispose、init 出错）就改成页面整体重新加载
//   壳本身的新版本只提示要重新安装，不挡其余部分更新。
// 「界面」这一档比的基准是当前页面加载的版本：main.js 每次页面挂好后调后台 code_page_loaded 重新记一次，
// 所以 F5、导入插件之类的重新加载之后，不会再把页面已经用上的改动列成「有更新」。
// 分档规则和后台 backend/code_update.py 一致；远端那份只是更新前的预告，真正怎么做以更新后后台报的为准。
import { $, run, toast } from "./ui.js";

const LOCAL_INTERVAL = 60 * 1000;          // 本地只比文件大小和修改时间，很便宜
const REMOTE_INTERVAL = 30 * 60 * 1000;     // 远端要 git fetch
const REMOTE_FIRST_DELAY = 15 * 1000;       // 启动时壳刚拉过，等界面稳下来再查

// 和后台 extensions.folder_fingerprint 认的一样：这些后缀算代码，test_ 开头的、__pycache__ / node_modules / 点开头的文件夹里的不算
const CODE_SUFFIX = /\.(py|ini|html|js|mjs|cjs|css|png|jpe?g|gif|svg|webp|ico)$/i;
const SKIP_DIR = (dir) => dir === "__pycache__" || dir === "node_modules" || dir.startsWith(".");

/** parts 是按 / 拆开的路径，from 是区域文件夹（extension/<id>、web、theme）之后第一段的下标 */
const isCode = (parts, from) => CODE_SUFFIX.test(parts[parts.length - 1]) && !parts.slice(from, -1).some(SKIP_DIR);

/**
 * 远端改了的文件 → 更新后要做什么（预告）。
 * 返回 { extensions: [扩展 id], deps: [扩展 id], web, backend, shell, other }。
 */
export function classifyFiles(files) {
  const result = { extensions: new Set(), deps: new Set(), web: false, backend: false, shell: false, other: false };
  for (const file of files || []) {
    const rawParts = String(file).split("/");
    const parts = rawParts[0] === "windows" && rawParts.length > 1 ? rawParts.slice(1) : rawParts;
    const name = parts[parts.length - 1];
    if (name.startsWith("test_")) continue;
    // 仓库根目录的公网网页版（web/app、web/server）不属于 Windows 桌面端界面
    if (rawParts[0] === "web" && (rawParts[1] === "app" || rawParts[1] === "server")) {
      result.other = true;
    } else if (parts[0] === "extension" && parts.length > 2) {
      const id = parts[1];
      if (name === "requirements.txt") result.deps.add(id);
      else if (isCode(parts, 2)) result.extensions.add(id);
      else result.other = true;
    } else if ((parts[0] === "web" || parts[0] === "theme") && parts.length > 1) {
      // 界面里的说明文档、数据文件（theme/theme_exception.md 等）后台指纹不看，更新后也不用重新加载页面
      if (isCode(parts, 1)) result.web = true;
      else result.other = true;
    } else if ((parts[0] === "backend" && name.endsWith(".py")) || (parts.length === 1 && (name.endsWith(".py") || name === "requirements.txt"))) {
      result.backend = true;
    } else if (parts[0] === "shell") {
      result.shell = true;
    } else {
      result.other = true;
    }
  }
  return {
    extensions: [...result.extensions].sort(),
    deps: [...result.deps].sort(),
    web: result.web,
    backend: result.backend,
    shell: result.shell,
    other: result.other,
  };
}

const LEVELS = ["none", "extension", "page", "restart"];

/**
 * 子窗口里的条目和整体要做到哪一档。remote 是壳查到的（可能为 null），local 是后台 code_changes 的结果（可能为 null），
 * names 是扩展 id → 显示名。返回 { items: [{ what, how, level }], level, actionable }。
 */
export function describePlan(remote, local, names = new Map(), canSwap = () => true) {
  const label = (id) => names.get(id) || id;
  const items = [];
  let level = "none";
  const raise = (next) => { if (LEVELS.indexOf(next) > LEVELS.indexOf(level)) level = next; };
  const add = (what, how, itemLevel) => {
    items.push({ what, how, level: itemLevel });
    if (LEVELS.includes(itemLevel)) raise(itemLevel);
  };

  const pre = remote?.files?.length ? classifyFiles(remote.files) : null;
  const ext = local?.extensions || { changed: [], added: [], removed: [] };
  const extIds = new Set([...(pre?.extensions || []), ...ext.changed.map((c) => c.id)]);
  const depIds = new Set([...(pre?.deps || []), ...(local?.deps || [])]);
  if (pre) {
    const short = (remote.latest || "").slice(0, 7);
    add(`新版本 ${short}`.trim(), `${remote.branch || ""} 分支，${remote.files.length} 个文件有改动`.trim(), "none");
  }
  // 界面脚本没有 dispose 的扩展不能就地换（extension_host.js 的 canRemount），整页重新加载一次
  const swappable = [...extIds].filter((id) => canSwap(id));
  const reloadable = [...extIds].filter((id) => !canSwap(id));
  if (swappable.length) add(`扩展：${swappable.map(label).join("、")}`, "只重新加载这几个扩展（和依赖它们的扩展），别的分页不动", "extension");
  if (reloadable.length) add(`扩展：${reloadable.map(label).join("、")}`, "它们的界面还不能单独换：页面重新加载一次，后台不重启", "page");
  if (ext.added.length) add(`新扩展：${ext.added.length} 个`, "挂上新扩展，页面重新加载一次（后台不重启）", "page");
  if (ext.removed.length) add(`已删除的扩展：${ext.removed.map((r) => r.name || r.id).join("、")}`, "卸下，页面重新加载一次", "page");
  if (pre?.web || local?.web?.length) add("界面（顶栏、排版、主题）", "页面重新加载一次，后台和正在跑的任务不受影响", "page");
  if (depIds.size) add(`扩展的依赖：${[...depIds].map(label).join("、")}`, "要装新依赖：需要重启 WinAuto", "restart");
  if (pre?.backend || local?.backend?.length) add("后台", "需要重启 WinAuto（自动重启，几秒钟）", "restart");
  if (local?.shell) add(`壳 ${local.shell.running} → ${local.shell.available}`, "壳要重新打包安装才会换新；其余部分照常更新", "reinstall");
  else if (pre?.shell) add("壳的源码", "更新后如果壳的版本号变了，要重新打包安装", "reinstall");
  if (pre?.other && !extIds.size && !pre.web && !pre.backend && !depIds.size) add("文档等其他文件", "不用重新加载", "none");
  const actionable = !!pre || level !== "none";
  return { items, level, actionable };
}

/**
 * main.js 在页面挂好以后调用。call 是后台调用，host 是 extension_host.js（就地换扩展），
 * reloadPage(message, reason) 释放所有扩展后重新加载页面，invoke 是壳命令（没有壳时为空）。
 */
export function setup({ invoke, call, host, reloadPage }) {
  const button = $("#code-update");
  const dialog = $("#code-update-dialog");
  if (!button || !dialog || typeof call !== "function") return null;
  const list = $("#code-update-list");
  const hint = $("#code-update-hint");
  const applyBtn = $("#code-update-apply");
  const recheckBtn = $("#code-update-recheck");
  const hasRemote = typeof invoke === "function";
  let remote = null;
  let local = null;
  let names = new Map();
  let busy = false;

  const plan = () => describePlan(remote, local, names, (id) => host?.canRemount?.(id) ?? true);

  function render() {
    const { items, level, actionable } = plan();
    button.hidden = !items.length;
    button.dataset.level = level;
    button.title = level === "restart" ? "有更新（需要重启）" : "有更新";
    list.replaceChildren(...items.map((item) => {
      const li = document.createElement("li");
      li.dataset.level = item.level;
      const what = document.createElement("span");
      what.className = "what";
      what.textContent = item.what;
      const how = document.createElement("span");
      how.className = "how";
      how.textContent = item.how;
      li.append(what, how);
      return li;
    }));
    applyBtn.disabled = busy || !actionable;
    applyBtn.textContent = level === "restart" ? "更新并重启" : "更新";
    hint.textContent = level === "restart"
      ? "这次更新动到了后台，要重启 WinAuto 才能生效；钉住的窗口会先还原，重启后再贴回来。"
      : actionable ? "不用重启：只重新加载上面列出的部分。" : "";
  }

  async function refreshNames() {
    try {
      const described = await call("extensions_list");
      names = new Map(described.extensions.map((e) => [e.id, e.name]));
    } catch {
      // 名字只是显示用
    }
  }

  async function checkLocal() {
    try {
      local = await call("code_changes");
    } catch (error) {
      console.warn("检查本地改动失败", error);
    }
    render();
  }

  async function checkRemote() {
    if (!hasRemote) return;
    try {
      const result = await invoke("code_update_check");
      remote = result?.mode === "git" && result.files?.length ? result : null;
    } catch (error) {
      // 老壳没有这个命令、没网、凭据不在：不提示，下次再查。上次查到的新版本也不再列：
      // 壳只更新到它最近一次查成功的那个提交，这时点「更新」会被它拒绝
      console.warn("检查更新失败", error);
      remote = null;
    }
    render();
  }

  /** 动态壁纸的底图窗口是另一个页面：它的代码变了，重新加载主页面换不到它，关掉再打开它才用上新代码 */
  async function restartLiveWallpaper(webFiles) {
    if (!hasRemote || !webFiles.some((file) => file === "web/wallpaper.html" || file.startsWith("web/wallpaper/"))) return;
    try {
      if (!await invoke("live_wallpaper_enabled")) return;
      await invoke("set_live_wallpaper", { on: false });
      await invoke("set_live_wallpaper", { on: true });
    } catch (error) {
      // 老壳没有动态壁纸：没有要换的窗口
      console.warn("重开动态壁纸失败", error);
    }
  }

  async function applyUpdate() {
    busy = true;
    render();
    try {
      let applied = "";
      if (remote) {
        await invoke("code_update_apply", { latest: remote.latest });
        applied = (remote.latest || "").slice(0, 7);
        remote = null;
      }
      local = await call("code_changes");
      if (local.restart) {
        if (!hasRemote) throw new Error("后台有改动，需要手动重启 WinAuto 才能生效");
        await invoke("restart_app");
        return;
      }
      const ext = local.extensions;
      const ids = [...ext.changed.map((c) => c.id), ...ext.removed.map((r) => r.id)];
      let pageReason = local.web.length ? "界面有改动" : ext.added.length || ext.removed.length ? "扩展多了或少了" : "";
      if (!ids.length && !pageReason) {
        // 刚拉下来的提交只动了文档之类不用重新加载的文件：告诉用户已经更新到哪个版本，而不是「已是最新」
        const done = applied ? `已更新到 ${applied}` : local.shell ? "代码已是最新" : "已是最新";
        dialog.close();
        toast(local.shell ? `${done}；壳的新版本要重新安装` : done);
        return;
      }
      const result = await call("code_reload", { ids, web: !!pageReason });
      if (result.failed.length) pageReason = "有扩展没加载成功";
      const done = [...result.reloaded, ...result.added];
      const message = {
        title: "更新",
        text: [
          done.length ? `已更新：${done.map((id) => names.get(id) || id).join("、")}` : "已更新",
          ...result.failed.map((f) => `${names.get(f.id) || f.id} 没有加载成功：${f.error}`),
        ].join("\n"),
        level: result.failed.length ? "warning" : "info",
      };
      if (!pageReason) {
        const described = await call("extensions_list");
        const byId = new Map(described.extensions.map((e) => [e.id, e]));
        for (const id of result.reloaded) {
          const swapped = await host.remount(byId.get(id), described).catch((error) => ({ ok: false, reason: error.message }));
          if (!swapped.ok) {
            pageReason = swapped.reason;
            break;
          }
        }
      }
      if (pageReason) {
        await restartLiveWallpaper(local.web);
        await reloadPage(message, "code-update");
        return;
      }
      dialog.close();
      toast(message.text.split("\n")[0]);
      await Promise.all([refreshNames(), checkLocal()]);
    } finally {
      busy = false;
      render();
    }
  }

  button.addEventListener("click", () => {
    render();
    if (!dialog.open) dialog.showModal();
  });
  applyBtn.addEventListener("click", () => run(applyBtn, applyUpdate, "更新"));
  recheckBtn.addEventListener("click", () => run(recheckBtn, async () => {
    await refreshNames();
    await Promise.all([checkLocal(), checkRemote()]);
    if (!plan().items.length) {
      dialog.close();
      toast("已是最新");
    }
  }, "检查更新"));

  refreshNames().then(checkLocal);
  setInterval(checkLocal, LOCAL_INTERVAL);
  if (hasRemote) {
    setTimeout(checkRemote, REMOTE_FIRST_DELAY);
    setInterval(checkRemote, REMOTE_INTERVAL);
  }
  return { checkLocal, checkRemote, applyUpdate, plan };
}

