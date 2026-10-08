//! 运行时的下载安装：curl 取包 → tar 解包 → 自检 → 落位 → 登记。
//!
//! 整个过程跑在一条后台线程上，用 `runtime:log` / `runtime:done` 两个事件把
//! 阶段进度推给前端。每一步都是独立的子进程（curl / tar），取消标志在两处生效：
//! 步与步之间直接跳过，步内则 kill 掉正在跑的那个子进程。

use crate::desktophome::DesktopPaths;
use crate::net;
use crate::runtimes::{self, RuntimeCatalog, RuntimeDriver};
use serde_json::json;
use std::collections::HashMap;
use std::io::Read;
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

/// 一个安装任务的句柄：取消标志 + 当前正在跑的子进程。
pub struct InstallHandle {
    cancelled: Arc<AtomicBool>,
    child: Arc<Mutex<Option<Child>>>,
}

pub type InstallRegistry = Arc<Mutex<HashMap<String, InstallHandle>>>;

pub fn op_id(kind: &str, version: &str) -> String {
    format!("runtime-install-{kind}-{version}")
}

fn cancelled(handle: &InstallHandle) -> bool {
    handle.cancelled.load(Ordering::SeqCst)
}

/// 跑一步外部命令。取消时 kill 掉它并返回 Err。
fn step(handle: &InstallHandle, program: &str, args: &[String]) -> Result<Output, String> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let child = command
        .spawn()
        .map_err(|error| format!("无法启动 {program}：{error}"))?;
    *handle.child.lock().unwrap() = Some(child);
    let result = wait_for(handle);
    *handle.child.lock().unwrap() = None;
    result
}

fn wait_for(handle: &InstallHandle) -> Result<Output, String> {
    loop {
        {
            let mut guard = handle.child.lock().unwrap();
            let child = guard.as_mut().ok_or_else(|| "任务已结束".to_string())?;
            if cancelled(handle) {
                let _ = child.kill();
            }
            if let Some(status) = child
                .try_wait()
                .map_err(|error| format!("等待子进程失败：{error}"))?
            {
                let mut stdout = String::new();
                let mut stderr = String::new();
                if let Some(mut pipe) = child.stdout.take() {
                    let _ = pipe.read_to_string(&mut stdout);
                }
                if let Some(mut pipe) = child.stderr.take() {
                    let _ = pipe.read_to_string(&mut stderr);
                }
                return Ok(Output {
                    status,
                    stdout: stdout.into_bytes(),
                    stderr: stderr.into_bytes(),
                });
            }
        }
        std::thread::sleep(Duration::from_millis(120));
    }
}

