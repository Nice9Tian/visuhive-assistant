//! 托盘菜单里的「快捷启动」动态项。
//!
//! 界面启动以及设置里的 `quick_launch` 变化时，调用 Tauri 命令 `set_tray_quick_launch`
//! 把 `[{id, name}]` 推给壳；壳在主线程重建托盘菜单（快捷启动项排在最上方，非空时加一条分隔线，
//! 下方复用 `create_tray` 创建的四个固定菜单项句柄，保证「动态壁纸」勾选框句柄不失效）。
//! 用户在托盘点某个快捷启动项时，壳先唤醒主窗口（`show_main`），再往主窗口派发
//! `winauto-quick-launch` 事件（载荷 `{id}`），由界面按顺序执行步骤。

use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};
use tauri::{
    menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem},
    AppHandle, Manager, Wry,
};

pub const MENU_ID_PREFIX: &str = "quick_launch:";
pub const MAX_ID_LEN: usize = 40;
pub const MAX_NAME_LEN: usize = 40;
pub const MAX_ITEMS: usize = 64;

/// 界面通过 `set_tray_quick_launch` 传给壳的托盘快捷启动条目。
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuickLaunchItem {
    pub id: String,
    pub name: String,
}

/// 托盘固定菜单项：建一次后一直复用，重建菜单时不能新建 CheckMenuItem，否则 wallpaper.rs 里的句柄会失效。
pub struct FixedTrayItems {
    pub show: MenuItem<Wry>,
    pub import: MenuItem<Wry>,
    pub live_wallpaper: CheckMenuItem<Wry>,
    pub quit: MenuItem<Wry>,
}

static FIXED_ITEMS: OnceLock<FixedTrayItems> = OnceLock::new();
static CURRENT_ITEMS: Mutex<Vec<QuickLaunchItem>> = Mutex::new(Vec::new());

pub fn set_fixed_tray_items(items: FixedTrayItems) -> &'static FixedTrayItems {
    let _ = FIXED_ITEMS.set(items);
    FIXED_ITEMS.get().expect("固定托盘菜单项已初始化")
}

/// 生成托盘菜单项 id：`quick_launch:<id>`。
pub fn encode_menu_id(item_id: &str) -> String {
    format!("{MENU_ID_PREFIX}{item_id}")
}

/// 从托盘菜单事件 id 解析快捷启动项 id；不是快捷启动项或 id 非法时返回 `None`。
pub fn decode_menu_id(menu_id: &str) -> Option<&str> {
    let id = menu_id.strip_prefix(MENU_ID_PREFIX)?;
    if is_valid_item_id(id) {
        Some(id)
    } else {
        None
    }
}

pub fn is_valid_item_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// 从 JSON 值解析单个 `{id, name}` 条目。
pub fn parse_item_value(raw: &Value) -> Option<QuickLaunchItem> {
    let obj = raw.as_object()?;
    let id = obj.get("id")?.as_str()?.to_string();
    let name = obj.get("name")?.as_str()?.to_string();
    Some(QuickLaunchItem { id, name })
}

/// 对传入的快捷启动项做基本校验：去首尾空白、跳过空项与非法 id、截断过长名称、按 id 去重、限制总条数。
pub fn sanitize_items(items: Vec<QuickLaunchItem>) -> Vec<QuickLaunchItem> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in items {
        if out.len() >= MAX_ITEMS {
            break;
        }
        let id = item.id.trim().to_string();
        if !is_valid_item_id(&id) || !seen.insert(id.clone()) {
            continue;
        }
        let trimmed_name = item.name.trim();
        if trimmed_name.is_empty() {
            continue;
        }
        let name: String = trimmed_name.chars().take(MAX_NAME_LEN).collect();
        out.push(QuickLaunchItem { id, name });
    }
    out
}

pub fn sanitize_value_items(items: &[Value]) -> Vec<QuickLaunchItem> {
    let parsed: Vec<QuickLaunchItem> = items.iter().filter_map(parse_item_value).collect();
    sanitize_items(parsed)
}

pub fn items_changed(previous: &[QuickLaunchItem], next: &[QuickLaunchItem]) -> bool {
    previous != next
}

/// 组装托盘菜单：若有快捷启动项则排在最上方并加分隔线，下方是固定菜单项。
pub fn build_tray_menu(
    app: &AppHandle,
    fixed: &FixedTrayItems,
    quick_items: &[QuickLaunchItem],
) -> tauri::Result<Menu<Wry>> {
    let mut dynamic_items: Vec<MenuItem<Wry>> = Vec::with_capacity(quick_items.len());
    for item in quick_items {
        let menu_id = encode_menu_id(&item.id);
        dynamic_items.push(MenuItem::with_id(
            app,
            menu_id,
            &item.name,
            true,
            None::<&str>,
        )?);
    }
    let separator = if dynamic_items.is_empty() {
        None
    } else {
        Some(PredefinedMenuItem::separator(app)?)
    };

    let mut refs: Vec<&dyn IsMenuItem<Wry>> = Vec::with_capacity(dynamic_items.len() + 5);
    for item in &dynamic_items {
        refs.push(item);
    }
    if let Some(sep) = &separator {
        refs.push(sep);
    }
    refs.push(&fixed.show);
    refs.push(&fixed.import);
    refs.push(&fixed.live_wallpaper);
    refs.push(&fixed.quit);

    Menu::with_items(app, &refs)
}

