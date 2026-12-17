//! Realtime clients: WebSocket and Server-Sent Events (SSE).
//!
//! Both reuse the instrumented [`super::stream::connect_stream`] connector, so a
//! live stream reports the same DNS/TCP/TLS detail as a one-shot request. Events
//! are pushed to the frontend over a Tauri `Channel`; outgoing control (send on
//! a socket, close a stream) goes through per-connection registries keyed by id.

use crate::model::{Connection, DnsInfo, HttpRequest, NetworkInfo, Timings, TlsInfo};
use crate::net::{client, stream};
use futures_util::{SinkExt, StreamExt};
use http::header::{HeaderName, HeaderValue};
use http_body_util::BodyExt;
use hyper_util::rt::TokioIo;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::OnceLock;
use tauri::ipc::Channel;
use tokio::sync::{mpsc, Mutex};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use url::Url;

/// One event in a realtime stream, serialized to the frontend `Channel`.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum StreamEvent {
    /// Connection established — carries the handshake's network detail.
    Open {
        protocol: String,
        status: Option<u16>,
        timings: Timings,
        network: NetworkInfo,
    },
    /// A message was sent or received. `direction` is "sent" | "received".
    /// Binary frames carry their bytes as base64 (the first 1 MiB).
    Message {
        direction: String,
        data: String,
        bytes: usize,
        binary: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        base64: Option<String>,
    },
    /// A non-message protocol event (ping/pong, retry hint, …).
    Info { message: String },
    /// A protocol or transport error (the stream usually ends after this).
    Error { message: String },
    /// The stream ended.
    Closed { reason: String },
}

enum WsCmd {
    Text(String),
    Binary(Vec<u8>),
    Close,
}

/// Most binary bytes forwarded to the UI per frame.
const BINARY_PREVIEW: usize = 1024 * 1024;

fn binary_event(direction: &str, b: &[u8]) -> StreamEvent {
    use base64::Engine as _;
    let n = b.len();
    let shown = &b[..n.min(BINARY_PREVIEW)];
    StreamEvent::Message {
        direction: direction.into(),
        data: if n > BINARY_PREVIEW { format!("<{n} bytes binary; first 1 MB shown>") } else { format!("<{n} bytes binary>") },
        bytes: n,
        binary: true,
        base64: Some(base64::engine::general_purpose::STANDARD.encode(shown)),
    }
}

fn text_event(direction: &str, s: String) -> StreamEvent {
    StreamEvent::Message { direction: direction.into(), bytes: s.len(), data: s, binary: false, base64: None }
}

// ---------------------------------------------------------------------------
// Socket.IO over the WebSocket transport (Engine.IO v4, or v3 for Socket.IO 2).

/// The namespace to join: the option, else the URL path (socket.io-client's
/// `io("http://host/admin")`), else "/".
fn sio_namespace(url: &Url, opts: &crate::model::SocketIoOptions) -> String {
    let n = opts.namespace.trim();
    let from_url = url.path().trim_end_matches('/');
    let ns = if !n.is_empty() && n != "/" { n.to_string() } else if !from_url.is_empty() { from_url.to_string() } else { "/".to_string() };
    if ns.starts_with('/') { ns } else { format!("/{ns}") }
}

/// Rewrite a WebSocket URL into the Engine.IO handshake URL.
fn sio_url(mut url: Url, opts: &crate::model::SocketIoOptions) -> Url {
    let path = opts.path.trim().trim_matches('/');
    url.set_path(&format!("/{}/", if path.is_empty() { "socket.io" } else { path }));
    let keep: Vec<(String, String)> = url.query_pairs().filter(|(k, _)| k != "EIO" && k != "transport").map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
    {
        let mut q = url.query_pairs_mut();
        q.clear();
        for (k, v) in &keep {
            q.append_pair(k, v);
        }
        q.append_pair("EIO", if opts.version == "v2" { "3" } else { "4" });
        q.append_pair("transport", "websocket");
    }
    url
}

/// The Socket.IO CONNECT packet for a namespace (auth payload in v4 only).
fn sio_connect_packet(ns: &str, auth: &str, v2: bool) -> String {
    let mut p = String::from("40");
    if ns != "/" {
        p.push_str(ns);
        p.push(',');
    }
    if !v2 && !auth.trim().is_empty() {
        p.push_str(auth.trim());
    }
    p
}

