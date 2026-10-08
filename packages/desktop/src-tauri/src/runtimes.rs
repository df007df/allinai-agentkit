//! 运行环境（node / python）的抽象与登记表。
//!
//! 抽象分成两层，新增一种运行时只需要加一个 `RuntimeDriver` 实现：
//!
//! ```text
//! RuntimeDriver  —— 一种运行时的全部「约定」：叫什么、可执行文件叫啥、
//!   │               怎么问版本号、常见装在哪、去哪下载、装到哪
//!   └─ NodeDriver / PythonDriver
//!
//! RuntimeCatalog —— 一张登记表（runtimes.json）：机器上有哪些环境、当前用哪个。
//!                   扫描、手填、自安装三条来源都落成同一种 RuntimeEntry。
//! ```
//!
//! 桌面端只做登记与选择：不接管系统的 node/python，也不改写 client 的配置。

use crate::desktophome::DesktopPaths;
use crate::net;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const CATALOG_VERSION: u32 = 1;

/// 环境来源：决定了能不能卸载、以及展示时给什么标签。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuntimeSource {
    /// 从 PATH 或常见安装位置扫出来的。
    Found,
    /// 桌面端自己下载安装的（住在 runtimes/ 下，可以卸载）。
    Managed,
    /// 用户手填路径登记的。
    Custom,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeEntry {
    /// 稳定 id：`managed` 是 `node@22.18.0`，其余是 `node:<path 摘要>`。
    pub id: String,
    pub kind: String,
    /// 展示名，例如 `Node.js 22.18.0`。
    pub label: String,
    pub version: Option<String>,
    /// 可执行文件绝对路径。
    pub executable: String,
    pub source: RuntimeSource,
    /// 上次探测时这个路径还能跑。
    pub valid: bool,
    /// 探测失败的原因（路径失效、权限不够…）。
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeProbe {
    pub valid: bool,
    pub version: Option<String>,
    pub raw: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RuntimeCatalog {
    #[serde(default = "catalog_version")]
    pub version: u32,
    /// kind -> 当前选用的 entry id。
    #[serde(default)]
    pub active: HashMap<String, String>,
    #[serde(default)]
    pub entries: Vec<RuntimeEntry>,
}

fn catalog_version() -> u32 {
    CATALOG_VERSION
}

// ---------------------------------------------------------------- 驱动抽象

/// 一种运行时的全部约定。加新运行时 = 实现这一个 trait + 在 `drivers()` 里登记。
pub trait RuntimeDriver: Send + Sync {
    /// 稳定标识：`node` / `python`。
    fn kind(&self) -> &'static str;
    fn label(&self) -> &'static str;

    /// 可执行文件候选名（Windows 会自动补 .exe）。按优先级排。
    fn exe_names(&self) -> &'static [&'static str];

    /// 问版本号的旗标，两个运行时都是 `--version`。
    fn version_flag(&self) -> &'static str;

    /// 从 `--version` 的输出里抠出版本号。
    fn parse_version(&self, raw: &str) -> Option<String>;

    /// 常见安装位置，支持 `~` 与一级 `*`（见 `expand`）。
    fn scan_dirs(&self) -> Vec<String>;

    /// 自安装落点：`runtimes/<kind>/<version>/`。
    fn managed_dir(&self, version: &str, paths: &DesktopPaths) -> PathBuf;

    /// 自安装目录里的可执行文件相对路径。
    fn managed_exe(&self) -> &'static str;

    /// 可安装版本清单（会联网）。
    fn available_versions(&self) -> Result<Vec<String>, String>;

    /// 某个版本的下载地址（会联网）。
    fn download_url(&self, version: &str) -> Result<String, String>;

    /// 下载下来的归档文件名（落在 downloads/ 下）。
    fn archive_name(&self, version: &str) -> String;
}

pub fn drivers() -> Vec<&'static dyn RuntimeDriver> {
    vec![&NodeDriver, &PythonDriver]
}

pub fn driver(kind: &str) -> Option<&'static dyn RuntimeDriver> {
    drivers().into_iter().find(|item| item.kind() == kind)
}

// ---------------------------------------------------------------- 平台

fn host_os() -> &'static str {
    std::env::consts::OS
}

fn host_arch() -> &'static str {
    std::env::consts::ARCH
}

