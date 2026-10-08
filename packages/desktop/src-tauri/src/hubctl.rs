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
pub fn terminate() -> StopReport {
    let mut terminated = Vec::new();
    let mut system = sysinfo::System::new();
    system.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    for (pid, process) in system.processes() {
        let cmdline = process
            .cmd()
            .iter()
            .map(|part| part.to_string_lossy())
            .collect::<Vec<_>>()
            .join(" ");
        if !is_hub_web(&cmdline) {
            continue;
        }
        #[cfg(unix)]
        let ok = process
            .kill_with(sysinfo::Signal::Term)
            .unwrap_or_else(|| process.kill());
        #[cfg(windows)]
        let ok = process.kill();
        if ok {
            terminated.push(pid.as_u32());
        }
    }
    std::thread::sleep(std::time::Duration::from_millis(600));
    let mut remaining = Vec::new();
    if !terminated.is_empty() {
        let mut system = sysinfo::System::new();
        system.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
        for pid in &terminated {
            let alive = system.processes().iter().any(|(candidate, process)| {
                candidate.as_u32() == *pid
                    && {
                        let cmdline = process
                            .cmd()
                            .iter()
                            .map(|part| part.to_string_lossy())
                            .collect::<Vec<_>>()
                            .join(" ");
                        is_hub_web(&cmdline)
                    }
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
}
