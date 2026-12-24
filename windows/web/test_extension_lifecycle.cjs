const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");
const { chromium } = require("./testing_browser.cjs");

(async () => {
  const source = await fs.readFile(path.join(__dirname, "extension_lifecycle.js"));
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", req.url === "/" ? "text/html" : "text/javascript");
    res.end(req.url === "/" ? "<!doctype html>" : source);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let browser;
  try {
    browser = await chromium.launch({ channel: "msedge", headless: true });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const value = await page.evaluate(async () => {
      const { createExtensionDisposer } = await import("/extension_lifecycle.js");
      const calls = [], errors = [];
      const modules = new Map([
        ["first", { dispose: async (reason) => calls.push(["first", reason]) }],
        ["middle", { dispose: async (reason) => { calls.push(["middle", reason]); throw new Error("expected"); } }],
        ["last", { dispose: async (reason) => calls.push(["last", reason]) }],
      ]);
      const dispose = createExtensionDisposer(modules, (id, error) => errors.push([id, error.message]));
      const one = dispose("extension-reload");
      const two = dispose("ignored-second-reason");
      return { same: one === two, result: await one, calls, errors, remaining: modules.size };
    });
    assert.equal(value.same, true, "重复卸载必须复用同一个完成承诺");
    assert.deepEqual(value.calls.map(([id]) => id), ["last", "middle", "first"]);
    assert.deepEqual(value.errors, [["middle", "expected"]]);
    assert.deepEqual(value.result, { reason: "extension-reload", count: 3, failures: 1 });
    assert.equal(value.remaining, 0);
    console.log(JSON.stringify({ result: "PASS", checks: ["reverse order", "failure isolation", "idempotency", "registry clear"] }));
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