/// node 官方包的平台后缀与归档格式。
fn node_target() -> Result<(&'static str, &'static str), String> {
    let target = match (host_os(), host_arch()) {
        ("macos", "aarch64") => ("darwin-arm64", "tar.gz"),
        ("macos", "x86_64") => ("darwin-x64", "tar.gz"),
        ("linux", "x86_64") => ("linux-x64", "tar.gz"),
        ("linux", "aarch64") => ("linux-arm64", "tar.gz"),
        ("windows", "x86_64") => ("win-x64", "zip"),
        other => return Err(format!("暂不支持的 node 平台：{other:?}")),
    };
    Ok(target)
}

/// python-build-standalone 资产名里的 host triple。
fn python_triple() -> Result<&'static str, String> {
    let triple = match (host_os(), host_arch()) {
        ("macos", "aarch64") => "aarch64-apple-darwin",
        ("macos", "x86_64") => "x86_64-apple-darwin",
        ("linux", "x86_64") => "x86_64-unknown-linux-gnu",
        ("linux", "aarch64") => "aarch64-unknown-linux-gnu",
        ("windows", "x86_64") => "x86_64-pc-windows-msvc",
        other => return Err(format!("暂不支持的 python 平台：{other:?}")),
    };
    Ok(triple)
}

// ---------------------------------------------------------------- Node

pub struct NodeDriver;

impl RuntimeDriver for NodeDriver {
    fn kind(&self) -> &'static str {
        "node"
    }

    fn label(&self) -> &'static str {
        "Node.js"
    }

    fn exe_names(&self) -> &'static [&'static str] {
        &["node"]
    }

    fn version_flag(&self) -> &'static str {
        "--version"
    }

    fn parse_version(&self, raw: &str) -> Option<String> {
        let trimmed = raw.trim();
        let version = trimmed.strip_prefix('v').unwrap_or(trimmed);
        if version.chars().next()?.is_ascii_digit() {
            Some(version.to_string())
        } else {
            None
        }
    }

    fn scan_dirs(&self) -> Vec<String> {
        let mut dirs = vec![
            "/usr/local/bin".to_string(),
            "/usr/bin".to_string(),
            "/opt/local/bin".to_string(),
            "~/.local/bin".to_string(),
        ];
        if host_os() == "macos" {
            dirs.push("/opt/homebrew/bin".to_string());
            dirs.push("/opt/homebrew/opt/node@*/bin".to_string());
            dirs.push("~/.nvm/versions/node/*/bin".to_string());
            dirs.push("~/.volta/tools/image/node/*/bin".to_string());
        }
        if host_os() == "linux" {
            dirs.push("~/.nvm/versions/node/*/bin".to_string());
            dirs.push("~/.volta/tools/image/node/*/bin".to_string());
            dirs.push("/opt/node*/bin".to_string());
        }
        if host_os() == "windows" {
            dirs.push("C:\\Program Files\\nodejs".to_string());
            dirs.push("C:\\Program Files (x86)\\nodejs".to_string());
            dirs.push("~\\AppData\\Roaming\\nvm\\*".to_string());
        }
        dirs
    }

    fn managed_dir(&self, version: &str, paths: &DesktopPaths) -> PathBuf {
        paths.runtimes_root.join("node").join(version)
    }

    fn managed_exe(&self) -> &'static str {
        if cfg!(windows) {
            "node.exe"
        } else {
            "bin/node"
        }
    }

    fn available_versions(&self) -> Result<Vec<String>, String> {
        let index = cached_json("node-index", "https://nodejs.org/dist/index.json")?;
        let items = index
            .as_array()
            .ok_or("nodejs.org/dist/index.json 不是数组")?;
        let mut versions = Vec::new();
        // index.json 按时间倒序，只要 LTS 线。
        for item in items {
            let version = item.get("version").and_then(Value::as_str).unwrap_or("");
            if !version.starts_with('v') {
                continue;
            }
            let is_lts = matches!(item.get("lts"), Some(Value::String(_)));
            if !is_lts {
                continue;
            }
            versions.push(version.to_string());
            if versions.len() >= 12 {
                break;
            }
        }
        Ok(versions)
    }

    fn download_url(&self, version: &str) -> Result<String, String> {
        let (target, _) = node_target()?;
        Ok(format!(
            "https://nodejs.org/dist/{version}/node-{version}-{target}.tar.gz"
        ))
    }

    fn archive_name(&self, version: &str) -> String {
        let (target, extension) = node_target().unwrap_or(("unknown", "tar.gz"));
        format!("node-{version}-{target}.{extension}")
    }
}

