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
const MAX_PDF_BYTES: usize = 48 * 1024 * 1024;

pub const PAGE_CSP: &str = "default-src 'none'; \
    script-src 'unsafe-inline' 'unsafe-eval' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com; \
    style-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com; \
    font-src data: https://fonts.gstatic.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net; \
    img-src https: data: blob:; media-src https: data: blob:; connect-src 'none'; \
    form-action 'none'; base-uri 'none'";

struct Page {
    id: String,
    content_type: &'static str,
    body: Vec<u8>,
}

fn pages() -> &'static Mutex<VecDeque<Page>> {
    static PAGES: OnceLock<Mutex<VecDeque<Page>>> = OnceLock::new();
    PAGES.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn put_bytes(body: Vec<u8>, content_type: &'static str, max: usize) -> Result<String, String> {
    if body.len() > max {
        return Err(format!(
            "That's {} MB; the limit is {} MB.",
            body.len() / (1024 * 1024),
            max / (1024 * 1024)
        ));
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    let mut q = pages().lock().map_err(|_| "visualizer store unavailable".to_string())?;
    q.push_back(Page { id: id.clone(), content_type, body });
    while q.len() > KEEP {
        q.pop_front();
    }
    Ok(id)
}

/// Keep a rendered page (the newest few only) and return its id.
pub fn put(html: String) -> Result<String, String> {
    put_bytes(html.into_bytes(), "text/html; charset=utf-8", MAX_BYTES)
}

fn get(id: &str) -> Option<(&'static str, Vec<u8>)> {
    let q = pages().lock().ok()?;
    q.iter().find(|p| p.id == id).map(|p| (p.content_type, p.body.clone()))
}

/// The `pulseviz://localhost/<id>` (or `http://pulseviz.localhost/<id>`) handler.
pub fn respond(req: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let id = req.uri().path().trim_start_matches('/');
    match get(id) {
        Some((ct, body)) => {
            let mut b = Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, ct)
                .header(header::CACHE_CONTROL, "no-store")
                .header("X-Content-Type-Options", "nosniff");
            if ct.starts_with("text/html") {
                b = b.header(header::CONTENT_SECURITY_POLICY, PAGE_CSP);
            } else {
                b = b.header(header::CONTENT_DISPOSITION, "inline");
            }
            b.body(body).unwrap_or_else(|_| Response::new(Vec::new()))
        }
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
            .body(b"This preview has expired. Send the request again.".to_vec())
            .unwrap_or_else(|_| Response::new(Vec::new())),
    }
}

/// Store a rendered visualization; the frontend loads it by id.
#[tauri::command]
pub fn set_visualization(html: String) -> Result<String, String> {
    put(html)
}

/// Store a PDF response body (base64) for the Preview tab. Only PDFs are
/// served this way, always as application/pdf with nosniff, so a response
/// can't get HTML rendered under a PDF label.
#[tauri::command]
pub fn set_pdf_preview(base64: String) -> Result<String, String> {
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(base64.trim())
        .map_err(|e| format!("Not valid base64: {e}"))?;
    if !bytes.starts_with(b"%PDF-") {
        return Err("The response body isn't a PDF document.".into());
    }
    put_bytes(bytes, "application/pdf", MAX_PDF_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The page store is global; tests that fill or evict it run one at a time.
    static STORE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn req(path: &str) -> Request<Vec<u8>> {
        Request::builder().uri(format!("pulseviz://localhost/{path}")).body(Vec::new()).unwrap()
    }

    #[test]
    fn serves_stored_pages_with_their_own_csp_and_expires_old_ones() {
        let _guard = STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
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

    #[test]
    fn pdf_previews_are_pdf_only_and_never_html() {
        let _guard = STORE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        use base64::Engine as _;
        let enc = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
        let id = set_pdf_preview(enc(b"%PDF-1.4 tiny")).unwrap();
        let r = respond(&req(&id));
        assert_eq!(r.headers().get(header::CONTENT_TYPE).unwrap(), "application/pdf");
        assert_eq!(r.headers().get("X-Content-Type-Options").unwrap(), "nosniff");
        assert!(r.headers().get(header::CONTENT_SECURITY_POLICY).is_none());
        assert!(set_pdf_preview(enc(b"<html><script>alert(1)</script>")).is_err());
        assert!(set_pdf_preview("not base64!".into()).is_err());
    }
}
