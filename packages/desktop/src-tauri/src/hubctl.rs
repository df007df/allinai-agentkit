//! 内嵌 Hub 的生命周期：定位 `allinai-agentkit-hub`、分离拉起 `web`、进程级停止、状态探测。
//!
//! 复用 client 守护那一套口径（CLI 定位 → 分离进程 → 进程扫描终止），只是子命令不同。
//! Hub 是 Node 进程，探活用 curl 打控制台的 snapshot 接口而不是控制面 socket。

use crate::net;
use serde::Serialize;
use std::path::Path;
use std::process::{Command, Stdio};

/// 匹配口径：命令行里有 hub 的可执行名，且有一个 `web` 这个**词**。
/// 用词匹配而不是子串，否则 `webui` 这类别的子命令会被误杀。
/// 与 procs.rs（守护）分开，避免两边的启停互相误杀。
///
/// **前提**：`cmdline` 读得到时才有意义。macOS 上 sysinfo 的 `cmd()` 对别的进程
/// 返回空数组，所以真实判定走 `pids_listening_on`（见 `matching_pids`）。
/// 这个函数只在 cmdline 可读的平台/权限下起作用。
fn is_hub_web(cmdline: &str) -> bool {
    if !cmdline.contains("allinai-agentkit-hub") {
        return false;
    }
    cmdline
        .split_whitespace()
        .any(|part| part == "web" || part.ends_with("/web") || part.ends_with("\\web"))
}

#[derive(Debug, Clone, Serialize)]
pub struct HubProcess {
    pub pid: u32,
    pub cmdline: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct HubStatus {
    /// 桌面上是否开启了「由本机托管 Hub」。
    pub managed: bool,
    /// 控制面是否真的在应答（curl 探到了 snapshot）。
    pub alive: bool,
    /// 可直接给 console-ui 用的基址；未就绪为 null。
    pub base_url: Option<String>,
    pub ws_url: Option<String>,
    pub bind_host: String,
    pub port: u16,
    pub allow_lan: bool,
    pub cors: bool,
    pub pids: Vec<HubProcess>,
    /// LAN 模式下给用户看的地址（http://<本机内网 IP>:port）。
    pub lan_url: Option<String>,
    pub error: Option<String>,
    /// 找到的 Hub CLI 路径；找不到为 null。排查「启动 Hub 失败」的第一现场。
    pub cli_path: Option<String>,
    /// CLI 来源：settings / path / dev。UI 靠它说明「你跑的是哪一份」。
    pub cli_source: Option<String>,
}

/// 定位 hub CLI。与 client 共用同一套查找口径（settings → PATH → 开发期仓库兜底）。
///
/// 返回 (路径, 来源)：来源给 UI 报「你跑的是哪一份」，路径给 spawn 用。
/// 之前这里只查 PATH，和 client 不一致 —— client 认 settings 覆盖而 hub 不认。
pub fn resolve_hub_cli(cli_override: Option<&str>) -> Result<(String, &'static str), String> {
    crate::clientctl::resolve_named_cli(HUB_CLI, cli_override).ok_or_else(|| {
        format!("未找到 {HUB_CLI}：请先安装 Hub，或在「配置 → Hub」里指定路径")
    })
}

/// Hub CLI 的可执行名。开发期兜底按这个名字去仓库根 `bin/` 找。
pub const HUB_CLI: &str = "allinai-agentkit-hub";

pub fn list() -> Vec<HubProcess> {
    let mut system = sysinfo::System::new();
    system.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let mut found: Vec<HubProcess> = system
        .processes()
        .iter()
        .filter_map(|(pid, process)| {
            let cmdline = process
                .cmd()
                .iter()
                .map(|part| part.to_string_lossy())
                .collect::<Vec<_>>()
                .join(" ");
            is_hub_web(&cmdline).then_some(HubProcess {
                pid: pid.as_u32(),
                cmdline,
            })
        })
        .collect();
    found.sort_by_key(|item| item.pid);
    found
}

/// 该监听端口的 pid 是否确实是 Hub。
///
/// 端口只说明「有个进程在听」，不说明它是 Hub —— 所以用可读到的进程信息交叉验证。
/// 调用方已确认 argv 读得到（见 `argv_visible`），这里读不到就保守判false，
/// 避免误杀无关进程。
fn pid_is_hub(pid: u32) -> bool {
    let mut system = sysinfo::System::new();
    system.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[sysinfo::Pid::from_u32(pid)]), true);
    system
        .processes()
        .values()
        .next()
        .map(|process| {
            let cmdline = process
                .cmd()
                .iter()
                .map(|part| part.to_string_lossy())
                .collect::<Vec<_>>()
                .join(" ");
            is_hub_web(&cmdline) || cmdline.contains("allinai-agentkit-hub")
        })
        .unwrap_or(false)
}

/// 找出本机的 Hub 进程，跨平台可靠。
///
/// 优先用监听端口定位：这是唯一不依赖进程 argv 的信号，而 argv 在 macOS 上读不到
/// 别的进程（`cmd()` 返回空）。argv 匹配作为补充保留 —— 有些平台（如 Linux /
/// 同一用户下的进程）读得到，此时可以排除「恰好有别的进程占了这个端口」。
pub fn matching_pids(port: u16) -> Vec<u32> {
    let mut pids = net::pids_listening_on(port);
    if pids.is_empty() {
        // 端口工具不可用或没有匹配 → 退回 argv 口径（Linux 等可用场景）。
        return list().into_iter().map(|item| item.pid).collect();
    }
    // 端口上这些进程的 argv 读得到时交叉验证一遍；读不到就信端口。
    if argv_visible(&pids) {
        pids.retain(|pid| pid_is_hub(*pid));
    }
    pids.sort_unstable();
    pids.dedup();
    pids
}

