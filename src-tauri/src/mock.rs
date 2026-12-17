//! A local mock server that answers with a collection's saved examples
//! (Postman's mock servers, kept on this machine). Listens on 127.0.0.1 only.

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, OnceLock};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::oneshot;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MockRoute {
    /// HTTP method, or "*" for any.
    pub method: String,
    /// Path pattern: `/users/:id`, `/users/{{id}}` (both match one segment).
    pub path: String,
    /// The example's name (selectable with `x-mock-response-name`).
    pub name: String,
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: String,
    pub delay_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MockHit {
    pub at: i64,
    pub method: String,
    pub path: String,
    pub status: u16,
    /// The example that answered (empty when nothing matched).
    pub example: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MockStatus {
    pub running: bool,
    pub port: u16,
    pub routes: usize,
    pub hits: Vec<MockHit>,
}

struct Running {
    port: u16,
    routes: usize,
    stop: oneshot::Sender<()>,
}

fn state() -> &'static Mutex<Option<Running>> {
    static S: OnceLock<Mutex<Option<Running>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(None))
}

fn hits() -> &'static Mutex<VecDeque<MockHit>> {
    static H: OnceLock<Mutex<VecDeque<MockHit>>> = OnceLock::new();
    H.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn segments(path: &str) -> Vec<&str> {
    path.split('?').next().unwrap_or("").split('/').filter(|s| !s.is_empty()).collect()
}

fn is_param(seg: &str) -> bool {
    seg.starts_with(':') || (seg.starts_with("{{") && seg.ends_with("}}"))
}

/// How well `pattern` matches `path`: None = no match; higher = more specific.
fn score(pattern: &str, path: &str) -> Option<usize> {
    let (p, q) = (segments(pattern), segments(path));
    if p.len() != q.len() {
        return None;
    }
    let mut exact = 0;
    for (a, b) in p.iter().zip(q.iter()) {
        if is_param(a) {
            continue;
        }
        if !a.eq_ignore_ascii_case(b) {
            return None;
        }
        exact += 1;
    }
    Some(exact)
}

/// Pick the example for a request: best path match for the method; among
/// equals, `x-mock-response-name` / `x-mock-response-code` choose, else the first.
pub fn choose<'a>(routes: &'a [MockRoute], method: &str, path: &str, want_name: Option<&str>, want_code: Option<u16>) -> Option<&'a MockRoute> {
    let mut best: Vec<(&MockRoute, usize)> = routes
        .iter()
        .filter(|r| r.method == "*" || r.method.eq_ignore_ascii_case(method))
        .filter_map(|r| score(&r.path, path).map(|s| (r, s)))
        .collect();
    let top = best.iter().map(|(_, s)| *s).max()?;
    best.retain(|(_, s)| *s == top);
    if let Some(n) = want_name {
        if let Some((r, _)) = best.iter().find(|(r, _)| r.name.eq_ignore_ascii_case(n)) {
            return Some(r);
        }
    }
    if let Some(c) = want_code {
        if let Some((r, _)) = best.iter().find(|(r, _)| r.status == c) {
            return Some(r);
        }
    }
    best.first().map(|(r, _)| *r)
}

fn record(hit: MockHit) {
    if let Ok(mut h) = hits().lock() {
        h.push_back(hit);
        while h.len() > 200 {
            h.pop_front();
        }
    }
}

async fn handle(mut sock: tokio::net::TcpStream, routes: Arc<Vec<MockRoute>>) {
    let mut buf = vec![0u8; 64 * 1024];
    let n = match tokio::time::timeout(std::time::Duration::from_secs(10), sock.read(&mut buf)).await {
        Ok(Ok(n)) if n > 0 => n,
        _ => return,
    };
    let head = String::from_utf8_lossy(&buf[..n]).to_string();
    let mut first = head.lines().next().unwrap_or("").split_whitespace();
    let method = first.next().unwrap_or("GET").to_string();
    let target = first.next().unwrap_or("/").to_string();
    let path = target.split('?').next().unwrap_or("/").to_string();
    let header = |name: &str| {
        head.lines().skip(1).find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.trim().eq_ignore_ascii_case(name).then(|| v.trim().to_string())
        })
    };
    let cors = "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: *\r\nAccess-Control-Allow-Methods: *\r\n";
    let (status, extra_headers, body, example, delay) = if method == "OPTIONS" && header("access-control-request-method").is_some() {
        (204, String::new(), String::new(), "(CORS preflight)".to_string(), 0)
    } else {
        let want_code = header("x-mock-response-code").and_then(|c| c.parse::<u16>().ok());
        match choose(&routes, &method, &path, header("x-mock-response-name").as_deref(), want_code) {
            Some(r) => {
                let hs: String = r
                    .headers
                    .iter()
                    .filter(|(k, _)| !matches!(k.to_ascii_lowercase().as_str(), "content-length" | "transfer-encoding" | "connection" | "content-encoding"))
                    .map(|(k, v)| format!("{k}: {v}\r\n"))
                    .collect();
                (r.status, hs, r.body.clone(), r.name.clone(), r.delay_ms)
            }
            None => {
                let available: Vec<String> = routes.iter().map(|r| format!("{} {}", r.method, r.path)).collect();
                let body = serde_json::json!({
                    "error": format!("No saved example matches {method} {path}"),
                    "hint": "Save a response as an example on the request in Pulse, then restart the mock server.",
                    "routes": available,
                })
                .to_string();
                (404, "Content-Type: application/json\r\n".to_string(), body, String::new(), 0)
            }
        }
    };
    if delay > 0 {
        tokio::time::sleep(std::time::Duration::from_millis(delay.min(60_000))).await;
    }
    let reason = http::StatusCode::from_u16(status).ok().and_then(|s| s.canonical_reason()).unwrap_or("");
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\n{extra_headers}{cors}X-Mock-Example: {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        example.replace(['\r', '\n'], " "),
        body.len()
    );
    let _ = sock.write_all(resp.as_bytes()).await;
    if method != "HEAD" {
        let _ = sock.write_all(body.as_bytes()).await;
    }
    let _ = sock.shutdown().await;
    record(MockHit { at: crate::model::now_millis(), method, path, status, example });
}

