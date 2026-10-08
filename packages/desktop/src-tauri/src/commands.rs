//! Tauri 命令层：前端 invoke 的统一入口。
//! 通道三条：控制面（ctl）、CLI（clientctl）、本地状态（agenthome/procs/logtail）。
//! 运行环境（runtimes + installer）是桌面端自有的第四条：只落在 ~/.allinai/desktop。
//!
//! 凡是会阻塞的动作（控制面 I/O、进程扫描、子进程执行、npm 版本探测、联网取版本
//! 清单）一律走 `async` + `spawn_blocking`：Tauri 的同步命令跑在 WebView 主线程上，
//! 控制面一次 3s 连接超时就足以让整个窗口失去响应。

use crate::agenthome::{self, ClientConfigView, RunEntry};
use crate::clientctl::{self, ChildRegistry, CliOutput};
use crate::ctl;
use crate::desktophome::{self, DesktopPaths};
use crate::hubctl::{self, HubStatus};
use crate::installer::{self, InstallRegistry};
use crate::logtail::{self, TailRegistry};
use crate::procs;
use crate::runtimes::{self, RuntimeCatalog, RuntimeEntry, RuntimeProbe};
use crate::settings::{self, Settings};
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::async_runtime::spawn_blocking;
use tauri::{AppHandle, State};

pub struct DesktopState {
    pub settings: Mutex<Settings>,
    pub tails: TailRegistry,
    pub children: ChildRegistry,
    /// 运行环境登记表（runtimes.json 的内存副本，改完即存）。
    pub runtimes: Arc<Mutex<RuntimeCatalog>>,
    pub installs: InstallRegistry,
}

/// 把阻塞工作挪到线程池，避免占用 WebView 主线程。
async fn blocking<T, F>(label: &'static str, work: F) -> Result<T, String>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    spawn_blocking(work)
        .await
        .map_err(|error| format!("{label} 执行失败：{error}"))
}

fn current_settings(state: &State<'_, DesktopState>) -> Settings {
    state.settings.lock().unwrap().clone()
}

fn agent_paths(state: &State<'_, DesktopState>) -> agenthome::AgentPaths {
    let settings = current_settings(state);
    agenthome::resolve(settings.agent_home.as_deref())
}

fn endpoint(state: &State<'_, DesktopState>) -> String {
    agenthome::control_endpoint(&agent_paths(state))
}

fn resolved_cli(state: &State<'_, DesktopState>) -> Result<(String, &'static str), String> {
    let settings = current_settings(state);
    clientctl::resolve_cli(settings.cli_path.as_deref())
        .ok_or_else(|| "未找到 allinai-agentkit CLI：请先在「安装」页安装，或在「设置」里指定路径".to_string())
}

/// cli 子命令白名单：桌面端只代跑这些（防任意命令执行面）。
const CLI_SUBCOMMANDS: &[&str] = &[
    "init", "login", "install", "uninstall", "restart", "status", "sync", "logs", "doctor",
    "plugins", "projects", "project",
];

fn validate_cli_args(args: &[String]) -> Result<(), String> {
    let head = args
        .first()
        .ok_or_else(|| "缺少子命令".to_string())?
        .as_str();
    if CLI_SUBCOMMANDS.contains(&head) {
        Ok(())
    } else {
        Err(format!("不允许的子命令：{head}"))
    }
}

/// 控制面字段取值：只认数组，其余形态一律当成空列表。
/// status() 的 executions/plugins 语义上就是数组，防的是守护版本漂移或字段变形
/// 把前端的 .map 打挂。
fn as_array(value: Option<Value>) -> Vec<Value> {
    match value {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    }
}

// ---- 设置 ----

#[tauri::command]
pub fn get_settings(state: State<'_, DesktopState>) -> Settings {
    current_settings(&state)
}

#[tauri::command]
pub fn set_settings(state: State<'_, DesktopState>, settings: Settings) -> Result<(), String> {
    settings::save(&settings)?;
    *state.settings.lock().unwrap() = settings;
    Ok(())
}

