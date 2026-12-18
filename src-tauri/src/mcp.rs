//! A Model Context Protocol (MCP) client: connect to a server over
//! Streamable HTTP (through Pulse's own HTTP client, so Settings, proxy,
//! auth and TLS options apply) or over stdio (a local program), run the
//! initialize handshake, and send JSON-RPC requests (tools, resources,
//! prompts). Traffic is mirrored to the UI over a Channel.

use crate::model::{HttpRequest, KeyValue};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::ipc::Channel;
use tokio::sync::oneshot;

pub const PROTOCOL_VERSION: &str = "2025-06-18";
const CALL_TIMEOUT: Duration = Duration::from_secs(120);
const LOG_CLIP: usize = 64 * 1024;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum McpEvent {
    /// JSON-RPC traffic; `direction` is "sent" | "received".
    Message { direction: String, text: String },
    /// Server stderr (stdio) or a transport note.
    Log { stream: String, text: String },
    Closed { reason: String },
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Value>>>>;

enum Transport {
    Stdio {
        stdin: Arc<Mutex<std::process::ChildStdin>>,
        child: Mutex<std::process::Child>,
        pending: Pending,
    },
    Http {
        base: HttpRequest,
        session_id: Mutex<Option<String>>,
        protocol: Mutex<String>,
    },
}

struct Session {
    transport: Transport,
    next_id: AtomicU64,
    events: Channel<McpEvent>,
}

fn sessions() -> &'static Mutex<HashMap<String, Arc<Session>>> {
    static S: OnceLock<Mutex<HashMap<String, Arc<Session>>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashMap::new()))
}

fn clip(s: &str) -> String {
    if s.len() <= LOG_CLIP {
        return s.to_string();
    }
    let mut end = LOG_CLIP;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}… ({} more bytes)", &s[..end], s.len() - end)
}

fn emit(ch: &Channel<McpEvent>, direction: &str, text: &str) {
    let _ = ch.send(McpEvent::Message { direction: direction.into(), text: clip(text) });
}

/// A JSON-RPC error response as a readable message.
fn rpc_result(v: Value) -> Result<Value, String> {
    if let Some(e) = v.get("error") {
        let msg = e.get("message").and_then(|m| m.as_str()).unwrap_or("error");
        let code = e.get("code").map(|c| c.to_string()).unwrap_or_default();
        return Err(format!("{msg}{}", if code.is_empty() { String::new() } else { format!(" (code {code})") }));
    }
    Ok(v.get("result").cloned().unwrap_or(Value::Null))
}

/// Extra places programs live: apps opened from Finder get a minimal PATH.
fn widened_path(user_path: Option<&str>) -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    let mut parts: Vec<String> = Vec::new();
    if let Some(p) = user_path {
        parts.extend(p.split(':').map(String::from));
    }
    if let Ok(p) = std::env::var("PATH") {
        parts.extend(p.split(':').map(String::from));
    }
    for extra in ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
        parts.push(extra.into());
    }
    for rel in [".local/bin", ".cargo/bin", ".volta/bin", ".bun/bin", ".deno/bin"] {
        parts.push(format!("{home}/{rel}"));
    }
    let mut seen = std::collections::HashSet::new();
    parts.retain(|p| !p.is_empty() && seen.insert(p.clone()));
    parts.join(":")
}

/// Answer a request the server sends us (we offer no client features beyond ping).
fn reply_to_server_request(v: &Value) -> Option<Value> {
    let id = v.get("id")?.clone();
    let method = v.get("method")?.as_str()?;
    Some(if method == "ping" {
        json!({"jsonrpc": "2.0", "id": id, "result": {}})
    } else {
        json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": format!("Pulse doesn't support {method}")}})
    })
}

