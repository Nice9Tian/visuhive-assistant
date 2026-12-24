//! 贴住窗口：把别的程序的顶层窗口「贴」到组件上，当成一个分页（底板）用，跟着分页一起沉底、滚动、拖动、拉伸、收起。
//!
//! 层级（2026-09-21 起）：贴住的窗口放在组件窗口正下方。组件窗口是透明的，底板内容区不画东西，看到的就是下面的窗口；
//! 页面让那块区域接住点击和滚轮（滚轮滚画布），用户点一下才把焦点交给下面的窗口、那块区域改成穿透，
//! 焦点离开后恢复。它们由壳自己的隐藏锚点窗口拥有：不进任务栏；不能让桌面当所有者（见 ANCHOR）。
//! 被拥有的窗口永远在所有者上面，所以不能再让组件窗口当所有者；由 keep_below_host 持续把它们排在组件窗口下面。
//!
//! 以前的做法：把 WinAuto 主窗口设成目标窗口的所有者（GWLP_HWNDPARENT）。被拥有的窗口永远在所有者上面，
//! 所有者沉底它就贴在所有者正上方，「显示桌面」回来时跟着一起回来，也不再占任务栏按钮。
//! 实测（2026-09-17）：所有者 HWND_BOTTOM 后被拥有窗口紧贴在它上方；所有者进程被杀，被拥有窗口完好、所有者自动归零，
//! 所以壳崩了也不会连累被贴住的程序。不用 SetParent：跨进程子窗口会随宿主一起被销毁，而且调用会偶发卡死。
//!
//! 位置：页面每帧把底板在屏幕上的位置（物理像素）报过来（stick_sync），专用线程用 DeferWindowPos 一次批量挪到位，
//! 同步调用 3 个窗口一帧 3ms 左右、帧末零误差（异步 SWP_ASYNCWINDOWPOS 会落后几百像素，不能用）。
//! 目标窗口自己动了（用户拖它的标题栏）、被最小化、被藏起来或被销毁，看门线程报给页面，页面让底板跟着变。
//!
//! 滚轮：光标在桌面空白处时滚轮到不了页面，低级鼠标钩子截到后转给页面滚动画布；
//! 光标在贴住的窗口上时：用户点进这个窗口（它成为前台）之前滚轮滚画布，点进去以后滚轮归那个程序，
//! 点回组件或别的程序后又滚画布；按住 Alt 时一律滚画布。钩子装在 desktop_layer 的消息线程上（那个线程泵消息）。

use std::sync::{
    atomic::{AtomicIsize, AtomicU64, Ordering},
    Condvar, Mutex, OnceLock,
};
use std::thread;
use std::time::Duration;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

#[repr(C)]
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct Rect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Point {
    pub x: i32,
    pub y: i32,
}

#[repr(C)]
struct MsllHookStruct {
    pt: Point,
    mouse_data: u32,
    flags: u32,
    time: u32,
    extra: usize,
}

#[repr(C)]
#[allow(dead_code)]
#[derive(Default)]
struct GuiThreadInfo {
    size: u32,
    flags: u32,
    active: isize,
    focus: isize,
    capture: isize,
    menu_owner: isize,
    move_size: isize,
    caret: isize,
    caret_rect: Rect,
}

type EnumProc = unsafe extern "system" fn(isize, isize) -> i32;
type HookProc = unsafe extern "system" fn(i32, usize, isize) -> isize;

#[link(name = "user32")]
extern "system" {
    fn EnumWindows(cb: EnumProc, lparam: isize) -> i32;
    fn EnumChildWindows(parent: isize, cb: EnumProc, lparam: isize) -> i32;
    fn IsWindow(hwnd: isize) -> i32;
    fn IsWindowVisible(hwnd: isize) -> i32;
    fn IsIconic(hwnd: isize) -> i32;
    fn IsZoomed(hwnd: isize) -> i32;
    fn GetWindow(hwnd: isize, cmd: u32) -> isize;
    fn GetForegroundWindow() -> isize;
    fn GetGUIThreadInfo(tid: u32, info: *mut GuiThreadInfo) -> i32;
    fn GetWindowTextW(hwnd: isize, buf: *mut u16, n: i32) -> i32;
    fn GetClassNameW(hwnd: isize, buf: *mut u16, n: i32) -> i32;
    fn GetWindowLongPtrW(hwnd: isize, index: i32) -> isize;
    fn SetWindowLongPtrW(hwnd: isize, index: i32, value: isize) -> isize;
    fn GetWindowThreadProcessId(hwnd: isize, pid: *mut u32) -> u32;
    fn GetAncestor(hwnd: isize, flags: u32) -> isize;
    fn GetWindowRect(hwnd: isize, rect: *mut Rect) -> i32;
    fn SetWindowPos(hwnd: isize, after: isize, x: i32, y: i32, cx: i32, cy: i32, flags: u32)
        -> i32;
    fn BeginDeferWindowPos(n: i32) -> isize;
    fn DeferWindowPos(
        hdwp: isize,
        hwnd: isize,
        after: isize,
        x: i32,
        y: i32,
        cx: i32,
        cy: i32,
        flags: u32,
    ) -> isize;
    fn EndDeferWindowPos(hdwp: isize) -> i32;
    fn ShowWindow(hwnd: isize, cmd: i32) -> i32;
    fn SetForegroundWindow(hwnd: isize) -> i32;
    fn PostMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> i32;
    fn RedrawWindow(hwnd: isize, rect: *const Rect, region: isize, flags: u32) -> i32;
    fn WindowFromPoint(pt: Point) -> isize;
    fn GetAsyncKeyState(vk: i32) -> i16;
    fn SetWindowsHookExW(id: i32, proc_: HookProc, hmod: isize, tid: u32) -> isize;
    fn CallNextHookEx(hhk: isize, code: i32, wparam: usize, lparam: isize) -> isize;
    fn MonitorFromPoint(pt: Point, flags: u32) -> isize;
    fn MonitorFromWindow(hwnd: isize, flags: u32) -> isize;
    fn GetMonitorInfoW(monitor: isize, info: *mut MonitorInfo) -> i32;
    fn CreateWindowExW(
        ex_style: u32,
        class: *const u16,
        title: *const u16,
        style: u32,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        parent: isize,
        menu: isize,
        instance: isize,
        param: *mut core::ffi::c_void,
    ) -> isize;
    #[cfg(test)]
    fn DestroyWindow(hwnd: isize) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
    fn CloseHandle(handle: isize) -> i32;
    fn QueryFullProcessImageNameW(process: isize, flags: u32, buf: *mut u16, size: *mut u32)
        -> i32;
    fn GetProcessTimes(
        process: isize,
        creation: *mut FileTime,
        exit: *mut FileTime,
        kernel: *mut FileTime,
        user: *mut FileTime,
    ) -> i32;
    fn GetModuleHandleW(name: *const u16) -> isize;
}

#[link(name = "dwmapi")]
extern "system" {
    fn DwmGetWindowAttribute(hwnd: isize, attr: u32, out: *mut core::ffi::c_void, size: u32)
        -> i32;
}

const GWLP_HWNDPARENT: i32 = -8;
const GWL_EXSTYLE: i32 = -20;
const WS_EX_TOOLWINDOW: isize = 0x80;
#[cfg(test)]
const WS_OVERLAPPEDWINDOW: u32 = 0x00CF0000;
#[cfg(test)]
const WS_VISIBLE: u32 = 0x10000000;
const GA_ROOT: u32 = 2;
const GA_ROOTOWNER: u32 = 3;
const SW_HIDE: i32 = 0;
const SW_SHOWNORMAL: i32 = 1;
const SW_MAXIMIZE: i32 = 3;
const SW_SHOWNOACTIVATE: i32 = 4;
const SW_SHOWNA: i32 = 8;
const SW_RESTORE: i32 = 9;
const SWP_NOSIZE: u32 = 0x1;
const SWP_NOMOVE: u32 = 0x2;
const SWP_NOZORDER: u32 = 0x4;
const SWP_NOACTIVATE: u32 = 0x10;
const SWP_SHOWWINDOW: u32 = 0x40;
const SWP_NOOWNERZORDER: u32 = 0x200;
const HWND_TOP: isize = 0;
const SWP_ASYNCWINDOWPOS: u32 = 0x4000;
const GW_HWNDNEXT: u32 = 2;
const WS_EX_TOPMOST: isize = 0x8;
const GW_OWNER: u32 = 4;
const GUI_INMOVESIZE: u32 = 0x2;
const DWMWA_CLOAKED: u32 = 14;
const DWMWA_EXTENDED_FRAME_BOUNDS: u32 = 9;
const WH_MOUSE_LL: i32 = 14;
const WM_MOUSEWHEEL: usize = 0x020A;
const WM_CLOSE: u32 = 0x0010;
const VK_MENU: i32 = 0x12;
const MONITOR_DEFAULTTONEAREST: u32 = 2;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const WINDOWS_TO_UNIX_100NS: u64 = 116_444_736_000_000_000;
/// RDW_INVALIDATE | RDW_ERASE | RDW_FRAME | RDW_ALLCHILDREN | RDW_UPDATENOW
const RDW_FULL: u32 = 0x1 | 0x4 | 0x400 | 0x80 | 0x100;
/// 同 RDW_FULL 但不带 RDW_UPDATENOW：只标记重画、不同步等对方画完（对方卡住也不会拖住同步线程）
const RDW_INVALIDATE_ALL: u32 = 0x1 | 0x4 | 0x400 | 0x80;

/// 一个贴住的窗口
struct Stuck {
    hwnd: isize,
    pid: u32,
    created_at: Option<f64>,
    generation: u64,
    /// 贴住前的所有者，还原时设回去
    orig_owner: isize,
    /// 页面最近一次要求的位置（可见边界，物理像素）和是否显示；None 表示还没同步过
    want: Option<(Rect, bool)>,
    /// 看门线程最近一次报给页面的实际位置，避免同一个位置反复报
    reported: Rect,
    /// 最近一次看到它被最小化 / 被藏起来，已经报过了
    flagged: bool,
    /// 沉浸最大化时暂停底板同步与 moved 回报；want 仍跟随画布更新，退出后精确回到底板。
    maximized: bool,
    /// SW_RESTORE 到最新 want 落位之间禁止 watcher 把 Windows 的旧还原坐标反写给底板。
    restoring: bool,
    /// 我们给它设的窗口区域（相对窗口矩形）；None 表示没设过，不去碰程序自己的区域
    region: Option<Rect>,
    /// 最近一次报给页面的最小尺寸和时间（页面重载后丢了也会在一秒后再报）
    min_reported: Option<((i32, i32), std::time::Instant)>,
}

/// 自动追踪 Extension 临时管理的独立窗口。不会修改 owner，也不会进入持久 stick 清单。
struct Tracked {
    hwnd: isize,
    pid: u32,
    created_at: f64,
    hidden_by_us: bool,
}

static HOST: AtomicIsize = AtomicIsize::new(0);
static APP: OnceLock<AppHandle> = OnceLock::new();
static STUCK: Mutex<Vec<Stuck>> = Mutex::new(Vec::new());
static TRACKED: Mutex<Vec<Tracked>> = Mutex::new(Vec::new());
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);
/// 页面报来的最新一批位置，同步线程取走后清空；连续几帧报来只处理最后一帧
static PENDING: Mutex<Option<Vec<SyncItem>>> = Mutex::new(None);
static PENDING_SIGNAL: Condvar = Condvar::new();

#[derive(Clone, Copy)]
struct SyncItem {
    hwnd: isize,
    rect: Rect,
    visible: bool,
    /// 窗口比内容区大、内容区在滚动时：只露出这一块（屏幕坐标，物理像素），其余用窗口区域裁掉
    clip: Option<Rect>,
}

// ---------------------------------------------------------------- 工具

fn wide_text(f: impl Fn(*mut u16, i32) -> i32) -> String {
    let mut buf = [0u16; 512];
    let n = f(buf.as_mut_ptr(), buf.len() as i32).max(0) as usize;
    String::from_utf16_lossy(&buf[..n.min(buf.len())])
}

