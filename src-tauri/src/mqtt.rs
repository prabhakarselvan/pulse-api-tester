//! MQTT 3.1.1 client (Postman's MQTT requests): mqtt:// and mqtts:// over
//! Pulse's TCP/TLS connector (proxy, client certificates and CA settings
//! apply), or ws:// / wss:// with the "mqtt" WebSocket subprotocol.
//! Subscribe, unsubscribe and publish with QoS 0/1/2; incoming QoS 1/2 are
//! acknowledged; the connection is kept alive with PINGREQ.

use crate::model::HttpRequest;
use crate::net::stream;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::ipc::Channel;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;
use url::Url;

const MAX_PACKET: usize = 16 * 1024 * 1024;
const PREVIEW: usize = 1024 * 1024;

// ---------------------------------------------------------------------------
// Packet codec

pub fn remaining_length(mut n: usize) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let mut b = (n % 128) as u8;
        n /= 128;
        if n > 0 {
            b |= 0x80;
        }
        out.push(b);
        if n == 0 {
            return out;
        }
    }
}

fn packet(first: u8, body: &[u8]) -> Vec<u8> {
    let mut p = vec![first];
    p.extend(remaining_length(body.len()));
    p.extend_from_slice(body);
    p
}

fn string(s: &str) -> Vec<u8> {
    let mut v = (s.len() as u16).to_be_bytes().to_vec();
    v.extend_from_slice(s.as_bytes());
    v
}

#[derive(Debug, Clone, PartialEq)]
pub struct Packet {
    /// Packet type (high nibble of the first byte).
    pub kind: u8,
    pub flags: u8,
    pub body: Vec<u8>,
}

/// One whole packet from the front of `buf`, and how many bytes it used.
pub fn decode(buf: &[u8]) -> Result<Option<(Packet, usize)>, String> {
    if buf.len() < 2 {
        return Ok(None);
    }
    let (mut len, mut mult, mut i) = (0usize, 1usize, 1usize);
    loop {
        let Some(&b) = buf.get(i) else { return Ok(None) };
        len += (b & 0x7f) as usize * mult;
        i += 1;
        if b & 0x80 == 0 {
            break;
        }
        mult *= 128;
        if i > 4 {
            return Err("malformed packet length".into());
        }
    }
    if len > MAX_PACKET {
        return Err(format!("a packet of {len} bytes is larger than Pulse accepts"));
    }
    if buf.len() < i + len {
        return Ok(None);
    }
    Ok(Some((Packet { kind: buf[0] >> 4, flags: buf[0] & 0x0f, body: buf[i..i + len].to_vec() }, i + len)))
}

pub fn connect_packet(client_id: &str, username: &str, password: &str, keep_alive: u16, clean: bool) -> Vec<u8> {
    let mut flags = 0u8;
    if clean {
        flags |= 0x02;
    }
    if !username.is_empty() {
        flags |= 0x80;
        if !password.is_empty() {
            flags |= 0x40;
        }
    }
    let mut body = string("MQTT");
    body.push(4); // protocol level 3.1.1
    body.push(flags);
    body.extend_from_slice(&keep_alive.to_be_bytes());
    body.extend(string(client_id));
    if !username.is_empty() {
        body.extend(string(username));
        if !password.is_empty() {
            body.extend(string(password));
        }
    }
    packet(0x10, &body)
}

pub fn subscribe_packet(id: u16, topic: &str, qos: u8) -> Vec<u8> {
    let mut body = id.to_be_bytes().to_vec();
    body.extend(string(topic));
    body.push(qos.min(2));
    packet(0x82, &body)
}

pub fn unsubscribe_packet(id: u16, topic: &str) -> Vec<u8> {
    let mut body = id.to_be_bytes().to_vec();
    body.extend(string(topic));
    packet(0xa2, &body)
}

pub fn publish_packet(topic: &str, payload: &[u8], qos: u8, retain: bool, id: u16) -> Vec<u8> {
    let mut body = string(topic);
    if qos > 0 {
        body.extend_from_slice(&id.to_be_bytes());
    }
    body.extend_from_slice(payload);
    packet(0x30 | (qos.min(2) << 1) | u8::from(retain), &body)
}

