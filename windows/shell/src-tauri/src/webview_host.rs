//! 通用 WebView 分页宿主。页面以稳定 pageId 归属，原生 label 仅为实现细节。
//! 只允许 HTTP(S)；远程子页不获得主界面的 Tauri capability。
//!
//! 网页适配器：WebView 扩展把每个子插件的「适配器」（精确 host 列表、注入脚本、上报字段白名单、大小上限）
//! 用 webview_register_adapter 登记给壳。壳不认识任何具体网站：创建子网页时把已登记的脚本包一层
//! 「host 精确匹配才运行」的外壳注入；远端页面只能经 webview_adapter_report 上报，壳按原生 label 反查 pageId、
//! 复核当前网址属于该适配器、文档代次、字段白名单和大小上限后，才发 webview-adapter-state 给主页面。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tauri::{
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl,
};

/// 注入每个子 WebView。嵌入页没有独立浏览器 chrome；如果远端页面在离站时弹 beforeunload 确认框，
/// 折叠/隐藏的子 WebView 会让系统禁用宿主窗口，却看不到该确认框。因此最早注册捕获监听，
/// 禁止远端页面用不可见模态框锁住宿主。本监听只吞掉后续处理器，自身绝不请求确认框。
const GUARD_SCRIPT: &str = r#"(() => {
  if (window.top !== window) return;
  window.addEventListener("beforeunload", (event) => {
    event.stopImmediatePropagation();
  }, true);
})();"#;

/// 适配器外壳：host 精确匹配才运行子插件脚本。脚本拿到的 `adapter` 通道只有三样：
/// report(state) 上报状态、handle(fn) 登记动作处理函数、onReport(fn) 宿主主动要一次状态。
const ADAPTER_WRAPPER: &str = r#"(() => {
  if (window.top !== window) return;
  const hosts = __WINAUTO_ADAPTER_HOSTS__;
  const id = __WINAUTO_ADAPTER_ID__;
  const host = String(location.hostname || "").toLowerCase().replace(/\.+$/, "");
  if (!hosts.includes(host) || window.__winautoAdapter) return;
  const send = (report) => window.__TAURI_INTERNALS__
    ? window.__TAURI_INTERNALS__.invoke("webview_adapter_report", { report })
    : Promise.reject(new Error("没有宿主通道"));
  const generation = () => Number(window.__winautoDocumentGeneration || 0);
  let handler = null, poll = null;
  const adapter = Object.freeze({
    id,
    report(state) {
      const current = generation();
      if (!Number.isSafeInteger(current) || current < 1) return Promise.resolve(false);
      return send({ adapter: id, generation: current, state }).then(() => true);
    },
    handle(fn) { handler = typeof fn === "function" ? fn : null; },
    onReport(fn) { poll = typeof fn === "function" ? fn : null; },
  });
  const reply = (requestId, ok, value) => send({ adapter: id, generation: generation(), reply: ok
    ? { id: requestId, ok: true, result: value === undefined ? null : value }
    : { id: requestId, ok: false, error: String(value || "动作失败").slice(0, 300) } }).catch(() => {});
  Object.defineProperty(window, "__winautoAdapter", { value: Object.freeze({
    invoke(requestId, action, args) {
      Promise.resolve().then(() => {
        if (action === "__report") { if (poll) poll(); return null; }
        if (!handler) throw new Error("网页适配器没有登记动作");
        return handler(action, args || {});
      }).then((result) => reply(requestId, true, result), (error) => reply(requestId, false, error && error.message || error));
    },
  }) });
  try {
    (function (adapter) {
__WINAUTO_ADAPTER_SCRIPT__
    }).call(undefined, adapter);
  } catch (error) {
    console.warn("WinAuto 网页适配器出错", error);
  }
})();"#;

const SEMANTIC_SNAPSHOT_SCRIPT: &str = r#"(() => {
  const budget = { count: 0 };
  const walk = (node, depth = 0) => {
    if (!(node instanceof Element) || depth > 6 || budget.count >= 400) return null;
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return null;
    budget.count += 1;
    const item = { tag: node.tagName.toLowerCase() };
    const role = node.getAttribute('role');
    const name = node.getAttribute('aria-label') || node.getAttribute('title') || node.getAttribute('alt');
    if (role) item.role = role.slice(0, 80);
    if (name) item.name = name.slice(0, 300);
    if (node.matches('input,textarea,select')) item.value = String(node.value || '').slice(0, 1000);
    const children = Array.from(node.children).map(child => walk(child, depth + 1)).filter(Boolean);
    if (children.length) item.children = children;
    return item;
  };
  const state = {
    _generation: Number(window.__winautoDocumentGeneration || 0),
    title: String(document.title || '').slice(0, 300),
    url: String(location.href || '').slice(0, 2048),
    text: String(document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 50000),
    tree: document.body ? walk(document.body) : null,
  };
  window.__TAURI__?.core?.invoke('webview_semantic_report', { state }).catch(() => {});
})()"#;

const MAX_ADAPTERS: usize = 32;
const MAX_ADAPTER_HOSTS: usize = 16;
const MAX_ADAPTER_FIELDS: usize = 32;
const MAX_ADAPTER_SCRIPT: usize = 256 * 1024;
const MAX_ADAPTER_LIMIT: usize = 16 * 1024;
const MAX_ACTION_ARGS: usize = 4 * 1024;
const MAX_ACTION_RESULT: usize = 16 * 1024;
const ACTION_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone)]
struct HostedPage {
    label: String,
    configured_url: String,
}

#[derive(Clone, Debug, PartialEq)]
enum FieldKind {
    /// 文字，超长截断到这么多个字符
    Text(usize),
    Bool,
    /// 有限数字，夹到 [min, max]
    Number(f64, f64),
}