fn start_stdio(command: &str, env: &[KeyValue], events: Channel<McpEvent>) -> Result<Transport, String> {
    let argv = shlex::split(command).ok_or_else(|| "The command has an unclosed quote.".to_string())?;
    let (program, args) = argv.split_first().ok_or_else(|| "Enter the command that starts the MCP server.".to_string())?;
    let user_path = env.iter().find(|kv| kv.enabled && kv.key == "PATH").map(|kv| kv.value.clone());
    let mut cmd = std::process::Command::new(program);
    cmd.args(args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .env("PATH", widened_path(user_path.as_deref()));
    for kv in env.iter().filter(|kv| kv.enabled && !kv.key.trim().is_empty() && kv.key != "PATH") {
        cmd.env(kv.key.trim(), &kv.value);
    }
    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!("Couldn't find “{program}”. Use its full path (e.g. /opt/homebrew/bin/{program}) or set PATH in the Env tab.")
        } else {
            format!("Couldn't start “{program}”: {e}")
        }
    })?;
    let stdin = Arc::new(Mutex::new(child.stdin.take().ok_or("no stdin")?));
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;
    let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
    let _ = events.send(McpEvent::Log { stream: "info".into(), text: format!("Started {command}") });

    // stdout: newline-delimited JSON-RPC.
    {
        let (pending, stdin, events) = (pending.clone(), stdin.clone(), events.clone());
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                let t = line.trim();
                if t.is_empty() {
                    continue;
                }
                emit(&events, "received", t);
                let Ok(v) = serde_json::from_str::<Value>(t) else {
                    let _ = events.send(McpEvent::Log { stream: "stdout".into(), text: clip(t) });
                    continue;
                };
                let is_response = v.get("id").is_some() && v.get("method").is_none();
                if is_response {
                    if let Some(id) = v.get("id").and_then(|i| i.as_u64()) {
                        if let Some(tx) = pending.lock().ok().and_then(|mut p| p.remove(&id)) {
                            let _ = tx.send(v);
                        }
                    }
                } else if let Some(reply) = reply_to_server_request(&v) {
                    let text = reply.to_string();
                    if let Ok(mut w) = stdin.lock() {
                        let _ = writeln!(w, "{text}").and_then(|_| w.flush());
                    }
                    emit(&events, "sent", &text);
                }
            }
            // The server exited: fail whatever is still waiting.
            if let Ok(mut p) = pending.lock() {
                p.clear();
            }
            let _ = events.send(McpEvent::Closed { reason: "The server process exited.".into() });
        });
    }
    // stderr: the server's own logging.
    {
        let events = events.clone();
        std::thread::spawn(move || {
            let mut r = BufReader::new(stderr);
            let mut buf = String::new();
            loop {
                buf.clear();
                match r.read_line(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let _ = events.send(McpEvent::Log { stream: "stderr".into(), text: clip(buf.trim_end()) });
                    }
                }
            }
            let _ = r.read_to_end(&mut Vec::new());
        });
    }
    Ok(Transport::Stdio { stdin, child: Mutex::new(child), pending })
}