// ---- 环境自检 ----

#[derive(Serialize)]
pub struct EnvCheck {
    pub platform: String,
    pub node_version: Option<String>,
    pub npm_version: Option<String>,
    pub cli_path: Option<String>,
    pub cli_source: Option<String>,
    pub agent_home: String,
    pub agent_home_exists: bool,
    pub config: Option<ClientConfigView>,
    pub paired: bool,
    pub control_alive: bool,
    pub control_health: Option<Value>,
}

#[tauri::command]
pub async fn env_check(state: State<'_, DesktopState>) -> Result<EnvCheck, String> {
    let settings = current_settings(&state);
    let cli_override = settings.cli_path.clone();
    let paths = agenthome::resolve(settings.agent_home.as_deref());
    blocking("环境自检", move || {
        let cli = clientctl::resolve_cli(cli_override.as_deref());
        let control_endpoint = agenthome::control_endpoint(&paths);
        let health = ctl::health(&control_endpoint).ok();
        EnvCheck {
            platform: std::env::consts::OS.to_string(),
            node_version: clientctl::node_version(),
            npm_version: clientctl::npm_version(),
            cli_path: cli.as_ref().map(|(path, _)| path.clone()),
            cli_source: cli.as_ref().map(|(_, source)| source.to_string()),
            agent_home: paths.home.to_string_lossy().into_owned(),
            agent_home_exists: paths.home.is_dir(),
            config: agenthome::read_config(&paths),
            paired: agenthome::paired(&paths),
            control_alive: health.is_some(),
            control_health: health,
        }
    })
    .await
}

// ---- 控制面 ----

#[tauri::command]
pub async fn control_health(state: State<'_, DesktopState>) -> Result<Value, String> {
    let endpoint = endpoint(&state);
    blocking("控制面 health", move || ctl::health(&endpoint)).await?
}

#[tauri::command]
pub async fn control_status(state: State<'_, DesktopState>) -> Result<Value, String> {
    let endpoint = endpoint(&state);
    blocking("控制面 status", move || ctl::status(&endpoint)).await?
}

#[tauri::command]
pub async fn control_approve(state: State<'_, DesktopState>, execution_id: String) -> Result<(), String> {
    let endpoint = endpoint(&state);
    blocking("批准执行", move || ctl::approve(&endpoint, &execution_id)).await?
}

#[tauri::command]
pub async fn control_sync(state: State<'_, DesktopState>) -> Result<(), String> {
    let endpoint = endpoint(&state);
    blocking("控制面 sync", move || ctl::sync(&endpoint)).await?
}

#[tauri::command]
pub async fn control_respond_tool_approval(
    state: State<'_, DesktopState>,
    execution_id: String,
    request_id: String,
    decision: String,
    reason: Option<String>,
) -> Result<(), String> {
    if decision != "allow" && decision != "deny" {
        return Err("decision 只允许 allow/deny".into());
    }
    let endpoint = endpoint(&state);
    blocking("工具审批应答", move || {
        ctl::respond_tool_approval(
            &endpoint,
            &execution_id,
            &request_id,
            &decision,
            reason.as_deref(),
        )
    })
    .await?
}

// ---- CLI 通道 ----

#[tauri::command]
pub async fn cli_quick(state: State<'_, DesktopState>, args: Vec<String>) -> Result<CliOutput, String> {
    validate_cli_args(&args)?;
    let (cli, _) = resolved_cli(&state)?;
    blocking("执行命令", move || clientctl::run_capture(&cli, &args, None)).await
}

