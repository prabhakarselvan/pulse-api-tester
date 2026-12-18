//! The instrumented HTTP client.
//!
//! Rather than a high-level client, we drive the request phase-by-phase so we
//! can timestamp DNS → TCP → TLS → TTFB → download individually and capture the
//! resolver, certificate chain, cipher and negotiated protocol along the way.

use crate::model::*;
use crate::net::{authsig, dns, tls};
use anyhow::{anyhow, bail, Context};
use base64::Engine;
use bytes::Bytes;
use http::{Method, Version};
use http_body_util::{BodyExt, Full};
use hyper::Request;
use hyper_util::rt::{TokioExecutor, TokioIo};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::task::{Context as TaskContext, Poll};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use url::Url;

/// Max encrypted bytes captured per direction for the raw-wire "Encrypted" view.
const TLS_TAP_CAP: usize = 16 * 1024;
/// Max decrypted HTTP/2 frame bytes captured per direction for the frame view.
const H2_TAP_CAP: usize = 32 * 1024;

/// Hard ceiling on redirects, whatever a request asks for.
const MAX_REDIRECTS: usize = 50;
/// Cap base64-encoded binary bodies so we don't ship enormous payloads to the UI.
const BASE64_CAP: usize = 8 * 1024 * 1024;

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

/// Public entry point used by the Tauri command. Errors become display strings.
/// The WHOLE request (all redirect hops: DNS, TLS, request, and body) is bounded
/// by `timeout_ms` so a slow or dead peer can never hang the request forever.
pub async fn execute(req: HttpRequest) -> Result<HttpResponse, String> {
    let timeout = Duration::from_millis(req.timeout_ms.max(1));
    match tokio::time::timeout(timeout, execute_inner(req)).await {
        Ok(result) => result.map_err(|e| format!("{e:#}")),
        Err(_) => Err(format!("request timed out after {} ms", timeout.as_millis())),
    }
}

/// Result of a single request to a single URL (one hop).
struct SingleResult {
    status: u16,
    status_text: String,
    headers: Vec<KeyValue>,
    raw_body: Bytes,
    content_encoding: Option<String>,
    content_type: Option<String>,
    location: Option<String>,
    timings: Timings,
    network: NetworkInfo,
    raw_request: String,
    raw_response_head: String,
    tls_tx_b64: String,
    tls_rx_b64: String,
    tls_tx_total: u64,
    tls_rx_total: u64,
    h2_tx_b64: String,
    h2_rx_b64: String,
    h2_tx_total: u64,
    h2_rx_total: u64,
}

async fn execute_inner(req: HttpRequest) -> anyhow::Result<HttpResponse> {
    let overall = Instant::now();

    let mut url = build_url(&req)?;
    let mut method = req.method.trim().to_uppercase();
    if method.is_empty() {
        method = "GET".into();
    }

    let prepared = prepare_request(&req)?;
    let mut headers = prepared.headers;
    apply_default_headers(&mut headers, &req);
    let mut body = prepared.body;

    let mut redirects: Vec<RedirectHop> = Vec::new();
    let mut hop_list: Vec<Hop> = Vec::new();
    let mut hops = 0usize;
    let mut digest_retried = false;
    let now_ms = crate::model::now_millis();

    loop {
        // Attach jar cookies for THIS hop's destination (recomputed per hop, so a
        // cross-origin redirect gets the right cookies), merged with any manual
        // Cookie header the user set. Then capture Set-Cookie from the response —
        // including on redirect hops, which is how login→session flows work.
        let send_headers = if req.disable_cookie_jar {
            headers.clone()
        } else {
            apply_jar_cookies(&headers, &url, now_ms)
        };
        let mut single = perform_single(&url, &method, &send_headers, body.clone(), &req).await?;
        if crate::net::cookies::enabled() && !req.disable_cookie_jar {
            let set: Vec<String> = single
                .headers
                .iter()
                .filter(|h| h.key.eq_ignore_ascii_case("set-cookie"))
                .map(|h| h.value.clone())
                .collect();
            if !set.is_empty() {
                crate::net::cookies::store(&url, &set, now_ms);
            }
        }

        // Record this hop (every redirect + the final request).
        hop_list.push(Hop {
            method: method.clone(),
            url: url.to_string(),
            status: single.status,
            status_text: single.status_text.clone(),
            http_version: single.network.connection.http_version.clone(),
            remote_addr: single.network.connection.remote_addr.clone(),
            timings: Timings {
                total_ms: single.timings.dns_ms
                    + single.timings.tcp_ms
                    + single.timings.tls_ms
                    + single.timings.ttfb_ms
                    + single.timings.download_ms,
                ..single.timings.clone()
            },
        });

        // Digest auth (RFC 2617 / 7616): on a 401 challenge, compute the
        // response from the server's WWW-Authenticate nonce and retry ONCE on
        // the same URL. Guarded so a server that keeps 401-ing can't loop.
        if req.auth.kind == "digest" && single.status == 401 && !digest_retried {
            if let Some(h) =
                crate::net::digest::respond(&req.auth, &method, &url, &single.headers, &body)
            {
                headers.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization"));
                headers.push(("Authorization".into(), h));
                digest_retried = true;
                continue;
            }
        }

        let is_redirect = matches!(single.status, 301 | 302 | 303 | 307 | 308);
        let max_hops = (req.max_redirects as usize).min(MAX_REDIRECTS);
        if req.follow_redirects && is_redirect && hops < max_hops {
            if let Some(loc) = single.location.clone() {
                let next = url.join(&loc).unwrap_or_else(|_| url.clone());
                redirects.push(RedirectHop {
                    status: single.status,
                    url: url.to_string(),
                    location: next.to_string(),
                });
                // Redirect method/body semantics.
                match single.status {
                    303 => {
                        if method != "HEAD" {
                            method = "GET".into();
                        }
                        body = Bytes::new();
                        strip_body_headers(&mut headers);
                    }
                    301 | 302 => {
                        if method == "POST" && !req.follow_original_method {
                            method = "GET".into();
                            body = Bytes::new();
                            strip_body_headers(&mut headers);
                        }
                    }
                    _ => { /* 307 / 308 preserve method + body */ }
                }
                // Never forward credentials to a different origin (prevents
                // leaking Authorization / Cookie / API-key to an attacker host
                // that a redirect points to).
                if !same_origin(&url, &next) {
                    // Opt-in (Postman's "Follow Authorization header"): keep
                    // Authorization only; cookies and API keys still go.
                    let keep: Vec<(String, String)> = if req.follow_auth_header {
                        headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case("authorization")).cloned().collect()
                    } else {
                        Vec::new()
                    };
                    strip_sensitive_headers(&mut headers, &req.auth);
                    headers.extend(keep);
                }
                url = next;
                hops += 1;
                continue;
            }
        }

        // Finalize the last hop into the response.
        single.timings.total_ms = ms(overall.elapsed());
        single.network.redirects = redirects;
        single.network.hops = hop_list;

        let decoded = decompress(&single.raw_body, single.content_encoding.as_deref());
        let body_size_bytes = decoded.len() as u64;
        let is_image = single
            .content_type
            .as_deref()
            .map(|c| c.starts_with("image/"))
            .unwrap_or(false);
        let is_utf8 = std::str::from_utf8(&decoded).is_ok();
        let body_text = if is_utf8 {
            String::from_utf8_lossy(&decoded).to_string()
        } else {
            String::new()
        };
        let body_base64 = if (is_image || !is_utf8) && decoded.len() <= BASE64_CAP {
            Some(base64::engine::general_purpose::STANDARD.encode(&decoded))
        } else {
            None
        };

        return Ok(HttpResponse {
            status: single.status,
            status_text: single.status_text,
            headers: single.headers,
            body: body_text,
            body_base64,
            content_type: single.content_type,
            timings: single.timings,
            network: single.network,
            final_url: url.to_string(),
            body_size_bytes,
            raw_request: single.raw_request,
            raw_response_head: single.raw_response_head,
            tls_tx_b64: single.tls_tx_b64,
            tls_rx_b64: single.tls_rx_b64,
            tls_tx_total: single.tls_tx_total,
            tls_rx_total: single.tls_rx_total,
            h2_tx_b64: single.h2_tx_b64,
            h2_rx_b64: single.h2_rx_b64,
            h2_tx_total: single.h2_tx_total,
            h2_rx_total: single.h2_rx_total,
        });
    }
}

