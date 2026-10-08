//! CLI 通道：定位 allinai-agentkit、同步执行、流式执行（事件上屏）、分离拉起 daemon。

use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// 在 PATH 里找可执行文件；Windows 补 .cmd/.exe 后缀。
pub fn find_in_path(name: &str) -> Option<String> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        #[cfg(windows)]
        let candidates: Vec<PathBuf> = vec![
            dir.join(format!("{name}.cmd")),
            dir.join(format!("{name}.exe")),
            dir.join(name),
        ];
        #[cfg(not(windows))]
        let candidates: Vec<PathBuf> = vec![dir.join(name)];
        for candidate in candidates {
            if candidate.is_file() {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if let Ok(meta) = candidate.metadata() {
                        if meta.permissions().mode() & 0o111 == 0 {
                            continue;
                        }
                    }
                }
                return Some(candidate.to_string_lossy().into_owned());
            }
        }
    }
    None
}

/// CLI 的来源。UI 靠这个告诉用户「你跑的是哪一份」。
pub const SOURCE_SETTINGS: &str = "settings";
pub const SOURCE_PATH: &str = "path";
pub const SOURCE_DEV: &str = "dev";

/// 开发期兜底：monorepo 仓库根的 `bin/`。
///
/// 那里有 `bin/allinai-agentkit` 与 `bin/allinai-agentkit-hub`，指向
/// `packages/*/dist/...` —— 也就是「刚跑完 pnpm build 的那份」。开发时没做
/// `npm i -g`，PATH 里什么都没有，只有这份能用。
///
/// **仅 debug 构建**：发行版里不存在仓库检出，这个查找必须为 None，
/// 否则「桌面端找不到 CLI」会被静默降级成「跑了个不存在的路径」。
/// 找它时逐个验「文件存在 + 可执行」，不为空目录瞎猜。
fn find_dev_workspace_bin(name: &str) -> Option<String> {
    if !cfg!(debug_assertions) {
        return None;
    }
    // CARGO_MANIFEST_DIR = packages/desktop/src-tauri，上溯三层是仓库根。
    let workspace_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())?;
    let candidate = workspace_root.join("bin").join(name);
    if !candidate.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        candidate
            .metadata()
            .ok()
            .filter(|meta| meta.permissions().mode() & 0o111 != 0)?;
    }
    Some(candidate.to_string_lossy().into_owned())
}

/// settings 覆盖 → PATH → 开发期仓库兜底。返回 (路径, 来源)。
pub fn resolve_cli(cli_override: Option<&str>) -> Option<(String, &'static str)> {
    resolve_named_cli("allinai-agentkit", cli_override)
}

/// 定位任意一个 agentkit CLI（client / hub 共用同一套口径）。
///
/// 单独抽出来是因为 `resolve_cli` 历史上把名字写死了，而 hubctl 只能自己
/// `find_in_path` —— 结果两边的查找顺序不一致：client 有 settings 覆盖，
/// hub 没有。现在两者共用。
pub fn resolve_named_cli(
    name: &str,
    cli_override: Option<&str>,
) -> Option<(String, &'static str)> {
    if let Some(value) = cli_override.map(str::trim).filter(|v| !v.is_empty()) {
        if PathBuf::from(value).is_file() {
            return Some((value.to_string(), SOURCE_SETTINGS));
        }
    }
    if let Some(found) = find_in_path(name) {
        return Some((found, SOURCE_PATH));
    }
    find_dev_workspace_bin(name).map(|found| (found, SOURCE_DEV))
}

#[derive(Debug, Clone, Serialize)]
pub struct CliOutput {
    pub ok: bool,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
}

/// npm 解析：Windows 走 cmd /C（npm 是 .cmd 脚本）。
fn npm_command() -> (String, Vec<String>) {
    #[cfg(windows)]
    {
        ("cmd".to_string(), vec!["/C".into(), "npm".into()])
    }
    #[cfg(not(windows))]
    {
        ("npm".to_string(), vec![])
    }
}

/// 同步执行（短命令：init/install/uninstall/restart 等）。
pub fn run_capture(program: &str, args: &[String], cwd: Option<&Path>) -> CliOutput {
    let mut command = Command::new(program);
    command.args(args);
    if let Some(dir) = cwd {
        command.current_dir(dir);
    }
    match command.output() {
        Ok(output) => CliOutput {
            ok: output.status.success(),
            exit_code: output.status.code().unwrap_or(-1),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        },
        Err(err) => CliOutput {
            ok: false,
            exit_code: -1,
            stdout: String::new(),
            stderr: format!("无法启动 {program}：{err}"),
        },
    }
}

/// 一次流式任务的句柄。
///
/// 子进程在启动后很快就被读取线程接管（要拿走管道），所以 `child` 是 Option；
/// 取消靠共享标志兜住两个窗口：还在表里就由 cancel 直接 kill，已被接管则由轮询线程自己 kill。
pub struct StreamHandle {
    pub cancelled: Arc<AtomicBool>,
    pub child: Option<Child>,
}

pub type ChildRegistry = Arc<Mutex<HashMap<String, StreamHandle>>>;