#[derive(Debug, PartialEq)]
enum SioIn {
    /// Engine.IO opened: say this, send these frames, start a client ping (v3).
    Open { info: String, send: Vec<String>, ping_ms: Option<u64> },
    /// Answer straight away (a ping).
    Reply(String),
    /// A Socket.IO packet for the UI (without the Engine.IO "4").
    Packet(String),
    Close(String),
    Ignore,
}

fn sio_in(frame: &str, ns: &str, auth: &str, v2: bool) -> SioIn {
    let (kind, rest) = frame.split_at(frame.chars().next().map(|c| c.len_utf8()).unwrap_or(0));
    match kind {
        "0" => {
            let v: serde_json::Value = serde_json::from_str(rest).unwrap_or_default();
            let sid = v.get("sid").and_then(|x| x.as_str()).unwrap_or("?");
            let ping = v.get("pingInterval").and_then(|x| x.as_u64()).unwrap_or(25_000);
            let mut send = Vec::new();
            // Socket.IO 2 joins "/" by itself; other namespaces and v4 need a CONNECT.
            if !v2 || ns != "/" {
                send.push(sio_connect_packet(ns, auth, v2));
            }
            SioIn::Open {
                info: format!("Engine.IO session {sid} (heartbeat every {}s)", ping / 1000),
                send,
                ping_ms: if v2 { Some(ping.max(1000)) } else { None },
            }
        }
        "2" => SioIn::Reply(format!("3{rest}")),
        "3" | "5" | "6" => SioIn::Ignore,
        "1" => SioIn::Close("the server closed the Socket.IO session".into()),
        "4" => SioIn::Packet(rest.to_string()),
        _ => SioIn::Packet(frame.to_string()),
    }
}

/// Wait for the next client ping (Socket.IO 2 only); never fires otherwise.
async fn next_ping(iv: &mut Option<tokio::time::Interval>) {
    match iv {
        Some(i) => {
            i.tick().await;
        }
        None => std::future::pending::<()>().await,
    }
}

fn ws_registry() -> &'static Mutex<HashMap<String, mpsc::UnboundedSender<WsCmd>>> {
    static REG: OnceLock<Mutex<HashMap<String, mpsc::UnboundedSender<WsCmd>>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

/// SSE connections register a cancel sender BEFORE spawning the reader task, so
/// the task's self-removal on exit can never orphan an entry (dropping the
/// sender, e.g. from `sse_close`, cancels the task via its select! arm).
fn sse_registry() -> &'static Mutex<HashMap<String, mpsc::UnboundedSender<()>>> {
    static REG: OnceLock<Mutex<HashMap<String, mpsc::UnboundedSender<()>>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Build the handshake `Open` event from a freshly-connected stream.
fn open_event(conn_dns: DnsInfo, conn_tls: Option<TlsInfo>, connection: Connection, scheme: String, protocol: &str, status: Option<u16>, dns_ms: f64, tcp_ms: f64, tls_ms: f64) -> StreamEvent {
    let timings = Timings {
        dns_ms,
        tcp_ms,
        tls_ms,
        ttfb_ms: 0.0,
        download_ms: 0.0,
        total_ms: dns_ms + tcp_ms + tls_ms,
    };
    let network = NetworkInfo {
        dns: conn_dns,
        tls: conn_tls,
        connection,
        redirects: Vec::new(),
        hops: Vec::new(),
        request_size_bytes: 0,
        response_size_bytes: 0,
        scheme,
    };
    StreamEvent::Open {
        protocol: protocol.to_string(),
        status,
        timings,
        network,
    }
}

/// Resolve `{{variables}}` (incl. dynamic `{{$…}}` ones) with the same
/// substitution an HTTP send uses, so realtime requests honour the active
/// environment like everything else.
fn resolve(request: HttpRequest, variables: Option<HashMap<String, String>>) -> HttpRequest {
    crate::commands::substitute_request(&request, &variables.unwrap_or_default())
}