async fn perform_single(
    url: &Url,
    method: &str,
    headers: &[(String, String)],
    body: Bytes,
    req: &HttpRequest,
) -> anyhow::Result<SingleResult> {
    let scheme = url.scheme().to_string();
    if scheme != "http" && scheme != "https" {
        bail!("unsupported URL scheme: {scheme}");
    }
    let is_tls = scheme == "https";
    let host = url
        .host_str()
        .ok_or_else(|| anyhow!("URL has no host"))?
        .to_string();
    let port = url
        .port_or_known_default()
        .ok_or_else(|| anyhow!("cannot determine port"))?;
    let timeout = Duration::from_millis(req.timeout_ms.max(1));
    // The request's own proxy, else Settings → Proxy (custom or system).
    let proxy = crate::net::settings::effective_proxy(&req.proxy_url, &scheme, &host, port);
    let want_reuse = req.reuse_connection;
    // Mutual TLS: the request's own certificate, else Settings → Certificates by host.
    let host_cert = if req.client_cert_pem.trim().is_empty() {
        crate::net::settings::client_cert_for(&host, port)
    } else {
        None
    };
    let (cert_pem, key_pem) = match &host_cert {
        Some(c) => (c.cert_pem.as_str(), c.key_pem.as_str()),
        None => (req.client_cert_pem.as_str(), req.client_key_pem.as_str()),
    };

    let request_size_bytes = estimate_request_size(url, method, headers, body.len());
    let req_body = body.clone();

    // --- HTTP over a Unix domain socket (curl's --unix-socket) -------------
    if !req.unix_socket.trim().is_empty() {
        return perform_unix(url, method, headers, body, req, &scheme, request_size_bytes, timeout).await;
    }

    // --- Fast path: reuse a live, pooled keep-alive connection -------------
    if want_reuse {
        let key = pool_key(&scheme, &host, port, req, &proxy, cert_pem);
        if let Some(mut pooled) = pool_take(&key).await {
            // Probe liveness first; only commit to the pooled socket if it is
            // ready (so a server-closed idle connection falls through to a
            // fresh connect WITHOUT risking a double-send).
            if ready_sender(&mut pooled.sender).await {
                let use_h2 = pooled.sender.is_h2();
                let hyper_req = build_hyper_request(url, method, headers, body.clone(), use_h2)?;
                let (parts, resp_body, ttfb, dl) =
                    send_on_sender(&mut pooled.sender, hyper_req).await?;
                let http_version = pooled.connection.http_version.clone();
                let raw_request = build_raw_request(url, method, headers, &req_body, &http_version);
                let raw_response_head = build_raw_response_head(&http_version, &parts);
                let mut dns = pooled.dns.clone();
                dns.lookup_ms = 0.0; // reused: no DNS/TCP/TLS this time
                let timings = Timings {
                    dns_ms: 0.0,
                    tcp_ms: 0.0,
                    tls_ms: 0.0,
                    ttfb_ms: ttfb,
                    download_ms: dl,
                    total_ms: 0.0,
                };
                let result = finalize_single(
                    parts,
                    resp_body,
                    timings,
                    dns,
                    pooled.tls_info.clone(),
                    pooled.connection.clone(),
                    request_size_bytes,
                    scheme.clone(),
                    raw_request,
                    raw_response_head,
                );
                pool_put(key, pooled).await;
                return Ok(result);
            }
            // Not ready → stale connection; drop it and connect fresh below.
        }
    }

    // --- DNS (skipped through a proxy: the proxy resolves the host) ---------
    let mut dns_result = if proxy.is_empty() {
        dns::resolve(&host).await.context("DNS resolution failed")?
    } else {
        dns::via_proxy()
    };
    let dns_ms = if dns_result.info.was_ip_literal {
        0.0
    } else {
        dns_result.info.lookup_ms
    };
    if proxy.is_empty() && dns_result.addresses.is_empty() {
        bail!("no IP addresses found for host {host}");
    }

    // --- TCP (direct, or through an HTTP proxy CONNECT tunnel) -------------
    let tcp_start = Instant::now();
    let (tcp, used_label) = if proxy.is_empty() {
        let (tcp, used_ip) = connect_any(&dns_result.addresses, port, timeout).await?;
        (tcp, used_ip.to_string())
    } else {
        let (tcp, proxy_label) = proxy_connect(&proxy, &host, port, timeout).await?;
        (tcp, format!("{proxy_label} (proxy)"))
    };
    let tcp_ms = ms(tcp_start.elapsed());
    let _ = tcp.set_nodelay(true);
    dns_result.info.used_address = Some(used_label);
    let local_addr = tcp.local_addr().ok().map(|a| a.to_string());
    let remote_addr = tcp.peer_addr().ok().map(|a| a.to_string());

    // --- TLS + HTTP handshake ----------------------------------------------
    let mut tap: Option<(Tap, Tap)> = None;
    let mut h2_tap: Option<(Tap, Tap)> = None;
    let (parts, resp_body, ttfb_ms, download_ms, tls_info, tls_ms, http_version, sender) = if is_tls
    {
        // Tap the TCP socket underneath TLS so we capture the ciphertext.
        let tx: Tap = Arc::new(std::sync::Mutex::new(TapBuf::new(TLS_TAP_CAP)));
        let rx: Tap = Arc::new(std::sync::Mutex::new(TapBuf::new(TLS_TAP_CAP)));
        let tapped = TappedStream {
            inner: tcp,
            tx: tx.clone(),
            rx: rx.clone(),
        };
        let tls_start = Instant::now();
        let (tls_stream, tls_info, is_h2) = tls::handshake(
            tapped,
            &host,
            req.verify_tls,
            cert_pem,
            key_pem,
            req.http_version == "http1",
        )
        .await?; // its error already starts "TLS handshake failed"
        let tls_ms = ms(tls_start.elapsed());
        // Drop the handshake records — from here the tap holds only the
        // application data encrypted under the negotiated cipher suite.
        if let Ok(mut g) = tx.lock() {
            g.clear();
        }
        if let Ok(mut g) = rx.lock() {
            g.clear();
        }
        tap = Some((tx, rx));
        // For HTTP/2, add a second tap ABOVE TLS to capture the decrypted h2
        // frames (connection preface + frames). HTTP/1.1 isn't framed, so skip.
        let mut sender = if is_h2 {
            let h2tx: Tap = Arc::new(std::sync::Mutex::new(TapBuf::new(H2_TAP_CAP)));
            let h2rx: Tap = Arc::new(std::sync::Mutex::new(TapBuf::new(H2_TAP_CAP)));
            h2_tap = Some((h2tx.clone(), h2rx.clone()));
            let framed = TappedStream {
                inner: tls_stream,
                tx: h2tx,
                rx: h2rx,
            };
            establish(TokioIo::new(framed), true)
                .await
                .context("HTTP handshake failed")?
        } else {
            establish(TokioIo::new(tls_stream), false)
                .await
                .context("HTTP handshake failed")?
        };
        let hyper_req = build_hyper_request(url, method, headers, body.clone(), is_h2)?;
        let (parts, bytes, ttfb, dl) = send_on_sender(&mut sender, hyper_req).await?;
        let ver = http_version_string(is_h2, &parts.version);
        (parts, bytes, ttfb, dl, Some(tls_info), tls_ms, ver, sender)
    } else {
        let mut sender = establish(TokioIo::new(tcp), false)
            .await
            .context("HTTP handshake failed")?;
        let hyper_req = build_hyper_request(url, method, headers, body.clone(), false)?;
        let (parts, bytes, ttfb, dl) = send_on_sender(&mut sender, hyper_req).await?;
        let ver = http_version_string(false, &parts.version);
        (parts, bytes, ttfb, dl, None, 0.0, ver, sender)
    };

    // --- Raw wire reconstruction ------------------------------------------
    let raw_request = build_raw_request(url, method, headers, &req_body, &http_version);
    let raw_response_head = build_raw_response_head(&http_version, &parts);

    let connection = Connection {
        local_addr,
        remote_addr,
        http_version: http_version.clone(),
    };
    let timings = Timings {
        dns_ms,
        tcp_ms,
        tls_ms,
        ttfb_ms,
        download_ms,
        total_ms: 0.0,
    };
    let dns_info = dns_result.info;

    // Return the fresh connection to the pool for subsequent keep-alive reuse —
    // but only if the server didn't signal it will close it (`Connection: close`,
    // or HTTP/1.0 without an explicit keep-alive). Pooling a to-be-closed socket
    // would cause the next reused request to fail.
    if want_reuse && response_allows_reuse(&parts) {
        let key = pool_key(&scheme, &host, port, req, &proxy, cert_pem);
        pool_put(
            key,
            Pooled {
                sender,
                tls_info: tls_info.clone(),
                connection: connection.clone(),
                dns: dns_info.clone(),
            },
        )
        .await;
    }

    let mut result = finalize_single(
        parts,
        resp_body,
        timings,
        dns_info,
        tls_info,
        connection,
        request_size_bytes,
        scheme,
        raw_request,
        raw_response_head,
    );
    if let Some((tx, rx)) = tap {
        let (tx_b64, tx_total) = snapshot_tap(&tx);
        let (rx_b64, rx_total) = snapshot_tap(&rx);
        result.tls_tx_b64 = tx_b64;
        result.tls_rx_b64 = rx_b64;
        result.tls_tx_total = tx_total;
        result.tls_rx_total = rx_total;
    }
    if let Some((tx, rx)) = h2_tap {
        let (tx_b64, tx_total) = snapshot_tap(&tx);
        let (rx_b64, rx_total) = snapshot_tap(&rx);
        result.h2_tx_b64 = tx_b64;
        result.h2_rx_b64 = rx_b64;
        result.h2_tx_total = tx_total;
        result.h2_rx_total = rx_total;
    }
    Ok(result)
}

/// Send over a Unix domain socket: the URL still names the path and Host
/// (e.g. http://localhost/v1.43/containers/json); DNS, TCP, TLS, proxy and
/// pooling don't apply.
#[allow(clippy::too_many_arguments)]
async fn perform_unix(
    url: &Url,
    method: &str,
    headers: &[(String, String)],
    body: Bytes,
    req: &HttpRequest,
    scheme: &str,
    request_size_bytes: u64,
    timeout: Duration,
) -> anyhow::Result<SingleResult> {
    let path = req.unix_socket.trim();
    if scheme == "https" {
        bail!("Use an http:// URL with a Unix socket (TLS over a socket file isn't supported).");
    }
    #[cfg(unix)]
    {
        let started = Instant::now();
        let sock = tokio::time::timeout(timeout, tokio::net::UnixStream::connect(path))
            .await
            .map_err(|_| anyhow!("connecting to the Unix socket {path} timed out"))?
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::NotFound => anyhow!("There's no socket at {path}. Is the service running?"),
                std::io::ErrorKind::PermissionDenied => anyhow!("Permission denied for {path}."),
                std::io::ErrorKind::ConnectionRefused => anyhow!("Nothing is listening on {path}."),
                _ => anyhow!("connecting to the Unix socket {path}: {e}"),
            })?;
        let connect_ms = ms(started.elapsed());
        let mut sender = establish(TokioIo::new(sock), false).await.context("HTTP handshake failed")?;
        let hyper_req = build_hyper_request(url, method, headers, body.clone(), false)?;
        let (parts, bytes, ttfb, dl) = send_on_sender(&mut sender, hyper_req).await?;
        let ver = http_version_string(false, &parts.version);
        let raw_request = build_raw_request(url, method, headers, &body, &ver);
        let raw_response_head = build_raw_response_head(&ver, &parts);
        let label = format!("unix:{path}");
        let connection = Connection { local_addr: None, remote_addr: Some(label.clone()), http_version: ver };
        let timings = Timings { dns_ms: 0.0, tcp_ms: connect_ms, tls_ms: 0.0, ttfb_ms: ttfb, download_ms: dl, total_ms: 0.0 };
        let dns = DnsInfo { used_address: Some(label), ..Default::default() };
        Ok(finalize_single(parts, bytes, timings, dns, None, connection, request_size_bytes, scheme.to_string(), raw_request, raw_response_head))
    }
    #[cfg(not(unix))]
    {
        let _ = (url, method, headers, body, request_size_bytes, timeout);
        bail!("Unix sockets aren't available on this system ({path}).")
    }
}

/// Parse `parts` + body into a `SingleResult`, shared by the fresh and the
/// pooled-reuse code paths.
#[allow(clippy::too_many_arguments)]
fn finalize_single(
    parts: http::response::Parts,
    resp_body: Bytes,
    timings: Timings,
    dns: DnsInfo,
    tls_info: Option<TlsInfo>,
    connection: Connection,
    request_size_bytes: u64,
    scheme: String,
    raw_request: String,
    raw_response_head: String,
) -> SingleResult {
    let mut resp_headers = Vec::new();
    let mut content_type = None;
    let mut content_encoding = None;
    let mut location = None;
    for (name, value) in parts.headers.iter() {
        let k = name.as_str().to_string();
        let v = String::from_utf8_lossy(value.as_bytes()).to_string();
        let lk = k.to_ascii_lowercase();
        if lk == "content-type" && content_type.is_none() {
            content_type = Some(v.clone());
        }
        if lk == "content-encoding" && content_encoding.is_none() {
            content_encoding = Some(v.clone());
        }
        if lk == "location" && location.is_none() {
            location = Some(v.clone());
        }
        resp_headers.push(KeyValue {
            enabled: true,
            key: k,
            value: v,
            ..Default::default()
        });
    }

    let response_size_bytes = resp_body.len() as u64;
    let network = NetworkInfo {
        dns,
        tls: tls_info,
        connection,
        redirects: Vec::new(),
        hops: Vec::new(),
        request_size_bytes,
        response_size_bytes,
        scheme,
    };

    SingleResult {
        status: parts.status.as_u16(),
        status_text: parts.status.canonical_reason().unwrap_or("").to_string(),
        headers: resp_headers,
        raw_body: resp_body,
        content_encoding,
        content_type,
        location,
        timings,
        network,
        raw_request,
        raw_response_head,
        tls_tx_b64: String::new(),
        tls_rx_b64: String::new(),
        tls_tx_total: 0,
        tls_rx_total: 0,
        h2_tx_b64: String::new(),
        h2_rx_b64: String::new(),
        h2_tx_total: 0,
        h2_rx_total: 0,
    }
}