#[derive(Clone, Debug)]
struct Adapter {
    id: String,
    hosts: Vec<String>,
    script: String,
    fields: Vec<(String, FieldKind)>,
    limit: usize,
}

static PAGES: OnceLock<Mutex<HashMap<String, HostedPage>>> = OnceLock::new();
static LOAD_GENERATIONS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
static CREATE: Mutex<()> = Mutex::new(());
static SEMANTIC_WAITERS: OnceLock<Mutex<HashMap<String, mpsc::Sender<Value>>>> = OnceLock::new();
static ADAPTERS: OnceLock<Mutex<Vec<Adapter>>> = OnceLock::new();
/// 动作请求 id → (发起时的原生 label, 等结果的通道)
static ACTION_WAITERS: OnceLock<Mutex<HashMap<String, (String, mpsc::Sender<Value>)>>> =
    OnceLock::new();
static ACTION_SEQUENCE: AtomicU64 = AtomicU64::new(1);

fn pages() -> &'static Mutex<HashMap<String, HostedPage>> {
    PAGES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn load_generations() -> &'static Mutex<HashMap<String, u64>> {
    LOAD_GENERATIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn semantic_waiters() -> &'static Mutex<HashMap<String, mpsc::Sender<Value>>> {
    SEMANTIC_WAITERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn adapters() -> &'static Mutex<Vec<Adapter>> {
    ADAPTERS.get_or_init(|| Mutex::new(Vec::new()))
}

fn action_waiters() -> &'static Mutex<HashMap<String, (String, mpsc::Sender<Value>)>> {
    ACTION_WAITERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn validate_page_id(raw: &str) -> Result<String, String> {
    let value = raw.trim();
    if value.is_empty() || value.len() > 200 {
        return Err("pageId 不能为空且最多 200 个字符".into());
    }
    Ok(value.to_string())
}

fn external_url(raw: &str) -> Result<Url, String> {
    if raw.len() > 2048 {
        return Err("网址最多 2048 个字符".into());
    }
    let url = Url::parse(raw.trim()).map_err(|_| "网址格式无效".to_string())?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("WebView 只允许 http 或 https 网址".into());
    }
    Ok(url)
}

fn label_for(page_id: &str) -> String {
    let digest = Sha256::digest(page_id.as_bytes());
    let short = digest[..10]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    format!("webview-{short}")
}

// ---------------------------------------------------------------- 网页适配器：纯函数（可测）

/// 适配器声明的 host：只收精确主机名（小写字母、数字、连字符、点），不收通配符、端口、路径。
fn normalize_host(raw: &str) -> Option<String> {
    let host = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 {
        return None;
    }
    let labels_ok = host.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    });
    labels_ok.then_some(host)
}

fn url_host(url: &Url) -> Option<String> {
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    url.host_str()
        .map(|host| host.trim_end_matches('.').to_ascii_lowercase())
}

/// 当前网址精确属于哪个适配器；`player.example.com.evil.test` 这类仿冒后缀不算。
fn matching_adapter<'a>(list: &'a [Adapter], url: &Url) -> Option<&'a Adapter> {
    let host = url_host(url)?;
    list.iter()
        .find(|adapter| adapter.hosts.iter().any(|item| *item == host))
}