fn title(hwnd: isize) -> String {
    wide_text(|b, n| unsafe { GetWindowTextW(hwnd, b, n) })
}

fn class(hwnd: isize) -> String {
    wide_text(|b, n| unsafe { GetClassNameW(hwnd, b, n) })
}

fn pid_of(hwnd: isize) -> u32 {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    pid
}

fn exe_of(pid: u32) -> String {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process == 0 {
            return String::new();
        }
        let mut buf = [0u16; 1024];
        let mut size = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut size);
        CloseHandle(process);
        if ok == 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..size as usize])
    }
}

fn process_created_at(pid: u32) -> Option<f64> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process == 0 {
            return None;
        }
        let mut creation = FileTime::default();
        let mut exit = FileTime::default();
        let mut kernel = FileTime::default();
        let mut user = FileTime::default();
        let ok = GetProcessTimes(process, &mut creation, &mut exit, &mut kernel, &mut user);
        CloseHandle(process);
        if ok == 0 {
            return None;
        }
        let ticks = ((creation.high as u64) << 32) | creation.low as u64;
        Some(ticks.saturating_sub(WINDOWS_TO_UNIX_100NS) as f64 / 10_000_000.0)
    }
}

fn same_incarnation(hwnd: isize, pid: u32, created_at: Option<f64>) -> bool {
    if unsafe { IsWindow(hwnd) } == 0 || real_pid(hwnd) != pid {
        return false;
    }
    match (process_created_at(pid), created_at) {
        (Some(actual), Some(expected)) => (actual - expected).abs() <= 0.001,
        (None, None) => true,
        _ => false,
    }
}

fn cloaked(hwnd: isize) -> bool {
    let mut value: u32 = 0;
    let hr =
        unsafe { DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &mut value as *mut u32 as *mut _, 4) };
    hr == 0 && value != 0
}

/// 窗口在屏幕上看得见的边界（不含 Win10/11 那圈看不见的拉伸边框）；拿不到就用 GetWindowRect
fn bounds(hwnd: isize) -> Rect {
    let mut r = Rect::default();
    let hr = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut r as *mut Rect as *mut _,
            16,
        )
    };
    if hr != 0 {
        unsafe { GetWindowRect(hwnd, &mut r) };
    }
    r
}

fn rect_json(r: &Rect) -> Value {
    json!({ "x": r.left, "y": r.top, "w": r.right - r.left, "h": r.bottom - r.top })
}

fn rect_from(v: &Value) -> Option<Rect> {
    let n = |k: &str| v.get(k).and_then(Value::as_f64).map(|x| x.round() as i32);
    Some(Rect {
        left: n("x")?,
        top: n("y")?,
        right: n("x")? + n("w")?,
        bottom: n("y")? + n("h")?,
    })
}

fn is_desktop_class(cls: &str) -> bool {
    matches!(cls, "Progman" | "WorkerW")
}

/// UWP 应用的窗口是 ApplicationFrameHost 的框，真正的程序在里面的 CoreWindow 那个进程
fn real_pid(hwnd: isize) -> u32 {
    if class(hwnd) != "ApplicationFrameWindow" {
        return pid_of(hwnd);
    }
    unsafe extern "system" fn find_core(child: isize, lparam: isize) -> i32 {
        if class(child) == "Windows.UI.Core.CoreWindow" {
            *(lparam as *mut isize) = child;
            return 0;
        }
        1
    }
    let mut core: isize = 0;
    unsafe { EnumChildWindows(hwnd, find_core, &mut core as *mut isize as isize) };
    if core != 0 {
        pid_of(core)
    } else {
        pid_of(hwnd)
    }
}

fn info(hwnd: isize) -> Value {
    let pid = real_pid(hwnd);
    json!({
        "hwnd": hwnd,
        "title": title(hwnd),
        "class": class(hwnd),
        "pid": pid,
        "createdAt": process_created_at(pid),
        "exe": exe_of(pid),
        "rect": rect_json(&bounds(hwnd)),
    })
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FileTime {
    low: u32,
    high: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct MonitorInfo {
    cb_size: u32,
    monitor: Rect,
    work: Rect,
    flags: u32,
}

fn enum_windows() -> Vec<isize> {
    unsafe extern "system" fn collect(hwnd: isize, lparam: isize) -> i32 {
        (*(lparam as *mut Vec<isize>)).push(hwnd);
        1
    }
    let mut all: Vec<isize> = Vec::new();
    unsafe { EnumWindows(collect, &mut all as *mut Vec<isize> as isize) };
    all
}

fn telemetry(hwnd: isize, managed: bool) -> Value {
    let pid = real_pid(hwnd);
    let title = title(hwnd);
    let cls = class(hwnd);
    let host = HOST.load(Ordering::SeqCst);
    let own = pid_of(hwnd) == std::process::id();
    let visible = unsafe { IsWindowVisible(hwnd) != 0 };
    let minimized = unsafe { IsIconic(hwnd) != 0 };
    let maximized = unsafe { IsZoomed(hwnd) != 0 };
    let tool_window = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } & WS_EX_TOOLWINDOW != 0;
    let owned = unsafe { GetAncestor(hwnd, GA_ROOTOWNER) } != hwnd;
    let cloaked = cloaked(hwnd);
    let desktop = is_desktop_class(&cls);
    let attachable = visible
        && !minimized
        && !own
        && hwnd != host
        && !tool_window
        && !owned
        && !cloaked
        && !desktop
        && !title.trim().is_empty();
    let tracked = TRACKED.lock().unwrap().iter().any(|item| item.hwnd == hwnd);
    json!({
        "hwnd": hwnd,
        "title": title,
        "class": cls,
        "pid": pid,
        "createdAt": process_created_at(pid),
        "exe": exe_of(pid),
        "rect": rect_json(&bounds(hwnd)),
        "visible": visible,
        "minimized": minimized,
        "maximized": maximized,
        "cloaked": cloaked,
        "toolWindow": tool_window,
        "owned": owned,
        "managed": managed,
        "tracked": tracked,
        "attachable": attachable,
    })
}

/// 把事件推给页面：window 上的 winauto-stick 事件
fn emit(detail: Value) {
    if let Some(page) = APP.get().and_then(|a| a.get_webview("main")) {
        let _ = page.eval(&format!(
            "window.dispatchEvent(new CustomEvent('winauto-stick', {{ detail: {detail} }}))"
        ));
    }
}

/// 改所有者后任务栏不会自己更新按钮：藏一下再显示出来让它重新判断
fn refresh_taskbar(hwnd: isize) {
    unsafe {
        if IsWindowVisible(hwnd) != 0 {
            ShowWindow(hwnd, SW_HIDE);
            ShowWindow(hwnd, SW_SHOWNA);
        }
    }
}

// ---------------------------------------------------------------- 对外

pub fn init(app: AppHandle, host: isize) {
    HOST.store(host, Ordering::SeqCst);
    let _ = APP.set(app);
    start_anchor();
    thread::spawn(sync_worker);
    thread::spawn(watcher);
}

// ---------------------------------------------------------------- 锚点窗口

/// 贴住窗口的所有者：壳自己建的隐藏窗口，本身没有所有者。
/// 不能让桌面（Progman）当所有者：桌面有被拥有的窗口时，点桌面空白处 Windows 会把焦点转给它最近激活过的那个，
/// 点外面任意位置都会激活贴住的窗口。也不能让组件窗口当所有者（被拥有的窗口永远在所有者上面，排不到组件下面）。
/// 有所有者就不进任务栏；被拥有的窗口不能低于所有者，所以锚点总是先排到组件窗口正下方，贴住的窗口再插在两者之间。
static ANCHOR: AtomicIsize = AtomicIsize::new(0);

#[repr(C)]
#[allow(dead_code)]
struct WndClassExW {
    size: u32,
    style: u32,
    proc_: unsafe extern "system" fn(isize, u32, usize, isize) -> isize,
    cls_extra: i32,
    wnd_extra: i32,
    instance: isize,
    icon: isize,
    cursor: isize,
    background: isize,
    menu_name: *const u16,
    class_name: *const u16,
    icon_sm: isize,
}

#[repr(C)]
#[allow(dead_code)]
struct AnchorMsg {
    hwnd: isize,
    message: u32,
    wparam: usize,
    lparam: isize,
    time: u32,
    pt: Point,
    private: u32,
}

// DispatchMessageW 在 main.rs / touchpad.rs 里也声明过，各自用自己的消息结构
#[allow(clashing_extern_declarations)]
#[link(name = "user32")]
extern "system" {
    fn RegisterClassExW(class: *const WndClassExW) -> u16;
    fn DefWindowProcW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
    fn GetMessageW(msg: *mut AnchorMsg, hwnd: isize, min: u32, max: u32) -> i32;
    fn DispatchMessageW(msg: *const AnchorMsg) -> isize;
    #[cfg(test)]
    fn PeekMessageW(msg: *mut AnchorMsg, hwnd: isize, min: u32, max: u32, remove: u32) -> i32;
}

const WS_POPUP: u32 = 0x8000_0000;
const WS_EX_NOACTIVATE: u32 = 0x0800_0000;

/// 在自己的线程上建锚点窗口并泵消息（被拥有的窗口偶尔会给所有者发消息，所有者的线程必须在处理）
fn create_anchor() -> isize {
    unsafe {
        let class_name: Vec<u16> = "WinAutoStickAnchor\0".encode_utf16().collect();
        let instance = GetModuleHandleW(std::ptr::null());
        let class = WndClassExW {
            size: std::mem::size_of::<WndClassExW>() as u32,
            style: 0,
            proc_: DefWindowProcW,
            cls_extra: 0,
            wnd_extra: 0,
            instance,
            icon: 0,
            cursor: 0,
            background: 0,
            menu_name: std::ptr::null(),
            class_name: class_name.as_ptr(),
            icon_sm: 0,
        };
        RegisterClassExW(&class);
        CreateWindowExW(
            WS_EX_TOOLWINDOW as u32 | WS_EX_NOACTIVATE,
            class_name.as_ptr(),
            class_name.as_ptr(),
            WS_POPUP,
            0,
            0,
            0,
            0,
            0,
            0,
            instance,
            std::ptr::null_mut(),
        )
    }
}

fn start_anchor() {
    thread::spawn(|| unsafe {
        let hwnd = create_anchor();
        if hwnd == 0 {
            crate::log_line("[stick] 锚点窗口创建失败，贴住的窗口保持原所有者");
            return;
        }
        ANCHOR.store(hwnd, Ordering::SeqCst);
        let mut msg: AnchorMsg = std::mem::zeroed();
        while GetMessageW(&mut msg, 0, 0, 0) > 0 {
            DispatchMessageW(&msg);
        }
    });
}

/// 贴住的窗口句柄清单：滚轮钩子等处判断「是不是贴住的窗口」用。不能在钩子里等 STUCK 锁（同步线程挪窗口时会拿着它），
/// 所以另存一份，每次增删和看门线程每一轮都刷新。
static STUCK_HWNDS: Mutex<Vec<isize>> = Mutex::new(Vec::new());

fn publish_stuck(stuck: &[Stuck]) {
    if let Ok(mut list) = STUCK_HWNDS.lock() {
        *list = stuck.iter().map(|s| s.hwnd).collect();
    }
}

/// 窗口属于某个贴住的窗口（它本身或它的对话框：沿所有者链能走到贴住的窗口）
fn in_stuck_family(hwnd: isize) -> bool {
    let list = match STUCK_HWNDS.lock() {
        Ok(list) => list.clone(),
        Err(_) => return false,
    };
    if list.is_empty() {
        return false;
    }
    let mut w = unsafe { GetAncestor(hwnd, GA_ROOT) };
    for _ in 0..16 {
        if w == 0 {
            return false;
        }
        if list.contains(&w) {
            return true;
        }
        w = unsafe { GetWindow(w, GW_OWNER) };
    }
    false
}

/// 窗口是组件自己（及它的对话框）、贴住的窗口，或贴住窗口的对话框
pub fn belongs_to_host(hwnd: isize) -> bool {
    let host = HOST.load(Ordering::SeqCst);
    host != 0
        && hwnd != 0
        && (unsafe { GetAncestor(hwnd, GA_ROOTOWNER) } == host || in_stuck_family(hwnd))
}

/// 组件缩到托盘 / 从托盘显示出来：贴住的窗口跟着藏起来 / 显示出来（要求显示的那些）
pub fn set_host_visible(visible: bool) {
    let stuck = STUCK.lock().unwrap();
    for s in stuck.iter() {
        unsafe {
            if !visible {
                ShowWindow(s.hwnd, SW_HIDE);
            } else if s.want.map_or(true, |(_, v)| v) {
                ShowWindow(s.hwnd, SW_SHOWNOACTIVATE);
            }
        }
    }
}

/// 退出时把所有贴住的窗口还原成独立窗口
pub fn release_all() {
    let mut stuck = STUCK.lock().unwrap();
    for s in stuck.drain(..) {
        release(&s);
    }
    publish_stuck(&stuck);
    let mut tracked = TRACKED.lock().unwrap();
    for item in tracked.drain(..) {
        if item.hidden_by_us && same_incarnation(item.hwnd, item.pid, Some(item.created_at)) {
            unsafe { ShowWindow(item.hwnd, SW_SHOWNOACTIVATE) };
        }
    }
}

fn release(s: &Stuck) {
    unsafe {
        if IsWindow(s.hwnd) == 0 {
            return;
        }
        SetWindowLongPtrW(s.hwnd, GWLP_HWNDPARENT, s.orig_owner);
        if s.region.is_some() {
            SetWindowRgn(s.hwnd, 0, 1);
        }
        // 程序自己藏起来的窗口（点过它的「×」）不要拉出来，那只是个空壳；是我们收起时藏的（want.visible = false）才显示回来
        let hidden_by_us = s.want.is_some_and(|(_, visible)| !visible);
        if IsWindowVisible(s.hwnd) != 0 || hidden_by_us {
            ShowWindow(s.hwnd, SW_SHOWNOACTIVATE);
            refresh_taskbar(s.hwnd);
            SetWindowPos(
                s.hwnd,
                HWND_TOP,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
            );
            keep_above_host_after_release(s.hwnd);
        }
    }
}

/// 还原成独立窗口后补几次「提到组件上面」。钉住期间看门线程 / 前台钩子用 SWP_ASYNCWINDOWPOS 把它排到组件下面，
/// 那是投递到对方程序线程的消息；上面同步的 HWND_TOP 是发送的消息，对方先处理发送的、后处理投递的，
/// 于是早先那个「排到下面」会晚一步生效，窗口又沉到组件下面（它已不在 STUCK 里，没人再管，用户永远点不到）。
fn keep_above_host_after_release(hwnd: isize) {
    thread::spawn(move || {
        for delay in [120, 400, 1000] {
            thread::sleep(Duration::from_millis(delay));
            let host = HOST.load(Ordering::SeqCst);
            if host == 0 || unsafe { IsWindow(hwnd) } == 0 {
                return;
            }
            if STUCK.lock().is_ok_and(|stuck| stuck.iter().any(|s| s.hwnd == hwnd)) {
                return; // 又贴回去了，归看门线程管
            }
            if below(hwnd, host) {
                unsafe {
                    SetWindowPos(
                        hwnd,
                        HWND_TOP,
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
                    );
                }
            }
        }
    });
}

static REFRESH_GENERATION: AtomicU64 = AtomicU64::new(0);

/// 窗口跳到新位置 / 改了大小（如发送到 Hub）：它排在组件窗口下面，有的程序（Chromium 系等）认为自己被挡住就不重画，
/// 要等用户点一下（被提到前面）才刷新。这里不抢焦点地把它提到最前、让它重画，一小会儿后再排回组件下面。
/// 窗口和底板露出来的那块一样大，提上来这一下看不出变化。连续跳动（拖动缩放）只在最后一次之后排回。
fn refresh_after_jump(hwnds: &[isize]) {
    for &hwnd in hwnds {
        unsafe {
            SetWindowPos(
                hwnd,
                HWND_TOP,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS,
            );
            RedrawWindow(hwnd, std::ptr::null(), 0, RDW_INVALIDATE_ALL);
        }
    }
    let generation = REFRESH_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(150));
        if REFRESH_GENERATION.load(Ordering::SeqCst) == generation {
            keep_below_host();
        }
    });
}

