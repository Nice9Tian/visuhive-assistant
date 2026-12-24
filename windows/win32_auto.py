import os
import sys
from PIL import Image
import psutil
import tempfile
from typing import Iterator

if sys.platform == "win32":
    import autoit
    from ctypes import windll
    import win32gui
    import win32ui
    import win32process
    import win32con
else:
    # 不是 Windows 时（Ubuntu 开发机）模块照样能导入：进程相关（psutil）照常可用，窗口相关一用就报「本机不支持」
    try:
        from registry import UserError as _Unsupported
    except ImportError:
        _Unsupported = RuntimeError

    class _NoWin32:
        def __init__(self, name):
            self._name = name

        def __getattr__(self, attr):
            raise _Unsupported(f"本机不支持：{self._name}.{attr}（只在 Windows 上可用）")

    autoit = _NoWin32("autoit")
    windll = _NoWin32("windll")
    win32gui = _NoWin32("win32gui")
    win32ui = _NoWin32("win32ui")
    win32process = _NoWin32("win32process")
    win32con = _NoWin32("win32con")

class WinPROCESS:
    @staticmethod
    def get_process_name_from_pid(pid):
        try:
            pid = psutil.Process(pid).name()
            return pid
        except Exception:
            return None

    @staticmethod
    def get_pid_from_hwnd(hwnd):
        try:
            pid = win32process.GetWindowThreadProcessId(hwnd)[1]
            return pid
        except Exception:
            return None

    @staticmethod
    def get_processing_list():
        return list({i.info.get('name') for i in psutil.process_iter(['name'], ad_value=None)
                     if i.info.get('name')})
        # "pid"	进程 ID
        # "name"	可执行文件名
        # "exe"	完整路径
        # "cmdline"	启动命令行参数（列表）
        # "status"	状态，如 running、sleeping 等
        # "username"	启动进程的用户
        # "ppid"	父进程 ID
        # "create_time"	启动时间（秒时间戳）
        # "memory_info"	内存占用
        # "cpu_times"	CPU 占用时间（用户/系统）
        # "open_files"	打开的文件列表
        # "connections"	网络连接信息
        # "num_threads"	线程数

    @staticmethod
    def get_processing_inf():
        name_list = []
        pid_list = []
        for i in psutil.process_iter(['name', 'pid'], ad_value=None):
            n, p = i.info.get('name'), i.info.get('pid')
            if n and p:
                name_list.append(n)
                pid_list.append(p)
        return name_list,pid_list

    def get_pid_from_process_name(self,process_name):
        n_list,p_list = self.get_processing_inf()
        return [p_list[e]for e,i in enumerate(n_list) if process_name==i]

class WinField:
    PID = "pid"
    PROCESS_NAME = "process_name"
    TITLE = "title"
    CLASS_NAME = "class_name"
    VISIBLE = "visible"
    STYLE_BITS = "style_bits"
    RECT = "rect"
    HWND = "hwnd"

class WinObjGroup(WinField):
    """窗口对象集合，可迭代、可按索引随机访问、可链式 filter。"""

    def __init__(self, obj_inf: dict[int, dict]):
        self.inf = obj_inf
        # 缓存键序列，随机索引 O(1)
        self._keys = tuple(obj_inf)

    def filter(self, predicate) -> "WinObjGroup":
        """按条件筛选，返回新的 WinObjGroup。"""
        sub = {h: i for h, i in self.inf.items() if predicate(i)}
        return WinObjGroup(sub)

    # 让 for-loop / list() / tuple() 直接得到 WinObj
    def __iter__(self) -> Iterator["WinObj"]:
        for hwnd in self._keys:
            yield WinObj(hwnd, **self.inf[hwnd])

    # 随机索引；支持负索引
    def __getitem__(self, index: int) -> "WinObj":
        if isinstance(index, slice):
            raise TypeError("WinObjGroup does not support slicing")
        hwnd = self._keys[index]
        return WinObj(hwnd, **self.inf[hwnd])

    def __len__(self) -> int:
        return len(self.inf)

    def __str__(self):
        return str(self.inf)

class WinObj(WinField):
    def __init__(self,hwnd,**kwargs):
        self.win_inf = {"hwnd":hwnd}
        self.win_inf.update(kwargs)
        self.hwnd = hwnd
    def get_w_h(self):
        r = self.win_inf["rect"]
        return [r[2]-r[0],r[3]-r[1]]

    @staticmethod
    def safe_show(img):
        with tempfile.NamedTemporaryFile(delete=False, suffix=".png") as f:
            img.save(f.name)
            os.startfile(f.name)

    def snapshot_window(self):

        # 获取窗口DC（设备上下文）
        hwndDC = win32gui.GetWindowDC(self.hwnd)
        mfcDC = win32ui.CreateDCFromHandle(hwndDC)
        saveDC = mfcDC.CreateCompatibleDC()

        # 创建位图对象
        saveBitMap = win32ui.CreateBitmap()
        w,h = self.get_w_h()
        saveBitMap.CreateCompatibleBitmap(mfcDC, w, h)
        saveDC.SelectObject(saveBitMap)

        # BitBlt拷贝图像内容到内存设备中
        result = windll.user32.PrintWindow(self.hwnd, saveDC.GetSafeHdc(), 0)
        # PrintWindow参数：
        # 1 = 截窗口客户区（不含边框）
        # 0 = 包含非客户区（可能包括边框）
        bmpinfo = saveBitMap.GetInfo()
        bmpstr = saveBitMap.GetBitmapBits(True)

        # 转为 PIL 图像对象
        try:
            img = Image.frombuffer(
                'RGB',
                (bmpinfo['bmWidth'], bmpinfo['bmHeight']),
                bmpstr, 'raw', 'BGRX', 0, 1
            )
        except Exception:
            # 如需记录日志可在此处 logging.exception(...)
            return None

        # 清理资源
        win32gui.DeleteObject(saveBitMap.GetHandle())
        saveDC.DeleteDC()
        mfcDC.DeleteDC()
        win32gui.ReleaseDC(self.hwnd, hwndDC)
        print("图像img:",img)
        self.safe_show(img)

        if result == 1:
            return img  # 成功返回图像
        else:
            return None  # 捕获失败

class AllWindows(WinObjGroup,WinPROCESS, WinField):
    def __init__(self):
        self.main_info=self.get_all_windows()
        WinObjGroup.__init__(self,self.main_info)
    def get_all_windows(self):
        result = {}
        def call_back(hwnd, _):
            _pid =  WinPROCESS.get_pid_from_hwnd(hwnd)
            info = {
                self.TITLE: win32gui.GetWindowText(hwnd),
                self.CLASS_NAME: win32gui.GetClassName(hwnd),
                self.VISIBLE: win32gui.IsWindowVisible(hwnd),
                self.PID: _pid,
                self.PROCESS_NAME: self.get_process_name_from_pid(_pid),
                self.STYLE_BITS: win32gui.GetWindowLong(hwnd, win32con.GWL_STYLE),
                self.RECT: win32gui.GetWindowRect(hwnd),
            }
            result[hwnd] = info
        win32gui.EnumWindows(call_back, None)
        return result
    def to_win_group(self):
        return WinObjGroup(self.main_info)
