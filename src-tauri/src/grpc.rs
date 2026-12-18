//! gRPC over HTTP/2: Pulse's own connector (proxy, TLS settings, client
//! certificates, CA certificates) carries length-prefixed protobuf messages
//! to `/package.Service/Method` and reads the reply messages plus the
//! `grpc-status` trailers. Messages cross this boundary as base64 protobuf
//! bytes: the UI turns JSON into protobuf (and back) from the .proto files
//! or the server's reflection, so this side stays schema-free.

use crate::model::HttpRequest;
use crate::net::{client, stream};
use base64::Engine as _;
use bytes::{Buf, Bytes, BytesMut};
use hyper::body::{Body, Frame, Incoming};
use hyper_util::rt::{TokioExecutor, TokioIo};
use serde::Serialize;
use std::collections::HashMap;
use std::convert::Infallible;
use std::io::Read;
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;
use tokio::sync::mpsc;
use url::Url;

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

/// The request body: messages pushed by `grpc_send`; dropping the sender
/// ends the stream (the client's half-close).
struct ChannelBody {
    rx: mpsc::UnboundedReceiver<Bytes>,
}

impl Body for ChannelBody {
    type Data = Bytes;
    type Error = Infallible;
    fn poll_frame(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
        self.rx.poll_recv(cx).map(|o| o.map(|b| Ok(Frame::data(b))))
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum GrpcEvent {
    /// Connected; the call is open.
    Open { http_version: String, remote_addr: String, tls: bool, ms: f64 },
    /// The server's response headers (initial metadata).
    Headers { metadata: Vec<(String, String)> },
    /// One reply message (protobuf bytes, base64).
    Message { data: String, size: usize, ms: f64 },
    /// The call finished: status code and the trailers.
    End { code: u32, status: String, message: String, trailers: Vec<(String, String)>, ms: f64 },
}

pub fn code_name(code: u32) -> &'static str {
    match code {
        0 => "OK",
        1 => "CANCELLED",
        2 => "UNKNOWN",
        3 => "INVALID_ARGUMENT",
        4 => "DEADLINE_EXCEEDED",
        5 => "NOT_FOUND",
        6 => "ALREADY_EXISTS",
        7 => "PERMISSION_DENIED",
        8 => "RESOURCE_EXHAUSTED",
        9 => "FAILED_PRECONDITION",
        10 => "ABORTED",
        11 => "OUT_OF_RANGE",
        12 => "UNIMPLEMENTED",
        13 => "INTERNAL",
        14 => "UNAVAILABLE",
        15 => "DATA_LOSS",
        16 => "UNAUTHENTICATED",
        _ => "UNKNOWN",
    }
}

fn end(code: u32, message: impl Into<String>, trailers: Vec<(String, String)>, started: Instant) -> GrpcEvent {
    GrpcEvent::End { code, status: code_name(code).into(), message: message.into(), trailers, ms: started.elapsed().as_secs_f64() * 1000.0 }
}

/// The gRPC code for an HTTP status that isn't 200 (gRPC's HTTP mapping).
fn http_to_code(status: u16) -> u32 {
    match status {
        400 => 13,
        401 => 16,
        403 => 7,
        404 => 12,
        429 | 502 | 503 | 504 => 14,
        _ => 2,
    }
}

/// Where to connect: "host:port", "grpc://…" (plaintext) or "grpcs://…"
/// (TLS); http(s):// work too. Without a scheme, port 443 means TLS.
/// Returns the connect URL (http/https) and whether it's TLS.
pub fn parse_target(raw: &str) -> Result<(Url, bool), String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("Enter the server address, like localhost:50051 or grpcs://api.example.com.".into());
    }
    let (rest, tls) = match s.split_once("://") {
        Some((scheme, rest)) => match scheme.to_ascii_lowercase().as_str() {
            "grpcs" | "https" => (rest, Some(true)),
            "grpc" | "http" => (rest, Some(false)),
            other => return Err(format!("Use grpc:// or grpcs:// for a gRPC server (not {other}://).")),
        },
        None => (s, None),
    };
    // Only the authority matters; a path the user pasted is ignored.
    let authority = rest.split('/').next().unwrap_or("").trim();
    if authority.is_empty() {
        return Err("The server address has no host.".into());
    }
    // A scheme without a default port, so an explicit :80 or :443 is kept.
    let probe = Url::parse(&format!("grpc://{authority}")).map_err(|e| format!("That server address isn't valid: {e}"))?;
    let port = probe.port();
    let tls = tls.unwrap_or(port.is_none() || port == Some(443));
    let scheme = if tls { "https" } else { "http" };
    let port = port.unwrap_or(if tls { 443 } else { 80 });
    let host = probe.host_str().ok_or("The server address has no host.")?.to_string();
    let url = Url::parse(&format!("{scheme}://{host}:{port}/")).map_err(|e| e.to_string())?;
    Ok((url, tls))
}

