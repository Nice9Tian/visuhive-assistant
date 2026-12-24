"""修复微软拼音输入法卡住/失灵，不重启电脑。

做法：重启输入法的三个后台进程，不改任何设置、注册表或词库。
  - TextInputHost  候选词窗口      普通权限即可结束，系统自动拉起
  - ChsIME         微软拼音引擎    需要管理员权限，会弹一次 UAC
  - ctfmon         输入法框架      需要管理员权限，结束后自动或手动拉起

用法：
  python fix_ime.py              完整修复（会弹 UAC，点「是」）
  python fix_ime.py --no-elevate 只重启候选词窗口，不弹 UAC
  python fix_ime.py --pause      结束后等按回车再关窗口（双击运行时用）

只用标准库，任意 Python 3.8+ 都能跑。
"""

import argparse
import ctypes
import os
import subprocess
import sys
import time

SYSTEM32 = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "System32")
CTF_TASK = r"\Microsoft\Windows\TextServicesFramework\MsCtfMonitor"
NO_WINDOW = 0x08000000  # CREATE_NO_WINDOW


def session_id():
    sid = ctypes.c_ulong()
    ctypes.windll.kernel32.ProcessIdToSessionId(os.getpid(), ctypes.byref(sid))
    return sid.value


SESSION = session_id()


def is_admin():
    try:
        return bool(ctypes.windll.shell32.IsUserAnAdmin())
    except OSError:
        return False


def run(args):
    return subprocess.run(args, capture_output=True, text=True, errors="replace",
                          creationflags=NO_WINDOW)


def pids(image):
    """当前登录会话里某个映像名的所有 PID。"""
    out = run(["tasklist", "/FI", f"IMAGENAME eq {image}", "/FI", f"SESSION eq {SESSION}",
               "/FO", "CSV", "/NH"]).stdout
    result = []
    for line in out.splitlines():
        if line.startswith('"'):
            fields = line.strip().strip('"').split('","')
            if len(fields) > 1 and fields[1].isdigit():
                result.append(int(fields[1]))
    return result


def wait_until(cond, timeout, step=0.5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if cond():
            return True
        time.sleep(step)
    return cond()


def status(label):
    print(f"--- {label} ---")
    for image in ("TextInputHost.exe", "ChsIME.exe", "ctfmon.exe"):
        found = pids(image)
        print(f"  {image:<18} {', '.join(map(str, found)) if found else '(未运行)'}")


def kill_admin_targets():
    """结束 ChsIME 和 ctfmon。已是管理员就直接结束，否则弹 UAC。返回是否已发出结束命令。"""
    cmd = (f'taskkill /F /FI "SESSION eq {SESSION}" /IM ChsIME.exe & '
           f'taskkill /F /FI "SESSION eq {SESSION}" /IM ctfmon.exe')
    if is_admin():
        run(["cmd.exe", "/c", cmd])
        return True
    print("请在弹出的 UAC 窗口里点「是」……")
    rc = ctypes.windll.shell32.ShellExecuteW(None, "runas", os.path.join(SYSTEM32, "cmd.exe"),
                                             f"/c {cmd}", None, 0)
    if rc <= 32:  # 用户点了「否」时返回 5
        print(f"提权没有完成（ShellExecute 返回 {rc}），ChsIME 和 ctfmon 没有重启。")
        return False
    return True


def ensure_ctfmon():
    """ctfmon 没有自动回来就手动拉起。用计划任务启动，保证它以普通用户身份运行。"""
    if wait_until(lambda: pids("ctfmon.exe"), 4):
        print("ctfmon 已自动重新拉起")
        return True
    run(["schtasks", "/run", "/tn", CTF_TASK])
    if wait_until(lambda: pids("ctfmon.exe"), 4):
        print("已通过计划任务 MsCtfMonitor 拉起 ctfmon")
        return True
    if not is_admin():
        subprocess.Popen([os.path.join(SYSTEM32, "ctfmon.exe")], creationflags=NO_WINDOW)
        if wait_until(lambda: pids("ctfmon.exe"), 4):
            print("已直接启动 ctfmon")
            return True
    print("ctfmon 没能拉起来，请注销重新登录一次。")
    return False


def main():
    parser = argparse.ArgumentParser(description="重启微软拼音输入法的后台进程（不重启电脑）")
    parser.add_argument("--no-elevate", action="store_true", help="只重启候选词窗口，不弹 UAC")
    parser.add_argument("--timeout", type=float, default=60, help="等待 UAC 确认的秒数（默认 60）")
    parser.add_argument("--pause", action="store_true", help="结束后等按回车再退出")
    args = parser.parse_args()

    ok = True
    status("修复前")

    # 1. 候选词窗口：普通权限即可，系统会自动重新拉起
    for pid in pids("TextInputHost.exe"):
        r = run(["taskkill", "/F", "/PID", str(pid)])
        print(f"结束 TextInputHost ({pid})：{'成功' if r.returncode == 0 else r.stderr.strip()}")

    # 2. 拼音引擎和输入法框架：需要管理员权限
    if not args.no_elevate:
        old_ctf = set(pids("ctfmon.exe"))
        if kill_admin_targets():
            gone = wait_until(lambda: not (old_ctf & set(pids("ctfmon.exe"))), args.timeout)
            if gone:
                ok = ensure_ctfmon() and ok
            else:
                print(f"{args.timeout:.0f} 秒内旧的 ctfmon 没有结束，可能 UAC 没有确认。")
                ok = False
        else:
            ok = False

    time.sleep(2)
    status("修复后")
    if not pids("ChsIME.exe"):
        print("说明：ChsIME 显示未运行是正常的，切到中文输入时会自动启动。")

    typeless = pids("Typeless.exe")
    if typeless:
        print(f"提示：Typeless 正在运行（{len(typeless)} 个进程）。如果输入法反复出问题，"
              "可以先退出它看看。")

    print("完成，试试输入中文。" if ok else "只完成了一部分，见上面的提示。")
    if args.pause:
        input("按回车退出……")
    return 0 if ok else 1


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(errors="replace")
    except AttributeError:
        pass
    sys.exit(main())