#[tauri::command]
pub fn cli_stream(
    app: AppHandle,
    state: State<'_, DesktopState>,
    op: String,
    program: String,
    args: Vec<String>,
) -> Result<u32, String> {
    let is_login = args.first().map(String::as_str) == Some("login");
    let (binary, final_args) = match program.as_str() {
        "npm" => {
            let (npm, mut prefix) = clientctl::npm_program();
            prefix.extend(args);
            (npm, prefix)
        }
        "cli" => {
            validate_cli_args(&args)?;
            let (cli, _) = resolved_cli(&state)?;
            (cli, args)
        }
        other => return Err(format!("未知程序：{other}")),
    };
    // login 可能等人点浏览器授权，给足 10 分钟；其余 5 分钟兜底。
    let timeout = if is_login {
        std::time::Duration::from_secs(600)
    } else {
        std::time::Duration::from_secs(300)
    };
    clientctl::spawn_streaming(&app, &op, &binary, final_args, &state.children, timeout)
}

#[tauri::command]
pub fn cli_cancel(state: State<'_, DesktopState>, op: String) -> Result<bool, String> {
    Ok(clientctl::cancel(&state.children, &op))
}

// ---- 守护生命周期 ----

#[tauri::command]
pub async fn daemon_pids() -> Result<Vec<procs::ProcInfo>, String> {
    blocking("进程扫描", procs::list).await
}

/// 拉起 daemon 的实际动作。启动自启与手动点「启动」共用这一份，
/// 保证两条路的守卫与日志落点完全一致。
fn spawn_daemon(cli: &str, paths: &agenthome::AgentPaths) -> Result<u32, String> {
    let endpoint = agenthome::control_endpoint(paths);
    let log_path = paths.logs_root.join("desktop-daemon.log");
    // 重复拉起会抢同一个 control.sock，第二个进程直接启动失败并留下噪音日志。
    if ctl::health(&endpoint).is_ok() {
        return Err("守护已在运行（控制面可连通）".into());
    }
    if !procs::list().is_empty() {
        return Err("已存在匹配的守护进程，请先「停止」再启动".into());
    }
    clientctl::spawn_detached_daemon(cli, &log_path)
}

#[tauri::command]
pub async fn daemon_spawn(state: State<'_, DesktopState>) -> Result<u32, String> {
    let (cli, _) = resolved_cli(&state)?;
    let paths = agent_paths(&state);
    blocking("拉起守护", move || spawn_daemon(&cli, &paths)).await?
}

#[tauri::command]
pub async fn daemon_stop() -> Result<procs::StopReport, String> {
    blocking("停止守护", procs::terminate).await
}

/// 应用启动时按设置拉起守护。默认开（client_autostart）。
///
/// 刻意「失败不报错」：CLI 没装、agent home 不存在、用户正在首次配置 ——
/// 这些都很常见，不该在启动路径上抛错打断窗口打开。日志里留痕就够了，
/// 真正的失败由看板和守护页如实展示。
pub fn autostart_daemon(settings: &Settings) {
    if !settings.client_autostart {
        return;
    }
    let (cli, source) = match clientctl::resolve_cli(settings.cli_path.as_deref()) {
        Some(found) => found,
        None => {
            eprintln!("[autostart] 未找到 allinai-agentkit CLI，跳过守护自启");
            return;
        }
    };
    let paths = agenthome::resolve(settings.agent_home.as_deref());
    if ctl::health(&agenthome::control_endpoint(&paths)).is_ok() {
        return;
    }
    match spawn_daemon(&cli, &paths) {
        Ok(pid) => eprintln!("[autostart] 已拉起守护 #{pid}（CLI 来源：{source}）"),
        Err(error) => eprintln!("[autostart] 拉起守护失败：{error}"),
    }
}

// ---- 运行状态 ----

#[derive(Serialize)]
pub struct RunsView {
    pub control_alive: bool,
    pub daemon_state: Option<String>,
    pub executions: Vec<Value>,
    pub plugins: Vec<Value>,
    pub runs: Vec<RunEntry>,
}

