//! 设置的独立原生窗口（demo）。
//!
//! 以前点顶栏齿轮，设置是主窗口 WebView 里的 `<dialog>`：主窗口钉在桌面时，打开设置要先把整个主窗口
//! 提到最顶、暂停沉底、藏起重叠的贴住窗口（见 main.rs 的 set_dialog_open），设置也出不了主窗口的范围。
//! 这里改成一个和主窗口无关的标准顶层窗口：有自己的标题栏和任务栏按钮，可以拖到任何地方，
//! 主窗口留在桌面层不动。窗口里加载后台的 `/settings.html`，和主窗口用同一个后台、同一套事件。

use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub const LABEL: &str = "settings";

fn settings_url(base: &str) -> Result<Url, String> {
    let mut url = Url::parse(base).map_err(|_| "后台界面地址无效".to_string())?;
    let token = url
        .query_pairs()
        .find(|(key, _)| key == "token")
        .map(|(_, value)| value.into_owned())
        .ok_or_else(|| "后台界面地址缺少令牌".to_string())?;
    url.set_path("/settings.html");
    url.set_query(None);
    url.query_pairs_mut().append_pair("token", &token);
    Ok(url)
}

/// 打开设置窗口；已经开着就把它拿到前面来
#[tauri::command]
pub async fn open_settings_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let base = super::UI_URL
        .get()
        .ok_or_else(|| "后台界面尚未就绪".to_string())?;
    let url = settings_url(base)?;
    WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(url))
        .additional_browser_args(crate::WEBVIEW2_ARGS)
        .title("WinAuto 设置")
        .inner_size(640.0, 460.0)
        .min_inner_size(440.0, 340.0)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .resizable(false)
        .skip_taskbar(false)
        .center()
        .focused(true)
        .build()
        .map_err(|error| error.to_string())?;
    Ok(())
}

/// 设置页里点「完成」或按 Esc：关掉自己（只能关设置窗口）
#[tauri::command]
pub fn close_settings_window(window: WebviewWindow) -> Result<(), String> {
    if window.label() != LABEL {
        return Err("只能关闭设置窗口".into());
    }
    window.close().map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::settings_url;

    #[test]
    fn url_points_at_settings_page_and_keeps_only_token() {
        let url = settings_url("http://127.0.0.1:1234/?token=secret&old=1").unwrap();
        assert_eq!(url.path(), "/settings.html");
        let query: Vec<_> = url.query_pairs().into_owned().collect();
        assert_eq!(query, vec![("token".to_string(), "secret".to_string())]);
    }

    #[test]
    fn url_without_token_is_rejected() {
        assert!(settings_url("http://127.0.0.1:1234/").is_err());
    }
}