/// Collect the request's enabled headers + applied auth into a flat list.
fn flat_headers(req: &HttpRequest) -> Vec<(String, String)> {
    let mut headers: Vec<(String, String)> = Vec::new();
    for h in &req.headers {
        if h.enabled && !h.key.trim().is_empty() {
            headers.push((h.key.clone(), h.value.clone()));
        }
    }
    client::apply_auth(&req.auth, &mut headers);
    headers
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn ws_connect(
    request: HttpRequest,
    variables: Option<HashMap<String, String>>,
    on_event: Channel<StreamEvent>,
) -> Result<String, String> {
    let request = resolve(request, variables);
    let id = uuid::Uuid::new_v4().to_string();
    // Same URL rules as an HTTP send (enabled params and a query-param API key
    // appended), then coerced to ws:// or wss://.
    let built = client::build_url(&request).map_err(|e| format!("{e:#}"))?;
    let mut url = normalize_ws_url(built.as_str()).map_err(|e| format!("{e:#}"))?;
    let sio = request.mode == "socketio";
    let sio_v2 = request.socket_io.version == "v2";
    let sio_ns = sio_namespace(&url, &request.socket_io);
    let sio_auth = request.socket_io.auth.clone();
    if sio {
        if !sio_v2 && !sio_auth.trim().is_empty() {
            serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(sio_auth.trim())
                .map_err(|_| "The Socket.IO auth payload must be a JSON object, like {\"token\": \"…\"}.".to_string())?;
        }
        url = sio_url(url, &request.socket_io);
    }
    let is_tls = url.scheme() == "wss";

    let conn = stream::connect_stream(&url, is_tls, &request)
        .await
        .map_err(|e| format!("{e:#}"))?;
    let (dns, tls, mut connection, dns_ms, tcp_ms, tls_ms) =
        (conn.dns, conn.tls, conn.connection, conn.dns_ms, conn.tcp_ms, conn.tls_ms);
    connection.http_version = "WebSocket".to_string();

    // Build the client handshake request from the URL, then layer on user
    // headers + auth (Sec-WebSocket-* and Host are generated by tungstenite).
    let mut ws_req = url
        .as_str()
        .into_client_request()
        .map_err(|e| format!("invalid WebSocket request: {e}"))?;
    {
        let h = ws_req.headers_mut();
        for (k, v) in flat_headers(&request) {
            if let (Ok(name), Ok(val)) = (
                HeaderName::from_bytes(k.as_bytes()),
                HeaderValue::from_str(&v),
            ) {
                h.insert(name, val);
            }
        }
    }

    let (ws_stream, response) = tokio_tungstenite::client_async(ws_req, conn.stream)
        .await
        .map_err(|e| format!("WebSocket handshake failed: {e}"))?;

    let status = response.status().as_u16();
    let _ = on_event.send(open_event(
        dns, tls, connection, url.scheme().to_string(), if sio { "Socket.IO" } else { "WebSocket" }, Some(status), dns_ms, tcp_ms, tls_ms,
    ));

    let (mut write, mut read) = ws_stream.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<WsCmd>();
    ws_registry().lock().await.insert(id.clone(), tx);

    let ev = on_event.clone();
    let id_task = id.clone();
    tokio::spawn(async move {
        // Whether a terminal event (Closed/Error) was already emitted, so the
        // fallback below doesn't produce a duplicate "Closed" line.
        let mut announced = false;
        let mut ping: Option<tokio::time::Interval> = None;
        loop {
            tokio::select! {
                cmd = rx.recv() => match cmd {
                    Some(WsCmd::Text(t)) => {
                        // Socket.IO packets travel inside Engine.IO "message" frames.
                        let frame = if sio { format!("4{t}") } else { t.clone() };
                        if write.send(Message::Text(frame.into())).await.is_err() {
                            break;
                        }
                        let _ = ev.send(text_event("sent", t));
                    }
                    Some(WsCmd::Binary(b)) => {
                        let event = binary_event("sent", &b);
                        if write.send(Message::Binary(b.into())).await.is_err() {
                            break;
                        }
                        let _ = ev.send(event);
                    }
                    Some(WsCmd::Close) | None => {
                        let _ = write.send(Message::Close(None)).await;
                        break;
                    }
                },
                _ = next_ping(&mut ping) => {
                    if write.send(Message::Text("2".into())).await.is_err() {
                        break;
                    }
                }
                msg = read.next() => match msg {
                    Some(Ok(Message::Text(t))) => {
                        let s = t.to_string();
                        if !sio {
                            let _ = ev.send(text_event("received", s));
                            continue;
                        }
                        match sio_in(&s, &sio_ns, &sio_auth, sio_v2) {
                            SioIn::Open { info, send, ping_ms } => {
                                let _ = ev.send(StreamEvent::Info { message: info });
                                for f in send {
                                    if write.send(Message::Text(f.clone().into())).await.is_err() {
                                        break;
                                    }
                                    // Show the CONNECT packet like any sent packet.
                                    let _ = ev.send(text_event("sent", f[1..].to_string()));
                                }
                                if let Some(ms) = ping_ms {
                                    let mut iv = tokio::time::interval(std::time::Duration::from_millis(ms));
                                    iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                                    iv.tick().await; // the first tick is immediate
                                    ping = Some(iv);
                                }
                            }
                            SioIn::Reply(r) => {
                                if write.send(Message::Text(r.into())).await.is_err() {
                                    break;
                                }
                            }
                            SioIn::Packet(p) => {
                                let _ = ev.send(text_event("received", p));
                            }
                            SioIn::Close(reason) => {
                                let _ = ev.send(StreamEvent::Closed { reason });
                                announced = true;
                                break;
                            }
                            SioIn::Ignore => {}
                        }
                    }
                    Some(Ok(Message::Binary(b))) => {
                        let _ = ev.send(binary_event("received", &b));
                    }
                    Some(Ok(Message::Ping(_))) => {
                        let _ = ev.send(StreamEvent::Info { message: "ping ←".into() });
                    }
                    Some(Ok(Message::Pong(_))) => {
                        let _ = ev.send(StreamEvent::Info { message: "pong ←".into() });
                    }
                    Some(Ok(Message::Close(frame))) => {
                        let reason = frame
                            .map(|f| format!("{} {}", f.code, f.reason))
                            .unwrap_or_else(|| "closed by server".into());
                        let _ = ev.send(StreamEvent::Closed { reason });
                        announced = true;
                        break;
                    }
                    Some(Ok(Message::Frame(_))) => {}
                    Some(Err(e)) => {
                        let _ = ev.send(StreamEvent::Error { message: e.to_string() });
                        announced = true;
                        break;
                    }
                    None => break,
                },
            }
        }
        ws_registry().lock().await.remove(&id_task);
        if !announced {
            let _ = ev.send(StreamEvent::Closed { reason: "connection closed".into() });
        }
    });

    Ok(id)
}

/// Send a text frame, or (`binary`) the base64-encoded bytes in `text` as a
/// binary frame.
#[tauri::command]
pub async fn ws_send(id: String, text: String, binary: Option<bool>) -> Result<(), String> {
    let cmd = if binary.unwrap_or(false) {
        use base64::Engine as _;
        let clean: String = text.chars().filter(|c| !c.is_whitespace()).collect();
        WsCmd::Binary(
            base64::engine::general_purpose::STANDARD
                .decode(clean)
                .map_err(|_| "That isn't valid base64.".to_string())?,
        )
    } else {
        WsCmd::Text(text)
    };
    let reg = ws_registry().lock().await;
    match reg.get(&id) {
        Some(tx) => tx.send(cmd).map_err(|_| "connection is closed".to_string()),
        None => Err("no such connection".to_string()),
    }
}

#[tauri::command]
pub async fn ws_close(id: String) -> Result<(), String> {
    if let Some(tx) = ws_registry().lock().await.remove(&id) {
        let _ = tx.send(WsCmd::Close);
    }
    Ok(())
}

/// Coerce a user-entered URL into a ws:// or wss:// URL.
fn normalize_ws_url(raw: &str) -> anyhow::Result<Url> {
    let raw = raw.trim();
    // Only rewrite the SCHEME prefix — not an http(s):// that appears inside the
    // path or query (e.g. a redirect-target query parameter).
    let with_scheme = if let Some(rest) = raw.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = raw.strip_prefix("http://") {
        format!("ws://{rest}")
    } else if raw.contains("://") {
        raw.to_string()
    } else {
        format!("wss://{raw}")
    };
    let url = Url::parse(&with_scheme)?;
    if url.scheme() != "ws" && url.scheme() != "wss" {
        anyhow::bail!("WebSocket URL must use ws:// or wss://");
    }
    Ok(url)
}

// ---------------------------------------------------------------------------
// Server-Sent Events (SSE)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn sse_connect(
    request: HttpRequest,
    variables: Option<HashMap<String, String>>,
    on_event: Channel<StreamEvent>,
) -> Result<String, String> {
    let request = resolve(request, variables);
    let id = uuid::Uuid::new_v4().to_string();
    let built = client::build_url(&request).map_err(|e| format!("{e:#}"))?;
    let url = normalize_http_url(built.as_str()).map_err(|e| format!("{e:#}"))?;
    let is_tls = url.scheme() == "https";

    let conn = stream::connect_stream(&url, is_tls, &request)
        .await
        .map_err(|e| format!("{e:#}"))?;
    let (dns, tls, mut connection, dns_ms, tcp_ms, tls_ms) =
        (conn.dns, conn.tls, conn.connection, conn.dns_ms, conn.tcp_ms, conn.tls_ms);

    // HTTP/1.1 over the instrumented stream.
    let (mut sender, http_conn) = hyper::client::conn::http1::handshake(TokioIo::new(conn.stream))
        .await
        .map_err(|e| format!("HTTP handshake failed: {e}"))?;
    tokio::spawn(async move {
        let _ = http_conn.await;
    });

    // Method + body as authored: many event streams are POST (e.g. streaming
    // LLM APIs). Headers, body, default Content-Type and auth (incl. SigV4) are
    // built exactly as an HTTP send builds them. GET/HEAD carry no body, so
    // prepare those as body-less (no stray Content-Type; signatures match).
    let mut method = request.method.trim().to_uppercase();
    if method.is_empty() {
        method = "GET".into();
    }
    let to_prepare = if method == "GET" || method == "HEAD" {
        let mut r = request.clone();
        r.body = Default::default();
        r
    } else {
        request.clone()
    };
    let prepared = client::prepare_request(&to_prepare).map_err(|e| format!("{e:#}"))?;
    let mut headers = prepared.headers;
    if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("accept")) {
        headers.push(("Accept".into(), "text/event-stream".into()));
    }
    let hyper_req = client::build_hyper_request(&url, &method, &headers, prepared.body, false)
        .map_err(|e| format!("{e:#}"))?;

    sender
        .ready()
        .await
        .map_err(|e| format!("connection not ready: {e}"))?;
    let resp = sender
        .send_request(hyper_req)
        .await
        .map_err(|e| format!("SSE request failed: {e}"))?;
    let status = resp.status().as_u16();
    connection.http_version = format!("{:?}", resp.version());

    let _ = on_event.send(open_event(
        dns, tls, connection, url.scheme().to_string(), "SSE", Some(status), dns_ms, tcp_ms, tls_ms,
    ));

    // Register a cancel sender BEFORE spawning the reader (so the task's
    // self-removal on exit can't orphan an entry), mirroring the WebSocket path.
    let (cancel_tx, mut cancel_rx) = mpsc::unbounded_channel::<()>();
    sse_registry().lock().await.insert(id.clone(), cancel_tx);

    let mut body = resp.into_body();
    let ev = on_event.clone();
    let id_task = id.clone();
    tokio::spawn(async move {
        // Accumulate RAW bytes and decode only COMPLETE events, so a multibyte
        // UTF-8 character split across HTTP frames is never corrupted. Capped so
        // a never-terminated stream can't grow without bound.
        const SSE_BUF_CAP: usize = 8 * 1024 * 1024;
        let mut buf: Vec<u8> = Vec::new();
        loop {
            tokio::select! {
                _ = cancel_rx.recv() => break, // sender dropped by sse_close
                frame = body.frame() => match frame {
                    Some(Ok(fr)) => {
                        if let Ok(chunk) = fr.into_data() {
                            buf.extend_from_slice(&chunk);
                            while let Some((end, sep)) = sse_event_boundary(&buf) {
                                let block = String::from_utf8_lossy(&buf[..end])
                                    .replace("\r\n", "\n")
                                    .replace('\r', "\n");
                                buf.drain(..end + sep);
                                if let Some((data, is_info)) = parse_sse_event(&block) {
                                    let _ = ev.send(if is_info {
                                        StreamEvent::Info { message: data }
                                    } else {
                                        text_event("received", data)
                                    });
                                }
                            }
                            if buf.len() > SSE_BUF_CAP {
                                let _ = ev.send(StreamEvent::Error {
                                    message: "SSE event exceeded the buffer cap; stream reset".into(),
                                });
                                buf.clear();
                            }
                        }
                    }
                    Some(Err(e)) => {
                        let _ = ev.send(StreamEvent::Error { message: e.to_string() });
                        break;
                    }
                    None => {
                        let _ = ev.send(StreamEvent::Closed { reason: "stream ended".into() });
                        break;
                    }
                },
            }
        }
        sse_registry().lock().await.remove(&id_task);
    });

    Ok(id)
}