/// 控制面离线不是错误：本就只读，前端按 control_alive 分支渲染。
/// 包成 Result 是 Tauri 对「带引用入参的 async 命令」的硬性要求。
#[tauri::command]
pub async fn runs_list(state: State<'_, DesktopState>) -> Result<RunsView, String> {
    let paths = agent_paths(&state);
    let endpoint = agenthome::control_endpoint(&paths);
    let offline = RunsView {
        control_alive: false,
        daemon_state: None,
        executions: Vec::new(),
        plugins: Vec::new(),
        runs: Vec::new(),
    };
    let view = blocking("运行状态", move || {
        let runs = agenthome::runs_entries(&paths, 50);
        match ctl::status(&endpoint) {
            Ok(status) => RunsView {
                control_alive: true,
                daemon_state: status
                    .get("state")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                executions: as_array(status.get("executions").cloned()),
                plugins: as_array(status.get("plugins").cloned()),
                runs,
            },
            Err(_) => RunsView {
                control_alive: false,
                daemon_state: None,
                executions: Vec::new(),
                plugins: Vec::new(),
                runs,
            },
        }
    })
    .await;
    Ok(view.unwrap_or(offline))
}

// ---- 日志 ----

#[tauri::command]
pub fn logs_tail(
    app: AppHandle,
    state: State<'_, DesktopState>,
    tag: String,
    action: String,
) -> Result<String, String> {
    let paths = agent_paths(&state);
    let path: PathBuf = match tag.as_str() {
        "agent" => paths.logs_root.join("agent.log"),
        "desktop" => paths.logs_root.join("desktop-daemon.log"),
        other => return Err(format!("未知日志：{other}")),
    };
    // start/stop 只登记或置停止标志，实际轮询在后台线程，命令本身不阻塞。
    match action.as_str() {
        "start" => {
            logtail::start(&app, &state.tails, &tag, path.clone());
            Ok(path.to_string_lossy().into_owned())
        }
        "stop" => {
            logtail::stop(&state.tails, &tag);
            Ok(path.to_string_lossy().into_owned())
        }
        other => Err(format!("未知动作：{other}")),
    }
}

// ---- 运行环境 ----

/// 桌面端自己的用户目录（前端展示路径用）。
#[tauri::command]
pub async fn desktop_paths() -> DesktopPaths {
    let paths = desktophome::resolve();
    // 顺手建好，省得用户第一次点安装才报目录不存在。
    let _ = desktophome::ensure(&paths);
    paths
}

#[tauri::command]
pub async fn runtime_catalog(state: State<'_, DesktopState>) -> Result<RuntimeCatalog, String> {
    let mut guard = state.runtimes.lock().unwrap();
    // 登记表里的条目可能已经失效（版本被覆盖、目录被删），回看时重新探一遍。
    runtimes::refresh(&mut guard);
    Ok(guard.clone())
}

/// 扫本机已有的环境（PATH + 常见安装位置 + 桌面端自装的），不写登记表。
#[tauri::command]
pub async fn runtime_scan(kind: String) -> Result<Vec<RuntimeEntry>, String> {
    let driver = runtimes::driver(&kind).ok_or_else(|| format!("未知运行环境：{kind}"))?;
    let paths = desktophome::resolve();
    blocking("扫描运行环境", move || runtimes::scan(&paths, driver)).await
}

/// 校验一个手填路径能不能跑。
#[tauri::command]
pub async fn runtime_probe(kind: String, executable: String) -> Result<RuntimeProbe, String> {
    let driver = runtimes::driver(&kind).ok_or_else(|| format!("未知运行环境：{kind}"))?;
    blocking("校验运行环境", move || {
        runtimes::probe(driver, std::path::Path::new(&executable))
    })
    .await
}

/// 手填路径登记（校验不过就拒绝），并设为当前环境。
#[tauri::command]
pub async fn runtime_register(
    state: State<'_, DesktopState>,
    kind: String,
    executable: String,
) -> Result<RuntimeCatalog, String> {
    let driver = runtimes::driver(&kind).ok_or_else(|| format!("未知运行环境：{kind}"))?;
    let entry = blocking("登记运行环境", move || {
        runtimes::register_custom(driver, std::path::Path::new(&executable))
    })
    .await??;
    Ok(commit_entry(&state, entry))
}

