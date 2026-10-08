//! 守护进程扫描与终止（跨平台，sysinfo）。
//! 匹配口径：命令行同时含 "allinai-agentkit" 与 "daemon"。

use serde::Serialize;
use std::collections::HashSet;
use std::time::{Duration, Instant};
use sysinfo::{Process, ProcessesToUpdate, System};

#[derive(Debug, Clone, Serialize)]
pub struct ProcInfo {
    pub pid: u32,
    pub cmdline: String,
}

/// 匹配口径：命令行里同时出现包名与 daemon 子命令。
/// 桌面端自身（agentkit-client-desktop）不含这两个串，不会误伤自己。
fn is_daemon_process(process: &Process) -> bool {
    let cmdline = process
        .cmd()
        .iter()
        .map(|part| part.to_string_lossy())
        .collect::<Vec<_>>()
        .join(" ");
    cmdline.contains("allinai-agentkit") && cmdline.contains("daemon")
}

fn refresh() -> System {
    let mut system = System::new();
    system.refresh_processes(ProcessesToUpdate::All, true);
    system
}

fn daemon_pids(system: &System) -> HashSet<u32> {
    system
        .processes()
        .iter()
        .filter(|(_, process)| is_daemon_process(process))
        .map(|(pid, _)| pid.as_u32())
        .collect()
}

fn daemon_processes() -> Vec<ProcInfo> {
    let system = refresh();
    system
        .processes()
        .iter()
        .filter(|(_, process)| is_daemon_process(process))
        .map(|(pid, process)| ProcInfo {
            pid: pid.as_u32(),
            cmdline: process
                .cmd()
                .iter()
                .map(|part| part.to_string_lossy())
                .collect::<Vec<_>>()
                .join(" "),
        })
        .collect()
}

pub fn list() -> Vec<ProcInfo> {
    let mut found = daemon_processes();
    found.sort_by_key(|proc| proc.pid);
    found
}

#[derive(Debug, Clone, Serialize)]
pub struct StopReport {
    /// 已确认退出（发信号后复核时进程已消失）。
    pub terminated: Vec<u32>,
    /// 直到复核结束仍在运行。
    pub remaining: Vec<u32>,
}

/// 控制面没有 stop 方法（v0.6.1），只能进程级终止：unix 先 TERM 再复核。
///
/// 语义：terminated = 复核时已消失；remaining = 复核时仍在跑。
/// 两个列表互斥且各自去重 —— 前端据此判断是否需要用户手工介入。
pub fn terminate() -> StopReport {
    let signaled: Vec<u32> = {
        let system = refresh();
        let mut targets = Vec::new();
        for (pid, process) in system.processes() {
            if !is_daemon_process(process) {
                continue;
            }
            #[cfg(unix)]
            let sent = process
                .kill_with(sysinfo::Signal::Term)
                .unwrap_or_else(|| process.kill());
            #[cfg(windows)]
            let sent = process.kill();
            if sent {
                targets.push(pid.as_u32());
            }
        }
        targets
    };

    // 轮询等待退出，最长约 2.5s：比固定 sleep 更准，也避免 UI 等太久。
    let deadline = Instant::now() + Duration::from_millis(2500);
    let mut alive = signaled.clone();
    while !alive.is_empty() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(250));
        let live = daemon_pids(&refresh());
        alive.retain(|pid| live.contains(pid));
    }

    let mut remaining = alive;
    remaining.sort_unstable();
    remaining.dedup();

    let mut terminated: Vec<u32> = signaled
        .into_iter()
        .filter(|pid| !remaining.contains(pid))
        .collect();
    terminated.sort_unstable();
    terminated.dedup();

    StopReport {
        terminated,
        remaining,
    }
}
