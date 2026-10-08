//! 极薄的取数/下载/解压层：直接调系统自带的 curl 与 tar。
//!
//! 为什么不为下载引入 ureq/reqwest：那会拖进一整套 HTTP + TLS 依赖栈，只为
//! 「下载一个运行时」这种低频动作不划算。curl 在 macOS/Linux 自带、Windows 10+
//! 也自带；tar 在三个平台都有（Windows 是 bsdtar，顺带能解 node 的 .zip）。
//! 走子进程还有个附加好处：下载进度能接上现有的事件流直接上屏。

use std::path::{Path, PathBuf};
use std::process::Command;

fn tar_program() -> &'static str {
    if cfg!(windows) {
        "tar.exe"
    } else {
        "tar"
    }
}

/// Windows 兜底：老机器上可能没有 curl，用 PowerShell 的 Invoke-WebRequest。
fn powershell_download(url: &str, dest: &Path) -> Result<(), String> {
    let script = format!(
        "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -Uri '{}' -OutFile '{}'",
        url.replace('\'', "''"),
        dest.display().to_string().replace('\'', "''")
    );
    let output = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output()
        .map_err(|error| format!("无法启动 powershell：{error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

/// curl 的下载参数。安装流程自己 spawn 子进程（要能中途 kill），只共用参数。
pub fn curl_download_args(url: &str, dest: &Path) -> Vec<String> {
    vec![
        "-fsSL".to_string(),
        "--retry".to_string(),
        "2".to_string(),
        "--connect-timeout".to_string(),
        "15".to_string(),
        "-o".to_string(),
        dest.display().to_string(),
        url.to_string(),
    ]
}

/// curl 可执行文件名（Windows 上是 curl.exe）。
pub fn curl_program() -> &'static str {
    if cfg!(windows) {
        "curl.exe"
    } else {
        "curl"
    }
}

/// 取回一段文本（版本清单用）。
pub fn fetch_text(url: &str) -> Result<String, String> {
    let program = curl_program();
    let output = Command::new(program)
        .args(["-fsSL", "--connect-timeout", "15", "--max-time", "30", url])
        .output();
    let text = match output {
        Ok(result) if result.status.success() => String::from_utf8_lossy(&result.stdout).into_owned(),
        Ok(result) => {
            return Err(format!(
                "请求 {} 失败：{}",
                url,
                String::from_utf8_lossy(&result.stderr).trim()
            ))
        }
        Err(error) if cfg!(windows) && error.kind() == std::io::ErrorKind::NotFound => {
            // 落到临时文件再读回来，PowerShell 直接输出编码不好控。
            let temp = std::env::temp_dir().join(format!("agentkit-fetch-{}.tmp", std::process::id()));
            powershell_download(url, &temp)?;
            let text = std::fs::read_to_string(&temp)
                .map_err(|error| format!("读取下载内容失败：{error}"))?;
            let _ = std::fs::remove_file(&temp);
            text
        }
        Err(error) => return Err(format!("无法启动 {program}：{error}")),
    };
    Ok(text)
}

pub fn fetch_json(url: &str) -> Result<serde_json::Value, String> {
    let text = fetch_text(url)?;
    serde_json::from_str(&text).map_err(|error| format!("解析 {url} 返回内容失败：{error}"))
}

/// 解开归档到目标目录，剥掉最外层那一级（node 与 python 的包都是单根目录）。
pub fn extract(archive: &Path, dest: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dest)
        .map_err(|error| format!("创建解压目录失败：{error}"))?;
    let program = tar_program();
    let output = Command::new(program)
        .args([
            "-xf",
            &archive.display().to_string(),
            "-C",
            &dest.display().to_string(),
            "--strip-components",
            "1",
        ])
        .output()
        .map_err(|error| format!("无法启动 {program}：{error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(format!(
            "解压 {} 失败：{}",
            archive.display(),
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

/// 把目录整体挪过去（同盘 rename 失败时退化为逐项复制）。
pub fn move_dir(from: &Path, to: &Path) -> Result<(), String> {
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("创建目标目录失败：{error}"))?;
    }
    if to.exists() {
        let _ = std::fs::remove_dir_all(to);
    }
    match std::fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(_) => copy_dir(from, to),
    }
}

fn copy_dir(from: &Path, to: &Path) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|error| format!("创建目录失败：{error}"))?;
    for entry in std::fs::read_dir(from)
        .map_err(|error| format!("读取 {} 失败：{error}", from.display()))?
    {
        let entry = entry.map_err(|error| format!("遍历目录失败：{error}"))?;
        let target: PathBuf = to.join(entry.file_name());
        let metadata = entry
            .metadata()
            .map_err(|error| format!("读取文件信息失败：{error}"))?;
        if metadata.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), &target)
                .map_err(|error| format!("复制 {} 失败：{error}", entry.path().display()))?;
            copy_executable_bit(&entry.path(), &target);
        }
    }
    Ok(())
}

#[cfg(unix)]
fn copy_executable_bit(from: &Path, to: &Path) {
    use std::os::unix::fs::PermissionsExt;
    if let (Ok(source), Ok(target)) = (from.metadata(), to.metadata()) {
        let mode = source.permissions().mode();
        let mut permissions = target.permissions();
        permissions.set_mode(mode);
        let _ = std::fs::set_permissions(to, permissions);
    }
}

#[cfg(not(unix))]
fn copy_executable_bit(_from: &Path, _to: &Path) {}