/// 页面里的子窗口打开 / 移动 / 关闭。主窗口平时沉在桌面底层，子窗口会被别的程序压住点不到：
/// 打开期间把主窗口提到最顶（TOPMOST），关闭时取消。贴住的窗口在主窗口下面，子窗口本来就盖在它们上面，不用藏。
/// 页面内残留子窗口打开 / 关闭时不再把主窗口提到 HWND_TOPMOST：
/// 贴住的窗口本来就在主窗口下面；抬升整个桌面主窗口会把别的前台程序压到 WinAuto 桌面后面。
/// 扩展和设置子窗口统一走独立原生顶层窗口（settings_window / detached_dialog）。
pub fn dialog_open(_host: isize, _open: bool, _rect: Option<Rect>) {}

// ---------------------------------------------------------------- 命令

/// 可以贴的窗口：可见、有标题、没被 DWM 隐藏（UWP 的后台窗口）、不是工具窗口、不是被别人拥有的、不是组件自己的
#[tauri::command]
pub fn stick_list() -> Vec<Value> {
    let host = HOST.load(Ordering::SeqCst);
    let own_pid = std::process::id();
    enum_windows()
        .into_iter()
        .filter(|&h| unsafe { IsWindowVisible(h) != 0 && GetAncestor(h, GA_ROOTOWNER) == h })
        .filter(|&h| h != host && pid_of(h) != own_pid)
        .filter(|&h| unsafe { GetWindowLongPtrW(h, GWL_EXSTYLE) } & WS_EX_TOOLWINDOW == 0)
        .filter(|&h| !cloaked(h) && !is_desktop_class(&class(h)) && !title(h).trim().is_empty())
        .map(info)
        .collect()
}

/// 只读窗口遥测。默认只返回当前可见且有标题的顶层窗口；include_hidden 用于诊断和追踪规则配置。
/// 与 stick_list 不同，它不会把“不可钉住”的窗口丢掉，而是通过 attachable 解释原因后的结果。
#[tauri::command]
pub fn window_list(include_hidden: bool) -> Vec<Value> {
    let managed: Vec<isize> = STUCK.lock().unwrap().iter().map(|item| item.hwnd).collect();
    enum_windows()
        .into_iter()
        // 已钉住窗口即使因折叠/后台工作而隐藏，也必须保留在遥测集合中。
        .filter(|&hwnd| {
            managed.contains(&hwnd) || include_hidden || unsafe { IsWindowVisible(hwnd) != 0 }
        })
        .filter(|&hwnd| managed.contains(&hwnd) || include_hidden || !title(hwnd).trim().is_empty())
        .map(|hwnd| telemetry(hwnd, managed.contains(&hwnd)))
        .collect()
}

/// 贴住：把组件设成它的所有者。返回窗口信息（含当前位置，页面用来放底板）
#[tauri::command]
pub fn stick_attach(hwnd: isize) -> Result<Value, String> {
    attach_window(hwnd, None)
}

/// 账号型窗口的原子附着入口：前端专项验证完成后，壳再次核对 HWND/PID/进程创建时间，
/// 避免验证与改 owner 之间发生句柄复用。返回不可复用的 generation 回执。
#[tauri::command]
pub fn stick_attach_validated(hwnd: isize, pid: u32, created_at: f64) -> Result<Value, String> {
    if pid == 0 || !created_at.is_finite() || created_at <= 0.0 {
        return Err("缺少有效的窗口进程身份".into());
    }
    attach_window(hwnd, Some((pid, created_at)))
}

fn attach_window(hwnd: isize, expected: Option<(u32, f64)>) -> Result<Value, String> {
    let host = HOST.load(Ordering::SeqCst);
    if host == 0 {
        return Err("组件窗口还没准备好".into());
    }
    if unsafe { IsWindow(hwnd) } == 0 {
        return Err("那个窗口已经不在了".into());
    }
    let pid = real_pid(hwnd);
    let created_at = process_created_at(pid);
    if let Some((expected_pid, expected_created_at)) = expected {
        if pid != expected_pid {
            return Err("窗口进程已变化".into());
        }
        let Some(actual_created_at) = created_at else {
            return Err("无法核对窗口进程创建时间".into());
        };
        if (actual_created_at - expected_created_at).abs() > 0.001 {
            return Err("窗口进程实例已变化".into());
        }
    }
    let mut stuck = STUCK.lock().unwrap();
    if let Some(existing) = stuck.iter().find(|s| s.hwnd == hwnd) {
        if existing.pid != pid || existing.created_at != created_at {
            return Err("已有绑定的窗口进程实例不一致".into());
        }
        let mut value = info(hwnd);
        value["generation"] = json!(existing.generation);
        return Ok(value);
    }
    if !same_incarnation(hwnd, pid, created_at) {
        return Err("窗口进程实例在附着前已变化".into());
    }
    unsafe {
        if IsIconic(hwnd) != 0 || IsZoomed(hwnd) != 0 {
            ShowWindow(hwnd, SW_RESTORE);
        }
    }
    let orig_owner = unsafe { GetWindowLongPtrW(hwnd, GWLP_HWNDPARENT) };
    if !same_incarnation(hwnd, pid, created_at) {
        return Err("窗口进程实例在设置 owner 前已变化".into());
    }
    // 所有者是壳的锚点窗口：不进任务栏，也能排到组件窗口下面（锚点还没建好时先保持原所有者，看门线程随后补上）
    let anchor = ANCHOR.load(Ordering::SeqCst);
    let owner = if anchor != 0 { anchor } else { orig_owner };
    let prev = unsafe { SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, owner) };
    if unsafe { GetWindowLongPtrW(hwnd, GWLP_HWNDPARENT) } != owner
        || !same_incarnation(hwnd, pid, created_at)
    {
        unsafe { SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, orig_owner) };
        let _ = prev;
        return Err("窗口拒绝附着或进程实例已变化".into());
    }
    refresh_taskbar(hwnd);
    let r = bounds(hwnd);
    let generation = NEXT_GENERATION.fetch_add(1, Ordering::SeqCst);
    stuck.push(Stuck {
        hwnd,
        pid,
        created_at,
        generation,
        orig_owner,
        want: None,
        reported: r,
        flagged: false,
        maximized: false,
        restoring: false,
        region: None,
        min_reported: None,
    });
    publish_stuck(&stuck);
    drop(stuck);
    crate::desktop_layer::sink();
    keep_below_host();
    let mut value = info(hwnd);
    value["generation"] = json!(generation);
    Ok(value)
}

/// 还原成独立窗口
#[tauri::command]
pub fn stick_detach(hwnd: isize) -> Result<(), String> {
    let mut stuck = STUCK.lock().unwrap();
    let Some(i) = stuck.iter().position(|s| s.hwnd == hwnd) else {
        return Ok(());
    };
    let s = stuck.remove(i);
    publish_stuck(&stuck);
    release(&s);
    Ok(())
}

