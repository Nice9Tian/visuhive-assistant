// 界面浏览器测试（web/test_*.cjs、extension/**/test_*.cjs）共用：去哪找 Playwright、开哪个浏览器。
// 测试里写 `const { chromium } = require("<相对路径>/web/testing_browser.cjs")`，其余照旧用 chromium.launch({ channel: "msedge", ... })。
//
// 找 Playwright：
//   - 设了 NODE_PATH：和以前一样 require("playwright")（Windows 上 NODE_PATH 指向装了 Playwright 的目录）。
//   - 没设：用 devserver/node_modules/playwright-core（cd devserver && npm ci），没有再退回 require("playwright")。
// 开哪个浏览器：
//   - 没设 WINAUTO_TEST_CHROME：参数原样交给 Playwright，Windows 上照旧是 Edge（channel "msedge"）。
//   - 设了 WINAUTO_TEST_CHROME=<可执行文件>：去掉 channel，改用这个浏览器（Linux 上 /usr/bin/google-chrome），
//     并加上不碰系统钥匙串的参数。Playwright 每次给它一个新的临时用户目录，关浏览器时删掉。
"use strict";
const path = require("node:path");

function loadPlaywright() {
  if (process.env.NODE_PATH) return require("playwright");
  try {
    return require(path.join(__dirname, "..", "devserver", "node_modules", "playwright-core"));
  } catch (error) {
    if (error.code !== "MODULE_NOT_FOUND") throw error;
  }
  return require("playwright");
}

const playwright = loadPlaywright();
const chrome = process.env.WINAUTO_TEST_CHROME;
const CHROME_ARGS = ["--password-store=basic", "--use-mock-keychain"];

function launchOptions(options = {}) {
  if (!chrome) return options;
  const { channel, ...rest } = options;
  return { ...rest, executablePath: chrome, args: [...(rest.args || []), ...CHROME_ARGS] };
}

const chromium = {
  launch: options => playwright.chromium.launch(launchOptions(options)),
  launchPersistentContext: (userDataDir, options) =>
    playwright.chromium.launchPersistentContext(userDataDir, launchOptions(options)),
};

module.exports = { chromium, launchOptions, playwright };
