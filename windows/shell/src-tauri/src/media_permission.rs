//! 主界面要麦克风时直接允许，不弹 WebView2 的权限框（录音机扩展用 getUserMedia 录音）。
//!
//! 只认自家后台的页面：请求网址的协议、主机、端口必须和壳打开的后台地址（`UI_URL`）完全一样，
//! 也就是 `http://127.0.0.1:<后台端口>`。别的网站（主窗口被导航走、页面里嵌的外部网页）和别的权限
//! （摄像头、定位、通知……）一概不碰，照 WebView2 默认处理。
//! 为什么不让用户点一次「允许」就算了：后台端口每次启动都变，WebView2 记住的「允许」按网址算，
//! 每次启动后第一次录音都会再弹一次；而且钉在桌面底层时那个框可能被盖住。

use tauri::{Manager, Runtime, Url};

/// `uri` 是不是壳自己的后台页面（协议、主机、端口都相同）
pub fn is_own_page(uri: &str, ui_url: Option<&str>) -> bool {
    let (Some(ui), Ok(asked)) = (ui_url.and_then(|u| Url::parse(u).ok()), Url::parse(uri)) else {
        return false;
    };
    asked.scheme() == "http"
        && asked.host_str() == Some("127.0.0.1")
        && asked.scheme() == ui.scheme()
        && asked.host_str() == ui.host_str()
        && asked.port_or_known_default() == ui.port_or_known_default()
}

fn attach_own_microphone<F>(with_webview: F)
where
    F: FnOnce(Box<dyn FnOnce(tauri::webview::PlatformWebview) + Send + 'static>) -> tauri::Result<()>,
{
    let _ = with_webview(Box::new(|platform| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
            COREWEBVIEW2_PERMISSION_STATE_ALLOW,
        };
        use webview2_com::{take_pwstr, PermissionRequestedEventHandler};
        use windows::core::PWSTR;

        let Ok(core) = platform.controller().CoreWebView2() else {
            return;
        };
        let handler = PermissionRequestedEventHandler::create(Box::new(|_, args| {
            let Some(args) = args else {
                return Ok(());
            };
            let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
            args.PermissionKind(&mut kind)?;
            if kind != COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                return Ok(());
            }
            let mut uri = PWSTR::null();
            args.Uri(&mut uri)?;
            let uri = take_pwstr(uri);
            if is_own_page(&uri, crate::ui_url()) {
                args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
            }
            Ok(())
        }));
        let mut token = 0i64;
        let _ = core.add_PermissionRequested(&handler, &mut token);
    }));
}

/// 给主窗口挂 PermissionRequested：自家后台页面的麦克风请求直接允许。
pub fn allow_own_microphone<R: Runtime>(app: &tauri::AppHandle<R>) {
    let Some(webview) = app.get_webview("main") else {
        return;
    };
    attach_own_microphone(|cb| webview.with_webview(cb));
}

/// 给独立工具窗（WebviewWindow）挂相同的自家后台麦克风放行。
pub fn allow_own_microphone_for_window<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    attach_own_microphone(|cb| window.with_webview(cb));
}

#[cfg(test)]
mod tests {
    use super::is_own_page;

    #[test]
    fn only_the_backend_origin_is_allowed() {
        let ui = Some("http://127.0.0.1:12435/");
        assert!(is_own_page("http://127.0.0.1:12435/", ui));
        assert!(is_own_page("http://127.0.0.1:12435/ext/recorder/ui.js", ui));
        assert!(!is_own_page("http://127.0.0.1:12436/", ui), "别的端口（本机别的程序）");
        assert!(!is_own_page("http://localhost:12435/", ui));
        assert!(!is_own_page("https://127.0.0.1:12435/", ui));
        assert!(!is_own_page("https://example.com/", ui));
        assert!(!is_own_page("http://127.0.0.1:12435.evil.com/", ui));
        assert!(!is_own_page("not a url", ui));
        assert!(!is_own_page("http://127.0.0.1:12435/", None), "后台还没起来");
    }
}