fn valid_identifier(raw: &str, max: usize) -> bool {
    !raw.is_empty()
        && raw.len() <= max
        && raw.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && raw.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn valid_adapter_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 40
        && raw
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

/// 字段白名单：{"title": {"type": "text", "max": 300}, "playing": {"type": "bool"},
/// "volume": {"type": "number", "min": 0, "max": 100}}
fn parse_fields(value: &Value) -> Result<Vec<(String, FieldKind)>, String> {
    let object = value.as_object().ok_or("适配器字段白名单必须是对象")?;
    if object.is_empty() || object.len() > MAX_ADAPTER_FIELDS {
        return Err(format!("适配器字段白名单要有 1–{MAX_ADAPTER_FIELDS} 项"));
    }
    let mut fields = Vec::new();
    for (name, spec) in object {
        if !valid_identifier(name, 40) {
            return Err(format!("适配器字段名不合法：{name}"));
        }
        let kind = match spec.get("type").and_then(Value::as_str) {
            Some("text") => {
                let max = spec
                    .get("max")
                    .and_then(Value::as_u64)
                    .filter(|max| (1..=4096).contains(max))
                    .ok_or(format!("文字字段 {name} 要写 1–4096 的 max"))?;
                FieldKind::Text(max as usize)
            }
            Some("bool") => FieldKind::Bool,
            Some("number") => {
                let min = spec.get("min").and_then(Value::as_f64).unwrap_or(f64::MIN);
                let max = spec.get("max").and_then(Value::as_f64).unwrap_or(f64::MAX);
                if !min.is_finite() || !max.is_finite() || min > max {
                    return Err(format!("数字字段 {name} 的范围不对"));
                }
                FieldKind::Number(min, max)
            }
            _ => return Err(format!("字段 {name} 的类型只能是 text、bool 或 number")),
        };
        fields.push((name.clone(), kind));
    }
    Ok(fields)
}

fn build_adapter(
    id: &str,
    hosts: &[String],
    script: &str,
    fields: &Value,
    limit: usize,
) -> Result<Adapter, String> {
    if !valid_adapter_id(id) {
        return Err("适配器 id 只能是 1–40 个小写字母、数字、- 或 _".into());
    }
    if hosts.is_empty() || hosts.len() > MAX_ADAPTER_HOSTS {
        return Err(format!("适配器要声明 1–{MAX_ADAPTER_HOSTS} 个 host"));
    }
    let mut normalized = Vec::new();
    for host in hosts {
        let host = normalize_host(host).ok_or(format!("适配器 host 必须是精确主机名：{host}"))?;
        if !normalized.contains(&host) {
            normalized.push(host);
        }
    }
    if script.trim().is_empty() || script.len() > MAX_ADAPTER_SCRIPT {
        return Err("适配器脚本不能为空，且最多 256KB".into());
    }
    if limit == 0 || limit > MAX_ADAPTER_LIMIT {
        return Err(format!("适配器上报上限要在 1–{MAX_ADAPTER_LIMIT} 字节之间"));
    }
    Ok(Adapter {
        id: id.to_string(),
        hosts: normalized,
        script: script.to_string(),
        fields: parse_fields(fields)?,
        limit,
    })
}

/// 同 id 重新登记就替换；别的适配器已经占了的 host 不许再占（一个网址只归一个适配器）。
fn install_adapter(list: &mut Vec<Adapter>, adapter: Adapter) -> Result<(), String> {
    for other in list.iter().filter(|other| other.id != adapter.id) {
        if let Some(host) = adapter.hosts.iter().find(|host| other.hosts.contains(host)) {
            return Err(format!("host {host} 已经属于适配器 {}", other.id));
        }
    }
    if let Some(slot) = list.iter_mut().find(|other| other.id == adapter.id) {
        *slot = adapter;
    } else {
        if list.len() >= MAX_ADAPTERS {
            return Err(format!("最多登记 {MAX_ADAPTERS} 个网页适配器"));
        }
        list.push(adapter);
    }
    Ok(())
}

/// 按白名单清洗上报：未声明的字段、类型不对都拒绝；文字截断、数字夹到范围；null 表示「不知道」。
fn sanitize_state(adapter: &Adapter, state: &Value) -> Result<Value, String> {
    let object = state.as_object().ok_or("适配器上报必须是对象")?;
    if let Some(unknown) = object
        .keys()
        .find(|key| !adapter.fields.iter().any(|(name, _)| name == *key))
    {
        return Err(format!("适配器 {} 没有声明字段 {unknown}", adapter.id));
    }
    let mut clean = Map::new();
    for (name, kind) in &adapter.fields {
        let value = object.get(name).unwrap_or(&Value::Null);
        let cleaned = match (kind, value) {
            (_, Value::Null) => Value::Null,
            (FieldKind::Text(max), Value::String(text)) => {
                Value::String(text.chars().take(*max).collect())
            }
            (FieldKind::Bool, Value::Bool(flag)) => Value::Bool(*flag),
            (FieldKind::Number(min, max), Value::Number(number)) => {
                let number = number.as_f64().filter(|n| n.is_finite()).ok_or(format!("字段 {name} 不是有限数字"))?;
                json!(number.clamp(*min, *max))
            }
            _ => return Err(format!("字段 {name} 的类型不对")),
        };
        clean.insert(name.clone(), cleaned);
    }
    let clean = Value::Object(clean);
    let size = serde_json::to_vec(&clean)
        .map_err(|error| error.to_string())?
        .len();
    if size > adapter.limit {
        return Err(format!("适配器上报超过 {} 字节", adapter.limit));
    }
    Ok(clean)
}

fn check_generation(reported: Option<u64>, active: Option<u64>) -> Result<(), String> {
    let reported = reported.ok_or("上报缺少文档代次")?;
    let active = active.ok_or("WebView 文档代次不存在")?;
    if reported != active {
        return Err("忽略旧页面迟到的上报".into());
    }
    Ok(())
}

/// 一次状态上报能不能收：当前网址精确属于这个适配器、文档代次对得上、字段合规。返回清洗后的状态。
fn accept_state_report(
    list: &[Adapter],
    current: &Url,
    adapter_id: &str,
    reported_generation: Option<u64>,
    active_generation: Option<u64>,
    state: &Value,
) -> Result<Value, String> {
    let adapter = matching_adapter(list, current).ok_or("当前网址不属于任何网页适配器")?;
    if adapter.id != adapter_id {
        return Err(format!("当前网址属于适配器 {}，不接受 {adapter_id} 的上报", adapter.id));
    }
    check_generation(reported_generation, active_generation)?;
    sanitize_state(adapter, state)
}

fn adapter_script(adapter: &Adapter) -> String {
    ADAPTER_WRAPPER
        .replace(
            "__WINAUTO_ADAPTER_HOSTS__",
            &serde_json::to_string(&adapter.hosts).unwrap(),
        )
        .replace(
            "__WINAUTO_ADAPTER_ID__",
            &serde_json::to_string(&adapter.id).unwrap(),
        )
        .replace("__WINAUTO_ADAPTER_SCRIPT__", &adapter.script)
}

/// 新建子网页时注入的全部脚本：通用守卫 + 每个已登记适配器（各自带 host 外壳）。
fn initialization_script(list: &[Adapter]) -> String {
    let mut script = String::from(GUARD_SCRIPT);
    for adapter in list {
        script.push('\n');
        script.push_str(&adapter_script(adapter));
    }
    script
}

fn validate_action(action: &str) -> Result<(), String> {
    if valid_identifier(action.trim_start_matches("__"), 64) {
        Ok(())
    } else {
        Err(format!("适配器动作名不合法：{action}"))
    }
}

fn adapter_id_for(url: &Url) -> String {
    adapters()
        .lock()
        .ok()
        .and_then(|list| matching_adapter(&list, url).map(|adapter| adapter.id.clone()))
        .unwrap_or_default()
}

// ---------------------------------------------------------------- 事件

fn emit_state(app: &AppHandle, page_id: &str, label: &str, url: &Url, phase: &str) {
    let _ = app.emit_to(
        "main",
        "webview-page-state",
        json!({
            "pageId": page_id,
            "nativeLabel": label,
            "url": url.as_str(),
            "adapter": adapter_id_for(url),
            "phase": phase,
        }),
    );
    if phase == "started" {
        emit_adapter_clear(app, page_id);
    }
}

fn emit_audio(app: &AppHandle, page_id: &str, playing: bool, muted: bool) {
    let _ = app.emit_to(
        "main",
        "webview-page-audio",
        json!({ "pageId": page_id, "playing": playing, "muted": muted }),
    );
}

/// 节能模式：WebView2 的内存目标（MemoryUsageTargetLevel）。Low 时网页照常运行（音乐不停、定时器照走），
/// 只是让 WebView2 尽量少占内存；前台显示的网页用 Normal。每个网页记住上次设的档位，布局频繁同步时不重复设。
/// key 是 WebView 的 label；WebView2 运行时太旧（没有 ICoreWebView2_19）就什么也不做。
pub fn set_efficiency<R: tauri::Runtime>(webview: &tauri::Webview<R>, low: bool) {
    static LEVELS: OnceLock<Mutex<HashMap<String, bool>>> = OnceLock::new();
    let levels = LEVELS.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut levels) = levels.lock() {
        if levels.insert(webview.label().to_string(), low) == Some(low) {
            return;
        }
    }
    let _ = webview.with_webview(move |platform| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows::core::Interface;
        let Ok(core) = platform.controller().CoreWebView2() else {
            return;
        };
        if let Ok(core19) = core.cast::<ICoreWebView2_19>() {
            let _ = core19.SetMemoryUsageTargetLevel(if low {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
            } else {
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
            });
        }
    });
}