fn ack(first: u8, id: u16) -> Vec<u8> {
    packet(first, &id.to_be_bytes())
}

#[derive(Debug, PartialEq)]
pub struct Publish {
    pub topic: String,
    pub payload: Vec<u8>,
    pub qos: u8,
    pub retain: bool,
    pub id: u16,
}

pub fn parse_publish(p: &Packet) -> Result<Publish, String> {
    let b = &p.body;
    if b.len() < 2 {
        return Err("short PUBLISH".into());
    }
    let tl = u16::from_be_bytes([b[0], b[1]]) as usize;
    if b.len() < 2 + tl {
        return Err("short PUBLISH topic".into());
    }
    let topic = String::from_utf8_lossy(&b[2..2 + tl]).to_string();
    let qos = (p.flags >> 1) & 0x03;
    let mut i = 2 + tl;
    let mut id = 0;
    if qos > 0 {
        if b.len() < i + 2 {
            return Err("short PUBLISH id".into());
        }
        id = u16::from_be_bytes([b[i], b[i + 1]]);
        i += 2;
    }
    Ok(Publish { topic, payload: b[i..].to_vec(), qos, retain: p.flags & 1 == 1, id })
}

pub fn connack_error(code: u8) -> Option<&'static str> {
    match code {
        0 => None,
        1 => Some("the broker doesn't accept MQTT 3.1.1"),
        2 => Some("the broker rejected the client ID"),
        3 => Some("the MQTT service is unavailable"),
        4 => Some("bad username or password"),
        5 => Some("not authorized"),
        _ => Some("the broker refused the connection"),
    }
}

// ---------------------------------------------------------------------------
// Connections

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MqttSub {
    pub topic: String,
    pub qos: u8,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MqttConnectOptions {
    pub client_id: String,
    pub username: String,
    pub password: String,
    pub keep_alive_secs: u16,
    pub clean_session: bool,
    /// Subscribed right after connecting.
    pub subscriptions: Vec<MqttSub>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum MqttEvent {
    Open { broker: String, session_present: bool },
    Message {
        direction: String,
        topic: String,
        payload: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        base64: Option<String>,
        bytes: usize,
        qos: u8,
        retain: bool,
    },
    Info { message: String },
    Error { message: String },
    Closed { reason: String },
}

enum Cmd {
    Subscribe(String, u8),
    Unsubscribe(String),
    Publish { topic: String, payload: Vec<u8>, qos: u8, retain: bool },
    Disconnect,
}

fn registry() -> &'static Mutex<HashMap<String, mpsc::UnboundedSender<Cmd>>> {
    static R: OnceLock<Mutex<HashMap<String, mpsc::UnboundedSender<Cmd>>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(HashMap::new()))
}

fn message_event(direction: &str, topic: &str, payload: &[u8], qos: u8, retain: bool) -> MqttEvent {
    use base64::Engine as _;
    let shown = &payload[..payload.len().min(PREVIEW)];
    let text = std::str::from_utf8(shown).ok();
    MqttEvent::Message {
        direction: direction.into(),
        topic: topic.into(),
        payload: text.map(String::from).unwrap_or_else(|| format!("<{} bytes binary>", payload.len())),
        base64: if text.is_none() { Some(base64::engine::general_purpose::STANDARD.encode(shown)) } else { None },
        bytes: payload.len(),
        qos,
        retain,
    }
}

/// Broker URL → (url for the connector, TLS?, WebSocket?).
pub fn broker_url(raw: &str) -> Result<(Url, bool, bool), String> {
    let raw = raw.trim();
    let with = if raw.contains("://") { raw.to_string() } else { format!("mqtt://{raw}") };
    let mut url = Url::parse(&with).map_err(|e| format!("That broker URL isn't valid: {e}"))?;
    let (tls, ws, port) = match url.scheme() {
        "mqtt" | "tcp" => (false, false, 1883),
        "mqtts" | "ssl" | "tls" => (true, false, 8883),
        "ws" => (false, true, 80),
        "wss" => (true, true, 443),
        other => return Err(format!("Use mqtt://, mqtts://, ws:// or wss:// (not {other}://).")),
    };
    if url.port().is_none() {
        let _ = url.set_port(Some(port));
    }
    if ws && url.path() == "/" {
        url.set_path("/mqtt");
    }
    Ok((url, tls, ws))
}