/// 流式执行：stdout/stderr 逐行以 `cli:log` 事件上屏，结束发 `cli:done`。
/// 子进程注册进 registry（key=op），可用 cancel 终止。
pub fn spawn_streaming(
    app: &AppHandle,
    op: &str,
    program: &str,
    args: Vec<String>,
    registry: &ChildRegistry,
    hard_timeout: Duration,
) -> Result<u32, String> {
    let mut command = Command::new(program);
    command
        .args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(Stdio::null());
    let child = command
        .spawn()
        .map_err(|e| format!("无法启动 {program}：{e}"))?;
    let pid = child.id();

    let cancelled = Arc::new(AtomicBool::new(false));
    // 同 op 重复发起：先取消上一个。直接覆盖会把旧 Child 丢掉 —— 那台子进程
    // 从此没人 wait/kill，变成孤儿，还会继续往 control.sock 抢。
    let previous = registry.lock().unwrap().insert(
        op.to_string(),
        StreamHandle {
            cancelled: Arc::clone(&cancelled),
            child: Some(child),
        },
    );
    if let Some(mut previous) = previous {
        previous.cancelled.store(true, Ordering::SeqCst);
        if let Some(mut child) = previous.child.take() {
            let _ = child.kill();
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
    }

    let app_handle = app.clone();
    let registry = Arc::clone(registry);
    let op_owned = op.to_string();
    let program_owned = program.to_string();
    let thread_cancelled = Arc::clone(&cancelled);
    std::thread::spawn(move || {
        // 取回 child 拿走管道。
        let taken = registry
            .lock()
            .unwrap()
            .get_mut(&op_owned)
            .and_then(|handle| handle.child.take());
        let mut child = match taken {
            Some(child) => child,
            None => return,
        };
        let stdout_lines = child.stdout.take().map(|pipe| {
            let app = app_handle.clone();
            let op = op_owned.clone();
            std::thread::spawn(move || emit_lines(app, &op, "stdout", pipe))
        });
        let stderr_lines = child.stderr.take().map(|pipe| {
            let app = app_handle.clone();
            let op = op_owned.clone();
            std::thread::spawn(move || emit_lines(app, &op, "stderr", pipe))
        });
        let started = Instant::now();
        let status = loop {
            // 取消可能发生在子进程被接管之后，这里再补一刀。
            if thread_cancelled.load(Ordering::SeqCst) {
                let _ = child.kill();
            }
            match child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) => {
                    if started.elapsed() > hard_timeout {
                        let _ = child.kill();
                        break None;
                    }
                    std::thread::sleep(Duration::from_millis(150));
                }
                Err(_) => break None,
            }
        };
        if let Some(handle) = stdout_lines {
            let _ = handle.join();
        }
        if let Some(handle) = stderr_lines {
            let _ = handle.join();
        }
        let cancelled = thread_cancelled.load(Ordering::SeqCst);
        let payload = serde_json::json!({
            "op": op_owned,
            "program": program_owned,
            "ok": !cancelled && status.map(|s| s.success()).unwrap_or(false),
            "exitCode": status.and_then(|s| s.code()).unwrap_or(-1),
            "timedOut": status.is_none(),
            "cancelled": cancelled,
        });
        let _ = app_handle.emit("cli:done", &payload);

        // 收尾摘表：只摘自己那份，别把同 op 的新任务误删。
        let mut guard = registry.lock().unwrap();
        let mine = guard
            .get(&op_owned)
            .map(|handle| Arc::ptr_eq(&handle.cancelled, &thread_cancelled))
            .unwrap_or(false);
        if mine {
            guard.remove(&op_owned);
        }
    });
    Ok(pid)
}

/// 取消一个流式任务。返回是否命中了在跑的任务。
pub fn cancel(registry: &ChildRegistry, op: &str) -> bool {
    let mut guard = registry.lock().unwrap();
    let Some(handle) = guard.get_mut(op) else {
        return false;
    };
    handle.cancelled.store(true, Ordering::SeqCst);
    match handle.child.as_mut() {
        Some(child) => child.kill().is_ok(),
        // 管道已被读取线程拿走：标志已置上，线程会自己 kill 并回报 done。
        None => true,
    }
}

fn emit_lines<R: std::io::Read>(app: AppHandle, op: &str, stream: &str, pipe: R) {
    let reader = BufReader::new(pipe);
    for line in reader.lines().map_while(Result::ok) {
        let payload = serde_json::json!({ "op": op, "stream": stream, "line": line });
        if app.emit("cli:log", &payload).is_err() {
            break;
        }
    }
}

/// 分离拉起 daemon：stdout/stderr 落 agent home 的 logs/desktop-daemon.log。
pub fn spawn_detached_daemon(cli: &str, log_path: &Path) -> Result<u32, String> {
    if let Some(parent) = log_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建日志目录失败：{e}"))?;
    }
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
        .map_err(|e| format!("打开守护日志失败：{e}"))?;
    let mut command = Command::new(cli);
    command
        .arg("daemon")
        .stdout(log.try_clone().map_err(|e| e.to_string())?)
        .stderr(log)
        .stdin(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        command.creation_flags(DETACHED_PROCESS);
    }
    let child = command
        .spawn()
        .map_err(|e| format!("拉起守护失败：{e}"))?;
    Ok(child.id())
}