/// 切换当前使用的环境。
#[tauri::command]
pub async fn runtime_activate(
    state: State<'_, DesktopState>,
    kind: String,
    id: String,
) -> Result<RuntimeCatalog, String> {
    let mut guard = state.runtimes.lock().unwrap();
    if !guard.entries.iter().any(|entry| entry.id == id) {
        return Err(format!("登记表里没有这个环境：{id}"));
    }
    guard.active.insert(kind, id);
    persist(&guard);
    Ok(guard.clone())
}

/// 移除一个登记项。自装的连目录一起删，扫到/手填的只从表里去掉。
#[tauri::command]
pub async fn runtime_remove(
    state: State<'_, DesktopState>,
    id: String,
) -> Result<RuntimeCatalog, String> {
    let paths = desktophome::resolve();
    let removed = {
        let mut guard = state.runtimes.lock().unwrap();
        let entry = guard
            .entries
            .iter()
            .find(|entry| entry.id == id)
            .cloned()
            .ok_or_else(|| format!("登记表里没有这个环境：{id}"))?;
        guard.entries.retain(|entry| entry.id != id);
        if guard.active.get(&entry.kind) == Some(&id) {
            guard.active.remove(&entry.kind);
        }
        persist(&guard);
        entry
    };
    if removed.source == runtimes::RuntimeSource::Managed {
        // 只删 runtimes/<kind>/<version> 这一层，别碰用户自己的目录。
        let executable = PathBuf::from(&removed.executable);
        if let Some(version) = removed.version.clone() {
            let dir = paths.runtimes_root.join(&removed.kind).join(&version);
            if executable.starts_with(&dir) {
                let _ = std::fs::remove_dir_all(&dir);
            }
        }
    }
    Ok(state.runtimes.lock().unwrap().clone())
}

/// 可安装版本清单（联网）。
#[tauri::command]
pub async fn runtime_available(kind: String) -> Result<Vec<String>, String> {
    let driver = runtimes::driver(&kind).ok_or_else(|| format!("未知运行环境：{kind}"))?;
    blocking("获取可安装版本", move || driver.available_versions()).await?
}

/// 下载安装一个版本。返回 op id，前端用它订阅 runtime:log 或取消。
#[tauri::command]
pub async fn runtime_install(
    app: AppHandle,
    state: State<'_, DesktopState>,
    kind: String,
    version: String,
) -> Result<String, String> {
    let driver = runtimes::driver(&kind).ok_or_else(|| format!("未知运行环境：{kind}"))?;
    let paths = desktophome::resolve();
    desktophome::ensure(&paths)?;
    installer::install(
        &app,
        &state.installs,
        paths,
        Arc::clone(&state.runtimes),
        driver,
        version,
    )
}

#[tauri::command]
pub async fn runtime_cancel(state: State<'_, DesktopState>, op: String) -> Result<bool, String> {
    Ok(installer::cancel(&state.installs, &op))
}

fn commit_entry(state: &State<'_, DesktopState>, entry: RuntimeEntry) -> RuntimeCatalog {
    let mut guard = state.runtimes.lock().unwrap();
    let id = entry.id.clone();
    let kind = entry.kind.clone();
    guard.entries.retain(|item| item.id != id);
    guard.entries.push(entry);
    guard.active.insert(kind, id);
    persist(&guard);
    guard.clone()
}

fn persist(catalog: &RuntimeCatalog) {
    if let Err(error) = runtimes::save_catalog(catalog) {
        eprintln!("保存运行环境登记表失败：{error}");
    }
}

// ---- 内嵌 Hub ----