// ---------------------------------------------------------------- Python

pub struct PythonDriver;

impl RuntimeDriver for PythonDriver {
    fn kind(&self) -> &'static str {
        "python"
    }

    fn label(&self) -> &'static str {
        "Python"
    }

    fn exe_names(&self) -> &'static [&'static str] {
        if cfg!(windows) {
            &["python.exe"]
        } else {
            &["python3", "python"]
        }
    }

    fn version_flag(&self) -> &'static str {
        "--version"
    }

    fn parse_version(&self, raw: &str) -> Option<String> {
        // "Python 3.12.7"
        raw.split_whitespace()
            .nth(1)
            .filter(|token| token.chars().next().is_some_and(|c| c.is_ascii_digit()))
            .map(str::to_string)
    }

    fn scan_dirs(&self) -> Vec<String> {
        let mut dirs = vec![
            "/usr/bin".to_string(),
            "/usr/local/bin".to_string(),
            "~/.local/bin".to_string(),
        ];
        if host_os() == "macos" {
            dirs.push("/opt/homebrew/bin".to_string());
            dirs.push("/opt/homebrew/opt/python@*/bin".to_string());
            dirs.push("/Library/Frameworks/Python.framework/Versions/*/bin".to_string());
            dirs.push("~/.pyenv/versions/*/bin".to_string());
            dirs.push("/opt/miniconda3/bin".to_string());
            dirs.push("~/miniconda3/bin".to_string());
            dirs.push("~/anaconda3/bin".to_string());
        }
        if host_os() == "linux" {
            dirs.push("~/.pyenv/versions/*/bin".to_string());
            dirs.push("/opt/conda/bin".to_string());
            dirs.push("~/miniconda3/bin".to_string());
            dirs.push("~/anaconda3/bin".to_string());
        }
        if host_os() == "windows" {
            dirs.push("C:\\Python*".to_string());
            dirs.push("~\\AppData\\Local\\Programs\\Python\\Python*".to_string());
            dirs.push("C:\\Program Files\\Python*".to_string());
            dirs.push("~\\anaconda3".to_string());
            dirs.push("~\\miniconda3".to_string());
        }
        dirs
    }

    fn managed_dir(&self, version: &str, paths: &DesktopPaths) -> PathBuf {
        paths.runtimes_root.join("python").join(version)
    }

    fn managed_exe(&self) -> &'static str {
        if cfg!(windows) {
            "python.exe"
        } else {
            "bin/python3"
        }
    }

    /// 版本清单从 GitHub 上 python-build-standalone 的 release 资产名里解析。
    fn available_versions(&self) -> Result<Vec<String>, String> {
        let triple = python_triple()?;
        let release = python_release()?;
        let mut versions = Vec::new();
        for asset in release_assets(&release) {
            let name = asset.get("name").and_then(Value::as_str).unwrap_or("");
            if !name.ends_with("install_only.tar.gz") || !name.contains(triple) {
                continue;
            }
            if let Some(version) = standalone_version(name) {
                if !versions.contains(&version) {
                    versions.push(version);
                }
            }
        }
        versions.sort_by(|left, right| compare_versions(right, left));
        Ok(versions.into_iter().take(12).collect())
    }

    fn download_url(&self, version: &str) -> Result<String, String> {
        let triple = python_triple()?;
        let release = python_release()?;
        for asset in release_assets(&release) {
            let name = asset.get("name").and_then(Value::as_str).unwrap_or("");
            if !name.ends_with("install_only.tar.gz") || !name.contains(triple) {
                continue;
            }
            if standalone_version(name).as_deref() == Some(version) {
                return asset
                    .get("browser_download_url")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .ok_or_else(|| "release 资产缺少下载地址".to_string());
            }
        }
        Err(format!("没有找到 {version} 对应的 {triple} 构建"))
    }

    fn archive_name(&self, version: &str) -> String {
        format!("python-{version}-install_only.tar.gz")
    }
}

