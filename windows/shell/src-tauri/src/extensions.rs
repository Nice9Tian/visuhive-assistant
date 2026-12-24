//! 扩展清单与「导入插件」。
//!
//! 壳维护 %APPDATA%\WinAuto\extensions.ini，记录每个扩展 extension.ini 的绝对路径：
//!   [builtin]   每次启动按代码目录 app\extension\ 的子文件夹重建
//!   [imported]  「导入插件」加入的；删掉某一行就是移除这个插件
//! 键是扩展 id，值是 extension.ini 的绝对路径。扩展文件夹内部一律用相对路径。
//! 后台（backend/extensions.py）通过环境变量 WINAUTO_EXT_REGISTRY 读取这份清单并挂载。

use std::{
    fs,
    path::{Path, PathBuf},
};

use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

pub const INI_NAME: &str = "extension.ini";
pub const BUILTIN_DIR: &str = "extension";
pub const SHELL_VERSION: &str = env!("CARGO_PKG_VERSION");
const REGISTRY_NAME: &str = "extensions.ini";

/// 从 extension.ini 里壳需要知道的部分。
#[derive(Debug)]
pub struct ExtMeta {
    pub id: String,
    pub name: String,
    pub ini: PathBuf,
    /// [extension] requirements = requirements.txt（可选）
    pub requirements: Option<PathBuf>,
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
struct Version(u64, u64, u64);

fn parse_version(raw: &str) -> Result<Version> {
    let value = raw.trim();
    let parts: Vec<&str> = value.split('.').collect();
    if parts.len() != 3
        || parts
            .iter()
            .any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
    {
        bail!("版本「{value}」必须是 major.minor.patch（例如 0.1.0）");
    }
    Ok(Version(
        parts[0].parse().context("主版本号过大")?,
        parts[1].parse().context("次版本号过大")?,
        parts[2].parse().context("修订版本号过大")?,
    ))
}

/// 支持逗号连接的 AND 条件：>=、>、<=、<、= 或无操作符的精确版本。
fn shell_compatible(requirement: &str, current: &str) -> Result<bool> {
    let current = parse_version(current)?;
    let clauses: Vec<&str> = requirement
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if clauses.is_empty() {
        bail!("shell 兼容范围不能为空");
    }
    for clause in clauses {
        let (op, raw) = [">=", "<=", ">", "<", "="]
            .into_iter()
            .find_map(|op| clause.strip_prefix(op).map(|raw| (op, raw)))
            .unwrap_or(("=", clause));
        let wanted = parse_version(raw)?;
        let matches = match op {
            ">=" => current >= wanted,
            "<=" => current <= wanted,
            ">" => current > wanted,
            "<" => current < wanted,
            "=" => current == wanted,
            _ => unreachable!(),
        };
        if !matches {
            return Ok(false);
        }
    }
    Ok(true)
}

/// 读 ini 为 (节, 键, 值)。和后台的 configparser 保持一致：; 和 # 开头是注释，
/// 值后面「空白 + ; / #」之后也算注释。
fn parse_ini(text: &str) -> Vec<(String, String, String)> {
    let mut out = Vec::new();
    let mut section = String::new();
    for raw in text.trim_start_matches('\u{feff}').lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        if let Some(name) = line.strip_prefix('[').and_then(|l| l.strip_suffix(']')) {
            section = name.trim().to_string();
            continue;
        }
        let Some((key, value)) = line.split_once('=').or_else(|| line.split_once(':')) else {
            continue;
        };
        let mut value = value.trim();
        for marker in [" ;", " #", "\t;", "\t#"] {
            if let Some(i) = value.find(marker) {
                value = value[..i].trim_end();
            }
        }
        out.push((section.clone(), key.trim().to_string(), value.to_string()));
    }
    out
}

fn get<'a>(entries: &'a [(String, String, String)], section: &str, key: &str) -> Option<&'a str> {
    entries
        .iter()
        .find(|(s, k, _)| s == section && k == key)
        .map(|(_, _, v)| v.as_str())
        .filter(|v| !v.is_empty())
}

