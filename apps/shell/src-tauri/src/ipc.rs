//! JSON-RPC client for the daemon's local endpoint: a unix socket on Unix, a named pipe on Windows
//! (`omnis_platform::ipc_address`). One line per frame, the same protocol as
//! `packages/harness/src/ipc/client.ts`. Every connection starts with `ipc.hello {token}` (ADR-0010 section 3);
//! the token stays in this file and in the daemon's environment. The webview never gets a socket or the
//! token; it gets `call` (allowlisted methods) and the event stream.
use crate::allowlist::is_allowed;
use omnis_platform::IpcToken;
use serde::Serialize;
use serde_json::{json, Value};
use std::io;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, ReadHalf, WriteHalf};

#[cfg(unix)]
type Conn = tokio::net::UnixStream;
#[cfg(windows)]
type Conn = tokio::net::windows::named_pipe::NamedPipeClient;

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

    fn unreachable() -> Self {
        Self::new("E_DAEMON_UNAVAILABLE", "the daemon is not reachable")
    }

    fn closed() -> Self {
        Self::new("E_DAEMON_UNAVAILABLE", "the daemon closed the connection")
    }
}

#[cfg(unix)]
async fn connect(address: &str) -> io::Result<Conn> {
    tokio::net::UnixStream::connect(address).await
}

#[cfg(windows)]
async fn connect(address: &str) -> io::Result<Conn> {
    use tokio::net::windows::named_pipe::ClientOptions;
    // ERROR_PIPE_BUSY: the daemon is between two accepts. Wait a moment and try again.
    const ERROR_PIPE_BUSY: i32 = 231;
    let mut attempts = 0;
    loop {
        match ClientOptions::new().open(address) {
            Ok(client) => return Ok(client),
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY) && attempts < 20 => {
                attempts += 1;
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Err(error) => return Err(error),
        }
    }
}

type Reader = tokio::io::Lines<BufReader<ReadHalf<Conn>>>;
type Writer = WriteHalf<Conn>;

fn frame(value: &Value) -> String {
    format!("{value}\n")
}

/// Connects and authenticates: the hello is the first bytes on the wire, before any request.
async fn open(address: &str, token: &IpcToken) -> Result<(Reader, Writer), IpcFailure> {
    let stream = connect(address)
        .await
        .map_err(|_| IpcFailure::unreachable())?;
    let (read, mut write) = tokio::io::split(stream);
    let hello =
        json!({ "jsonrpc": "2.0", "method": "ipc.hello", "params": { "token": token.expose() } });
    write
        .write_all(frame(&hello).as_bytes())
        .await
        .map_err(|_| IpcFailure::closed())?;
    Ok((BufReader::new(read).lines(), write))
}

/// Reads frames until the response to request `id`; other frames (a hello acknowledgement, events) are skipped.
async fn response_for(lines: &mut Reader, id: u64) -> Result<Value, IpcFailure> {
    loop {
        let line = lines
            .next_line()
            .await
            .map_err(|_| IpcFailure::closed())?
            .ok_or_else(IpcFailure::closed)?;
        let value: Value = serde_json::from_str(&line)
            .map_err(|_| IpcFailure::new("E_PROTOCOL", "the daemon sent a malformed frame"))?;
        if value.get("id").and_then(Value::as_u64) == Some(id) {
            return Ok(value);
        }
    }
}

