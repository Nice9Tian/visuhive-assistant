#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! WinAuto 壳：拉取仓库代码 → 准备 Python 环境 → 启动 backend/server.py → 窗口切到后台提供的 web/ 界面。
//! 启动过程中窗口显示内置的 bootstrap/index.html（进度页）。
//! 界面起来后关闭窗口只是缩到托盘，托盘菜单「退出」才真正退出；
//! 退出时关闭后台的 stdin，让 Python 执行收尾（恢复输入法等）后自己退出。
//!
//! 环境变量（开发用）：
//!   WINAUTO_DEV_DIR   直接使用本地仓库目录，不从 GitHub 拉取
//!   WINAUTO_REPO_URL  覆盖默认的源码拉取仓库地址（未设置时使用 REPO_URL）
//!   WINAUTO_PYTHON    指定基础 python.exe，不用内置的 python312
//!   WINAUTO_DATA_DIR  用户数据目录，默认 %APPDATA%\WinAuto
//!   WINAUTO_TEST_INSTANCE  隔离测试实例名；使用独立 single-instance 标识与 WebView2 profile
//!   WINAUTO_RUNTIME_DIR    隔离运行时目录（venv/logs），测试时避免和安装版共用
//!   WINAUTO_TEST_WINDOWED  测试实例用普通不透明窗口，跳过桌面附着/点击穿透并允许正常关闭
//!
//! 目录分工：
//!   %LOCALAPPDATA%\WinAuto    运行时：拉取的代码 app\、venv\、logs\、tools\
//!   %APPDATA%\WinAuto         用户数据：config.ini、key.txt、task\、extensions.ini 等，更新时不动；
//!                             壳自己的设置也是这里的标记文件（update-channel、wallpaper-off）
//!
//! 功能都在扩展里（app\extension\<扩展>\extension.ini），清单和「导入插件」见 extensions.rs。
//! 把别的程序窗口贴到组件上当分页用，见 stick.rs。

mod code_update;
mod detached_dialog;
mod extensions;
mod media_permission;
mod quick_launch;
mod settings_window;
mod stick;
mod telemetry;
mod touchpad;
mod wallpaper;
mod webview_host;

use std::{
    env, fs,
    fs::File,
    io::{BufRead, BufReader, Read, Write},
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex, OnceLock,
    },
    thread,
    time::Duration,
};

use anyhow::{anyhow, bail, Context, Result};
use sha2::{Digest, Sha256};
use tauri::{
    menu::{CheckMenuItem, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::PageLoadEvent,
    AppHandle, Manager, RunEvent, Runtime, WindowEvent,
};
use tauri_plugin_window_state::StateFlags;

const REPO_URL: &str = "https://github.com/Nice9Tian/visuhive-assistant.git";
/// 更新通道记在用户数据目录的这个标记文件里（壳自己的设置，和 wallpaper-off 一个写法，不进后台的 ui.json）。
/// 内容去掉首尾空白后是 beta 就拉 main；没有文件、读不到、别的内容都拉 release。
/// 默认只跟 release：main 是开发分支，没测好的功能只会被自己选了 beta 的机器拉到。
const UPDATE_CHANNEL_FILE: &str = "update-channel";
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// 所有 WebView（主窗口、独立子窗口、网页分页）共用的 WebView2 启动参数。它们共用同一个 WebView2 环境（数据目录），
/// 参数不一致后建的会失败，所以三处必须完全相同：主窗口写在 tauri.conf.json 的 additionalBrowserArgs（测试核对）。
/// 前半段去掉迷你菜单（保留 SmartScreen 防护）；autoplay-policy 让网页不必先被用户点过就能出声——
/// 一直折叠、在后台建出来的网页从没被用户点过，没有它网页里的播放会被静音。
pub const WEBVIEW2_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI --autoplay-policy=no-user-gesture-required";

/// 仓库是私有的，拉取必须带凭据。Git Credential Manager 首次会弹登录窗口，
/// 之后走 Windows 凭据管理器里的缓存。给它留够时间，但不能无限等。
const GIT_TIMEOUT: Duration = Duration::from_secs(180);

/// 没装 git 时下载这份便携版（自解压包，免安装、免管理员，自带凭据管理器）。
const PORTABLE_GIT_URL: &str = "https://github.com/git-for-windows/git/releases/download/v2.51.0.windows.1/PortableGit-2.51.0-64-bit.7z.exe";
const PORTABLE_GIT_SHA256: &str = "a09b275d51ed3e829128e04cf4168fb54896cf6234bb30fecb8dc96a2bd321fa";

fn resolve_repo_url(env_override: Option<&str>) -> String {
    env_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .unwrap_or_else(|| REPO_URL.to_string())
}

fn effective_repo_url() -> String {
    resolve_repo_url(env::var("WINAUTO_REPO_URL").ok().as_deref())
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn verify_portable_git_sha256(bytes: &[u8], expected_hex: &str) -> Result<()> {
    let expected = expected_hex.trim().to_ascii_lowercase();
    if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
        bail!(
            "便携版 Git 预期 SHA-256 摘要格式无效：{expected_hex:?}（应为 64 位十六进制字符串）"
        );
    }
    let actual = sha256_hex(bytes);
    if actual != expected {
        bail!(
            "便携版 Git SHA-256 校验失败：预期 {expected}，实际 {actual}。已中止写入和执行"
        );
    }
    Ok(())
}

/// 后台 Python 进程，退出时由壳负责结束。
#[derive(Default)]
struct Backend(Mutex<Option<Child>>);

/// 进度页是否加载完成（加载前 eval 的状态会丢）。
#[derive(Default)]
struct PageReady(Mutex<bool>, Condvar);

/// 界面是否已经起来；起来之前关闭窗口直接退出，之后关闭只缩到托盘。
#[derive(Default)]
struct Booted(AtomicBool);

/// 后台界面的地址（带 token）。WebView2 的渲染进程崩溃重开后会回到窗口的初始页（bootstrap 进度页），
/// 这时 boot() 早就跑完了，没人再导航过去，界面就一直停在「准备中」。页面加载完发现不是后台地址就重新导航。
static UI_URL: OnceLock<String> = OnceLock::new();

/// 壳打开的后台地址（启动完成前是 None）
pub fn ui_url() -> Option<&'static str> {
    UI_URL.get().map(String::as_str)
}
static TEST_WINDOWED: AtomicBool = AtomicBool::new(false);

fn env_flag(name: &str) -> bool {
    env::var_os(name).is_some_and(|value| {
        matches!(
            value.to_string_lossy().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes"
        )
    })
}

