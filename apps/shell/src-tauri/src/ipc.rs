//! JSON-RPC client for the daemon's unix socket: one line per frame, the same protocol as
//! `packages/harness/src/ipc/client.ts`. The webview never gets a socket; it gets `call` and the event stream.
use crate::allowlist::is_allowed;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

/// What the webview sees when a call fails. Daemon errors keep their JSON-RPC code and `data.code`.
#[derive(Debug, Serialize, PartialEq)]
pub struct IpcFailure {
    pub code: String,
    pub message: String,
}

impl IpcFailure {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

pub async fn call(socket: &Path, method: &str, params: Value) -> Result<Value, IpcFailure> {
    if !is_allowed(method) {
        return Err(IpcFailure::new(
            "E_METHOD_NOT_ALLOWED",
            format!("method {method} is not forwarded"),
        ));
    }
    let stream = UnixStream::connect(socket)
        .await
        .map_err(|_| IpcFailure::new("E_DAEMON_UNAVAILABLE", "the daemon is not reachable"))?;
    let (read, mut write) = stream.into_split();
    let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    write
        .write_all(format!("{request}\n").as_bytes())
        .await
        .map_err(|_| IpcFailure::new("E_DAEMON_UNAVAILABLE", "the daemon closed the connection"))?;
    let mut lines = BufReader::new(read).lines();
    let line = lines
        .next_line()
        .await
        .map_err(|_| IpcFailure::new("E_DAEMON_UNAVAILABLE", "the daemon closed the connection"))?
        .ok_or_else(|| {
            IpcFailure::new("E_DAEMON_UNAVAILABLE", "the daemon closed the connection")
        })?;
    let response: Value = serde_json::from_str(&line)
        .map_err(|_| IpcFailure::new("E_PROTOCOL", "the daemon sent a malformed frame"))?;
    if let Some(error) = response.get("error") {
        let code = error
            .pointer("/data/code")
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| error.get("code").map(|c| c.to_string()))
            .unwrap_or_else(|| "E_RPC".to_string());
        let message = error
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("daemon error");
        return Err(IpcFailure::new(&code, message));
    }
    Ok(response.get("result").cloned().unwrap_or(Value::Null))
}

/// One subscription: returns when the connection ends or the callback says stop. Only `event` frames
/// reach `on_event`; the daemon's event payloads are already capped and secret-free (T-020).
pub async fn stream_events_once(
    socket: &Path,
    on_event: &mut (dyn FnMut(Value) + Send),
) -> Result<(), IpcFailure> {
    let stream = UnixStream::connect(socket)
        .await
        .map_err(|_| IpcFailure::new("E_DAEMON_UNAVAILABLE", "the daemon is not reachable"))?;
    let (read, mut write) = stream.into_split();
    write
        .write_all(
            format!(
                "{}\n",
                json!({ "jsonrpc": "2.0", "id": 1, "method": "subscribe" })
            )
            .as_bytes(),
        )
        .await
        .map_err(|_| IpcFailure::new("E_DAEMON_UNAVAILABLE", "the daemon closed the connection"))?;
    let mut lines = BufReader::new(read).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(frame) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if frame.get("method").and_then(Value::as_str) == Some("event") {
            if let Some(params) = frame.get("params") {
                on_event(params.clone());
            }
        }
    }
    Ok(())
}

/// Reconnects forever (the daemon restarts under the supervisor). The delay is fixed and short because
/// a missing socket is the normal state while the daemon starts.
pub async fn stream_events(
    socket: std::path::PathBuf,
    mut on_event: impl FnMut(Value) + Send + 'static,
) {
    loop {
        let _ = stream_events_once(&socket, &mut on_event).await;
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// A notification body for events that need the user while the window is hidden. Fixed sentences only:
/// no targets, no excerpts, so nothing untrusted reaches the notification center.
pub fn notification_for(event: &Value) -> Option<(&'static str, &'static str)> {
    match event.get("type").and_then(Value::as_str)? {
        "task.needs_confirmation" => Some(("Omnis", "A task is waiting for your confirmation")),
        "task.needs_human" => Some(("Omnis", "A task needs you to take over")),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::UnixListener;

    fn temp_socket(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("omnis-shell-test-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("d.sock");
        let _ = std::fs::remove_file(&path);
        path
    }

    #[tokio::test]
    async fn unknown_method_is_rejected_without_connecting() {
        // No listener exists: reaching connect() would yield E_DAEMON_UNAVAILABLE instead.
        let socket = temp_socket("reject");
        let err = call(&socket, "task.delete_everything", json!({}))
            .await
            .unwrap_err();
        assert_eq!(err.code, "E_METHOD_NOT_ALLOWED");
    }

    #[tokio::test]
    async fn forwards_an_allowed_call_and_returns_the_result() {
        let socket = temp_socket("call");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, mut write) = stream.into_split();
            let line = BufReader::new(read)
                .lines()
                .next_line()
                .await
                .unwrap()
                .unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["method"], "task.submit");
            assert_eq!(request["params"]["text"], "hello");
            let reply =
                json!({ "jsonrpc": "2.0", "id": request["id"], "result": { "task_id": "t1" } });
            write
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        });
        let result = call(
            &socket,
            "task.submit",
            json!({ "text": "hello", "source": "text" }),
        )
        .await
        .unwrap();
        assert_eq!(result["task_id"], "t1");
        server.await.unwrap();
    }

    #[tokio::test]
    async fn daemon_errors_keep_their_contract_code() {
        let socket = temp_socket("err");
        let listener = UnixListener::bind(&socket).unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, mut write) = stream.into_split();
            let _ = BufReader::new(read).lines().next_line().await;
            let reply = json!({ "jsonrpc": "2.0", "id": 1, "error": { "code": -32000, "message": "denied", "data": { "code": "E_DENIED" } } });
            write
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        });
        let err = call(&socket, "task.confirm", json!({})).await.unwrap_err();
        assert_eq!(err, IpcFailure::new("E_DENIED", "denied"));
    }

    #[tokio::test]
    async fn missing_daemon_is_a_typed_failure() {
        let err = call(&temp_socket("none"), "task.list", json!({}))
            .await
            .unwrap_err();
        assert_eq!(err.code, "E_DAEMON_UNAVAILABLE");
    }

    #[tokio::test]
    async fn event_frames_are_forwarded_and_other_frames_are_not() {
        let socket = temp_socket("events");
        let listener = UnixListener::bind(&socket).unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, mut write) = stream.into_split();
            let line = BufReader::new(read)
                .lines()
                .next_line()
                .await
                .unwrap()
                .unwrap();
            assert!(line.contains("\"subscribe\""));
            for frame in [
                json!({ "jsonrpc": "2.0", "id": 1, "result": { "subscribed": true } }),
                json!({ "jsonrpc": "2.0", "method": "event", "params": { "type": "task.created", "payload": { "task_id": "t1" } } }),
                json!({ "jsonrpc": "2.0", "method": "other", "params": {} }),
            ] {
                write
                    .write_all(format!("{frame}\n").as_bytes())
                    .await
                    .unwrap();
            }
        });
        let mut seen = Vec::new();
        stream_events_once(&socket, &mut |event| seen.push(event))
            .await
            .unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0]["type"], "task.created");
    }

    #[test]
    fn notifications_carry_fixed_text_only() {
        let confirm = json!({ "type": "task.needs_confirmation", "payload": { "targets": ["/secret/path"] } });
        let (title, body) = notification_for(&confirm).unwrap();
        assert!(!body.contains("secret") && title == "Omnis");
        assert!(notification_for(&json!({ "type": "task.created" })).is_none());
    }
}