/// 切换钉住或刚取消钉住窗口的沉浸最大化。实例身份必须与页面保存的绑定回执一致。
/// 钉住态最大化期间继续记录底板目标但不挪窗口；退出后立即按最新底板位置恢复。
#[tauri::command]
pub fn stick_set_maximized(
    hwnd: isize,
    pid: u32,
    created_at: f64,
    maximized: bool,
) -> Result<Value, String> {
    if hwnd == 0 || pid == 0 || !created_at.is_finite() || created_at <= 0.0 {
        return Err("最大化请求缺少有效实例身份".into());
    }
    if !same_incarnation(hwnd, pid, Some(created_at)) {
        return Err("最大化窗口的进程实例已变化".into());
    }
    let target = {
        let mut stuck = STUCK.lock().unwrap();
        if let Some(entry) = stuck.iter_mut().find(|entry| entry.hwnd == hwnd) {
            if entry.pid != pid
                || entry
                    .created_at
                    .is_none_or(|value| (value - created_at).abs() > 0.001)
            {
                return Err("最大化请求与当前附着实例不一致".into());
            }
            entry.flagged = false;
            if maximized {
                entry.maximized = true;
                // 沉浸最大化时整个窗口都要露出来
                apply_region(entry, None);
                entry.restoring = false;
            } else {
                // ShowWindow(SW_RESTORE) 会先落到 Windows 保存的旧坐标；最新画布目标落位前保持保护态。
                entry.restoring = true;
            }
            entry.want
        } else {
            None
        }
    };
    unsafe {
        ShowWindow(hwnd, if maximized { SW_MAXIMIZE } else { SW_RESTORE });
        if maximized {
            // 沉浸最大化盖在组件窗口上面（平时贴住的窗口排在组件下面）；还原后看门线程再把它排回去
            SetWindowPos(
                hwnd,
                HWND_TOP,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }
    if !same_incarnation(hwnd, pid, Some(created_at)) {
        if let Some(entry) = STUCK
            .lock()
            .unwrap()
            .iter_mut()
            .find(|entry| entry.hwnd == hwnd)
        {
            entry.restoring = false;
        }
        return Err("最大化切换期间窗口实例已变化".into());
    }
    if !maximized {
        {
            let mut stuck = STUCK.lock().unwrap();
            if let Some(entry) = stuck.iter_mut().find(|entry| entry.hwnd == hwnd) {
                entry.maximized = false;
                if target.is_none() {
                    entry.restoring = false;
                }
            }
        }
        if let Some((rect, visible)) = target {
            apply(vec![SyncItem {
                hwnd,
                rect,
                visible,
                clip: None,
            }]);
        }
    }
    Ok(json!({
        "hwnd": hwnd,
        "pid": pid,
        "createdAt": created_at,
        "maximized": unsafe { IsZoomed(hwnd) != 0 },
        "rect": rect_json(&bounds(hwnd)),
    }))
}

/// 页面报底板位置：[{hwnd, x, y, w, h, visible}]，物理像素、屏幕坐标、可见边界。交给同步线程批量挪
#[tauri::command]
pub fn stick_sync(items: Vec<Value>) {
    let parsed: Vec<SyncItem> = items
        .iter()
        .filter_map(|v| {
            Some(SyncItem {
                hwnd: v.get("hwnd")?.as_i64()? as isize,
                rect: rect_from(v)?,
                visible: v.get("visible").and_then(Value::as_bool).unwrap_or(true),
                clip: v.get("clip").and_then(rect_from),
            })
        })
        .collect();
    *PENDING.lock().unwrap() = Some(parsed);
    PENDING_SIGNAL.notify_one();
}

/// 重新激活程序：启动 exe，返回新进程 pid。程序点过自己的「×」之后窗口句柄常常还在，但只是个空壳
/// （藏起来了、内容拆掉了），把它显示出来没用；重新启动 exe，单实例的程序会自己把主窗口重新拉出来
/// （可能还是原来的句柄，也可能是新的），页面轮询 stick_state / stick_list 等可见的窗口出现
#[tauri::command]
pub fn stick_launch(exe: String) -> Result<Value, String> {
    if exe.trim().is_empty() || !std::path::Path::new(&exe).is_file() {
        return Err(format!("找不到程序：{exe}"));
    }
    let mut cmd = std::process::Command::new(&exe);
    if let Some(dir) = std::path::Path::new(&exe).parent() {
        cmd.current_dir(dir);
    }
    let child = cmd.spawn().map_err(|e| format!("启动失败：{e}"))?;
    Ok(json!({ "pid": child.id() }))
}

/// 某个窗口句柄现在的状态：还在不在、看不看得见（贴住的窗口 stick_list 里没有，页面用这个查它有没有被程序重新显示出来）
#[tauri::command]
pub fn stick_state(hwnd: isize) -> Value {
    let exists = hwnd != 0 && unsafe { IsWindow(hwnd) } != 0;
    let visible = exists && unsafe { IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0 };
    let maximized = exists && unsafe { IsZoomed(hwnd) != 0 };
    json!({ "exists": exists, "visible": visible, "maximized": maximized })
}

/// 兜底：重新启动 exe 也没等到窗口时，把旧句柄硬显示出来、提到前台并强制重绘。返回它是不是真的显示出来了
#[tauri::command]
pub fn stick_show(hwnd: isize) -> bool {
    if hwnd == 0 || unsafe { IsWindow(hwnd) } == 0 {
        return false;
    }
    unsafe {
        ShowWindow(hwnd, SW_SHOWNORMAL);
        SetForegroundWindow(hwnd);
        RedrawWindow(hwnd, std::ptr::null(), 0, RDW_FULL);
        thread::sleep(Duration::from_millis(150));
        IsWindowVisible(hwnd) != 0 && IsIconic(hwnd) == 0
    }
}

// ---------------------------------------------------------------- 同步线程与看门线程

fn sync_worker() {
    loop {
        let items = {
            let mut pending = PENDING.lock().unwrap();
            while pending.is_none() {
                pending = PENDING_SIGNAL.wait(pending).unwrap();
            }
            pending.take().unwrap()
        };
        apply(items);
    }
}

fn apply(items: Vec<SyncItem>) {
    let mut stuck = STUCK.lock().unwrap();
    let mut jumped = Vec::new();
    let mut notices = Vec::new();
    let regions: Vec<(isize, Option<Rect>)> =
        items.iter().map(|item| (item.hwnd, if item.visible { item.clip } else { None })).collect();
    unsafe {
        let mut hdwp = BeginDeferWindowPos(items.len() as i32);
        for item in items {
            let Some(s) = stuck.iter_mut().find(|s| s.hwnd == item.hwnd) else {
                continue;
            };
            if IsWindow(s.hwnd) == 0 {
                continue;
            }
            if s.maximized {
                // 画布仍可滚动/重排；记住最新目标，退出沉浸态时一次性精准恢复。
                s.want = Some((item.rect, item.visible));
                s.reported = item.rect;
                s.flagged = false;
                continue;
            }
            if item.visible {
                if IsWindowVisible(s.hwnd) == 0 || IsIconic(s.hwnd) != 0 {
                    // 藏过之后重新显示：有的程序不会自己重画，逼它画一遍
                    ShowWindow(s.hwnd, SW_SHOWNOACTIVATE);
                    RedrawWindow(s.hwnd, std::ptr::null(), 0, RDW_FULL);
                }
                // 目标是可见边界；窗口矩形比它大一圈看不见的边框，按当前的差值补上
                let mut w = Rect::default();
                GetWindowRect(s.hwnd, &mut w);
                let e = bounds(s.hwnd);
                let (il, it, ir, ib) = (
                    e.left - w.left,
                    e.top - w.top,
                    w.right - e.right,
                    w.bottom - e.bottom,
                );
                // 不把窗口缩到它自己不接受的尺寸（底板比它的最小尺寸小时按最小尺寸放），并告诉页面：
                // 页面把内容区变成可滚动的视口，之后按整个窗口的大小和视口（clip）来同步
                let target = clamp_to_min_size(s.hwnd, &item.rect, il + ir, it + ib);
                if target != item.rect {
                    let min = (target.right - target.left, target.bottom - target.top);
                    let due = s.min_reported.is_none_or(|(size, at)| size != min || at.elapsed() >= Duration::from_secs(1));
                    if due {
                        s.min_reported = Some((min, std::time::Instant::now()));
                        notices.push(json!({ "event": "min-size", "hwnd": s.hwnd, "width": min.0, "height": min.1 }));
                    }
                }
                if e != target {
                    if is_jump(&s.reported, &target) {
                        jumped.push(s.hwnd);
                    }
                    let x = target.left - il;
                    let y = target.top - it;
                    let cx = target.right - target.left + il + ir;
                    let cy = target.bottom - target.top + it + ib;
                    let flags = SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER;
                    let next = if hdwp != 0 {
                        DeferWindowPos(hdwp, s.hwnd, 0, x, y, cx, cy, flags)
                    } else {
                        0
                    };
                    if next == 0 {
                        SetWindowPos(s.hwnd, 0, x, y, cx, cy, flags);
                    }
                    hdwp = next;
                }
            } else if IsWindowVisible(s.hwnd) != 0 {
                ShowWindow(s.hwnd, SW_HIDE);
            }
            // 记下实际要它待的位置（夹过最小尺寸的）：看门线程拿它比，窗口比底板大不算「被挪走」
            let placed = if item.visible {
                let mut w = Rect::default();
                GetWindowRect(s.hwnd, &mut w);
                let e = bounds(s.hwnd);
                clamp_to_min_size(s.hwnd, &item.rect, (e.left - w.left) + (w.right - e.right),
                                  (e.top - w.top) + (w.bottom - e.bottom))
            } else {
                item.rect
            };
            s.want = Some((placed, item.visible));
            s.reported = placed;
            s.flagged = false;
            s.restoring = false;
        }
        if hdwp != 0 {
            EndDeferWindowPos(hdwp);
        }
    }
    // 位置落定之后再裁窗口区域（区域相对窗口矩形；有的程序改大小时会重设自己的区域，所以每次挪完都核对）
    for (hwnd, clip) in regions {
        if let Some(s) = stuck.iter_mut().find(|s| s.hwnd == hwnd && !s.maximized) {
            if unsafe { IsWindow(hwnd) } != 0 {
                apply_region(s, clip);
            }
        }
    }
    drop(stuck);
    for notice in notices {
        emit(notice);
    }
    if !jumped.is_empty() {
        refresh_after_jump(&jumped);
    }
}

#[repr(C)]
#[derive(Default)]
struct MinMaxInfo {
    reserved: Point,
    max_size: Point,
    max_position: Point,
    min_track: Point,
    max_track: Point,
}

#[link(name = "user32")]
extern "system" {
    fn SendMessageTimeoutW(hwnd: isize, msg: u32, wparam: usize, lparam: isize, flags: u32, timeout: u32,
                           result: *mut usize) -> isize;
}

#[link(name = "user32")]
extern "system" {
    fn SetWindowRgn(hwnd: isize, region: isize, redraw: i32) -> i32;
    fn GetWindowRgnBox(hwnd: isize, rect: *mut Rect) -> i32;
}

#[link(name = "gdi32")]
extern "system" {
    fn CreateRectRgn(left: i32, top: i32, right: i32, bottom: i32) -> isize;
}

const WM_GETMINMAXINFO: u32 = 0x0024;
const SMTO_ABORTIFHUNG: u32 = 0x2;

/// 窗口自己接受的最小尺寸（WM_GETMINMAXINFO 的 ptMinTrackSize：窗口矩形，含看不见的边框）。
/// 系统消息，跨进程时由 Windows 负责传结构体；对方卡住就放弃（SMTO_ABORTIFHUNG），当作没有限制。
fn min_track_size(hwnd: isize) -> Option<(i32, i32)> {
    let mut info = MinMaxInfo::default();
    let mut result = 0usize;
    let ok = unsafe {
        SendMessageTimeoutW(hwnd, WM_GETMINMAXINFO, 0, &mut info as *mut MinMaxInfo as isize,
                            SMTO_ABORTIFHUNG, 200, &mut result)
    };
    (ok != 0 && (info.min_track.x > 0 || info.min_track.y > 0))
        .then_some((info.min_track.x.max(0), info.min_track.y.max(0)))
}

/// 每个窗口最近一次问到的最小尺寸，以及问的时候目标的大小。目标只是挪位置（跟着滚动）不重问，大小变了才问。
static MIN_SIZES: Mutex<Vec<(isize, (i32, i32), Option<(i32, i32)>)>> = Mutex::new(Vec::new());

/// 窗口最小的可见尺寸（最小尺寸按窗口矩形算，减去看不见的边框）；窗口没声明就是 None。
fn min_visible_size(hwnd: isize, target: &Rect, border_w: i32, border_h: i32) -> Option<(i32, i32)> {
    let size = (target.right - target.left, target.bottom - target.top);
    let min = {
        let mut cache = MIN_SIZES.lock().unwrap_or_else(|e| e.into_inner());
        match cache.iter().position(|(h, _, _)| *h == hwnd) {
            Some(i) if cache[i].1 == size => cache[i].2,
            found => {
                let min = min_track_size(hwnd);
                match found {
                    Some(i) => cache[i] = (hwnd, size, min),
                    None => {
                        cache.retain(|(h, _, _)| unsafe { IsWindow(*h) } != 0);
                        cache.push((hwnd, size, min));
                    }
                }
                min
            }
        }
    };
    min.map(|(w, h)| ((w - border_w).max(0), (h - border_h).max(0)))
}

/// 目标可见边界按窗口的最小尺寸放大（左上角不动）。
/// 有的程序被要求缩到最小尺寸以下时不会停在最小尺寸：GitHub Desktop（Electron）会变成「最小宽度 × 65535 高」，
/// Hub 内容区比它的最小宽度窄时就是这样把它弄坏的。border_w / border_h 是看不见的边框。
fn clamp_to_min_size(hwnd: isize, target: &Rect, border_w: i32, border_h: i32) -> Rect {
    let Some((min_w, min_h)) = min_visible_size(hwnd, target, border_w, border_h) else {
        return *target;
    };
    Rect {
        left: target.left,
        top: target.top,
        right: target.left + (target.right - target.left).max(min_w),
        bottom: target.top + (target.bottom - target.top).max(min_h),
    }
}

/// 窗口区域：只露出视口那一块（clip，屏幕坐标），None 表示撤掉我们设的区域。只在变化时设，不碰程序自己的区域。
fn apply_region(s: &mut Stuck, clip: Option<Rect>) {
    let region = clip.map(|clip| {
        let mut w = Rect::default();
        unsafe { GetWindowRect(s.hwnd, &mut w) };
        Rect { left: clip.left - w.left, top: clip.top - w.top, right: clip.right - w.left, bottom: clip.bottom - w.top }
    });
    // 有的程序（Chromium / Electron）改大小时会重设自己的窗口区域，把我们裁的覆盖掉：
    // 每次都核对窗口实际的区域，还是我们设的才跳过
    if region == s.region {
        let still_ours = match region {
            Some(r) => {
                let mut actual = Rect::default();
                (unsafe { GetWindowRgnBox(s.hwnd, &mut actual) }) != 0 && actual == r
            }
            None => true,
        };
        if still_ours {
            return;
        }
    }
    unsafe {
        match region {
            // 设好之后区域归系统管，不用我们释放
            Some(r) => SetWindowRgn(s.hwnd, CreateRectRgn(r.left, r.top, r.right, r.bottom), 1),
            None => SetWindowRgn(s.hwnd, 0, 1),
        };
    }
    s.region = region;
}

/// 底板目标是「跳」过去的，而不是跟着滚动一点点挪：大小变了，或者一次挪了很远
fn is_jump(from: &Rect, to: &Rect) -> bool {
    let size_changed = (from.right - from.left) != (to.right - to.left) || (from.bottom - from.top) != (to.bottom - to.top);
    let distance = (to.left - from.left).abs() + (to.top - from.top).abs();
    size_changed || distance > 300
}

fn collect_watcher_events() -> Vec<Value> {
    let mut events = Vec::new();
    {
        let mut stuck = STUCK.lock().unwrap();
        stuck.retain(|s| {
            if unsafe { IsWindow(s.hwnd) } == 0 {
                events.push(json!({ "event": "destroyed", "hwnd": s.hwnd, "pid": s.pid,
                        "createdAt": s.created_at, "generation": s.generation }));
                return false;
            }
            true
        });
        publish_stuck(&stuck);
        for s in stuck.iter_mut() {
            let Some((target, visible)) = s.want else {
                continue;
            };
            if s.restoring {
                continue;
            }
            if s.maximized {
                if unsafe { IsZoomed(s.hwnd) } != 0 {
                    continue;
                }
                // 用户也可能点原生标题栏的“还原/最小化”，不能让内部状态永久停在 maximized。
                s.maximized = false;
                if unsafe { IsIconic(s.hwnd) } == 0 {
                    // 等页面收到 restored 并把保存的最新 want 落位；期间禁止下一轮回报旧坐标。
                    s.restoring = true;
                    events.push(json!({ "event": "restored", "hwnd": s.hwnd, "pid": s.pid,
                            "createdAt": s.created_at, "generation": s.generation }));
                    continue;
                }
            }
            if !visible {
                continue;
            }
            let gone = unsafe { IsWindowVisible(s.hwnd) == 0 || IsIconic(s.hwnd) != 0 };
            if gone {
                if !s.flagged {
                    s.flagged = true;
                    let why = if unsafe { IsIconic(s.hwnd) } != 0 {
                        "minimized"
                    } else {
                        "hidden"
                    };
                    events.push(json!({ "event": why, "hwnd": s.hwnd, "pid": s.pid,
                            "createdAt": s.created_at, "generation": s.generation }));
                }
                continue;
            }
            s.flagged = false;
            let e = bounds(s.hwnd);
            let differs = |a: &Rect, b: &Rect| {
                (a.left - b.left).abs() > 1
                    || (a.top - b.top).abs() > 1
                    || (a.right - b.right).abs() > 1
                    || (a.bottom - b.bottom).abs() > 1
            };
            if differs(&e, &target) && differs(&e, &s.reported) {
                // 贴住的窗口位置由底板决定：用户拖它的标题栏 / 边框，或程序自己挪了，都拉回底板上。
                // 正在拖的时候不跟它抢（抢了会抖），松手后下一轮再拉回。
                if in_move_size(s.hwnd) {
                    continue;
                }
                s.reported = e;
                snap_back(s.hwnd, &target);
            }
        }
    }
    events
}

/// 用户正按着这个窗口的标题栏或边框拖动 / 拉伸（系统的移动尺寸循环还没结束）
fn in_move_size(hwnd: isize) -> bool {
    let tid = unsafe { GetWindowThreadProcessId(hwnd, std::ptr::null_mut()) };
    let mut info = GuiThreadInfo {
        size: std::mem::size_of::<GuiThreadInfo>() as u32,
        ..Default::default()
    };
    tid != 0
        && unsafe { GetGUIThreadInfo(tid, &mut info) } != 0
        && info.flags & GUI_INMOVESIZE != 0
        && info.move_size == hwnd
}

/// 把窗口挪回底板要求的可见边界。异步投递：看门线程拿着锁，不能等一个可能卡住的程序处理完。
fn snap_back(hwnd: isize, target: &Rect) {
    let mut w = Rect::default();
    unsafe { GetWindowRect(hwnd, &mut w) };
    let e = bounds(hwnd);
    let (il, it, ir, ib) = (
        e.left - w.left,
        e.top - w.top,
        w.right - e.right,
        w.bottom - e.bottom,
    );
    unsafe {
        SetWindowPos(
            hwnd,
            0,
            target.left - il,
            target.top - it,
            target.right - target.left + il + ir,
            target.bottom - target.top + it + ib,
            SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS,
        );
    }
}

/// z 序里 a 是否在 b 下面（从 b 往下找得到 a）
fn below(a: isize, b: isize) -> bool {
    let mut next = unsafe { GetWindow(b, GW_HWNDNEXT) };
    for _ in 0..4096 {
        if next == 0 {
            return false;
        }
        if next == a {
            return true;
        }
        next = unsafe { GetWindow(next, GW_HWNDNEXT) };
    }
    false
}

/// 把贴住的窗口排回组件窗口正下方（沉浸最大化中的除外，它们要盖在最上面）。
/// 用户点进窗口、程序自己提到前面、组件窗口被窗口库按「永远在底层」压到最底时，它们会跑到组件窗口上面：
/// 前台变化时和看门线程每一轮都调一次。顺带把所有者对齐成锚点窗口（启动时锚点可能晚一步才建好；
/// 旧版本把桌面 Progman 设成了所有者，也在这里换掉）。
pub fn keep_below_host() {
    let host = HOST.load(Ordering::SeqCst);
    if host == 0 {
        return;
    }
    // 子窗口开着时组件窗口临时 TOPMOST：排到它后面会把贴住的窗口也带进最顶层，先不动
    if unsafe { GetWindowLongPtrW(host, GWL_EXSTYLE) } & WS_EX_TOPMOST != 0 {
        return;
    }
    let owner = ANCHOR.load(Ordering::SeqCst);
    // 被拥有的窗口不能低于所有者：先把锚点排到组件窗口正下方，贴住的窗口再插到组件和锚点之间
    if owner != 0 && !below(owner, host) {
        unsafe {
            SetWindowPos(
                owner,
                host,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            );
        }
    }
    let Ok(stuck) = STUCK.lock() else {
        return;
    };
    for s in stuck.iter() {
        if s.maximized || unsafe { IsWindow(s.hwnd) } == 0 {
            continue;
        }
        unsafe {
            if owner != 0 && GetWindowLongPtrW(s.hwnd, GWLP_HWNDPARENT) != owner {
                SetWindowLongPtrW(s.hwnd, GWLP_HWNDPARENT, owner);
            }
            if !below(s.hwnd, host) {
                SetWindowPos(
                    s.hwnd,
                    host,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE
                        | SWP_NOSIZE
                        | SWP_NOACTIVATE
                        | SWP_NOOWNERZORDER
                        | SWP_ASYNCWINDOWPOS,
                );
            }
        }
    }
}

/// 页面上用户点了底板（内容区）：把焦点交给下面的贴住窗口。它会被系统提到前面，
/// 前台变化的钩子随后把它排回组件窗口下面并通知页面把那块区域改成穿透。
#[tauri::command]
pub fn stick_engage(hwnd: isize) -> bool {
    let known = STUCK
        .lock()
        .map(|stuck| stuck.iter().any(|s| s.hwnd == hwnd))
        .unwrap_or(false);
    if !known || unsafe { IsWindow(hwnd) } == 0 {
        return false;
    }
    let ok = unsafe { SetForegroundWindow(hwnd) } != 0;
    foreground_changed();
    ok
}

/// 每 250ms 看一眼：窗口没了 → destroyed；被程序自己藏起来或最小化 → hidden；被拖走或自己挪了 → 拉回底板
fn watcher() {
    loop {
        thread::sleep(Duration::from_millis(250));
        for ev in collect_watcher_events() {
            emit(ev);
        }
        keep_below_host();
    }
}

// ---------------------------------------------------------------- 滚轮钩子

/// 鼠标钩子最近一次把滚轮转给页面的时刻（毫秒）。触控板那条路径看到它刚转过，就不再重复转，免得一次滚动滚两遍。
static LAST_HOOK_FORWARD_MS: AtomicU64 = AtomicU64::new(0);

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn last_hook_forward_ms() -> u64 {
    LAST_HOOK_FORWARD_MS.load(Ordering::SeqCst)
}

/// 滚轮落在哪儿：组件自己（页面自己收滚轮）、贴住的窗口（及它们的对话框，root 是光标下的顶层窗口）、桌面空白处、别的程序
#[derive(Clone, Copy, Debug, PartialEq)]
enum ScrollSpot {
    Page,
    Pinned(isize),
    Desktop,
    Other,
}

fn scroll_spot(pt: Point) -> ScrollSpot {
    let host = HOST.load(Ordering::SeqCst);
    if host == 0 || unsafe { IsWindowVisible(host) } == 0 {
        return ScrollSpot::Other;
    }
    let target = unsafe { WindowFromPoint(pt) };
    let root = unsafe { GetAncestor(target, GA_ROOT) };
    if root == host || root == 0 {
        ScrollSpot::Page
    } else if belongs_to_host(target) {
        ScrollSpot::Pinned(root)
    } else if is_desktop_class(&class(root))
        && unsafe {
            MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST)
                == MonitorFromWindow(host, MONITOR_DEFAULTTONEAREST)
        }
    {
        ScrollSpot::Desktop
    } else {
        ScrollSpot::Other
    }
}

/// a 沿所有者链往上能不能走到 b（a 自己也算）
fn owned_by(a: isize, b: isize) -> bool {
    let mut w = a;
    for _ in 0..16 {
        if w == 0 {
            return false;
        }
        if w == b {
            return true;
        }
        w = unsafe { GetWindow(w, GW_OWNER) };
    }
    false
}

/// 用户点进过这个贴住的窗口：它（或它的对话框、或它所属的主窗口）现在是前台。
/// 点回组件或别的程序后前台换了，就不算了。
/// 组件窗口是所有贴住窗口的所有者，它在前台（用户点回了组件）不算点进任何贴住的窗口。
fn engaged(root: isize, foreground: isize, host: isize) -> bool {
    foreground != 0
        && foreground != host
        && (owned_by(foreground, root) || owned_by(root, foreground))
}

/// 当前被用户点进去的贴住窗口（0 = 没有）
static ENGAGED: AtomicIsize = AtomicIsize::new(0);

/// 前台换了（desktop_layer 的前台钩子调用）：看现在是哪个贴住的窗口被点进去了，变了就告诉页面，
/// 页面给它的底板画上 / 去掉描边——和滚轮归属用同一个判断，描边在，滚轮就归这个窗口。
pub fn foreground_changed() {
    let host = HOST.load(Ordering::SeqCst);
    let foreground = unsafe { GetForegroundWindow() };
    let now = STUCK
        .lock()
        .ok()
        .and_then(|stuck| {
            stuck
                .iter()
                .find(|s| !s.maximized && engaged(s.hwnd, foreground, host))
                .map(|s| s.hwnd)
        })
        .unwrap_or(0);
    let before = ENGAGED.swap(now, Ordering::SeqCst);
    keep_below_host();
    if before != now {
        emit(json!({ "event": "focus", "hwnd": now, "previous": before }));
    }
}

/// 触控板用：只有桌面空白处（或按住 Alt 时贴住的窗口上）的滚动交给画布。
/// 触控板的滚动拦不下来，贴住的窗口上转给画布的话程序自己也会滚，一次滑动滚两遍。
pub fn canvas_scroll_target(pt: Point, alt: bool) -> bool {
    match scroll_spot(pt) {
        ScrollSpot::Desktop => true,
        ScrollSpot::Pinned(_) => alt,
        ScrollSpot::Page | ScrollSpot::Other => false,
    }
}

/// 让页面滚画布：delta 用 Windows 滚轮的单位（120 一格，正数往上滚）
pub fn dispatch_canvas_wheel(delta: f64, alt: bool) {
    if let Some(page) = APP.get().and_then(|a| a.get_webview("main")) {
        let _ = page.eval(&format!(
            "window.dispatchEvent(new CustomEvent('winauto-wheel', {{ detail: {{ delta: {delta}, alt: {alt} }} }}))"
        ));
    }
}

unsafe extern "system" fn wheel_hook(code: i32, wparam: usize, lparam: isize) -> isize {
    if code >= 0 && wparam == WM_MOUSEWHEEL {
        let data = &*(lparam as *const MsllHookStruct);
        let alt = (GetAsyncKeyState(VK_MENU) as u16) & 0x8000 != 0;
        // 桌面空白处：转给画布（桌面本身不滚，放过去也无妨）。
        // 贴住的窗口上：用户还没点进去（它不是前台）或按住 Alt 时滚画布，并拦下来不让程序自己也滚；
        // 点进去以后滚轮归它，点回组件或别处后又滚画布。
        let (forward, swallow) = match scroll_spot(data.pt) {
            ScrollSpot::Desktop => (true, false),
            ScrollSpot::Pinned(root) => {
                let to_canvas =
                    alt || !engaged(root, GetForegroundWindow(), HOST.load(Ordering::SeqCst));
                (to_canvas, to_canvas)
            }
            ScrollSpot::Page | ScrollSpot::Other => (false, false),
        };
        if forward {
            let delta = (data.mouse_data >> 16) as u16 as i16 as i32;
            LAST_HOOK_FORWARD_MS.store(now_ms(), Ordering::SeqCst);
            dispatch_canvas_wheel(delta as f64, alt);
            if swallow {
                return 1;
            }
        }
    }
    CallNextHookEx(0, code, wparam, lparam)
}

/// 在一个会泵消息的线程上调用（desktop_layer 的线程）
pub fn install_wheel_hook() {
    unsafe {
        SetWindowsHookExW(
            WH_MOUSE_LL,
            wheel_hook,
            GetModuleHandleW(std::ptr::null()),
            0,
        );
    }
}

/// 只撤销与回执完全匹配的附着；迟到任务不能拆掉同 HWND 的新一代绑定。
#[tauri::command]
pub fn stick_detach_generation(hwnd: isize, generation: u64) -> Result<bool, String> {
    let mut stuck = STUCK.lock().unwrap();
    let Some(i) = stuck
        .iter()
        .position(|s| s.hwnd == hwnd && s.generation == generation)
    else {
        return Ok(false);
    };
    let s = stuck.remove(i);
    publish_stuck(&stuck);
    release(&s);
    Ok(true)
}

/// 把尚未附着的指定进程实例居中到当前显示器工作区。只改位置，不改大小、owner、可见性或任务栏样式。
#[tauri::command]
pub fn center_unattached_window(hwnd: isize, pid: u32, created_at: f64) -> Result<Value, String> {
    if unsafe { IsWindow(hwnd) } == 0 {
        return Err("那个窗口已经不在了".into());
    }
    if STUCK.lock().unwrap().iter().any(|item| item.hwnd == hwnd) {
        return Err("窗口已经附着".into());
    }
    let actual_pid = real_pid(hwnd);
    let actual_created_at = process_created_at(actual_pid).ok_or("无法核对窗口进程创建时间")?;
    if actual_pid != pid
        || !created_at.is_finite()
        || (actual_created_at - created_at).abs() > 0.001
    {
        return Err("窗口进程实例已变化".into());
    }
    let mut window = Rect::default();
    unsafe { GetWindowRect(hwnd, &mut window) };
    let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    let mut info = MonitorInfo {
        cb_size: std::mem::size_of::<MonitorInfo>() as u32,
        ..Default::default()
    };
    if monitor == 0 || unsafe { GetMonitorInfoW(monitor, &mut info) } == 0 {
        return Err("无法读取显示器工作区".into());
    }
    let width = window.right - window.left;
    let height = window.bottom - window.top;
    let x = info.work.left + ((info.work.right - info.work.left - width) / 2).max(0);
    let y = info.work.top + ((info.work.bottom - info.work.top - height) / 2).max(0);
    let ok = unsafe {
        SetWindowPos(
            hwnd,
            0,
            x,
            y,
            0,
            0,
            SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
        )
    };
    if ok == 0 {
        return Err("窗口居中失败".into());
    }
    Ok(
        json!({ "hwnd": hwnd, "pid": actual_pid, "createdAt": actual_created_at, "rect": rect_json(&bounds(hwnd)) }),
    )
}

fn tracked_identity(hwnd: isize, pid: u32, created_at: f64) -> Result<(), String> {
    if hwnd == 0 || pid == 0 || !created_at.is_finite() || created_at <= 0.0 {
        return Err("追踪窗口缺少有效实例身份".into());
    }
    if STUCK.lock().unwrap().iter().any(|item| item.hwnd == hwnd) {
        return Err("窗口已经钉住，不能临时追踪".into());
    }
    if !same_incarnation(hwnd, pid, Some(created_at)) {
        return Err("追踪窗口的进程实例已变化".into());
    }
    Ok(())
}

/// 自动追踪 Extension 批量同步独立窗口。只改位置/大小/显隐，不改 owner、任务栏或 Z 序。
#[tauri::command]
pub fn tracking_apply(items: Vec<Value>) -> Result<Value, String> {
    if items.len() > 128 {
        return Err("一次最多同步 128 个追踪窗口".into());
    }
    let mut results = Vec::with_capacity(items.len());
    for item in items {
        let hwnd = item.get("hwnd").and_then(Value::as_i64).unwrap_or(0) as isize;
        let pid = item.get("pid").and_then(Value::as_u64).unwrap_or(0) as u32;
        let created_at = item.get("createdAt").and_then(Value::as_f64).unwrap_or(0.0);
        let visible = item.get("visible").and_then(Value::as_bool).unwrap_or(true);
        let Some(rect) = rect_from(&item) else {
            results.push(json!({"hwnd": hwnd, "ok": false, "error": "追踪矩形不完整"}));
            continue;
        };
        if let Err(error) = tracked_identity(hwnd, pid, created_at) {
            results.push(json!({"hwnd": hwnd, "ok": false, "error": error}));
            continue;
        }
        let mut tracked = TRACKED.lock().unwrap();
        tracked.retain(|entry| {
            entry.hwnd != hwnd
                || (entry.pid == pid && (entry.created_at - created_at).abs() <= 0.001)
        });
        let index = if let Some(index) = tracked.iter().position(|entry| entry.hwnd == hwnd) {
            index
        } else {
            tracked.push(Tracked {
                hwnd,
                pid,
                created_at,
                hidden_by_us: false,
            });
            tracked.len() - 1
        };
        let entry = &mut tracked[index];
        let result = unsafe {
            if !visible {
                if IsWindowVisible(hwnd) != 0 {
                    ShowWindow(hwnd, SW_HIDE);
                    entry.hidden_by_us = true;
                }
                true
            } else {
                if entry.hidden_by_us {
                    ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                    entry.hidden_by_us = false;
                } else if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
                    results.push(
                        json!({"hwnd": hwnd, "ok": false, "error": "窗口由程序隐藏或最小化"}),
                    );
                    continue;
                }
                let mut raw = Rect::default();
                GetWindowRect(hwnd, &mut raw);
                let edge = bounds(hwnd);
                let (il, it, ir, ib) = (
                    edge.left - raw.left,
                    edge.top - raw.top,
                    raw.right - edge.right,
                    raw.bottom - edge.bottom,
                );
                SetWindowPos(
                    hwnd,
                    0,
                    rect.left - il,
                    rect.top - it,
                    rect.right - rect.left + il + ir,
                    rect.bottom - rect.top + it + ib,
                    SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
                ) != 0
            }
        };
        results.push(json!({"hwnd": hwnd, "ok": result, "visible": visible,
            "error": if result { Value::Null } else { Value::String("窗口同步失败".into()) }}));
    }
    Ok(json!({"items": results}))
}