const PYTHON_RELEASE_URL: &str =
    "https://api.github.com/repos/astral-sh/python-build-standalone/releases/latest";

fn python_release() -> Result<Value, String> {
    cached_json("python-release", PYTHON_RELEASE_URL)
}

fn release_assets(release: &Value) -> Vec<&Value> {
    release
        .get("assets")
        .and_then(Value::as_array)
        .map(|items| items.iter().collect())
        .unwrap_or_default()
}

/// `cpython-3.13.0+20241007-aarch64-apple-darwin-install_only.tar.gz` -> `3.13.0`
fn standalone_version(asset_name: &str) -> Option<String> {
    let rest = asset_name.strip_prefix("cpython-")?;
    let version = rest.split('+').next()?;
    if version.chars().next()?.is_ascii_digit() {
        Some(version.to_string())
    } else {
        None
    }
}

fn compare_versions(left: &str, right: &str) -> std::cmp::Ordering {
    let left: Vec<u64> = left
        .split('.')
        .map(|part| part.parse::<u64>().unwrap_or(0))
        .collect();
    let right: Vec<u64> = right
        .split('.')
        .map(|part| part.parse::<u64>().unwrap_or(0))
        .collect();
    left.cmp(&right)
}

/// 版本清单之类的小 JSON 缓存几分钟：页面一开就打一次外网不合适。
fn cached_json(key: &'static str, url: &str) -> Result<Value, String> {
    type Cache = Mutex<HashMap<&'static str, (Instant, Value)>>;
    static CACHE: OnceLock<Cache> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let ttl = Duration::from_secs(300);
    {
        let guard = cache.lock().unwrap();
        if let Some((at, value)) = guard.get(key) {
            if at.elapsed() < ttl {
                return Ok(value.clone());
            }
        }
    }
    let value = net::fetch_json(url)?;
    cache.lock().unwrap().insert(key, (Instant::now(), value.clone()));
    Ok(value)
}

// ---------------------------------------------------------------- 探测与扫描

/// 跑一次 `<exe> --version`。这是唯一的可信来源：路径存在不代表能跑。
pub fn probe(driver: &dyn RuntimeDriver, executable: &Path) -> RuntimeProbe {
    let output = std::process::Command::new(executable)
        .arg(driver.version_flag())
        .output();
    match output {
        Ok(result) => {
            let raw = if result.status.success() {
                String::from_utf8_lossy(&result.stdout).into_owned()
            } else {
                String::from_utf8_lossy(&result.stderr).into_owned()
            };
            let version = driver.parse_version(&raw);
            RuntimeProbe {
                valid: result.status.success() && version.is_some(),
                version,
                error: if result.status.success() {
                    None
                } else {
                    Some(raw.trim().to_string())
                },
                raw: raw.trim().to_string(),
            }
        }
        Err(error) => RuntimeProbe {
            valid: false,
            version: None,
            raw: String::new(),
            error: Some(format!("无法执行：{error}")),
        },
    }
}

/// 展开 `~` 与一级 `*`。`*` 只匹配一层目录名，够用了（nvm / pyenv 都是一层）。
fn expand(pattern: &str) -> Vec<PathBuf> {
    let home = crate::agenthome::home_dir();
    let pattern = if let Some(rest) = pattern.strip_prefix("~/") {
        home.join(rest).to_string_lossy().into_owned()
    } else {
        pattern.to_string()
    };
    let Some(position) = pattern.find('*') else {
        return vec![PathBuf::from(pattern)];
    };
    let prefix = &pattern[..position];
    let suffix = &pattern[position + 1..];

    // `dir/*` 是「dir 下所有条目」；`dir/no*e` 是「名字形状对得上的条目」。
    // 少了这个区分，`~/.nvm/versions/node/*/bin` 会去匹配 `versions/` 下叫 node 的
    // 兄弟目录，一条都命中不了。
    let dir_glob = prefix.ends_with('/') || prefix.ends_with('\\');
    let (parent, stem) = if dir_glob {
        (
            PathBuf::from(prefix.trim_end_matches(['/', '\\'])),
            String::new(),
        )
    } else {
        let path = Path::new(prefix);
        (
            path.parent()
                .filter(|path| !path.as_os_str().is_empty())
                .map(Path::to_path_buf)
                .unwrap_or_else(|| PathBuf::from(".")),
            path.file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
        )
    };

    // `*` 只覆盖一个路径段：紧跟在 `*` 后面、第一个分隔符之前的那截是名字的匹配
    // 条件（`node@*/bin` 里是空），之后的部分原样接回（`versions/*/bin` 里的 bin）。
    let (name_suffix, tail): (&str, Vec<&str>) = match suffix.find(['/', '\\']) {
        Some(index) => (
            &suffix[..index],
            suffix[index + 1..]
                .split(['/', '\\'])
                .filter(|part| !part.is_empty())
                .collect(),
        ),
        None => (suffix, Vec::new()),
    };

    let Ok(entries) = std::fs::read_dir(&parent) else {
        return Vec::new();
    };
    let mut found: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            name.starts_with(&stem)
                && name.ends_with(name_suffix)
                && name.len() >= stem.len() + name_suffix.len()
        })
        .map(|entry| {
            let mut path = entry.path();
            for part in &tail {
                path = path.join(part);
            }
            path
        })
        .collect();
    found.sort();
    found
}