/// canonicalize 在 Windows 上返回 `\\?\C:\...` 形式。写进清单和提示里的路径去掉这个前缀，
/// 否则同一个文件会出现两种写法，判断「是否导入过」时对不上。
fn plain(p: PathBuf) -> PathBuf {
    match p.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => p,
    }
}

/// 相对路径解析到扩展文件夹内；跑出文件夹的路径（如 ..\..\x）视为无效。
fn inside(base: &Path, rel: &str) -> Option<PathBuf> {
    let base = base.canonicalize().ok()?;
    let target = base.join(rel).canonicalize().ok()?;
    target.starts_with(&base).then_some(target)
}

pub fn read_meta(ini: &Path) -> Result<ExtMeta> {
    let text = fs::read_to_string(ini).with_context(|| format!("读不了 {}", ini.display()))?;
    let entries = parse_ini(&text);
    let id = get(&entries, "extension", "id")
        .ok_or_else(|| anyhow!("{} 缺少 [extension] id", ini.display()))?;
    if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        bail!(
            "{} 的 id「{id}」只能由字母、数字、下划线组成",
            ini.display()
        );
    }
    let base = ini
        .parent()
        .ok_or_else(|| anyhow!("无效路径 {}", ini.display()))?;
    let shell_requirement = get(&entries, "extension", "shell")
        .ok_or_else(|| anyhow!("扩展 {id} 缺少 [extension] shell 兼容范围"))?;
    let compatible = shell_compatible(shell_requirement, SHELL_VERSION)
        .with_context(|| format!("扩展 {id} 的 shell 兼容范围「{shell_requirement}」无效"))?;
    if !compatible {
        bail!("扩展 {id} 要求壳版本 {shell_requirement}，当前壳版本是 {SHELL_VERSION}");
    }
    let module = get(&entries, "extension", "module").unwrap_or("main.py");
    if inside(base, module).is_none_or(|p| !p.is_file()) {
        bail!("扩展 {id} 找不到入口 {module}");
    }
    let requirements = match get(&entries, "extension", "requirements") {
        Some(rel) => Some(plain(
            inside(base, rel)
                .filter(|p| p.is_file())
                .ok_or_else(|| anyhow!("扩展 {id} 找不到依赖清单 {rel}"))?,
        )),
        None => None,
    };
    Ok(ExtMeta {
        id: id.to_string(),
        name: get(&entries, "extension", "name").unwrap_or(id).to_string(),
        ini: plain(ini.canonicalize().unwrap_or_else(|_| ini.to_path_buf())),
        requirements,
    })
}

/// 选中的文件夹本身就是一个扩展，或者它的子文件夹是一组扩展。
pub fn find_inis(dir: &Path) -> Vec<PathBuf> {
    let own = dir.join(INI_NAME);
    if own.is_file() {
        return vec![own];
    }
    let mut found: Vec<PathBuf> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path().join(INI_NAME))
        .filter(|p| p.is_file())
        .collect();
    found.sort();
    found
}

#[cfg(test)]
mod tests {
    use super::{parse_version, read_meta, shell_compatible, Version};
    use std::{
        fs,
        path::PathBuf,
        sync::atomic::{AtomicUsize, Ordering},
    };

    static TEMP_ID: AtomicUsize = AtomicUsize::new(0);

    fn manifest(text: &str) -> PathBuf {
        let id = TEMP_ID.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "winauto-extension-test-{}-{id}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("main.py"), "").unwrap();
        let ini = dir.join("extension.ini");
        fs::write(&ini, text).unwrap();
        ini
    }

    #[test]
    fn parses_strict_three_part_versions() {
        assert_eq!(parse_version("0.1.0").unwrap(), Version(0, 1, 0));
        assert!(parse_version("0.1").is_err());
        assert!(parse_version("v0.1.0").is_err());
        assert!(parse_version("0.1.x").is_err());
    }

    #[test]
    fn evaluates_shell_version_ranges() {
        assert!(shell_compatible(">=0.1.0,<0.2.0", "0.1.0").unwrap());
        assert!(shell_compatible(">=0.1.0, <0.2.0", "0.1.9").unwrap());
        assert!(!shell_compatible(">=0.2.0,<1.0.0", "0.1.9").unwrap());
        assert!(shell_compatible("0.1.0", "0.1.0").unwrap());
        assert!(!shell_compatible("0.1.1", "0.1.0").unwrap());
        assert!(shell_compatible("", "0.1.0").is_err());
    }