/// Messages in a Streamable HTTP response: a JSON object/array, or SSE events.
fn http_messages(content_type: &str, body: &str) -> Vec<Value> {
    if content_type.to_ascii_lowercase().contains("text/event-stream") {
        let mut out = Vec::new();
        for block in body.replace("\r\n", "\n").split("\n\n") {
            let data: Vec<&str> = block.lines().filter_map(|l| l.strip_prefix("data:")).map(|d| d.strip_prefix(' ').unwrap_or(d)).collect();
            if data.is_empty() {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<Value>(&data.join("\n")) {
                out.push(v);
            }
        }
        return out;
    }
    match serde_json::from_str::<Value>(body.trim()) {
        Ok(Value::Array(a)) => a,
        Ok(v) if !v.is_null() => vec![v],
        _ => vec![],
    }
}

impl Session {
    async fn call(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let msg = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        match &self.transport {
            Transport::Stdio { stdin, pending, .. } => {
                let (tx, rx) = oneshot::channel();
                pending.lock().map_err(|_| "session lock poisoned")?.insert(id, tx);
                let text = msg.to_string();
                {
                    let mut w = stdin.lock().map_err(|_| "session lock poisoned")?;
                    writeln!(w, "{text}").and_then(|_| w.flush()).map_err(|_| "The server process isn't running.".to_string())?;
                }
                emit(&self.events, "sent", &text);
                match tokio::time::timeout(CALL_TIMEOUT, rx).await {
                    Ok(Ok(v)) => rpc_result(v),
                    Ok(Err(_)) => Err("The server process exited before answering.".into()),
                    Err(_) => {
                        if let Ok(mut p) = pending.lock() {
                            p.remove(&id);
                        }
                        Err(format!("No answer to {method} after {}s.", CALL_TIMEOUT.as_secs()))
                    }
                }
            }
            Transport::Http { .. } => {
                let replies = self.http_post(&msg).await?;
                let v = replies
                    .into_iter()
                    .find(|v| v.get("id").and_then(|i| i.as_u64()) == Some(id))
                    .ok_or_else(|| format!("The server sent no answer to {method}."))?;
                rpc_result(v)
            }
        }
    }

    async fn notify(&self, method: &str) -> Result<(), String> {
        let msg = json!({"jsonrpc": "2.0", "method": method});
        match &self.transport {
            Transport::Stdio { stdin, .. } => {
                let text = msg.to_string();
                let mut w = stdin.lock().map_err(|_| "session lock poisoned")?;
                writeln!(w, "{text}").and_then(|_| w.flush()).map_err(|e| e.to_string())?;
                emit(&self.events, "sent", &text);
                Ok(())
            }
            Transport::Http { .. } => self.http_post(&msg).await.map(|_| ()),
        }
    }

    /// POST one JSON-RPC message; returns every message in the reply.
    async fn http_post(&self, msg: &Value) -> Result<Vec<Value>, String> {
        let Transport::Http { base, session_id, protocol } = &self.transport else { unreachable!() };
        let mut req = base.clone();
        req.method = "POST".into();
        req.body.mode = "json".into();
        req.body.raw = msg.to_string();
        req.timeout_ms = req.timeout_ms.max(CALL_TIMEOUT.as_millis() as u64);
        req.headers.retain(|h| !h.key.eq_ignore_ascii_case("accept") && !h.key.eq_ignore_ascii_case("mcp-session-id"));
        let mut add = |k: &str, v: &str| req.headers.push(KeyValue { enabled: true, key: k.into(), value: v.into(), ..Default::default() });
        add("Accept", "application/json, text/event-stream");
        if let Some(sid) = session_id.lock().ok().and_then(|s| s.clone()) {
            add("Mcp-Session-Id", &sid);
        }
        let ver = protocol.lock().map(|p| p.clone()).unwrap_or_default();
        if !ver.is_empty() {
            add("MCP-Protocol-Version", &ver);
        }
        emit(&self.events, "sent", &req.body.raw);
        let res = crate::net::execute(req).await?;
        let header = |name: &str| res.headers.iter().find(|h| h.key.eq_ignore_ascii_case(name)).map(|h| h.value.clone());
        if let Some(sid) = header("mcp-session-id") {
            if let Ok(mut s) = session_id.lock() {
                *s = Some(sid);
            }
        }
        if res.status == 404 && session_id.lock().map(|s| s.is_some()).unwrap_or(false) {
            return Err("The server ended this session (HTTP 404). Connect again.".into());
        }
        if res.status >= 400 {
            let body = res.body.trim();
            return Err(format!("HTTP {} {}{}", res.status, res.status_text, if body.is_empty() { String::new() } else { format!(": {}", clip(body).chars().take(300).collect::<String>()) }));
        }
        if !res.body.trim().is_empty() {
            emit(&self.events, "received", &res.body);
        }
        let msgs = http_messages(&header("content-type").unwrap_or_default(), &res.body);
        // Server-to-client requests that arrive on this stream get a reply.
        for m in &msgs {
            if m.get("method").is_some() {
                if let Some(reply) = reply_to_server_request(m) {
                    let _ = Box::pin(self.http_post(&reply)).await;
                }
            }
        }
        Ok(msgs)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConnected {
    pub id: String,
    /// The initialize result: serverInfo, capabilities, protocolVersion, instructions.
    pub server: Value,
}

/// Connect and initialize. `transport` is "http" (request.url is the
/// endpoint) or "stdio" (request.url is the command line; `env` adds
/// environment variables).
#[tauri::command]
pub async fn mcp_connect(
    request: HttpRequest,
    variables: Option<HashMap<String, String>>,
    transport: String,
    env: Vec<KeyValue>,
    on_event: Channel<McpEvent>,
) -> Result<McpConnected, String> {
    let vars = variables.unwrap_or_default();
    let request = crate::commands::substitute_request(&request, &vars);
    let env: Vec<KeyValue> = env
        .into_iter()
        .map(|mut kv| {
            kv.value = crate::commands::substitute_request(
                &serde_json::from_value(json!({"url": kv.value})).map_err(|e| e.to_string())?,
                &vars,
            )
            .url;
            Ok(kv)
        })
        .collect::<Result<_, String>>()?;
    let t = if transport == "stdio" {
        start_stdio(request.url.trim(), &env, on_event.clone())?
    } else {
        if !request.url.trim().contains("://") && !request.url.trim().contains('.') && !request.url.trim().starts_with("localhost") {
            return Err("Enter the MCP server's URL, e.g. https://mcp.example.com/mcp".into());
        }
        Transport::Http { base: request, session_id: Mutex::new(None), protocol: Mutex::new(String::new()) }
    };
    let session = Arc::new(Session { transport: t, next_id: AtomicU64::new(1), events: on_event });
    let init = session
        .call(
            "initialize",
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "Pulse", "version": env!("CARGO_PKG_VERSION")}
            }),
        )
        .await;
    let server = match init {
        Ok(v) => v,
        Err(e) => {
            shutdown(&session);
            return Err(format!("The server didn't accept the connection: {e}"));
        }
    };
    if let Transport::Http { protocol, .. } = &session.transport {
        if let (Ok(mut p), Some(v)) = (protocol.lock(), server.get("protocolVersion").and_then(|v| v.as_str())) {
            *p = v.to_string();
        }
    }
    let _ = session.notify("notifications/initialized").await;
    let id = uuid::Uuid::new_v4().to_string();
    sessions().lock().map_err(|_| "session lock poisoned")?.insert(id.clone(), session);
    Ok(McpConnected { id, server })
}