/// Request metadata: Content-Type and TE for gRPC, the user's headers, and auth.
fn metadata(req: &HttpRequest, deadline: Option<Duration>) -> Vec<(String, String)> {
    let mut user: Vec<(String, String)> = req
        .headers
        .iter()
        .filter(|h| h.enabled && !h.key.trim().is_empty())
        .map(|h| (h.key.trim().to_ascii_lowercase(), h.value.clone()))
        .collect();
    client::apply_auth(&req.auth, &mut user);
    let reserved = ["content-type", "te", "host", "connection", "grpc-timeout", "content-length", "transfer-encoding"];
    let mut out = vec![
        ("content-type".to_string(), "application/grpc".to_string()),
        ("te".to_string(), "trailers".to_string()),
        ("grpc-accept-encoding".to_string(), "gzip".to_string()),
    ];
    if let Some(d) = deadline {
        out.push(("grpc-timeout".into(), format!("{}m", d.as_millis().clamp(1, 99_999_999))));
    }
    if !user.iter().any(|(k, _)| k.eq_ignore_ascii_case("user-agent")) {
        out.push(("user-agent".into(), format!("grpc-pulse/{}", env!("CARGO_PKG_VERSION"))));
    }
    for (k, v) in user {
        let k = k.to_ascii_lowercase();
        if !reserved.contains(&k.as_str()) {
            out.push((k, v));
        }
    }
    out
}

/// Frame one protobuf message: no compression, 4-byte big-endian length.
pub fn frame(msg: &[u8]) -> Bytes {
    let mut b = BytesMut::with_capacity(5 + msg.len());
    b.extend_from_slice(&[0]);
    b.extend_from_slice(&(msg.len() as u32).to_be_bytes());
    b.extend_from_slice(msg);
    b.freeze()
}

/// Take one whole message off the front of `buf` (None until it's complete).
pub fn take_message(buf: &mut BytesMut, encoding: &str, limit: usize) -> Result<Option<Vec<u8>>, String> {
    if buf.len() < 5 {
        return Ok(None);
    }
    let compressed = buf[0] == 1;
    let len = u32::from_be_bytes([buf[1], buf[2], buf[3], buf[4]]) as usize;
    if buf.len() < 5 + len {
        return Ok(None);
    }
    buf.advance(5);
    let payload = buf.split_to(len).to_vec();
    if !compressed {
        return Ok(Some(payload));
    }
    let mut out = Vec::new();
    let cap = limit as u64 + 1;
    let read = match encoding {
        "gzip" => flate2::read::GzDecoder::new(&payload[..]).take(cap).read_to_end(&mut out),
        "deflate" => flate2::read::ZlibDecoder::new(&payload[..]).take(cap).read_to_end(&mut out),
        "" | "identity" => return Err("The server sent a compressed message without saying how it was compressed.".into()),
        other => return Err(format!("The server compressed a message with {other}, which Pulse can't read.")),
    };
    read.map_err(|e| format!("Couldn't decompress a message: {e}"))?;
    if out.len() > limit {
        return Err(format!("A reply message is larger than the {} MB limit once decompressed — raise it in Settings → Responses.", limit / (1024 * 1024)));
    }
    Ok(Some(out))
}

