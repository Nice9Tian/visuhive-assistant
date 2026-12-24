"""开发用选项和跨平台：WINAUTO_PORT、WINAUTO_DEV_TOKEN_FILE、虚拟桌面、非 Windows 上跳过导入不了的扩展。

Windows 和 Linux 上都要能跑。缺省（这些环境变量都没设）时 Windows 的行为不能变，这里也一并断言。
"""
import io
import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

import desktop
import extensions
import native
import registry
import server

BACKEND = Path(__file__).resolve().parent
VIRTUAL_VARS = ("WINAUTO_VIRTUAL_DESKTOP", "WINAUTO_VIRTUAL_WALLPAPER")


def _without(*names):
    return {k: v for k, v in os.environ.items() if k not in names}


class PortTests(unittest.TestCase):
    def test_unset_means_os_picked_port(self):
        self.assertEqual(server.listen_port(""), 0)
        with patch.dict(os.environ, _without("WINAUTO_PORT"), clear=True):
            self.assertEqual(server.listen_port(), 0)

    def test_fixed_port(self):
        self.assertEqual(server.listen_port("8123"), 8123)
        with patch.dict(os.environ, {"WINAUTO_PORT": " 9001 "}):
            self.assertEqual(server.listen_port(), 9001)

    def test_bad_port_refuses_to_start(self):
        for bad in ("abc", "0", "65536", "-1", "80.5"):
            with self.subTest(bad=bad), self.assertRaises(SystemExit):
                server.listen_port(bad)

    def test_fixed_port_server_binds_loopback_only(self):
        srv = server._FixedPortServer(("127.0.0.1", 0), server.Handler)
        try:
            self.assertEqual(srv.server_address[0], "127.0.0.1")
        finally:
            srv.server_close()
        # Windows 上 SO_REUSEADDR 会让别的进程也能绑同一个端口，固定端口时必须关掉
        self.assertEqual(server._FixedPortServer.allow_reuse_address, sys.platform != "win32")