pub async fn call(
    address: &str,
    token: &IpcToken,
    method: &str,
    params: Value,
) -> Result<Value, IpcFailure> {
    if !is_allowed(method) {
        return Err(IpcFailure::new(
            "E_METHOD_NOT_ALLOWED",
            format!("method {method} is not forwarded"),
        ));
    }
    let (mut lines, mut write) = open(address, token).await?;
    let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    write
        .write_all(frame(&request).as_bytes())
        .await
        .map_err(|_| IpcFailure::closed())?;
    let response = response_for(&mut lines, 1).await?;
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

/// The internal `daemon.halt` of the Windows kill switch. It is not in the allowlist, so the webview cannot
/// reach it. True only when the daemon answered with a result inside `timeout`.
pub async fn halt(address: &str, token: &IpcToken, timeout: Duration) -> bool {
    let attempt = async {
        let (mut lines, mut write) = open(address, token).await.ok()?;
        let request = json!({ "jsonrpc": "2.0", "id": 1, "method": "daemon.halt" });
        write.write_all(frame(&request).as_bytes()).await.ok()?;
        let response = response_for(&mut lines, 1).await.ok()?;
        response.get("error").is_none().then_some(())
    };
    matches!(tokio::time::timeout(timeout, attempt).await, Ok(Some(())))
}

/// One subscription: returns when the connection ends or the callback says stop. Only `event` frames
/// reach `on_event`; the daemon's event payloads are already capped and secret-free (T-020).
pub async fn stream_events_once(
    address: &str,
    token: &IpcToken,
    on_event: &mut (dyn FnMut(Value) + Send),
) -> Result<(), IpcFailure> {
    let (mut lines, mut write) = open(address, token).await?;
    write
        .write_all(frame(&json!({ "jsonrpc": "2.0", "id": 1, "method": "subscribe" })).as_bytes())
        .await
        .map_err(|_| IpcFailure::closed())?;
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
/// a missing endpoint is the normal state while the daemon starts.
pub async fn stream_events(
    address: String,
    token: IpcToken,
    mut on_event: impl FnMut(Value) + Send + 'static,
) {
    loop {
        let _ = stream_events_once(&address, &token, &mut on_event).await;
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

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use tokio::net::UnixListener;

    const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn token() -> IpcToken {
        IpcToken::from_string(TOKEN.to_string())
    }

    fn temp_socket(name: &str) -> String {
        let dir =
            std::env::temp_dir().join(format!("omnis-shell-test-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("d.sock");
        let _ = std::fs::remove_file(&path);
        path.display().to_string()
    }

    /// Reads the hello the way the daemon does and checks it is first and carries the token.
    async fn expect_hello(lines: &mut tokio::io::Lines<BufReader<tokio::net::unix::OwnedReadHalf>>) {
        let line = lines.next_line().await.unwrap().unwrap();
        let hello: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(hello["method"], "ipc.hello", "hello must be the first frame");
        assert_eq!(hello["params"]["token"], TOKEN);
        assert!(hello.get("id").is_none(), "the hello is a notification");
    }

    #[tokio::test]
    async fn unknown_method_is_rejected_without_connecting() {
        // No listener exists: reaching connect() would yield E_DAEMON_UNAVAILABLE instead.
        let socket = temp_socket("reject");
        let err = call(&socket, &token(), "task.delete_everything", json!({}))
            .await
            .unwrap_err();
        assert_eq!(err.code, "E_METHOD_NOT_ALLOWED");
    }

    #[tokio::test]
    async fn the_webview_cannot_reach_hello_or_halt() {
        let socket = temp_socket("internal");
        for method in ["ipc.hello", "daemon.halt"] {
            let err = call(&socket, &token(), method, json!({ "token": "x" }))
                .await
                .unwrap_err();
            assert_eq!(err.code, "E_METHOD_NOT_ALLOWED", "{method}");
        }
    }

    #[tokio::test]
    async fn forwards_an_allowed_call_and_returns_the_result_after_the_hello() {
        let socket = temp_socket("call");
        let listener = UnixListener::bind(&socket).unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, mut write) = stream.into_split();
            let mut lines = BufReader::new(read).lines();
            expect_hello(&mut lines).await;
            let line = lines.next_line().await.unwrap().unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["method"], "task.submit");
            assert_eq!(request["params"]["text"], "hello");
            // A hello acknowledgement may come first; the client skips frames that are not its response.
            let ack = json!({ "jsonrpc": "2.0", "id": 0, "result": { "ok": true } });
            let reply =
                json!({ "jsonrpc": "2.0", "id": request["id"], "result": { "task_id": "t1" } });
            write
                .write_all(format!("{ack}\n{reply}\n").as_bytes())
                .await
                .unwrap();
        });
        let result = call(
            &socket,
            &token(),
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
            let mut lines = BufReader::new(read).lines();
            expect_hello(&mut lines).await;
            let _ = lines.next_line().await;
            let reply = json!({ "jsonrpc": "2.0", "id": 1, "error": { "code": -32000, "message": "denied", "data": { "code": "E_DENIED" } } });
            write
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        });
        let err = call(&socket, &token(), "task.confirm", json!({}))
            .await
            .unwrap_err();
        assert_eq!(err, IpcFailure::new("E_DENIED", "denied"));
    }

    #[tokio::test]
    async fn missing_daemon_is_a_typed_failure() {
        let err = call(&temp_socket("none"), &token(), "task.list", json!({}))
            .await
            .unwrap_err();
        assert_eq!(err.code, "E_DAEMON_UNAVAILABLE");
    }

    #[tokio::test]
    async fn a_daemon_that_rejects_the_hello_leaks_nothing_to_the_webview() {
        let socket = temp_socket("reject-hello");
        let listener = UnixListener::bind(&socket).unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, _write) = stream.into_split();
            let mut lines = BufReader::new(read).lines();
            let _ = lines.next_line().await;
            // Dropping both halves closes the connection, as the daemon does on a bad token.
        });
        let err = call(&socket, &token(), "task.list", json!({}))
            .await
            .unwrap_err();
        let visible = serde_json::to_string(&err).unwrap();
        assert!(!visible.contains(TOKEN));
        assert!(!format!("{err:?}").contains(TOKEN));
        assert_eq!(err.code, "E_DAEMON_UNAVAILABLE");
    }

    #[tokio::test]
    async fn event_frames_are_forwarded_and_other_frames_are_not() {
        let socket = temp_socket("events");
        let listener = UnixListener::bind(&socket).unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, mut write) = stream.into_split();
            let mut lines = BufReader::new(read).lines();
            expect_hello(&mut lines).await;
            let line = lines.next_line().await.unwrap().unwrap();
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
        stream_events_once(&socket, &token(), &mut |event| seen.push(event))
            .await
            .unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0]["type"], "task.created");
    }

    #[tokio::test]
    async fn halt_is_authenticated_and_true_only_when_acknowledged() {
        let socket = temp_socket("halt");
        let listener = UnixListener::bind(&socket).unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, mut write) = stream.into_split();
            let mut lines = BufReader::new(read).lines();
            expect_hello(&mut lines).await;
            let line = lines.next_line().await.unwrap().unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["method"], "daemon.halt");
            let reply = json!({ "jsonrpc": "2.0", "id": request["id"], "result": { "halted": true } });
            write
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        });
        assert!(halt(&socket, &token(), Duration::from_millis(300)).await);
    }

    #[tokio::test]
    async fn halt_gives_up_after_the_timeout_when_the_daemon_is_silent() {
        let socket = temp_socket("halt-silent");
        let listener = UnixListener::bind(&socket).unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, _write) = stream.into_split();
            let mut lines = BufReader::new(read).lines();
            while let Ok(Some(_)) = lines.next_line().await {}
        });
        let started = std::time::Instant::now();
        assert!(!halt(&socket, &token(), Duration::from_millis(300)).await);
        assert!(started.elapsed() < Duration::from_millis(600));
        assert!(!halt(&temp_socket("halt-none"), &token(), Duration::from_millis(300)).await);
    }

    #[tokio::test]
    async fn halt_refused_by_the_daemon_is_not_an_acknowledgement() {
        let socket = temp_socket("halt-error");
        let listener = UnixListener::bind(&socket).unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, mut write) = stream.into_split();
            let mut lines = BufReader::new(read).lines();
            let _ = lines.next_line().await;
            let _ = lines.next_line().await;
            let reply = json!({ "jsonrpc": "2.0", "id": 1, "error": { "code": -32601, "message": "unknown" } });
            write
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        });
        assert!(!halt(&socket, &token(), Duration::from_millis(300)).await);
    }

    #[test]
    fn notifications_carry_fixed_text_only() {
        let confirm = json!({ "type": "task.needs_confirmation", "payload": { "targets": ["/secret/path"] } });
        let (title, body) = notification_for(&confirm).unwrap();
        assert!(!body.contains("secret") && title == "Omnis");
        assert!(notification_for(&json!({ "type": "task.created" })).is_none());
    }
}