/// 停止追踪一个实例；若窗口是追踪器收起的，恢复显示。
#[tauri::command]
pub fn tracking_release(hwnd: isize, pid: u32, created_at: f64) -> Result<bool, String> {
    let mut tracked = TRACKED.lock().unwrap();
    let Some(index) = tracked.iter().position(|entry| {
        entry.hwnd == hwnd && entry.pid == pid && (entry.created_at - created_at).abs() <= 0.001
    }) else {
        return Ok(false);
    };
    let entry = tracked.remove(index);
    if entry.hidden_by_us && same_incarnation(hwnd, pid, Some(created_at)) {
        unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
    }
    Ok(true)
}

/// 停止全部临时追踪并恢复由追踪器收起的窗口。Extension 卸载/重载时调用。
#[tauri::command]
pub fn tracking_release_all() -> usize {
    let mut tracked = TRACKED.lock().unwrap();
    let count = tracked.len();
    for entry in tracked.drain(..) {
        if entry.hidden_by_us && same_incarnation(entry.hwnd, entry.pid, Some(entry.created_at)) {
            unsafe { ShowWindow(entry.hwnd, SW_SHOWNOACTIVATE) };
        }
    }
    count
}

/// 用户明确点击临时框的 X 后，向完全匹配的窗口实例发送正常关闭消息。
#[tauri::command]
pub fn tracking_close(hwnd: isize, pid: u32, created_at: f64) -> Result<bool, String> {
    tracked_identity(hwnd, pid, created_at)?;
    let mut tracked = TRACKED.lock().unwrap();
    let Some(index) = tracked.iter().position(|entry| {
        entry.hwnd == hwnd && entry.pid == pid && (entry.created_at - created_at).abs() <= 0.001
    }) else {
        return Ok(false);
    };
    tracked.remove(index);
    Ok(unsafe { PostMessageW(hwnd, WM_CLOSE, 0, 0) != 0 })
}