/// 每个子网页各自报「正在播放声音 / 静音」。所有子网页共用 WebView2 的进程，按进程采样分不出是哪一页在出声，
/// 只能用 WebView2 自己按网页给的 IsDocumentPlayingAudio / IsMuted 和它们的变化事件。
fn watch_audio(webview: &tauri::Webview, page_id: &str) {
    let app = webview.app_handle().clone();
    let page_id = page_id.to_string();
    let _ = webview.with_webview(move |platform| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2, ICoreWebView2_8};
        use webview2_com::{IsDocumentPlayingAudioChangedEventHandler, IsMutedChangedEventHandler};
        use windows::core::{Interface, BOOL};

        let Ok(core) = platform.controller().CoreWebView2() else {
            return;
        };
        let Ok(core8) = core.cast::<ICoreWebView2_8>() else {
            // WebView2 运行时太旧（没有 ICoreWebView2_8）：声音状态不可用，不猜
            return;
        };
        let report = {
            let app = app.clone();
            let page_id = page_id.clone();
            move |core8: &ICoreWebView2_8| {
                let (mut playing, mut muted) = (BOOL::default(), BOOL::default());
                if core8.IsDocumentPlayingAudio(&mut playing).is_ok()
                    && core8.IsMuted(&mut muted).is_ok()
                {
                    emit_audio(&app, &page_id, playing.as_bool(), muted.as_bool());
                }
            }
        };
        report(&core8);
        let on_change = move |sender: Option<ICoreWebView2>| {
            if let Some(core8) = sender.and_then(|core| core.cast::<ICoreWebView2_8>().ok()) {
                report(&core8);
            }
        };
        let on_audio = on_change.clone();
        let mut token = 0i64;
        let _ = core8.add_IsDocumentPlayingAudioChanged(
            &IsDocumentPlayingAudioChangedEventHandler::create(Box::new(move |sender, _| {
                on_audio(sender);
                Ok(())
            })),
            &mut token,
        );
        let _ = core8.add_IsMutedChanged(
            &IsMutedChangedEventHandler::create(Box::new(move |sender, _| {
                on_change(sender);
                Ok(())
            })),
            &mut token,
        );
    });
}

/// 导航开始和关闭时清掉这一页的适配器状态，旧页面的状态不能留到新页面上。
fn emit_adapter_clear(app: &AppHandle, page_id: &str) {
    let _ = app.emit_to(
        "main",
        "webview-adapter-state",
        json!({ "pageId": page_id, "adapter": "", "active": false, "state": null }),
    );
}

fn page_for_label(label: &str) -> Option<String> {
    pages()
        .lock()
        .ok()?
        .iter()
        .find_map(|(page_id, page)| (page.label == label).then(|| page_id.clone()))
}

/// 原生 WebView2 调用前只取克隆；调用期间绝不持有 PAGES。
fn hosted_page(page_id: &str) -> Result<HostedPage, String> {
    pages()
        .lock()
        .map_err(|_| "WebView 状态锁异常".to_string())?
        .get(page_id)
        .cloned()
        .ok_or_else(|| "WebView 尚未创建".to_string())
}

fn trace(page_id: &str, phase: &str) {
    if std::env::var_os("WINAUTO_TEST_INSTANCE").is_some() {
        crate::log_line(&format!("[webview-host] page={page_id} phase={phase}"));
    }
}