fn main() {
    let mut context = tauri::generate_context!();
    if let Some(raw) = env::var_os("WINAUTO_TEST_INSTANCE") {
        let identifier = isolated_test_identifier(&raw.to_string_lossy())
            .unwrap_or_else(|error| panic!("WINAUTO_TEST_INSTANCE 无效：{error}"));
        context.config_mut().identifier = identifier;
    }
    let test_windowed = env_flag("WINAUTO_TEST_WINDOWED");
    TEST_WINDOWED.store(test_windowed, Ordering::SeqCst);
    if test_windowed {
        let window = context
            .config_mut()
            .app
            .windows
            .first_mut()
            .expect("缺少 main 窗口配置");
        window.transparent = false;
        window.decorations = true;
        window.shadow = true;
        window.skip_taskbar = false;
        window.always_on_bottom = false;
    }
    // 建窗口就会创建 WebView2：先确认它的数据目录没被别的进程占着（见 profile_guard）
    profile_guard::wait_until_free(&context.config().identifier);
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app)
        }))
        .plugin(
            tauri_plugin_window_state::Builder::default()
                // 只记大小和位置。不记可见性：缩在托盘时退出，下次启动窗口仍要显示出来；
                // 不记边框：窗口是无边框的桌面组件，旧版本存下的「有边框」会把配置覆盖掉
                .with_state_flags(StateFlags::SIZE | StateFlags::POSITION)
                // 换个文件名：旧文件里存着有边框窗口时代的尺寸，桌面组件从默认大小开始
                .with_filename(".window-state-widget.json")
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            extensions::import_extension,
            quick_launch::set_tray_quick_launch,
            detached_dialog::open_detached_dialog,
            detached_dialog::close_detached_dialog,
            settings_window::open_settings_window,
            settings_window::close_settings_window,
            set_pinned,
            update_channel_get,
            set_update_channel,
            code_update::code_update_check,
            code_update::code_update_apply,
            code_update::restart_app,
            wallpaper::live_wallpaper_enabled,
            wallpaper::set_live_wallpaper,
            set_dialog_open,
            set_hit_regions,
            stick::stick_list,
            stick::window_list,
            telemetry::process_metrics,
            webview_host::webview_page_layout,
            webview_host::webview_page_navigate,
            webview_host::webview_page_close,
            webview_host::webview_pages,
            webview_host::webview_register_adapter,
            webview_host::webview_adapter_action,
            webview_host::webview_adapter_report,
            webview_host::webview_semantic_snapshot,
            webview_host::webview_semantic_report,
            stick::stick_attach,
            stick::stick_attach_validated,
            stick::stick_detach,
            stick::stick_detach_generation,
            stick::stick_engage,
            stick::stick_set_maximized,
            stick::center_unattached_window,
            stick::tracking_apply,
            stick::tracking_release,
            stick::tracking_release_all,
            stick::tracking_close,
            stick::stick_sync,
            stick::stick_launch,
            stick::stick_state,
            stick::stick_show,
        ])
        .manage(Backend::default())
        .manage(PageReady::default())
        .manage(Booted::default())
        .on_page_load(|webview, payload| {
            // 下面只管主界面；通用子 WebView 加载时不能把主窗口导航回后台地址
            if webview.label() != "main" {
                return;
            }
            if payload.event() == PageLoadEvent::Started {
                // 新页面还没报告可点区域：先整个窗口都能点
                click_through::set_regions("main", None);
            }
            if payload.event() == PageLoadEvent::Finished
                && webview.state::<Booted>().0.load(Ordering::SeqCst)
                && payload.url().host_str() != Some("127.0.0.1")
            {
                if let Some(url) = UI_URL.get().and_then(|u| u.parse().ok()) {
                    let window = webview.app_handle().get_webview("main");
                    // 不在加载回调里同步导航
                    thread::spawn(move || {
                        if let Some(window) = window {
                            let _ = window.navigate(url);
                        }
                    });
                }
            }
            if payload.event() == PageLoadEvent::Finished {
                let ready = webview.state::<PageReady>();
                *ready.0.lock().unwrap() = true;
                ready.1.notify_all();
                push_geometry(webview.app_handle());
            }
        })
        .on_window_event(move |window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                if window.label() == "main"
                    && !test_windowed
                    && window.state::<Booted>().0.load(Ordering::SeqCst)
                {
                    api.prevent_close();
                    let _ = window.hide();
                    stick::set_host_visible(false);
                    // 缩到托盘：主界面（记事本、对话、时钟、天气……同一个 WebView）转节能模式
                    if let Some(main) = window.app_handle().get_webview("main") {
                        webview_host::set_efficiency(&main, true);
                    }
                }
            }
            WindowEvent::Moved(_)
            | WindowEvent::Resized(_)
            | WindowEvent::ScaleFactorChanged { .. } => {
                if window.label() == "main" {
                    push_geometry(window.app_handle());
                }
            }
            WindowEvent::Destroyed => {
                click_through::clear_window(window.label());
            }
            _ => {}
        })
        .setup(move |app| {
            create_tray(app.handle())?;
            if let Some(hwnd) = app.get_window("main").and_then(|w| w.hwnd().ok()) {
                stick::init(app.handle().clone(), hwnd.0 as isize);
                if !test_windowed {
                    desktop_layer::attach(hwnd.0 as isize);
                    touchpad::start();
                }
            }
            click_through::start(app.handle().clone());
            // 录音机：自家后台页面要麦克风时直接允许，不弹框（见 media_permission.rs）
            media_permission::allow_own_microphone(app.handle());
            let handle = app.handle().clone();
            thread::spawn(move || {
                if let Err(e) = boot(&handle) {
                    status(&handle, "error", &format!("{e:#}"));
                }
            });
            Ok(())
        })
        .build(context)
        .expect("无法创建应用")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                // 贴住的窗口先还原成独立窗口，不然它们会留在桌面底层、没有任务栏按钮
                stick::release_all();
                stop_backend(app);
            }
        });
}