/// Reconstruct a human-readable raw HTTP request (request line + headers + body).
fn build_raw_request(
    url: &Url,
    method: &str,
    headers: &[(String, String)],
    body: &Bytes,
    ver: &str,
) -> String {
    let host = url.host_str().unwrap_or("");
    let authority = match url.port() {
        Some(p) => format!("{host}:{p}"),
        None => host.to_string(),
    };
    let mut path = url.path().to_string();
    if let Some(q) = url.query() {
        path.push('?');
        path.push_str(q);
    }
    if path.is_empty() {
        path.push('/');
    }
    let mut s = format!("{method} {path} {ver}\r\n");
    s.push_str(&format!("Host: {authority}\r\n"));
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("host") {
            continue;
        }
        s.push_str(k);
        s.push_str(": ");
        s.push_str(v);
        s.push_str("\r\n");
    }
    if !body.is_empty()
        && !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-length"))
    {
        s.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    s.push_str("\r\n");
    match std::str::from_utf8(body) {
        Ok(t) => s.push_str(t),
        Err(_) => s.push_str(&format!("<{} bytes of binary data>", body.len())),
    }
    s
}

/// Reconstruct the raw HTTP response head (status line + headers).
fn build_raw_response_head(ver: &str, parts: &http::response::Parts) -> String {
    let reason = parts.status.canonical_reason().unwrap_or("");
    let mut s = format!("{ver} {} {reason}\r\n", parts.status.as_u16());
    for (name, value) in parts.headers.iter() {
        s.push_str(name.as_str());
        s.push_str(": ");
        s.push_str(&String::from_utf8_lossy(value.as_bytes()));
        s.push_str("\r\n");
    }
    s
}

// ---------------------------------------------------------------------------
// Connection senders + keep-alive pool
// ---------------------------------------------------------------------------

/// An HTTP request sender over an established connection (HTTP/1.1 or HTTP/2).
enum PooledSender {
    H1(hyper::client::conn::http1::SendRequest<Full<Bytes>>),
    H2(hyper::client::conn::http2::SendRequest<Full<Bytes>>),
}

impl PooledSender {
    fn is_h2(&self) -> bool {
        matches!(self, PooledSender::H2(_))
    }
}

/// A pooled, idle keep-alive connection plus the network detail we captured when
/// it was first opened (so reused requests can still report TLS / addressing).
struct Pooled {
    sender: PooledSender,
    tls_info: Option<TlsInfo>,
    connection: Connection,
    dns: DnsInfo,
}

/// Global keep-alive connection pool, keyed by origin + TLS/proxy/cert identity.
static POOL: OnceLock<Mutex<HashMap<String, Pooled>>> = OnceLock::new();

fn pool() -> &'static Mutex<HashMap<String, Pooled>> {
    POOL.get_or_init(|| Mutex::new(HashMap::new()))
}

async fn pool_take(key: &str) -> Option<Pooled> {
    pool().lock().await.remove(key)
}

async fn pool_put(key: String, p: Pooled) {
    pool().lock().await.insert(key, p);
}

/// Pool key: same origin + verify flag + proxy + client-cert identity may share
/// a connection; anything differing must not.
fn pool_key(scheme: &str, host: &str, port: u16, req: &HttpRequest, proxy: &str, cert_pem: &str) -> String {
    let cert_tag = if cert_pem.trim().is_empty() { 0 } else { cheap_hash(cert_pem) };
    format!(
        "{scheme}://{host}:{port}|v={}|p={}|c={cert_tag}|h={}",
        req.verify_tls,
        proxy.trim(),
        if req.http_version == "http1" { "1" } else { "auto" }
    )
}

/// FNV-1a — a cheap, dependency-free hash to tag a client certificate identity.
fn cheap_hash(s: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// Is the pooled sender ready to accept a new request (connection still alive)?
async fn ready_sender(sender: &mut PooledSender) -> bool {
    match sender {
        PooledSender::H1(s) => s.ready().await.is_ok(),
        PooledSender::H2(s) => s.ready().await.is_ok(),
    }
}

// ---------------------------------------------------------------------------
// Socket tap — records the raw (encrypted) bytes crossing the TCP socket
// underneath TLS, so the UI can show the ciphertext on the wire.
// ---------------------------------------------------------------------------

/// A capped byte recorder: keeps the first `cap` bytes plus a running total.
struct TapBuf {
    data: Vec<u8>,
    total: u64,
    cap: usize,
}

impl TapBuf {
    fn new(cap: usize) -> Self {
        TapBuf {
            data: Vec::new(),
            total: 0,
            cap,
        }
    }
    fn record(&mut self, bytes: &[u8]) {
        self.total += bytes.len() as u64;
        if self.data.len() < self.cap {
            let take = (self.cap - self.data.len()).min(bytes.len());
            self.data.extend_from_slice(&bytes[..take]);
        }
    }
    fn clear(&mut self) {
        self.data.clear();
        self.total = 0;
    }
}

type Tap = Arc<std::sync::Mutex<TapBuf>>;

fn snapshot_tap(tap: &Tap) -> (String, u64) {
    match tap.lock() {
        Ok(g) => (
            base64::engine::general_purpose::STANDARD.encode(&g.data),
            g.total,
        ),
        Err(_) => (String::new(), 0),
    }
}

/// Wraps an IO and tees every byte written (`tx`) and read (`rx`) into tap
/// buffers. Placed under TLS, so it records the encrypted records on the wire.
struct TappedStream<S> {
    inner: S,
    tx: Tap,
    rx: Tap,
}

impl<S: AsyncRead + Unpin> AsyncRead for TappedStream<S> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let me = self.get_mut();
        let before = buf.filled().len();
        let r = Pin::new(&mut me.inner).poll_read(cx, buf);
        if let Poll::Ready(Ok(())) = &r {
            let fresh = &buf.filled()[before..];
            if !fresh.is_empty() {
                if let Ok(mut g) = me.rx.lock() {
                    g.record(fresh);
                }
            }
        }
        r
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for TappedStream<S> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        data: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let me = self.get_mut();
        let r = Pin::new(&mut me.inner).poll_write(cx, data);
        if let Poll::Ready(Ok(n)) = &r {
            if *n > 0 {
                if let Ok(mut g) = me.tx.lock() {
                    g.record(&data[..*n]);
                }
            }
        }
        r
    }
    fn poll_flush(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<std::io::Result<()>> {
        let me = self.get_mut();
        Pin::new(&mut me.inner).poll_flush(cx)
    }
    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<std::io::Result<()>> {
        let me = self.get_mut();
        Pin::new(&mut me.inner).poll_shutdown(cx)
    }
}

/// Perform the HTTP handshake over an already-connected (and possibly
/// TLS-wrapped) IO, returning a reusable request sender. The connection task is
/// spawned and kept alive as long as the sender is held (enabling keep-alive).
async fn establish<IO>(io: IO, use_h2: bool) -> anyhow::Result<PooledSender>
where
    IO: hyper::rt::Read + hyper::rt::Write + Unpin + Send + 'static,
{
    if use_h2 {
        let (sender, conn) =
            hyper::client::conn::http2::handshake(TokioExecutor::new(), io).await?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        Ok(PooledSender::H2(sender))
    } else {
        let (sender, conn) = hyper::client::conn::http1::handshake(io).await?;
        tokio::spawn(async move {
            let _ = conn.await;
        });
        Ok(PooledSender::H1(sender))
    }
}

/// Send one request on a sender and read the full response, timing TTFB and
/// download separately.
async fn send_on_sender(
    sender: &mut PooledSender,
    req: Request<Full<Bytes>>,
) -> anyhow::Result<(http::response::Parts, Bytes, f64, f64)> {
    match sender {
        PooledSender::H1(s) => s.ready().await?,
        PooledSender::H2(s) => s.ready().await?,
    }
    let send_start = Instant::now();
    let resp = match sender {
        PooledSender::H1(s) => s.send_request(req).await?,
        PooledSender::H2(s) => s.send_request(req).await?,
    };
    let ttfb = ms(send_start.elapsed());
    let (parts, body) = resp.into_parts();
    // Declared Content-Length, if any — used to detect a truncated body hidden
    // behind an unclean (no close_notify) TLS shutdown.
    let expected_len = parts
        .headers
        .get(hyper::header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());
    let dl_start = Instant::now();
    let bytes = collect_body(body, expected_len, crate::net::settings::max_response_bytes()).await?;
    let dl = ms(dl_start.elapsed());
    Ok((parts, bytes, ttfb, dl))
}

// ---------------------------------------------------------------------------
// HTTP proxy (CONNECT tunnelling)
// ---------------------------------------------------------------------------

/// Open a TCP connection to an HTTP proxy and establish a `CONNECT` tunnel to
/// `host:port`. Returns the tunneled stream and a "proxyhost:proxyport" label.
/// (SOCKS is not supported; the one SOCKS crate is blocked by the corporate
/// proxy mirror.) Both HTTP and HTTPS targets are tunnelled via CONNECT.
pub(crate) async fn proxy_connect(
    proxy: &str,
    host: &str,
    port: u16,
    timeout: Duration,
) -> anyhow::Result<(TcpStream, String)> {
    let (phost, pport, pcreds) = parse_proxy(proxy)?;
    let mut stream =
        tokio::time::timeout(timeout, TcpStream::connect((phost.as_str(), pport)))
            .await
            .map_err(|_| anyhow!("proxy connect to {phost}:{pport} timed out"))?
            .with_context(|| format!("connecting to proxy {phost}:{pport}"))?;
    let _ = stream.set_nodelay(true);

    let mut connect = format!("CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n");
    if let Some(basic) = pcreds {
        connect.push_str(&format!("Proxy-Authorization: Basic {basic}\r\n"));
    }
    connect.push_str("Proxy-Connection: keep-alive\r\n\r\n");
    stream
        .write_all(connect.as_bytes())
        .await
        .context("sending CONNECT to proxy")?;

    // Read the proxy's response head (until CRLF CRLF).
    let mut buf: Vec<u8> = Vec::with_capacity(256);
    let mut tmp = [0u8; 256];
    loop {
        let n = tokio::time::timeout(timeout, stream.read(&mut tmp))
            .await
            .map_err(|_| anyhow!("proxy CONNECT response timed out"))?
            .context("reading proxy CONNECT response")?;
        if n == 0 {
            bail!("proxy closed the connection during CONNECT");
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
        if buf.len() > 16 * 1024 {
            bail!("proxy CONNECT response head too large");
        }
    }

    let head = String::from_utf8_lossy(&buf);
    let status_line = head.lines().next().unwrap_or("");
    let ok = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|c| c.parse::<u16>().ok())
        .map(|c| (200..300).contains(&c))
        .unwrap_or(false);
    if !ok {
        bail!("proxy refused CONNECT: {}", status_line.trim());
    }
    Ok((stream, format!("{phost}:{pport}")))
}