#[cfg(test)]
mod tests {
    use super::{
        apply, below, bounds, collect_watcher_events, create_anchor, dialog_open, engaged,
        keep_below_host, process_created_at, stick_set_maximized, tracking_apply, tracking_release,
        window_list, CreateWindowExW, DestroyWindow, GetWindow, GetWindowLongPtrW, IsWindowVisible,
        IsZoomed, Rect, SetWindowLongPtrW, SetWindowPos, ShowWindow, Stuck, SyncItem, ANCHOR,
        GWLP_HWNDPARENT, GW_HWNDNEXT, GW_OWNER, HOST, HWND_TOP, STUCK, SWP_NOACTIVATE, SWP_NOMOVE,
        SWP_NOSIZE, SW_RESTORE, WS_OVERLAPPEDWINDOW, WS_VISIBLE,
    };
    use serde_json::{json, Value};
    use std::sync::Mutex;

    /// 这几个测试共用全局 STUCK 和看门逻辑，串行跑，免得互相看到对方的窗口
    static SERIAL: Mutex<()> = Mutex::new(());

    struct TestWindow(isize);

    impl Drop for TestWindow {
        fn drop(&mut self) {
            unsafe {
                DestroyWindow(self.0);
            }
        }
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(Some(0)).collect()
    }

