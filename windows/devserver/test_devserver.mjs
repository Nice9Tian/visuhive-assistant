// devserver 的单测：查连接属主（peer_uid.js）、日志里的 token 打码（vite.config.js）。
//   node --test devserver/test_devserver.mjs
// 真连 TCP 的几条只在 Linux 上跑（要 /proc/net/tcp）；打码那条要装了 vite（devserver/node_modules）。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CHECK_PEER_UID, OWNER_GONE, OwnPeerAgent, foreignLocalPeer, procAddress, socketOwnerUid } from "./peer_uid.js";

const linux = process.platform === "linux";

test("只有 Linux 查连接属主", () => {
  assert.equal(CHECK_PEER_UID, linux);
});

test("/proc/net/tcp 的地址按小端 32 位一组解析", () => {
  assert.deepEqual(procAddress("0100007F:4E20"), { bytes: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, 127, 0, 0, 1], port: 20000 });
  assert.deepEqual(procAddress("0000000000000000FFFF00000100007F:0050").bytes, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, 127, 0, 0, 1]);
  assert.deepEqual(procAddress("00000000000000000000000001000000:0016").bytes, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
});

test("按表查属主：IPv4、映射地址写法都认", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peer-uid-"));
  try {
    const table = path.join(dir, "tcp");
    fs.writeFileSync(table, [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:4E20 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1",
      "   1: 0A40A864:9C40 0A40A864:4E21 01 00000000:00000000 00:00000000 00000000  1004        0 2 1",
      // 没有进程持有的连接（inode 0）：uid 是 0，不算数
      "   2: 0A40A864:9C41 0A40A864:4E21 06 00000000:00000000 03:00000000 00000000     0        0 0 3",
      // 后台还没 accept 的连接：inode 0，uid 是监听者的
      "   3: 0100007F:4E20 0100007F:9C44 01 00000000:00000000 00:00000000 00000000  1000        0 0 1",
      "",
    ].join("\n"));
    const tables = [table, path.join(dir, "missing")];
    assert.deepEqual(socketOwnerUid("100.168.64.10", 40000, "::ffff:100.168.64.10", 20001, tables), { readable: true, uid: 1004 });
    assert.deepEqual(socketOwnerUid("100.168.64.10", 40001, "100.168.64.10", 20001, tables), { readable: true, uid: null });
    assert.deepEqual(socketOwnerUid("127.0.0.1", 20000, "127.0.0.1", 40004, tables), { readable: true, uid: 1000 });
    assert.deepEqual(socketOwnerUid("127.0.0.1", 1, "127.0.0.1", 2, [path.join(dir, "missing")]), { readable: false, uid: null });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("本机来的连接查不到属主（对方发完就关）：拒绝；别的机器来的查不到属主：放行", { skip: !linux }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peer-uid-"));
  try {
    const table = path.join(dir, "tcp");
    fs.writeFileSync(table, [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      // Vite 那一端（CLOSE_WAIT）和客户端那一端（FIN_WAIT2，uid、inode 已清成 0）
      "   0: 0100007F:4E21 0100007F:AD2C 08 00000000:00000000 00:00000000 00000000  1000        0 26831537 1",
      "   1: 0100007F:AD2C 0100007F:4E21 05 00000000:00000000 00:00000000 00000000     0        0 0 3",
      "",
    ].join("\n"));
    const local = { remoteAddress: "127.0.0.1", remotePort: 0xAD2C, localAddress: "127.0.0.1", localPort: 0x4E21 };
    assert.equal(foreignLocalPeer(local, [table]), OWNER_GONE);
    const phone = { remoteAddress: "203.0.113.7", remotePort: 51000, localAddress: "127.0.0.1", localPort: 0x4E21 };
    assert.equal(foreignLocalPeer(phone, [table]), null);
    assert.match(foreignLocalPeer(local, [path.join(dir, "missing")]), /读不到/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function listen(handler) {
  return new Promise(resolve => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function get(port, agent) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: "/?token=abc", agent, headers: { Cookie: "winauto_token=abc" } }, res => {
      let body = "";
      res.on("data", d => { body += d; });
      res.on("end", () => resolve(body));
    }).on("error", reject);
  });
}

test("本账号的进程连进来不拒绝", { skip: !linux }, async () => {
  const seen = [];
  const server = net.createServer(socket => { seen.push(foreignLocalPeer(socket)); socket.end(); });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  await new Promise(r => net.connect(server.address().port, "127.0.0.1").on("close", r).on("error", r));
  server.close();
  assert.deepEqual(seen, [null]);
});

test("对面是本账号的后台：照常转发", { skip: !linux }, async () => {
  const server = await listen((req, res) => res.end(`ok ${req.headers.cookie}`));
  const agent = new OwnPeerAgent({ keepAlive: true });
  try {
    assert.equal(await get(server.address().port, agent), "ok winauto_token=abc");
  } finally {
    agent.destroy();
    server.close();
  }
});

test("查不到对面的属主：不发请求，报错", { skip: !linux }, async () => {
  let got = 0;
  const server = await listen((req, res) => { got += 1; res.end("leaked"); });
  const agent = new OwnPeerAgent({ procTables: [] });
  try {
    await assert.rejects(get(server.address().port, agent), /不是本账号的后台/);
    assert.equal(got, 0);
  } finally {
    agent.destroy();
    server.close();
  }
});

test("Vite 日志里的 token 打码", async t => {
  process.env.WINAUTO_PORT ||= "1";
  process.env.WINAUTO_VITE_PORT ||= "2";
  let mod;
  try {
    mod = await import("./vite.config.js");
  } catch (e) {
    return t.skip(`没装 vite：${e.message.split("\n")[0]}`);
  }
  assert.equal(mod.redactToken("http proxy error: /?token=FAKEprobe_42"), "http proxy error: /?token=***");
  assert.equal(mod.redactToken("/detached.html?ext=a&token=x-y_z&dialog=b"), "/detached.html?ext=a&token=***&dialog=b");
  assert.equal(mod.redactToken("\x1b[31mhttp proxy error: /?token=abc\x1b[39m"), "\x1b[31mhttp proxy error: /?token=***\x1b[39m");
});

test("没带 winauto_token Cookie 的请求不由 Vite 发 web/ 文件", async t => {
  process.env.WINAUTO_PORT ||= "1";
  process.env.WINAUTO_VITE_PORT ||= "2";
  let mod;
  try {
    mod = await import("./vite.config.js");
  } catch (e) {
    return t.skip(`没装 vite：${e.message.split("\n")[0]}`);
  }
  assert.equal(mod.hasTokenCookie({ headers: {} }), false);
  assert.equal(mod.hasTokenCookie({ headers: { cookie: "other=1; xwinauto_token=a" } }), false);
  assert.equal(mod.hasTokenCookie({ headers: { cookie: "winauto_token=" } }), false);
  assert.equal(mod.hasTokenCookie({ headers: { cookie: "a=1; winauto_token=abc" } }), true);
});
