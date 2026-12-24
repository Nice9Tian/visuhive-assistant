// 定时关机/待机子窗口。

import { call } from "/api.js";
import { $, bind, showMessage } from "/ui.js";

export function init() {
  const dlg = $("#shutdown-dialog");
  bind("#shutdown-ok", async () => {
    const text = await call("scheduled_shutdown", {
      hours: $("[name=hours]", dlg).value,
      minutes: $("[name=minutes]", dlg).value,
      action: $("[name=action]", dlg).value,
    });
    dlg.close();
    showMessage({ title: "已设置", text });
  }, "错误");
}

export function open() {
  const dlg = $("#shutdown-dialog");
  $("[name=hours]", dlg).value = "00";
  $("[name=minutes]", dlg).value = "00";
  $("[name=action]", dlg).value = "Shutdown";
  dlg.showModal();
}
