import { call, on } from "/api.js";
import * as layout from "/layout.js";

let rules = {};

function apply(snapshot) {
  for (const page of snapshot?.pages || []) {
    if (Object.hasOwn(rules, page.id)) layout.setLayoutParticipation(page.id, rules[page.id]);
  }
}

export async function init() {
  rules = (await call("layout_policy_get")).rules || {};
  on("layout_policy", (change) => {
    rules = { ...(change?.rules || rules) };
    if (change?.widgetId) layout.setLayoutParticipation(change.widgetId, !!change.managed);
  });
  window.addEventListener("winauto-host-snapshot", (event) => apply(event.detail));
}