/// 扫一遍本机：PATH + 常见安装位置 + 桌面端自装的。
pub fn scan(paths: &DesktopPaths, driver: &dyn RuntimeDriver) -> Vec<RuntimeEntry> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|value| std::env::split_paths(&value).collect())
        .unwrap_or_default();
    for pattern in driver.scan_dirs() {
        dirs.extend(expand(&pattern));
    }
    // 自管目录：runtimes/<kind>/*/
    dirs.extend(expand(
        &paths
            .runtimes_root
            .join(driver.kind())
            .join("*")
            .to_string_lossy(),
    ));

    let mut seen: HashMap<String, RuntimeEntry> = HashMap::new();
    for dir in dirs {
        for name in driver.exe_names() {
            let candidate = dir.join(exe_name(name));
            if !candidate.is_file() {
                continue;
            }
            let entry = entry_from(driver, &candidate, RuntimeSource::Found);
            if !entry.valid {
                continue;
            }
            // 同一个可执行文件可能被多个目录命中（PATH 里有软链），按真实路径去重。
            let key = std::fs::canonicalize(&candidate)
                .map(|path| path.to_string_lossy().into_owned())
                .unwrap_or_else(|_| entry.executable.clone());
            seen.entry(key).or_insert(entry);
        }
    }
    let mut entries: Vec<RuntimeEntry> = seen.into_values().collect();
    entries.sort_by(|left, right| {
        right
            .version
            .as_deref()
            .unwrap_or("")
            .cmp(left.version.as_deref().unwrap_or(""))
    });
    entries
}

fn exe_name(name: &str) -> String {
    if cfg!(windows) && !name.ends_with(".exe") {
        format!("{name}.exe")
    } else {
        name.to_string()
    }
}

/// 路径的短摘要做 id：路径本身太长且可能含非 UTF-8 字节。
fn entry_id(driver: &dyn RuntimeDriver, executable: &Path) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(executable.to_string_lossy().as_bytes());
    let hex: String = digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect();
    format!("{}:{}", driver.kind(), hex)
}

fn entry_from(
    driver: &dyn RuntimeDriver,
    executable: &Path,
    source: RuntimeSource,
) -> RuntimeEntry {
    let result = probe(driver, executable);
    let version = result.version.clone();
    // 自装的按「种类@版本」做 id，天然稳定；其余按路径摘要。
    let id = if source == RuntimeSource::Managed {
        match &version {
            Some(version) => format!("{}@{}", driver.kind(), version),
            None => entry_id(driver, executable),
        }
    } else {
        entry_id(driver, executable)
    };
    RuntimeEntry {
        id,
        kind: driver.kind().to_string(),
        label: match &version {
            Some(version) => format!("{} {version}", driver.label()),
            None => driver.label().to_string(),
        },
        version,
        executable: executable.to_string_lossy().into_owned(),
        source,
        valid: result.valid,
        error: result.error,
    }
}

/// 登记一个手填路径。校验不过就拒绝——登记表里不留跑不起来的东西。
pub fn register_custom(
    driver: &dyn RuntimeDriver,
    executable: &Path,
) -> Result<RuntimeEntry, String> {
    if !executable.is_file() {
        return Err(format!("路径不存在：{}", executable.display()));
    }
    let entry = entry_from(driver, executable, RuntimeSource::Custom);
    if !entry.valid {
        return Err(entry
            .error
            .clone()
            .unwrap_or_else(|| "执行 --version 失败".to_string()));
    }
    Ok(entry)
}