/// Find the first complete SSE event in `buf`. Events are separated by a blank
/// line, which may be `\n\n`, `\r\n\r\n`, or `\r\r`. Returns `(event_len,
/// separator_len)` — bytes `[0, event_len)` are the event, and `event_len +
/// separator_len` bytes should be consumed.
fn sse_event_boundary(buf: &[u8]) -> Option<(usize, usize)> {
    let n = buf.len();
    let mut i = 0;
    while i + 1 < n {
        if buf[i] == b'\n' && buf[i + 1] == b'\n' {
            return Some((i, 2));
        }
        if buf[i] == b'\r' {
            if i + 3 < n && buf[i + 1] == b'\n' && buf[i + 2] == b'\r' && buf[i + 3] == b'\n' {
                return Some((i, 4));
            }
            if buf[i + 1] == b'\r' {
                return Some((i, 2));
            }
        }
        i += 1;
    }
    None
}

#[tauri::command]
pub async fn sse_close(id: String) -> Result<(), String> {
    // Removing the entry drops the cancel sender; the reader task's select! arm
    // on `cancel_rx.recv()` then fires (returns None) and the task exits.
    sse_registry().lock().await.remove(&id);
    Ok(())
}

/// Parse one SSE event block. Returns `(text, is_info)` where `is_info` marks a
/// comment/retry line rather than a data payload. `None` for empty blocks.
fn parse_sse_event(raw: &str) -> Option<(String, bool)> {
    let mut data_lines: Vec<String> = Vec::new();
    let mut event_name: Option<String> = None;
    let mut comment: Option<String> = None;
    for line in raw.split('\n') {
        if line.is_empty() {
            continue;
        }
        if let Some(c) = line.strip_prefix(':') {
            comment = Some(c.trim().to_string());
        } else if let Some(d) = line.strip_prefix("data:") {
            data_lines.push(d.strip_prefix(' ').unwrap_or(d).to_string());
        } else if let Some(e) = line.strip_prefix("event:") {
            event_name = Some(e.trim().to_string());
        }
    }
    if !data_lines.is_empty() {
        let data = data_lines.join("\n");
        return Some((
            match event_name {
                Some(e) => format!("[{e}] {data}"),
                None => data,
            },
            false,
        ));
    }
    comment.map(|c| (format!(": {c}"), true))
}