    #[test]
    fn manifest_requires_compatible_shell_range() {
        let missing = manifest("[extension]\nid = sample\nmodule = main.py\n");
        assert!(read_meta(&missing)
            .unwrap_err()
            .to_string()
            .contains("缺少 [extension] shell"));
        fs::remove_dir_all(missing.parent().unwrap()).unwrap();

        let incompatible =
            manifest("[extension]\nid = sample\nshell = >=9.0.0,<10.0.0\nmodule = main.py\n");
        assert!(read_meta(&incompatible)
            .unwrap_err()
            .to_string()
            .contains("当前壳版本"));
        fs::remove_dir_all(incompatible.parent().unwrap()).unwrap();
    }
}

pub fn registry_path(user_dir: &Path) -> PathBuf {
    user_dir.join(REGISTRY_NAME)
}

#[derive(Default)]
struct Registry {
    builtin: Vec<(String, PathBuf)>,
    imported: Vec<(String, PathBuf)>,
}

impl Registry {
    fn load(path: &Path) -> Registry {
        let mut reg = Registry::default();
        let Ok(text) = fs::read_to_string(path) else {
            return reg;
        };
        for (section, key, value) in parse_ini(&text) {
            let entry = (key, PathBuf::from(value));
            match section.as_str() {
                "builtin" => reg.builtin.push(entry),
                "imported" => reg.imported.push(entry),
                _ => {}
            }
        }
        reg
    }

    fn save(&self, path: &Path) -> Result<()> {
        let mut text = String::from(
            "; 自动化工具的扩展清单，由程序维护。\n\
             ; 键是扩展 id，值是扩展文件夹里 extension.ini 的绝对路径。\n\
             ; [builtin] 每次启动按代码目录 extension\\ 重建，改了也会被覆盖；\n\
             ; [imported] 是「导入插件」加入的，删掉一行就是移除那个插件（重启程序生效）。\n\n[builtin]\n",
        );
        for (id, ini) in &self.builtin {
            text += &format!("{id} = {}\n", ini.display());
        }
        text += "\n[imported]\n";
        for (id, ini) in &self.imported {
            text += &format!("{id} = {}\n", ini.display());
        }
        fs::write(path, text).with_context(|| format!("无法写入 {}", path.display()))
    }

    fn all(&self) -> impl Iterator<Item = &(String, PathBuf)> {
        self.builtin.iter().chain(self.imported.iter())
    }
}

/// 启动时调用：按代码目录重建 [builtin]，保留 [imported]。返回清单路径。
pub fn refresh(app_dir: &Path, user_dir: &Path) -> Result<PathBuf> {
    let path = registry_path(user_dir);
    let mut reg = Registry::load(&path);
    reg.builtin.clear();
    for ini in find_inis(&app_dir.join(BUILTIN_DIR)) {
        // 读不出 id 的也登记（键用文件夹名），让后台挂载时把具体错误报到界面上
        let id = match read_meta(&ini) {
            Ok(meta) => meta.id,
            Err(e) => {
                crate::log_line(&format!("[extensions] {e:#}"));
                ini.parent()
                    .and_then(|p| p.file_name())
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default()
            }
        };
        reg.builtin.push((id, ini));
    }
    for (id, ini) in &reg.imported {
        if !ini.is_file() {
            crate::log_line(&format!(
                "[extensions] 导入的插件 {id} 找不到了：{}（保留在清单里，恢复文件后重启即可）",
                ini.display()
            ));
        }
    }
    reg.save(&path)?;
    crate::log_line(&format!(
        "[extensions] 清单 {}：内置 {} 个，导入 {} 个",
        path.display(),
        reg.builtin.len(),
        reg.imported.len()
    ));
    Ok(path)
}

/// 清单里所有扩展声明的依赖清单文件。
pub fn requirement_files(registry: &Path) -> Vec<PathBuf> {
    Registry::load(registry)
        .all()
        .filter_map(|(_, ini)| read_meta(ini).ok()?.requirements)
        .collect()
}