/// Parse a proxy spec into `(host, port, optional base64("user:pass"))`.
/// Accepts `http://host:port`, `host:port`, or bare `host` (defaults to :8080),
/// with optional `user:pass@` userinfo.
fn parse_proxy(proxy: &str) -> anyhow::Result<(String, u16, Option<String>)> {
    let s = proxy.trim();
    let s = s
        .strip_prefix("http://")
        .or_else(|| s.strip_prefix("https://"))
        .unwrap_or(s);
    let (creds, hostport) = match s.split_once('@') {
        Some((userinfo, rest)) => {
            let enc = base64::engine::general_purpose::STANDARD.encode(userinfo.as_bytes());
            (Some(enc), rest)
        }
        None => (None, s),
    };
    let hostport = hostport.trim_end_matches('/');
    let (host, port) = match hostport.rsplit_once(':') {
        Some((h, p)) => (
            h.to_string(),
            p.parse::<u16>()
                .map_err(|_| anyhow!("invalid proxy port: {p}"))?,
        ),
        None => (hostport.to_string(), 8080),
    };
    if host.is_empty() {
        bail!("invalid proxy URL: {proxy}");
    }
    Ok((host, port, creds))
}

/// Whether a response's framing permits reusing the connection (HTTP keep-alive).
/// False when `Connection: close` is present, or HTTP/1.0 without `keep-alive`.
fn response_allows_reuse(parts: &http::response::Parts) -> bool {
    let conn_hdr = parts
        .headers
        .get(hyper::header::CONNECTION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if conn_hdr.split(',').any(|t| t.trim() == "close") {
        return false;
    }
    if parts.version == http::Version::HTTP_10 && !conn_hdr.contains("keep-alive") {
        return false;
    }
    true
}

/// Read the full response body, tolerating an unclean TLS shutdown (a peer that
/// closes without a `close_notify`). Many real servers/proxies do this; browsers
/// and curl accept the bytes already received rather than erroring, so we do too.
///
/// `expected_len` is the declared Content-Length, if any. Over TLS, hyper surfaces
/// a missing-close_notify transport error even when the body was truncated mid
/// Content-Length — so we tolerate the unclean EOF ONLY when we have already
/// received at least the declared length. A genuinely short body still errors.
async fn collect_body(
    mut body: hyper::body::Incoming,
    expected_len: Option<u64>,
    limit: Option<usize>,
) -> anyhow::Result<Bytes> {
    // A body bigger than Settings → Max response size is refused instead of
    // being buffered (a huge download must not exhaust memory).
    let too_big = |n: u64| {
        anyhow!(
            "The response ({:.1} MB) is larger than the {} MB limit — raise it in Settings → Responses if you need it.",
            n as f64 / (1024.0 * 1024.0),
            limit.unwrap_or(0) / (1024 * 1024)
        )
    };
    if let (Some(max), Some(declared)) = (limit, expected_len) {
        if declared > max as u64 {
            return Err(too_big(declared));
        }
    }
    let mut data: Vec<u8> = Vec::new();
    loop {
        match body.frame().await {
            Some(Ok(frame)) => {
                if let Ok(chunk) = frame.into_data() {
                    data.extend_from_slice(&chunk);
                    if limit.is_some_and(|max| data.len() > max) {
                        return Err(too_big(data.len() as u64));
                    }
                }
            }
            Some(Err(e)) => {
                if is_unclean_eof(&e) {
                    if let Some(expected) = expected_len {
                        if (data.len() as u64) < expected {
                            bail!(
                                "response body truncated: got {} of {} declared bytes \
                                 (connection closed without TLS close_notify)",
                                data.len(),
                                expected
                            );
                        }
                    }
                    break;
                }
                return Err(e.into());
            }
            None => break,
        }
    }
    Ok(Bytes::from(data))
}

/// Does this error represent a peer closing the TLS session without a
/// `close_notify`? We tolerate ONLY that case (extremely common and benign).
///
/// We deliberately do NOT treat a generic `UnexpectedEof` as benign, because
/// hyper also raises it for genuine body truncation (an incomplete
/// Content-Length body or a chunked stream cut mid-frame). Those must surface as
/// errors rather than silently returning a truncated body.
fn is_unclean_eof(err: &hyper::Error) -> bool {
    let mut src: Option<&(dyn std::error::Error + 'static)> = Some(err);
    while let Some(e) = src {
        if e.to_string().contains("close_notify") {
            return true;
        }
        src = e.source();
    }
    false
}

pub(crate) async fn connect_any(
    addrs: &[IpAddr],
    port: u16,
    timeout: Duration,
) -> anyhow::Result<(TcpStream, IpAddr)> {
    let mut last_err = None;
    for ip in addrs {
        let sa = SocketAddr::new(*ip, port);
        match tokio::time::timeout(timeout, TcpStream::connect(sa)).await {
            Ok(Ok(stream)) => return Ok((stream, *ip)),
            Ok(Err(e)) => last_err = Some(anyhow!("connect {sa}: {e}")),
            Err(_) => last_err = Some(anyhow!("connect {sa}: timed out")),
        }
    }
    Err(last_err.unwrap_or_else(|| anyhow!("no addresses to connect to")))
}

fn http_version_string(is_h2: bool, v: &Version) -> String {
    if is_h2 {
        return "HTTP/2".to_string();
    }
    match *v {
        Version::HTTP_09 => "HTTP/0.9",
        Version::HTTP_10 => "HTTP/1.0",
        Version::HTTP_11 => "HTTP/1.1",
        Version::HTTP_2 => "HTTP/2",
        Version::HTTP_3 => "HTTP/3",
        _ => "HTTP",
    }
    .to_string()
}

// ---------------------------------------------------------------------------
// Request construction
// ---------------------------------------------------------------------------

pub(crate) struct Prepared {
    pub(crate) headers: Vec<(String, String)>,
    pub(crate) body: Bytes,
}

/// Build the outgoing headers + body exactly as a send would (enabled headers,
/// default Content-Type, SOAPAction, auth incl. SigV4). Shared with SSE.
/// The User-Agent Pulse sends unless the request sets its own.
pub fn default_user_agent() -> String {
    format!("Pulse/{}", env!("CARGO_PKG_VERSION"))
}

/// Headers added to every HTTP request that doesn't set them (as Postman does),
/// unless switched off per request. Accept-Encoding lists exactly what
/// `decode_one` can decompress.
pub fn default_headers() -> [(&'static str, String); 4] {
    [
        ("User-Agent", default_user_agent()),
        ("Accept", "*/*".to_string()),
        ("Accept-Encoding", "gzip, deflate, br, zstd".to_string()),
        ("Cache-Control", "no-cache".to_string()),
    ]
}

fn auto_header_disabled(req: &HttpRequest, name: &str) -> bool {
    req.disabled_auto_headers.iter().any(|d| d.trim().eq_ignore_ascii_case(name))
}

/// Add the default headers the request doesn't already have (HTTP sends only:
/// SSE sets its own Accept, WebSocket handshakes stay minimal).
pub(crate) fn apply_default_headers(headers: &mut Vec<(String, String)>, req: &HttpRequest) {
    for (name, value) in default_headers() {
        if auto_header_disabled(req, name) || headers.iter().any(|(k, _)| k.eq_ignore_ascii_case(name)) {
            continue;
        }
        headers.push((name.to_string(), value));
    }
}

pub(crate) fn prepare_request(req: &HttpRequest) -> anyhow::Result<Prepared> {
    let mut headers: Vec<(String, String)> = Vec::new();
    for h in &req.headers {
        if h.enabled && !h.key.trim().is_empty() {
            headers.push((h.key.clone(), h.value.clone()));
        }
    }

    let (body, default_ct) = build_body(&req.body)?;
    if let Some(ct) = default_ct {
        if !auto_header_disabled(req, "content-type")
            && !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        {
            headers.push(("Content-Type".into(), ct));
        }
    }

    // SOAP 1.1 signals the operation via a separate, quoted SOAPAction header.
    if req.body.mode == "soap"
        && req.body.soap_version != "1.2"
        && !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("soapaction"))
    {
        headers.push((
            "SOAPAction".into(),
            format!("\"{}\"", req.body.soap_action.trim()),
        ));
    }

    apply_auth(&req.auth, &mut headers);

    // AWS SigV4 needs the method, URL and body — which apply_auth never sees —
    // so it's signed here where they're all in scope.
    if req.auth.kind == "awsv4" && !req.auth.aws_access_key.is_empty() && req.auth.aws_add_to != "query" {
        let url = build_url(req)?;
        let host = match url.port() {
            Some(p) => format!("{}:{}", url.host_str().unwrap_or_default(), p),
            None => url.host_str().unwrap_or_default().to_string(),
        };
        let mut method = req.method.trim().to_uppercase();
        if method.is_empty() {
            method = "GET".into();
        }
        let query_pairs: Vec<(String, String)> = url
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        let amz_date = crate::net::sigv4::amz_now();
        let region = if req.auth.aws_region.trim().is_empty() {
            "us-east-1"
        } else {
            req.auth.aws_region.trim()
        };
        let service = if req.auth.aws_service.trim().is_empty() {
            "execute-api"
        } else {
            req.auth.aws_service.trim()
        };
        let out = crate::net::sigv4::sign(&crate::net::sigv4::SigV4Input {
            method: &method,
            host: &host,
            path: url.path(),
            query_pairs,
            body: body.as_ref(),
            access_key: req.auth.aws_access_key.trim(),
            secret_key: req.auth.aws_secret_key.trim(),
            session_token: (!req.auth.aws_session_token.trim().is_empty())
                .then_some(req.auth.aws_session_token.trim()),
            region,
            service,
            amz_date: &amz_date,
            content_sha256: service == "s3",
        });
        // Drop any prior signing headers so a re-send doesn't stack them.
        headers.retain(|(k, _)| {
            !k.eq_ignore_ascii_case("authorization")
                && !k.eq_ignore_ascii_case("x-amz-date")
                && !k.eq_ignore_ascii_case("x-amz-security-token")
                && !k.eq_ignore_ascii_case("x-amz-content-sha256")
        });
        if let Some(h) = out.content_sha256.clone() {
            headers.push(("x-amz-content-sha256".into(), h));
        }
        headers.push(("X-Amz-Date".into(), out.amz_date));
        if let Some(tok) = out.security_token {
            headers.push(("X-Amz-Security-Token".into(), tok));
        }
        headers.push(("Authorization".into(), out.authorization));
    }

    // JWT / ASAP / OAuth 1.0 / Hawk / EdgeGrid headers, over the final URL,
    // method and body (query-string variants are added in build_url).
    let set_authorization = |headers: &mut Vec<(String, String)>, value: String| {
        headers.retain(|(k, _)| !k.eq_ignore_ascii_case("authorization"));
        headers.push(("Authorization".into(), value));
    };
    match req.auth.kind.as_str() {
        "jwt" if req.auth.jwt.add_to != "query" => {
            let token = authsig::jwt_bearer(&req.auth.jwt)?;
            let prefix = req.auth.jwt.header_prefix.trim();
            set_authorization(&mut headers, format!("{} {token}", if prefix.is_empty() { "Bearer" } else { prefix }));
        }
        "asap" => {
            let token = authsig::asap_token(&req.auth.asap)?;
            set_authorization(&mut headers, format!("Bearer {token}"));
        }
        "oauth1" if req.auth.oauth1.add_to != "query" => {
            let url = build_url(req)?;
            let (form, is_form) = form_pairs(req);
            let params = authsig::oauth1_params(&req.auth.oauth1, &method_of(req), &url, &form, &body, is_form)?;
            set_authorization(&mut headers, authsig::oauth1_header(&req.auth.oauth1, &params));
        }
        "hawk" => {
            let url = build_url(req)?;
            let ct = headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(_, v)| v.clone());
            set_authorization(&mut headers, authsig::hawk_header(&req.auth.hawk, &method_of(req), &url, &body, ct.as_deref())?);
        }
        "edgegrid" => {
            let url = build_url(req)?;
            let value = authsig::edgegrid_header(&req.auth.edgegrid, &method_of(req), &url, &headers, &body)?;
            set_authorization(&mut headers, value);
        }
        _ => {}
    }

    Ok(Prepared { headers, body })
}

fn method_of(req: &HttpRequest) -> String {
    let m = req.method.trim().to_uppercase();
    if m.is_empty() {
        "GET".into()
    } else {
        m
    }
}

/// The decoded fields of an x-www-form-urlencoded body (OAuth 1.0 signs them).
fn form_pairs(req: &HttpRequest) -> (Vec<(String, String)>, bool) {
    if req.body.mode != "form" {
        return (Vec::new(), false);
    }
    let pairs = req
        .body
        .form
        .iter()
        .filter(|kv| kv.enabled && !kv.key.is_empty())
        .map(|kv| (kv.key.clone(), kv.value.clone()))
        .collect();
    (pairs, true)
}

/// Auth that lives in the query string (JWT, OAuth 1.0, presigned SigV4),
/// computed over the URL as built so far.
fn auth_query_params(req: &HttpRequest, url: &Url) -> anyhow::Result<Vec<(String, String)>> {
    let a = &req.auth;
    match a.kind.as_str() {
        "jwt" if a.jwt.add_to == "query" => {
            let name = a.jwt.query_param.trim();
            Ok(vec![(if name.is_empty() { "token" } else { name }.to_string(), authsig::jwt_bearer(&a.jwt)?)])
        }
        "oauth1" if a.oauth1.add_to == "query" => {
            let (form, is_form) = form_pairs(req);
            let body = if is_form || !a.oauth1.include_body_hash { Bytes::new() } else { build_body(&req.body)?.0 };
            authsig::oauth1_params(&a.oauth1, &method_of(req), url, &form, &body, is_form)
        }
        "awsv4" if a.aws_add_to == "query" && !a.aws_access_key.trim().is_empty() => {
            let host = match url.port() {
                Some(p) => format!("{}:{}", url.host_str().unwrap_or_default(), p),
                None => url.host_str().unwrap_or_default().to_string(),
            };
            let query_pairs: Vec<(String, String)> = url.query_pairs().map(|(k, v)| (k.into_owned(), v.into_owned())).collect();
            let amz_date = crate::net::sigv4::amz_now();
            let region = if a.aws_region.trim().is_empty() { "us-east-1" } else { a.aws_region.trim() };
            let service = if a.aws_service.trim().is_empty() { "execute-api" } else { a.aws_service.trim() };
            Ok(crate::net::sigv4::presign(
                &crate::net::sigv4::SigV4Input {
                    method: &method_of(req),
                    host: &host,
                    path: url.path(),
                    query_pairs,
                    body: b"",
                    access_key: a.aws_access_key.trim(),
                    secret_key: a.aws_secret_key.trim(),
                    session_token: (!a.aws_session_token.trim().is_empty()).then_some(a.aws_session_token.trim()),
                    region,
                    service,
                    amz_date: &amz_date,
                    content_sha256: false,
                },
                if a.aws_expires_secs == 0 { 3600 } else { a.aws_expires_secs },
            ))
        }
        _ => Ok(Vec::new()),
    }
}

/// The request URL with enabled query params (and a query-param API key)
/// appended. Shared with the WebSocket/SSE connectors.
pub(crate) fn build_url(req: &HttpRequest) -> anyhow::Result<Url> {
    let raw = req.url.trim();
    if raw.is_empty() {
        bail!("URL is empty");
    }
    let with_scheme = if raw.contains("://") {
        raw.to_string()
    } else {
        format!("https://{raw}")
    };
    let with_scheme = apply_path_variables(&with_scheme, &req.path_variables);
    let mut url = Url::parse(&with_scheme).with_context(|| format!("invalid URL: {raw}"))?;

    // The URL's own query string, as typed, is authoritative (the editor keeps
    // the Params table mirrored into it, like Postman). Enabled params it
    // doesn't already carry — a request saved before mirroring, or an import
    // that keeps them separate — are appended. Values are raw URL text, so they
    // are only minimally encoded: an existing `%20` is never encoded twice.
    let existing: Vec<(String, String)> = url.query().map(raw_query_pairs).unwrap_or_default();
    let mut extra: Vec<String> = req
        .query_params
        .iter()
        .filter(|p| p.enabled && !p.key.is_empty())
        .filter(|p| {
            let (k, v) = (pct_decode(&p.key), pct_decode(&p.value));
            !existing.iter().any(|(ek, ev)| *ek == k && *ev == v)
        })
        .map(|p| query_pair(&p.key, &p.value))
        .collect();
    if req.auth.kind == "apikey" && req.auth.api_key_in == "query" && !req.auth.api_key_name.is_empty() {
        extra.push(query_pair(&req.auth.api_key_name, &req.auth.api_key_value));
    }
    // Only touch the query when there is something to add, so no stray `?`.
    if !extra.is_empty() {
        let joined = match url.query() {
            Some(q) if !q.is_empty() => format!("{q}&{}", extra.join("&")),
            _ => extra.join("&"),
        };
        url.set_query(Some(&joined));
    }
    // Query-string auth signs the URL as built so far, then joins it.
    let signed = auth_query_params(req, &url)?;
    if !signed.is_empty() {
        let tail = signed
            .iter()
            .map(|(k, v)| format!("{}={}", authsig::pct(k), authsig::pct(v)))
            .collect::<Vec<_>>()
            .join("&");
        let joined = match url.query() {
            Some(q) if !q.is_empty() => format!("{q}&{tail}"),
            _ => tail,
        };
        url.set_query(Some(&joined));
    }
    Ok(url)
}

/// `key=value` (or bare `key` for an empty value, as Postman writes it) with
/// only the characters that would break the query's structure encoded.
fn query_pair(key: &str, value: &str) -> String {
    let k = encode_query_component(key, true);
    if value.is_empty() {
        k
    } else {
        format!("{k}={}", encode_query_component(value, false))
    }
}

/// Minimal encoding for raw query text: keep valid `%XX` escapes and URL-safe
/// characters (incl. `+`, `/`, `?`, `:`), encode structure-breaking `&`, `#`
/// (and `=` in keys), stray `%`, spaces, quotes/brackets and non-ASCII bytes.
fn encode_query_component(s: &str, is_key: bool) -> String {
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        let valid_escape = b == b'%'
            && bytes.get(i + 1).is_some_and(|c| c.is_ascii_hexdigit())
            && bytes.get(i + 2).is_some_and(|c| c.is_ascii_hexdigit());
        let keep = valid_escape
            || (b.is_ascii_graphic()
                && !matches!(b, b'&' | b'#' | b'%' | b'"' | b'<' | b'>' | b'`' | b'\\' | b'{' | b'}' | b'|' | b'^')
                && !(is_key && b == b'='));
        if keep {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
        i += 1;
    }
    out
}

/// Split a raw query string into percent-decoded (key, value) pairs. Unlike
/// form decoding, `+` stays a plus (Postman sends query text as written).
fn raw_query_pairs(q: &str) -> Vec<(String, String)> {
    q.split('&')
        .filter(|s| !s.is_empty())
        .map(|pair| match pair.split_once('=') {
            Some((k, v)) => (pct_decode(k), pct_decode(v)),
            None => (pct_decode(pair), String::new()),
        })
        .collect()
}

/// Decode `%XX` escapes (lossy UTF-8); anything else is left as written.
fn pct_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if let (Some(h), Some(l)) = (
                bytes.get(i + 1).and_then(|c| (*c as char).to_digit(16)),
                bytes.get(i + 2).and_then(|c| (*c as char).to_digit(16)),
            ) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Replace `:name` path segments with their path-variable values (Postman
/// path variables). Only the path is touched — never the scheme, the
/// `host:port`, the query or the fragment.
pub(crate) fn apply_path_variables(url: &str, vars: &[KeyValue]) -> String {
    if !vars.iter().any(|v| v.enabled && !v.key.is_empty()) || !url.contains(':') {
        return url.to_string();
    }
    let (prefix, rest) = match url.find("://") {
        Some(i) => {
            let after = &url[i + 3..];
            let path_start = after
                .find(['/', '?', '#'])
                .map(|p| i + 3 + p)
                .unwrap_or(url.len());
            url.split_at(path_start)
        }
        None => ("", url),
    };
    let path_end = rest.find(['?', '#']).unwrap_or(rest.len());
    let (path, tail) = rest.split_at(path_end);
    let replaced: Vec<String> = path
        .split('/')
        .map(|seg| {
            if let Some(name) = seg.strip_prefix(':') {
                if let Some(v) = vars.iter().find(|v| v.enabled && v.key == name) {
                    return v.value.clone();
                }
            }
            seg.to_string()
        })
        .collect();
    format!("{prefix}{}{tail}", replaced.join("/"))
}

/// Remove `//` and `/* */` comments outside string literals from a JSON body,
/// as Postman does, so a commented body still goes out as valid JSON.
pub(crate) fn strip_json_comments(src: &str) -> String {
    if !src.contains("//") && !src.contains("/*") {
        return src.to_string();
    }
    let mut out = String::with_capacity(src.len());
    let mut chars = src.chars().peekable();
    let (mut in_str, mut escaped) = (false, false);
    while let Some(c) = chars.next() {
        if in_str {
            out.push(c);
            if escaped {
                escaped = false;
            } else if c == '\\' {
                escaped = true;
            } else if c == '"' {
                in_str = false;
            }
            continue;
        }
        match c {
            '"' => {
                in_str = true;
                out.push(c);
            }
            '/' if chars.peek() == Some(&'/') => {
                // Line comment: drop up to (not including) the newline.
                while let Some(&n) = chars.peek() {
                    if n == '\n' {
                        break;
                    }
                    chars.next();
                }
            }
            '/' if chars.peek() == Some(&'*') => {
                chars.next();
                let mut prev = '\0';
                for n in chars.by_ref() {
                    if prev == '*' && n == '/' {
                        break;
                    }
                    prev = n;
                }
            }
            _ => out.push(c),
        }
    }
    out
}

pub(crate) fn build_hyper_request(
    url: &Url,
    method: &str,
    headers: &[(String, String)],
    body: Bytes,
    use_h2: bool,
) -> anyhow::Result<Request<Full<Bytes>>> {
    let method =
        Method::from_bytes(method.as_bytes()).map_err(|_| anyhow!("invalid method: {method}"))?;
    let host = url.host_str().unwrap_or("");
    let authority = match url.port() {
        Some(p) => format!("{host}:{p}"),
        None => host.to_string(),
    };
    let mut path_and_query = url.path().to_string();
    if let Some(q) = url.query() {
        path_and_query.push('?');
        path_and_query.push_str(q);
    }
    if path_and_query.is_empty() {
        path_and_query.push('/');
    }

    let uri: hyper::Uri = if use_h2 {
        url.as_str().parse().context("parsing absolute URI")?
    } else {
        path_and_query.parse().context("parsing request path")?
    };

    let mut builder = Request::builder().method(method).uri(uri);
    if !use_h2 {
        builder = builder.header(hyper::header::HOST, authority);
    }
    for (k, v) in headers {
        if k.is_empty() {
            continue;
        }
        if !use_h2 && k.eq_ignore_ascii_case("host") {
            continue; // we set Host ourselves for HTTP/1.1
        }
        builder = builder.header(k.as_str(), v.as_str());
    }
    builder
        .body(Full::new(body))
        .context("building request (check header names/values)")
}

fn build_body(body: &Body) -> anyhow::Result<(Bytes, Option<String>)> {
    match body.mode.as_str() {
        "none" | "" => Ok((Bytes::new(), None)),
        "json" => Ok((
            Bytes::from(strip_json_comments(&body.raw).into_bytes()),
            Some("application/json".into()),
        )),
        "text" => Ok((
            Bytes::from(body.raw.clone().into_bytes()),
            Some("text/plain; charset=utf-8".into()),
        )),
        "xml" => Ok((
            Bytes::from(body.raw.clone().into_bytes()),
            Some("application/xml".into()),
        )),
        "html" => Ok((
            Bytes::from(body.raw.clone().into_bytes()),
            Some("text/html; charset=utf-8".into()),
        )),
        "javascript" => Ok((
            Bytes::from(body.raw.clone().into_bytes()),
            Some("application/javascript".into()),
        )),
        "form" => {
            let encoded = urlencode_form(&body.form);
            Ok((
                Bytes::from(encoded.into_bytes()),
                Some("application/x-www-form-urlencoded".into()),
            ))
        }
        "graphql" => {
            let vars: serde_json::Value = if body.graphql_variables.trim().is_empty() {
                serde_json::json!({})
            } else {
                serde_json::from_str(&body.graphql_variables).unwrap_or(serde_json::json!({}))
            };
            let payload = serde_json::json!({ "query": body.raw, "variables": vars });
            Ok((
                Bytes::from(serde_json::to_vec(&payload)?),
                Some("application/json".into()),
            ))
        }
        "binary" => {
            let path = body.binary_path.trim();
            if path.is_empty() {
                return Ok((Bytes::new(), None));
            }
            let data = std::fs::read(path).with_context(|| format!("reading file {path}"))?;
            Ok((Bytes::from(data), Some(guess_mime(path))))
        }
        "multipart" => {
            let (data, ct) = build_multipart(&body.multipart)?;
            Ok((Bytes::from(data), Some(ct)))
        }
        "soap" => {
            let bytes = Bytes::from(body.soap_envelope.clone().into_bytes());
            // SOAP 1.2 carries the action inside the Content-Type; 1.1 uses a
            // separate SOAPAction header (added in `prepare_request`).
            let ct = if body.soap_version == "1.2" {
                let action = body.soap_action.trim();
                if action.is_empty() {
                    "application/soap+xml; charset=utf-8".to_string()
                } else {
                    format!("application/soap+xml; charset=utf-8; action=\"{action}\"")
                }
            } else {
                "text/xml; charset=utf-8".to_string()
            };
            Ok((bytes, Some(ct)))
        }
        other => bail!("unknown body mode: {other}"),
    }
}

fn urlencode_form(form: &[KeyValue]) -> String {
    let mut ser = url::form_urlencoded::Serializer::new(String::new());
    for kv in form {
        if kv.enabled && !kv.key.is_empty() {
            ser.append_pair(&kv.key, &kv.value);
        }
    }
    ser.finish()
}

/// A multipart name/filename as browsers send it: `"`, CR and LF are
/// percent-encoded so they can't break out of the Content-Disposition header.
fn disposition_value(s: &str) -> String {
    s.replace('"', "%22").replace('\r', "%0D").replace('\n', "%0A")
}

fn build_multipart(fields: &[MultipartField]) -> anyhow::Result<(Vec<u8>, String)> {
    let boundary = format!("----PulseBoundary{}", uuid::Uuid::new_v4().simple());
    let mut body = Vec::new();
    for f in fields {
        if !f.enabled || f.key.is_empty() {
            continue;
        }
        let explicit_ct = f.content_type.replace(['\r', '\n'], " ").trim().to_string();
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        if f.kind == "file" {
            let path = f.value.trim();
            let data = std::fs::read(path).with_context(|| format!("reading file {path}"))?;
            let filename = std::path::Path::new(path)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("file");
            let ct = if explicit_ct.is_empty() { guess_mime(path) } else { explicit_ct };
            body.extend_from_slice(
                format!(
                    "Content-Disposition: form-data; name=\"{}\"; filename=\"{}\"\r\n",
                    disposition_value(&f.key),
                    disposition_value(filename)
                )
                .as_bytes(),
            );
            body.extend_from_slice(format!("Content-Type: {ct}\r\n\r\n").as_bytes());
            body.extend_from_slice(&data);
            body.extend_from_slice(b"\r\n");
        } else {
            body.extend_from_slice(
                format!("Content-Disposition: form-data; name=\"{}\"\r\n", disposition_value(&f.key)).as_bytes(),
            );
            if !explicit_ct.is_empty() {
                body.extend_from_slice(format!("Content-Type: {explicit_ct}\r\n").as_bytes());
            }
            body.extend_from_slice(b"\r\n");
            body.extend_from_slice(f.value.as_bytes());
            body.extend_from_slice(b"\r\n");
        }
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    Ok((body, format!("multipart/form-data; boundary={boundary}")))
}

pub(crate) fn apply_auth(auth: &Auth, headers: &mut Vec<(String, String)>) {
    match auth.kind.as_str() {
        "bearer" => {
            if !auth.token.is_empty() {
                headers.push(("Authorization".into(), format!("Bearer {}", auth.token)));
            }
        }
        "basic" => {
            let raw = format!("{}:{}", auth.username, auth.password);
            let enc = base64::engine::general_purpose::STANDARD.encode(raw.as_bytes());
            headers.push(("Authorization".into(), format!("Basic {enc}")));
        }
        "apikey" => {
            if auth.api_key_in == "header" && !auth.api_key_name.is_empty() {
                headers.push((auth.api_key_name.clone(), auth.api_key_value.clone()));
            }
        }
        "oauth2" => {
            // The token is fetched out-of-band (the `oauth2_token` command / the
            // "Get New Access Token" button) and stored on the auth config. Here
            // we just stamp it. Digest is handled as a 401 retry, not here.
            if !auth.access_token.is_empty() {
                let prefix = if auth.token_prefix.trim().is_empty() {
                    "Bearer"
                } else {
                    auth.token_prefix.trim()
                };
                headers.push(("Authorization".into(), format!("{prefix} {}", auth.access_token)));
            }
        }
        _ => {}
    }
}

fn strip_body_headers(headers: &mut Vec<(String, String)>) {
    headers.retain(|(k, _)| {
        !(k.eq_ignore_ascii_case("content-type") || k.eq_ignore_ascii_case("content-length"))
    });
}

/// Return a copy of `headers` with the cookie jar's cookies for `url` added,
/// merged with any manual `Cookie` header (manual cookies win by name).
fn apply_jar_cookies(
    headers: &[(String, String)],
    url: &Url,
    now_ms: i64,
) -> Vec<(String, String)> {
    if !crate::net::cookies::enabled() {
        return headers.to_vec();
    }
    let jar_header = match crate::net::cookies::cookie_header_for(url, now_ms) {
        Some(h) => h,
        None => return headers.to_vec(),
    };
    let mut out: Vec<(String, String)> = Vec::with_capacity(headers.len() + 1);
    let mut manual: Option<String> = None;
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("cookie") {
            manual = Some(v.clone());
        } else {
            out.push((k.clone(), v.clone()));
        }
    }
    let merged = match manual {
        Some(m) => merge_cookie_headers(&m, &jar_header),
        None => jar_header,
    };
    out.push(("Cookie".into(), merged));
    out
}

fn merge_cookie_headers(manual: &str, jar: &str) -> String {
    let names: std::collections::HashSet<String> = manual
        .split(';')
        .filter_map(|p| p.split('=').next())
        .map(|n| n.trim().to_string())
        .collect();
    let mut out = manual.trim().trim_end_matches(';').trim().to_string();
    for pair in jar.split("; ") {
        let name = pair.split('=').next().unwrap_or("").trim().to_string();
        if !names.contains(&name) {
            if !out.is_empty() {
                out.push_str("; ");
            }
            out.push_str(pair);
        }
    }
    out
}

/// Same scheme + host + effective port.
fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// Drop credential-bearing headers (used when a redirect crosses origins).
/// Drop credential-bearing headers when a redirect crosses origins. A plain
/// deny-list misses custom secret headers (e.g. `X-API-Key`, `X-Auth-Token`),
/// which are extremely common — so we use a SAFELIST instead: only well-known,
/// non-credential request headers survive a cross-origin redirect; everything
/// else (anything the user might have put a secret in) is dropped.
fn strip_sensitive_headers(headers: &mut Vec<(String, String)>, _auth: &Auth) {
    const SAFE: &[&str] = &[
        "accept",
        "accept-charset",
        "accept-encoding",
        "accept-language",
        "cache-control",
        "content-type",
        "content-length",
        "user-agent",
        "referer",
        "origin",
        "dnt",
        "connection",
        "pragma",
        "te",
        "upgrade-insecure-requests",
    ];
    headers.retain(|(k, _)| {
        let lk = k.to_ascii_lowercase();
        SAFE.contains(&lk.as_str())
    });
}

fn estimate_request_size(url: &Url, method: &str, headers: &[(String, String)], body_len: usize) -> u64 {
    let path_len = url.path().len() + url.query().map(|q| q.len() + 1).unwrap_or(0);
    let request_line = method.len() + 1 + path_len + 11; // " HTTP/1.1\r\n"
    let header_len: usize = headers.iter().map(|(k, v)| k.len() + v.len() + 4).sum();
    (request_line + header_len + 2 + body_len) as u64
}

fn decompress(data: &[u8], encoding: Option<&str>) -> Vec<u8> {
    let enc = encoding.unwrap_or("").to_ascii_lowercase();
    // Content-Encoding may chain multiple codings, e.g. `gzip, br`. They are
    // applied left-to-right on the wire, so decode right-to-left.
    let tokens: Vec<&str> = enc
        .split(',')
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && *s != "identity")
        .collect();
    if tokens.is_empty() {
        return data.to_vec();
    }
    let mut current = data.to_vec();
    for token in tokens.iter().rev() {
        current = decode_one(&current, token);
    }
    current
}

/// Hard cap on decompressed output size. A few KB of hostile gzip/zstd/brotli
/// can expand to many GB ("decompression bomb"); `Read::take` bounds the output
/// so a malicious response can never exhaust memory and abort the whole app.
const MAX_DECOMPRESSED: u64 = 128 * 1024 * 1024;

fn decode_one(data: &[u8], enc: &str) -> Vec<u8> {
    use std::io::Read;
    // Read a decoder to end, but never more than MAX_DECOMPRESSED bytes.
    fn capped(mut r: impl Read) -> std::io::Result<Vec<u8>> {
        let mut out = Vec::new();
        r.by_ref().take(MAX_DECOMPRESSED).read_to_end(&mut out)?;
        Ok(out)
    }
    let result: std::io::Result<Vec<u8>> = match enc {
        // MultiGzDecoder (not GzDecoder) so concatenated gzip members — valid per
        // RFC 1952, emitted by pigz and some CDNs — aren't silently truncated.
        "gzip" | "x-gzip" => capped(flate2::read::MultiGzDecoder::new(data)),
        "deflate" => capped(flate2::read::ZlibDecoder::new(data)),
        "br" => capped(brotli::Decompressor::new(data, 4096)),
        "zstd" => match zstd::stream::read::Decoder::new(data) {
            Ok(d) => capped(d),
            Err(e) => Err(e),
        },
        _ => return data.to_vec(), // unknown coding — leave as-is
    };
    match result {
        Ok(v) => v,
        Err(_) if enc == "deflate" => {
            // Some servers send raw (headerless) deflate — try that.
            match capped(flate2::read::DeflateDecoder::new(data)) {
                Ok(v) => v,
                Err(_) => data.to_vec(),
            }
        }
        Err(_) => data.to_vec(),
    }
}

fn guess_mime(path: &str) -> String {
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mime = match ext.as_str() {
        "json" => "application/json",
        "txt" => "text/plain",
        "html" | "htm" => "text/html",
        "xml" => "application/xml",
        "csv" => "text/csv",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "zip" => "application/zip",
        "gz" => "application/gzip",
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        _ => "application/octet-stream",
    };
    mime.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A loopback HTTP/1.1 server with canned redirects; `/echo`-style paths
    /// answer `METHOD|authorization|user-agent|cookie`.
    async fn redirect_server(other_origin: String) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let other = other_origin.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    let head_end = loop {
                        let n = sock.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break p;
                        }
                    };
                    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                    let hdr = |name: &str| {
                        head.lines()
                            .skip(1)
                            .find_map(|l| {
                                let (k, v) = l.split_once(':')?;
                                k.trim().eq_ignore_ascii_case(name).then(|| v.trim().to_string())
                            })
                            .unwrap_or_default()
                    };
                    let len: usize = hdr("content-length").parse().unwrap_or(0);
                    while buf.len() < head_end + 4 + len {
                        let n = sock.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                    }
                    let mut first = head.lines().next().unwrap_or("").split(' ');
                    let method = first.next().unwrap_or("").to_string();
                    let path = first.next().unwrap_or("").to_string();
                    let redirect = |status: &str, to: String| {
                        format!("HTTP/1.1 {status}\r\nLocation: {to}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    };
                    let resp = match path.as_str() {
                        "/r301" => redirect("301 Moved Permanently", "/echo".into()),
                        "/loop" => redirect("302 Found", "/loop".into()),
                        "/cross" => redirect("302 Found", format!("{other}/echo")),
                        _ => {
                            let body = format!("{method}|{}|{}|{}", hdr("authorization"), hdr("user-agent"), hdr("cookie"));
                            format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                body.len()
                            )
                        }
                    };
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        addr
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn http_over_a_unix_socket() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let dir = std::env::temp_dir().join(format!("pulse-uds-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("api.sock");
        let _ = std::fs::remove_file(&path);
        let listener = tokio::net::UnixListener::bind(&path).unwrap();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            let head = String::from_utf8_lossy(&buf[..n]).to_string();
            let line = head.lines().next().unwrap_or("").to_string();
            let host = head.lines().find(|l| l.to_ascii_lowercase().starts_with("host:")).unwrap_or("").to_string();
            let body = format!("{line} | {host}");
            let _ = sock.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
        });
        // The frontend sends the field as "unixSocket".
        let mut req: HttpRequest = serde_json::from_str(&format!(r#"{{"url":"http://localhost/v1.43/containers/json?all=1","unixSocket":"{}"}}"#, path.display())).unwrap();
        assert_eq!(req.unix_socket, path.to_string_lossy());
        let res = execute(req.clone()).await.expect("unix socket request");
        assert_eq!(res.status, 200);
        assert_eq!(res.body, "GET /v1.43/containers/json?all=1 HTTP/1.1 | host: localhost");
        assert!(res.network.connection.remote_addr.unwrap_or_default().starts_with("unix:"));
        req.unix_socket = dir.join("missing.sock").to_string_lossy().to_string();
        let err = execute(req.clone()).await.unwrap_err();
        assert!(err.contains("There's no socket at") && err.contains("missing.sock"), "{err}");
        req.url = "https://localhost/".into();
        assert!(execute(req).await.unwrap_err().contains("Use an http:// URL"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn proxied_requests_let_the_proxy_resolve_the_host() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        // A CONNECT proxy that then answers the tunnelled request itself.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(std::sync::Mutex::new(String::new()));
        let seen2 = seen.clone();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 2048];
            let n = sock.read(&mut buf).await.unwrap();
            *seen2.lock().unwrap() = String::from_utf8_lossy(&buf[..n]).lines().next().unwrap_or("").to_string();
            sock.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").await.unwrap();
            let _ = sock.read(&mut buf).await.unwrap();
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await.unwrap();
        });
        // `.invalid` never resolves locally (RFC 6761); only the proxy can reach it.
        let mut req: HttpRequest = serde_json::from_str(r#"{"url":"http://pulse-proxy-test.invalid/x"}"#).unwrap();
        req.proxy_url = proxy;
        let res = execute(req).await.expect("proxied request");
        assert_eq!(res.status, 200);
        assert_eq!(res.body, "ok");
        assert_eq!(*seen.lock().unwrap(), "CONNECT pulse-proxy-test.invalid:80 HTTP/1.1");
        assert!(res.network.dns.used_address.unwrap_or_default().ends_with("(proxy)"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn oversized_responses_are_refused_not_buffered() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                tokio::spawn(async move {
                    let mut buf = [0u8; 2048];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let head = String::from_utf8_lossy(&buf[..n]).to_string();
                    let chunk = vec![b'x'; 64 * 1024];
                    if head.starts_with("GET /declared") {
                        // Declares 3 MiB: refused before reading.
                        let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 3145728\r\nConnection: close\r\n\r\n").await;
                        let _ = sock.write_all(&chunk).await;
                    } else {
                        // Chunked, 3 MiB in 64 KiB chunks: cut off while streaming.
                        let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").await;
                        for _ in 0..48 {
                            if sock.write_all(format!("{:x}\r\n", chunk.len()).as_bytes()).await.is_err() { return; }
                            if sock.write_all(&chunk).await.is_err() { return; }
                            if sock.write_all(b"\r\n").await.is_err() { return; }
                        }
                        let _ = sock.write_all(b"0\r\n\r\n").await;
                    }
                });
            }
        });
        let get = |path: &str| -> HttpRequest { serde_json::from_str(&format!(r#"{{"url":"{addr}{path}"}}"#)).unwrap() };
        let _g = crate::net::settings::TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let prev = crate::net::settings::get();
        crate::net::settings::set(crate::net::settings::NetSettings { max_response_mb: Some(1), ..prev.clone() });
        let declared = execute(get("/declared")).await.unwrap_err();
        let streamed = execute(get("/chunked")).await.unwrap_err();
        crate::net::settings::set(prev);
        assert!(declared.contains("larger than the 1 MB limit"), "{declared}");
        assert!(streamed.contains("larger than the 1 MB limit"), "{streamed}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn redirect_settings_are_honoured() {
        let b = redirect_server(String::new()).await; // the "other" origin
        let a = redirect_server(b.clone()).await;
        let req = |json: String| -> HttpRequest { serde_json::from_str(&json).unwrap() };

        // 301 after POST becomes GET by default…
        let r = execute(req(format!(r#"{{"method":"POST","url":"{a}/r301","body":{{"mode":"text","raw":"x"}}}}"#)))
            .await
            .unwrap();
        assert!(r.body.starts_with("GET|"), "{}", r.body);
        assert!(r.body.contains(&default_user_agent()), "default User-Agent sent: {}", r.body);
        // …unless the request keeps its original method.
        let r = execute(req(format!(
            r#"{{"method":"POST","url":"{a}/r301","followOriginalMethod":true,"body":{{"mode":"text","raw":"x"}}}}"#
        )))
        .await
        .unwrap();
        assert!(r.body.starts_with("POST|"), "{}", r.body);

        // The redirect cap is per request.
        let r = execute(req(format!(r#"{{"url":"{a}/loop","maxRedirects":3}}"#))).await.unwrap();
        assert_eq!((r.status, r.network.redirects.len()), (302, 3));

        // Cross-origin redirects drop Authorization unless asked to keep it.
        let auth = r#""auth":{"kind":"bearer","token":"tok"}"#;
        let r = execute(req(format!(r#"{{"url":"{a}/cross",{auth}}}"#))).await.unwrap();
        assert!(r.body.starts_with("GET||"), "stripped: {}", r.body);
        let r = execute(req(format!(r#"{{"url":"{a}/cross","followAuthHeader":true,{auth}}}"#))).await.unwrap();
        assert!(r.body.starts_with("GET|Bearer tok|"), "kept: {}", r.body);
    }

    #[test]
    fn multipart_parts_carry_content_types_and_escape_names() {
        let fields: Vec<MultipartField> = serde_json::from_str(
            r#"[{"key":"meta","kind":"text","value":"{\"a\":1}","contentType":"application/json"},
                {"key":"evil\"\r\nX-Injected: 1","kind":"text","value":"v"},
                {"key":"plain","kind":"text","value":"p"}]"#,
        )
        .unwrap();
        let (body, ct) = build_multipart(&fields).unwrap();
        let text = String::from_utf8(body).unwrap();
        assert!(ct.starts_with("multipart/form-data; boundary="));
        assert!(text.contains("name=\"meta\"\r\nContent-Type: application/json\r\n\r\n{\"a\":1}\r\n"), "{text}");
        assert!(text.contains("name=\"evil%22%0D%0AX-Injected: 1\""), "{text}");
        assert!(!text.contains("\r\nX-Injected: 1\r\n"), "no header injection: {text}");
        assert!(text.contains("name=\"plain\"\r\n\r\np\r\n"), "{text}");
    }

    #[test]
    fn default_headers_fill_gaps_respect_overrides_and_switches() {
        let req: HttpRequest = serde_json::from_str(
            r#"{"url":"https://x.test","headers":[{"key":"accept","value":"application/json"}],
                "body":{"mode":"json","raw":"{}"},"disabledAutoHeaders":["cache-control"]}"#,
        )
        .unwrap();
        let mut headers = prepare_request(&req).unwrap().headers;
        apply_default_headers(&mut headers, &req);
        let get = |n: &str| -> Vec<String> {
            headers.iter().filter(|(k, _)| k.eq_ignore_ascii_case(n)).map(|(_, v)| v.clone()).collect()
        };
        assert_eq!(get("accept"), vec!["application/json"], "the user's Accept wins, no duplicate");
        assert_eq!(get("user-agent"), vec![default_user_agent()]);
        assert_eq!(get("accept-encoding"), vec!["gzip, deflate, br, zstd"]);
        assert!(get("cache-control").is_empty(), "switched off for this request");
        assert_eq!(get("content-type"), vec!["application/json"]);

        // Switching off the body's automatic Content-Type.
        let req2: HttpRequest = serde_json::from_str(
            r#"{"url":"https://x.test","body":{"mode":"json","raw":"{}"},"disabledAutoHeaders":["Content-Type"]}"#,
        )
        .unwrap();
        let h2 = prepare_request(&req2).unwrap().headers;
        assert!(!h2.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")));
    }

    #[test]
    fn url_gets_https_scheme_when_missing() {
        let mut req = HttpRequest {
            method: "GET".into(),
            url: "example.com/path".into(),
            query_params: vec![],
            headers: vec![],
            body: Body::default(),
            auth: Auth::default(),
            follow_redirects: true,
            timeout_ms: 30000,
            verify_tls: true,
            pre_request_script: String::new(),
            post_response_script: String::new(),
            reuse_connection: false,
            proxy_url: String::new(),
            client_cert_pem: String::new(),
            client_key_pem: String::new(),
            mode: String::new(),
            description: String::new(),
            path_variables: vec![],
            disabled_auto_headers: Vec::new(),
            max_redirects: 10,
            follow_original_method: false,
            follow_auth_header: false,
            disable_cookie_jar: false,
            http_version: String::new(),
            socket_io: Default::default(),
            mcp: Default::default(),
            mqtt: Default::default(),
            grpc: Default::default(),
            unix_socket: String::new(),
        };
        let url = build_url(&req).unwrap();
        assert_eq!(url.scheme(), "https");
        assert_eq!(url.host_str(), Some("example.com"));
        // No query params → no spurious trailing `?` in the request target.
        assert_eq!(url.query(), None);
        assert_eq!(url.as_str(), "https://example.com/path");

        req.url = "http://example.com".into();
        assert_eq!(build_url(&req).unwrap().scheme(), "http");
    }

    #[test]
    fn query_params_are_appended() {
        let req = HttpRequest {
            method: "GET".into(),
            url: "https://example.com/search".into(),
            query_params: vec![
                KeyValue { enabled: true, key: "q".into(), value: "rust lang".into(), ..Default::default() },
                KeyValue { enabled: false, key: "skip".into(), value: "1".into(), ..Default::default() },
            ],
            headers: vec![],
            body: Body::default(),
            auth: Auth::default(),
            follow_redirects: true,
            timeout_ms: 30000,
            verify_tls: true,
            pre_request_script: String::new(),
            post_response_script: String::new(),
            reuse_connection: false,
            proxy_url: String::new(),
            client_cert_pem: String::new(),
            client_key_pem: String::new(),
            mode: String::new(),
            description: String::new(),
            path_variables: vec![],
            disabled_auto_headers: Vec::new(),
            max_redirects: 10,
            follow_original_method: false,
            follow_auth_header: false,
            disable_cookie_jar: false,
            http_version: String::new(),
            socket_io: Default::default(),
            mcp: Default::default(),
            mqtt: Default::default(),
            grpc: Default::default(),
            unix_socket: String::new(),
        };
        let url = build_url(&req).unwrap();
        let q = url.query().unwrap();
        assert!(q.contains("q=rust%20lang"));
        assert!(!q.contains("skip"));
    }

    #[test]
    fn basic_auth_header_is_encoded() {
        let mut headers = Vec::new();
        let auth = Auth {
            kind: "basic".into(),
            username: "user".into(),
            password: "pass".into(),
            ..Auth::default()
        };
        apply_auth(&auth, &mut headers);
        // base64("user:pass") == "dXNlcjpwYXNz"
        assert_eq!(
            headers[0],
            ("Authorization".to_string(), "Basic dXNlcjpwYXNz".to_string())
        );
    }

    #[test]
    fn gzip_roundtrip_decompresses() {
        use flate2::write::GzEncoder;
        use flate2::Compression;
        use std::io::Write;
        let mut e = GzEncoder::new(Vec::new(), Compression::default());
        e.write_all(b"hello pulse").unwrap();
        let compressed = e.finish().unwrap();
        let out = decompress(&compressed, Some("gzip"));
        assert_eq!(out, b"hello pulse");
    }

    #[test]
    fn json_body_sets_content_type() {
        let body = Body {
            mode: "json".into(),
            raw: "{\"a\":1}".into(),
            ..Body::default()
        };
        let (bytes, ct) = build_body(&body).unwrap();
        assert_eq!(ct.as_deref(), Some("application/json"));
        assert_eq!(&bytes[..], b"{\"a\":1}");
    }

    #[test]
    fn soap11_sets_textxml_and_soapaction_header() {
        let req = HttpRequest {
            method: "POST".into(),
            url: "https://example.com/svc".into(),
            query_params: vec![],
            headers: vec![],
            body: Body {
                mode: "soap".into(),
                soap_envelope: "<soap:Envelope/>".into(),
                soap_version: "1.1".into(),
                soap_action: "urn:doThing".into(),
                ..Body::default()
            },
            auth: Auth::default(),
            follow_redirects: true,
            timeout_ms: 30000,
            verify_tls: true,
            pre_request_script: String::new(),
            post_response_script: String::new(),
            reuse_connection: false,
            proxy_url: String::new(),
            client_cert_pem: String::new(),
            client_key_pem: String::new(),
            mode: String::new(),
            description: String::new(),
            path_variables: vec![],
            disabled_auto_headers: Vec::new(),
            max_redirects: 10,
            follow_original_method: false,
            follow_auth_header: false,
            disable_cookie_jar: false,
            http_version: String::new(),
            socket_io: Default::default(),
            mcp: Default::default(),
            mqtt: Default::default(),
            grpc: Default::default(),
            unix_socket: String::new(),
        };
        let prepared = prepare_request(&req).unwrap();
        let ct = prepared
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
            .map(|(_, v)| v.clone());
        assert_eq!(ct.as_deref(), Some("text/xml; charset=utf-8"));
        let action = prepared
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("soapaction"))
            .map(|(_, v)| v.clone());
        assert_eq!(action.as_deref(), Some("\"urn:doThing\""));
    }

    #[test]
    fn soap12_folds_action_into_content_type_and_omits_header() {
        let req = HttpRequest {
            method: "POST".into(),
            url: "https://example.com/svc".into(),
            query_params: vec![],
            headers: vec![],
            body: Body {
                mode: "soap".into(),
                soap_envelope: "<soap:Envelope/>".into(),
                soap_version: "1.2".into(),
                soap_action: "urn:doThing".into(),
                ..Body::default()
            },
            auth: Auth::default(),
            follow_redirects: true,
            timeout_ms: 30000,
            verify_tls: true,
            pre_request_script: String::new(),
            post_response_script: String::new(),
            reuse_connection: false,
            proxy_url: String::new(),
            client_cert_pem: String::new(),
            client_key_pem: String::new(),
            mode: String::new(),
            description: String::new(),
            path_variables: vec![],
            disabled_auto_headers: Vec::new(),
            max_redirects: 10,
            follow_original_method: false,
            follow_auth_header: false,
            disable_cookie_jar: false,
            http_version: String::new(),
            socket_io: Default::default(),
            mcp: Default::default(),
            mqtt: Default::default(),
            grpc: Default::default(),
            unix_socket: String::new(),
        };
        let prepared = prepare_request(&req).unwrap();
        let ct = prepared
            .headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
            .map(|(_, v)| v.clone());
        assert_eq!(
            ct.as_deref(),
            Some("application/soap+xml; charset=utf-8; action=\"urn:doThing\"")
        );
        assert!(!prepared
            .headers
            .iter()
            .any(|(k, _)| k.eq_ignore_ascii_case("soapaction")));
    }

    fn pv(k: &str, v: &str) -> KeyValue {
        KeyValue { enabled: true, key: k.into(), value: v.into(), ..Default::default() }
    }

    #[test]
    fn path_variables_replace_only_path_segments() {
        let vars = [pv("id", "42"), pv("postId", "7")];
        assert_eq!(
            apply_path_variables("https://api.test:8443/users/:id/posts/:postId?x=:id#:id", &vars),
            "https://api.test:8443/users/42/posts/7?x=:id#:id"
        );
        // Unknown names and disabled rows are left alone; no path → unchanged.
        let off = [KeyValue { enabled: false, key: "id".into(), value: "9".into(), ..Default::default() }];
        assert_eq!(apply_path_variables("https://h/u/:id/:other", &off), "https://h/u/:id/:other");
        assert_eq!(apply_path_variables("https://h:80", &vars), "https://h:80");
        // Through build_url, path vars and params combine.
        let req: HttpRequest = serde_json::from_str(
            r#"{"url":"https://api.test/users/:id","pathVariables":[{"key":"id","value":"5"}],
                "queryParams":[{"key":"full","value":"1"}]}"#,
        )
        .unwrap();
        assert_eq!(build_url(&req).unwrap().as_str(), "https://api.test/users/5?full=1");
    }

    fn url_of(json: &str) -> String {
        let req: HttpRequest = serde_json::from_str(json).unwrap();
        build_url(&req).unwrap().to_string()
    }

    #[test]
    fn query_in_url_is_authoritative_and_params_are_not_duplicated() {
        // New model: the URL already carries the (mirrored) params.
        assert_eq!(
            url_of(r#"{"url":"https://x.test/s?q=a%20b&n=1","queryParams":[
                {"key":"q","value":"a%20b"},{"key":"n","value":"1"}]}"#),
            "https://x.test/s?q=a%20b&n=1"
        );
        // Postman-imported raw values are not encoded twice.
        assert_eq!(
            url_of(r#"{"url":"https://x.test/s","queryParams":[{"key":"q","value":"a%20b"}]}"#),
            "https://x.test/s?q=a%20b"
        );
        // Structure-breaking characters in an appended value are encoded.
        assert_eq!(
            url_of(r#"{"url":"https://x.test/s","queryParams":[{"key":"q","value":"a&b c#d"}]}"#),
            "https://x.test/s?q=a%26b%20c%23d"
        );
        // Mixed older data: URL query plus an extra table param → only the extra is added.
        assert_eq!(
            url_of(r#"{"url":"https://x.test/s?y=2","queryParams":[
                {"key":"y","value":"2"},{"key":"a","value":"1"}]}"#),
            "https://x.test/s?y=2&a=1"
        );
        // A key-only param stays bare, like Postman.
        assert_eq!(
            url_of(r#"{"url":"https://x.test/s","queryParams":[{"key":"flag","value":""}]}"#),
            "https://x.test/s?flag"
        );
        // Nothing to add → no stray `?`.
        assert_eq!(url_of(r#"{"url":"https://x.test/s"}"#), "https://x.test/s");
    }

    #[test]
    fn json_comments_are_stripped_outside_strings() {
        let src = "{\n  // the user\n  \"url\": \"https://x.test/a//b\", /* inline */ \"n\": 1\n}";
        let out = strip_json_comments(src);
        let v: serde_json::Value = serde_json::from_str(&out).expect("valid JSON after stripping");
        assert_eq!(v["url"], "https://x.test/a//b");
        assert_eq!(v["n"], 1);
        // Escaped quote inside a string doesn't end it early.
        let tricky = r#"{"a":"say \"hi\" // not a comment"}"#;
        assert_eq!(strip_json_comments(tricky), tricky);
    }

    #[test]
    fn raw_body_types_get_matching_content_types() {
        for (mode, want) in [
            ("xml", "application/xml"),
            ("html", "text/html; charset=utf-8"),
            ("javascript", "application/javascript"),
            ("text", "text/plain; charset=utf-8"),
        ] {
            let body = Body { mode: mode.into(), raw: "x".into(), ..Body::default() };
            let (bytes, ct) = build_body(&body).unwrap();
            assert_eq!(&bytes[..], b"x");
            assert_eq!(ct.as_deref(), Some(want), "mode {mode}");
        }
    }
}