/// Send one JSON-RPC request (tools/list, tools/call, resources/read, …).
#[tauri::command]
pub async fn mcp_request(id: String, method: String, params: Option<Value>) -> Result<Value, String> {
    let s = sessions().lock().map_err(|_| "session lock poisoned")?.get(&id).cloned().ok_or("Not connected.")?;
    s.call(&method, params.unwrap_or_else(|| json!({}))).await
}

fn shutdown(s: &Session) {
    if let Transport::Stdio { child, .. } = &s.transport {
        if let Ok(mut c) = child.lock() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

#[tauri::command]
pub async fn mcp_close(id: String) -> Result<(), String> {
    let s = sessions().lock().map_err(|_| "session lock poisoned")?.remove(&id);
    if let Some(s) = s {
        if let Transport::Http { base, session_id, .. } = &s.transport {
            // Tell the server the session is over (best effort).
            if let Some(sid) = session_id.lock().ok().and_then(|x| x.clone()) {
                let mut req = base.clone();
                req.method = "DELETE".into();
                req.body.mode = "none".into();
                req.timeout_ms = 5000;
                req.headers.push(KeyValue { enabled: true, key: "Mcp-Session-Id".into(), value: sid, ..Default::default() });
                let _ = crate::net::execute(req).await;
            }
        }
        shutdown(&s);
        let _ = s.events.send(McpEvent::Closed { reason: "Disconnected".into() });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::ipc::InvokeResponseBody;

    fn channel() -> (Channel<McpEvent>, Arc<Mutex<Vec<String>>>) {
        let log = Arc::new(Mutex::new(Vec::new()));
        let sink = log.clone();
        (
            Channel::new(move |b| {
                if let InvokeResponseBody::Json(s) = b {
                    sink.lock().unwrap().push(s);
                }
                Ok(())
            }),
            log,
        )
    }

    #[test]
    fn sse_and_json_replies_parse() {
        let sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n\nid: 2\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"ok\":true}}\n\n";
        let msgs = http_messages("text/event-stream; charset=utf-8", sse);
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[1]["result"]["ok"], true);
        assert_eq!(http_messages("application/json", r#"[{"id":1},{"id":2}]"#).len(), 2);
        assert_eq!(http_messages("application/json", "").len(), 0);
        assert_eq!(rpc_result(json!({"error": {"code": -32602, "message": "Unknown tool"}})).unwrap_err(), "Unknown tool (code -32602)");
        assert_eq!(reply_to_server_request(&json!({"id": 9, "method": "ping"})).unwrap()["result"], json!({}));
        assert_eq!(reply_to_server_request(&json!({"id": 9, "method": "sampling/createMessage"})).unwrap()["error"]["code"], -32601);
        assert!(widened_path(Some("/custom/bin")).starts_with("/custom/bin:"));
    }

    /// A fake stdio server (python3) that answers initialize, tools/list,
    /// tools/call, and pings us once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stdio_server_end_to_end() {
        if std::process::Command::new("python3").arg("--version").output().is_err() {
            eprintln!("python3 not available; skipping");
            return;
        }
        let script = r#"
import sys, json, os
for line in sys.stdin:
    m = json.loads(line)
    mid = m.get("id"); meth = m.get("method")
    if meth == "initialize":
        sys.stderr.write("server starting\n"); sys.stderr.flush()
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"fake","version":os.environ.get("FAKE_VER","0")}}}), flush=True)
    elif meth == "notifications/initialized":
        print(json.dumps({"jsonrpc":"2.0","id":"srv-1","method":"ping"}), flush=True)
    elif meth == "tools/list":
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"tools":[{"name":"add","inputSchema":{"type":"object"}}]}}), flush=True)
    elif meth == "tools/call":
        a = m["params"]["arguments"]
        print(json.dumps({"jsonrpc":"2.0","id":mid,"result":{"content":[{"type":"text","text":str(a["a"]+a["b"])}]}}), flush=True)
    elif mid is not None and meth is None:
        sys.stderr.write("client answered " + json.dumps(m) + "\n"); sys.stderr.flush()
    else:
        print(json.dumps({"jsonrpc":"2.0","id":mid,"error":{"code":-32601,"message":"nope"}}), flush=True)