fn create_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示窗口", true, None::<&str>)?;
    let import = MenuItem::with_id(app, "import", "导入插件…", true, None::<&str>)?;
    let live_wallpaper = CheckMenuItem::with_id(
        app,
        "wallpaper",
        "动态壁纸",
        true,
        wallpaper::enabled(),
        None::<&str>,
    )?;
    wallpaper::set_tray_item(live_wallpaper.clone());
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let fixed = quick_launch::set_fixed_tray_items(quick_launch::FixedTrayItems {
        show,
        import,
        live_wallpaper: live_wallpaper.clone(),
        quit,
    });
    let menu = quick_launch::build_tray_menu(app, fixed, &[])?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("自动化工具")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "show" => show_main(app),
            "import" => extensions::import_from_tray(app.clone()),
            "wallpaper" => {
                // 勾选框已经被点击切换过了，按它现在的状态开 / 关
                let on = live_wallpaper.is_checked().unwrap_or(!wallpaper::enabled());
                let app = app.clone();
                thread::spawn(move || wallpaper::set_enabled(&app, on));
            }
            "quit" => app.exit(0),
            other if quick_launch::decode_menu_id(other).is_some() => {
                if let Some(id) = quick_launch::decode_menu_id(other) {
                    quick_launch::trigger_from_tray(app.clone(), id.to_string());
                }
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

/// 窗口是透明的，页面里的磨砂控件要铺一层和桌面对齐的模糊壁纸（见 web/main.js），
/// 窗口大小又跟着小控件排版缩放（见 web/layout.js），所以窗口位置、所在显示器及其可用区域、
/// 所有显示器拼成的整块区域（「跨区」壁纸用）都推给页面，单位是物理像素。
fn push_geometry<R: Runtime>(app: &AppHandle<R>) {
    let (Some(w), Some(page)) = (app.get_window("main"), app.get_webview("main")) else {
        return;
    };
    let (Ok(pos), Ok(Some(monitor))) = (w.inner_position(), w.current_monitor()) else {
        return;
    };
    let (mut left, mut top, mut right, mut bottom) = (i64::MAX, i64::MAX, i64::MIN, i64::MIN);
    for m in w.available_monitors().unwrap_or_default() {
        let (p, s) = (m.position(), m.size());
        left = left.min(p.x as i64);
        top = top.min(p.y as i64);
        right = right.max(p.x as i64 + s.width as i64);
        bottom = bottom.max(p.y as i64 + s.height as i64);
    }
    let (mp, ms) = (monitor.position(), monitor.size());
    let work = monitor.work_area();
    if left > right {
        (left, top, right, bottom) = (
            mp.x as i64,
            mp.y as i64,
            mp.x as i64 + ms.width as i64,
            mp.y as i64 + ms.height as i64,
        );
    }
    let geometry = serde_json::json!({
        "window": { "x": pos.x, "y": pos.y },
        "monitor": { "x": mp.x, "y": mp.y, "width": ms.width, "height": ms.height },
        // 去掉任务栏后的可用区域：页面按小控件排版缩放窗口时不超出它
        "work": { "x": work.position.x, "y": work.position.y, "width": work.size.width, "height": work.size.height },
        "virtual": { "x": left, "y": top, "width": right - left, "height": bottom - top },
        "scale": w.scale_factor().unwrap_or(1.0),
    });
    let _ = page.eval(&format!(
        "window.__winautoGeometry = {geometry}; \
         window.dispatchEvent(new CustomEvent('winauto-geometry', {{ detail: window.__winautoGeometry }}))"
    ));
}

/// 「显示桌面」（Win+D）会把桌面窗口 Progman 提到所有窗口上面。组件窗口没有最小化、也没有任务栏按钮，
/// 被盖住以后就回不来了。把 Progman 设成它的所有者：被拥有的窗口永远在所有者上面，桌面提上来时组件跟着上来，
/// 钉住（置底）时也只会沉到桌面正上方。
///
/// 钉住时，从「显示桌面」回来后组件还停在别的窗口上面，所以前台窗口一变就重新沉底一次。
/// 前台变成组件自己、贴住的窗口（stick.rs）或它们的对话框时不沉：用户正在用它们，一沉就打不了字了；
/// 贴住的窗口的所有者是组件窗口，组件沉底时它们跟着沉到组件正上方。
/// 资源管理器重启时 Progman 会换一个，组件窗口不会被连带销毁，只是所有者变成空，所以隔几秒检查一次重新挂上。
pub mod desktop_layer {
    use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};

    #[repr(C)]
    struct Msg {
        hwnd: isize,
        message: u32,
        wparam: usize,
        lparam: isize,
        time: u32,
        pt: [i32; 2],
        private: u32,
    }

    // TranslateMessage / DispatchMessageW 在 touchpad.rs 里也声明过，两边各用自己的 Msg 类型
    #[allow(clashing_extern_declarations)]
    #[link(name = "user32")]
    extern "system" {
        fn FindWindowW(class: *const u16, title: *const u16) -> isize;
        fn GetForegroundWindow() -> isize;
        fn GetWindow(hwnd: isize, cmd: u32) -> isize;
        fn SetWindowLongPtrW(hwnd: isize, index: i32, value: isize) -> isize;
        fn SetWindowPos(
            hwnd: isize,
            after: isize,
            x: i32,
            y: i32,
            cx: i32,
            cy: i32,
            flags: u32,
        ) -> i32;
        fn SetWinEventHook(
            min: u32,
            max: u32,
            module: isize,
            proc_: WinEventProc,
            pid: u32,
            tid: u32,
            flags: u32,
        ) -> isize;
        fn MsgWaitForMultipleObjects(
            count: u32,
            handles: *const isize,
            wait_all: i32,
            ms: u32,
            wake: u32,
        ) -> u32;
        fn PeekMessageW(msg: *mut Msg, hwnd: isize, min: u32, max: u32, remove: u32) -> i32;
        fn TranslateMessage(msg: *const Msg) -> i32;
        fn DispatchMessageW(msg: *const Msg) -> isize;
    }
    type WinEventProc = unsafe extern "system" fn(isize, u32, isize, i32, i32, u32, u32);

    static HWND: AtomicIsize = AtomicIsize::new(0);
    static PINNED: AtomicBool = AtomicBool::new(false);
    /// 页面开着子窗口：暂停沉底（主窗口这时提在最顶，见 set_dialog_open）
    static SUSPENDED: AtomicBool = AtomicBool::new(false);

    pub fn suspend(value: bool) {
        SUSPENDED.store(value, Ordering::SeqCst);
    }

    pub fn sink() {
        const HWND_BOTTOM: isize = 1;
        const SWP_NOSIZE_NOMOVE_NOACTIVATE: u32 = 0x1 | 0x2 | 0x10;
        let hwnd = HWND.load(Ordering::SeqCst);
        if hwnd != 0 && PINNED.load(Ordering::SeqCst) && !SUSPENDED.load(Ordering::SeqCst) {
            if crate::stick::belongs_to_host(unsafe { GetForegroundWindow() }) {
                // 点的是组件自己或贴住的窗口：组件不用动，被点的贴住窗口会被系统提到最顶，排回组件下面
                crate::stick::keep_below_host();
                // 钉住时窗口库会把组件的层级调整一律改成放到最底，可能落到壁纸下面，壁纸再压回去
                crate::wallpaper::sink();
                return;
            }
            unsafe { SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOSIZE_NOMOVE_NOACTIVATE) };
            // 组件沉到最底后，贴住的窗口要跟着排到它下面
            crate::stick::keep_below_host();
        }
        // 动态壁纸永远比组件和贴住的窗口更低：组件刚沉到最底，得把壁纸再压到它下面
        crate::wallpaper::sink();
    }

    unsafe extern "system" fn on_foreground(
        _: isize,
        _: u32,
        _: isize,
        _: i32,
        _: i32,
        _: u32,
        _: u32,
    ) {
        sink();
        crate::stick::foreground_changed();
        // 不管钉没钉住，前台一变就把壁纸压回最底（sink 在没钉住时什么都不做）
        crate::wallpaper::sink();
    }

    pub fn set_pinned(pinned: bool) {
        PINNED.store(pinned, Ordering::SeqCst);
        sink();
    }

    pub fn pinned() -> bool {
        PINNED.load(Ordering::SeqCst)
    }

    pub fn attach(hwnd: isize) {
        const GW_OWNER: u32 = 4;
        const GWLP_HWNDPARENT: i32 = -8;
        const EVENT_SYSTEM_FOREGROUND: u32 = 3;
        const WINEVENT_OUTOFCONTEXT: u32 = 0;
        const QS_ALLINPUT: u32 = 0x4FF;
        HWND.store(hwnd, Ordering::SeqCst);
        std::thread::spawn(move || unsafe {
            let progman: Vec<u16> = "Progman\0".encode_utf16().collect();
            // 事件回调投递到设钩子的线程，这个线程自己泵消息；桌面空白处的滚轮钩子也装在这里
            SetWinEventHook(
                EVENT_SYSTEM_FOREGROUND,
                EVENT_SYSTEM_FOREGROUND,
                0,
                on_foreground,
                0,
                0,
                WINEVENT_OUTOFCONTEXT,
            );
            crate::stick::install_wheel_hook();
            let mut msg: Msg = std::mem::zeroed();
            loop {
                let desktop = FindWindowW(progman.as_ptr(), std::ptr::null());
                if desktop != 0 && GetWindow(hwnd, GW_OWNER) != desktop {
                    SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, desktop);
                    sink();
                }
                crate::wallpaper::keep_attached();
                MsgWaitForMultipleObjects(0, std::ptr::null(), 0, 3000, QS_ALLINPUT);
                while PeekMessageW(&mut msg, 0, 0, 0, 1) != 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        });
    }
}

/// 点击穿透：窗口是透明的大块区域（主窗口及独立透明子窗口），只有分页、顶栏、菜单、子窗口卡片这些地方该接鼠标，
/// 其他透明区域（包括子窗口圆角外和阴影留白）的点击要穿到后面的桌面或窗口上。页面把可点区域（CSS 像素，相对窗口客户区，
/// 4 个数 `[x, y, w, h]` 或 5 个数 `[x, y, w, h, radius]`）报给壳，壳每 40ms 看一眼鼠标在不在这些区域里，
/// 不在就让对应窗口忽略鼠标（WS_EX_TRANSPARENT），在就恢复。
/// 窗口忽略鼠标时页面收不到任何鼠标事件，所以只能由壳这边轮询光标位置来判断。
mod click_through {
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex};
    use std::sync::atomic::Ordering;
    use std::thread;
    use std::time::Duration;
    use tauri::{AppHandle, Manager};

    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetCursorPos(point: *mut Point) -> i32;
    }

    #[derive(Clone, Copy)]
    pub struct HitRegion {
        pub x: f64,
        pub y: f64,
        pub w: f64,
        pub h: f64,
        pub radius: f64,
    }

    impl HitRegion {
        pub fn from_slice(raw: &[f64]) -> Option<Self> {
            if raw.len() < 4 {
                return None;
            }
            let (x, y, w, h) = (raw[0], raw[1], raw[2], raw[3]);
            if !x.is_finite() || !y.is_finite() || !w.is_finite() || !h.is_finite() || w <= 0.0 || h <= 0.0 {
                return None;
            }
            let radius = raw.get(4).copied().unwrap_or(0.0);
            let radius = if radius.is_finite() && radius > 0.0 { radius } else { 0.0 };
            Some(Self { x, y, w, h, radius })
        }

        pub fn contains(&self, px: f64, py: f64) -> bool {
            if px < self.x || py < self.y || px >= self.x + self.w || py >= self.y + self.h {
                return false;
            }
            if self.radius <= 0.0 {
                return true;
            }
            let r = self.radius.min(self.w * 0.5).min(self.h * 0.5);
            let left = self.x + r;
            let right = self.x + self.w - r;
            let top = self.y + r;
            let bottom = self.y + self.h - r;
            let dx = if px < left {
                left - px
            } else if px > right {
                px - right
            } else {
                return true;
            };
            let dy = if py < top {
                top - py
            } else if py > bottom {
                py - bottom
            } else {
                return true;
            };
            dx * dx + dy * dy <= r * r
        }
    }

    /// 按窗口 label 存可点区域。None：整个窗口都能点（页面还没报告、开着子窗口、正在拖动）
    static REGIONS: LazyLock<Mutex<HashMap<String, Option<Vec<HitRegion>>>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    pub fn set_regions(label: &str, regions: Option<Vec<Vec<f64>>>) {
        let parsed = regions.map(|list| {
            list.iter()
                .filter_map(|raw| HitRegion::from_slice(raw))
                .collect()
        });
        REGIONS.lock().unwrap().insert(label.to_string(), parsed);
    }

    pub fn clear_window(label: &str) {
        REGIONS.lock().unwrap().remove(label);
    }

    pub fn start(app: AppHandle) {
        thread::spawn(move || {
            let mut ignoring: HashMap<String, bool> = HashMap::new();
            loop {
                thread::sleep(Duration::from_millis(40));
                let snapshot: Vec<(String, Option<Vec<HitRegion>>)> = {
                    let guard = REGIONS.lock().unwrap();
                    guard.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
                };
                if snapshot.is_empty() {
                    ignoring.clear();
                    continue;
                }
                let mut cursor = Point { x: 0, y: 0 };
                let has_cursor = unsafe { GetCursorPos(&mut cursor) } != 0;
                let test_windowed = crate::TEST_WINDOWED.load(Ordering::SeqCst);
                let mut alive = Vec::with_capacity(snapshot.len());
                for (label, regions) in snapshot {
                    if test_windowed && label == "main" {
                        continue;
                    }
                    let Some(window) = app.get_window(&label) else {
                        ignoring.remove(&label);
                        continue;
                    };
                    alive.push(label.clone());
                    let ignore = match regions {
                        None => false,
                        Some(regions) => {
                            if !has_cursor {
                                continue;
                            }
                            let (Ok(pos), Ok(size), Ok(scale)) = (
                                window.inner_position(),
                                window.inner_size(),
                                window.scale_factor(),
                            ) else {
                                continue;
                            };
                            let (px, py) = (cursor.x - pos.x, cursor.y - pos.y);
                            if px < 0 || py < 0 || px >= size.width as i32 || py >= size.height as i32 {
                                continue; // 鼠标不在窗口上，保持原状
                            }
                            let (x, y) = (px as f64 / scale, py as f64 / scale);
                            !regions.iter().any(|r| r.contains(x, y))
                        }
                    };
                    let prev = ignoring.get(&label).copied().unwrap_or(false);
                    if ignore != prev && window.set_ignore_cursor_events(ignore).is_ok() {
                        ignoring.insert(label, ignore);
                    }
                }
                ignoring.retain(|label, _| alive.iter().any(|a| a == label));
            }
        });
    }

    #[cfg(test)]
    mod tests {
        use super::HitRegion;

        #[test]
        fn rounded_rect_excludes_transparent_corners() {
            let r = HitRegion::from_slice(&[20.0, 20.0, 200.0, 100.0, 22.0]).unwrap();
            assert!(r.contains(120.0, 70.0)); // 中心
            assert!(r.contains(42.0, 21.0)); // 顶边直线段
            assert!(r.contains(21.0, 42.0)); // 左边直线段
            assert!(!r.contains(21.0, 21.0)); // 左上圆角外
            assert!(!r.contains(219.0, 21.0)); // 右上圆角外
            assert!(!r.contains(21.0, 119.0)); // 左下圆角外
            assert!(!r.contains(219.0, 119.0)); // 右下圆角外
            assert!(!r.contains(10.0, 70.0)); // 矩形外
        }

        #[test]
        fn plain_rect_keeps_all_four_corners() {
            let r = HitRegion::from_slice(&[10.0, 10.0, 100.0, 50.0]).unwrap();
            assert!(r.contains(10.0, 10.0));
            assert!(r.contains(109.9, 59.9));
            assert!(!r.contains(110.0, 30.0));
        }
    }
}

