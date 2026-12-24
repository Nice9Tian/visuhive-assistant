// 与 backend/server.py 通信的封装。

export async function call(cmd, args = {}) {
  const res = await fetch("/api/call", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cmd, args }),
  });
  const body = await res.json();
  if (!body.ok) throw new Error(body.error);
  return body.result;
}

const listeners = new Map();
const source = new EventSource("/api/events");
let connected = false;

function dispatch(event, data) {
  for (const cb of listeners.get(event) ?? []) cb(data);
}

source.onmessage = (e) => {
  const { event, data } = JSON.parse(e.data);
  dispatch(event, data);
};
source.onopen = () => {
  connected = true;
  const detail = { connected: true, at: Date.now() };
  dispatch("api_connection", detail);
  window.dispatchEvent(new CustomEvent("winauto-api-connection", { detail }));
};
source.onerror = () => {
  connected = false;
  const detail = { connected: false, at: Date.now() };
  dispatch("api_connection", detail);
  window.dispatchEvent(new CustomEvent("winauto-api-connection", { detail }));
};

export function on(event, cb) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(cb);
  return () => listeners.get(event).delete(cb);
}

export function connectionState() {
  return { connected, readyState: source.readyState };
}

export function quickLaunchOptions() {
  return call("quick_launch_options");
}