"#;
        let dir = std::env::temp_dir().join(format!("pulse-mcp-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("server.py");
        std::fs::write(&path, script).unwrap();
        let (ch, log) = channel();
        let req: HttpRequest = serde_json::from_value(json!({"url": format!("python3 '{}'", path.display())})).unwrap();
        let env = vec![KeyValue { enabled: true, key: "FAKE_VER".into(), value: "{{ver}}".into(), ..Default::default() }];
        let vars = HashMap::from([("ver".to_string(), "1.2.3".to_string())]);
        let c = mcp_connect(req, Some(vars), "stdio".into(), env, ch).await.expect("connect");
        assert_eq!(c.server["serverInfo"]["version"], "1.2.3", "env vars reach the process, with {{vars}} resolved");
        let tools = mcp_request(c.id.clone(), "tools/list".into(), None).await.unwrap();
        assert_eq!(tools["tools"][0]["name"], "add");
        let out = mcp_request(c.id.clone(), "tools/call".into(), Some(json!({"name": "add", "arguments": {"a": 2, "b": 3}}))).await.unwrap();
        assert_eq!(out["content"][0]["text"], "5");
        let err = mcp_request(c.id.clone(), "resources/list".into(), None).await.unwrap_err();
        assert_eq!(err, "nope (code -32601)");
        tokio::time::sleep(Duration::from_millis(200)).await;
        mcp_close(c.id.clone()).await.unwrap();
        assert!(mcp_request(c.id, "tools/list".into(), None).await.is_err(), "closed");
        let all = log.lock().unwrap().join("\n");
        assert!(all.contains("server starting"), "stderr is shown: {all}");
        assert!(
            log.lock().unwrap().iter().any(|e| e.contains(r#""direction":"sent""#) && e.contains(r#"\"id\":\"srv-1\""#) && e.contains(r#"\"result\":{}"#)),
            "server ping answered: {all}"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn missing_program_is_explained() {
        let (ch, _) = channel();
        let req: HttpRequest = serde_json::from_value(json!({"url": "definitely-not-a-real-mcp-binary --flag"})).unwrap();
        let err = mcp_connect(req, None, "stdio".into(), vec![], ch).await.err().unwrap();
        assert!(err.contains("Couldn't find “definitely-not-a-real-mcp-binary”"), "{err}");
    }

    /// A fake Streamable HTTP server: JSON for initialize (with a session id),
    /// 202 for notifications, SSE for tools/list.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn http_server_end_to_end() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen2 = seen.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let seen = seen2.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    loop {
                        let n = sock.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        let text = String::from_utf8_lossy(&buf).to_string();
                        if let Some(h) = text.find("\r\n\r\n") {
                            let len = text[..h].lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0))).unwrap_or(0);
                            if buf.len() >= h + 4 + len {
                                let head = &text[..h];
                                let body = &text[h + 4..h + 4 + len];
                                let sid = head.lines().find_map(|l| l.to_ascii_lowercase().starts_with("mcp-session-id:").then(|| l[15..].trim().to_string())).unwrap_or_default();
                                let ver = head.lines().find_map(|l| l.to_ascii_lowercase().starts_with("mcp-protocol-version:").then(|| l[21..].trim().to_string())).unwrap_or_default();
                                seen.lock().unwrap().push(format!("{} sid={sid} ver={ver} {body}", head.lines().next().unwrap_or("")));
                                let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                                let resp = match v.get("method").and_then(|m| m.as_str()) {
                                    Some("initialize") => format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nMcp-Session-Id: s-42\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}", 0, "").replace("Content-Length: 0\r\n\r\n", &{
                                        let b = json!({"jsonrpc":"2.0","id":v["id"],"result":{"protocolVersion":"2025-03-26","serverInfo":{"name":"web"},"capabilities":{}}}).to_string();
                                        format!("Content-Length: {}\r\n\r\n{b}", b.len())
                                    }),
                                    Some("tools/list") => {
                                        let b = format!("event: message\ndata: {}\n\n", json!({"jsonrpc":"2.0","id":v["id"],"result":{"tools":[{"name":"search"}]}}));
                                        format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{b}", b.len())
                                    }
                                    _ if head.starts_with("DELETE") => "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".to_string(),
                                    _ => "HTTP/1.1 202 Accepted\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".to_string(),
                                };
                                let _ = sock.write_all(resp.as_bytes()).await;
                                return;
                            }
                        }
                    }
                });
            }
        });
        let (ch, _) = channel();
        let req: HttpRequest = serde_json::from_value(json!({"url": format!("http://{addr}/mcp"), "headers": [{"enabled": true, "key": "Authorization", "value": "Bearer t"}]})).unwrap();
        let c = mcp_connect(req, None, "http".into(), vec![], ch).await.expect("connect");
        assert_eq!(c.server["serverInfo"]["name"], "web");
        let tools = mcp_request(c.id.clone(), "tools/list".into(), None).await.unwrap();
        assert_eq!(tools["tools"][0]["name"], "search");
        mcp_close(c.id).await.unwrap();
        let s = seen.lock().unwrap().clone();
        assert!(s[0].starts_with("POST /mcp ") && s[0].contains("sid= ") && s[0].contains("\"initialize\""), "{s:?}");
        assert!(s[1].contains("sid=s-42 ver=2025-03-26") && s[1].contains("notifications/initialized"), "session + negotiated version follow: {s:?}");
        assert!(s[2].contains("sid=s-42") && s[2].contains("tools/list"), "{s:?}");
        assert!(s[3].starts_with("DELETE /mcp") && s[3].contains("sid=s-42"), "session closed: {s:?}");
    }
}