async fn run<S: AsyncRead + AsyncWrite + Unpin>(
    mut io: S,
    opts: MqttConnectOptions,
    broker: String,
    mut rx: mpsc::UnboundedReceiver<Cmd>,
    ev: Channel<MqttEvent>,
    ready: tokio::sync::oneshot::Sender<Result<(), String>>,
) {
    let keep = opts.keep_alive_secs.max(5);
    let client_id = if opts.client_id.trim().is_empty() { format!("pulse-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]) } else { opts.client_id.trim().to_string() };
    if io.write_all(&connect_packet(&client_id, &opts.username, &opts.password, keep, opts.clean_session)).await.is_err() {
        let _ = ready.send(Err("The broker closed the connection.".into()));
        return;
    }
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    // Wait for CONNACK (bounded).
    let connack = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if let Some((p, used)) = decode(&buf)? {
                buf.drain(..used);
                return Ok::<Packet, String>(p);
            }
            let n = io.read(&mut chunk).await.map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("The broker closed the connection before answering CONNECT.".into());
            }
            buf.extend_from_slice(&chunk[..n]);
        }
    })
    .await;
    let p = match connack {
        Ok(Ok(p)) => p,
        Ok(Err(e)) => {
            let _ = ready.send(Err(e));
            return;
        }
        Err(_) => {
            let _ = ready.send(Err("No CONNACK from the broker within 15 s. Is this an MQTT port?".into()));
            return;
        }
    };
    if p.kind != 2 || p.body.len() < 2 {
        let _ = ready.send(Err("The broker didn't answer like an MQTT server.".into()));
        return;
    }
    if let Some(why) = connack_error(p.body[1]) {
        let _ = ready.send(Err(format!("Connection refused: {why}.")));
        return;
    }
    let _ = ready.send(Ok(()));
    let _ = ev.send(MqttEvent::Open { broker, session_present: p.body[0] & 1 == 1 });
    let _ = ev.send(MqttEvent::Info { message: format!("Connected as {client_id}") });

    let mut next_id: u16 = 0;
    let mut new_id = || {
        next_id = next_id.wrapping_add(1).max(1);
        next_id
    };
    let mut pending_sub: HashMap<u16, String> = HashMap::new();
    let mut pending_unsub: HashMap<u16, String> = HashMap::new();
    let mut pending_pub: HashMap<u16, String> = HashMap::new();
    let mut ping = tokio::time::interval(Duration::from_secs(keep as u64 * 3 / 4));
    ping.tick().await;
    let mut out: Vec<Vec<u8>> = Vec::new();
    for s in &opts.subscriptions {
        if !s.topic.trim().is_empty() {
            let id = new_id();
            pending_sub.insert(id, s.topic.trim().to_string());
            out.push(subscribe_packet(id, s.topic.trim(), s.qos));
        }
    }
    let reason = 'outer: loop {
        for p in out.drain(..) {
            if io.write_all(&p).await.is_err() {
                break 'outer "The broker closed the connection.".to_string();
            }
        }
        tokio::select! {
            cmd = rx.recv() => match cmd {
                Some(Cmd::Subscribe(topic, qos)) => {
                    let id = new_id();
                    pending_sub.insert(id, topic.clone());
                    out.push(subscribe_packet(id, &topic, qos));
                }
                Some(Cmd::Unsubscribe(topic)) => {
                    let id = new_id();
                    pending_unsub.insert(id, topic.clone());
                    out.push(unsubscribe_packet(id, &topic));
                }
                Some(Cmd::Publish { topic, payload, qos, retain }) => {
                    let id = if qos > 0 { new_id() } else { 0 };
                    if qos > 0 {
                        pending_pub.insert(id, topic.clone());
                    }
                    out.push(publish_packet(&topic, &payload, qos, retain, id));
                    let _ = ev.send(message_event("sent", &topic, &payload, qos, retain));
                }
                Some(Cmd::Disconnect) | None => {
                    let _ = io.write_all(&[0xe0, 0x00]).await;
                    let _ = io.shutdown().await;
                    break "Disconnected".to_string();
                }
            },
            _ = ping.tick() => out.push(vec![0xc0, 0x00]),
            r = io.read(&mut chunk) => {
                let n = match r {
                    Ok(0) | Err(_) => break "The broker closed the connection.".to_string(),
                    Ok(n) => n,
                };
                buf.extend_from_slice(&chunk[..n]);
                loop {
                    let (p, used) = match decode(&buf) {
                        Ok(Some(x)) => x,
                        Ok(None) => break,
                        Err(e) => break 'outer format!("Protocol error: {e}"),
                    };
                    buf.drain(..used);
                    let id = if p.body.len() >= 2 { u16::from_be_bytes([p.body[0], p.body[1]]) } else { 0 };
                    match p.kind {
                        3 => match parse_publish(&p) {
                            Ok(m) => {
                                if m.qos == 1 { out.push(ack(0x40, m.id)); }
                                if m.qos == 2 { out.push(ack(0x50, m.id)); }
                                let _ = ev.send(message_event("received", &m.topic, &m.payload, m.qos, m.retain));
                            }
                            Err(e) => { let _ = ev.send(MqttEvent::Error { message: e }); }
                        },
                        4 | 7 => if let Some(t) = pending_pub.remove(&id) {
                            let _ = ev.send(MqttEvent::Info { message: format!("Delivered to the broker: {t}") });
                        },
                        5 => out.push(ack(0x62, id)), // PUBREC → PUBREL
                        6 => out.push(ack(0x70, id)), // PUBREL → PUBCOMP
                        9 => if let Some(t) = pending_sub.remove(&id) {
                            let granted = p.body.get(2).copied().unwrap_or(0x80);
                            let _ = ev.send(if granted == 0x80 {
                                MqttEvent::Error { message: format!("The broker refused the subscription to {t}") }
                            } else {
                                MqttEvent::Info { message: format!("Subscribed to {t} (QoS {granted})") }
                            });
                        },
                        11 => if let Some(t) = pending_unsub.remove(&id) {
                            let _ = ev.send(MqttEvent::Info { message: format!("Unsubscribed from {t}") });
                        },
                        13 => {} // PINGRESP
                        _ => {}
                    }
                }
            }
        }
    };
    let _ = ev.send(MqttEvent::Closed { reason });
}

