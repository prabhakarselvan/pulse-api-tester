//! Serves `pm.visualizer` pages on a dedicated `pulseviz://` protocol.
//!
//! The rendered page carries its own Content-Security-Policy (inline scripts
//! plus three public CDNs, no network calls) instead of inheriting the app's
//! strict one, and the frontend loads it in an opaque-origin sandboxed iframe,
//! so it can't reach the app, its storage or its IPC.

use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};

use tauri::http::{header, Request, Response, StatusCode};

const KEEP: usize = 16;
const MAX_BYTES: usize = 8 * 1024 * 1024;

pub const PAGE_CSP: &str = "default-src 'none'; \
    script-src 'unsafe-inline' 'unsafe-eval' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com; \
    style-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com; \
    font-src data: https://fonts.gstatic.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net; \
    img-src https: data: blob:; media-src https: data: blob:; connect-src 'none'; \
    form-action 'none'; base-uri 'none'";

fn pages() -> &'static Mutex<VecDeque<(String, String)>> {
    static PAGES: OnceLock<Mutex<VecDeque<(String, String)>>> = OnceLock::new();
    PAGES.get_or_init(|| Mutex::new(VecDeque::new()))
}

/// Keep a rendered page (the newest few only) and return its id.
pub fn put(html: String) -> Result<String, String> {
    if html.len() > MAX_BYTES {
        return Err(format!(
            "The visualization is {} MB; the limit is {} MB.",
            html.len() / (1024 * 1024),
            MAX_BYTES / (1024 * 1024)
        ));
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    let mut q = pages().lock().map_err(|_| "visualizer store unavailable".to_string())?;
    q.push_back((id.clone(), html));
    while q.len() > KEEP {
        q.pop_front();
    }
    Ok(id)
}

fn get(id: &str) -> Option<String> {
    let q = pages().lock().ok()?;
    q.iter().find(|(k, _)| k == id).map(|(_, v)| v.clone())
}

/// The `pulseviz://localhost/<id>` (or `http://pulseviz.localhost/<id>`) handler.
pub fn respond(req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let id = req.uri().path().trim_start_matches('/');
    match get(id) {
        Some(html) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .header(header::CONTENT_SECURITY_POLICY, PAGE_CSP)
            .header(header::CACHE_CONTROL, "no-store")
            .header("X-Content-Type-Options", "nosniff")
            .body(html.into_bytes())
            .unwrap_or_else(|_| Response::new(Vec::new())),
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .body(b"This visualization has expired. Send the request again.".to_vec())
            .unwrap_or_else(|_| Response::new(Vec::new())),
    }
}

/// Store a rendered visualization; the frontend loads it by id.
#[tauri::command]
pub fn set_visualization(html: String) -> Result<String, String> {
    put(html)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(path: &str) -> Request<Vec<u8>> {
        Request::builder().uri(format!("pulseviz://localhost/{path}")).body(Vec::new()).unwrap()
    }

    #[test]
    fn serves_stored_pages_with_their_own_csp_and_expires_old_ones() {
        let id = put("<p>hi</p>".into()).unwrap();
        let r = respond(&req(&id));
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(r.body(), b"<p>hi</p>");
        let csp = r.headers().get(header::CONTENT_SECURITY_POLICY).unwrap().to_str().unwrap();
        assert!(csp.contains("connect-src 'none'") && csp.contains("default-src 'none'"));
        assert_eq!(respond(&req("missing")).status(), StatusCode::NOT_FOUND);
        for i in 0..KEEP {
            put(format!("<p>{i}</p>")).unwrap();
        }
        assert_eq!(respond(&req(&id)).status(), StatusCode::NOT_FOUND, "oldest page evicted");
        assert!(put("x".repeat(MAX_BYTES + 1)).is_err());
    }
}
