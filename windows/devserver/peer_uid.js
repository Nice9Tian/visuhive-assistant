// 查一条本机 TCP 连接的另一端属于哪个账号（uid），只在 Linux 上有效（读 /proc/net/tcp、/proc/net/tcp6）。
//
// 为什么要查：浏览器的 Cookie 只按主机名隔离、不按端口，同一台 Ubuntu 上别的账号在同一个 IP 的别的端口起个页面，
// 用户一打开就会收到 winauto_token。这里让它拿到了也用不上：
//   - 进 Vite 的连接，如果来自本机（/proc 里查得到对方那一端），必须是本账号的进程；手机、别的电脑经 Tailscale 来的照常放行。
//   - Vite 连后台时，先确认 127.0.0.1:$WINAUTO_PORT 上听着的是本账号的进程，再把请求（带 Cookie、?token=）发过去；
//     后台没起来、端口被别的账号占着时一个字节都不发，直接回 502。
// 后台自己也查一遍（backend/server.py 的 peer_uid），别的账号直连后台同样被拒。
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";

export const CHECK_PEER_UID = process.platform === "linux" && typeof process.getuid === "function";

// 地址统一成 16 字节（IPv4 写成 ::ffff:a.b.c.d 的形式），比较时不用管 IPv4、IPv6、映射地址的写法差别
function ipBytes(ip) {
  ip = String(ip || "").replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (net.isIPv4(ip)) return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...ip.split(".").map(Number)];
  if (!net.isIPv6(ip)) return null;
  let tail = [];
  const v4 = ip.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    tail = v4[1].split(".").map(Number);
    ip = ip.slice(0, -v4[1].length) + "0:0";
  }
  const [head, rest] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = rest === undefined ? [] : (rest ? rest.split(":") : []);
  const groups = rest === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  const bytes = groups.flatMap(g => { const n = parseInt(g || "0", 16); return [n >> 8, n & 0xff]; });
  if (tail.length) bytes.splice(12, 4, ...tail);
  return bytes;
}

function sameAddress(a, b) {
  return a && b && a.length === 16 && b.length === 16 && a.every((x, i) => x === b[i]);
}

// /proc/net/tcp(6) 的「十六进制地址:十六进制端口」：地址按 32 位一组、主机字节序（小端）存
export function procAddress(text) {
  const [hex, portHex] = text.split(":");
  const raw = [];
  for (let i = 0; i < hex.length; i += 8) {
    const word = hex.slice(i, i + 8).match(/../g).map(h => parseInt(h, 16)).reverse();
    raw.push(...word);
  }
  const bytes = raw.length === 4 ? [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...raw] : raw;
  return { bytes, port: parseInt(portHex, 16) };
}

// 本地地址 local、对端地址 remote 的那条连接属于哪个 uid。
// 返回 { readable: 读到了 /proc 的表没有, uid: 查到的 uid 或 null }
export function socketOwnerUid(localIp, localPort, remoteIp, remotePort,
  tables = ["/proc/net/tcp", "/proc/net/tcp6"]) {
  const la = ipBytes(localIp), ra = ipBytes(remoteIp);
  // 表里的端口写成 4 位大写十六进制（%04X）
  const localSuffix = ":" + Number(localPort).toString(16).toUpperCase().padStart(4, "0");
  const remoteSuffix = ":" + Number(remotePort).toString(16).toUpperCase().padStart(4, "0");
  let readable = false;
  for (const table of tables) {
    let text;
    try {
      text = fs.readFileSync(table, "ascii");
    } catch {
      continue;
    }
    readable = true;
    // 表里是整台机器（所有账号）的连接，可能有几千行：先比端口的十六进制文本，对上了才解析地址
    for (const line of text.split("\n").slice(1)) {
      if (!line.includes(localSuffix)) continue;
      const f = line.trim().split(/\s+/);
      if (f.length < 10 || !f[1].endsWith(localSuffix) || !f[2].endsWith(remoteSuffix)) continue;
      // uid 和 inode 都是 0：对方已经关掉的连接（TIME_WAIT、FIN_WAIT2 的残留），内核不记属主，不能拿来认人。
      // 后台还没 accept 的连接 inode 也是 0，但 uid 照抄监听它的进程（Vite 连后台时查的正是这一行），照常认
      if (f[7] === "0" && f[9] === "0") continue;
      const l = procAddress(f[1]), r = procAddress(f[2]);
      if (sameAddress(l.bytes, la) && sameAddress(r.bytes, ra)) {
        return { readable, uid: Number(f[7]) };
      }
    }
  }
  return { readable, uid: null };
}

function isOwnAddress(ip) {
  const want = ipBytes(ip);
  if (!want) return false;
  if (want.slice(0, 13).every((x, i) => x === [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 127][i])) return true;
  return Object.values(os.networkInterfaces()).flat().some(a => sameAddress(ipBytes(a.address), want));
}

// 本机来的连接查不到属主、/proc 又读得到：多半是对方发完就关了（内核随即把那一行的 uid、inode 清成 0），
// 也可能是别的账号故意这样做来混过检查。一样拒绝；vite.config.js 不为它打日志（start.sh 探端口时每次都这样连一下）。
export const OWNER_GONE = "本机连接查不到属主（对方可能已经关了）";

// 连进来的 socket：对方是本机别的账号、或是本机上查不到属主的连接，就返回说明文字（该拒绝），否则 null。
// tables 只给测试用：换成别的表文件
export function foreignLocalPeer(socket, tables) {
  if (!CHECK_PEER_UID) return null;
  const { readable, uid } = socketOwnerUid(socket.remoteAddress, socket.remotePort, socket.localAddress, socket.localPort,
    tables);
  if (uid === process.getuid()) return null;
  if (uid !== null) return `uid=${uid}`;
  // 查不到属主：对方不是本机地址（手机、别的电脑经 Tailscale）才放行，本机来的一律拒绝。
  // 只看 /proc 读不读得到不够：别的账号发完请求立刻关连接，属主就查不到了，请求却已经在 Vite 手里
  if (!isOwnAddress(socket.remoteAddress)) return null;
  return readable ? OWNER_GONE : "查不到属主的本机连接（读不到 /proc/net/tcp）";
}

// 只把连接交给「对面是本账号的进程」的 http.Agent：connect 之后先查 uid，过了才交给 http 去发请求。
export class OwnPeerAgent extends http.Agent {
  // procTables 只给测试用：换成别的表文件
  constructor(options = {}) {
    super(options);
    this.procTables = options.procTables;
  }

  createConnection(options, callback) {
    const socket = net.connect({ host: options.host, port: options.port });
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      if (err) {
        socket.destroy();
        callback(err);
      } else {
        callback(null, socket);
      }
    };
    socket.once("error", finish);
    socket.once("connect", () => {
      socket.removeListener("error", finish);
      const { uid } = socketOwnerUid(socket.remoteAddress, socket.remotePort, socket.localAddress, socket.localPort,
        this.procTables);
      if (uid === process.getuid()) return finish(null);
      finish(new Error(`127.0.0.1:${options.port} 上听着的不是本账号的后台（${uid === null ? "查不到属主" : `uid=${uid}`}），不转发`));
    });
    return undefined;
  }
}