/// 自安装完成后的登记条目。
pub fn entry_for_managed(driver: &dyn RuntimeDriver, dir: &Path) -> Result<RuntimeEntry, String> {
    let executable = dir.join(driver.managed_exe());
    if !executable.is_file() {
        return Err(format!(
            "安装结果里没有可执行文件：{}",
            executable.display()
        ));
    }
    let entry = entry_from(driver, &executable, RuntimeSource::Managed);
    if !entry.valid {
        return Err(entry
            .error
            .clone()
            .unwrap_or_else(|| "安装后的环境自检失败".to_string()));
    }
    Ok(entry)
}

/// 重新探测所有条目：文件被删了、版本升级了都能反映出来。
pub fn refresh(catalog: &mut RuntimeCatalog) {
    for entry in catalog.entries.iter_mut() {
        let Some(driver) = driver(&entry.kind) else {
            continue;
        };
        let result = probe(driver, Path::new(&entry.executable));
        entry.valid = result.valid;
        entry.version = result.version.clone();
        entry.label = match &result.version {
            Some(version) => format!("{} {version}", driver.label()),
            None => driver.label().to_string(),
        };
        entry.error = result.error;
    }
    // 当前选用失效时清掉，避免 UI 一直指向一个跑不起来的环境。
    for (kind, id) in catalog.active.clone() {
        let alive = catalog
            .entries
            .iter()
            .any(|entry| entry.id == id && entry.valid);
        if !alive {
            catalog.active.remove(&kind);
        }
    }
}

// ---------------------------------------------------------------- 持久化

pub fn load_catalog() -> RuntimeCatalog {
    let path = crate::desktophome::resolve().runtimes_file;
    let catalog: RuntimeCatalog = std::fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    catalog
}