/// Start (or restart) the mock server on 127.0.0.1:`port`.
#[tauri::command]
pub async fn mock_start(port: u16, routes: Vec<MockRoute>) -> Result<String, String> {
    mock_stop();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| format!("Couldn't start the mock server on port {port} ({e}). Try another port."))?;
    let actual = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    let (tx, mut rx) = oneshot::channel::<()>();
    let count = routes.len();
    let routes = Arc::new(routes);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut rx => break,
                acc = listener.accept() => {
                    if let Ok((sock, _)) = acc {
                        tokio::spawn(handle(sock, routes.clone()));
                    }
                }
            }
        }
    });
    if let Ok(mut s) = state().lock() {
        *s = Some(Running { port: actual, routes: count, stop: tx });
    }
    if let Ok(mut h) = hits().lock() {
        h.clear();
    }
    Ok(format!("http://localhost:{actual}"))
}

#[tauri::command]
pub fn mock_stop() {
    if let Ok(mut s) = state().lock() {
        if let Some(r) = s.take() {
            let _ = r.stop.send(());
        }
    }
}

#[tauri::command]
pub fn mock_status() -> MockStatus {
    let s = state().lock().ok();
    let (running, port, routes) = match s.as_ref().and_then(|g| g.as_ref()) {
        Some(r) => (true, r.port, r.routes),
        None => (false, 0, 0),
    };
    MockStatus { running, port, routes, hits: hits().lock().map(|h| h.iter().cloned().collect()).unwrap_or_default() }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(method: &str, path: &str, name: &str, status: u16) -> MockRoute {
        MockRoute { method: method.into(), path: path.into(), name: name.into(), status, body: name.into(), ..Default::default() }
    }

    #[test]
    fn routes_match_by_method_and_specificity() {
        let routes = vec![
            r("GET", "/users/:id", "one user", 200),
            r("GET", "/users/me", "me", 200),
            r("GET", "/users/{{id}}", "missing", 404),
            r("POST", "/users", "created", 201),
            r("*", "/health", "ok", 200),
        ];
        assert_eq!(choose(&routes, "GET", "/users/me", None, None).unwrap().name, "me", "exact beats :param");
        assert_eq!(choose(&routes, "GET", "/users/42?x=1", None, None).unwrap().name, "one user");
        assert_eq!(choose(&routes, "GET", "/users/42", Some("missing"), None).unwrap().status, 404, "x-mock-response-name");
        assert_eq!(choose(&routes, "GET", "/users/42", None, Some(404)).unwrap().name, "missing", "x-mock-response-code");
        assert_eq!(choose(&routes, "POST", "/users", None, None).unwrap().status, 201);
        assert_eq!(choose(&routes, "DELETE", "/health/", None, None).unwrap().name, "ok");
        assert!(choose(&routes, "PUT", "/users", None, None).is_none());
        assert!(choose(&routes, "GET", "/users/1/posts", None, None).is_none());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn serves_examples_over_http() {
        let mut routes = vec![r("GET", "/items/:id", "item", 200)];
        routes[0].headers = vec![("Content-Type".into(), "application/json".into())];
        routes[0].body = "{\"id\":7}".into();
        let base = mock_start(0, routes).await.unwrap();
        let port: u16 = base.rsplit(':').next().unwrap().parse().unwrap();
        let get = |target: &'static str| async move {
            let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            s.write_all(format!("GET {target} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes()).await.unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).await.unwrap();
            out
        };
        let ok = get("/items/7").await;
        assert!(ok.starts_with("HTTP/1.1 200 OK") && ok.contains("Content-Type: application/json") && ok.ends_with("{\"id\":7}"), "{ok}");
        assert!(ok.contains("Access-Control-Allow-Origin: *"));
        let miss = get("/nope").await;
        assert!(miss.starts_with("HTTP/1.1 404") && miss.contains("No saved example matches GET /nope"), "{miss}");
        let st = mock_status();
        assert!(st.running && st.hits.len() == 2 && st.hits[0].example == "item");
        mock_stop();
        assert!(!mock_status().running);
    }
}
