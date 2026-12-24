//! 扩展声明的独立工具窗。它是无 owner 的无边框透明顶层窗口，不跟随主窗口显隐、不抬升主窗口，
//! 与设置独立窗口保持一致：圆角外和阴影留白透明并点击穿透，内部标题栏事件转发为原生拖动。

use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

// 为 dialog.dlg 外阴影（14px 14px 30px）留足透明衰减边距（左 48 + 右 76 = 124，上 36 + 下 76 = 112）
const SHADOW_PAD_W: u32 = 124;
const SHADOW_PAD_H: u32 = 112;

fn valid_part(value: &str, max: usize, punctuation: bool) -> bool {
    !value.is_empty()
        && value.len() <= max
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || byte == b'_'
                || (punctuation && matches!(byte, b'.' | b':' | b'-'))
        })
}

fn label_for(ext_id: &str, dialog_key: &str) -> Result<String, String> {
    if !valid_part(ext_id, 64, false) || !valid_part(dialog_key, 80, true) {
        return Err("扩展或窗口标识无效".into());
    }
    // Tauri label 不接受点和冒号；短摘要避免任意长度、冲突和字符转义问题。
    let digest = sha2::Sha256::digest(format!("{ext_id}\0{dialog_key}").as_bytes());
    use sha2::Digest;
    Ok(format!(
        "detached-{}",
        digest[..10]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    ))
}

fn detached_url(base: &str, ext_id: &str, dialog_key: &str) -> Result<Url, String> {
    if !valid_part(ext_id, 64, false) || !valid_part(dialog_key, 80, true) {
        return Err("扩展或窗口标识无效".into());
    }
    let mut url = Url::parse(base).map_err(|_| "后台界面地址无效".to_string())?;
    url.set_path("/detached.html");
    let token = url
        .query_pairs()
        .find(|(key, _)| key == "token")
        .map(|(_, value)| value.into_owned())
        .ok_or_else(|| "后台界面地址缺少令牌".to_string())?;
    url.set_query(None);
    url.query_pairs_mut()
        .append_pair("token", &token)
        .append_pair("ext", ext_id)
        .append_pair("dialog", dialog_key);
    Ok(url)
}

#[tauri::command]
pub async fn open_detached_dialog(
    app: AppHandle,
    ext_id: String,
    dialog_key: String,
    title: String,
    width: Option<u32>,
    height: Option<u32>,
    always_on_top: Option<bool>,
) -> Result<(), String> {
    let label = label_for(&ext_id, &dialog_key)?;
    let pin_top = always_on_top.unwrap_or(false);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.unminimize();
        let _ = window.show();
        if pin_top {
            let _ = window.set_always_on_top(true);
        }
        let _ = window.set_focus();
        return Ok(());
    }
    let base = super::UI_URL
        .get()
        .ok_or_else(|| "后台界面尚未就绪".to_string())?;
    let url = detached_url(base, &ext_id, &dialog_key)?;
    let width = width
        .unwrap_or(600)
        .saturating_add(SHADOW_PAD_W)
        .clamp(420, 1600) as f64;
    let height = height
        .unwrap_or(620)
        .saturating_add(SHADOW_PAD_H)
        .clamp(320, 1100) as f64;
    let title = title.trim();
    let title = if title.is_empty() {
        "WinAuto 工具"
    } else {
        title
    };
    let window = WebviewWindowBuilder::new(&app, label, WebviewUrl::External(url))
        .additional_browser_args(crate::WEBVIEW2_ARGS)
        .title(title.chars().take(120).collect::<String>())
        .inner_size(width, height)
        .min_inner_size(420.0, 320.0)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .resizable(false)
        .always_on_top(pin_top)
        .skip_taskbar(false)
        .center()
        .focused(true)
        .build()
        .map_err(|error| error.to_string())?;
    crate::media_permission::allow_own_microphone_for_window(&window);
    Ok(())
}

#[tauri::command]
pub fn close_detached_dialog(window: WebviewWindow) -> Result<(), String> {
    if !window.label().starts_with("detached-") {
        return Err("只能关闭独立工具窗".into());
    }
    window.close().map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::{detached_url, label_for};

    #[test]
    fn label_is_stable_and_rejects_unsafe_ids() {
        assert_eq!(
            label_for("teacher", "teacher").unwrap(),
            label_for("teacher", "teacher").unwrap()
        );
        assert!(label_for("../teacher", "teacher").is_err());
        assert!(label_for("teacher", "bad/value").is_err());
    }

    #[test]
    fn url_keeps_only_bootstrap_token_and_encodes_identity() {
        let url = detached_url(
            "http://127.0.0.1:1234/?token=secret&old=1",
            "teacher",
            "voice:main",
        )
        .unwrap();
        assert_eq!(url.path(), "/detached.html");
        let query: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(query.get("token").map(String::as_str), Some("secret"));
        assert_eq!(query.get("ext").map(String::as_str), Some("teacher"));
        assert_eq!(query.get("dialog").map(String::as_str), Some("voice:main"));
        assert!(!query.contains_key("old"));
    }
}