pub fn save_catalog(catalog: &RuntimeCatalog) -> Result<(), String> {
    let paths = crate::desktophome::resolve();
    crate::desktophome::ensure(&paths)?;
    let text = serde_json::to_string_pretty(catalog).map_err(|error| error.to_string())?;
    std::fs::write(&paths.runtimes_file, text)
        .map_err(|error| format!("写入运行环境登记表失败：{error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktophome;

    #[test]
    fn node_version_strips_the_v_prefix() {
        assert_eq!(NodeDriver.parse_version("v22.18.0"), Some("22.18.0".into()));
        assert_eq!(NodeDriver.parse_version("not-a-version"), None);
    }

    #[test]
    fn python_version_reads_the_second_token() {
        assert_eq!(PythonDriver.parse_version("Python 3.12.7"), Some("3.12.7".into()));
        assert_eq!(PythonDriver.parse_version("garbage"), None);
    }

    #[test]
    fn standalone_asset_names_carry_the_version() {
        assert_eq!(
            standalone_version("cpython-3.13.0+20241007-aarch64-apple-darwin-install_only.tar.gz"),
            Some("3.13.0".into())
        );
        // 版本号拿不出来的资产名直接跳过（形如 cpython-<非版本号>+...）。
        assert_eq!(standalone_version("cpython-unknown+20241007-x86_64-apple-darwin-install_only.tar.gz"), None);
    }

    #[test]
    fn versions_sort_newest_first() {
        let mut versions = vec!["3.11.9".to_string(), "3.13.0".to_string(), "3.9.20".to_string()];
        versions.sort_by(|left, right| compare_versions(right, left));
        assert_eq!(versions, vec!["3.13.0", "3.11.9", "3.9.20"]);
    }

    #[test]
    fn wildcards_expand_one_directory_level() {
        let home = crate::agenthome::home_dir();
        // 没有通配符就原样返回。
        assert_eq!(expand("~/"), vec![home.clone()]);
        // `dir/*` = dir 下所有条目。
        assert!(expand(&home.join("*").to_string_lossy()).len() > 1);
    }

    /// nvm / pyenv 的目录是 `<root>/<version>/bin` 这种两段结构，缺了哪一段都扫不到。
    #[test]
    fn wildcards_carry_the_trailing_path_segment() {
        let root = std::env::temp_dir().join(format!("agentkit-expand-{}", std::process::id()));
        let versions = root.join("versions");
        let bin = versions.join("22.18.0").join("bin");
        std::fs::create_dir_all(&bin).expect("建目录");

        let found = expand(&versions.join("*").join("bin").to_string_lossy());
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(found, vec![bin], "通配展开应当带上 * 之后的 /bin");
    }

    /// 前缀里带通配符时（`opt/node@*/bin`）用的是「名字形状」匹配。
    #[test]
    fn wildcards_match_a_name_prefix() {
        let root = std::env::temp_dir().join(format!("agentkit-glob2-{}", std::process::id()));
        let bin = root.join("node@22").join("bin");
        std::fs::create_dir_all(&bin).expect("建目录");
        std::fs::create_dir_all(root.join("other").join("bin")).expect("建目录");

        let found = expand(&root.join("node@*").join("bin").to_string_lossy());
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(found, vec![bin], "只该命中 node@ 开头的目录");
    }

    #[test]
    fn desktop_home_honours_the_env_override() {
        let original = std::env::var_os(desktophome::OVERRIDE_ENV);
        std::env::set_var(desktophome::OVERRIDE_ENV, "/tmp/agentkit-desktop-test");
        let paths = desktophome::resolve();
        std::env::remove_var(desktophome::OVERRIDE_ENV);
        assert_eq!(paths.home, std::path::PathBuf::from("/tmp/agentkit-desktop-test"));
        assert!(paths.settings_file.starts_with(&paths.home));
        assert!(paths.runtimes_file.starts_with(&paths.home));
        assert!(paths.runtimes_root.starts_with(&paths.home));
        if let Some(value) = original {
            std::env::set_var(desktophome::OVERRIDE_ENV, value);
        }
    }

    /// 造一个「已安装」的 python：目录结构对了 + --version 能跑，就该被登记成
    /// managed，id 用 种类@版本。下载解压之外的整条链路都在这一个用例里。
    #[test]
    fn managed_entry_is_detected_from_its_layout() {
        let root = std::env::temp_dir().join(format!("agentkit-runtime-test-{}", std::process::id()));
        let paths = desktophome::resolve_at(root.clone());
        desktophome::ensure(&paths).expect("建目录");

        let dir = PythonDriver.managed_dir("9.9.9", &paths);
        std::fs::create_dir_all(dir.join("bin")).expect("建 bin");
        let script = dir.join("bin").join("python3");
        std::fs::write(&script, "#!/bin/sh\necho \"Python 9.9.9\"\n").expect("写脚本");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).expect("加执行位");
        }

        let entry = entry_for_managed(&PythonDriver, &dir).expect("应当识别为可用环境");
        assert_eq!(entry.version.as_deref(), Some("9.9.9"));
        assert_eq!(entry.id, "python@9.9.9");
        assert_eq!(entry.source, RuntimeSource::Managed);
        assert!(entry.valid);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 目录里没有可执行文件时不该硬登记 —— 否则 UI 会指向一个跑不起来的环境。
    #[test]
    fn managed_entry_rejects_a_directory_without_the_executable() {
        let root = std::env::temp_dir().join(format!("agentkit-runtime-empty-{}", std::process::id()));
        let paths = desktophome::resolve_at(root.clone());
        let dir = NodeDriver.managed_dir("1.2.3", &paths);
        std::fs::create_dir_all(&dir).expect("建目录");
        let result = entry_for_managed(&NodeDriver, &dir);
        assert!(result.is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn refresh_marks_vanished_entries_invalid_and_clears_active() {
        let mut catalog = RuntimeCatalog {
            version: CATALOG_VERSION,
            active: HashMap::from([("python".to_string(), "python@0.0.1".to_string())]),
            entries: vec![RuntimeEntry {
                id: "python@0.0.1".to_string(),
                kind: "python".to_string(),
                label: "Python 0.0.1".to_string(),
                version: Some("0.0.1".to_string()),
                executable: "/nonexistent/python3".to_string(),
                source: RuntimeSource::Managed,
                valid: true,
                error: None,
            }],
        };
        refresh(&mut catalog);
        assert!(!catalog.entries[0].valid);
        assert!(catalog.active.get("python").is_none());
    }
}