/// WebView2 的数据目录（%LOCALAPPDATA%\<identifier>\EBWebView）存着 Cookie、登录状态、历史。
/// 里面的数据库文件 WebView2 是独占打开的：只要别的进程正好开着其中一个（哪怕只读），
/// WebView2 不会报错，而是整个会话退到内存模式——页面照常工作，但看不到已保存的 Cookie，
/// 新登录也不落盘，重启就没了。2026-09-17 重启 Windows 后由「启动」文件夹拉起的那次就是这样：
/// WebView 分页里的音乐网站显示未登录，用户再登录一次，下次开机又没了；壳自己的日志文件同样没建成，
/// 说明开机那几秒里有别的程序在扫这些文件。
///
/// 两道保险：
///   1. 建窗口前先等数据目录里的关键文件都能独占打开（最多 30 秒）。已经有一个实例在跑就不等，
///      交给单实例插件处理。安装程序 taskkill 旧版本后马上启动新版本时，也靠这一步等旧的 WebView2 退干净。
///   2. 界面起来 20 秒后检查 Cookies 文件是不是被 WebView2 占着；没占着就说明退到内存模式了，
///      重启一次自己（环境变量防止反复重启）。
mod profile_guard {
    use std::{
        env, fs,
        os::windows::fs::OpenOptionsExt,
        path::{Path, PathBuf},
        thread,
        time::{Duration, Instant},
    };
    use tauri::AppHandle;

    const WAIT: Duration = Duration::from_secs(30);
    const RETRIED: &str = "WINAUTO_PROFILE_RETRIED";

    #[link(name = "user32")]
    extern "system" {
        fn FindWindowW(class: *const u16, title: *const u16) -> isize;
    }

    fn data_dir(identifier: &str) -> Option<PathBuf> {
        let base = env::var_os("LOCALAPPDATA")?;
        Some(PathBuf::from(base).join(identifier).join("EBWebView"))
    }

    fn cookies(identifier: &str) -> Option<PathBuf> {
        Some(
            data_dir(identifier)?
                .join("Default")
                .join("Network")
                .join("Cookies"),
        )
    }

    /// 文件正被别的进程开着（独占打开失败并报共享冲突）。不存在或其他错误都算没被占。
    fn busy(path: &Path) -> bool {
        match fs::OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .open(path)
        {
            Ok(_) => false,
            Err(e) => matches!(e.raw_os_error(), Some(32) | Some(33)), // ERROR_SHARING_VIOLATION / ERROR_LOCK_VIOLATION
        }
    }

    /// 单实例插件给正在跑的实例开的隐藏窗口
    fn another_instance_running(identifier: &str) -> bool {
        let wide = |s: String| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
        let class = wide(format!("{identifier}-sic"));
        let title = wide(format!("{identifier}-siw"));
        unsafe { FindWindowW(class.as_ptr(), title.as_ptr()) != 0 }
    }

    pub fn wait_until_free(identifier: &str) {
        if another_instance_running(identifier) {
            return;
        }
        let Some(dir) = data_dir(identifier) else {
            return;
        };
        let files = [
            crate::log_path(),
            dir.join("lockfile"),
            dir.join("Local State"),
            dir.join("Default").join("Preferences"),
            dir.join("Default").join("History"),
            dir.join("Default").join("Network").join("Cookies"),
        ];
        let started = Instant::now();
        let held = loop {
            let held: Vec<&Path> = files
                .iter()
                .map(PathBuf::as_path)
                .filter(|p| busy(p))
                .collect();
            if held.is_empty() || started.elapsed() > WAIT {
                break held;
            }
            thread::sleep(Duration::from_millis(250));
        };
        let waited = started.elapsed().as_secs_f32();
        if waited >= 0.5 || !held.is_empty() {
            let names: Vec<String> = held.iter().map(|p| p.display().to_string()).collect();
            crate::log_line(&format!(
                "[start] 等了 {waited:.1} 秒让别的程序放开数据文件{}",
                if names.is_empty() {
                    String::new()
                } else {
                    format!("，仍被占用：{}", names.join("；"))
                }
            ));
        }
    }

    /// 界面起来一段时间后，Cookies 还没被 WebView2 占着就是退到内存模式了：重启一次。
    pub fn verify_later(app: AppHandle) {
        thread::spawn(move || {
            thread::sleep(Duration::from_secs(20));
            let Some(path) = cookies(&app.config().identifier) else {
                return;
            };
            if !path.exists() || busy(&path) {
                return;
            }
            if env::var_os(RETRIED).is_some() {
                crate::log_line("[webview] WebView2 仍没挂上数据目录，登录状态这次不会保存（已重启过一次，不再重试）");
                return;
            }
            crate::log_line("[webview] WebView2 没挂上数据目录（Cookies 文件没被占用），登录状态不会保存：重启一次");
            env::set_var(RETRIED, "1");
            app.restart();
        });
    }
}

/// 页面报告可点区域：[[x, y, 宽, 高], ...] 或 [[x, y, 宽, 高, 圆角], ...]（CSS 像素）；传 null 表示整个窗口都能点。
#[tauri::command]
fn set_hit_regions(window: tauri::Window, regions: Option<Vec<Vec<f64>>>) {
    click_through::set_regions(window.label(), regions);
}

/// 设置里的「更新通道」：当前选的是 "release" 还是 "beta"。切换后下次启动才拉新分支
#[tauri::command]
fn update_channel_get() -> String {
    update_channel().to_string()
}

/// 设置里的「更新通道」：只收 "release" / "beta"；beta 写标记文件，release 删掉它
#[tauri::command]
fn set_update_channel(channel: String) -> Result<(), String> {
    let dir = user_data_dir().map_err(|e| format!("{e:#}"))?;
    write_update_channel(&dir, &channel)?;
    log_line(&format!(
        "[update] 更新通道改为 {channel}（{} 分支），下次启动生效",
        branch_for_channel(&channel)
    ));
    Ok(())
}

