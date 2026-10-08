//! client 控制面协议客户端：Unix socket / Windows 命名管道上的单行 JSON。
//! 协议与 packages/client/src/control.ts 的 sendControlRequest 完全对齐：
//!   请求 {"id","method",...参数}\n → 响应 {"id","ok","result"}\n

use serde_json::{json, Map, Value};
use std::io::{BufRead, BufReader, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

static SEQ: AtomicU64 = AtomicU64::new(0);

fn next_id() -> String {
    let ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{ms}-{seq}")
}

fn request(
    endpoint: &str,
    method: &str,
    extra: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let id = next_id();
    let mut payload = Map::new();
    payload.insert("id".into(), Value::String(id.clone()));
    payload.insert("method".into(), Value::String(method.to_string()));
    if let Value::Object(fields) = extra {
        for (key, value) in fields {
            payload.insert(key, value);
        }
    }
    let line = serde_json::to_string(&Value::Object(payload)).map_err(|e| e.to_string())?;
    let response_line = transport(endpoint, &format!("{line}\n"), timeout)?;
    let response: Value =
        serde_json::from_str(response_line.trim_end()).map_err(|e| format!("控制面响应解析失败：{e}"))?;
    if response.get("id").and_then(Value::as_str) != Some(id.as_str()) {
        return Err("控制面响应 id 不匹配".into());
    }
    match response.get("ok").and_then(Value::as_bool) {
        Some(true) => Ok(response.get("result").cloned().unwrap_or(Value::Null)),
        _ => Err(
            response
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("控制面请求失败")
                .to_string(),
        ),
    }
}

#[cfg(unix)]
fn transport(endpoint: &str, line: &str, timeout: Duration) -> Result<String, String> {
    use std::os::unix::net::UnixStream;
    let mut stream = UnixStream::connect(endpoint)
        .map_err(|e| format!("连接控制面失败（守护可能未运行）：{e}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    stream
        .write_all(line.as_bytes())
        .map_err(|e| format!("控制面写入失败：{e}"))?;
    let mut reader = BufReader::new(stream);
    let mut out = String::new();
    reader
        .read_line(&mut out)
        .map_err(|e| format!("控制面读取失败：{e}"))?;
    if out.is_empty() {
        return Err("控制面无响应（守护可能正在退出）".into());
    }
    Ok(out)
}

#[cfg(windows)]
fn transport(endpoint: &str, line: &str, _timeout: Duration) -> Result<String, String> {
    let pipe = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(endpoint)
        .map_err(|e| format!("连接控制面失败（守护可能未运行）：{e}"))?;
    let mut writer = pipe.try_clone().map_err(|e| e.to_string())?;
    writer
        .write_all(line.as_bytes())
        .map_err(|e| format!("控制面写入失败：{e}"))?;
    let mut reader = BufReader::new(pipe);
    let mut out = String::new();
    reader
        .read_line(&mut out)
        .map_err(|e| format!("控制面读取失败：{e}"))?;
    if out.is_empty() {
        return Err("控制面无响应（守护可能正在退出）".into());
    }
    Ok(out)
}

// -- 语义化方法（与 AgentControl 接口一一对应） --

pub fn health(endpoint: &str) -> Result<Value, String> {
    request(endpoint, "health", json!({}), Duration::from_secs(3))
}

pub fn status(endpoint: &str) -> Result<Value, String> {
    request(endpoint, "status", json!({}), Duration::from_secs(3))
}

pub fn approve(endpoint: &str, execution_id: &str) -> Result<(), String> {
    request(
        endpoint,
        "approve",
        json!({ "executionId": execution_id }),
        Duration::from_secs(5),
    )
    .map(|_| ())
}

pub fn respond_tool_approval(
    endpoint: &str,
    execution_id: &str,
    request_id: &str,
    decision: &str,
    reason: Option<&str>,
) -> Result<(), String> {
    let mut extra = json!({
        "executionId": execution_id,
        "requestId": request_id,
        "decision": decision,
    });
    if let Some(reason) = reason {
        extra["reason"] = Value::String(reason.to_string());
    }
    request(endpoint, "respondToolApproval", extra, Duration::from_secs(5)).map(|_| ())
}

pub fn sync(endpoint: &str) -> Result<(), String> {
    request(endpoint, "sync", json!({}), Duration::from_secs(15)).map(|_| ())
}
