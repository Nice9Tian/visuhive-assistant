//! 运行中更新：不用关掉 WinAuto，查一下更新通道的分支有没有新版本，有就拉到代码目录。
//!
//! 壳只管 git：查（fetch + 对比）、应用（reset --hard 到查到的那个提交、刷新扩展清单）、重启。
//! 拉下来以后哪些扩展要重新挂载、页面要不要重新加载，由后台比文件指纹决定（backend/code_update.py），
//! 界面按结果处理（web/code_update.js）。启动时的拉取（main.rs 的 sync_code）照旧。
//!
//! 开发模式（WINAUTO_DEV_DIR）的代码目录是开发者自己的仓库，不 fetch、不 reset：check 只回 mode = "dev"，
//! 界面只看后台报的本地改动。

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use std::os::windows::process::CommandExt;
use tauri::AppHandle;

/// 后台查更新不能弹 GitHub 登录框（用户没在看）：凭据不在就直接失败，等下次启动时的拉取去登录
const CHECK_TIMEOUT: Duration = Duration::from_secs(60);

struct CodeDir {
    dir: PathBuf,
    user_dir: PathBuf,
    dev: bool,
    /// 这次启动时 boot() 拉的通道（"release" / "beta"）。设置里切通道是「下次启动生效」，
    /// 所以运行中查更新一直查启动时这条，不跟着设置变
    channel: &'static str,
}

/// 上一次查更新成功时查到的分支和提交：apply 只认它，不再去读 FETCH_HEAD
/// （git fetch 一失败就把 FETCH_HEAD 清成 0 字节，网络断一次界面上已经显示的更新就应用不了）
#[derive(Debug, Clone, PartialEq)]
struct Checked {
    branch: String,
    latest: String,
}

static CODE_DIR: OnceLock<CodeDir> = OnceLock::new();
/// 查和应用不能同时跑（两个 fetch 会抢 FETCH_HEAD）；锁里放上一次查成功的结果，查失败就清掉
static BUSY: Mutex<Option<Checked>> = Mutex::new(None);

/// boot() 拉好代码后登记代码目录；dev 表示用的是开发者自己的仓库，channel 是这次启动拉的通道
pub fn set_code_dir(dir: &Path, user_dir: &Path, dev: bool, channel: &'static str) {
    let _ = CODE_DIR.set(CodeDir {
        dir: dir.to_path_buf(),
        user_dir: user_dir.to_path_buf(),
        dev,
        channel,
    });
}

fn code_dir() -> Result<&'static CodeDir> {
    CODE_DIR.get().ok_or_else(|| anyhow!("代码目录还没准备好"))
}

