// 宿主的「省资源」状态：游戏模式这类扩展请整个界面少占资源，别的扩展按需响应
// （WebBrowser 分页据此暂时关掉原生网页、退出后重建）。宿主不认具体扩展：谁声明、谁响应都是扩展自己的事。
//
// 和 layout.js 的 setHostInsets 一样按来源叠加：任一来源开着就算开；keepAudible（正在出声的保留）要所有来源都允许才生效。
// 状态只在当前页面里；声明方负责在页面重载后按自己的后台状态重新声明。

const sources = new Map();
const listeners = new Set();
let current = Object.freeze({ active: false, keepAudible: true, sources: [] });

function merged() {
  const items = [...sources.values()];
  return Object.freeze({
    active: items.length > 0,
    keepAudible: items.every((item) => item.keepAudible),
    sources: [...sources.keys()].sort(),
  });
}

/** 声明（options 为对象）或撤销（options 为 null）一个来源的省资源请求。返回合并后的状态。 */
export function setResourceSaver(source, options) {
  const key = String(source || "").trim();
  if (!key) throw new Error("省资源请求要写明来源");
  if (options) sources.set(key, { keepAudible: options.keepAudible !== false });
  else sources.delete(key);
  const next = merged();
  if (JSON.stringify(next) === JSON.stringify(current)) return current;
  current = next;
  for (const listener of [...listeners]) {
    try {
      listener(current);
    } catch (error) {
      console.error("省资源订阅者出错", error);
    }
  }
  window.dispatchEvent(new CustomEvent("winauto-resource-saver", { detail: current }));
  return current;
}

/** 当前合并后的状态：{ active, keepAudible, sources } */
export function resourceSaver() {
  return current;
}

/** 订阅变化，返回取消订阅的函数。订阅时不会立刻回调，需要当前状态就先读 resourceSaver()。 */
export function onResourceSaver(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
