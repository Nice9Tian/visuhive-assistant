// 依次跑仓库里全部的界面 Node 测试：web/test_*.cjs 和 extension/**/test_*.cjs。
// 每个文件单独起一个 node 进程（工作目录是仓库根），按退出码记通过 / 失败，日志写进 --out 目录。
//
//   node devserver/run_browser_tests.mjs [--root <仓库根>] [--out <日志目录>] [--timeout <秒>] [过滤子串...]
//
// 浏览器和 Playwright 怎么找，见 web/testing_browser.cjs（WINAUTO_TEST_CHROME、NODE_PATH）。
// 只是个循环，不改测试的行为；Windows 上和以前一个个手跑等价。
// 非 Windows 上没设 GLOW_PROBE 时，只能在 Windows 跑的测试（要壳编译出的 telemetry_probe.exe）记为「跳过」，不去跑。
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
function option(name, fallback) {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const value = args[i + 1];
  args.splice(i, 2);
  return value;
}
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(option("--root", path.join(here, "..")));
const out = path.resolve(option("--out", path.join(root, "artifacts", "browser-tests")));
const timeoutMs = Number(option("--timeout", "300")) * 1000;
const filters = args;

// 只能在 Windows 上跑的测试：要 Win32 遥测探针 shell/src-tauri/target/debug/telemetry_probe.exe。
// 在 Linux 上硬跑，test_native_audio.cjs 起探针失败后不退出，要等满超时。
const WINDOWS_ONLY = /^extension\/glow\/test_native_[^/]*\.cjs$/;
function skipReason(rel) {
  if (process.platform !== "win32" && !process.env.GLOW_PROBE && WINDOWS_ONLY.test(rel)) {
    return "要 Win32 遥测探针 telemetry_probe.exe，只在 Windows 上跑（或设 GLOW_PROBE）";
  }
  return null;
}

function findTests(dir, nested) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "__pycache__" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (nested) found.push(...findTests(full, true));
    } else if (/^test_.*\.cjs$/.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
}

const tests = [...findTests(path.join(root, "web"), false), ...findTests(path.join(root, "extension"), true)]
  .map(file => path.relative(root, file).split(path.sep).join("/"))
  .filter(rel => !filters.length || filters.some(f => rel.includes(f)))
  .sort();

fs.mkdirSync(out, { recursive: true });

function runOne(rel) {
  return new Promise(resolve => {
    const started = Date.now();
    const log = fs.createWriteStream(path.join(out, rel.replace(/[\\/]/g, "__") + ".log"));
    // POSIX 上让测试自成一个进程组，超时时连同它起的 Python、浏览器一起结束，不留孤儿进程。
    const posix = process.platform !== "win32";
    const child = spawn(process.execPath, [rel], { cwd: root, env: process.env, windowsHide: true, detached: posix });
    const kill = () => {
      try {
        if (posix) process.kill(-child.pid, "SIGTERM");
        else child.kill();
      } catch {}
    };
    let tail = "";
    const keep = chunk => {
      log.write(chunk);
      tail = (tail + chunk.toString()).slice(-1500);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => {
      keep(`\n[runner] 超过 ${timeoutMs / 1000} 秒，结束测试进程\n`);
      kill();
    }, timeoutMs);
    // 测试自己退出后，POSIX 上把它没收干净的子进程（同一进程组）也结束掉。
    child.on("exit", () => {
      if (posix) kill();
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      log.end();
      resolve({ rel, code, signal, seconds: (Date.now() - started) / 1000, tail });
    });
  });
}

const results = [];
const skipped = [];
for (const rel of tests) {
  const reason = skipReason(rel);
  if (reason) {
    skipped.push(rel);
    console.log(`SKIP  ${rel}  (${reason})`);
    continue;
  }
  const r = await runOne(rel);
  results.push(r);
  const status = r.code === 0 ? "PASS" : "FAIL";
  console.log(`${status}  ${rel}  (exit ${r.code ?? r.signal}, ${r.seconds.toFixed(1)}s)`);
  if (r.code !== 0) console.log(r.tail.split("\n").slice(-12).map(line => "      " + line).join("\n"));
}
const failed = results.filter(r => r.code !== 0);
console.log(`\n${results.length + skipped.length} 个测试文件：${results.length - failed.length} 通过，${failed.length} 失败，${skipped.length} 跳过。日志在 ${out}`);
for (const r of failed) console.log(`  失败：${r.rel}`);
process.exitCode = failed.length ? 1 : 0;