/// 钉在桌面：窗口置底（壳记住状态，从「显示桌面」回来时重新沉底，见 desktop_layer）。
#[tauri::command]
fn set_pinned(window: tauri::Window, pinned: bool) -> Result<(), String> {
    if TEST_WINDOWED.load(Ordering::SeqCst) {
        window
            .set_always_on_bottom(false)
            .map_err(|e| e.to_string())?;
        return Ok(());
    }
    window
        .set_always_on_bottom(pinned)
        .map_err(|e| e.to_string())?;
    desktop_layer::set_pinned(pinned);
    Ok(())
}

/// 页面里的兜底子窗口打开 / 关闭：不再取消桌面沉底或把主窗口提到最顶，
/// 避免整个 WinAuto 桌面盖住其他前台程序；保留命令兼容旧前端调用。
#[tauri::command]
fn set_dialog_open(
    window: tauri::Window,
    open: bool,
    rect: Option<[f64; 4]>,
) -> Result<(), String> {
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    let phys = match (rect, window.inner_position(), window.scale_factor()) {
        (Some(r), Ok(pos), Ok(scale)) => Some(stick::Rect {
            left: pos.x + (r[0] * scale).round() as i32,
            top: pos.y + (r[1] * scale).round() as i32,
            right: pos.x + ((r[0] + r[2]) * scale).round() as i32,
            bottom: pos.y + ((r[1] + r[3]) * scale).round() as i32,
        }),
        _ => None,
    };
    stick::dialog_open(hwnd, open, phys);
    Ok(())
}

pub(crate) fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(w) = app.get_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        stick::set_host_visible(true);
        if let Some(main) = app.get_webview("main") {
            webview_host::set_efficiency(&main, false);
        }
    }
}

fn boot(app: &AppHandle) -> Result<()> {
    let ready = app.state::<PageReady>();
    let guard = ready.0.lock().unwrap();
    drop(
        ready
            .1
            .wait_timeout_while(guard, Duration::from_secs(5), |r| !*r),
    );

    let data = data_dir()?;
    status(app, "start", &format!("数据目录：{}", data.display()));

    let user_dir = user_data_dir()?;
    status(app, "start", &format!("用户数据：{}", user_dir.display()));

    let repo_dir = match env::var_os("WINAUTO_DEV_DIR") {
        Some(dir) => {
            status(app, "sync", "开发模式：使用本地仓库目录");
            PathBuf::from(dir)
        }
        None => {
            let dir = data.join("app");
            // 顺序要紧：sync 会 git reset --hard 整个代码目录，
            // 所以老版本留在里面的用户文件必须先搬出来。
            migrate_user_data(&dir, &user_dir)?;
            sync_code(app, &dir)?;
            dir
        }
    };
    let app_dir = resolve_desktop_dir(&repo_dir);

    seed_user_data(&app_dir, &user_dir)?;
    wallpaper::set_code_dir(&app_dir);
    // 通道在这里记下：设置里切通道是下次启动生效，运行中查更新只查这次启动拉的分支
    // （sync_code 刚读过同一个文件；界面要等 boot 完才打开，中间改不了设置）
    code_update::set_code_dir(
        &repo_dir,
        &user_dir,
        env::var_os("WINAUTO_DEV_DIR").is_some(),
        update_channel(),
    );
    let registry = extensions::refresh(&app_dir, &user_dir)?;

    let base_python = base_python(app)?;
    // venv 必须属于当前 runtime。禁止把安装版 venv 传给测试实例：ensure_venv 在基础
    // Python 不匹配时会按恢复策略替换目录，复用共享路径会破坏另一个实例的环境。
    let venv = data.join("venv");
    sweep_discarded(&data);
    ensure_venv(app, &base_python, &venv)?;
    install_deps(app, &venv, &app_dir, &registry)?;
    let url = start_backend(app, &venv, &app_dir, &user_dir, &registry)?;

    status(app, "ready", "正在打开界面…");
    let window = app
        .get_webview("main")
        .ok_or_else(|| anyhow!("找不到主窗口"))?;
    window.navigate(url.parse().context("后台返回的地址无效")?)?;
    let _ = UI_URL.set(url.to_string());
    app.state::<Booted>().0.store(true, Ordering::SeqCst);
    // 动态壁纸（托盘里可以关）；测试用的普通窗口实例不开
    if !TEST_WINDOWED.load(Ordering::SeqCst) {
        if let Err(error) = wallpaper::open(app) {
            log_line(&format!("[wallpaper] 打开失败：{error}"));
        }
    }
    profile_guard::verify_later(app.clone());
    Ok(())
}

// ---------- 代码同步 ----------

/// 仓库重构后 Windows 桌面端位于 windows/ 子目录；兼容旧目录结构和直接指向 windows/ 的 WINAUTO_DEV_DIR。
pub(crate) fn resolve_desktop_dir(dir: &Path) -> PathBuf {
    let sub = dir.join("windows");
    if sub.join("backend").is_dir() {
        sub
    } else {
        dir.to_path_buf()
    }
}

fn has_desktop_checkout(dir: &Path) -> bool {
    dir.join("backend").exists() || dir.join("windows").join("backend").exists()
}

fn sync_code(app: &AppHandle, dir: &Path) -> Result<()> {
    let channel = update_channel();
    let branch = branch_for_channel(channel);
    status(app, "sync", &format!("正在检查更新（{channel}）…"));
    log_line(&format!("[sync] 更新通道 {channel}：拉取 {branch} 分支"));

    // 仓库是私有的，匿名下载 zip 一律 404，所以只保留 git 这一条路径：
    // 它能通过 Git Credential Manager 拿到用户已保存的凭据。
    let git = match ensure_git(app) {
        Ok(g) => g,
        Err(e) if has_desktop_checkout(dir) => {
            status(app, "sync", &format!("{e:#}；使用本地已有版本"));
            thread::sleep(Duration::from_secs(2));
            return Ok(());
        }
        Err(e) => return Err(e),
    };

    match git_sync(&git, dir, branch) {
        Ok(()) => Ok(()),
        Err(e) if has_desktop_checkout(dir) => {
            status(app, "sync", &format!("更新失败，使用本地已有版本：{e:#}"));
            thread::sleep(Duration::from_secs(2));
            Ok(())
        }
        Err(e) => Err(e.context(
            "首次拉取代码失败。仓库是私有的，需要已登录的 GitHub 凭据：\n\
             在任意终端里执行一次 `git ls-remote <仓库地址>` 完成登录后重新打开本程序",
        )),
    }
}

fn git_exe() -> Option<PathBuf> {
    // 先看自带的便携版，再看 PATH
    if let Ok(dir) = data_dir() {
        let p = dir.join("tools").join("git").join("cmd").join("git.exe");
        if p.exists() {
            return Some(p);
        }
    }
    let mut cmd = Command::new("git");
    cmd.arg("--version");
    if run_timed(&mut cmd, Duration::from_secs(20)).is_ok() {
        return Some(PathBuf::from("git"));
    }
    None
}

/// 找不到 git 就装一份便携版（自解压包，免管理员）。
fn ensure_git(app: &AppHandle) -> Result<PathBuf> {
    if let Some(g) = git_exe() {
        return Ok(g);
    }

    status(app, "sync", "未检测到 Git，正在安装便携版…");
    let tools = data_dir()?.join("tools");
    fs::create_dir_all(&tools)?;
    let sfx = tools.join("PortableGit.7z.exe");

    let mut buf = Vec::new();
    ureq::get(PORTABLE_GIT_URL)
        .call()
        .context("下载便携版 Git 失败")?
        .into_reader()
        .read_to_end(&mut buf)
        .context("下载便携版 Git 失败")?;
    if let Err(err) = verify_portable_git_sha256(&buf, PORTABLE_GIT_SHA256) {
        let _ = fs::remove_file(&sfx);
        return Err(err);
    }
    fs::write(&sfx, &buf).context("写入便携版 Git 失败")?;

    let target = tools.join("git");
    let _ = fs::remove_dir_all(&target);
    // 7-Zip 自解压：-y 全部确认，-o 指定目录
    let mut cmd = Command::new(&sfx);
    cmd.arg("-y").arg(format!("-o{}", target.display()));
    run_timed(&mut cmd, Duration::from_secs(600)).context("解压便携版 Git 失败")?;
    let _ = fs::remove_file(&sfx);

    let git = target.join("cmd").join("git.exe");
    if !git.exists() {
        bail!("便携版 Git 安装后仍找不到 git.exe");
    }
    status(app, "sync", "便携版 Git 就绪");
    Ok(git)
}