fn ensure(
    app: &AppHandle,
    page_id: &str,
    url: &Url,
    bounds: [f64; 4],
) -> Result<tauri::Webview, String> {
    let _guard = CREATE
        .lock()
        .map_err(|_| "WebView 创建锁异常".to_string())?;
    // 不要把 MutexGuard 留在 if-let 条件的临时值里：URL 变化分支还要再次加锁更新状态，
    // guard 若延续到分支末尾会让同一线程自锁，表现为已存在子页导航后持续白屏。
    let existing = {
        let pages = pages()
            .lock()
            .map_err(|_| "WebView 状态锁异常".to_string())?;
        pages.get(page_id).cloned()
    };
    if let Some(existing) = existing {
        if let Some(webview) = app.get_webview(&existing.label) {
            if existing.configured_url != url.as_str() {
                trace(page_id, "ensure-navigate-begin");
                webview
                    .navigate(url.clone())
                    .map_err(|error| error.to_string())?;
                trace(page_id, "ensure-navigate-queued");
                if let Ok(mut pages) = pages().lock() {
                    if let Some(page) = pages.get_mut(page_id) {
                        page.configured_url = url.to_string();
                    }
                }
            }
            return Ok(webview);
        }
        pages().lock().unwrap().remove(page_id);
    }

    let label = label_for(page_id);
    let event_page_id = page_id.to_string();
    let event_label = label.clone();
    load_generations()
        .lock()
        .map_err(|_| "WebView 载入状态锁异常".to_string())?
        .insert(label.clone(), 0);
    let script = {
        let list = adapters()
            .lock()
            .map_err(|_| "网页适配器锁异常".to_string())?;
        initialization_script(&list)
    };
    let builder = WebviewBuilder::new(&label, WebviewUrl::External(url.clone()))
        .additional_browser_args(crate::WEBVIEW2_ARGS)
        .initialization_script(&script)
        .background_color(tauri::window::Color(255, 255, 255, 255))
        .on_navigation(|target| {
            matches!(target.scheme(), "http" | "https") && target.host_str().is_some()
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_page_load(move |webview, payload| {
            let phase = match payload.event() {
                PageLoadEvent::Started => "started",
                PageLoadEvent::Finished => "finished",
            };
            trace(
                &event_page_id,
                if phase == "started" {
                    "load-started"
                } else {
                    "load-finished"
                },
            );
            if phase == "started" {
                if let Ok(mut loads) = load_generations().lock() {
                    let generation = loads.entry(event_label.clone()).or_insert(0);
                    *generation = generation.saturating_add(1);
                }
            } else {
                let generation = load_generations()
                    .lock()
                    .ok()
                    .and_then(|loads| loads.get(&event_label).copied());
                if let Some(generation) = generation {
                    let _ = webview
                        .eval(format!("window.__winautoDocumentGeneration = {generation}"));
                }
            }
            emit_state(
                webview.app_handle(),
                &event_page_id,
                &event_label,
                payload.url(),
                phase,
            );
        });
    let window = app.get_window("main").ok_or("找不到主窗口")?;
    let webview = window
        .add_child(
            builder,
            LogicalPosition::new(bounds[0], bounds[1]),
            LogicalSize::new(bounds[2].max(1.0), bounds[3].max(1.0)),
        )
        .map_err(|error| {
            if let Ok(mut loads) = load_generations().lock() {
                loads.remove(&label);
            }
            error.to_string()
        })?;
    pages().lock().unwrap().insert(
        page_id.to_string(),
        HostedPage {
            label,
            configured_url: url.to_string(),
        },
    );
    watch_audio(&webview, page_id);
    Ok(webview)
}

#[tauri::command]
pub async fn webview_page_layout(
    app: AppHandle,
    page_id: String,
    url: String,
    bounds: Option<[f64; 4]>,
) -> Result<(), String> {
    let page_id = validate_page_id(&page_id)?;
    if let Some(bounds) = bounds {
        if bounds.iter().any(|value| !value.is_finite()) {
            return Err("WebView 坐标必须是有限数字".into());
        }
        let url = external_url(&url)?;
        let webview = ensure(&app, &page_id, &url, bounds)?;
        webview
            .set_position(LogicalPosition::new(bounds[0], bounds[1]))
            .map_err(|error| error.to_string())?;
        webview
            .set_size(LogicalSize::new(bounds[2].max(1.0), bounds[3].max(1.0)))
            .map_err(|error| error.to_string())?;
        webview.show().map_err(|error| error.to_string())?;
        // 展开、显示在前台：正常模式（在窗口外面后台展开的也算显示，但随后会被藏起来转成节能）
        set_efficiency(&webview, false);
    } else {
        // WebView2 的 hide 可能同步等待远端回调；绝不能在调用它时持有 PAGES，
        // 否则状态上报的 label→pageId 反查会与主线程互等。
        let page = {
            let pages = pages()
                .lock()
                .map_err(|_| "WebView 状态锁异常".to_string())?;
            pages.get(&page_id).cloned()
        };
        if let Some(page) = page {
            if let Some(webview) = app.get_webview(&page.label) {
                trace(&page_id, "hide-begin");
                webview.hide().map_err(|error| error.to_string())?;
                trace(&page_id, "hide-queued");
                // 折叠、隐藏、被菜单盖住：节能模式（照常运行，音乐不停）
                set_efficiency(&webview, true);
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn webview_page_navigate(
    app: AppHandle,
    page_id: String,
    url: String,
) -> Result<Value, String> {
    let page_id = validate_page_id(&page_id)?;
    let url = external_url(&url)?;
    let page = hosted_page(&page_id)?;
    let webview = app.get_webview(&page.label).ok_or("WebView 已不存在")?;
    trace(&page_id, "navigate-begin");
    webview
        .navigate(url.clone())
        .map_err(|error| error.to_string())?;
    trace(&page_id, "navigate-queued");
    if let Ok(mut pages) = pages().lock() {
        if let Some(page) = pages.get_mut(&page_id) {
            page.configured_url = url.to_string();
        }
    }
    Ok(json!({"pageId": page_id, "url": url.as_str(), "adapter": adapter_id_for(&url)}))
}

#[tauri::command]
pub async fn webview_page_close(app: AppHandle, page_id: String) -> Result<bool, String> {
    let page_id = validate_page_id(&page_id)?;
    let page = pages()
        .lock()
        .map_err(|_| "WebView 状态锁异常".to_string())?
        .remove(&page_id);
    if let Some(page) = page {
        emit_adapter_clear(&app, &page_id);
        emit_audio(&app, &page_id, false, false);
        if let Ok(mut loads) = load_generations().lock() {
            loads.remove(&page.label);
        }
        if let Some(webview) = app.get_webview(&page.label) {
            webview.close().map_err(|error| error.to_string())?;
        }
        return Ok(true);
    }
    Ok(false)
}

/// WebView 扩展把子插件的适配器登记给壳（脚本内容由它的后台从子插件目录读出）。只影响之后新建的子网页。
#[tauri::command]
pub fn webview_register_adapter(
    id: String,
    hosts: Vec<String>,
    script: String,
    fields: Value,
    limit: usize,
) -> Result<Value, String> {
    let adapter = build_adapter(&id, &hosts, &script, &fields, limit)?;
    let hosts = adapter.hosts.clone();
    let mut list = adapters()
        .lock()
        .map_err(|_| "网页适配器锁异常".to_string())?;
    install_adapter(&mut list, adapter)?;
    Ok(json!({"id": id, "hosts": hosts}))
}

/// 在子网页里执行适配器动作并等它回话（有超时）。只对当前网址精确属于某个适配器的分页执行。
#[tauri::command]
pub async fn webview_adapter_action(
    app: AppHandle,
    page_id: String,
    action: String,
    args: Option<Value>,
) -> Result<Value, String> {
    let page_id = validate_page_id(&page_id)?;
    validate_action(&action)?;
    let args = args.unwrap_or_else(|| json!({}));
    if !args.is_object() {
        return Err("适配器动作参数必须是对象".into());
    }
    if serde_json::to_vec(&args).map_err(|e| e.to_string())?.len() > MAX_ACTION_ARGS {
        return Err("适配器动作参数超过 4KB".into());
    }
    let page = hosted_page(&page_id)?;
    let webview = app.get_webview(&page.label).ok_or("WebView 已不存在")?;
    let current = webview.url().map_err(|error| error.to_string())?;
    let adapter_id = adapter_id_for(&current);
    if adapter_id.is_empty() {
        return Err("当前网页没有匹配的网页适配器，不能执行适配器动作".into());
    }
    let request_id = format!(
        "{}-{}",
        page.label,
        ACTION_SEQUENCE.fetch_add(1, Ordering::Relaxed)
    );
    let (sender, receiver) = mpsc::channel();
    action_waiters()
        .lock()
        .map_err(|_| "适配器动作锁异常".to_string())?
        .insert(request_id.clone(), (page.label.clone(), sender));
    trace(&page_id, &format!("adapter-action-{action}-begin"));
    let script = format!(
        "window.__winautoAdapter && window.__winautoAdapter.invoke({}, {}, {})",
        serde_json::to_string(&request_id).unwrap(),
        serde_json::to_string(&action).unwrap(),
        args,
    );
    if let Err(error) = webview.eval(script) {
        action_waiters()
            .lock()
            .ok()
            .map(|mut waiters| waiters.remove(&request_id));
        return Err(error.to_string());
    }
    let waiting = request_id.clone();
    let received =
        tauri::async_runtime::spawn_blocking(move || receiver.recv_timeout(ACTION_TIMEOUT))
            .await
            .map_err(|error| error.to_string())?;
    action_waiters()
        .lock()
        .ok()
        .map(|mut waiters| waiters.remove(&waiting));
    let reply = received.map_err(|_| "网页适配器没有回应".to_string())?;
    trace(&page_id, &format!("adapter-action-{action}-done"));
    if reply.get("ok").and_then(Value::as_bool) != Some(true) {
        let error = reply
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("动作失败");
        return Err(format!("网页适配器：{error}"));
    }
    Ok(json!({
        "pageId": page_id, "adapter": adapter_id, "action": action,
        "result": reply.get("result").cloned().unwrap_or(Value::Null),
    }))
}

/// 远端子页的唯一上报口：状态上报（按白名单校验后转给主页面）或动作回话。pageId 由可信壳按原生 label 反查。
#[tauri::command]
pub fn webview_adapter_report(
    app: AppHandle,
    webview: tauri::Webview,
    report: Value,
) -> Result<(), String> {
    let page_id = page_for_label(webview.label()).ok_or("未知 WebView 分页")?;
    let current = webview.url().map_err(|error| error.to_string())?;
    let adapter_id = report
        .get("adapter")
        .and_then(Value::as_str)
        .ok_or("上报缺少适配器 id")?;
    if let Some(reply) = report.get("reply") {
        let owner = adapter_id_for(&current);
        if owner.is_empty() || owner != adapter_id {
            return Err("当前网址不属于这个网页适配器".into());
        }
        if serde_json::to_vec(reply).map_err(|e| e.to_string())?.len() > MAX_ACTION_RESULT {
            return Err("适配器动作结果超过 16KB".into());
        }
        let request_id = reply.get("id").and_then(Value::as_str).ok_or("回话缺少请求 id")?;
        let mut waiters = action_waiters()
            .lock()
            .map_err(|_| "适配器动作锁异常".to_string())?;
        match waiters.get(request_id) {
            Some((label, _)) if label == webview.label() => {}
            _ => return Err("宿主没有向这个网页请求这个动作".into()),
        }
        let (_, sender) = waiters.remove(request_id).unwrap();
        return sender
            .send(reply.clone())
            .map_err(|_| "宿主已取消适配器动作".to_string());
    }
    let active_generation = load_generations()
        .lock()
        .map_err(|_| "WebView 载入状态锁异常".to_string())?
        .get(webview.label())
        .copied();
    let state = {
        let list = adapters()
            .lock()
            .map_err(|_| "网页适配器锁异常".to_string())?;
        accept_state_report(
            &list,
            &current,
            adapter_id,
            report.get("generation").and_then(Value::as_u64),
            active_generation,
            report.get("state").unwrap_or(&Value::Null),
        )?
    };
    app.emit_to(
        "main",
        "webview-adapter-state",
        json!({ "pageId": page_id, "adapter": adapter_id, "active": true, "state": state }),
    )
    .map_err(|error| error.to_string())
}

/// Send to Hub 专用的一次性 DOM 语义快照。不会注册定时器，也不会持续读取远端页面。
#[tauri::command]
pub async fn webview_semantic_snapshot(app: AppHandle, page_id: String) -> Result<Value, String> {
    let page_id = validate_page_id(&page_id)?;
    let page = hosted_page(&page_id)?;
    let webview = app.get_webview(&page.label).ok_or("WebView 已不存在")?;
    let (sender, receiver) = mpsc::channel();
    {
        let mut waiters = semantic_waiters()
            .lock()
            .map_err(|_| "WebView 快照锁异常".to_string())?;
        if waiters.insert(page.label.clone(), sender).is_some() {
            return Err("这个 WebView 已有一次快照正在进行".into());
        }
    }
    if let Err(error) = webview.eval(SEMANTIC_SNAPSHOT_SCRIPT) {
        semantic_waiters()
            .lock()
            .ok()
            .map(|mut waiters| waiters.remove(&page.label));
        return Err(error.to_string());
    }
    let label = page.label.clone();
    let received =
        tauri::async_runtime::spawn_blocking(move || receiver.recv_timeout(Duration::from_secs(4)))
            .await
            .map_err(|error| error.to_string())?;
    semantic_waiters()
        .lock()
        .ok()
        .map(|mut waiters| waiters.remove(&label));
    let mut state = received.map_err(|_| "WebView 语义快照超时".to_string())?;
    if let Some(object) = state.as_object_mut() {
        object.insert("pageId".into(), Value::String(page_id));
    }
    Ok(state)
}

/// 远端子页仅能回应宿主已经发起的单次快照；没有 waiter、页面代次不符或载荷过大都会拒绝。
#[tauri::command]
pub fn webview_semantic_report(webview: tauri::Webview, state: Value) -> Result<(), String> {
    let _page_id = page_for_label(webview.label()).ok_or("未知 WebView 分页")?;
    let active_generation = load_generations()
        .lock()
        .map_err(|_| "WebView 载入状态锁异常".to_string())?
        .get(webview.label())
        .copied();
    check_generation(state.get("_generation").and_then(Value::as_u64), active_generation)?;
    if serde_json::to_vec(&state)
        .map_err(|error| error.to_string())?
        .len()
        > 200_000
    {
        return Err("WebView 语义快照超过 200KB".into());
    }
    let sender = semantic_waiters()
        .lock()
        .map_err(|_| "WebView 快照锁异常".to_string())?
        .remove(webview.label())
        .ok_or("宿主没有请求语义快照")?;
    sender
        .send(state)
        .map_err(|_| "宿主已取消语义快照".to_string())
}

#[tauri::command]
pub fn webview_pages(app: AppHandle) -> Value {
    let entries = pages()
        .lock()
        .map(|pages| pages.clone())
        .unwrap_or_default();
    Value::Array(
        entries
            .into_iter()
            .map(|(page_id, page)| {
                let current = app
                    .get_webview(&page.label)
                    .and_then(|webview| webview.url().ok())
                    .or_else(|| external_url(&page.configured_url).ok());
                let url = current
                    .as_ref()
                    .map(Url::as_str)
                    .unwrap_or(&page.configured_url);
                json!({"pageId": page_id, "nativeLabel": page.label, "url": url,
                       "adapter": current.as_ref().map(adapter_id_for).unwrap_or_default()})
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fields() -> Value {
        json!({
            "title": {"type": "text", "max": 300},
            "playing": {"type": "bool"},
            "volume": {"type": "number", "min": 0, "max": 100},
        })
    }

    fn sample(id: &str, host: &str) -> Adapter {
        build_adapter(
            id,
            &[host.to_string()],
            "adapter.report({});",
            &fields(),
            2048,
        )
        .unwrap()
    }

    fn url(raw: &str) -> Url {
        external_url(raw).unwrap()
    }

    #[test]
    fn validates_urls() {
        for invalid in ["file:///C:/secret.txt", "javascript:alert(1)", "https://"] {
            assert!(external_url(invalid).is_err(), "accepted {invalid}");
        }
    }

    #[test]
    fn adapter_matches_exact_host_and_rejects_spoofed_domains() {
        let list = vec![sample("media", "player.example.com")];
        assert_eq!(
            matching_adapter(&list, &url("https://player.example.com/watch?v=x")).map(|a| a.id.as_str()),
            Some("media")
        );
        assert_eq!(
            matching_adapter(&list, &url("https://PLAYER.example.com./")).map(|a| a.id.as_str()),
            Some("media"),
            "大小写和结尾的点不影响精确匹配"
        );
        for spoof in [
            "https://player.example.com.evil.test/",
            "https://evilplayer.example.com/",
            "https://sub.player.example.com/",
            "https://example.com/player.example.com",
        ] {
            assert!(matching_adapter(&list, &url(spoof)).is_none(), "accepted {spoof}");
        }
    }

    #[test]
    fn adapter_registration_is_validated() {
        let script = "adapter.report({});";
        for bad_host in ["*.example.com", "example.com:8080", "example.com/path", "", "exa mple.com", "-bad.com"] {
            assert!(
                build_adapter("media", &[bad_host.to_string()], script, &fields(), 1024).is_err(),
                "accepted host {bad_host}"
            );
        }
        assert!(build_adapter("Media!", &["a.com".into()], script, &fields(), 1024).is_err());
        assert!(build_adapter("media", &["a.com".into()], "", &fields(), 1024).is_err());
        assert!(build_adapter("media", &["a.com".into()], script, &fields(), 0).is_err());
        assert!(build_adapter("media", &["a.com".into()], script, &fields(), MAX_ADAPTER_LIMIT + 1).is_err());
        assert!(build_adapter("media", &["a.com".into()], script, &json!({}), 1024).is_err());
        assert!(build_adapter("media", &["a.com".into()], script, &json!({"x": {"type": "html"}}), 1024).is_err());
        assert!(build_adapter("media", &["a.com".into()], script, &json!({"x": {"type": "text"}}), 1024).is_err());
        assert!(build_adapter("media", &["a.com".into()], script, &json!({"bad-name": {"type": "bool"}}), 1024).is_err());
        let adapter = build_adapter("media", &["Player.Example.com.".into()], script, &fields(), 1024).unwrap();
        assert_eq!(adapter.hosts, vec!["player.example.com".to_string()]);
    }

    #[test]
    fn a_host_belongs_to_one_adapter_and_reregistering_replaces() {
        let mut list = Vec::new();
        install_adapter(&mut list, sample("media", "player.example.com")).unwrap();
        assert!(install_adapter(&mut list, sample("other", "player.example.com")).is_err());
        install_adapter(&mut list, sample("media", "new.example.com")).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].hosts, vec!["new.example.com".to_string()]);
        install_adapter(&mut list, sample("other", "player.example.com")).unwrap();
        assert_eq!(list.len(), 2);
    }

    #[test]
    fn reported_state_follows_the_field_whitelist_and_size_limit() {
        let adapter = sample("media", "player.example.com");
        let clean = sanitize_state(
            &adapter,
            &json!({"title": "x".repeat(500), "playing": true, "volume": 250}),
        )
        .unwrap();
        assert_eq!(clean["title"].as_str().unwrap().chars().count(), 300);
        assert_eq!(clean["volume"], json!(100.0));
        assert_eq!(clean["playing"], json!(true));
        let partial = sanitize_state(&adapter, &json!({"playing": false})).unwrap();
        assert_eq!(partial["title"], Value::Null, "没报的字段是 null");
        assert!(sanitize_state(&adapter, &json!({"cookie": "secret"})).is_err(), "未声明字段拒绝");
        assert!(sanitize_state(&adapter, &json!({"playing": "yes"})).is_err(), "类型不对拒绝");
        assert!(sanitize_state(&adapter, &json!({"title": 42})).is_err());
        assert!(sanitize_state(&adapter, &json!(["title"])).is_err());
        let small = build_adapter("media", &["a.com".into()], "x", &fields(), 64).unwrap();
        assert!(sanitize_state(&small, &json!({"title": "y".repeat(200)})).is_err(), "超过大小上限拒绝");
    }

    #[test]
    fn late_reports_from_old_documents_and_wrong_adapters_are_rejected() {
        let list = vec![sample("media", "player.example.com"), sample("maps", "maps.example.org")];
        let player = url("https://player.example.com/");
        let state = json!({"playing": true});
        assert!(accept_state_report(&list, &player, "media", Some(3), Some(3), &state).is_ok());
        assert!(accept_state_report(&list, &player, "media", Some(2), Some(3), &state).is_err(), "旧文档代次");
        assert!(accept_state_report(&list, &player, "media", None, Some(3), &state).is_err());
        assert!(accept_state_report(&list, &player, "media", Some(1), None, &state).is_err());
        assert!(accept_state_report(&list, &player, "maps", Some(3), Some(3), &state).is_err(), "别的适配器不能冒报");
        let plain = url("https://example.com/");
        assert!(accept_state_report(&list, &plain, "media", Some(3), Some(3), &state).is_err(), "离开页面后不收");
        let spoof = url("https://player.example.com.evil.test/");
        assert!(accept_state_report(&list, &spoof, "media", Some(3), Some(3), &state).is_err(), "仿冒域名");
    }

    #[test]
    fn injected_script_is_wrapped_in_an_exact_host_check() {
        let adapter = sample("media", "player.example.com");
        let script = adapter_script(&adapter);
        assert!(script.contains(r#"const hosts = ["player.example.com"];"#));
        assert!(script.contains(r#"const id = "media";"#));
        assert!(script.contains("if (!hosts.includes(host) || window.__winautoAdapter) return;"));
        assert!(script.contains("adapter.report({});"));
        assert!(!script.contains("__WINAUTO_ADAPTER_"));
        let all = initialization_script(&[adapter.clone(), sample("maps", "maps.example.org")]);
        assert!(all.starts_with(GUARD_SCRIPT), "离站确认守卫对所有网页都生效");
        assert!(all.contains(r#"["maps.example.org"]"#));
        assert_eq!(initialization_script(&[]), GUARD_SCRIPT);
    }

    #[test]
    fn action_names_are_plain_identifiers() {
        for good in ["play", "set_volume", "__report"] {
            assert!(validate_action(good).is_ok(), "rejected {good}");
        }
        for bad in ["", "play()", "a;alert(1)", "x".repeat(80).as_str(), "__"] {
            assert!(validate_action(bad).is_err(), "accepted {bad}");
        }
    }

    #[test]
    fn native_labels_are_stable_and_do_not_expose_page_ids() {
        assert_eq!(label_for("webview:one"), label_for("webview:one"));
        assert_ne!(label_for("webview:one"), label_for("webview:two"));
        assert!(!label_for("webview:secret title").contains("secret"));
    }

    #[test]
    fn semantic_snapshot_script_is_bounded_and_one_shot() {
        assert!(SEMANTIC_SNAPSHOT_SCRIPT.contains("budget.count >= 400"));
        assert!(SEMANTIC_SNAPSHOT_SCRIPT.contains("slice(0, 50000)"));
        assert!(!SEMANTIC_SNAPSHOT_SCRIPT.contains("setInterval"));
        assert!(!SEMANTIC_SNAPSHOT_SCRIPT.contains("setTimeout"));
    }
}