/// 当前 Hub 的完整状态：本地进程 + 探活 + 给 console-ui 的基址。
#[tauri::command]
pub async fn hub_status(state: State<'_, DesktopState>) -> Result<HubStatus, String> {
    let settings = current_settings(&state);
    // 外部 Hub 优先：填了地址就连它，本地托管与否都不影响。
    if let Some(external) = settings
        .hub_external_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let base = external.trim_end_matches('/').to_string();
        return blocking("探测外部 Hub", move || {
            let probe = hubctl::probe(&base);
            HubStatus {
                managed: false,
                alive: probe.is_ok(),
                base_url: Some(base.clone()),
                ws_url: Some(ws_url(&base)),
                bind_host: String::new(),
                port: 0,
                allow_lan: false,
                cors: false,
                pids: Vec::new(),
                lan_url: None,
                error: probe.err(),
                cli_path: None,
                cli_source: None,
            }
        })
        .await
        .or_else(|error| {
            Ok(HubStatus {
                managed: false,
                alive: false,
                base_url: None,
                ws_url: None,
                bind_host: String::new(),
                port: 0,
                allow_lan: false,
                cors: false,
                pids: Vec::new(),
                lan_url: None,
                error: Some(error),
                cli_path: None,
                cli_source: None,
            })
        });
    }

    let host = settings.hub_host.clone();
    let host_fallback = host.clone();
    let port = settings.hub_port;
    let allow_lan = settings.hub_allow_lan;
    let managed = settings.hub_managed;
    // 绑 0.0.0.0 时本机自己用 127.0.0.1 连，别绕一圈。
    let local = if host == "0.0.0.0" || host.is_empty() {
        format!("http://127.0.0.1:{port}")
    } else {
        format!("http://{host}:{port}")
    };
    // 先解析一次：既能给前端报「跑的是哪一份」，也让 spawn 复用同一个结论。
    let resolved_hub_cli = hubctl::resolve_hub_cli(settings.hub_cli_path.as_deref()).ok();
    let hub_cli_source = resolved_hub_cli.as_ref().map(|(_, source)| *source);
    let hub_cli_path = resolved_hub_cli.map(|(path, _)| path);
    let hub_cli_path_fallback = hub_cli_path.clone();
    let status = blocking("探测 Hub", move || {
        let pids = if managed {
            hubctl::matching_pids(port)
                .into_iter()
                .map(|pid| hubctl::HubProcess {
                    pid,
                    cmdline: String::new(),
                })
                .collect()
        } else {
            Vec::new()
        };
        let probe = hubctl::probe(&local);
        let lan_url = if allow_lan {
            hubctl::lan_address().map(|ip| format!("http://{ip}:{port}"))
        } else {
            None
        };
        HubStatus {
            managed,
            alive: probe.is_ok(),
            base_url: probe.is_ok().then(|| local.clone()),
            ws_url: probe.is_ok().then(|| ws_url(&local)),
            bind_host: host.clone(),
            port,
            allow_lan,
            // 内嵌 Hub 一律带 --cors：桌面端自己的 WebView 是 tauri:// 源。
            cors: true,
            pids,
            lan_url,
            error: probe.err(),
            cli_path: hub_cli_path.clone(),
            cli_source: hub_cli_source.map(str::to_string),
        }
    })
    .await
    .unwrap_or_else(|error| HubStatus {
        managed,
        alive: false,
        base_url: None,
        ws_url: None,
        bind_host: host_fallback,
        port,
        allow_lan,
        cors: true,
        pids: Vec::new(),
        lan_url: None,
        error: Some(error),
        cli_path: hub_cli_path_fallback,
        cli_source: hub_cli_source.map(str::to_string),
    });
    Ok(status)
}

/// Hub 的 WebSocket 端点。
///
/// 协议前缀由 packages/shared/src/routes.ts 定义（前端也从同一个常量推导）。
/// 这里跟着改的代价是「两边各改一处」，所以下面的测试会校验两者一致。
const HUB_PATH_PREFIX: &str = "/_agentkit/hub/v2";