/// Turn a WebSocket into a byte stream (MQTT packets in binary frames).
fn bridge_ws<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(ws: tokio_tungstenite::WebSocketStream<S>) -> tokio::io::DuplexStream {
    use tokio_tungstenite::tungstenite::Message;
    let (ours, theirs) = tokio::io::duplex(256 * 1024);
    let (mut rd, mut wr) = tokio::io::split(theirs);
    let (mut sink, mut source) = ws.split();
    tokio::spawn(async move {
        while let Some(Ok(m)) = source.next().await {
            match m {
                Message::Binary(b) => {
                    if wr.write_all(&b).await.is_err() {
                        break;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        let _ = wr.shutdown().await;
    });
    tokio::spawn(async move {
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match rd.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if sink.send(Message::Binary(buf[..n].to_vec().into())).await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ = sink.close().await;
    });
    ours
}

#[tauri::command]
pub async fn mqtt_connect(
    request: HttpRequest,
    variables: Option<HashMap<String, String>>,
    options: MqttConnectOptions,
    on_event: Channel<MqttEvent>,
) -> Result<String, String> {
    let vars = variables.unwrap_or_default();
    let request = crate::commands::substitute_request(&request, &vars);
    let mut options = options;
    // Username / password: the options, else the Auth tab's Basic credentials.
    if options.username.is_empty() && request.auth.kind == "basic" {
        options.username = request.auth.username.clone();
        options.password = request.auth.password.clone();
    }
    let sub = |s: &str| crate::commands::substitute_request(&serde_json::from_value(serde_json::json!({"url": s})).unwrap_or(request.clone()), &vars).url;
    options.client_id = sub(&options.client_id);
    options.username = sub(&options.username);
    options.password = sub(&options.password);
    for s in options.subscriptions.iter_mut() {
        s.topic = sub(&s.topic);
    }
    let (url, tls, ws) = broker_url(&request.url)?;
    let conn = stream::connect_stream(&url, tls, &request).await.map_err(|e| format!("{e:#}"))?;
    let broker = format!("{}:{}", url.host_str().unwrap_or(""), url.port().unwrap_or(0));
    let (tx, rx) = mpsc::unbounded_channel();
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
    if ws {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        let mut wreq = url.as_str().into_client_request().map_err(|e| e.to_string())?;
        wreq.headers_mut().insert("Sec-WebSocket-Protocol", http::HeaderValue::from_static("mqtt"));
        let (wsock, _) = tokio_tungstenite::client_async(wreq, conn.stream).await.map_err(|e| format!("WebSocket handshake failed: {e}"))?;
        tokio::spawn(run(bridge_ws(wsock), options, broker, rx, on_event, ready_tx));
    } else {
        tokio::spawn(run(conn.stream, options, broker, rx, on_event, ready_tx));
    }
    ready_rx.await.map_err(|_| "The connection ended unexpectedly.".to_string())??;
    let id = uuid::Uuid::new_v4().to_string();
    registry().lock().map_err(|_| "lock poisoned")?.insert(id.clone(), tx);
    Ok(id)
}

fn send(id: &str, cmd: Cmd) -> Result<(), String> {
    let reg = registry().lock().map_err(|_| "lock poisoned")?;
    reg.get(id).ok_or("Not connected.")?.send(cmd).map_err(|_| "The connection is closed.".to_string())
}

#[tauri::command]
pub fn mqtt_subscribe(id: String, topic: String, qos: u8) -> Result<(), String> {
    if topic.trim().is_empty() {
        return Err("Enter a topic to subscribe to.".into());
    }
    send(&id, Cmd::Subscribe(topic.trim().into(), qos.min(2)))
}

#[tauri::command]
pub fn mqtt_unsubscribe(id: String, topic: String) -> Result<(), String> {
    send(&id, Cmd::Unsubscribe(topic))
}

/// Publish; with `base64` the payload is base64-encoded bytes.
#[tauri::command]
pub fn mqtt_publish(id: String, topic: String, payload: String, qos: u8, retain: bool, base64: Option<bool>) -> Result<(), String> {
    use base64::Engine as _;
    let topic = topic.trim().to_string();
    if topic.is_empty() || topic.contains(['+', '#']) {
        return Err("Publish to a topic without wildcards (+ or #).".into());
    }
    let bytes = if base64.unwrap_or(false) {
        base64::engine::general_purpose::STANDARD.decode(payload.split_whitespace().collect::<String>()).map_err(|_| "That isn't valid base64.".to_string())?
    } else {
        payload.into_bytes()
    };
    send(&id, Cmd::Publish { topic, payload: bytes, qos: qos.min(2), retain })
}

#[tauri::command]
pub fn mqtt_disconnect(id: String) -> Result<(), String> {
    if let Some(tx) = registry().lock().map_err(|_| "lock poisoned")?.remove(&id) {
        let _ = tx.send(Cmd::Disconnect);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tauri::ipc::InvokeResponseBody;

    #[test]
    fn codec_round_trips() {
        assert_eq!(remaining_length(0), vec![0]);
        assert_eq!(remaining_length(127), vec![127]);
        assert_eq!(remaining_length(128), vec![0x80, 1]);
        assert_eq!(remaining_length(16_383), vec![0xff, 0x7f]);
        assert_eq!(remaining_length(2_097_152), vec![0x80, 0x80, 0x80, 1]);
        let c = connect_packet("pulse", "ada", "pw", 30, true);
        assert_eq!(&c[..2], &[0x10, (c.len() - 2) as u8]);
        assert_eq!(&c[2..10], b"\x00\x04MQTT\x04\xc2"); // level 4, username+password+clean
        let p = publish_packet("a/b", b"hi", 1, true, 7);
        let (pk, used) = decode(&p).unwrap().unwrap();
        assert_eq!(used, p.len());
        assert_eq!(parse_publish(&pk).unwrap(), Publish { topic: "a/b".into(), payload: b"hi".to_vec(), qos: 1, retain: true, id: 7 });
        let big = publish_packet("t", &vec![7u8; 300], 0, false, 0);
        assert!(decode(&big[..100]).unwrap().is_none(), "partial packet waits for more bytes");
        assert_eq!(decode(&big).unwrap().unwrap().1, big.len());
        assert!(decode(&[0x30, 0xff, 0xff, 0xff, 0xff, 0x01]).is_err());
        assert_eq!(subscribe_packet(1, "x/#", 2), vec![0x82, 8, 0, 1, 0, 3, b'x', b'/', b'#', 2]);
        assert_eq!(connack_error(4), Some("bad username or password"));
    }

    #[test]
    fn topics_and_urls() {
        assert_eq!(broker_url("test.mosquitto.org").unwrap().0.as_str(), "mqtt://test.mosquitto.org:1883");
        let (u, tls, ws) = broker_url("mqtts://broker.example").unwrap();
        assert_eq!((u.port(), tls, ws), (Some(8883), true, false));
        let (u, tls, ws) = broker_url("wss://broker.example").unwrap();
        assert_eq!((u.as_str(), tls, ws), ("wss://broker.example/mqtt", true, true));
        assert!(broker_url("http://x").is_err());
    }

    /// A tiny broker: CONNACK (checks credentials), SUBACK, and every QoS 1
    /// PUBLISH is acknowledged and echoed back to the client.
    async fn fake_broker(listener: tokio::net::TcpListener, seen: Arc<Mutex<Vec<String>>>) {
        let (s, _) = listener.accept().await.unwrap();
        broker_session(s, seen).await;
    }

    async fn broker_session<S: AsyncRead + AsyncWrite + Unpin>(mut s: S, seen: Arc<Mutex<Vec<String>>>) {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let n = s.read(&mut chunk).await.unwrap_or(0);
            if n == 0 {
                return;
            }
            buf.extend_from_slice(&chunk[..n]);
            while let Ok(Some((p, used))) = decode(&buf) {
                buf.drain(..used);
                match p.kind {
                    1 => {
                        let ok = p.body.windows(3).any(|w| w == b"ada");
                        seen.lock().unwrap().push(format!("CONNECT user={ok}"));
                        s.write_all(&[0x20, 2, 0, if ok { 0 } else { 4 }]).await.unwrap();
                    }
                    8 => {
                        seen.lock().unwrap().push("SUBSCRIBE".into());
                        s.write_all(&[0x90, 3, p.body[0], p.body[1], 1]).await.unwrap();
                        s.write_all(&publish_packet("greetings", b"retained hello", 0, true, 0)).await.unwrap();
                    }
                    3 => {
                        let m = parse_publish(&p).unwrap();
                        seen.lock().unwrap().push(format!("PUBLISH {} q{}", m.topic, m.qos));
                        if m.qos == 1 {
                            s.write_all(&ack(0x40, m.id)).await.unwrap();
                        }
                        s.write_all(&publish_packet(&m.topic, &m.payload, 1, false, 99)).await.unwrap();
                    }
                    4 => seen.lock().unwrap().push("PUBACK".into()),
                    14 => {
                        seen.lock().unwrap().push("DISCONNECT".into());
                        return;
                    }
                    _ => {}
                }
            }
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn talks_to_a_broker() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        tokio::spawn(fake_broker(listener, seen.clone()));
        let events = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = events.clone();
        let ch = Channel::new(move |b| {
            if let InvokeResponseBody::Json(s) = b {
                sink.lock().unwrap().push(s);
            }
            Ok(())
        });
        let req: HttpRequest = serde_json::from_value(serde_json::json!({"url": format!("mqtt://127.0.0.1:{port}"), "auth": {"kind": "basic", "username": "{{u}}", "password": "pw"}})).unwrap();
        let opts = MqttConnectOptions { subscriptions: vec![MqttSub { topic: "greetings".into(), qos: 1 }], keep_alive_secs: 30, clean_session: true, ..Default::default() };
        let vars = HashMap::from([("u".to_string(), "ada".to_string())]);
        let id = mqtt_connect(req, Some(vars), opts, ch).await.expect("connect");
        let wait = |needle: &'static str| {
            let events = events.clone();
            async move {
                for _ in 0..100 {
                    if events.lock().unwrap().iter().any(|e| e.contains(needle)) {
                        return true;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                false
            }
        };
        assert!(wait("Subscribed to greetings (QoS 1)").await);
        assert!(wait("retained hello").await);
        mqtt_publish(id.clone(), "greetings".into(), "AAH/".into(), 1, false, Some(true)).unwrap();
        assert!(wait("Delivered to the broker: greetings").await);
        assert!(wait(r#""base64":"AAH/""#).await, "binary payloads arrive as base64");
        assert!(mqtt_publish(id.clone(), "a/#".into(), "x".into(), 0, false, None).is_err());
        mqtt_disconnect(id).unwrap();
        assert!(wait("Disconnected").await);
        tokio::time::sleep(Duration::from_millis(100)).await;
        let s = seen.lock().unwrap().clone();
        assert_eq!(s, vec!["CONNECT user=true", "SUBSCRIBE", "PUBLISH greetings q1", "PUBACK", "DISCONNECT"], "{s:?}");
    }

    /// The same broker behind a WebSocket ("mqtt" subprotocol, binary frames).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn works_over_websocket() {
        use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_hdr_async(sock, |req: &Request, mut resp: Response| {
                assert_eq!(req.uri().path(), "/mqtt");
                assert_eq!(req.headers().get("sec-websocket-protocol").unwrap(), "mqtt");
                resp.headers_mut().insert("Sec-WebSocket-Protocol", http::HeaderValue::from_static("mqtt"));
                Ok(resp)
            })
            .await
            .unwrap();
            broker_session(bridge_ws(ws), seen2).await;
        });
        let events = Arc::new(Mutex::new(Vec::<String>::new()));
        let sink = events.clone();
        let ch = Channel::new(move |b| {
            if let InvokeResponseBody::Json(s) = b {
                sink.lock().unwrap().push(s);
            }
            Ok(())
        });
        let req: HttpRequest = serde_json::from_value(serde_json::json!({"url": format!("ws://127.0.0.1:{port}")})).unwrap();
        let opts = MqttConnectOptions { username: "ada".into(), subscriptions: vec![MqttSub { topic: "greetings".into(), qos: 0 }], ..Default::default() };
        let id = mqtt_connect(req, None, opts, ch).await.expect("connect over ws");
        for _ in 0..100 {
            if events.lock().unwrap().iter().any(|e| e.contains("retained hello")) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        mqtt_publish(id.clone(), "chat".into(), "hi".into(), 0, false, None).unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        mqtt_disconnect(id).unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        let ev = events.lock().unwrap().join("\n");
        assert!(ev.contains("retained hello") && ev.contains(r#""retain":true"#), "{ev}");
        assert!(ev.contains(r#""direction":"received","topic":"chat","payload":"hi""#), "echo over ws: {ev}");
        assert_eq!(seen.lock().unwrap()[..3], ["CONNECT user=true".to_string(), "SUBSCRIBE".into(), "PUBLISH chat q0".into()]);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn refused_credentials_are_explained() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(fake_broker(listener, Arc::new(Mutex::new(Vec::new()))));
        let ch = Channel::new(|_| Ok(()));
        let req: HttpRequest = serde_json::from_value(serde_json::json!({"url": format!("mqtt://127.0.0.1:{port}")})).unwrap();
        let err = mqtt_connect(req, None, MqttConnectOptions { username: "bob".into(), ..Default::default() }, ch).await.unwrap_err();
        assert_eq!(err, "Connection refused: bad username or password.");
    }
}