class TokenFileTests(unittest.TestCase):
    def test_unset_gives_fresh_random_token(self):
        with patch.dict(os.environ, _without("WINAUTO_DEV_TOKEN_FILE"), clear=True):
            a, b = server.load_token(), server.load_token()
        self.assertNotEqual(a, b)
        self.assertGreaterEqual(len(a), 32)

    def test_missing_file_is_created_then_reused(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "sub" / "dev-token"
            out = io.StringIO()
            with redirect_stdout(out):
                token = server.load_token(str(path))
            self.assertTrue(path.is_file())
            self.assertEqual(path.read_text(encoding="utf-8").strip(), token)
            self.assertRegex(token, r"^[A-Za-z0-9_-]{32}$")
            self.assertNotIn(token, out.getvalue(), "token 不能打印到日志里")
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            with redirect_stdout(io.StringIO()):
                self.assertEqual(server.load_token(str(path)), token)
                with patch.dict(os.environ, {"WINAUTO_DEV_TOKEN_FILE": str(path)}):
                    self.assertEqual(server.load_token(), token)

    def test_empty_file_gets_a_new_token(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "dev-token"
            path.write_text("\n", encoding="utf-8")
            if os.name == "posix":
                os.chmod(path, 0o644)
            with redirect_stdout(io.StringIO()):
                token = server.load_token(str(path))
            self.assertTrue(token)
            self.assertEqual(path.read_text(encoding="utf-8").strip(), token)
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

    def test_bad_content_refuses_to_start_without_echoing_it(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "dev-token"
            for bad in ("short", "has space in it 1234567", "semi;colon_0123456789"):
                path.write_text(bad, encoding="utf-8")
                with self.subTest(bad=bad), self.assertRaises(SystemExit) as caught:
                    server.load_token(str(path))
                self.assertNotIn(bad, str(caught.exception.code))


class VirtualDesktopTests(unittest.TestCase):
    def setUp(self):
        desktop._frost_cache.clear()
        desktop._offset_cache.clear()
        self.addCleanup(desktop._frost_cache.clear)

    @unittest.skipUnless(sys.platform == "win32", "只在 Windows 上：两个变量都没设时照旧读注册表")
    def test_windows_without_vars_reads_real_desktop(self):
        with patch.dict(os.environ, _without(*VIRTUAL_VARS), clear=True):
            self.assertIsNone(desktop.virtual_desktop())
            self.assertNotIn("virtual", desktop.wallpaper_info())

    @unittest.skipIf(sys.platform == "win32", "非 Windows：没设变量也是虚拟桌面")
    def test_other_platforms_default_to_1920x1080_plain_image(self):
        with patch.dict(os.environ, _without(*VIRTUAL_VARS), clear=True):
            info = desktop.wallpaper_info()
        self.assertEqual(info["desktop"], {"width": 1920, "height": 1080})
        self.assertTrue(info["available"])
        self.assertTrue(info["virtual"])

    def test_size_only_uses_generated_plain_image(self):
        from PIL import Image
        with patch.dict(os.environ, {**_without(*VIRTUAL_VARS), "WINAUTO_VIRTUAL_DESKTOP": "640x360"}, clear=True):
            info = desktop.wallpaper_info()
            self.assertEqual(info["desktop"], {"width": 640, "height": 360})
            self.assertEqual((info["width"], info["height"]), (640, 360))
            self.assertEqual(info["style"], "fill")
            self.assertTrue(info["available"])
            self.assertIsNone(desktop.wallpaper_file())
            # 没给尺寸就按整块虚拟桌面出图；虚拟桌面不截屏校准
            with patch.object(desktop, "_capture_desktop", side_effect=AssertionError("虚拟桌面不该截屏")):
                data = desktop.frosted(0, 0, 0)
        with Image.open(io.BytesIO(data)) as im:
            self.assertEqual(im.format, "JPEG")
            self.assertEqual(im.size, (640, 360))
            r, g, b = im.convert("RGB").getpixel((320, 180))
        for got, want in zip((r, g, b), desktop.VIRTUAL_BACKGROUND):
            self.assertLessEqual(abs(got - want), 3)

    def test_wallpaper_file_is_used_and_versioned(self):
        from PIL import Image
        with tempfile.TemporaryDirectory() as folder:
            wall = Path(folder) / "wall.png"
            Image.new("RGB", (800, 400), (200, 30, 40)).save(wall)
            env = {**_without(*VIRTUAL_VARS), "WINAUTO_VIRTUAL_DESKTOP": "1280X720", "WINAUTO_VIRTUAL_WALLPAPER": str(wall)}
            with patch.dict(os.environ, env, clear=True):
                info = desktop.wallpaper_info()
                self.assertEqual((info["width"], info["height"]), (800, 400))
                self.assertEqual(info["desktop"], {"width": 1280, "height": 720})
                self.assertEqual(desktop.wallpaper_file(), wall)
                with patch.object(desktop, "_capture_desktop", side_effect=AssertionError("虚拟桌面不该截屏")):
                    data = desktop.frosted(200, 100, 5, calibrated=True)
                with Image.open(io.BytesIO(data)) as im:
                    self.assertEqual(im.size, (200, 100))
                    r, g, b = im.convert("RGB").getpixel((100, 50))
                self.assertGreater(r, 150)
                self.assertLess(g, 80)
                # 换了图，版本号跟着变，页面拿到的是新图
                time.sleep(0.01)
                Image.new("RGB", (800, 400), (10, 200, 40)).save(wall)
                os.utime(wall, ns=(time.time_ns(), time.time_ns() + 10_000_000))
                self.assertNotEqual(desktop.wallpaper_info()["version"], info["version"])

    def test_bad_values_fall_back_without_raising(self):
        env = {**_without(*VIRTUAL_VARS), "WINAUTO_VIRTUAL_DESKTOP": "huge", "WINAUTO_VIRTUAL_WALLPAPER": "/no/such/file.png"}
        with patch.dict(os.environ, env, clear=True), redirect_stdout(io.StringIO()):
            info = desktop.wallpaper_info()
        self.assertEqual(info["desktop"], {"width": 1920, "height": 1080})
        self.assertTrue(info["available"])
        self.assertTrue(info["version"].startswith("virtual-"))


@unittest.skipIf(sys.platform == "win32", "Windows 上这些是真的原生对话框")
class NativeOffWindowsTests(unittest.TestCase):
    def test_native_calls_say_unsupported(self):
        for call in (lambda: native.pick_file(), lambda: native.pick_folder(), lambda: native.save_file(),
                     lambda: native.set_clipboard("x"), lambda: native.open_path(str(BACKEND))):
            with self.assertRaisesRegex(registry.UserError, "本机不支持"):
                call()

    def test_watch_shell_is_a_no_op(self):
        with patch.dict(os.environ, {"WINAUTO_PARENT_PID": "1"}):
            server.watch_shell()   # 不建监视线程，不碰 kernel32


class PlatformSkipTests(unittest.TestCase):
    def _manifest(self, folder, ext_id, code, requires=""):
        base = Path(folder) / ext_id
        base.mkdir()
        (base / "main.py").write_text(code, encoding="utf-8")
        manifest = base / "extension.ini"
        manifest.write_text(f"[extension]\nid = {ext_id}\nshell = >=0.0.0\nmodule = main.py\nrequires = {requires}\n",
                            encoding="utf-8")
        return manifest

    def _mount(self, windows):
        ids = ("zzwinonly", "zzneedswin", "zzportable")
        self.addCleanup(lambda: [extensions._extensions.pop(i, None) for i in ids])
        with tempfile.TemporaryDirectory() as folder:
            paths = [
                self._manifest(folder, "zzwinonly", "import zz_no_such_win32_module\n"),
                self._manifest(folder, "zzneedswin", "", requires="zzwinonly"),
                self._manifest(folder, "zzportable", ""),
            ]
            with patch.object(extensions, "IS_WINDOWS", windows), \
                    patch("extensions.registry.notify") as notify, redirect_stdout(io.StringIO()) as out, \
                    patch("traceback.print_exc"):
                added = extensions.mount(paths)
        return {i: extensions._extensions[i] for i in ids}, added, notify, out.getvalue()

    def test_off_windows_unimportable_extension_is_skipped_quietly(self):
        exts, added, notify, log = self._mount(windows=False)
        self.assertEqual(exts["zzwinonly"].status, "skipped")
        self.assertIn("zz_no_such_win32_module", exts["zzwinonly"].error)
        self.assertEqual(exts["zzneedswin"].status, "skipped")
        self.assertEqual(exts["zzportable"].status, "mounted")
        self.assertEqual(added, ["zzportable"])
        notify.assert_not_called()
        self.assertIn("跳过 zzwinonly", log)
        statuses = {e["id"]: e["status"] for e in extensions.describe()["extensions"]}
        self.assertEqual(statuses["zzwinonly"], "skipped")

    def test_off_windows_code_errors_are_still_failures(self):
        ids = ("zzsyntax", "zzboom", "zzwindll")
        self.addCleanup(lambda: [extensions._extensions.pop(i, None) for i in ids])
        with tempfile.TemporaryDirectory() as folder:
            paths = [
                self._manifest(folder, "zzsyntax", "def broken(:\n"),
                self._manifest(folder, "zzboom", "raise RuntimeError('boom')\n"),
                # Win32 专用的写法在别的平台上是 AttributeError：照旧跳过
                self._manifest(folder, "zzwindll", "import ctypes\nctypes.zz_no_such_WinDLL\n"),
            ]
            with patch.object(extensions, "IS_WINDOWS", False), \
                    patch("extensions.registry.notify") as notify, redirect_stdout(io.StringIO()), \
                    patch("traceback.print_exc"):
                extensions.mount(paths)
        statuses = {i: extensions._extensions[i].status for i in ids}
        self.assertEqual(statuses, {"zzsyntax": "failed", "zzboom": "failed", "zzwindll": "skipped"})
        notify.assert_called_once()

    def test_on_windows_it_is_still_a_mount_failure(self):
        exts, added, notify, _ = self._mount(windows=True)
        self.assertEqual(exts["zzwinonly"].status, "failed")
        self.assertEqual(exts["zzneedswin"].status, "failed")
        self.assertEqual(exts["zzportable"].status, "mounted")
        notify.assert_called_once()


class PeerUidTests(unittest.TestCase):
    """Linux 上后台只接受本账号（同 uid）的连接；Windows 上没有这道校验。"""

    def test_only_linux_checks(self):
        self.assertEqual(server.CHECK_PEER_UID, sys.platform.startswith("linux"))

    def test_proc_address_parsing(self):
        self.assertEqual(server._proc_addr("0100007F:4E20"), (server._plain_ip("127.0.0.1"), 20000))
        self.assertEqual(server._proc_addr("0000000000000000FFFF00000100007F:0050"), (server._plain_ip("127.0.0.1"), 80))
        self.assertEqual(server._proc_addr("00000000000000000000000001000000:0016"), (server._plain_ip("::1"), 22))
        self.assertEqual(server._proc_addr("0A40A8C0:1F90"), (server._plain_ip("192.168.64.10"), 8080))

    def test_owner_lookup_in_table(self):
        with tempfile.TemporaryDirectory() as folder:
            table = Path(folder) / "tcp"
            table.write_text(
                "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
                "   0: 0100007F:4E20 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1\n"
                "   1: 0100007F:9C40 0100007F:4E20 01 00000000:00000000 00:00000000 00000000  1004        0 2 1\n"
                "   2: 0100007F:4E20 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 3 1\n"
                # 没有进程持有的行（inode 0，比如 TIME_WAIT、FIN_WAIT2）uid 是 0，不算数
                "   3: 0100007F:9C42 0100007F:4E20 06 00000000:00000000 03:00000000 00000000     0        0 0 3\n"
                "   4: 0100007F:9C43 0100007F:4E20 05 00000000:00000000 03:00000000 00000000     0        0 0 3\n"
                # 还在 accept 队列里的连接：inode 0，uid 是监听者的
                "   5: 0100007F:4E20 0100007F:9C44 01 00000000:00000000 00:00000000 00000000  1000        0 0 1\n",
                encoding="ascii")
            tables = (str(table), str(Path(folder) / "missing"))
            # 连到 20000 的客户端（端口 40000）属于 uid 1004
            self.assertEqual(server.socket_owner_uid(("127.0.0.1", 40000), ("127.0.0.1", 20000), tables), 1004)
            self.assertEqual(server.socket_owner_uid(("::ffff:127.0.0.1", 20000), ("127.0.0.1", 40000), tables), 1000)
            self.assertIsNone(server.socket_owner_uid(("127.0.0.1", 40001), ("127.0.0.1", 20000), tables))
            self.assertIsNone(server.socket_owner_uid(("127.0.0.1", 40002), ("127.0.0.1", 20000), tables))
            self.assertIsNone(server.socket_owner_uid(("127.0.0.1", 40003), ("127.0.0.1", 20000), tables))
            self.assertEqual(server.socket_owner_uid(("127.0.0.1", 20000), ("127.0.0.1", 40004), tables), 1000)

    def test_other_accounts_are_refused(self):
        srv = server._LocalServer(("127.0.0.1", 0), server.Handler)
        try:
            with (patch.object(server, "CHECK_PEER_UID", True),
                  patch.object(server.os, "getuid", create=True, return_value=1000),
                  redirect_stdout(io.StringIO()) as out):
                # closed：对方连上就关了（查不到属主），断开但不提示
                for uid, closed, allowed in ((1000, False, True), (1004, False, False), (None, False, False), (None, True, False)):
                    with (self.subTest(uid=uid, closed=closed), patch.object(server, "peer_uid", return_value=uid),
                          patch.object(server, "_peer_closed", return_value=closed)):
                        self.assertEqual(srv.verify_request(None, ("127.0.0.1", 40000)), allowed)
            self.assertIn("uid=1004", out.getvalue())
            self.assertEqual(out.getvalue().count("[server]"), 2)
            with patch.object(server, "CHECK_PEER_UID", False), patch.object(server, "peer_uid", side_effect=AssertionError):
                self.assertTrue(srv.verify_request(None, ("127.0.0.1", 40000)))   # Windows：不查
        finally:
            srv.server_close()

    @unittest.skipUnless(sys.platform.startswith("linux"), "只有 Linux 有 /proc/net/tcp")
    def test_real_loopback_connection_is_own_uid(self):
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            with socket.create_connection(listener.getsockname()) as client:
                conn, address = listener.accept()
                with conn:
                    self.assertEqual(server.peer_uid(conn, address), os.getuid())
                    self.assertEqual(address, client.getsockname())


class ServerProcessTests(unittest.TestCase):
    """真起一个后台进程：固定端口、token 文件、经 /?token= 换 Cookie、调命令、取虚拟桌面的磨砂底图。"""

    def test_dev_options_end_to_end(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            data = Path(folder) / "data"
            token_file = data / "dev-token"
            empty_registry = Path(folder) / "extensions.ini"
            empty_registry.write_text("[builtin]\n", encoding="utf-8")
            env = {**_without("WINAUTO_PARENT_PID", *VIRTUAL_VARS), "WINAUTO_DATA_DIR": str(data), "WINAUTO_PORT": str(port),
                   "WINAUTO_DEV_TOKEN_FILE": str(token_file), "WINAUTO_NO_STARTUP": "1",
                   "WINAUTO_EXT_REGISTRY": str(empty_registry), "WINAUTO_VIRTUAL_DESKTOP": "320x200",
                   "PYTHONIOENCODING": "utf-8"}
            proc = subprocess.Popen([sys.executable, str(BACKEND / "server.py")], env=env, cwd=folder,
                                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    text=True, encoding="utf-8", errors="replace")
            try:
                ready = ""
                lines = []
                deadline = time.monotonic() + 60
                while time.monotonic() < deadline:
                    line = proc.stdout.readline()
                    if not line:
                        break
                    lines.append(line)
                    if line.startswith("WINAUTO_READY "):
                        ready = line.split(" ", 1)[1].strip()
                        break
                self.assertTrue(ready, "".join(lines))
                token = token_file.read_text(encoding="utf-8").strip()
                self.assertEqual(ready, f"http://127.0.0.1:{port}/?token={token}")
                self.assertFalse(any(token in line for line in lines[:-1]), "token 只能出现在 WINAUTO_READY 行")

                opener = urllib.request.build_opener(_NoRedirect)
                with self.assertRaises(urllib.error.HTTPError) as redirect:
                    opener.open(ready, timeout=10)
                self.assertEqual(redirect.exception.code, 302)
                cookie = redirect.exception.headers["Set-Cookie"].split(";", 1)[0]
                self.assertEqual(cookie, f"winauto_token={token}")

                base = f"http://127.0.0.1:{port}"
                req = urllib.request.Request(base + "/api/call", data=json.dumps({"cmd": "ping"}).encode(),
                                             headers={"Cookie": cookie, "Content-Type": "application/json"})
                with urllib.request.urlopen(req, timeout=10) as resp:
                    body = json.loads(resp.read())
                self.assertTrue(body["ok"], body)

                req = urllib.request.Request(base + "/desktop/frost?w=200&h=100&r=4", headers={"Cookie": cookie})
                with urllib.request.urlopen(req, timeout=30) as resp:
                    self.assertEqual(resp.headers["Content-Type"], "image/jpeg")
                    self.assertEqual(resp.read()[:2], b"\xff\xd8")

                # 页面自己发的：同源、JSON，照常执行
                req = urllib.request.Request(base + "/api/call", data=b'{"cmd":"ping"}',
                                             headers={"Cookie": cookie, "Content-Type": "application/json; charset=utf-8",
                                                      "Sec-Fetch-Site": "same-origin"})
                with urllib.request.urlopen(req, timeout=10) as resp:
                    self.assertTrue(json.loads(resp.read())["ok"])

                # Cookie 不对、Host 不对都照样拒绝；Cookie 对，但是别的页面借浏览器发的（CSRF）也拒绝
                json_type = {"Content-Type": "application/json"}
                for headers in ({"Cookie": "winauto_token=wrong", **json_type},
                                {"Cookie": cookie, "Host": f"localhost:{port}", **json_type},
                                {"Cookie": cookie},
                                {"Cookie": cookie, "Content-Type": "text/plain"},
                                {"Cookie": cookie, "Content-Type": "text/plain", "Sec-Fetch-Site": "same-origin"},
                                {"Cookie": cookie, "Sec-Fetch-Site": "same-site", **json_type},
                                {"Cookie": cookie, "Sec-Fetch-Site": "cross-site", **json_type}):
                    req = urllib.request.Request(base + "/api/call", data=b'{"cmd":"ping"}', headers=headers)
                    with self.subTest(headers=headers), self.assertRaises(urllib.error.HTTPError) as denied:
                        urllib.request.urlopen(req, timeout=10)
                    self.assertEqual(denied.exception.code, 403)
            finally:
                _kill_tree(proc)


@unittest.skipIf(sys.platform == "win32", "Windows 上由壳关 stdin 触发退出钩子，没有 SIGTERM 这条路")
class ShutdownSignalTests(unittest.TestCase):
    """systemd stop/restart、start.sh 收尾都发 SIGTERM：后台要跑完扩展的退出钩子再退出。"""

    def test_sigterm_runs_shutdown_hooks(self):
        import signal
        with tempfile.TemporaryDirectory() as folder:
            marker = Path(folder) / "shutdown-ran"
            ext = Path(folder) / "zzbye"
            ext.mkdir()
            (ext / "main.py").write_text(
                "import os, registry\n\n@registry.on_shutdown\ndef bye():\n"
                "    open(os.environ['ZZ_SHUTDOWN_MARKER'], 'w').write('ok')\n", encoding="utf-8")
            (ext / "extension.ini").write_text("[extension]\nid = zzbye\nshell = >=0.0.0\nmodule = main.py\n",
                                               encoding="utf-8")
            reg = Path(folder) / "extensions.ini"
            reg.write_text(f"[builtin]\nzzbye = {ext / 'extension.ini'}\n", encoding="utf-8")
            env = {**_without("WINAUTO_PARENT_PID", "WINAUTO_PORT", "WINAUTO_DEV_TOKEN_FILE"),
                   "WINAUTO_DATA_DIR": str(Path(folder) / "data"), "WINAUTO_NO_STARTUP": "1",
                   "WINAUTO_EXT_REGISTRY": str(reg), "ZZ_SHUTDOWN_MARKER": str(marker), "PYTHONIOENCODING": "utf-8"}
            proc = subprocess.Popen([sys.executable, str(BACKEND / "server.py")], env=env, cwd=folder,
                                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    text=True, encoding="utf-8", errors="replace")
            try:
                lines = []
                deadline = time.monotonic() + 60
                while time.monotonic() < deadline:
                    line = proc.stdout.readline()
                    if not line or line.startswith("WINAUTO_READY "):
                        break
                    lines.append(line)
                self.assertTrue(line.startswith("WINAUTO_READY "), "".join(lines))
                proc.send_signal(signal.SIGTERM)
                self.assertEqual(proc.wait(timeout=30), 0)
                self.assertEqual(marker.read_text(encoding="utf-8"), "ok")
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait(timeout=10)
                proc.stdout.close()


def _kill_tree(proc):
    # Windows 上 venv 的 python.exe 是个启动器，真正的后台是它的子进程，只杀启动器会留下孤儿
    import psutil
    try:
        children = psutil.Process(proc.pid).children(recursive=True)
    except psutil.NoSuchProcess:
        children = []
    for child in children:
        try:
            child.kill()
        except psutil.NoSuchProcess:
            pass
    proc.kill()
    proc.wait(timeout=10)
    psutil.wait_procs(children, timeout=10)
    proc.stdout.close()


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


if __name__ == "__main__":
    unittest.main()