/// 版本探测结果缓存。
///
/// env_check 被前端按秒级轮询，每次都 spawn `node --version` / `npm --version`
/// 代价明显（npm 启动就要几百毫秒）。版本在应用生命周期内不会变，缓存
/// VERSION_TTL 足够，同时保证刚装好 node/npm 后很快能看到新值。
const VERSION_TTL: Duration = Duration::from_secs(30);

type VersionCache = Mutex<HashMap<&'static str, (Instant, Option<String>)>>;

fn version_cache() -> &'static VersionCache {
    static CACHE: OnceLock<VersionCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached_version(kind: &'static str, probe: fn() -> Option<String>) -> Option<String> {
    let mut guard = version_cache().lock().unwrap();
    let now = Instant::now();
    if let Some((at, value)) = guard.get(kind) {
        if now.duration_since(*at) < VERSION_TTL {
            return value.clone();
        }
    }
    let value = probe();
    guard.insert(kind, (now, value.clone()));
    value
}

/// node / npm 版本探测（安装页环境自检用）。
pub fn node_version() -> Option<String> {
    cached_version("node", || {
        let out = run_capture("node", &["--version".to_string()], None);
        if out.ok {
            Some(out.stdout.trim().trim_start_matches('v').to_string())
        } else {
            None
        }
    })
}

pub fn npm_version() -> Option<String> {
    cached_version("npm", || {
        let (program, mut args) = npm_command();
        args.push("--version".to_string());
        let out = run_capture(&program, &args, None);
        if out.ok {
            Some(out.stdout.trim().to_string())
        } else {
            None
        }
    })
}

/// npm 命令前缀（流式安装用）。
pub fn npm_program() -> (String, Vec<String>) {
    npm_command()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 仓库根 bin/ 里的两个入口都该被兜底找到 —— 开发时没做 npm i -g，
    /// 全靠它们。找不到就是「桌面端启动不了守护 / Hub」。
    #[test]
    fn dev_workspace_bin_carries_both_agents() {
        let client = find_dev_workspace_bin("allinai-agentkit");
        let hub = find_dev_workspace_bin("allinai-agentkit-hub");
        assert!(client.is_some(), "兜底找不到 bin/allinai-agentkit");
        assert!(hub.is_some(), "兜底找不到 bin/allinai-agentkit-hub");
        // 必须真的是仓库根那一份，不是别处的同名文件。
        assert!(client.unwrap().ends_with("bin/allinai-agentkit"));
    }

    #[test]
    fn dev_fallback_ignores_names_that_are_not_there() {
        // 别把「目录存在」当成「文件存在」—— 不存在就必须 None。
        assert!(find_dev_workspace_bin("allinai-agentkit-nope").is_none());
        assert!(find_dev_workspace_bin("").is_none());
    }

    /// settings 覆盖优先级最高：填了就用填的，不管 PATH 里有什么。
    #[test]
    fn settings_override_wins_over_everything() {
        let dir = std::env::temp_dir().join(format!("agentkit-cli-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        let fake = dir.join("my-cli");
        std::fs::write(&fake, "#!/bin/sh\n").expect("写假 CLI");
        let (path, source) = resolve_named_cli("allinai-agentkit", Some(fake.to_str().unwrap()))
            .expect("settings 覆盖应当命中");
        assert_eq!(path, fake.to_string_lossy());
        assert_eq!(source, SOURCE_SETTINGS);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 覆盖了一个不存在的路径 = 没说，落到下一级查找而不是报错。
    #[test]
    fn a_missing_override_falls_through_instead_of_failing() {
        let (found, source) = resolve_named_cli("allinai-agentkit", Some("/nope/not/here"))
            .expect("无效覆盖应落到 PATH 或开发兜底");
        assert!(
            source == SOURCE_PATH || source == SOURCE_DEV,
            "来源应是 path 或 dev，实际 {source}"
        );
        assert!(!found.is_empty());
    }

    /// client 与 hub 必须共用同一套查找顺序 —— 之前不一致（hub 只查 PATH）。
    #[test]
    fn both_agents_resolve_through_the_same_order() {
        for name in ["allinai-agentkit", "allinai-agentkit-hub"] {
            let (path, source) = resolve_named_cli(name, None).expect("应能定位");
            assert!(!path.is_empty(), "{name} 解析出空路径");
            assert!(
                source == SOURCE_PATH || source == SOURCE_DEV,
                "{name} 的来源应是 path 或 dev，实际 {source}"
            );
        }
    }

    /// 来源标记要是稳定的字面量：前端按它显示「你跑的是哪一份」。
    #[test]
    fn cli_sources_are_stable_labels() {
        assert_eq!(SOURCE_SETTINGS, "settings");
        assert_eq!(SOURCE_PATH, "path");
        assert_eq!(SOURCE_DEV, "dev");
    }
}