fn quiet_git(git: &Path, dir: &Path) -> Command {
    let mut cmd = Command::new(git);
    cmd.arg("-C")
        .arg(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never");
    cmd
}

/// 本地的 git 命令（rev-parse、diff）：很快，不用超时；返回去掉首尾空白的标准输出
fn git_text(git: &Path, dir: &Path, args: &[&str]) -> Result<String> {
    let output = quiet_git(git, dir)
        .args(args)
        .creation_flags(super::CREATE_NO_WINDOW)
        .output()
        .with_context(|| format!("无法执行 git {}", args.join(" ")))?;
    if !output.status.success() {
        bail!(
            "git {} 失败：{}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// `git diff --name-only` 的输出 → 路径列表（去空行）
fn parse_name_list(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_string)
        .collect()
}

/// 提交号只收 40 位十六进制：apply 的参数来自页面，不能让它变成任意 git 参数
fn valid_commit(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

/// apply 前核对：要应用的提交必须是上一次查成功时查到的那个（同一个分支）。
/// 没查成功过、上一次查失败了、或者中间又查到了更新的版本，都让用户重新检查
fn verify_checked(last: Option<&Checked>, branch: &str, latest: &str) -> Result<()> {
    match last {
        Some(c) if c.branch == branch && c.latest.eq_ignore_ascii_case(latest) => Ok(()),
        _ => bail!("要更新的版本已经变了，请重新检查更新"),
    }
}

/// fetch 加两次 rev-parse：拿到 (current, latest)。任一步失败整体失败
fn fetch_latest(git: &Path, dir: &Path, branch: &str) -> Result<(String, String)> {
    let mut fetch = quiet_git(git, dir);
    fetch.args(["fetch", "--depth", "1", "origin", branch]);
    super::run_timed(&mut fetch, CHECK_TIMEOUT).context("检查更新失败")?;
    let current = git_text(git, dir, &["rev-parse", "HEAD"])?;
    let latest = git_text(git, dir, &["rev-parse", "FETCH_HEAD"])?;
    Ok((current, latest))
}

fn check() -> Result<Value> {
    let code = code_dir()?;
    let channel = code.channel;
    let branch = super::branch_for_channel(channel);
    if code.dev {
        return Ok(json!({ "mode": "dev", "channel": channel, "branch": branch }));
    }
    let git = super::git_exe().ok_or_else(|| anyhow!("找不到 git"))?;
    let mut last = BUSY.lock().unwrap_or_else(|e| e.into_inner());
    // 查失败时清掉上一次的结果：FETCH_HEAD 已经不可信，界面上的旧结果也要重新查过才能应用
    let (current, latest) = match fetch_latest(&git, &code.dir, branch) {
        Ok(pair) => pair,
        Err(e) => {
            *last = None;
            return Err(e);
        }
    };
    *last = Some(Checked {
        branch: branch.to_string(),
        latest: latest.clone(),
    });
    let files = if current == latest {
        Vec::new()
    } else {
        parse_name_list(&git_text(
            &git,
            &code.dir,
            &["diff", "--name-only", &current, &latest],
        )?)
    };
    Ok(json!({
        "mode": "git",
        "channel": channel,
        "branch": branch,
        "current": current,
        "latest": latest,
        "files": files,
    }))
}

fn apply(latest: &str) -> Result<()> {
    if !valid_commit(latest) {
        bail!("提交号不合法：{latest}");
    }
    let code = code_dir()?;
    if code.dev {
        bail!("开发模式下不拉取代码，直接改仓库即可");
    }
    let git = super::git_exe().ok_or_else(|| anyhow!("找不到 git"))?;
    let last = BUSY.lock().unwrap_or_else(|e| e.into_inner());
    // 只应用界面上看到的那一版：比的是上一次查成功的结果，不读 FETCH_HEAD（fetch 失败会把它清空）
    verify_checked(
        last.as_ref(),
        super::branch_for_channel(code.channel),
        latest,
    )?;
    // 提交对象得还在本地（fetch 下来以后被 gc 掉之类）：不在就让用户重新查，别把 git 的原始报错甩给界面
    let object = format!("{latest}^{{commit}}");
    if git_text(&git, &code.dir, &["cat-file", "-e", &object]).is_err() {
        bail!("本地找不到要更新的版本，请重新检查更新");
    }
    let mut reset = quiet_git(&git, &code.dir);
    reset.args(["reset", "--hard", latest]);
    super::run_timed(&mut reset, CHECK_TIMEOUT).context("更新代码失败")?;
    // 新版本可能多了、少了内置扩展：扩展清单跟着刷新，后台重新挂载时按新清单来
    let desktop_dir = crate::resolve_desktop_dir(&code.dir);
    crate::extensions::refresh(&desktop_dir, &code.user_dir)?;
    super::log_line(&format!("[update] 运行中更新到 {latest}"));
    Ok(())
}

/// 查更新通道的分支有没有新版本。返回 {mode: "git", channel, branch, current, latest, files} 或 {mode: "dev", ...}
#[tauri::command]
pub async fn code_update_check() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(check)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

/// 把代码目录更新到 check 查到的那个提交（latest），并刷新扩展清单。不重启：重新挂载由界面让后台做
#[tauri::command]
pub async fn code_update_apply(latest: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || apply(&latest))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

/// 后台的代码或依赖变了，只能整个重启：走正常退出（还原贴住的窗口、执行后台退出钩子），再重新启动，
/// 启动时照常拉代码、装依赖
#[tauri::command]
pub fn restart_app(app: AppHandle) {
    super::log_line("[update] 为了让更新生效，重启 WinAuto");
    // 从别的线程调 restart 才会走 RunEvent::Exit（主线程上直接重启会跳过退出收尾）
    std::thread::spawn(move || app.restart());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn name_list_skips_blank_lines() {
        assert_eq!(
            parse_name_list("web/main.js\n\n extension/clock/ui.js \r\n"),
            vec!["web/main.js", "extension/clock/ui.js"]
        );
        assert!(parse_name_list("").is_empty());
    }

    #[test]
    fn only_full_commit_ids_are_applied() {
        assert!(valid_commit("0123456789abcdef0123456789ABCDEF01234567"));
        assert!(!valid_commit("HEAD"));
        assert!(!valid_commit("--hard"));
        assert!(!valid_commit("0123456789abcdef"));
        assert!(!valid_commit("0123456789abcdef0123456789abcdef0123456g"));
    }

    fn checked(branch: &str, latest: &str) -> Checked {
        Checked {
            branch: branch.to_string(),
            latest: latest.to_string(),
        }
    }

    const A: &str = "0123456789abcdef0123456789abcdef01234567";
    const B: &str = "89abcdef0123456789abcdef0123456789abcdef";

    #[test]
    fn apply_accepts_the_commit_last_check_found() {
        let last = checked("release", A);
        assert!(verify_checked(Some(&last), "release", A).is_ok());
        // 页面传上来的大小写不同也算同一个提交
        assert!(verify_checked(Some(&last), "release", &A.to_uppercase()).is_ok());
    }

    #[test]
    fn apply_refuses_when_check_failed_or_moved_on() {
        let changed = "要更新的版本已经变了，请重新检查更新";
        // 上一次查失败（结果被清掉）或从没查成功过
        let err = verify_checked(None, "release", A).unwrap_err();
        assert_eq!(err.to_string(), changed);
        // 中间又查到了更新的提交
        let err = verify_checked(Some(&checked("release", B)), "release", A).unwrap_err();
        assert_eq!(err.to_string(), changed);
        // 查的是别的分支
        let err = verify_checked(Some(&checked("main", A)), "release", A).unwrap_err();
        assert_eq!(err.to_string(), changed);
    }
}