/// Coerce a user-entered URL into an http:// or https:// URL.
fn normalize_http_url(raw: &str) -> anyhow::Result<Url> {
    let raw = raw.trim();
    let with_scheme = if raw.contains("://") {
        raw.to_string()
    } else {
        format!("https://{raw}")
    };
    let url = Url::parse(&with_scheme)?;
    if url.scheme() != "http" && url.scheme() != "https" {
        anyhow::bail!("SSE URL must use http:// or https://");
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req_from(json: &str) -> HttpRequest {
        serde_json::from_str(json).expect("valid request json")
    }

    fn sio_opts(json: &str) -> crate::model::SocketIoOptions {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn socketio_url_namespace_and_packets() {
        let u = |s: &str| Url::parse(s).unwrap();
        let none = sio_opts("{}");
        assert_eq!(sio_url(u("ws://h:3000/admin?token=1"), &none).as_str(), "ws://h:3000/socket.io/?token=1&EIO=4&transport=websocket");
        assert_eq!(sio_url(u("wss://h/?EIO=9"), &sio_opts(r#"{"path":"/rt/","version":"v2"}"#)).as_str(), "wss://h/rt/?EIO=3&transport=websocket");
        assert_eq!(sio_namespace(&u("ws://h/admin"), &none), "/admin", "the URL path is the namespace");
        assert_eq!(sio_namespace(&u("ws://h/"), &none), "/");
        assert_eq!(sio_namespace(&u("ws://h/admin"), &sio_opts(r#"{"namespace":"chat"}"#)), "/chat", "an explicit namespace wins");
        assert_eq!(sio_connect_packet("/", "", false), "40");
        assert_eq!(sio_connect_packet("/admin", r#"{"t":1}"#, false), r#"40/admin,{"t":1}"#);
        assert_eq!(sio_connect_packet("/admin", r#"{"t":1}"#, true), "40/admin,", "no auth payload in v2");
        let open = r#"0{"sid":"abc","pingInterval":25000}"#;
        assert_eq!(sio_in(open, "/", "", false), SioIn::Open { info: "Engine.IO session abc (heartbeat every 25s)".into(), send: vec!["40".into()], ping_ms: None });
        assert_eq!(sio_in(open, "/", "", true), SioIn::Open { info: "Engine.IO session abc (heartbeat every 25s)".into(), send: vec![], ping_ms: Some(25_000) }, "v2 joins / by itself and pings");
        assert_eq!(sio_in("2", "/", "", false), SioIn::Reply("3".into()));
        assert_eq!(sio_in("2probe", "/", "", false), SioIn::Reply("3probe".into()));
        assert_eq!(sio_in(r#"42["a",1]"#, "/", "", false), SioIn::Packet(r#"2["a",1]"#.into()));
        assert_eq!(sio_in("6", "/", "", false), SioIn::Ignore);
        assert!(matches!(sio_in("1", "/", "", false), SioIn::Close(_)));
        assert_eq!(sio_in("", "/", "", false), SioIn::Packet(String::new()));
    }

    /// A fake Socket.IO v4 server: handshake, namespace CONNECT with auth,
    /// server ping, events both ways, a binary frame each way, then close.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn socketio_session_end_to_end() {
        use std::sync::Arc;
        use tauri::ipc::{Channel, InvokeResponseBody};
        use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (seen_tx, mut seen_rx) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let tx = seen_tx.clone();
            let mut ws = tokio_tungstenite::accept_hdr_async(sock, move |req: &Request, resp: Response| {
                let _ = tx.send(req.uri().to_string());
                Ok(resp)
            })
            .await
            .unwrap();
            ws.send(Message::Text(r#"0{"sid":"abc","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}"#.into())).await.unwrap();
            let recv = |m: Option<Result<Message, _>>| match m {
                Some(Ok(Message::Text(t))) => t.to_string(),
                Some(Ok(Message::Binary(b))) => format!("bin:{:?}", b.to_vec()),
                other => format!("other:{other:?}"),
            };
            let connect = recv(ws.next().await);
            let _ = seen_tx.send(connect);
            ws.send(Message::Text(r#"40/admin,{"sid":"s1"}"#.into())).await.unwrap();
            ws.send(Message::Text("2".into())).await.unwrap();
            let pong = recv(ws.next().await);
            let _ = seen_tx.send(pong);
            ws.send(Message::Text(r#"42/admin,["hello","world"]"#.into())).await.unwrap();
            let emit = recv(ws.next().await);
            let _ = seen_tx.send(emit);
            let bin = recv(ws.next().await);
            let _ = seen_tx.send(bin);
            ws.send(Message::Binary(vec![0u8, 1, 2, 255].into())).await.unwrap();
            ws.send(Message::Text("1".into())).await.unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        });
        let events = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = events.clone();
        let ch: Channel<StreamEvent> = Channel::new(move |body| {
            if let InvokeResponseBody::Json(s) = body {
                sink.lock().unwrap().push(s);
            }
            Ok(())
        });
        let req = req_from(&format!(r#"{{"url":"http://127.0.0.1:{port}/admin","mode":"socketio","socketIo":{{"auth":"{{\"token\":\"t\"}}"}}}}"#));
        let id = ws_connect(req, None, ch).await.expect("connect");
        let wait_for = |needle: &'static str| {
            let events = events.clone();
            async move {
                for _ in 0..100 {
                    if events.lock().unwrap().iter().any(|e| e.contains(needle)) {
                        return true;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                }
                false
            }
        };
        assert!(wait_for("hello").await, "event received: {:?}", events.lock().unwrap());
        ws_send(id.clone(), r#"2/admin,["chat",1]"#.into(), None).await.unwrap();
        ws_send(id.clone(), "AAEC/w==".into(), Some(true)).await.unwrap();
        assert!(ws_send(id.clone(), "not base64!".into(), Some(true)).await.unwrap_err().contains("base64"));
        let mut seen = Vec::new();
        for _ in 0..5 {
            seen.push(tokio::time::timeout(std::time::Duration::from_secs(3), seen_rx.recv()).await.unwrap().unwrap());
        }
        assert_eq!(seen[0], "/socket.io/?EIO=4&transport=websocket");
        assert_eq!(seen[1], r#"40/admin,{"token":"t"}"#, "namespace CONNECT carries the auth payload");
        assert_eq!(seen[2], "3", "server ping answered");
        assert_eq!(seen[3], r#"42/admin,["chat",1]"#, "emits are wrapped in an Engine.IO message");
        assert_eq!(seen[4], "bin:[0, 1, 2, 255]");
        assert!(wait_for("closed the Socket.IO session").await);
        let ev = events.lock().unwrap().join("\n");
        assert!(ev.contains(r#""protocol":"Socket.IO""#), "{ev}");
        assert!(ev.contains("Engine.IO session abc"), "{ev}");
        assert!(ev.contains(r#""data":"0/admin,{\"sid\":\"s1\"}""#), "namespace CONNECT reply forwarded: {ev}");
        assert!(ev.contains(r#""base64":"AAEC/w==""#), "binary carried as base64: {ev}");
        assert!(!ev.contains(r#""data":"3""#) && !ev.contains(r#""data":"2""#), "heartbeats stay out of the log");
    }

    #[test]
    fn ws_url_resolves_vars_and_appends_enabled_params() {
        let mut vars = HashMap::new();
        vars.insert("host".to_string(), "echo.example.com".to_string());
        vars.insert("tok".to_string(), "abc".to_string());
        let req = resolve(
            req_from(
                r#"{"url":"{{host}}/socket","queryParams":[
                    {"enabled":true,"key":"token","value":"{{tok}}"},
                    {"enabled":false,"key":"off","value":"x"}]}"#,
            ),
            Some(vars),
        );
        let built = client::build_url(&req).unwrap();
        let url = normalize_ws_url(built.as_str()).unwrap();
        assert_eq!(url.as_str(), "wss://echo.example.com/socket?token=abc");
    }

    #[test]
    fn realtime_resolves_dynamic_vars_without_an_environment() {
        let req = resolve(req_from(r#"{"url":"wss://x.example.com/{{$timestamp}}"}"#), None);
        let tail = req.url.rsplit('/').next().unwrap();
        assert!(tail.chars().all(|c| c.is_ascii_digit()) && !tail.is_empty(), "url={}", req.url);
    }

    #[test]
    fn sse_http_url_keeps_scheme_and_params() {
        let req = req_from(
            r#"{"url":"http://localhost:8080/events","queryParams":[{"enabled":true,"key":"since","value":"5"}]}"#,
        );
        let built = client::build_url(&req).unwrap();
        let url = normalize_http_url(built.as_str()).unwrap();
        assert_eq!(url.as_str(), "http://localhost:8080/events?since=5");
    }

    #[test]
    fn sse_boundary_detects_separators() {
        assert_eq!(sse_event_boundary(b"data: x\n\nrest"), Some((7, 2)));
        assert_eq!(sse_event_boundary(b"data: x\r\n\r\nrest"), Some((7, 4)));
        assert_eq!(sse_event_boundary(b"data: x\r\rrest"), Some((7, 2)));
        assert_eq!(sse_event_boundary(b"data: incomplete\n"), None);
        assert_eq!(sse_event_boundary(b""), None);
    }

    #[test]
    fn sse_multibyte_not_corrupted_across_frames() {
        // "€" = E2 82 AC split across two frames; decoding the COMPLETE event
        // (after the boundary) must preserve it.
        let mut buf: Vec<u8> = Vec::new();
        buf.extend_from_slice(b"data: \xE2"); // frame 1 ends mid-character
        buf.extend_from_slice(b"\x82\xAC\n\n"); // frame 2 completes it + terminator
        let (end, sep) = sse_event_boundary(&buf).unwrap();
        let block = String::from_utf8_lossy(&buf[..end]);
        assert_eq!(block, "data: €");
        assert_eq!(end + sep, buf.len());
    }

    #[test]
    fn ws_url_only_rewrites_scheme() {
        // An embedded http:// in the query must NOT be rewritten.
        let u = normalize_ws_url("https://h/cb?u=http://x").unwrap();
        assert_eq!(u.scheme(), "wss");
        assert!(u.as_str().contains("u=http://x"));
    }
}