fn ws_url(base: &str) -> String {
    format!("{}{HUB_PATH_PREFIX}/ws", base.replacen("http", "ws", 1))
}

#[tauri::command]
pub async fn hub_spawn(state: State<'_, DesktopState>) -> Result<u32, String> {
    let settings = current_settings(&state);
    // 不再要求先勾「由本机托管」：手动点「启动 Hub」本身就是明确意图。
    // 那个开关的意义是「桌面端要不要管这个进程」，不是「准不准手动启动一次」。
    let (cli, _source) = hubctl::resolve_hub_cli(settings.hub_cli_path.as_deref())?;
    let paths = desktophome::resolve();
    desktophome::ensure(&paths)?;
    let log_path = paths.logs_root.join("hub.log");
    let host = if settings.hub_allow_lan {
        // 允许局域网时必须真的绑到所有网卡，否则别的机器连不上。
        if settings.hub_host == "127.0.0.1" || settings.hub_host.is_empty() {
            "0.0.0.0".to_string()
        } else {
            settings.hub_host.clone()
        }
    } else if settings.hub_host.is_empty() {
        "127.0.0.1".to_string()
    } else {
        settings.hub_host.clone()
    };
    let port = settings.hub_port;
    let allow_lan = settings.hub_allow_lan;
    blocking("拉起 Hub", move || {
        // 已经有在跑的就别再拉一个：第二个进程会抢同一个端口。
        if !hubctl::matching_pids(port).is_empty() {
            return Err("Hub 已在运行".into());
        }
        hubctl::spawn(&cli, &log_path, &host, port, allow_lan, true)
    })
    .await?
}

#[tauri::command]
pub async fn hub_stop() -> Result<hubctl::StopReport, String> {
    // 停止要按端口定位进程，所以得知道 Hub 绑在哪个端口（settings.hub_port）。
    let port = blocking("读取 Hub 端口", || crate::settings::load().hub_port).await?;
    blocking("停止 Hub", move || hubctl::terminate(port)).await
}

// ---- 杂项 ----

