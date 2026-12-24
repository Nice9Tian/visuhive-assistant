//! 动态壁纸窗口：铺满主窗口所在显示器、归桌面（Progman）所有、点击穿透、不抢焦点、排在所有组件下面。
//! 页面是后台提供的 web/wallpaper.html，画面由共享渲染器（web/wallpaper/renderer.js，源码在仓库根目录 wallpaper/）画。
//!
//! 为什么不像壁纸软件那样塞进 WorkerW：Win11 25H2 实测给 Progman 发 0x052C 不再生成 WorkerW 层（2026-09-22）。
//! 改成和组件窗口一样让 Progman 当所有者（见 main.rs 的 desktop_layer）：被拥有的窗口永远在所有者上面，
//! 「显示桌面」把桌面提上来时壁纸跟着上来；再每次前台变化都把它压回最底，所以组件和贴住的窗口总在它上面。
//! 代价：它盖在桌面图标上面（这台机器的桌面图标本来就是隐藏的）。
//!
//! 窗口忽略鼠标，页面收不到鼠标事件；光标位置由这里轮询后推给页面（window.__wpPointer，物理像素）。
//! 界面顶栏的开关按钮和托盘菜单「动态壁纸」都能开关，关掉时在用户数据目录留一个 wallpaper-off 标记，下次启动也不开。

use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::OnceLock;
use std::{
    fs,
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

use tauri::{
    menu::CheckMenuItem, webview::Color, AppHandle, Manager, PhysicalPosition, PhysicalSize, Url,
    WebviewUrl, WebviewWindowBuilder, Wry,
};

pub const LABEL: &str = "wallpaper";

static HWND: AtomicIsize = AtomicIsize::new(0);
static FEEDING: AtomicBool = AtomicBool::new(false);

#[repr(C)]
struct Point {
    x: i32,
    y: i32,
}

#[link(name = "user32")]
extern "system" {
    fn FindWindowW(class: *const u16, title: *const u16) -> isize;
    fn GetWindow(hwnd: isize, cmd: u32) -> isize;
    fn GetWindowLongPtrW(hwnd: isize, index: i32) -> isize;
    fn SetWindowLongPtrW(hwnd: isize, index: i32, value: isize) -> isize;
    fn SetWindowPos(hwnd: isize, after: isize, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
    fn ShowWindow(hwnd: isize, cmd: i32) -> i32;
    fn GetCursorPos(point: *mut Point) -> i32;
}

const GW_OWNER: u32 = 4;
const GWL_EXSTYLE: i32 = -20;
const GWLP_HWNDPARENT: i32 = -8;
const WS_EX_TOOLWINDOW: isize = 0x80;
const WS_EX_NOACTIVATE: isize = 0x0800_0000;
const HWND_BOTTOM: isize = 1;
const SWP_NOSIZE_NOMOVE_NOACTIVATE: u32 = 0x1 | 0x2 | 0x10;
const SW_SHOWNOACTIVATE: i32 = 4;

fn off_flag() -> Option<PathBuf> {
    crate::user_data_dir().ok().map(|dir| dir.join("wallpaper-off"))
}

pub fn enabled() -> bool {
    off_flag().map_or(true, |flag| !flag.exists())
}

/// 托盘里的「动态壁纸」勾选项；界面顶栏的开关按钮和它走同一个 set_enabled，两边状态一起更新
static TRAY_ITEM: OnceLock<CheckMenuItem<Wry>> = OnceLock::new();

pub fn set_tray_item(item: CheckMenuItem<Wry>) {
    let _ = TRAY_ITEM.set(item);
}

/// 界面顶栏按钮：查当前开关
#[tauri::command]
pub fn live_wallpaper_enabled() -> bool {
    enabled()
}

/// 界面顶栏按钮：开 / 关。建窗口不能在同步命令所在的主线程上做（Windows 上会卡死），放到后台线程
#[tauri::command]
pub fn set_live_wallpaper(app: AppHandle, on: bool) {
    thread::spawn(move || set_enabled(&app, on));
}

/// 开 / 关：记住选择，立刻打开 / 关掉窗口，同步托盘勾选和界面按钮
pub fn set_enabled(app: &AppHandle, on: bool) {
    if let Some(flag) = off_flag() {
        let _ = if on { fs::remove_file(&flag) } else { fs::write(&flag, b"") };
    }
    if let Some(item) = TRAY_ITEM.get() {
        let _ = item.set_checked(on);
    }
    if let Some(main) = app.get_webview("main") {
        let _ = main.eval(&format!(
            "window.__onLiveWallpaper && window.__onLiveWallpaper({on})"
        ));
    }
    if on {
        if let Err(error) = open(app) {
            crate::log_line(&format!("[wallpaper] 打开失败：{error}"));
        }
    } else {
        HWND.store(0, Ordering::SeqCst);
        if let Some(window) = app.get_webview_window(LABEL) {
            let _ = window.close();
        }
    }
}

fn wallpaper_url(base: &str) -> Result<Url, String> {
    let mut url = Url::parse(base).map_err(|_| "后台界面地址无效".to_string())?;
    let token = url
        .query_pairs()
        .find(|(key, _)| key == "token")
        .map(|(_, value)| value.into_owned());
    url.set_path("/wallpaper.html");
    url.set_query(None);
    if let Some(token) = token {
        url.query_pairs_mut().append_pair("token", &token);
    }
    Ok(url)
}

/// 拉下来的代码目录（boot 里设）。新壳可能先于带壁纸页面的代码装上：代码里没有 web/wallpaper.html 就不开，
/// 否则一个 404 页面会铺满整个桌面。
static CODE_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn set_code_dir(dir: &Path) {
    let _ = CODE_DIR.set(dir.to_path_buf());
}

/// 界面起来后调用（boot 里）。已经开着或被关掉了就什么都不做。
pub fn open(app: &AppHandle) -> Result<(), String> {
    if !enabled() || app.get_webview_window(LABEL).is_some() {
        return Ok(());
    }
    if let Some(dir) = CODE_DIR.get() {
        if !dir.join("web").join("wallpaper.html").is_file() {
            return Err(format!("代码里还没有 web/wallpaper.html（{}），先不开", dir.display()));
        }
    }
    let base = crate::UI_URL.get().ok_or_else(|| "后台界面尚未就绪".to_string())?;
    let url = wallpaper_url(base)?;
    let monitor = app
        .get_window("main")
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
        .ok_or_else(|| "找不到显示器".to_string())?;
    let (pos, size) = (*monitor.position(), *monitor.size());

    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
        .additional_browser_args(crate::WEBVIEW2_ARGS)
        .title("WinAuto 动态壁纸")
        .decorations(false)
        .resizable(false)
        .skip_taskbar(true)
        .focused(false)
        .shadow(false)
        .visible(false)
        // 页面加载前先是和场景背景同色，不闪白
        .background_color(Color(20, 22, 34, 255))
        .build()
        .map_err(|error| error.to_string())?;
    let _ = window.set_position(PhysicalPosition::new(pos.x, pos.y));
    let _ = window.set_size(PhysicalSize::new(size.width, size.height));
    let _ = window.set_ignore_cursor_events(true);
    let hwnd = window.hwnd().map_err(|error| error.to_string())?.0 as isize;
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW);
    }
    HWND.store(hwnd, Ordering::SeqCst);
    keep_attached();
    unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
    sink();
    feed_cursor(app.clone());
    crate::log_line(&format!(
        "[wallpaper] 已打开：{}×{} @ ({}, {})",
        size.width, size.height, pos.x, pos.y
    ));
    Ok(())
}