fn pct_decode(s: &str) -> String {
    let b = s.as_bytes();
    let hex = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(h << 4 | l);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn pairs(h: &http::HeaderMap) -> Vec<(String, String)> {
    h.iter()
        .map(|(k, v)| {
            let val = match v.to_str() {
                Ok(s) => s.to_string(),
                Err(_) => B64.encode(v.as_bytes()),
            };
            (k.as_str().to_string(), val)
        })
        .collect()
}

/// The status in a header block (the trailers, or a trailers-only reply).
fn status_of(h: &http::HeaderMap, started: Instant) -> Option<GrpcEvent> {
    let code = h.get("grpc-status")?.to_str().ok()?.trim().parse::<u32>().ok()?;
    let message = h.get("grpc-message").and_then(|v| v.to_str().ok()).map(pct_decode).unwrap_or_default();
    Some(end(code, message, pairs(h), started))
}

/// An error with its causes ("connection error: frame with invalid size").
fn chain(e: &dyn std::error::Error) -> String {
    let mut out = e.to_string();
    let mut src = e.source();
    while let Some(s) = src {
        let t = s.to_string();
        if !out.contains(&t) {
            out.push_str(": ");
            out.push_str(&t);
        }
        src = s.source();
    }
    out
}

/// A readable reason for a failure before the reply started, with a hint for
/// the usual mix-up between TLS and plaintext servers.
fn connect_hint(err: &str, tls: bool) -> String {
    let lower = err.to_ascii_lowercase();
    if tls && (lower.contains("corrupt message") || lower.contains("invalidcontenttype") || lower.contains("wrong version") || lower.contains("record overflow")) {
        return format!("{err} — the server doesn't seem to use TLS; try grpc://host:port (plaintext).");
    }
    if !tls && (lower.contains("frame with invalid size") || lower.contains("connection error") || lower.contains("connection reset") || lower.contains("broken pipe") || lower.contains("connection closed") || lower.contains("unexpected eof") || lower.contains("protocol error")) {
        return format!("{err} — if the server uses TLS, try grpcs://host:port.");
    }
    err.to_string()
}

struct Opened {
    tx: mpsc::UnboundedSender<Bytes>,
    response: Pin<Box<dyn std::future::Future<Output = Result<http::Response<Incoming>, hyper::Error>> + Send>>,
    open: GrpcEvent,
    tls: bool,
}

async fn open(req: &HttpRequest, path: &str, deadline: Option<Duration>) -> Result<Opened, String> {
    let (url, tls) = parse_target(&req.url)?;
    let path = path.trim().trim_start_matches('/');
    if !path.contains('/') || path.ends_with('/') {
        return Err("Pick a method (package.Service/Method).".into());
    }
    let started = Instant::now();
    let (conn, is_h2) = stream::connect_stream_h2(&url, tls, req).await.map_err(|e| connect_hint(&format!("{e:#}"), tls))?;
    if tls && !is_h2 {
        return Err("The server didn't agree to HTTP/2 during the TLS handshake, and gRPC needs HTTP/2. Check the address and port.".into());
    }
    let remote = conn.connection.remote_addr.clone().unwrap_or_default();
    let (mut sender, connection) = hyper::client::conn::http2::Builder::new(TokioExecutor::new())
        .timer(hyper_util::rt::TokioTimer::new())
        .keep_alive_interval(Duration::from_secs(30))
        .keep_alive_while_idle(true)
        .handshake::<_, ChannelBody>(TokioIo::new(conn.stream))
        .await
        .map_err(|e| connect_hint(&format!("HTTP/2 handshake failed: {}", chain(&e)), tls))?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let (tx, rx) = mpsc::unbounded_channel::<Bytes>();
    let authority = match url.port() {
        Some(p) => format!("{}:{p}", url.host_str().unwrap_or("")),
        None => url.host_str().unwrap_or("").to_string(),
    };
    let uri = format!("{}://{authority}/{path}", url.scheme());
    let mut builder = http::Request::builder().method("POST").uri(&uri).version(http::Version::HTTP_2);
    for (k, v) in metadata(req, deadline) {
        let (Ok(name), Ok(val)) = (http::HeaderName::from_bytes(k.as_bytes()), http::HeaderValue::from_str(&v)) else {
            return Err(format!("The metadata {k} has a value that can't be sent (line breaks or other control characters)."));
        };
        builder = builder.header(name, val);
    }
    let request = builder.body(ChannelBody { rx }).map_err(|e| format!("Couldn't build the request: {e}"))?;
    sender.ready().await.map_err(|e| connect_hint(&format!("The connection closed: {}", chain(&e)), tls))?;
    let fut = sender.send_request(request);
    // Keep the sender alive as long as the response is pending.
    let response = Box::pin(async move {
        let _keep = sender;
        fut.await
    });
    Ok(Opened {
        tx,
        response,
        open: GrpcEvent::Open { http_version: "HTTP/2".into(), remote_addr: remote, tls, ms: started.elapsed().as_secs_f64() * 1000.0 },
        tls,
    })
}

/// Read the reply: headers, each message, then the status. Every event goes
/// to `emit`; the last one is always an `End`.
async fn drive(
    response: Pin<Box<dyn std::future::Future<Output = Result<http::Response<Incoming>, hyper::Error>> + Send>>,
    tls: bool,
    started: Instant,
    emit: &mut (dyn FnMut(GrpcEvent) -> bool + Send),
) {
    use http_body_util::BodyExt;
    let resp = match response.await {
        Ok(r) => r,
        Err(e) => {
            let msg = connect_hint(&format!("The call failed: {}", chain(&e)), tls);
            emit(end(14, msg, vec![], started));
            return;
        }
    };
    let (parts, mut body) = resp.into_parts();
    if parts.status != http::StatusCode::OK {
        let s = parts.status.as_u16();
        let reason = parts.status.canonical_reason().map(|r| format!(" {r}")).unwrap_or_default();
        emit(status_of(&parts.headers, started).unwrap_or_else(|| end(http_to_code(s), format!("The server answered HTTP {s}{reason} instead of a gRPC reply."), pairs(&parts.headers), started)));
        return;
    }
    let ctype = parts.headers.get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    if let Some(st) = status_of(&parts.headers, started) {
        // Trailers-only: the status came with the headers and there's no body.
        emit(st);
        return;
    }
    if !ctype.starts_with("application/grpc") {
        emit(end(2, format!("The server answered with content-type \"{ctype}\", not gRPC. Is this a gRPC endpoint?"), pairs(&parts.headers), started));
        return;
    }
    if !emit(GrpcEvent::Headers { metadata: pairs(&parts.headers) }) {
        return;
    }
    let encoding = parts.headers.get("grpc-encoding").and_then(|v| v.to_str().ok()).unwrap_or("").trim().to_ascii_lowercase();
    let limit = crate::net::settings::max_response_bytes();
    let mut buf = BytesMut::new();
    let mut trailers: Option<http::HeaderMap> = None;
    loop {
        match body.frame().await {
            None => break,
            Some(Err(e)) => {
                let text = chain(&e);
                // h2 words a CANCEL reset as "stream no longer needed".
                let code = if text.contains("CANCEL") || text.contains("no longer needed") { 1 } else { 14 };
                emit(end(code, format!("The stream broke: {text}"), vec![], started));
                return;
            }
            Some(Ok(frame)) => {
                let frame = match frame.into_data() {
                    Ok(data) => {
                        buf.extend_from_slice(&data);
                        if let Some(max) = limit {
                            if buf.len() > max {
                                emit(end(8, format!("A reply message is larger than the {} MB limit — raise it in Settings → Responses.", max / (1024 * 1024)), vec![], started));
                                return;
                            }
                        }
                        loop {
                            match take_message(&mut buf, &encoding, limit.unwrap_or(1024 * 1024 * 1024)) {
                                Ok(Some(m)) => {
                                    // Nobody is listening any more (the window reloaded): stop reading.
                                    if !emit(GrpcEvent::Message { size: m.len(), data: B64.encode(&m), ms: started.elapsed().as_secs_f64() * 1000.0 }) {
                                        return;
                                    }
                                }
                                Ok(None) => break,
                                Err(e) => {
                                    emit(end(13, e, vec![], started));
                                    return;
                                }
                            }
                        }
                        continue;
                    }
                    Err(f) => f,
                };
                if let Ok(t) = frame.into_trailers() {
                    trailers = Some(t);
                }
            }
        }
    }
    if !buf.is_empty() {
        emit(end(13, "The server ended the stream in the middle of a message.", vec![], started));
        return;
    }
    match trailers.as_ref().and_then(|t| status_of(t, started)) {
        Some(st) => emit(st),
        None => emit(end(2, "The server closed the stream without a grpc-status.", trailers.as_ref().map(pairs).unwrap_or_default(), started)),
    };
}

fn resolve(request: HttpRequest, variables: Option<HashMap<String, String>>) -> HttpRequest {
    crate::commands::substitute_request(&request, &variables.unwrap_or_default())
}

fn decode_b64(s: &str) -> Result<Vec<u8>, String> {
    B64.decode(s.trim()).map_err(|_| "A message wasn't valid base64.".to_string())
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct GrpcResult {
    pub events: Vec<GrpcEvent>,
}

/// Send every message, half-close, and collect the whole reply (unary calls,
/// short streams and server reflection). Bounded by the request timeout.
#[tauri::command]
pub async fn grpc_call(
    request: HttpRequest,
    variables: Option<HashMap<String, String>>,
    path: String,
    messages: Vec<String>,
) -> Result<GrpcResult, String> {
    let request = resolve(request, variables);
    call(&request, &path, messages).await
}

pub async fn call(request: &HttpRequest, path: &str, messages: Vec<String>) -> Result<GrpcResult, String> {
    let deadline = (request.timeout_ms > 0).then(|| Duration::from_millis(request.timeout_ms));
    let started = Instant::now();
    let opened = open(request, path, deadline).await?;
    let mut events = vec![opened.open.clone()];
    for m in &messages {
        let _ = opened.tx.send(frame(&decode_b64(m)?));
    }
    drop(opened.tx);
    let mut sink = |e: GrpcEvent| {
        events.push(e);
        true
    };
    let run = drive(opened.response, opened.tls, started, &mut sink);
    match deadline {
        Some(d) => {
            if tokio::time::timeout(d, run).await.is_err() {
                events.push(end(4, format!("No reply within {} ms (the request timeout).", d.as_millis()), vec![], started));
            }
        }
        None => run.await,
    }
    Ok(GrpcResult { events })
}

struct Live {
    tx: Mutex<Option<mpsc::UnboundedSender<Bytes>>>,
    task: Mutex<Option<tokio::task::AbortHandle>>,
}

fn live() -> &'static Mutex<HashMap<String, Arc<Live>>> {
    static L: OnceLock<Mutex<HashMap<String, Arc<Live>>>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Open a streaming call. Messages go with `grpc_send`, `grpc_end`
/// half-closes, `grpc_cancel` stops it; replies arrive as events.
#[tauri::command]
pub async fn grpc_start(
    request: HttpRequest,
    variables: Option<HashMap<String, String>>,
    path: String,
    deadline_ms: Option<u64>,
    on_event: Channel<GrpcEvent>,
) -> Result<String, String> {
    let request = resolve(request, variables);
    let started = Instant::now();
    let deadline = deadline_ms.filter(|d| *d > 0).map(Duration::from_millis);
    let opened = open(&request, &path, deadline).await?;
    let id = uuid::Uuid::new_v4().to_string();
    let _ = on_event.send(opened.open.clone());
    let entry = Arc::new(Live { tx: Mutex::new(Some(opened.tx)), task: Mutex::new(None) });
    live().lock().map_err(|_| "lock poisoned")?.insert(id.clone(), entry.clone());
    let (ev, key, tls, response) = (on_event.clone(), id.clone(), opened.tls, opened.response);
    let handle = tokio::spawn(async move {
        let ev2 = ev.clone();
        let mut sink = move |e: GrpcEvent| ev2.send(e).is_ok();
        let run = drive(response, tls, started, &mut sink);
        match deadline {
            Some(d) => {
                if tokio::time::timeout(d, run).await.is_err() {
                    let _ = ev.send(end(4, format!("No reply within {} ms (the request timeout).", d.as_millis()), vec![], started));
                }
            }
            None => run.await,
        }
        if let Ok(mut m) = live().lock() {
            m.remove(&key);
        }
    });
    if let Ok(mut t) = entry.task.lock() {
        *t = Some(handle.abort_handle());
    }
    Ok(id)
}

fn get_live(id: &str) -> Result<Arc<Live>, String> {
    live().lock().map_err(|_| "lock poisoned")?.get(id).cloned().ok_or_else(|| "That call has finished.".to_string())
}

#[tauri::command]
pub async fn grpc_send(id: String, data: String) -> Result<(), String> {
    let bytes = frame(&decode_b64(&data)?);
    let entry = get_live(&id)?;
    let guard = entry.tx.lock().map_err(|_| "lock poisoned")?;
    match guard.as_ref() {
        Some(tx) => tx.send(bytes).map_err(|_| "The call has finished.".to_string()),
        None => Err("You already ended the stream; start a new call to send more.".into()),
    }
}

/// Half-close: no more messages from us; the server can still reply.
#[tauri::command]
pub async fn grpc_end(id: String) -> Result<(), String> {
    if let Ok(entry) = get_live(&id) {
        if let Ok(mut tx) = entry.tx.lock() {
            tx.take();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn grpc_cancel(id: String) -> Result<(), String> {
    let entry = live().lock().map_err(|_| "lock poisoned")?.remove(&id);
    if let Some(entry) = entry {
        if let Ok(mut tx) = entry.tx.lock() {
            tx.take();
        }
        if let Some(h) = entry.task.lock().ok().and_then(|mut t| t.take()) {
            h.abort();
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_use_camel_case_fields() {
        let v = serde_json::to_value(GrpcEvent::Open { http_version: "HTTP/2".into(), remote_addr: "a".into(), tls: true, ms: 1.0 }).unwrap();
        assert_eq!(v["kind"], "open");
        assert_eq!(v["httpVersion"], "HTTP/2");
        assert_eq!(v["remoteAddr"], "a");
    }

    #[test]
    fn targets() {
        let t = |s: &str| parse_target(s).map(|(u, tls)| (u.to_string(), tls));
        assert_eq!(t("localhost:50051").unwrap(), ("http://localhost:50051/".into(), false));
        assert_eq!(t("api.example.com").unwrap(), ("https://api.example.com/".into(), true));
        assert_eq!(t("api.example.com:443").unwrap(), ("https://api.example.com/".into(), true));
        assert_eq!(t("grpcs://h:8443/x/y").unwrap(), ("https://h:8443/".into(), true));
        assert_eq!(t("grpc://h").unwrap(), ("http://h/".into(), false));
        assert_eq!(t("[::1]:9000").unwrap(), ("http://[::1]:9000/".into(), false));
        assert_eq!(t("localhost:80").unwrap(), ("http://localhost/".into(), false), "explicit :80 stays plaintext on 80");
        assert_eq!(t("grpcs://h:80").unwrap(), ("https://h:80/".into(), true));
        assert_eq!(t("grpc://h:443").unwrap(), ("http://h:443/".into(), false));
        assert!(t("ws://h:1").is_err() && t(" ").is_err());
    }

    #[test]
    fn framing_and_compression() {
        let mut buf = BytesMut::new();
        buf.extend_from_slice(&frame(b"hello"));
        buf.extend_from_slice(&frame(b"")[..3]);
        assert_eq!(take_message(&mut buf, "", 1 << 20).unwrap().as_deref(), Some(&b"hello"[..]));
        assert_eq!(take_message(&mut buf, "", 1 << 20).unwrap(), None, "partial frame waits");
        buf.extend_from_slice(&frame(b"")[3..]);
        assert_eq!(take_message(&mut buf, "", 1 << 20).unwrap().as_deref(), Some(&b""[..]));
        use std::io::Write;
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(b"zipped").unwrap();
        let z = gz.finish().unwrap();
        let mut b = BytesMut::new();
        b.extend_from_slice(&[1]);
        b.extend_from_slice(&(z.len() as u32).to_be_bytes());
        b.extend_from_slice(&z);
        let mut b2 = b.clone();
        assert_eq!(take_message(&mut b, "gzip", 1 << 20).unwrap().as_deref(), Some(&b"zipped"[..]));
        assert!(take_message(&mut b2, "snappy", 1 << 20).unwrap_err().contains("snappy"));
        let mut b3 = BytesMut::new();
        b3.extend_from_slice(&[1]);
        b3.extend_from_slice(&(z.len() as u32).to_be_bytes());
        b3.extend_from_slice(&z);
        assert!(take_message(&mut b3, "gzip", 3).unwrap_err().contains("limit"), "decompressed size is capped");
        assert_eq!(pct_decode("a%20b%zz%%e2%9c%93é"), "a b%zz%✓é");
    }

    #[test]
    fn metadata_has_grpc_headers_auth_and_no_overrides() {
        let req: HttpRequest = serde_json::from_str(
            r#"{"url":"localhost:1","headers":[{"enabled":true,"key":"X-Trace","value":"1"},{"enabled":true,"key":"content-type","value":"text/plain"},{"enabled":false,"key":"off","value":"1"}],"auth":{"kind":"bearer","token":"t0k"}}"#,
        )
        .unwrap();
        let m = metadata(&req, Some(Duration::from_millis(1500)));
        let get = |k: &str| m.iter().filter(|(n, _)| n == k).map(|(_, v)| v.as_str()).collect::<Vec<_>>();
        assert_eq!(get("content-type"), ["application/grpc"]);
        assert_eq!(get("te"), ["trailers"]);
        assert_eq!(get("grpc-timeout"), ["1500m"]);
        assert_eq!(get("x-trace"), ["1"]);
        assert_eq!(get("authorization"), ["Bearer t0k"]);
        assert!(get("off").is_empty());
    }

    /// A small gRPC server on h2: unary echo, server streaming, client
    /// streaming, a trailers-only error and gzip replies.
    async fn fake_server() -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((sock, _)) = listener.accept().await else { return };
                tokio::spawn(async move {
                    let mut conn = h2::server::handshake(sock).await.unwrap();
                    while let Some(Ok((req, mut respond))) = conn.accept().await {
                        tokio::spawn(async move {
                            let path = req.uri().path().to_string();
                            let auth = req.headers().get("authorization").map(|v| v.to_str().unwrap().to_string());
                            let mut body = req.into_body();
                            let mut got = BytesMut::new();
                            let mut msgs: Vec<Vec<u8>> = Vec::new();
                            while let Some(Ok(d)) = body.data().await {
                                let _ = body.flow_control().release_capacity(d.len());
                                got.extend_from_slice(&d);
                                while let Some(m) = take_message(&mut got, "", 1 << 20).unwrap() {
                                    msgs.push(m);
                                }
                            }
                            let ok = |gz: bool| {
                                let mut b = http::Response::builder().status(200).header("content-type", "application/grpc");
                                if gz {
                                    b = b.header("grpc-encoding", "gzip");
                                }
                                b.body(()).unwrap()
                            };
                            let mut trailers = http::HeaderMap::new();
                            trailers.insert("grpc-status", "0".parse().unwrap());
                            match path.as_str() {
                                "/t.S/Fail" => {
                                    let r = http::Response::builder()
                                        .status(200)
                                        .header("content-type", "application/grpc")
                                        .header("grpc-status", "5")
                                        .header("grpc-message", "no%20such%20thing")
                                        .body(())
                                        .unwrap();
                                    respond.send_response(r, true).unwrap();
                                }
                                "/t.S/Stream" => {
                                    let mut tx = respond.send_response(ok(false), false).unwrap();
                                    for i in 0..3u8 {
                                        tx.send_data(frame(&[i]), false).unwrap();
                                    }
                                    tx.send_trailers(trailers).unwrap();
                                }
                                "/t.S/Count" => {
                                    let mut tx = respond.send_response(ok(false), false).unwrap();
                                    tx.send_data(frame(&[msgs.len() as u8]), false).unwrap();
                                    tx.send_trailers(trailers).unwrap();
                                }
                                "/t.S/Gzip" => {
                                    use std::io::Write;
                                    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
                                    gz.write_all(&msgs.concat()).unwrap();
                                    let z = gz.finish().unwrap();
                                    let mut f = vec![1u8];
                                    f.extend_from_slice(&(z.len() as u32).to_be_bytes());
                                    f.extend_from_slice(&z);
                                    let mut tx = respond.send_response(ok(true), false).unwrap();
                                    tx.send_data(Bytes::from(f), false).unwrap();
                                    tx.send_trailers(trailers).unwrap();
                                }
                                _ => {
                                    // Echo, with the auth header as a trailer.
                                    let mut tx = respond.send_response(ok(false), false).unwrap();
                                    tx.send_data(frame(&msgs.concat()), false).unwrap();
                                    if let Some(a) = auth {
                                        trailers.insert("x-auth", a.parse().unwrap());
                                    }
                                    tx.send_trailers(trailers).unwrap();
                                }
                            }
                        });
                    }
                });
            }
        });
        port
    }

    fn req(port: u16) -> HttpRequest {
        serde_json::from_str(&format!(r#"{{"url":"localhost:{port}","auth":{{"kind":"bearer","token":"abc"}}}}"#)).unwrap()
    }

    fn summary(r: &GrpcResult) -> (Vec<Vec<u8>>, u32, String, Vec<(String, String)>) {
        let mut msgs = vec![];
        let mut fin = (99, String::new(), vec![]);
        for e in &r.events {
            match e {
                GrpcEvent::Message { data, .. } => msgs.push(B64.decode(data).unwrap()),
                GrpcEvent::End { code, message, trailers, .. } => fin = (*code, message.clone(), trailers.clone()),
                _ => {}
            }
        }
        (msgs, fin.0, fin.1, fin.2)
    }

    #[tokio::test]
    async fn calls_against_a_fake_server() {
        let port = fake_server().await;
        let r = req(port);
        let echo = call(&r, "t.S/Echo", vec![B64.encode(b"ping")]).await.unwrap();
        assert!(matches!(echo.events[0], GrpcEvent::Open { tls: false, .. }));
        let (m, code, _, trailers) = summary(&echo);
        assert_eq!((m, code), (vec![b"ping".to_vec()], 0));
        assert!(trailers.contains(&("x-auth".into(), "Bearer abc".into())), "auth goes as metadata");

        let (m, code, _, _) = summary(&call(&r, "/t.S/Stream", vec![]).await.unwrap());
        assert_eq!((m, code), (vec![vec![0], vec![1], vec![2]], 0));

        let three = vec![B64.encode(b"a"), B64.encode(b"b"), B64.encode(b"c")];
        let (m, _, _, _) = summary(&call(&r, "t.S/Count", three).await.unwrap());
        assert_eq!(m, vec![vec![3]]);

        let (m, code, msg, _) = summary(&call(&r, "t.S/Fail", vec![B64.encode(b"x")]).await.unwrap());
        assert_eq!((m.len(), code, msg.as_str()), (0, 5, "no such thing"));

        let (m, _, _, _) = summary(&call(&r, "t.S/Gzip", vec![B64.encode(b"squeeze me")]).await.unwrap());
        assert_eq!(m, vec![b"squeeze me".to_vec()]);

        assert!(call(&r, "nomethod", vec![]).await.unwrap_err().contains("Pick a method"));
    }

    #[tokio::test]
    async fn a_plaintext_call_to_a_dead_port_explains_itself() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        drop(l);
        let err = call(&req(port), "t.S/Echo", vec![]).await.unwrap_err();
        assert!(err.to_lowercase().contains("connect"), "{err}");
    }

    /// Interop with a real grpcio server (run by hand: PULSE_GRPC_TEST=1).
    #[tokio::test]
    async fn real_grpcio_server() {
        if std::env::var("PULSE_GRPC_TEST").is_err() {
            return;
        }
        let plain: HttpRequest = serde_json::from_str(r#"{"url":"127.0.0.1:50061","headers":[{"enabled":true,"key":"x-trace","value":"t-1"}]}"#).unwrap();
        // v1 reflection is missing; v1alpha lists the services.
        let (_, code, _, _) = summary(&call(&plain, "grpc.reflection.v1.ServerReflection/ServerReflectionInfo", vec![B64.encode([0x3a, 1, b'*'])]).await.unwrap());
        assert_eq!(code, 12);
        let (m, code, _, _) = summary(&call(&plain, "grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo", vec![B64.encode([0x3a, 1, b'*'])]).await.unwrap());
        assert_eq!((m.len(), code), (1, 0));
        assert!(String::from_utf8_lossy(&m[0]).contains("shop.v1.Catalog"));
        // Unary OK with trailers echoed, and an error status.
        let (m, code, _, trailers) = summary(&call(&plain, "shop.v1.Catalog/GetProduct", vec![B64.encode(b"\x0a\x02p1")]).await.unwrap());
        assert_eq!((m.len(), code), (1, 0));
        assert!(trailers.contains(&("x-trace-echo".into(), "t-1".into())), "{trailers:?}");
        let (_, code, msg, _) = summary(&call(&plain, "shop.v1.Catalog/GetProduct", vec![B64.encode(b"\x0a\x07missing")]).await.unwrap());
        assert_eq!((code, msg.as_str()), (5, "no product missing"));
        // Deadline: 1 s against a 3 s method.
        let mut quick = plain.clone();
        quick.timeout_ms = 1000;
        let (_, code, _, _) = summary(&call(&quick, "shop.v1.Catalog/GetProduct", vec![B64.encode(b"\x0a\x04slow")]).await.unwrap());
        assert_eq!(code, 4);
        // Server streaming: page_size 4 → 4 messages.
        let (m, code, _, _) = summary(&call(&plain, "shop.v1.Catalog/ListProducts", vec![B64.encode([0x08, 4])]).await.unwrap());
        assert_eq!((m.len(), code), (4, 0));
        // Client streaming: 3 messages counted.
        let (_, code, _, trailers) = summary(&call(&plain, "shop.v1.Catalog/ImportProducts", vec![B64.encode(b""), B64.encode(b""), B64.encode(b"")]).await.unwrap());
        assert_eq!(code, 0);
        assert!(trailers.contains(&("x-count".into(), "3".into())), "{trailers:?}");
        // Unknown method.
        let (_, code, _, _) = summary(&call(&plain, "shop.v1.Catalog/Nope", vec![B64.encode(b"")]).await.unwrap());
        assert_eq!(code, 12);
        // TLS (self-signed, so verification off) negotiates h2 via ALPN.
        let tls: HttpRequest = serde_json::from_str(r#"{"url":"grpcs://localhost:50062","verifyTls":false}"#).unwrap();
        let r = call(&tls, "shop.v1.Catalog/GetProduct", vec![B64.encode(b"\x0a\x02p1")]).await.unwrap();
        assert!(matches!(r.events[0], GrpcEvent::Open { tls: true, .. }), "{:?}", r.events[0]);
        assert_eq!(summary(&r).1, 0);
        // Mix-ups explain themselves.
        let wrong_tls: HttpRequest = serde_json::from_str(r#"{"url":"grpcs://127.0.0.1:50061","verifyTls":false}"#).unwrap();
        let err = call(&wrong_tls, "shop.v1.Catalog/GetProduct", vec![]).await.unwrap_err();
        assert!(err.contains("try grpc://"), "{err}");
        let wrong_plain: HttpRequest = serde_json::from_str(r#"{"url":"grpc://127.0.0.1:50062"}"#).unwrap();
        let r = call(&wrong_plain, "shop.v1.Catalog/GetProduct", vec![]).await;
        let text = match r {
            Ok(r) => format!("{:?}", r.events),
            Err(e) => e,
        };
        assert!(text.contains("grpcs://"), "{text}");
        let verify: HttpRequest = serde_json::from_str(r#"{"url":"grpcs://localhost:50062"}"#).unwrap();
        let err = call(&verify, "shop.v1.Catalog/GetProduct", vec![]).await.unwrap_err();
        assert!(err.to_lowercase().contains("certificate"), "{err}");
    }
}
