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
    Message {
        direction: String,
        data: String,
        bytes: usize,
        binary: bool,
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
    Close,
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
    let url = normalize_ws_url(built.as_str()).map_err(|e| format!("{e:#}"))?;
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
        dns, tls, connection, url.scheme().to_string(), "WebSocket", Some(status), dns_ms, tcp_ms, tls_ms,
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
        loop {
            tokio::select! {
                cmd = rx.recv() => match cmd {
                    Some(WsCmd::Text(t)) => {
                        let bytes = t.len();
                        if write.send(Message::Text(t.clone().into())).await.is_err() {
                            break;
                        }
                        let _ = ev.send(StreamEvent::Message {
                            direction: "sent".into(),
                            data: t,
                            bytes,
                            binary: false,
                        });
                    }
                    Some(WsCmd::Close) | None => {
                        let _ = write.send(Message::Close(None)).await;
                        break;
                    }
                },
                msg = read.next() => match msg {
                    Some(Ok(Message::Text(t))) => {
                        let s = t.to_string();
                        let _ = ev.send(StreamEvent::Message {
                            direction: "received".into(),
                            bytes: s.len(),
                            data: s,
                            binary: false,
                        });
                    }
                    Some(Ok(Message::Binary(b))) => {
                        let n = b.len();
                        let _ = ev.send(StreamEvent::Message {
                            direction: "received".into(),
                            data: format!("<{n} bytes binary>"),
                            bytes: n,
                            binary: true,
                        });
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

#[tauri::command]
pub async fn ws_send(id: String, text: String) -> Result<(), String> {
    let reg = ws_registry().lock().await;
    match reg.get(&id) {
        Some(tx) => tx
            .send(WsCmd::Text(text))
            .map_err(|_| "connection is closed".to_string()),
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
                                        StreamEvent::Message {
                                            direction: "received".into(),
                                            bytes: data.len(),
                                            data,
                                            binary: false,
                                        }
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