    #[test]
    fn window_telemetry_enumerates_without_mutating_windows() {
        let windows = window_list(false);
        assert!(!windows.is_empty(), "当前桌面应至少有一个可见顶层窗口");
        for window in windows {
            for field in [
                "hwnd",
                "title",
                "class",
                "pid",
                "createdAt",
                "exe",
                "rect",
                "visible",
                "managed",
                "attachable",
            ] {
                assert!(window.get(field).is_some(), "窗口遥测缺少字段 {field}");
            }
            assert!(
                window
                    .get("createdAt")
                    .and_then(Value::as_f64)
                    .is_some_and(|value| value > 0.0),
                "窗口遥测必须携带可用于防 PID/HWND 复用的进程创建时间"
            );
        }
    }

    #[test]
    fn tracking_moves_hides_and_restores_only_its_test_window() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let class = wide("STATIC");
        let title = wide("WinAuto tracking primitive test");
        let hwnd = unsafe {
            CreateWindowExW(
                0,
                class.as_ptr(),
                title.as_ptr(),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                40,
                40,
                240,
                160,
                0,
                0,
                0,
                std::ptr::null_mut(),
            )
        };
        assert_ne!(hwnd, 0, "测试窗口创建失败");
        let _window = TestWindow(hwnd);

        let pid = std::process::id();
        let created_at = process_created_at(pid).expect("应能读取测试进程创建时间");
        let owner_before = unsafe { GetWindowLongPtrW(hwnd, GWLP_HWNDPARENT) };
        let restore_before = bounds(hwnd);
        STUCK.lock().unwrap().push(Stuck {
            hwnd,
            pid,
            created_at: Some(created_at),
            generation: u64::MAX,
            orig_owner: owner_before,
            want: Some((restore_before, true)),
            reported: restore_before,
            flagged: false,
            maximized: false,
            restoring: false,
            region: None,
            min_reported: None,
        });
        let maximized =
            stick_set_maximized(hwnd, pid, created_at, true).expect("测试窗口应可进入沉浸最大化");
        assert_eq!(maximized["maximized"], true);
        assert_ne!(unsafe { IsZoomed(hwnd) }, 0);
        let latest_canvas_rect = Rect {
            left: 120,
            top: 140,
            right: 420,
            bottom: 320,
        };
        apply(vec![SyncItem {
            hwnd,
            rect: latest_canvas_rect,
            visible: true,
            clip: None,
        }]);
        assert_ne!(
            bounds(hwnd),
            latest_canvas_rect,
            "最大化期间不得被底板同步拉回普通尺寸"
        );
        let restored =
            stick_set_maximized(hwnd, pid, created_at, false).expect("测试窗口应可退出沉浸最大化");
        assert_eq!(restored["maximized"], false);
        assert_eq!(unsafe { IsZoomed(hwnd) }, 0);
        let restore_after = bounds(hwnd);
        assert!((restore_after.left - latest_canvas_rect.left).abs() <= 2);
        assert!((restore_after.top - latest_canvas_rect.top).abs() <= 2);
        assert!((restore_after.right - latest_canvas_rect.right).abs() <= 2);
        assert!((restore_after.bottom - latest_canvas_rect.bottom).abs() <= 2);

        stick_set_maximized(hwnd, pid, created_at, true).expect("测试窗口应可再次进入最大化");
        let external_restore_target = Rect {
            left: 180,
            top: 210,
            right: 500,
            bottom: 410,
        };
        apply(vec![SyncItem {
            hwnd,
            rect: external_restore_target,
            visible: true,
            clip: None,
        }]);
        unsafe { ShowWindow(hwnd, SW_RESTORE) };
        assert_eq!(unsafe { IsZoomed(hwnd) }, 0);
        let events = collect_watcher_events();
        assert!(events.iter().any(|event| {
            event["event"] == "restored" && event["hwnd"].as_i64() == Some(hwnd as i64)
        }));
        let delayed_events = collect_watcher_events();
        assert!(
            delayed_events.is_empty(),
            "页面处理 restored 前的下一轮 watcher 不得把旧坐标作为 moved 回写"
        );
        // 前端收到 restored 后会用仍保存的最新 want 再同步一次。
        apply(vec![SyncItem {
            hwnd,
            rect: external_restore_target,
            visible: true,
            clip: None,
        }]);
        let external_restore_after = bounds(hwnd);
        assert!((external_restore_after.left - external_restore_target.left).abs() <= 2);
        assert!((external_restore_after.top - external_restore_target.top).abs() <= 2);
        assert!((external_restore_after.right - external_restore_target.right).abs() <= 2);
        assert!((external_restore_after.bottom - external_restore_target.bottom).abs() <= 2);
        STUCK.lock().unwrap().retain(|entry| entry.hwnd != hwnd);
        let moved = tracking_apply(vec![json!({
            "hwnd": hwnd,
            "pid": pid,
            "createdAt": created_at,
            "x": 120,
            "y": 140,
            "w": 300,
            "h": 180,
            "visible": true
        })])
        .expect("测试窗口应可追踪");
        assert_eq!(moved["items"][0]["ok"], true);
        let rect = bounds(hwnd);
        assert!((rect.left - 120).abs() <= 2, "窗口横坐标未同步: {rect:?}");
        assert!((rect.top - 140).abs() <= 2, "窗口纵坐标未同步: {rect:?}");
        assert!(
            (rect.right - rect.left - 300).abs() <= 2,
            "窗口宽度未同步: {rect:?}"
        );
        assert!(
            (rect.bottom - rect.top - 180).abs() <= 2,
            "窗口高度未同步: {rect:?}"
        );
        assert_eq!(
            unsafe { GetWindowLongPtrW(hwnd, GWLP_HWNDPARENT) },
            owner_before,
            "临时追踪不得改变窗口 owner"
        );

        let hidden = tracking_apply(vec![json!({
            "hwnd": hwnd,
            "pid": pid,
            "createdAt": created_at,
            "x": 120,
            "y": 140,
            "w": 300,
            "h": 180,
            "visible": false
        })])
        .expect("测试窗口应可收起");
        assert_eq!(hidden["items"][0]["ok"], true);
        assert_eq!(unsafe { IsWindowVisible(hwnd) }, 0);

