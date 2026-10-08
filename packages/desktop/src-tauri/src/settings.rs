//! UI 偏好设置：只存 Desktop 自己的显示/定位偏好，落在 ~/.allinai/desktop/settings.json。
//! 状态真源永远是 ~/.allinai/agent/（client 包所有），这里不做任何副本。

use crate::desktophome;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    /// allinai-agentkit CLI 路径覆盖；None = 从 PATH 找
    #[serde(default)]
    pub cli_path: Option<String>,
    /// agent home 覆盖；None = ~/.allinai/agent
    #[serde(default)]
    pub agent_home: Option<String>,
    /// 安装页默认展示的 Hub 地址（仅 UI 预填，不写 client config）
    #[serde(default = "default_hub")]
    pub default_hub: String,
    /// 桌面端启动时自动拉起 client 守护。默认开：守护是执行面的地基，
    /// 少一次手动操作。只有想完全手动管守护的人才关掉。
    #[serde(default = "default_true")]
    pub client_autostart: bool,

    // ---- 内嵌 Hub ----
    /// 是否允许桌面端拉起 Hub 进程。默认关闭：Hub 是中心，不该被桌面端擅自拉起来。
    /// 打开后仍需在「配置 → Hub」点「启动 Hub」，这里只解除命令层的硬拦截。
    #[serde(default)]
    pub hub_managed: bool,
    /// Hub CLI 路径覆盖；None = 从 PATH 找 allinai-agentkit-hub
    #[serde(default)]
    pub hub_cli_path: Option<String>,
    /// 托管时的绑定地址。勾了 allow_lan 才是 0.0.0.0，否则 127.0.0.1。
    #[serde(default = "default_hub_host")]
    pub hub_host: String,
    #[serde(default = "default_hub_port")]
    pub hub_port: u16,
    /// 允许局域网内其他机器连这个 Hub。控制台写接口无鉴权，开了就是全网段可写。
    #[serde(default)]
    pub hub_allow_lan: bool,
    /// 连接外部 Hub（局域网里别台机器托管的）。填了就优先用它，不再管本地进程。
    #[serde(default)]
    pub hub_external_url: Option<String>,
}

fn default_hub() -> String {
    "http://127.0.0.1:4317".to_string()
}

fn default_hub_host() -> String {
    "127.0.0.1".to_string()
}

fn default_hub_port() -> u16 {
    4317
}

fn default_true() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            cli_path: None,
            agent_home: None,
            default_hub: default_hub(),
            client_autostart: default_true(),
            hub_managed: false,
            hub_cli_path: None,
            hub_host: default_hub_host(),
            hub_port: default_hub_port(),
            hub_allow_lan: false,
            hub_external_url: None,
        }
    }
}

pub fn settings_file() -> PathBuf {
    desktophome::resolve().settings_file
}

pub fn load() -> Settings {
    let path = settings_file();
    fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub fn save(settings: &Settings) -> Result<(), String> {
    let paths = desktophome::resolve();
    desktophome::ensure(&paths)?;
    let path = paths.settings_file;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建配置目录失败：{e}"))?;
    }
    let text = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    fs::write(&path, text).map_err(|e| format!("写入设置失败：{e}"))
}

/// Tauri 早期版本把设置放在各平台自己的应用配置目录里（macOS 是
/// ~/Library/Application Support/...）。新目录就位后把老文件搬过来，
/// 老文件留着不删 —— 迁移是尽力而为，失败不影响启动。
pub fn migrate_legacy(legacy: Option<PathBuf>) {
    let Some(legacy) = legacy else { return };
    if !legacy.is_file() {
        return;
    }
    let target = settings_file();
    if target.exists() {
        return;
    }
    if let Ok(text) = fs::read_to_string(&legacy) {
        if serde_json::from_str::<Settings>(&text).is_ok() {
            let paths = desktophome::resolve();
            if desktophome::ensure(&paths).is_ok() {
                let _ = fs::write(&target, text);
            }
        }
    }
}
