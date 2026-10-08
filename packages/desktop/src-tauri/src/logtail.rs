//! 日志尾随：字节偏移轮询，新行以 `log:data` 事件上屏。
//! 轮询而非 fs.watch：跨平台行为一致，且对轮转/截断天然免疫（size < offset 时重置）。

use serde_json::json;
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

pub struct TailHandle {
    stop: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

pub type TailRegistry = Mutex<HashMap<String, TailHandle>>;

const POLL_INTERVAL: Duration = Duration::from_millis(500);
const MAX_INITIAL_BYTES: u64 = 64 * 1024;
const MAX_CHUNK_BYTES: u64 = 256 * 1024;

/// 置停止标志，回收放到独立线程。
///
/// 轮询线程的睡眠周期就是 join 的最坏耗时；在持有 registry 锁时 join 会把
/// 调用方（命令线程）一起卡住，窗口表现为切日志 tab 时明显顿一下。
fn shutdown(handle: TailHandle) {
    handle.stop.store(true, Ordering::SeqCst);
    if let Some(join) = handle.join {
        std::thread::spawn(move || {
            let _ = join.join();
        });
    }
}

pub fn start(app: &AppHandle, registry: &TailRegistry, tag: &str, path: PathBuf) {
    // 先摘出旧句柄，出锁后再收尾，避免持锁等待。
    let previous = registry.lock().unwrap().remove(tag);
    if let Some(handle) = previous {
        shutdown(handle);
    }
    let stop = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&stop);
    let app_handle = app.clone();
    let tag_owned = tag.to_string();
    let join = std::thread::spawn(move || run(app_handle, &tag_owned, path, thread_stop));
    registry.lock().unwrap().insert(
        tag.to_string(),
        TailHandle {
            stop,
            join: Some(join),
        },
    );
}

pub fn stop(registry: &TailRegistry, tag: &str) {
    let previous = registry.lock().unwrap().remove(tag);
    if let Some(handle) = previous {
        shutdown(handle);
    }
}

pub fn stop_all(registry: &TailRegistry) {
    let entries: Vec<(String, TailHandle)> = registry.lock().unwrap().drain().collect();
    for (_, handle) in entries {
        shutdown(handle);
    }
}

fn run(app: AppHandle, tag: &str, path: PathBuf, stop: Arc<AtomicBool>) {
    // 首次只回看末尾 64KB，避免大文件把前端刷爆。
    let mut offset: u64 = fs::metadata(&path)
        .map(|meta| meta.len().saturating_sub(MAX_INITIAL_BYTES))
        .unwrap_or(0);
    while !stop.load(Ordering::SeqCst) {
        let Ok(meta) = fs::metadata(&path) else {
            std::thread::sleep(POLL_INTERVAL);
            continue;
        };
        let len = meta.len();
        if len < offset {
            offset = 0; // 文件被截断/轮转，从头重读
        }
        if len > offset {
            match read_chunk(&path, offset, (len - offset).min(MAX_CHUNK_BYTES)) {
                Ok((text, consumed)) => {
                    let lines: Vec<&str> = text
                        .split('\n')
                        .map(|line| line.trim_end_matches('\r'))
                        .filter(|line| !line.is_empty())
                        .collect();
                    if !lines.is_empty() {
                        let _ = app.emit("log:data", json!({ "tag": tag, "lines": lines }));
                    }
                    offset += consumed;
                }
                Err(_) => {
                    std::thread::sleep(POLL_INTERVAL);
                    continue;
                }
            }
        }
        std::thread::sleep(POLL_INTERVAL);
    }
}

/// 读完一行完整边界（最后一个 \n），返回 (文本, 消费字节数)。
fn read_chunk(path: &Path, offset: u64, budget: u64) -> std::io::Result<(String, u64)> {
    let mut file = fs::File::open(path)?;
    file.seek(SeekFrom::Start(offset))?;
    let mut buf = vec![0u8; budget as usize];
    let read = file.read(&mut buf)?;
    buf.truncate(read);
    let consumed = match buf.iter().rposition(|b| *b == b'\n') {
        Some(idx) => idx + 1,
        None => read, // 无换行也消费（超长行兜底）
    };
    buf.truncate(consumed);
    Ok((String::from_utf8_lossy(&buf).into_owned(), consumed as u64))
}