/// 已有的浅克隆是 clone --branch 出来的单分支仓库，但 fetch 显式写分支名不受 refspec 限制，结果落在 FETCH_HEAD；
/// 所以换通道（release ↔ main）也是同一条 fetch + reset，不用重新 clone。
fn git_sync(git: &Path, dir: &Path, branch: &str) -> Result<()> {
    let repo_url = effective_repo_url();
    if dir.join(".git").exists() {
        // 仓库迁移（如 Win_Auto → visuhive-assistant）后，旧安装目录的 origin 仍指着老地址，拉取前对齐到当前仓库地址
        let mut set_url = Command::new(git);
        set_url
            .arg("-C")
            .arg(dir)
            .args(["remote", "set-url", "origin", repo_url.as_str()]);
        let _ = run_timed(&mut set_url, GIT_TIMEOUT);
        let mut fetch = Command::new(git);
        fetch
            .arg("-C")
            .arg(dir)
            .args(["fetch", "--depth", "1", "origin", branch]);
        run_timed(&mut fetch, GIT_TIMEOUT)?;
        // 只重置已跟踪的文件；用户数据已经搬到 %APPDATA%\WinAuto，不在这里
        let mut reset = Command::new(git);
        reset
            .arg("-C")
            .arg(dir)
            .args(["reset", "--hard", "FETCH_HEAD"]);
        run_timed(&mut reset, GIT_TIMEOUT)?;
    } else {
        if let Some(parent) = dir.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut clone = Command::new(git);
        clone
            .args(["clone", "--depth", "1", "--branch", branch, repo_url.as_str()])
            .arg(dir);
        run_timed(&mut clone, GIT_TIMEOUT)?;
    }
    Ok(())
}

// ---------- Python 环境 ----------

fn base_python(app: &AppHandle) -> Result<PathBuf> {
    if let Some(p) = env::var_os("WINAUTO_PYTHON") {
        return Ok(p.into());
    }
    let p = app
        .path()
        .resource_dir()?
        .join("python312")
        .join("python.exe");
    if !p.exists() {
        bail!("找不到内置 Python：{}", p.display());
    }
    Ok(p)
}

/// venv 记录了基础 Python 的位置；安装目录变了就重建。
fn ensure_venv(app: &AppHandle, base_python: &Path, venv: &Path) -> Result<()> {
    let home = norm(base_python.parent().unwrap());
    let cfg = fs::read_to_string(venv.join("pyvenv.cfg")).unwrap_or_default();
    let valid = venv_python(venv).exists()
        && cfg.lines().any(|l| {
            l.split_once('=')
                .is_some_and(|(k, v)| k.trim() == "home" && norm(Path::new(v.trim())) == home)
        });
    if valid {
        return Ok(());
    }
    status(app, "venv", "正在创建 Python 环境…");
    discard_dir(venv).context("无法清理旧的 Python 环境")?;
    let mut cmd = Command::new(base_python);
    cmd.args(["-m", "venv"]).arg(venv);
    run(&mut cmd)?;
    Ok(())
}

/// 删掉一个目录，删不动就改名挪开。
///
/// std 的 remove_dir_all 会逐个打开子项（CVE-2022-21658 修复后还带上 OBJ_DONT_REPARSE），
/// 在装了某些文件系统过滤驱动的机器上会报 os error 4395「检索对象时遇到重分析点」，
/// 哪怕目录里根本没有重分析点。这会让升级卡死在「正在创建 Python 环境」，用户无法自救。
/// 改名只动父目录里的一个条目，不会触发那条路径，所以拿它兜底；
/// 挪开的目录交给后台线程尽力删除，删不掉也只是占点磁盘，不影响启动。
fn discard_dir(dir: &Path) -> Result<()> {
    if !dir.exists() {
        return Ok(());
    }
    if fs::remove_dir_all(dir).is_ok() {
        return Ok(());
    }

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let name = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "dir".into());
    let aside = dir.with_file_name(format!("{name}.old-{stamp}"));

    fs::rename(dir, &aside).with_context(|| format!("既删不掉也挪不开 {}", dir.display()))?;
    log_line(&format!(
        "[venv] 目录删除失败，已挪到 {} 并在后台清理",
        aside.display()
    ));
    thread::spawn(move || {
        let _ = fs::remove_dir_all(&aside);
    });
    Ok(())
}

/// 清掉历史遗留的 *.old-<时间戳> 目录（上次挪开后没删成的），尽力而为。
fn sweep_discarded(parent: &Path) {
    let Ok(entries) = fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.contains(".old-") && entry.path().is_dir() {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

/// requirements.txt 内容变化时才重新 pip install，哈希记在 venv 里（重建 venv 自然失效）。
fn install_deps(app: &AppHandle, venv: &Path, app_dir: &Path, registry: &Path) -> Result<()> {
    // 仓库的 requirements.txt 加上各扩展自己声明的依赖清单，任何一份变了都重新安装
    let mut reqs = vec![app_dir.join("requirements.txt")];
    reqs.extend(extensions::requirement_files(registry));
    let mut hasher = Sha256::new();
    for req in &reqs {
        hasher.update(req.to_string_lossy().as_bytes());
        hasher.update(fs::read(req).unwrap_or_default());
    }
    let hash = format!("{:x}", hasher.finalize());
    let marker = venv.join(".winauto_deps");
    if fs::read_to_string(&marker).is_ok_and(|h| h == hash) {
        return Ok(());
    }
    status(app, "deps", "正在安装依赖（首次需要几分钟）…");
    for (i, req) in reqs.iter().enumerate() {
        let mut cmd = python_cmd(venv);
        cmd.args(["-m", "pip", "install", "--disable-pip-version-check", "-r"])
            .arg(req);
        match run_streaming(app, "deps", &mut cmd) {
            Ok(()) => {}
            // 仓库自己的依赖装不上就没法启动；扩展的依赖装不上只影响那个扩展
            Err(e) if i == 0 => return Err(e),
            Err(e) => log_line(&format!(
                "[deps] 扩展依赖 {} 安装失败：{e:#}",
                req.display()
            )),
        }
    }
    fs::write(marker, hash)?;
    Ok(())
}

fn start_backend(
    app: &AppHandle,
    venv: &Path,
    app_dir: &Path,
    user_dir: &Path,
    registry: &Path,
) -> Result<String> {
    status(app, "backend", "正在启动后台…");
    let mut cmd = python_cmd(venv);
    let mut child = cmd
        .arg(app_dir.join("backend").join("server.py"))
        // 工作目录设为用户数据目录：config.ini、key.txt 这些按相对路径读写的文件
        // 就落在那里，更新代码时不会被覆盖
        .current_dir(user_dir)
        .env("WINAUTO_DATA_DIR", user_dir)
        // 后台按这份清单挂载扩展
        .env("WINAUTO_EXT_REGISTRY", registry)
        // Python 扩展加载器独立复核每个 extension.ini 的壳版本范围
        .env("WINAUTO_SHELL_VERSION", extensions::SHELL_VERSION)
        .env("WINAUTO_PARENT_PID", std::process::id().to_string())
        // stdin 保持打开，退出时关闭它通知后台收尾
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("无法启动后台进程")?;

    let err_tail = drain_to_log(child.stderr.take().unwrap(), "backend");
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let url = loop {
        let Some(line) = read_line(&mut stdout) else {
            let code = child.wait().ok().and_then(|s| s.code());
            thread::sleep(Duration::from_millis(200));
            bail!(
                "后台启动失败（退出码 {code:?}）：\n{}",
                err_tail.lock().unwrap().join("\n")
            );
        };
        match line.strip_prefix("WINAUTO_READY ") {
            Some(url) => break url.trim().to_string(),
            None => log_line(&format!("[backend] {line}")),
        }
    };
    drain_to_log(stdout, "backend");

    *app.state::<Backend>().0.lock().unwrap() = Some(child);
    watch_backend(app.clone(), err_tail);
    Ok(url)
}

/// 关闭 stdin 让后台执行退出钩子（恢复输入法等），最多等 20 秒再强制结束。
fn stop_backend(app: &AppHandle) {
    let Some(mut child) = app.state::<Backend>().0.lock().unwrap().take() else {
        return;
    };
    drop(child.stdin.take());
    for _ in 0..200 {
        if let Ok(Some(_)) = child.try_wait() {
            log_line("[backend] 已退出");
            return;
        }
        thread::sleep(Duration::from_millis(100));
    }
    log_line("[backend] 收尾超时，强制结束");
    let _ = child.kill();
}

/// 后台正常退出（退出码 0）就关闭应用；异常退出就在窗口里显示错误。
fn watch_backend(app: AppHandle, err_tail: Arc<Mutex<Vec<String>>>) {
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(500));
        let exit = {
            let state = app.state::<Backend>();
            let mut guard = state.0.lock().unwrap();
            let Some(child) = guard.as_mut() else { return };
            match child.try_wait() {
                Ok(Some(s)) => {
                    guard.take();
                    s
                }
                _ => continue,
            }
        };
        if exit.success() {
            app.exit(0);
        } else {
            let msg = format!(
                "后台进程异常退出（{exit}）\n日志：{}\n\n{}",
                log_path().display(),
                err_tail.lock().unwrap().join("\n")
            );
            log_line(&msg);
            app.state::<Booted>().0.store(false, Ordering::SeqCst);
            if let (Some(w), Some(page)) = (app.get_window("main"), app.get_webview("main")) {
                let _ = w.show();
                let _ = page.eval(&format!(
                    "document.body.innerHTML='<pre style=\"white-space:pre-wrap;padding:16px;color:#b42318\"></pre>';\
                     document.querySelector('pre').textContent={};",
                    serde_json::to_string(&msg).unwrap()
                ));
            }
        }
        return;
    });
}