/// 发起一次安装。返回 op id，前端拿它取消或订阅事件。
pub fn install(
    app: &AppHandle,
    registry: &InstallRegistry,
    paths: DesktopPaths,
    catalog: Arc<Mutex<RuntimeCatalog>>,
    driver: &'static dyn RuntimeDriver,
    version: String,
) -> Result<String, String> {
    let op = op_id(driver.kind(), &version);
    let cancelled = Arc::new(AtomicBool::new(false));
    // 同一个「种类+版本」重复点安装：先把上一轮取消掉。
    let previous = registry.lock().unwrap().insert(
        op.clone(),
        InstallHandle {
            cancelled: Arc::clone(&cancelled),
            child: Arc::new(Mutex::new(None)),
        },
    );
    if let Some(previous) = previous {
        previous.cancelled.store(true, Ordering::SeqCst);
        if let Some(mut child) = previous.child.lock().unwrap().take() {
            let _ = child.kill();
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
    }
    let app_handle = app.clone();
    let registry_for_thread = Arc::clone(registry);
    let op_for_thread = op.clone();
    let kind = driver.kind().to_string();
    std::thread::spawn(move || {
        run(
            &app_handle,
            &registry_for_thread,
            &op_for_thread,
            &paths,
            &catalog,
            driver,
            &version,
        );
        registry_for_thread.lock().unwrap().remove(&op_for_thread);
        let _ = kind;
    });
    Ok(op)
}

pub fn cancel(registry: &InstallRegistry, op: &str) -> bool {
    let handle = {
        let guard = registry.lock().unwrap();
        match guard.get(op) {
            Some(handle) => (
                Arc::clone(&handle.cancelled),
                Arc::clone(&handle.child),
            ),
            None => return false,
        }
    };
    handle.0.store(true, Ordering::SeqCst);
    if let Some(mut child) = handle.1.lock().unwrap().take() {
        let _ = child.kill();
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
    true
}

fn log(app: &AppHandle, op: &str, kind: &str, version: &str, line: &str) {
    let _ = app.emit(
        "runtime:log",
        json!({ "op": op, "kind": kind, "version": version, "line": line }),
    );
}

fn finish(
    app: &AppHandle,
    op: &str,
    kind: &str,
    version: &str,
    ok: bool,
    error: Option<String>,
) {
    let _ = app.emit(
        "runtime:done",
        json!({ "op": op, "kind": kind, "version": version, "ok": ok, "error": error }),
    );
}

#[allow(clippy::too_many_arguments)]
fn run(
    app: &AppHandle,
    registry: &InstallRegistry,
    op: &str,
    paths: &DesktopPaths,
    catalog: &Arc<Mutex<RuntimeCatalog>>,
    driver: &dyn RuntimeDriver,
    version: &str,
) {
    let kind = driver.kind();
    // 把句柄的两半拿出来，后面按步查取消/杀进程。
    let (flag, child_slot) = {
        let guard = registry.lock().unwrap();
        let Some(handle) = guard.get(op) else {
            return;
        };
        (Arc::clone(&handle.cancelled), Arc::clone(&handle.child))
    };
    let handle = InstallHandle {
        cancelled: flag,
        child: child_slot,
    };

    let target = driver.managed_dir(version, paths);
    log(app, op, kind, version, &format!("目标目录 {}", target.display()));

    // 已经装过且还能跑：直接登记，不再下一遍。
    if let Ok(entry) = runtimes::entry_for_managed(driver, &target) {
        log(app, op, kind, version, "该版本已安装，直接登记");
        commit(catalog, entry);
        finish(app, op, kind, version, true, None);
        return;
    }

    let url = match driver.download_url(version) {
        Ok(url) => url,
        Err(error) => {
            log(app, op, kind, version, &format!("解析下载地址失败：{error}"));
            finish(app, op, kind, version, false, Some(error));
            return;
        }
    };

    if let Err(error) = crate::desktophome::ensure(paths) {
        finish(app, op, kind, version, false, Some(error));
        return;
    }

    let archive = paths.downloads_root.join(driver.archive_name(version));
    if archive.is_file() {
        log(
            app,
            op,
            kind,
            version,
            &format!("复用已下载的归档 {}", archive.display()),
        );
    } else {
        log(app, op, kind, version, &format!("下载 {url}"));
        let program = net::curl_program();
        let args = net::curl_download_args(&url, &archive);
        match step(&handle, program, &args) {
            Ok(output) if output.status.success() => {
                log(app, op, kind, version, "下载完成");
            }
            Ok(output) => {
                let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let message = if cancelled(&handle) {
                    "已取消".to_string()
                } else {
                    format!("下载失败：{detail}")
                };
                log(app, op, kind, version, &message);
                finish(app, op, kind, version, false, Some(message));
                return;
            }
            Err(error) => {
                let message = if cancelled(&handle) {
                    "已取消".to_string()
                } else {
                    error
                };
                finish(app, op, kind, version, false, Some(message));
                return;
            }
        }
    }

    if cancelled(&handle) {
        finish(app, op, kind, version, false, Some("已取消".to_string()));
        return;
    }

    // 解压到 tmp 下的独立子目录，成功后再整体挪过去：避免半包污染正式目录。
    let staging = paths.tmp_root.join(format!("{kind}-{version}"));
    let _ = std::fs::remove_dir_all(&staging);
    log(app, op, kind, version, &format!("解压到 {}", staging.display()));
    if let Err(error) = net::extract(&archive, &staging) {
        let _ = std::fs::remove_dir_all(&staging);
        finish(app, op, kind, version, false, Some(error));
        return;
    }

    if cancelled(&handle) {
        let _ = std::fs::remove_dir_all(&staging);
        finish(app, op, kind, version, false, Some("已取消".to_string()));
        return;
    }

    // 先在暂存目录自检一遍：包不对就别往正式目录里放。
    match runtimes::entry_for_managed(driver, &staging) {
        Ok(entry) => log(
            app,
            op,
            kind,
            version,
            &format!("解压结果自检通过：{}", entry.label),
        ),
        Err(error) => {
            let _ = std::fs::remove_dir_all(&staging);
            finish(app, op, kind, version, false, Some(error));
            return;
        }
    }
    log(app, op, kind, version, &format!("落位到 {}", target.display()));
    if let Err(error) = net::move_dir(&staging, &target) {
        let _ = std::fs::remove_dir_all(&staging);
        finish(app, op, kind, version, false, Some(error));
        return;
    }
    let _ = std::fs::remove_dir_all(&staging);

    // 落位后重新自检：路径变了，动态库/软链的解析结果可能不一样。
    let entry = match runtimes::entry_for_managed(driver, &target) {
        Ok(entry) => entry,
        Err(error) => {
            finish(app, op, kind, version, false, Some(error));
            return;
        }
    };
    log(app, op, kind, version, &format!("就绪：{}", entry.label));
    commit(catalog, entry);
    finish(app, op, kind, version, true, None);
}

fn commit(catalog: &Arc<Mutex<RuntimeCatalog>>, entry: runtimes::RuntimeEntry) {
    let mut guard = catalog.lock().unwrap();
    let id = entry.id.clone();
    let kind = entry.kind.clone();
    guard.entries.retain(|item| item.id != id);
    guard.entries.push(entry);
    guard.active.insert(kind, id);
    runtimes::refresh(&mut guard);
    if let Err(error) = runtimes::save_catalog(&guard) {
        eprintln!("保存运行环境登记表失败：{error}");
    }
}
