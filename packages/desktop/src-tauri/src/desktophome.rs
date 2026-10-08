//! ~/.allinai/desktop —— 桌面端自己拥有的用户目录。
//!
//! 与 client 的 `~/.allinai/agent` 平级而不是嵌在里面：那条目录由 client 独占，
//! 桌面端往里写东西会破坏「状态真源只有一个」的边界。桌面端的一切配置、自安装
//! 的运行时、下载缓存都住在自己这个目录里。

use serde::Serialize;
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize)]
pub struct DesktopPaths {
    pub home: PathBuf,
    /// 全部 UI 偏好（CLI 路径、agent home 覆盖、默认 Hub…）。
    pub settings_file: PathBuf,
    /// 运行环境登记表：扫到的 / 手填的 / 自己装的 node 与 python。
    pub runtimes_file: PathBuf,
    /// 自安装运行时的落盘根：`runtimes/<kind>/<version>/`。
    pub runtimes_root: PathBuf,
    /// 下载缓存，装完可清理。
    pub downloads_root: PathBuf,
    /// 桌面端自己的日志（与 client 的 logs/ 分开）。
    pub logs_root: PathBuf,
    /// 解压临时目录，安装结束后清理。
    pub tmp_root: PathBuf,
}

/// 目录覆盖只认环境变量。
///
/// settings.json 本身就住在这个目录里，所以「用配置覆盖目录」会变成先有鸡还是
/// 先有蛋。环境变量覆盖留给开发/测试用（`ALLINAI_DESKTOP_HOME=/tmp/x`）。
pub const OVERRIDE_ENV: &str = "ALLINAI_DESKTOP_HOME";

pub fn resolve() -> DesktopPaths {
    let home = std::env::var_os(OVERRIDE_ENV)
        .map(PathBuf::from)
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| {
            crate::agenthome::home_dir()
                .join(".allinai")
                .join("desktop")
        });
    resolve_at(home)
}

/// 给定根目录展开全部路径。测试直接调它，不用去动进程级的环境变量。
pub fn resolve_at(home: PathBuf) -> DesktopPaths {
    DesktopPaths {
        settings_file: home.join("settings.json"),
        runtimes_file: home.join("runtimes.json"),
        runtimes_root: home.join("runtimes"),
        downloads_root: home.join("downloads"),
        logs_root: home.join("logs"),
        tmp_root: home.join("tmp"),
        home,
    }
}

/// 建好目录骨架。命令里凡是要写文件的先调一次，省得每个写点各判一次。
pub fn ensure(paths: &DesktopPaths) -> Result<(), String> {
    for dir in [
        &paths.home,
        &paths.runtimes_root,
        &paths.downloads_root,
        &paths.logs_root,
        &paths.tmp_root,
    ] {
        std::fs::create_dir_all(dir)
            .map_err(|error| format!("创建目录 {} 失败：{error}", dir.display()))?;
    }
    Ok(())
}