fn venv_python(venv: &Path) -> PathBuf {
    venv.join("Scripts").join("python.exe")
}

fn python_cmd(venv: &Path) -> Command {
    let mut cmd = Command::new(venv_python(venv));
    cmd.env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUNBUFFERED", "1")
        .creation_flags(CREATE_NO_WINDOW);
    cmd
}

// ---------- 进程与日志工具 ----------

/// 带超时的 run：凭据管理器在无人值守时可能一直等输入，不能无限阻塞启动。
fn run_timed(cmd: &mut Command, timeout: Duration) -> Result<()> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .with_context(|| format!("无法执行 {:?}", cmd.get_program()))?;

    let err_tail = drain_to_log(child.stderr.take().unwrap(), "git");
    drain_to_log(child.stdout.take().unwrap(), "git");

    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait()? {
            Some(status) if status.success() => return Ok(()),
            Some(status) => {
                thread::sleep(Duration::from_millis(200));
                bail!(
                    "{:?} 失败（{status}）：{}",
                    cmd.get_program(),
                    err_tail.lock().unwrap().join(" / ")
                );
            }
            None => {
                if std::time::Instant::now() > deadline {
                    let _ = child.kill();
                    bail!(
                        "{:?} 超时（{} 秒）。如果弹出了 GitHub 登录窗口，请先完成登录再重试",
                        cmd.get_program(),
                        timeout.as_secs()
                    );
                }
                thread::sleep(Duration::from_millis(100));
            }
        }
    }
}

fn run(cmd: &mut Command) -> Result<()> {
    let out = cmd
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .with_context(|| format!("无法执行 {:?}", cmd.get_program()))?;
    if !out.status.success() {
        bail!(
            "{:?} 失败：{}",
            cmd.get_program(),
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

/// 运行命令，stdout 每一行都显示到进度页；失败时带上 stderr 末尾。
fn run_streaming(app: &AppHandle, stage: &str, cmd: &mut Command) -> Result<()> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .with_context(|| format!("无法执行 {:?}", cmd.get_program()))?;
    let err_tail = drain_to_log(child.stderr.take().unwrap(), stage);
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    while let Some(line) = read_line(&mut stdout) {
        status(app, stage, &line);
    }
    let exit = child.wait()?;
    if !exit.success() {
        thread::sleep(Duration::from_millis(200));
        bail!(
            "{:?} 失败：\n{}",
            cmd.get_program(),
            err_tail.lock().unwrap().join("\n")
        );
    }
    Ok(())
}

/// 读一行（按 UTF-8 宽松解码，避免编码问题卡住管道），EOF 返回 None。
fn read_line(reader: &mut impl BufRead) -> Option<String> {
    let mut buf = Vec::new();
    match reader.read_until(b'\n', &mut buf) {
        Ok(0) | Err(_) => None,
        Ok(_) => Some(String::from_utf8_lossy(&buf).trim_end().to_string()),
    }
}

/// 后台线程把输出写进日志，同时保留最后 30 行用于报错。
fn drain_to_log(stream: impl Read + Send + 'static, tag: &str) -> Arc<Mutex<Vec<String>>> {
    let tail = Arc::new(Mutex::new(Vec::new()));
    let (tail2, tag) = (tail.clone(), tag.to_string());
    thread::spawn(move || {
        let mut reader = BufReader::new(stream);
        while let Some(line) = read_line(&mut reader) {
            log_line(&format!("[{tag}] {line}"));
            let mut t = tail2.lock().unwrap();
            t.push(line);
            if t.len() > 30 {
                t.remove(0);
            }
        }
    });
    tail
}

fn status(app: &AppHandle, stage: &str, msg: &str) {
    log_line(&format!("[{stage}] {msg}"));
    if let Some(w) = app.get_webview("main") {
        let _ = w.eval(&format!(
            "window.setStatus && window.setStatus({}, {}, {})",
            serde_json::to_string(stage).unwrap(),
            serde_json::to_string(msg).unwrap(),
            serde_json::to_string(&log_path().display().to_string()).unwrap()
        ));
    }
}

/// 用户数据目录：设置、凭据、任务数据。更新只动 %LOCALAPPDATA%\WinAuto\app，
/// 不碰这里，所以用户改的东西不会被覆盖。
fn user_data_dir() -> Result<PathBuf> {
    let dir = match env::var_os("WINAUTO_DATA_DIR") {
        Some(p) if !p.is_empty() => PathBuf::from(p),
        _ => {
            let base = env::var_os("APPDATA").ok_or_else(|| anyhow!("缺少 APPDATA 环境变量"))?;
            PathBuf::from(base).join("WinAuto")
        }
    };
    fs::create_dir_all(dir.join("task"))?;
    Ok(dir)
}

/// 标记文件的内容 → 通道名。只认去掉首尾空白后正好是 beta 的；没有文件、别的内容都是 release
fn channel_from_flag(content: Option<&str>) -> &'static str {
    match content.map(str::trim) {
        Some("beta") => "beta",
        _ => "release",
    }
}

/// 通道 → 启动时拉的分支：beta 拉开发分支 main，其余拉 release
fn branch_for_channel(channel: &str) -> &'static str {
    if channel == "beta" {
        "main"
    } else {
        "release"
    }
}

/// 读某个用户数据目录里的更新通道；文件不存在、读不到（比如被建成了文件夹）都当 release
fn update_channel_in(dir: &Path) -> &'static str {
    channel_from_flag(
        fs::read_to_string(dir.join(UPDATE_CHANNEL_FILE))
            .ok()
            .as_deref(),
    )
}

fn update_channel() -> &'static str {
    user_data_dir().map_or("release", |dir| update_channel_in(&dir))
}

/// 写更新通道：beta 写标记文件，release 删掉它（本来就没有也算成功），别的值拒绝、不动文件
fn write_update_channel(dir: &Path, channel: &str) -> Result<(), String> {
    let flag = dir.join(UPDATE_CHANNEL_FILE);
    match channel {
        "beta" => fs::write(&flag, b"beta").map_err(|e| format!("写入更新通道失败：{e}")),
        "release" => match fs::remove_file(&flag) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("写入更新通道失败：{e}")),
        },
        other => Err(format!("未知的更新通道：{other}（只能是 release 或 beta）")),
    }
}

/// 程序会写回的文件清单：(相对路径, 仓库里的模板名)。模板为 None 表示没有默认值。
const USER_FILES: &[(&str, Option<&str>)] = &[
    ("config.ini", Some("config.default.ini")),
    ("Prompt_config.ini", Some("Prompt_config.default.ini")),
    (
        "audio_device_config.ini",
        Some("audio_device_config.default.ini"),
    ),
    ("task/content.csv", Some("task/content.default.csv")),
    ("task/temperature_records.txt", None),
    // 窗口使用记录：老版本写在代码目录的 task\ 下
    ("task/daily_app_usage.csv", None),
    ("daily_app_usage.csv", None),
    ("language_backup.json", None),
    ("content.txt", None),
    ("key.txt", None),
    ("credentials.json", None),
];