// ---------------------------------------------------------------- 导入插件

/// 前端按钮调用。弹文件夹选择框必须在非主线程里阻塞，所以整个流程放进 spawn_blocking。
#[tauri::command]
pub async fn import_extension(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || run_import(&app))
        .await
        .map_err(|e| e.to_string())
}

/// 托盘菜单调用：做完后通知页面（页面负责让后台挂载并刷新）。
pub fn import_from_tray(app: AppHandle) {
    std::thread::spawn(move || {
        crate::show_main(&app);
        let report = run_import(&app);
        if let Some(w) = app.get_webview("main") {
            let _ = w.eval(&format!(
                "window.dispatchEvent(new CustomEvent('winauto-extensions-imported', {{ detail: {report} }}))"
            ));
        }
    });
}

fn run_import(app: &AppHandle) -> Value {
    match try_import(app) {
        Ok(report) => report,
        Err(e) => {
            crate::log_line(&format!("[import] 失败：{e:#}"));
            json!({ "error": format!("{e:#}") })
        }
    }
}

fn try_import(app: &AppHandle) -> Result<Value> {
    let mut picker = app
        .dialog()
        .file()
        .set_title("选择插件文件夹（插件本身，或包含多个插件的文件夹）");
    if let Some(w) = app.get_window("main") {
        picker = picker.set_parent(&w);
    }
    let Some(picked) = picker.blocking_pick_folder() else {
        return Ok(json!({ "cancelled": true }));
    };
    let dir = picked
        .into_path()
        .map_err(|e| anyhow!("无效的文件夹：{e}"))?;
    let inis = find_inis(&dir);
    if inis.is_empty() {
        bail!("{} 里没有找到 {INI_NAME}。\n请选插件文件夹本身，或者包含若干插件子文件夹的上一级文件夹。", dir.display());
    }

    let user_dir = crate::user_data_dir()?;
    let path = registry_path(&user_dir);
    let mut reg = Registry::load(&path);
    let mut messages = Vec::new();
    let mut imported = Vec::new();
    let mut requirements = Vec::new();

    for ini in inis {
        let meta = match read_meta(&ini) {
            Ok(m) => m,
            Err(e) => {
                messages.push(format!("跳过：{e:#}"));
                continue;
            }
        };
        if reg.builtin.iter().any(|(id, _)| *id == meta.id) {
            messages.push(format!(
                "跳过 {}：id「{}」和内置扩展重名",
                meta.name, meta.id
            ));
            continue;
        }
        match reg.imported.iter_mut().find(|(id, _)| *id == meta.id) {
            Some(entry) if entry.1 == meta.ini => {
                messages.push(format!("{}（{}）之前已经导入过", meta.name, meta.id))
            }
            Some(entry) => {
                messages.push(format!(
                    "{}（{}）改为使用新位置 {}，重启程序后生效",
                    meta.name,
                    meta.id,
                    meta.ini.display()
                ));
                entry.1 = meta.ini.clone();
            }
            None => {
                messages.push(format!(
                    "已登记 {}（{}）：{}",
                    meta.name,
                    meta.id,
                    meta.ini.display()
                ));
                reg.imported.push((meta.id.clone(), meta.ini.clone()));
                imported.push(meta.id.clone());
                requirements.extend(meta.requirements);
            }
        }
    }
    reg.save(&path)?;
    crate::log_line(&format!("[import] {}", messages.join("；")));

    // 插件自带的 python 依赖装进同一个 venv；失败不回滚登记，只提示
    if !requirements.is_empty() {
        let venv = crate::data_dir()?.join("venv");
        for req in &requirements {
            let mut cmd = crate::python_cmd(&venv);
            cmd.args(["-m", "pip", "install", "--disable-pip-version-check", "-r"])
                .arg(req);
            match crate::run_streaming(app, "import", &mut cmd) {
                Ok(()) => messages.push(format!("已安装依赖 {}", req.display())),
                Err(e) => messages.push(format!("依赖安装失败（插件可能用不了）：{e:#}")),
            }
        }
    }

    Ok(json!({ "imported": imported, "messages": messages }))
}