fn update_tray_menu(app: &AppHandle, items: &[QuickLaunchItem]) -> tauri::Result<()> {
    let (Some(fixed), Some(tray)) = (FIXED_ITEMS.get(), app.tray_by_id("main")) else {
        return Ok(());
    };
    let menu = build_tray_menu(app, fixed, items)?;
    tray.set_menu(Some(menu))
}

/// 界面同步托盘里的快捷启动项：校验后在主线程重建托盘菜单。
#[tauri::command]
pub fn set_tray_quick_launch(app: AppHandle, items: Vec<Value>) -> Result<(), String> {
    let sanitized = sanitize_value_items(&items);
    {
        let mut current = CURRENT_ITEMS.lock().unwrap();
        if !items_changed(&current, &sanitized) {
            return Ok(());
        }
        *current = sanitized.clone();
    }
    let handle = app.clone();
    app.run_on_main_thread(move || {
        if let Err(error) = update_tray_menu(&handle, &sanitized) {
            crate::log_line(&format!("[quick_launch] 更新托盘菜单失败：{error}"));
        }
    })
    .map_err(|e| e.to_string())
}

/// 托盘菜单点击快捷启动项：先唤醒主窗口，再往主窗口派发 `winauto-quick-launch` 事件。
pub fn trigger_from_tray(app: AppHandle, item_id: String) {
    let id = item_id.trim().to_string();
    if !is_valid_item_id(&id) {
        return;
    }
    crate::show_main(&app);
    if let Some(w) = app.get_webview("main") {
        let detail = json!({ "id": id });
        let _ = w.eval(&format!(
            "window.dispatchEvent(new CustomEvent('winauto-quick-launch', {{ detail: {detail} }}))"
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::{
        decode_menu_id, encode_menu_id, items_changed, sanitize_items, sanitize_value_items,
        QuickLaunchItem, MAX_ID_LEN, MAX_ITEMS, MAX_NAME_LEN,
    };
    use serde_json::json;

    #[test]
    fn encodes_and_decodes_quick_launch_menu_ids() {
        let menu_id = encode_menu_id("ql_daily-1");
        assert_eq!(menu_id, "quick_launch:ql_daily-1");
        assert_eq!(decode_menu_id(&menu_id), Some("ql_daily-1"));

        for other in [
            "show",
            "import",
            "wallpaper",
            "quit",
            "quick_launch:",
            "quick_launch:bad id",
            "quick_launch:../escape",
            &format!("quick_launch:{}", "a".repeat(MAX_ID_LEN + 1)),
        ] {
            assert_eq!(decode_menu_id(other), None, "should reject {other:?}");
        }
    }

    #[test]
    fn sanitizes_items_trimming_skipping_empty_and_deduplicating() {
        let raw = vec![
            QuickLaunchItem {
                id: "  ql_1  ".into(),
                name: "  一键准备  ".into(),
            },
            QuickLaunchItem {
                id: "ql_1".into(),
                name: "重复项应忽略".into(),
            },
            QuickLaunchItem {
                id: "".into(),
                name: "空 id".into(),
            },
            QuickLaunchItem {
                id: "ql_empty_name".into(),
                name: "   ".into(),
            },
            QuickLaunchItem {
                id: "bad id!".into(),
                name: "非法 id".into(),
            },
            QuickLaunchItem {
                id: "a".repeat(MAX_ID_LEN + 1),
                name: "超长 id".into(),
            },
            QuickLaunchItem {
                id: "ql_long_name".into(),
                name: "字".repeat(MAX_NAME_LEN + 10),
            },
        ];
        let cleaned = sanitize_items(raw);
        assert_eq!(
            cleaned,
            vec![
                QuickLaunchItem {
                    id: "ql_1".into(),
                    name: "一键准备".into(),
                },
                QuickLaunchItem {
                    id: "ql_long_name".into(),
                    name: "字".repeat(MAX_NAME_LEN),
                },
            ]
        );
    }

    #[test]
    fn enforces_max_item_count_and_parses_json_values() {
        let raw: Vec<_> = (0..(MAX_ITEMS + 10))
            .map(|i| json!({ "id": format!("item_{i}"), "name": format!("项 {i}") }))
            .collect();
        let cleaned = sanitize_value_items(&raw);
        assert_eq!(cleaned.len(), MAX_ITEMS);
        assert_eq!(cleaned[0].id, "item_0");
        assert_eq!(cleaned[MAX_ITEMS - 1].id, format!("item_{}", MAX_ITEMS - 1));
    }

    #[test]
    fn detects_menu_item_changes() {
        let a = vec![QuickLaunchItem {
            id: "a".into(),
            name: "甲".into(),
        }];
        let b = vec![QuickLaunchItem {
            id: "a".into(),
            name: "乙".into(),
        }];
        assert!(!items_changed(&a, &a));
        assert!(items_changed(&a, &b));
        assert!(items_changed(&a, &[]));
    }
}