/// 一次性迁移：老版本把用户文件放在代码目录里，而更新会 git reset --hard 掉它们。
/// 必须在 sync_code 之前调用。目标已存在就跳过，绝不覆盖用户已有的文件。
fn migrate_user_data(app_dir: &Path, user_dir: &Path) -> Result<()> {
    if !app_dir.exists() {
        return Ok(()); // 首次安装，没有可迁移的
    }
    for (rel, _) in USER_FILES {
        let target = user_dir.join(rel);
        if target.exists() {
            continue;
        }
        let legacy = app_dir.join(rel);
        if !legacy.is_file() {
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(&legacy, &target).with_context(|| format!("迁移 {rel} 失败"))?;
        log_line(&format!("[data] 已从代码目录迁移 {rel}"));
    }
    Ok(())
}

/// 用仓库里的 .default 模板补齐还缺的文件。在 sync_code 之后调用。
fn seed_user_data(app_dir: &Path, user_dir: &Path) -> Result<()> {
    for (rel, template) in USER_FILES {
        let Some(t) = template else { continue };
        let target = user_dir.join(rel);
        if target.exists() {
            continue;
        }
        let src = app_dir.join(t);
        if !src.is_file() {
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(&src, &target).with_context(|| format!("播种 {rel} 失败"))?;
        log_line(&format!("[data] 已用模板生成 {rel}"));
    }
    Ok(())
}

fn data_dir() -> Result<PathBuf> {
    if let Some(dir) = env::var_os("WINAUTO_RUNTIME_DIR").filter(|value| !value.is_empty()) {
        let dir = PathBuf::from(dir);
        fs::create_dir_all(dir.join("logs"))?;
        return Ok(dir);
    }
    let base = env::var_os("LOCALAPPDATA").ok_or_else(|| anyhow!("缺少 LOCALAPPDATA 环境变量"))?;
    let dir = PathBuf::from(base).join("WinAuto");
    fs::create_dir_all(dir.join("logs"))?;
    Ok(dir)
}

fn log_path() -> PathBuf {
    if let Some(dir) = env::var_os("WINAUTO_RUNTIME_DIR").filter(|value| !value.is_empty()) {
        return PathBuf::from(dir).join("logs").join("winauto.log");
    }
    env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_default()
        .join("WinAuto")
        .join("logs")
        .join("winauto.log")
}

fn isolated_test_identifier(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() || value.len() > 40 {
        return Err("名称不能为空且最多 40 个字符".into());
    }
    if !value
        .bytes()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    {
        return Err("只能包含小写字母、数字和连字符".into());
    }
    Ok(format!("com.nice9tian.winauto.test.{value}"))
}

/// 日志文件每次启动覆盖。第一次建不成（开机时可能被别的程序占着）就下次再试，不能从此一直不写。
fn log_line(line: &str) {
    static LOG: Mutex<Option<File>> = Mutex::new(None);
    let mut log = LOG.lock().unwrap();
    if log.is_none() {
        let path = log_path();
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        *log = File::create(path).ok();
    }
    if let Some(file) = log.as_mut() {
        let _ = writeln!(file, "{line}");
    }
}

fn norm(p: &Path) -> String {
    p.to_string_lossy()
        .trim_start_matches(r"\\?\")
        .trim_end_matches('\\')
        .to_lowercase()
}

#[cfg(test)]
mod webview2_args_tests {
    #[test]
    fn every_webview_shares_the_same_webview2_arguments() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(
            conf["app"]["windows"][0]["additionalBrowserArgs"].as_str(),
            Some(super::WEBVIEW2_ARGS),
            "主窗口的 additionalBrowserArgs 必须和网页分页、独立子窗口用的 WEBVIEW2_ARGS 相同，否则后建的 WebView 建不出来"
        );
        assert!(super::WEBVIEW2_ARGS.contains("--autoplay-policy=no-user-gesture-required"));
        assert!(super::WEBVIEW2_ARGS.starts_with("--disable-features=msWebOOUI,msPdfOOUI "));
        assert!(!super::WEBVIEW2_ARGS.contains("msSmartScreenProtection"));
    }
}

#[cfg(test)]
mod portable_git_tests {
    use super::{
        resolve_repo_url, sha256_hex, verify_portable_git_sha256, PORTABLE_GIT_SHA256, REPO_URL,
    };

    #[test]
    fn portable_git_sha256_constant_is_valid_64_char_lowercase_hex() {
        assert_eq!(PORTABLE_GIT_SHA256.len(), 64);
        assert!(PORTABLE_GIT_SHA256
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
    }

    #[test]
    fn verify_portable_git_sha256_accepts_matching_digest() {
        let payload = b"portable-git-payload";
        let digest = sha256_hex(payload);
        assert_eq!(digest.len(), 64);
        verify_portable_git_sha256(payload, &digest).unwrap();
        verify_portable_git_sha256(payload, &format!("  {}  ", digest.to_uppercase())).unwrap();
    }

    #[test]
    fn verify_portable_git_sha256_rejects_tampered_empty_or_malformed_digest() {
        let payload = b"portable-git-payload";
        let expected = sha256_hex(payload);

        let tampered_err = verify_portable_git_sha256(b"tampered-payload", &expected)
            .unwrap_err()
            .to_string();
        assert!(tampered_err.contains(&expected));
        assert!(tampered_err.contains(&sha256_hex(b"tampered-payload")));

        assert!(verify_portable_git_sha256(b"", PORTABLE_GIT_SHA256).is_err());

        for bad_hex in ["", "abc", &"z".repeat(64), &"0".repeat(63), &"0".repeat(65)] {
            assert!(
                verify_portable_git_sha256(payload, bad_hex).is_err(),
                "expected malformed digest {bad_hex:?} to fail"
            );
        }
    }

    #[test]
    fn resolve_repo_url_uses_default_or_trimmed_override() {
        assert_eq!(resolve_repo_url(None), REPO_URL);
        assert_eq!(resolve_repo_url(Some("")), REPO_URL);
        assert_eq!(resolve_repo_url(Some("   \t\n  ")), REPO_URL);
        assert_eq!(
            resolve_repo_url(Some("  https://example.com/custom/visuhive-assistant.git  ")),
            "https://example.com/custom/visuhive-assistant.git"
        );
    }
}

#[cfg(test)]
mod update_channel_tests {
    use super::{branch_for_channel, update_channel_in, write_update_channel, UPDATE_CHANNEL_FILE};
    use std::{fs, path::PathBuf};

    /// 每个用例一个新的临时目录，模拟用户数据目录；不碰真的 %APPDATA%\WinAuto
    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "winauto-update-channel-{}-{name}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn branch_with(content: Option<&str>) -> &'static str {
        let dir =
            temp_dir(&format!("{content:?}").replace(|c: char| !c.is_ascii_alphanumeric(), "_"));
        if let Some(text) = content {
            fs::write(dir.join(UPDATE_CHANNEL_FILE), text).unwrap();
        }
        let branch = branch_for_channel(update_channel_in(&dir));
        let _ = fs::remove_dir_all(&dir);
        branch
    }

    #[test]
    fn marker_file_picks_the_branch() {
        assert_eq!(branch_with(None), "release", "没有标记文件拉 release");
        assert_eq!(branch_with(Some("beta")), "main");
        assert_eq!(branch_with(Some("beta\n")), "main", "带换行也认");
        assert_eq!(branch_with(Some("beta\r\n")), "main", "CRLF 也认");
        assert_eq!(branch_with(Some("  beta  ")), "main");
        for other in ["", "release", "main", "BETA", "beta2", "b eta"] {
            assert_eq!(branch_with(Some(other)), "release", "{other:?}");
        }
    }

    #[test]
    fn unreadable_marker_falls_back_to_release() {
        let dir = temp_dir("unreadable");
        fs::create_dir_all(dir.join(UPDATE_CHANNEL_FILE)).unwrap();
        assert_eq!(update_channel_in(&dir), "release");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn set_update_channel_round_trip() {
        let dir = temp_dir("round-trip");
        let flag = dir.join(UPDATE_CHANNEL_FILE);
        write_update_channel(&dir, "release").unwrap();
        assert!(!flag.exists(), "本来没有文件时选 release 也成功");
        write_update_channel(&dir, "beta").unwrap();
        assert_eq!(update_channel_in(&dir), "beta");
        assert!(write_update_channel(&dir, "main").is_err());
        assert_eq!(update_channel_in(&dir), "beta", "拒绝时不动原来的选择");
        write_update_channel(&dir, "release").unwrap();
        assert!(!flag.exists());
        assert_eq!(update_channel_in(&dir), "release");
        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod isolation_tests {
    use super::isolated_test_identifier;

    #[test]
    fn test_instance_identifier_is_namespaced_and_strict() {
        assert_eq!(
            isolated_test_identifier("astra-glow").unwrap(),
            "com.nice9tian.winauto.test.astra-glow"
        );
        for invalid in [
            "",
            "UPPER",
            "has space",
            "slash/name",
            "01234567890123456789012345678901234567890",
        ] {
            assert!(
                isolated_test_identifier(invalid).is_err(),
                "accepted {invalid:?}"
            );
        }
    }
}