        assert!(tracking_release(hwnd, pid, created_at).expect("测试窗口应可解除追踪"));
        assert_ne!(
            unsafe { IsWindowVisible(hwnd) },
            0,
            "解除追踪应恢复由追踪器收起的窗口"
        );
        assert_eq!(
            unsafe { GetWindowLongPtrW(hwnd, GWLP_HWNDPARENT) },
            owner_before,
            "解除追踪后 owner 仍须保持原值"
        );
    }

    fn test_window(title: &str, x: i32) -> TestWindow {
        let class = wide("STATIC");
        let title = wide(title);
        let hwnd = unsafe {
            CreateWindowExW(
                0,
                class.as_ptr(),
                title.as_ptr(),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                x,
                60,
                260,
                180,
                0,
                0,
                0,
                std::ptr::null_mut(),
            )
        };
        assert_ne!(hwnd, 0, "测试窗口创建失败");
        TestWindow(hwnd)
    }

    fn stuck_entry(hwnd: isize, want: Rect) -> Stuck {
        Stuck {
            hwnd,
            pid: std::process::id(),
            created_at: None,
            generation: u64::MAX,
            orig_owner: 0,
            want: Some((want, true)),
            reported: want,
            flagged: false,
            maximized: false,
            restoring: false,
            region: None,
            min_reported: None,
        }
    }

    /// z 序里 a 是否在 b 上面（从 a 往下找得到 b）
    fn above(a: isize, b: isize) -> bool {
        let mut next = unsafe { GetWindow(a, GW_HWNDNEXT) };
        while next != 0 {
            if next == b {
                return true;
            }
            next = unsafe { GetWindow(next, GW_HWNDNEXT) };
        }
        false
    }

    #[test]
    fn pinned_windows_are_kept_right_below_the_host() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE;
        let host = test_window("WinAuto z-order host", 40);
        let other = test_window("WinAuto z-order other app", 120);
        let pinned = test_window("WinAuto z-order pinned", 200);
        unsafe {
            SetWindowPos(other.0, HWND_TOP, 0, 0, 0, 0, flags);
            SetWindowPos(host.0, HWND_TOP, 0, 0, 0, 0, flags);
            // 模拟用户点了贴住的窗口 / 程序自己提到前面：它跑到了组件窗口上面
            SetWindowPos(pinned.0, HWND_TOP, 0, 0, 0, 0, flags);
        }
        assert!(
            !below(pinned.0, host.0),
            "前置条件：贴住的窗口在组件窗口上面"
        );
        let anchor = TestWindow(create_anchor());
        assert_ne!(anchor.0, 0, "锚点窗口创建失败");
        HOST.store(host.0, std::sync::atomic::Ordering::SeqCst);
        ANCHOR.store(anchor.0, std::sync::atomic::Ordering::SeqCst);
        STUCK
            .lock()
            .unwrap()
            .push(stuck_entry(pinned.0, bounds(pinned.0)));

        keep_below_host();

        STUCK.lock().unwrap().retain(|s| s.hwnd != pinned.0);
        HOST.store(0, std::sync::atomic::Ordering::SeqCst);
        ANCHOR.store(0, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            unsafe { GetWindow(pinned.0, GW_OWNER) },
            anchor.0,
            "所有者换成壳的锚点窗口"
        );
        assert_eq!(
            unsafe { GetWindow(anchor.0, GW_OWNER) },
            0,
            "锚点自己没有所有者：桌面不是贴住窗口的所有者，点桌面空白处不会把焦点转给它"
        );
        assert!(
            below(anchor.0, pinned.0),
            "所有者锚点在它下面（被拥有的窗口不能低于所有者）"
        );
        assert!(
            below(pinned.0, host.0),
            "贴住的窗口应排回组件窗口下面（组件在那块区域透明，看得到它）"
        );
        assert_eq!(
            unsafe { GetWindow(host.0, GW_HWNDNEXT) },
            pinned.0,
            "而且紧贴在组件窗口正下方"
        );
        assert!(above(host.0, other.0));
        unsafe { SetWindowLongPtrW(pinned.0, GWLP_HWNDPARENT, 0) };
    }

    #[test]
    fn released_window_ends_up_above_the_host() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let host = test_window("WinAuto release host", 40);
        let pinned = test_window("WinAuto release pinned", 200);
        let anchor = TestWindow(create_anchor());
        HOST.store(host.0, std::sync::atomic::Ordering::SeqCst);
        ANCHOR.store(anchor.0, std::sync::atomic::Ordering::SeqCst);
        STUCK
            .lock()
            .unwrap()
            .push(stuck_entry(pinned.0, bounds(pinned.0)));
        keep_below_host();
        assert!(below(pinned.0, host.0), "前置条件：钉住时在组件窗口下面");

        super::stick_detach(pinned.0).unwrap();
        let owner = unsafe { GetWindow(pinned.0, GW_OWNER) };
        let above_host = !below(pinned.0, host.0);
        HOST.store(0, std::sync::atomic::Ordering::SeqCst);
        ANCHOR.store(0, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(owner, 0, "还原成独立窗口后不再归锚点所有");
        assert!(above_host, "还原成独立窗口后要在组件窗口上面，用户才点得到");
    }

    fn pump_for(ms: u64) {
        let until = std::time::Instant::now() + std::time::Duration::from_millis(ms);
        let mut msg: super::AnchorMsg = unsafe { std::mem::zeroed() };
        while std::time::Instant::now() < until {
            unsafe {
                while super::PeekMessageW(&mut msg, 0, 0, 0, 1) != 0 {
                    super::DispatchMessageW(&msg);
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }

    #[test]
    fn released_window_is_raised_again_after_a_late_sink() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let host = test_window("WinAuto late-sink host", 40);
        let pinned = test_window("WinAuto late-sink pinned", 200);
        HOST.store(host.0, std::sync::atomic::Ordering::SeqCst);
        STUCK
            .lock()
            .unwrap()
            .push(stuck_entry(pinned.0, bounds(pinned.0)));
        super::stick_detach(pinned.0).unwrap();
        // 模拟钉住期间投递的「排到组件下面」在释放之后才被处理
        unsafe {
            SetWindowPos(pinned.0, host.0, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
        assert!(below(pinned.0, host.0), "前置条件：被迟到的消息压回了组件下面");
        pump_for(700);
        let raised = !below(pinned.0, host.0);
        HOST.store(0, std::sync::atomic::Ordering::SeqCst);
        assert!(raised, "释放后的补提要把它重新提到组件上面");
    }

    const TEST_MIN: (i32, i32) = (500, 400);

    /// 像 GitHub Desktop 那样自己声明最小尺寸的窗口（回答 WM_GETMINMAXINFO）
    unsafe extern "system" fn min_size_proc(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize {
        if msg == super::WM_GETMINMAXINFO {
            let info = &mut *(lparam as *mut super::MinMaxInfo);
            info.min_track.x = TEST_MIN.0;
            info.min_track.y = TEST_MIN.1;
            return 0;
        }
        super::DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    fn min_size_window() -> TestWindow {
        let class = wide("WinAutoMinSizeTest");
        unsafe {
            let instance = super::GetModuleHandleW(std::ptr::null());
            super::RegisterClassExW(&super::WndClassExW {
                size: std::mem::size_of::<super::WndClassExW>() as u32,
                style: 0,
                proc_: min_size_proc,
                cls_extra: 0,
                wnd_extra: 0,
                instance,
                icon: 0,
                cursor: 0,
                background: 0,
                menu_name: std::ptr::null(),
                class_name: class.as_ptr(),
                icon_sm: 0,
            });
            let title = wide("WinAuto min-size");
            let hwnd = CreateWindowExW(0, class.as_ptr(), title.as_ptr(), WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                                       60, 60, 700, 520, 0, 0, instance, std::ptr::null_mut());
            assert_ne!(hwnd, 0, "测试窗口创建失败");
            TestWindow(hwnd)
        }
    }

    #[test]
    fn plate_smaller_than_the_window_minimum_keeps_the_minimum_size() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let window = min_size_window();
        let (min_w, min_h) = super::min_track_size(window.0).expect("窗口声明了最小尺寸");
        assert_eq!((min_w, min_h), TEST_MIN, "跨进程 / 同进程都按 WM_GETMINMAXINFO 问到窗口自己的最小尺寸");
        let now = bounds(window.0);
        let tiny = Rect { left: now.left, top: now.top, right: now.left + 20, bottom: now.top + 10 };
        STUCK.lock().unwrap().push(stuck_entry(window.0, now));
        super::apply(vec![SyncItem { hwnd: window.0, rect: tiny, visible: true, clip: None }]);
        let want = STUCK.lock().unwrap().iter().find(|s| s.hwnd == window.0).and_then(|s| s.want);
        let mut w = Rect::default();
        unsafe { super::GetWindowRect(window.0, &mut w) };
        let events = super::collect_watcher_events();
        let after = bounds(window.0);
        STUCK.lock().unwrap().retain(|s| s.hwnd != window.0);
        assert!(w.right - w.left >= min_w && w.bottom - w.top >= min_h,
                "窗口矩形不小于它自己的最小尺寸 {min_w}x{min_h}：{w:?}");
        assert_eq!(want.map(|(rect, _)| rect), Some(after), "记下的目标就是按最小尺寸放好的位置");
        assert!(events.is_empty(), "看门线程不再把「比底板大」当成被挪走而反复拉：{events:?}");
        assert_eq!(after, bounds(window.0), "没有被再次挪动");
    }

    #[test]
    fn scrolled_plate_shows_only_its_viewport_of_the_window() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let window = min_size_window();
        let now = bounds(window.0);
        // 页面在滚动：窗口按最小尺寸放、左上角挪到视口外（滚过去 100×50），只露出视口
        let full = Rect { left: now.left - 100, top: now.top - 50, right: now.left - 100 + 520, bottom: now.top - 50 + 420 };
        let clip = Rect { left: now.left, top: now.top, right: now.left + 300, bottom: now.top + 200 };
        STUCK.lock().unwrap().push(stuck_entry(window.0, now));
        super::apply(vec![SyncItem { hwnd: window.0, rect: full, visible: true, clip: Some(clip) }]);
        let mut w = Rect::default();
        let mut region = Rect::default();
        let has_region = unsafe {
            super::GetWindowRect(window.0, &mut w);
            super::GetWindowRgnBox(window.0, &mut region)
        };
        assert_ne!(has_region, 0, "设了窗口区域");
        assert_eq!(
            (region.left + w.left, region.top + w.top, region.right + w.left, region.bottom + w.top),
            (clip.left, clip.top, clip.right, clip.bottom),
            "窗口区域正好是视口"
        );
        // 程序自己把窗口区域清掉（Chromium 改大小时会重设），下一次同步要重新裁上
        unsafe { super::SetWindowRgn(window.0, 0, 1) };
        super::apply(vec![SyncItem { hwnd: window.0, rect: full, visible: true, clip: Some(clip) }]);
        let restored = unsafe { super::GetWindowRgnBox(window.0, &mut region) };
        assert_ne!(restored, 0, "被程序清掉的窗口区域重新裁上");
        // 内容区又放得下了：撤掉区域
        super::apply(vec![SyncItem { hwnd: window.0, rect: full, visible: true, clip: None }]);
        let cleared = unsafe { super::GetWindowRgnBox(window.0, &mut region) };
        // 还原成独立窗口也撤掉
        super::apply(vec![SyncItem { hwnd: window.0, rect: full, visible: true, clip: Some(clip) }]);
        super::stick_detach(window.0).unwrap();
        let released = unsafe { super::GetWindowRgnBox(window.0, &mut region) };
        assert_eq!(cleared, 0, "内容区放得下时撤掉窗口区域");
        assert_eq!(released, 0, "还原成独立窗口时撤掉窗口区域");
    }

    #[test]
    fn jumps_are_told_apart_from_scroll_following() {
        let r = |l, t, w, h| Rect { left: l, top: t, right: l + w, bottom: t + h };
        assert!(!super::is_jump(&r(100, 100, 400, 300), &r(100, 140, 400, 300)), "跟着滚动挪一点不算");
        assert!(super::is_jump(&r(100, 100, 400, 300), &r(100, 100, 500, 300)), "大小变了算");
        assert!(super::is_jump(&r(100, 900, 400, 300), &r(600, 120, 400, 300)), "发送到 Hub 这种远距离跳位算");
    }

    #[test]
    fn stuck_window_moved_away_is_snapped_back_to_its_plate() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let window = test_window("WinAuto snap-back", 60);
        let plate = bounds(window.0);
        STUCK.lock().unwrap().push(stuck_entry(window.0, plate));
        let (w, h) = (plate.right - plate.left, plate.bottom - plate.top);
        // 模拟用户拖走了它的标题栏
        unsafe {
            SetWindowPos(
                window.0,
                0,
                plate.left + 150,
                plate.top + 90,
                w,
                h,
                0x4 | SWP_NOACTIVATE,
            )
        };
        assert_ne!(bounds(window.0), plate);

        let events = collect_watcher_events();

        STUCK.lock().unwrap().retain(|s| s.hwnd != window.0);
        assert!(
            events
                .iter()
                .all(|e| e["hwnd"].as_i64() != Some(window.0 as i64)),
            "被拖走不应再回报 moved 让底板跟过去: {events:?}"
        );
        let now = bounds(window.0);
        assert!(
            (now.left - plate.left).abs() <= 2 && (now.top - plate.top).abs() <= 2,
            "应拉回底板位置: {now:?} vs {plate:?}"
        );
        assert!((now.right - plate.right).abs() <= 2 && (now.bottom - plate.bottom).abs() <= 2);
    }

    #[test]
    fn opening_a_dialog_no_longer_hides_pinned_windows() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let host = test_window("WinAuto dialog host", 20);
        let pinned = test_window("WinAuto dialog pinned", 300);
        let plate = bounds(pinned.0);
        STUCK.lock().unwrap().push(stuck_entry(pinned.0, plate));
        let over = Rect {
            left: plate.left + 10,
            top: plate.top + 10,
            right: plate.left + 120,
            bottom: plate.top + 90,
        };
        // 贴住的窗口在组件窗口下面，子窗口本来就盖在它上面：不再藏起来，也不把主窗口提到 TOPMOST 压住前台程序
        const WS_EX_TOPMOST: isize = 0x0000_0008;
        dialog_open(host.0, true, Some(over));
        assert_eq!(
            unsafe { GetWindowLongPtrW(host.0, super::GWL_EXSTYLE) } & WS_EX_TOPMOST,
            0
        );
        assert_ne!(unsafe { IsWindowVisible(pinned.0) }, 0);
        assert!(collect_watcher_events()
            .iter()
            .all(|e| e["hwnd"].as_i64() != Some(pinned.0 as i64)));
        dialog_open(host.0, false, None);
        assert_ne!(unsafe { IsWindowVisible(pinned.0) }, 0);
        STUCK.lock().unwrap().retain(|s| s.hwnd != pinned.0);
    }

    #[test]
    fn wheel_belongs_to_a_pinned_window_only_after_the_user_clicked_into_it() {
        let host = test_window("WinAuto wheel host", 20);
        let pinned = test_window("WinAuto wheel pinned", 200);
        let popup = test_window("WinAuto wheel pinned popup", 260);
        let other = test_window("WinAuto wheel other app", 400);
        unsafe {
            SetWindowLongPtrW(pinned.0, GWLP_HWNDPARENT, host.0);
            SetWindowLongPtrW(popup.0, GWLP_HWNDPARENT, pinned.0);
        }
        assert!(
            engaged(pinned.0, pinned.0, host.0),
            "点进了贴住的窗口：滚轮归它"
        );
        assert!(
            engaged(pinned.0, popup.0, host.0),
            "前台是它弹出的对话框，也算点进去了"
        );
        assert!(
            engaged(popup.0, pinned.0, host.0),
            "光标在它的对话框上、前台是它本身"
        );
        assert!(
            !engaged(pinned.0, host.0, host.0),
            "点回组件后，滚轮又归画布"
        );
        assert!(!engaged(pinned.0, other.0, host.0), "点了别的程序也一样");
        assert!(!engaged(pinned.0, 0, host.0));
        unsafe {
            SetWindowLongPtrW(popup.0, GWLP_HWNDPARENT, 0);
            SetWindowLongPtrW(pinned.0, GWLP_HWNDPARENT, 0);
        }
    }
}