/// 这些进程的 argv 是否读得到。读得到才做交叉验证（否则 pid_is_hub 会全判 false）。
fn argv_visible(pids: &[u32]) -> bool {
    let mut system = sysinfo::System::new();
    system.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    pids.iter().any(|pid| {
        system
            .processes()
            .iter()
            .any(|(candidate, process)| candidate.as_u32() == *pid && !process.cmd().is_empty())
    })
}

/// 分离拉起 `hub web`。stdout/stderr 落 desktop 自己的日志目录。
pub fn spawn(
    cli: &str,
    log_path: &Path,
    host: &str,
    port: u16,
    allow_lan: bool,
    cors: bool,
) -> Result<u32, String> {
    if let Some(parent) = log_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建日志目录失败：{e}"))?;
    }
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
        .map_err(|e| format!("打开 Hub 日志失败：{e}"))?;

    let mut command = Command::new(cli);
    command
        .arg("web")
        .arg("--host")
        .arg(host)
        .arg("--port")
        .arg(port.to_string())
        .stdin(Stdio::null())
        .stdout(log.try_clone().map_err(|e| e.to_string())?)
        .stderr(log);
    // 桌面端自己的 WebView 是 tauri:// 源，不开 CORS 连 SSE 都会被浏览器拦掉。
    if cors {
        command.arg("--cors");
    }
    // 控制台写接口无鉴权：只有宿主显式勾了「允许局域网」才解除回环门禁。
    if allow_lan {
        command.arg("--allow-lan");
    }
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
        .map_err(|e| format!("拉起 Hub 失败：{e}"))?;
    Ok(child.id())
}

#[derive(Debug, Clone, Serialize)]
pub struct StopReport {
    pub terminated: Vec<u32>,
    pub remaining: Vec<u32>,
}

/// 进程级终止：控制面没有 stop 方法（与 client 守护同款理由）。
///
/// `port` 是 Hub 的监听端口，用来定位进程 —— 见 `matching_pids` 为什么不用 argv。
pub fn terminate(port: u16) -> StopReport {
    let targets = matching_pids(port);
    let mut terminated = Vec::new();
    let mut system = sysinfo::System::new();
    system.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    for pid in &targets {
        let Some(process) = system
            .processes()
            .iter()
            .find(|(candidate, _)| candidate.as_u32() == *pid)
            .map(|(_, process)| process)
        else {
            // 扫描与终止之间进程已经退出：算终止成功。
            terminated.push(*pid);
            continue;
        };
        #[cfg(unix)]
        let ok = process
            .kill_with(sysinfo::Signal::Term)
            .unwrap_or_else(|| process.kill());
        #[cfg(windows)]
        let ok = process.kill();
        if ok {
            terminated.push(*pid);
        }
    }
    std::thread::sleep(std::time::Duration::from_millis(600));
    let mut remaining = Vec::new();
    if !terminated.is_empty() {
        let mut system = sysinfo::System::new();
        system.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
        for pid in &terminated {
            let alive = system.processes().iter().any(|(candidate, _)| {
                candidate.as_u32() == *pid
            });
            if alive {
                remaining.push(*pid);
            }
        }
    }
    remaining.sort_unstable();
    remaining.dedup();
    StopReport {
        terminated,
        remaining,
    }
}

/// 探活：打一次 console snapshot。控制台没起来时返回 Err，错误文本直接给人看。
pub fn probe(base_url: &str) -> Result<serde_json::Value, String> {
    net::fetch_json(&format!("{base_url}/_agentkit/console/snapshot"))
}

/// 局域网模式下的本机地址：给别的机器填 hub 地址用。
pub fn lan_address() -> Option<String> {
    // 连一个外部地址只为问内核「出流量会走哪个网卡」，UDP connect 不发包。
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("8.8.8.8:80").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    if ip.is_loopback() || ip.is_unspecified() {
        return None;
    }
    Some(ip.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_hub_web_processes_match() {
        assert!(is_hub_web("node /x/node_modules/.bin/allinai-agentkit-hub web --port 4317"));
        assert!(is_hub_web("/usr/local/bin/allinai-agentkit-hub web"));
        // 光有 hub 可执行名不够：可能是别的子命令，也可能是 client 守护。
        assert!(!is_hub_web("allinai-agentkit-hub"));
        assert!(!is_hub_web("allinai-agentkit daemon"));
        assert!(!is_hub_web("allinai-agentkit-hub webui"));
    }

    /// 回归：macOS 上 sysinfo 读不到别的进程 argv（`cmd()` 返回空），
    /// 所以停止功能不能只靠命令行匹配，否则会误报「本来就没在跑」。
    ///
    /// 这条测试真的起一个监听进程：用一个临时 TcpListener 占住随机端口，
    /// 断言 `matching_pids` 能把它认出来 —— 也就是不依赖 argv 的那条路径可用。
    #[test]
    fn matching_pids_finds_a_listener_without_reading_argv() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        // 必须保持 listener 存活，否则端口马上就不存在了。
        let found = matching_pids(port);
        let own = std::process::id();
        assert!(
            found.contains(&own),
            "监听 {port} 的进程（pid {own}）应当被匹配到，实际匹配到 {found:?} —— \
             若这里为空，说明 pids_listening_on 退化了，停止功能在 macOS 上又会失灵"
        );
    }

    /// 端口上没有监听者时不该凭空报出进程。
    #[test]
    fn matching_pids_is_empty_when_nothing_listens() {
        // 先占住端口再放掉，确保这个端口刚被释放、不该有监听者。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        drop(listener);
        assert!(
            matching_pids(port).is_empty(),
            "没有进程监听的端口不该匹配出 pid"
        );
    }
}
