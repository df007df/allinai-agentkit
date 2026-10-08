//! ~/.allinai/agent 路径体系与只读状态读取。
//! 路径规则与 packages/shared/src/paths.ts 保持一致（含 Windows 命名管道端点推导）。

use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use std::time::SystemTime;

#[derive(Debug, Clone)]
pub struct AgentPaths {
    pub home: PathBuf,
    pub config_file: PathBuf,
    pub credentials_root: PathBuf,
    /// 与 shared/paths.ts 模型对齐；桌面端暂未读（保留给后续 runs/插件视图）。
    #[allow(dead_code)]
    pub state_db: PathBuf,
    #[allow(dead_code)]
    pub plugins_root: PathBuf,
    pub runs_root: PathBuf,
    pub logs_root: PathBuf,
    pub control_socket: PathBuf,
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn resolve(agent_home_override: Option<&str>) -> AgentPaths {
    let home = match agent_home_override {
        Some(value) if !value.trim().is_empty() => PathBuf::from(value.trim()),
        _ => home_dir().join(".allinai").join("agent"),
    };
    AgentPaths {
        config_file: home.join("config.json"),
        state_db: home.join("state.db"),
        credentials_root: home.join("credentials"),
        plugins_root: home.join("plugins"),
        runs_root: home.join("runs"),
        logs_root: home.join("logs"),
        control_socket: home.join("control.sock"),
        home,
    }
}

/// 控制端点：unix 用 socket 文件；Windows 用 sha256(home)[:24] 推导的命名管道。
pub fn control_endpoint(paths: &AgentPaths) -> String {
    #[cfg(windows)]
    {
        use sha2::{Digest, Sha256};
        let id = Sha256::digest(paths.home.to_string_lossy().as_bytes());
        let hex: String = id.iter().map(|b| format!("{b:02x}")).collect();
        format!(r"\\.\pipe\allinai-agentkit-{}", &hex[..24])
    }
    #[cfg(not(windows))]
    {
        paths.control_socket.to_string_lossy().into_owned()
    }
}

/// config.json 的只读视图（展示用；写入一律走 client CLI 的 init/login）。
#[derive(Debug, Clone, Serialize)]
pub struct ClientConfigView {
    pub hub_base_url: String,
    pub client_id: String,
    pub name: Option<String>,
    pub max_concurrent_runs: Option<u64>,
    pub require_run_approval: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw: Option<Value>,
}

pub fn read_config(paths: &AgentPaths) -> Option<ClientConfigView> {
    let text = fs::read_to_string(&paths.config_file).ok()?;
    let value: Value = serde_json::from_str(&text).ok()?;
    Some(ClientConfigView {
        hub_base_url: value
            .get("hubBaseUrl")?
            .as_str()?
            .to_string(),
        client_id: value
            .get("clientId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        name: value
            .get("name")
            .and_then(Value::as_str)
            .map(str::to_string),
        max_concurrent_runs: value.get("maxConcurrentRuns").and_then(Value::as_u64),
        require_run_approval: value
            .get("policy")
            .and_then(|p| p.get("requireRunApproval"))
            .and_then(Value::as_bool),
        raw: Some(value),
    })
}

/// 是否已配对（credentials/ 里有东西就算；精确状态以 hub 侧为准）。
pub fn paired(paths: &AgentPaths) -> bool {
    fs::read_dir(&paths.credentials_root)
        .map(|entries| entries.filter_map(Result::ok).count() > 0)
        .unwrap_or(false)
}

#[derive(Debug, Clone, Serialize)]
pub struct RunEntry {
    pub id: String,
    pub mtime: Option<String>,
}

pub fn runs_entries(paths: &AgentPaths, limit: usize) -> Vec<RunEntry> {
    let mut entries: Vec<(String, Option<SystemTime>)> = fs::read_dir(&paths.runs_root)
        .map(|dir| {
            dir.filter_map(Result::ok)
                .map(|entry| {
                    let mtime = entry
                        .metadata()
                        .ok()
                        .and_then(|meta| meta.modified().ok());
                    (entry.file_name().to_string_lossy().into_owned(), mtime)
                })
                .collect()
        })
        .unwrap_or_default();
    entries.sort_by_key(|(_, mtime)| std::cmp::Reverse(*mtime));
    entries
        .into_iter()
        .take(limit)
        .map(|(id, mtime)| RunEntry {
            id,
            mtime: mtime.map(|t| {
                humantime(t).unwrap_or_else(|| "unknown".to_string())
            }),
        })
        .collect()
}

/// 轻量时间格式化：ISO 8601 UTC，避免引入 chrono。
fn humantime(t: SystemTime) -> Option<String> {
    let secs = t.duration_since(SystemTime::UNIX_EPOCH).ok()?.as_secs();
    let days = secs / 86400;
    let rem = secs % 86400;
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    // 1970-01-01 起的civil日期换算（Howard Hinnant 算法）
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    Some(format!("{year:04}-{month:02}-{d:02}T{h:02}:{m:02}:{s:02}Z"))
}