/// 压到最底（仍在所有者 Progman 之上）。组件沉底、前台变化后都要调，不然组件会被它挡住。
pub fn sink() {
    let hwnd = HWND.load(Ordering::SeqCst);
    if hwnd != 0 {
        unsafe { SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOSIZE_NOMOVE_NOACTIVATE) };
    }
}

/// 资源管理器重启会换一个 Progman，所有者变空；desktop_layer 每 3 秒检查时顺带重新挂上。
pub fn keep_attached() {
    let hwnd = HWND.load(Ordering::SeqCst);
    if hwnd == 0 {
        return;
    }
    let progman: Vec<u16> = "Progman\0".encode_utf16().collect();
    unsafe {
        let desktop = FindWindowW(progman.as_ptr(), std::ptr::null());
        if desktop != 0 && GetWindow(hwnd, GW_OWNER) != desktop {
            SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, desktop);
            sink();
        }
    }
}

/// 光标动了就推给页面（球会被鼠标推开）。约 60 次每秒，光标不动不推；窗口关了线程就结束。
fn feed_cursor(app: AppHandle) {
    // 关掉再打开时旧线程可能还没退出（它每 16ms 才看一次窗口还在不在），只留一个
    if FEEDING.swap(true, Ordering::SeqCst) {
        return;
    }
    thread::spawn(move || {
        struct Done;
        impl Drop for Done {
            fn drop(&mut self) {
                FEEDING.store(false, Ordering::SeqCst);
            }
        }
        let _done = Done;
        let mut last = (i32::MIN, i32::MIN);
        loop {
            thread::sleep(Duration::from_millis(16));
            let Some(window) = app.get_webview_window(LABEL) else {
                break;
            };
            let mut point = Point { x: 0, y: 0 };
            if unsafe { GetCursorPos(&mut point) } == 0 || (point.x, point.y) == last {
                continue;
            }
            last = (point.x, point.y);
            let _ = window.eval(&format!(
                "window.__wpPointer && window.__wpPointer({}, {})",
                point.x, point.y
            ));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::wallpaper_url;

    #[test]
    fn url_points_at_wallpaper_page_and_keeps_only_token() {
        let url = wallpaper_url("http://127.0.0.1:1234/?token=secret&old=1").unwrap();
        assert_eq!(url.path(), "/wallpaper.html");
        let query: Vec<_> = url.query_pairs().into_owned().collect();
        assert_eq!(query, vec![("token".to_string(), "secret".to_string())]);
    }
}