#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("仅支持 http/https 链接".into());
    }
    let (program, args): (&str, Vec<String>) = if cfg!(target_os = "macos") {
        ("open", vec![url])
    } else if cfg!(windows) {
        (
            "rundll32",
            vec!["url.dll,FileProtocolHandler".to_string(), url],
        )
    } else {
        ("xdg-open", vec![url])
    };
    std::process::Command::new(program)
        .args(args)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("打开链接失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 仓库根目录。CARGO_MANIFEST_DIR 是 packages/desktop/src-tauri，要上溯三层。
    fn workspace_root() -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
            .map(|p| p.to_path_buf())
            .expect("定位仓库根目录")
    }

    fn read_shared(relative: &str) -> String {
        let path = workspace_root().join("packages/shared/src").join(relative);
        std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("读不到 {}：{e}", path.display()))
    }

    /// 从 shared/routes.ts 里取出某个常量声明的右侧表达式（已去分号与空白）。
    fn shared_const(source: &str, name: &str) -> String {
        let prefix = format!("export const {name} =");
        source
            .lines()
            .map(str::trim)
            .find_map(|line| line.strip_prefix(&prefix))
            .map(|rest| rest.trim().trim_end_matches(';').trim().to_string())
            .unwrap_or_else(|| panic!("shared/routes.ts 里找不到 {name}"))
    }

    /// 把 shared/routes.ts 里的模板字符串常量求值成字面量。
    ///
    /// HUB_PATH_PREFIX 写作 `${AGENTKIT_ROOT_PREFIX}/hub/v2`，直接字符串比对会
    /// 拿到表达式本身。这里做一层受限展开：只认 `${IDENT}` 引用另一个字符串常量，
    /// 遇到别的语法就报错，避免测试静悄悄放行。
    fn resolve_shared_const(source: &str, name: &str, depth: usize) -> String {
        assert!(depth < 8, "{name} 的常量引用嵌套过深，可能有环");
        let raw = shared_const(source, name);
        if !raw.starts_with('`') {
            return raw.trim_matches('"').to_string();
        }
        let inner = raw.trim_matches('`');
        let mut out = String::new();
        let mut rest = inner;
        while let Some(start) = rest.find("${") {
            out.push_str(&rest[..start]);
            let tail = &rest[start + 2..];
            let end = tail
                .find('}')
                .unwrap_or_else(|| panic!("{name} 里的模板字符串没有闭合"));
            let referenced = &tail[..end];
            assert!(
                referenced.chars().all(|c| c.is_ascii_uppercase() || c == '_'),
                "{name} 引用了非字面量 {referenced}，测试无法静态求值"
            );
            out.push_str(&resolve_shared_const(source, referenced, depth + 1));
            rest = &tail[end + 1..];
        }
        out.push_str(rest);
        out
    }

    /// Rust 侧的协议前缀是手抄的，shared 才是真源。改了一边必须改另一边。
    #[test]
    fn hub_ws_prefix_matches_the_shared_routes() {
        let routes = read_shared("routes.ts");
        let expected = resolve_shared_const(&routes, "HUB_PATH_PREFIX", 0);
        assert_eq!(HUB_PATH_PREFIX, expected, "Rust 的 HUB_PATH_PREFIX 与 shared 不一致");
    }

    /// 客户端连 Hub 用的也是同一个前缀。这条挂了，前端 baseUrl 拼出来就是错的。
    ///
    /// client 里是 `url.pathname = \`${pathPrefix}/ws\`` 这样两段拼的，不是一整条
    /// 字面量，所以断言「拼接形态」而不是「完整字符串」。
    #[test]
    fn the_client_transport_uses_the_same_ws_prefix() {
        let transport = std::fs::read_to_string(
            workspace_root().join("packages/client/src/client/ws-transport.ts"),
        )
        .expect("读不到 client/ws-transport.ts");
        assert!(
            transport.contains("HUB_PATH_PREFIX"),
            "client 的 WebSocket 传输层不再引用 HUB_PATH_PREFIX，桌面端的前缀可能已对不上"
        );
        assert!(
            transport.contains("${pathPrefix}/ws"),
            "client 的 WebSocket 路径拼接方式变了，桌面端的 {HUB_PATH_PREFIX}/ws 需要跟着核对"
        );
    }

    /// 控制面方法名必须与 client 的 AgentControl 接口对得上。
    /// client 改了方法名而桌面端没跟，症状是「点了没反应」—— 很难查。
    #[test]
    fn control_methods_exist_in_the_client_control_interface() {
        let control = std::fs::read_to_string(
            workspace_root().join("packages/client/src/control.ts"),
        )
        .expect("读不到 client/control.ts");
        for method in [
            "health",
            "status",
            "approve",
            "respondToolApproval",
            "sync",
        ] {
            assert!(
                control.contains(&format!("\"{method}\"")),
                "client/control.ts 里没有方法 {method}，桌面端控制面可能已失效"
            );
        }
    }

    /// agent home 的路径构成也抄自 shared/paths.ts。文件名对不上就是读错文件。
    #[test]
    fn agent_paths_match_the_shared_layout() {
        let paths = read_shared("paths.ts");
        for entry in [
            "config.json",
            "state.db",
            "credentials",
            "plugins",
            "runs",
            "logs",
            "control.sock",
        ] {
            assert!(paths.contains(entry), "shared/paths.ts 里没有 {entry}，桌面端路径布局可能已漂移");
        }
    }

    /// ws_url 只做 http→ws 的替换，路径部分必须原样拼上。
    #[test]
    fn ws_url_rewrites_scheme_and_keeps_the_path() {
        assert_eq!(
            ws_url("http://127.0.0.1:4317"),
            format!("ws://127.0.0.1:4317{HUB_PATH_PREFIX}/ws")
        );
    }
}
