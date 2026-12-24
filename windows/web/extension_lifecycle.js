/** 为一组已挂载的网页 Extension 建立幂等、逆序、失败隔离的统一卸载入口。 */
export function createExtensionDisposer(modules, onError = console.error) {
  let active = null;
  return function disposeExtensions(reason = "reload") {
    if (active) return active;
    const entries = [...modules.entries()].reverse();
    modules.clear();
    active = Promise.allSettled(entries.map(async ([id, mod]) => {
      try {
        await mod.dispose?.(reason);
      } catch (error) {
        onError(id, error);
        throw error;
      }
    })).then((results) => ({
      reason,
      count: entries.length,
      failures: results.filter((result) => result.status === "rejected").length,
    }));
    return active;
  };
}
