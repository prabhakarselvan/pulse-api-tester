//! Tauri commands — the `invoke` surface the React frontend calls.

use crate::model::{
    now_millis, Auth, Body, Collection, HistoryEntry, HttpRequest, HttpResponse, KeyValue,
    SavedEnvironment, SavedRequest,
};
use crate::net;
use crate::store::{self, Db};
use base64::Engine as _;
use std::collections::HashMap;
use tauri::State;
use uuid::Uuid;

/// Send an HTTP request through the instrumented client and record it in history.
#[tauri::command]
pub async fn send_request(
    state: State<'_, Db>,
    request: HttpRequest,
    variables: Option<HashMap<String, String>>,
    history_request: Option<HttpRequest>,
) -> Result<HttpResponse, String> {
    // History records the original authored request (falls back to the sent one).
    // Templates keep {{vars}}; resolved secrets are never stored. We also redact
    // the mTLS private key — a replay log must never persist a private key.
    let mut req_for_history = history_request.unwrap_or_else(|| request.clone());
    req_for_history.client_key_pem = String::new();
    // Always substitute — even with no environment, `{{$guid}}`-style dynamic
    // variables must resolve (an empty map used to skip substitution entirely).
    let effective = substitute_request(&request, &variables.unwrap_or_default());
    let result = net::execute(effective).await;

    // Record in history (best-effort — never fail the request because of this).
    let entry = HistoryEntry {
        id: Uuid::new_v4().to_string(),
        request: req_for_history,
        status: result.as_ref().ok().map(|r| r.status),
        total_ms: result
            .as_ref()
            .ok()
            .map(|r| r.timings.total_ms)
            .unwrap_or(0.0),
        ok: result.is_ok(),
        created_at: now_millis(),
    };
    if let Ok(conn) = state.0.lock() {
        let _ = store::add_history(&conn, &entry);
    }

    result
}

/// Like `send_request` but does NOT record history — used by the latency
/// profiler so repeated runs don't flood the history list.
#[tauri::command]
pub async fn probe_request(
    request: HttpRequest,
    variables: Option<HashMap<String, String>>,
) -> Result<HttpResponse, String> {
    let effective = substitute_request(&request, &variables.unwrap_or_default());
    net::execute(effective).await
}

/// One performance-test request, reduced to what the stats need (the body is
/// dropped here so a load test doesn't push every response through IPC).
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PerfResult {
    /// 0 when the request failed before a response arrived.
    pub status: u16,
    /// Total time measured by the network layer (no IPC overhead).
    pub ms: f64,
    pub bytes: u64,
    pub error: Option<String>,
}

#[tauri::command]
pub async fn perf_request(request: HttpRequest, variables: Option<HashMap<String, String>>) -> PerfResult {
    let effective = substitute_request(&request, &variables.unwrap_or_default());
    let started = std::time::Instant::now();
    match net::execute(effective).await {
        Ok(r) => PerfResult { status: r.status, ms: r.timings.total_ms, bytes: r.body_size_bytes, error: None },
        Err(e) => PerfResult { status: 0, ms: started.elapsed().as_secs_f64() * 1000.0, bytes: 0, error: Some(e) },
    }
}

/// Result of an OAuth 2.0 token request.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthTokenResult {
    pub access_token: String,
    pub token_type: String,
    pub expires_in: Option<i64>,
    pub scope: String,
    pub refresh_token: String,
    pub id_token: String,
    pub status: u16,
    /// Present when the token endpoint returned an error (or no token).
    pub error: Option<String>,
    /// The raw token-endpoint response body (for debugging).
    pub raw: String,
}

/// Fetch an OAuth 2.0 access token from the configured token endpoint.
///
/// Supports the fully-automatable grants — `client_credentials` and `password`
/// (and `authorization_code` when the caller already has a code). The request
/// goes through the same instrumented TLS stack as every other request, so it
/// works through the corporate proxy. Client credentials are sent either in the
/// body or as an HTTP Basic header per `client_auth`.
#[tauri::command]
pub async fn oauth2_token(
    auth: Auth,
    variables: Option<HashMap<String, String>>,
    grant: Option<String>,
    extra: Option<HashMap<String, String>>,
) -> Result<OAuthTokenResult, String> {
    // Resolve {{vars}} (and dynamic {{$…}} vars, even with no environment) in
    // the OAuth fields first.
    let v = variables.unwrap_or_default();
    let mut a = auth;
    a.token_url = apply_vars(&a.token_url, &v);
    a.client_id = apply_vars(&a.client_id, &v);
    a.client_secret = apply_vars(&a.client_secret, &v);
    a.scope = apply_vars(&a.scope, &v);
    a.audience = apply_vars(&a.audience, &v);
    a.username = apply_vars(&a.username, &v);
    a.password = apply_vars(&a.password, &v);

    if a.token_url.trim().is_empty() {
        return Err("OAuth2: token URL is empty".into());
    }

    // The caller can override the grant (refresh_token, or the code exchange
    // after a browser authorization); PKCE is authorization_code on the wire.
    let requested = grant.unwrap_or_else(|| a.grant_type.clone());
    let grant = match requested.trim() {
        "" => "client_credentials",
        "authorization_code_pkce" => "authorization_code",
        g => g,
    };
    let extra = extra.unwrap_or_default();

    // Build the form body.
    let mut form: Vec<(String, String)> = vec![("grant_type".into(), grant.to_string())];
    match grant {
        "authorization_code" => {
            for k in ["code", "redirect_uri", "code_verifier"] {
                if let Some(v) = extra.get(k).filter(|v| !v.is_empty()) {
                    form.push((k.into(), v.clone()));
                }
            }
        }
        "refresh_token" => {
            let rt = extra.get("refresh_token").cloned().unwrap_or_else(|| a.refresh_token.clone());
            if rt.trim().is_empty() {
                return Err("OAuth2: there is no refresh token to use".into());
            }
            form.push(("refresh_token".into(), rt));
            if !a.scope.trim().is_empty() {
                form.push(("scope".into(), a.scope.trim().to_string()));
            }
        }
        _ => {
            if !a.scope.trim().is_empty() {
                form.push(("scope".into(), a.scope.trim().to_string()));
            }
            if !a.audience.trim().is_empty() {
                form.push(("audience".into(), a.audience.trim().to_string()));
            }
            if grant == "password" {
                form.push(("username".into(), a.username.clone()));
                form.push(("password".into(), a.password.clone()));
            }
        }
    }

    let mut headers: Vec<KeyValue> = vec![
        KeyValue {
            enabled: true,
            key: "Content-Type".into(),
            value: "application/x-www-form-urlencoded".into(),
            ..Default::default()
        },
        KeyValue {
            enabled: true,
            key: "Accept".into(),
            value: "application/json".into(),
            ..Default::default()
        },
    ];

    // Client credentials: Basic header vs form body.
    if a.client_auth == "basic" {
        let raw = format!("{}:{}", a.client_id, a.client_secret);
        let enc = base64::engine::general_purpose::STANDARD.encode(raw.as_bytes());
        headers.push(KeyValue {
            enabled: true,
            key: "Authorization".into(),
            value: format!("Basic {enc}"),
            ..Default::default()
        });
    } else {
        if !a.client_id.is_empty() {
            form.push(("client_id".into(), a.client_id.clone()));
        }
        if !a.client_secret.is_empty() {
            form.push(("client_secret".into(), a.client_secret.clone()));
        }
    }

    let body_raw = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(form.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .finish();

    let token_req = HttpRequest {
        method: "POST".into(),
        url: a.token_url.clone(),
        query_params: Vec::new(),
        headers,
        body: Body {
            mode: "text".into(),
            raw: body_raw,
            ..Default::default()
        },
        auth: Auth::default(),
        follow_redirects: true,
        timeout_ms: 30_000,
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

    let resp = net::execute(token_req).await?;

    let json: serde_json::Value =
        serde_json::from_str(&resp.body).unwrap_or(serde_json::Value::Null);
    let get_str = |k: &str| {
        json.get(k)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };
    let access_token = get_str("access_token");
    let refresh_token = get_str("refresh_token");
    let id_token = get_str("id_token");
    let token_type = get_str("token_type");
    let expires_in = json.get("expires_in").and_then(|v| v.as_i64());
    let scope = get_str("scope");

    let endpoint_error = json.get("error").and_then(|v| v.as_str()).map(|e| {
        let desc = json
            .get("error_description")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if desc.is_empty() {
            e.to_string()
        } else {
            format!("{e}: {desc}")
        }
    });
    let ok_2xx = (200..300).contains(&resp.status);
    let error = if access_token.is_empty() {
        Some(endpoint_error.unwrap_or_else(|| {
            format!("token endpoint returned HTTP {} with no access_token", resp.status)
        }))
    } else if !ok_2xx {
        endpoint_error
    } else {
        None
    };

    Ok(OAuthTokenResult {
        access_token,
        token_type,
        expires_in,
        scope,
        refresh_token,
        id_token,
        status: resp.status,
        error,
        raw: resp.body,
    })
}

// --- Cookie jar -----------------------------------------------------------

/// All cookies currently held in the session jar.
#[tauri::command]
pub fn list_cookies() -> Vec<net::cookies::Cookie> {
    net::cookies::jar()
        .lock()
        .map(|j| j.cookies.clone())
        .unwrap_or_default()
}

/// Remove every cookie from the jar.
#[tauri::command]
pub fn clear_cookies() {
    if let Ok(mut j) = net::cookies::jar().lock() {
        j.cookies.clear();
    }
}

/// Delete one cookie (identified by domain + path + name).
#[tauri::command]
pub fn delete_cookie(domain: String, path: String, name: String) {
    if let Ok(mut j) = net::cookies::jar().lock() {
        j.cookies
            .retain(|c| !(c.domain == domain && c.path == path && c.name == name));
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn parse_cookie_url(url: &str) -> Result<url::Url, String> {
    let u = url::Url::parse(url.trim()).map_err(|e| format!("Invalid URL {url:?}: {e}"))?;
    if u.host_str().is_none() {
        return Err(format!("URL {url:?} has no host"));
    }
    Ok(u)
}

/// The cookies a request to `url` would send (scripts: `pm.cookies`, jar.getAll).
#[tauri::command]
pub fn cookies_for_url(url: String) -> Result<Vec<net::cookies::Cookie>, String> {
    let u = parse_cookie_url(&url)?;
    let j = net::cookies::jar().lock().map_err(|_| "cookie jar unavailable".to_string())?;
    Ok(j.matching(&u, now_ms()).into_iter().cloned().collect())
}

/// Store a cookie as if `url` had answered with `Set-Cookie: <set_cookie>`.
/// Domain/path default from the URL exactly as for a real response.
#[tauri::command]
pub fn set_cookie(url: String, set_cookie: String) -> Result<(), String> {
    let u = parse_cookie_url(&url)?;
    if net::cookies::parse_set_cookie(&u, &set_cookie, now_ms()).is_none() {
        return Err(format!("Not a valid cookie: {set_cookie:?}"));
    }
    let mut j = net::cookies::jar().lock().map_err(|_| "cookie jar unavailable".to_string())?;
    j.store_from_response(&u, &[set_cookie], now_ms());
    Ok(())
}

/// Remove the cookies a request to `url` would send — all, or only `name`.
#[tauri::command]
pub fn remove_cookies_for_url(url: String, name: Option<String>) -> Result<usize, String> {
    let u = parse_cookie_url(&url)?;
    let mut j = net::cookies::jar().lock().map_err(|_| "cookie jar unavailable".to_string())?;
    let doomed: Vec<(String, String, String)> = j
        .matching(&u, now_ms())
        .into_iter()
        .filter(|c| name.as_deref().map_or(true, |n| c.name == n))
        .map(|c| (c.domain.clone(), c.path.clone(), c.name.clone()))
        .collect();
    j.cookies
        .retain(|c| !doomed.iter().any(|(d, p, n)| &c.domain == d && &c.path == p && &c.name == n));
    Ok(doomed.len())
}

/// Headers Pulse adds to HTTP requests that don't set them (shown in the UI).
#[tauri::command]
pub fn default_request_headers() -> Vec<KeyValue> {
    net::client::default_headers()
        .into_iter()
        .map(|(k, v)| KeyValue { enabled: true, key: k.to_string(), value: v, ..Default::default() })
        .collect()
}

/// Whether the jar auto-captures and auto-sends cookies.
#[tauri::command]
pub fn cookies_enabled() -> bool {
    net::cookies::enabled()
}

#[tauri::command]
pub fn set_cookies_enabled(enabled: bool) {
    net::cookies::set_enabled(enabled);
}

/// Write a response (or any content) to a user-chosen file. `base64` decodes the
/// contents to raw bytes first (used for binary/image responses).
#[tauri::command]
pub fn write_file(path: String, contents: String, base64: bool) -> Result<(), String> {
    use std::io::Write;
    let bytes: Vec<u8> = if base64 {
        base64::engine::general_purpose::STANDARD
            .decode(contents.as_bytes())
            .map_err(|e| e.to_string())?
    } else {
        contents.into_bytes()
    };
    let mut f = std::fs::File::create(&path).map_err(|e| e.to_string())?;
    f.write_all(&bytes).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn save_request(state: State<'_, Db>, mut item: SavedRequest) -> Result<SavedRequest, String> {
    if item.id.trim().is_empty() {
        item.id = Uuid::new_v4().to_string();
    }
    let now = now_millis();
    if item.created_at == 0 {
        item.created_at = now;
    }
    item.updated_at = now;

    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::save_request(&conn, &item).map_err(|e| e.to_string())?;
    Ok(item)
}

#[tauri::command]
pub fn list_saved(state: State<'_, Db>) -> Result<Vec<SavedRequest>, String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::list_saved(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_saved(state: State<'_, Db>, id: String) -> Result<(), String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::delete_saved(&conn, &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_history(state: State<'_, Db>, limit: Option<i64>) -> Result<Vec<HistoryEntry>, String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::list_history(&conn, limit.unwrap_or(100)).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn clear_history(state: State<'_, Db>) -> Result<(), String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::clear_history(&conn).map_err(|e| e.to_string())
}

/// Generate a fresh UUID (used by the frontend for new saved-request ids).
#[tauri::command]
pub fn new_id() -> String {
    Uuid::new_v4().to_string()
}

// --- Environments ----------------------------------------------------------

#[tauri::command]
pub fn list_envs(state: State<'_, Db>) -> Result<Vec<SavedEnvironment>, String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::list_envs(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_env(
    state: State<'_, Db>,
    mut item: SavedEnvironment,
) -> Result<SavedEnvironment, String> {
    if item.id.trim().is_empty() {
        item.id = Uuid::new_v4().to_string();
    }
    let now = now_millis();
    if item.created_at == 0 {
        item.created_at = now;
    }
    item.updated_at = now;

    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::save_env(&conn, &item).map_err(|e| e.to_string())?;
    Ok(item)
}

#[tauri::command]
pub fn delete_env(state: State<'_, Db>, id: String) -> Result<(), String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::delete_env(&conn, &id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_active_env(state: State<'_, Db>) -> Result<Option<String>, String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::get_setting(&conn, "active_env_id").map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_active_env(state: State<'_, Db>, id: Option<String>) -> Result<(), String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::set_setting(&conn, "active_env_id", id.as_deref()).map_err(|e| e.to_string())
}

/// Is this a loopback callback Pulse can listen on? Returns (bind address, port, path).
fn loopback_callback(redirect_uri: &str) -> Result<(&'static str, u16, String), String> {
    let u = url::Url::parse(redirect_uri.trim())
        .map_err(|e| format!("The callback URL isn't valid: {e}"))?;
    let host = u.host_str().unwrap_or("");
    let bind = match host {
        "localhost" | "127.0.0.1" => "127.0.0.1",
        "[::1]" | "::1" => "::1",
        _ => {
            return Err(
                "To catch the browser redirect, the callback URL must be on this machine: \
                 http://localhost:<port>/<path> or http://127.0.0.1:<port>/<path>."
                    .into(),
            )
        }
    };
    if u.scheme() != "http" {
        return Err("The callback URL must start with http:// (it never leaves this machine).".into());
    }
    let port = u
        .port()
        .ok_or("The callback URL needs a port, e.g. http://localhost:8765/callback.")?;
    Ok((bind, port, u.path().to_string()))
}

const CALLBACK_DONE_HTML: &str = "<!doctype html><meta charset=utf-8><title>Pulse</title>\
<body style=\"font:15px -apple-system,system-ui,sans-serif;margin:15vh auto;max-width:28rem;text-align:center;color:#334155\">\
<h2 style=\"color:#4f46e5\">Pulse received the authorization</h2><p>You can close this tab and return to Pulse.</p></body>";

/// Implicit grant: the token arrives in the URL fragment, which browsers never
/// send to the server, so this page bounces it back as a query string.
const CALLBACK_FRAGMENT_HTML: &str = "<!doctype html><meta charset=utf-8><title>Pulse</title>\
<body style=\"font:15px -apple-system,system-ui,sans-serif;margin:15vh auto;max-width:28rem;text-align:center;color:#334155\">\
<p id=m>Finishing sign-in…</p><script>if(location.hash.length>1){location.replace(location.pathname+'?'+location.hash.slice(1))}\
else{document.getElementById('m').textContent='Waiting for the authorization server to redirect here.'}</script></body>";

/// OAuth 2.0 in the browser (RFC 8252 loopback): listen on the callback URL,
/// open the authorization page in the system browser, and return the query
/// parameters the provider redirects back with (code, state, access_token…).
/// The frontend checks `state` and exchanges the code.
#[tauri::command]
pub async fn oauth2_browser_authorize(
    authorize_url: String,
    redirect_uri: String,
    timeout_secs: Option<u64>,
) -> Result<HashMap<String, String>, String> {
    let (bind, port, path) = loopback_callback(&redirect_uri)?;
    let listener = tokio::net::TcpListener::bind((bind, port))
        .await
        .map_err(|e| format!("Couldn't listen on port {port} for the callback ({e}). Is another app using it?"))?;
    open_external(authorize_url)?;
    let wait = std::time::Duration::from_secs(timeout_secs.unwrap_or(300).clamp(10, 1800));
    wait_for_callback(listener, &path, wait).await
}

/// Serve the loopback callback until the provider redirects back with
/// parameters (other paths get 404; an empty query gets the fragment bounce).
async fn wait_for_callback(
    listener: tokio::net::TcpListener,
    path: &str,
    wait: std::time::Duration,
) -> Result<HashMap<String, String>, String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let deadline = std::time::Instant::now() + wait;
    loop {
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        if left.is_zero() {
            return Err("Timed out waiting for the browser to return to Pulse. Try again.".into());
        }
        let (mut sock, _) = tokio::time::timeout(left, listener.accept())
            .await
            .map_err(|_| "Timed out waiting for the browser to return to Pulse. Try again.".to_string())?
            .map_err(|e| e.to_string())?;
        let mut buf = vec![0u8; 16 * 1024];
        let n = tokio::time::timeout(std::time::Duration::from_secs(5), sock.read(&mut buf))
            .await
            .unwrap_or(Ok(0))
            .unwrap_or(0);
        let head = String::from_utf8_lossy(&buf[..n]).to_string();
        let target = head.lines().next().and_then(|l| l.split_whitespace().nth(1)).unwrap_or("/").to_string();
        let full = url::Url::parse(&format!("http://localhost{target}")).ok();
        let reply = |status: &str, body: &str| {
            format!(
                "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
        };
        let Some(full) = full.filter(|f| f.path() == path) else {
            let _ = sock.write_all(reply("404 Not Found", "Not found").as_bytes()).await;
            continue;
        };
        let params: HashMap<String, String> = full.query_pairs().into_owned().collect();
        if params.is_empty() {
            let _ = sock.write_all(reply("200 OK", CALLBACK_FRAGMENT_HTML).as_bytes()).await;
            continue;
        }
        let _ = sock.write_all(reply("200 OK", CALLBACK_DONE_HTML).as_bytes()).await;
        let _ = sock.shutdown().await;
        return Ok(params);
    }
}

/// Open an http(s) or mailto link in the system's default handler (browser,
/// mail app). Anything else is refused, so a crafted link can't launch a file
/// or app.
#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    let u = url.trim();
    let parsed = url::Url::parse(u).map_err(|e| format!("Not a valid link: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https" | "mailto") {
        return Err(format!("Only web and mail links can be opened (got {}:).", parsed.scheme()));
    }
    // The canonical form has no spaces or control characters.
    let target = parsed.as_str().to_string();
    #[cfg(target_os = "macos")]
    let mut cmd = std::process::Command::new("open");
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = std::process::Command::new("xdg-open");
    cmd.arg(&target)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Couldn't open the link: {e}"))
}

/// App-wide network settings (certificates, proxy, response size limit).
#[tauri::command]
pub fn get_net_settings() -> net::settings::NetSettings {
    net::settings::get()
}

#[tauri::command]
pub fn set_net_settings(state: State<'_, Db>, settings: net::settings::NetSettings) -> Result<(), String> {
    // Reject unusable certificates now, not on the next request.
    if !settings.ca_pem.trim().is_empty()
        && !net::tls::pem_blocks(&settings.ca_pem).iter().any(|(l, _)| l == "CERTIFICATE" || l == "TRUSTED CERTIFICATE")
    {
        return Err("The CA certificates field has no PEM certificate (-----BEGIN CERTIFICATE-----).".into());
    }
    for c in &settings.client_certs {
        if c.host.trim().is_empty() {
            return Err("Each client certificate needs a host (e.g. api.example.com or *.example.com).".into());
        }
    }
    if settings.proxy_mode == "custom" && !settings.proxy_url.trim().is_empty() {
        url::Url::parse(settings.proxy_url.trim()).map_err(|e| format!("The proxy URL isn't valid: {e}"))?;
    }
    let json = serde_json::to_string(&settings).map_err(|e| e.to_string())?;
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::set_setting(&conn, "net_settings", Some(&json)).map_err(|e| e.to_string())?;
    net::settings::set(settings);
    Ok(())
}

/// What "Use the system proxy" would use right now (for the Settings screen).
#[tauri::command]
pub fn detect_system_proxy() -> HashMap<String, String> {
    let mut out = HashMap::new();
    for scheme in ["https", "http"] {
        if let Some((url, bypass)) = net::settings::system_proxy(scheme) {
            out.insert(scheme.to_string(), url);
            if !bypass.is_empty() {
                out.insert("bypass".to_string(), bypass);
            }
        }
    }
    out
}

/// Show a system notification. On macOS this goes through `osascript`, with
/// the title and text passed as arguments (never spliced into the script).
#[tauri::command]
pub fn notify(title: String, body: String) -> Result<(), String> {
    let clip = |s: &str, n: usize| -> String { s.chars().filter(|c| !c.is_control()).take(n).collect() };
    let (title, body) = (clip(&title, 120), clip(&body, 400));
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("/usr/bin/osascript");
        cmd.args([
            "-e",
            "on run argv",
            "-e",
            "display notification (item 2 of argv) with title (item 1 of argv)",
            "-e",
            "end run",
            &title,
            &body,
        ]);
        // Wait in the background so the child is reaped.
        std::thread::spawn(move || {
            let _ = cmd.status();
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (title, body);
    }
    Ok(())
}

/// Load saved network settings at startup.
pub(crate) fn load_net_settings(conn: &rusqlite::Connection) {
    if let Ok(Some(json)) = store::get_setting(conn, "net_settings") {
        if let Ok(s) = serde_json::from_str::<net::settings::NetSettings>(&json) {
            net::settings::set(s);
        }
    }
}

/// UI preferences live under their own `ui:` namespace so the frontend can't
/// overwrite internal settings (globals, the active environment, …).
fn ui_pref_key(key: &str) -> Result<String, String> {
    let ok = !key.is_empty()
        && key.len() <= 64
        && key.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if ok {
        Ok(format!("ui:{key}"))
    } else {
        Err(format!("invalid preference key {key:?}"))
    }
}

#[tauri::command]
pub fn get_ui_pref(state: State<'_, Db>, key: String) -> Result<Option<String>, String> {
    let k = ui_pref_key(&key)?;
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::get_setting(&conn, &k).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_ui_pref(state: State<'_, Db>, key: String, value: Option<String>) -> Result<(), String> {
    let k = ui_pref_key(&key)?;
    if value.as_ref().is_some_and(|v| v.len() > 512 * 1024) {
        return Err("That preference is too large (over 512 KB).".into());
    }
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::set_setting(&conn, &k, value.as_deref()).map_err(|e| e.to_string())
}

/// Global variables (independent of the active environment).
#[tauri::command]
pub fn get_globals(state: State<'_, Db>) -> Result<Vec<KeyValue>, String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::get_globals(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_globals(state: State<'_, Db>, variables: Vec<KeyValue>) -> Result<(), String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::set_globals(&conn, &variables).map_err(|e| e.to_string())
}

// --- Collections -----------------------------------------------------------

#[tauri::command]
pub fn list_collections(state: State<'_, Db>) -> Result<Vec<Collection>, String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::list_collections(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_collection(state: State<'_, Db>, mut item: Collection) -> Result<Collection, String> {
    if item.id.trim().is_empty() {
        item.id = Uuid::new_v4().to_string();
    }
    let now = now_millis();
    if item.created_at == 0 {
        item.created_at = now;
    }
    item.updated_at = now;

    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::save_collection(&conn, &item).map_err(|e| e.to_string())?;
    Ok(item)
}

#[tauri::command]
pub fn delete_collection(state: State<'_, Db>, id: String) -> Result<(), String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::delete_collection(&conn, &id).map_err(|e| e.to_string())
}

/// Keep a deleted collection / folder / request / environment for restoring.
#[tauri::command]
pub fn trash_put(state: State<'_, Db>, mut entry: store::TrashEntry) -> Result<String, String> {
    if !matches!(entry.kind.as_str(), "collection" | "folder" | "request" | "environment") {
        return Err(format!("unknown trash kind {:?}", entry.kind));
    }
    if serde_json::from_str::<serde_json::Value>(&entry.payload).is_err() {
        return Err("the deleted item isn't valid JSON".into());
    }
    entry.id = Uuid::new_v4().to_string();
    entry.deleted_at = now_millis();
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::trash_put(&conn, &entry).map_err(|e| e.to_string())?;
    Ok(entry.id)
}

#[tauri::command]
pub fn list_trash(state: State<'_, Db>) -> Result<Vec<store::TrashEntry>, String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::trash_list(&conn).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_trash(state: State<'_, Db>, id: String) -> Result<store::TrashEntry, String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::trash_get(&conn, &id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "That item is no longer in the trash.".to_string())
}

/// Remove one entry for good, or empty the trash (`id` = null).
#[tauri::command]
pub fn delete_trash(state: State<'_, Db>, id: Option<String>) -> Result<usize, String> {
    let conn = state.0.lock().map_err(|_| "database lock poisoned".to_string())?;
    store::trash_delete(&conn, id.as_deref()).map_err(|e| e.to_string())
}

/// Read a UTF-8 text file from disk (used to load selected Postman export files).
#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))
}

/// True for IPv4 addresses that are globally routable (not private, loopback,
/// link-local, CGNAT, documentation, benchmarking, multicast or reserved).
fn is_public_v4(v4: std::net::Ipv4Addr) -> bool {
    let o = v4.octets();
    !(v4.is_private()
        || v4.is_loopback()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4.is_documentation()
        || o[0] == 0 // 0.0.0.0/8 "this network"
        || (o[0] == 100 && (o[1] & 0xc0) == 64) // 100.64.0.0/10 carrier-grade NAT
        || (o[0] == 192 && o[1] == 0 && o[2] == 0) // 192.0.0.0/24 IETF assignments
        || (o[0] == 198 && (o[1] & 0xfe) == 18) // 198.18.0.0/15 benchmarking
        || o[0] >= 240) // 240.0.0.0/4 reserved (incl. broadcast)
}

/// True only for a globally routable unicast IP. Anything else — private and
/// internal ranges, link-local, unique-local IPv6, or input that isn't a plain
/// IP address (hostnames, zone ids) — is refused, so an internal server address
/// is never sent to the third-party geolocation service.
pub(crate) fn is_public_ip(s: &str) -> bool {
    use std::net::IpAddr;
    let t = s.trim().trim_start_matches('[').trim_end_matches(']');
    let Ok(ip) = t.parse::<IpAddr>() else {
        return false;
    };
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_v4(v4);
            }
            let seg = v6.segments();
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (seg[0] & 0xfe00) == 0xfc00 // fc00::/7 unique local
                || (seg[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
                || (seg[0] & 0xffc0) == 0xfec0 // fec0::/10 site-local (deprecated)
                || (seg[0] == 0x2001 && seg[1] == 0x0db8)) // 2001:db8::/32 documentation
        }
    }
}

/// Look up geo/ASN info for an IP via ipwho.is (reuses the instrumented client).
/// Only public addresses are ever sent; private/internal ones are refused here,
/// at the boundary, whatever the UI asks for.
#[tauri::command]
pub async fn geo_lookup(ip: String) -> Result<String, String> {
    let ip = ip.trim().to_string();
    if !is_public_ip(&ip) {
        return Err("private or reserved address — not looked up".to_string());
    }
    let req = HttpRequest {
        method: "GET".into(),
        url: format!("https://ipwho.is/{ip}"),
        query_params: vec![],
        headers: vec![],
        body: Body::default(),
        auth: Auth::default(),
        follow_redirects: true,
        timeout_ms: 8_000,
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
    let res = net::execute(req).await?;
    Ok(res.body)
}

/// Fetch a WSDL (or any XML) document as text, for the SOAP builder's importer.
#[tauri::command]
pub async fn fetch_wsdl(url: String) -> Result<String, String> {
    if url.trim().is_empty() {
        return Err("no URL".to_string());
    }
    let req = HttpRequest {
        method: "GET".into(),
        url,
        query_params: vec![],
        headers: vec![],
        body: Body::default(),
        auth: Auth::default(),
        follow_redirects: true,
        timeout_ms: 20_000,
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
    let res = net::execute(req).await?;
    if res.status >= 400 {
        return Err(format!("WSDL fetch failed: HTTP {}", res.status));
    }
    Ok(res.body)
}

// --- {{variable}} substitution ---------------------------------------------

/// Resolve a Postman-style dynamic variable (name begins with `$`) to a fresh
/// value. Returns `None` for an unsupported name so the token is left intact
/// (and the UI's "undefined variable" hint stays honest about it).
///
/// Keep this set in sync with `DYNAMIC_VARS` in `src/lib/vars.ts`.
fn dynamic_var(name: &str) -> Option<String> {
    match name {
        // A fresh UUID v4 — idempotency keys, correlation ids, nonces.
        "$guid" | "$randomUUID" => Some(uuid::Uuid::new_v4().to_string()),
        // Seconds since the Unix epoch.
        "$timestamp" => Some(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0)
                .to_string(),
        ),
        // ISO-8601 UTC, matching Postman's millisecond `.000Z` shape.
        "$isoTimestamp" => Some(iso8601_now()),
        // Random integer in [0, 1000], like Postman. Entropy from a v4 UUID so
        // we need no `rand` crate (crate downloads are blocked on this network).
        "$randomInt" => {
            let b = *uuid::Uuid::new_v4().as_bytes();
            let n = u16::from_le_bytes([b[0], b[1]]) as u32;
            Some((n % 1001).to_string())
        }
        _ => None,
    }
}

/// Current UTC time as `YYYY-MM-DDTHH:MM:SS.000Z` without pulling in `chrono`.
fn iso8601_now() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let tod = secs % 86_400;
    let (h, mi, s) = (tod / 3600, (tod % 3600) / 60, tod % 60);
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}-{m:02}-{d:02}T{h:02}:{mi:02}:{s:02}.000Z")
}

/// Days since 1970-01-01 → (year, month, day). Howard Hinnant's civil algorithm.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as i64; // [1, 12]
    (if m <= 2 { y + 1 } else { y }, m as u32, d)
}

/// Replace every `{{key}}` occurrence in `s` with its value. Unknown names are
/// left untouched (so `{{missing}}` stays visible), and `{{$dynamic}}` names are
/// generated on the fly.
fn apply_vars(s: &str, vars: &HashMap<String, String>) -> String {
    if !s.contains("{{") {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(open) = rest.find("{{") {
        out.push_str(&rest[..open]);
        let after = &rest[open + 2..];
        let Some(close) = after.find("}}") else {
            // No closing braces — copy the remainder verbatim and stop.
            out.push_str("{{");
            out.push_str(after);
            return out;
        };
        let key = &after[..close];
        let tail = &after[close + 2..];
        let resolved = if key.starts_with('$') {
            // The frontend generates most dynamic values (src/lib/dynamic.ts)
            // and passes them in `vars`; built-ins cover paths that don't.
            vars.get(key).cloned().or_else(|| dynamic_var(key))
        } else if let Some(name) = key.trim().strip_prefix("vault:") {
            // Vault secrets come from the Keychain, never from `vars`.
            crate::vault::lookup(name.trim())
        } else if !key.is_empty() && !key.contains("{{") {
            vars.get(key).cloned()
        } else {
            None
        };
        match resolved {
            Some(v) => out.push_str(&v),
            None => {
                // Leave the literal `{{key}}` so unresolved refs stay visible.
                out.push_str("{{");
                out.push_str(key);
                out.push_str("}}");
            }
        }
        rest = tail;
    }
    out.push_str(rest);
    out
}

/// Resolve `{{variables}}` (environment, dynamic and vault) in a piece of
/// text, exactly as a send would (the gRPC message is encoded in the UI).
/// Async (off the main thread): a vault value may wait on a Keychain prompt.
#[tauri::command]
pub async fn resolve_text(text: String, variables: Option<HashMap<String, String>>) -> Result<String, String> {
    tokio::task::spawn_blocking(move || apply_vars(&text, &variables.unwrap_or_default())).await.map_err(|e| e.to_string())
}

/// Produce a copy of `req` with `{{variable}}` references resolved from `vars`.
/// Shared by HTTP sends and the WebSocket/SSE connectors. Every user-editable
/// text field must be listed here — a field left out is sent as a literal
/// `{{name}}` (src/lib/vars.ts mirrors this list for the undefined-var hint).
pub(crate) fn substitute_request(req: &HttpRequest, vars: &HashMap<String, String>) -> HttpRequest {
    let mut r = req.clone();
    r.url = apply_vars(&r.url, vars);
    for kv in r.query_params.iter_mut() {
        kv.key = apply_vars(&kv.key, vars);
        kv.value = apply_vars(&kv.value, vars);
    }
    for kv in r.path_variables.iter_mut() {
        kv.value = apply_vars(&kv.value, vars);
    }
    r.unix_socket = apply_vars(&r.unix_socket, vars);
    r.socket_io.namespace = apply_vars(&r.socket_io.namespace, vars);
    r.socket_io.path = apply_vars(&r.socket_io.path, vars);
    r.socket_io.auth = apply_vars(&r.socket_io.auth, vars);
    for kv in r.headers.iter_mut() {
        kv.key = apply_vars(&kv.key, vars);
        kv.value = apply_vars(&kv.value, vars);
    }
    r.body.raw = apply_vars(&r.body.raw, vars);
    r.body.graphql_variables = apply_vars(&r.body.graphql_variables, vars);
    r.body.soap_action = apply_vars(&r.body.soap_action, vars);
    r.body.soap_envelope = apply_vars(&r.body.soap_envelope, vars);
    r.body.binary_path = apply_vars(&r.body.binary_path, vars);
    for kv in r.body.form.iter_mut() {
        kv.key = apply_vars(&kv.key, vars);
        kv.value = apply_vars(&kv.value, vars);
    }
    for mp in r.body.multipart.iter_mut() {
        mp.key = apply_vars(&mp.key, vars);
        mp.value = apply_vars(&mp.value, vars);
    }
    r.auth.token = apply_vars(&r.auth.token, vars);
    r.auth.username = apply_vars(&r.auth.username, vars);
    r.auth.password = apply_vars(&r.auth.password, vars);
    r.auth.api_key_name = apply_vars(&r.auth.api_key_name, vars);
    r.auth.api_key_value = apply_vars(&r.auth.api_key_value, vars);
    r.auth.access_token = apply_vars(&r.auth.access_token, vars);
    r.auth.token_url = apply_vars(&r.auth.token_url, vars);
    r.auth.client_id = apply_vars(&r.auth.client_id, vars);
    r.auth.client_secret = apply_vars(&r.auth.client_secret, vars);
    r.auth.scope = apply_vars(&r.auth.scope, vars);
    r.auth.audience = apply_vars(&r.auth.audience, vars);
    r.auth.aws_access_key = apply_vars(&r.auth.aws_access_key, vars);
    r.auth.aws_secret_key = apply_vars(&r.auth.aws_secret_key, vars);
    r.auth.aws_region = apply_vars(&r.auth.aws_region, vars);
    r.auth.aws_service = apply_vars(&r.auth.aws_service, vars);
    r.auth.aws_session_token = apply_vars(&r.auth.aws_session_token, vars);
    r.auth.auth_url = apply_vars(&r.auth.auth_url, vars);
    r.auth.redirect_uri = apply_vars(&r.auth.redirect_uri, vars);
    // Signature schemes: secrets, keys and claims can all use {{variables}}
    // (substituted before the JWT payload/headers are parsed as JSON).
    let a = &mut r.auth;
    for f in [&mut a.jwt.secret, &mut a.jwt.payload, &mut a.jwt.headers, &mut a.jwt.header_prefix, &mut a.jwt.query_param] {
        *f = apply_vars(f, vars);
    }
    for f in [
        &mut a.oauth1.consumer_key,
        &mut a.oauth1.consumer_secret,
        &mut a.oauth1.token,
        &mut a.oauth1.token_secret,
        &mut a.oauth1.private_key,
        &mut a.oauth1.realm,
        &mut a.oauth1.callback,
        &mut a.oauth1.verifier,
    ] {
        *f = apply_vars(f, vars);
    }
    for f in [&mut a.hawk.id, &mut a.hawk.key, &mut a.hawk.ext] {
        *f = apply_vars(f, vars);
    }
    for f in [&mut a.edgegrid.client_token, &mut a.edgegrid.client_secret, &mut a.edgegrid.access_token, &mut a.edgegrid.headers_to_sign] {
        *f = apply_vars(f, vars);
    }
    for f in [&mut a.asap.issuer, &mut a.asap.subject, &mut a.asap.audience, &mut a.asap.key_id, &mut a.asap.private_key, &mut a.asap.claims] {
        *f = apply_vars(f, vars);
    }
    r.proxy_url = apply_vars(&r.proxy_url, vars);
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signature_auth_fields_take_variables() {
        let req: HttpRequest = serde_json::from_str(
            r#"{"url":"https://x.test/a","auth":{"kind":"jwt","jwt":{"secret":"{{s}}","payload":"{\"sub\":\"{{who}}\",\"n\":{{n}}}"}}}"#,
        )
        .unwrap();
        let mut vars = HashMap::new();
        vars.insert("s".to_string(), "k3y".to_string());
        vars.insert("who".to_string(), "ann".to_string());
        vars.insert("n".to_string(), "7".to_string());
        let r = substitute_request(&req, &vars);
        assert_eq!((r.auth.jwt.secret.as_str(), r.auth.jwt.payload.as_str()), ("k3y", r#"{"sub":"ann","n":7}"#));
        let headers = net::client::prepare_request(&r).unwrap().headers;
        let auth = headers.iter().find(|(k, _)| k == "Authorization").unwrap().1.clone();
        assert!(auth.starts_with("Bearer ey"), "{auth}");
        let claims = auth.split('.').nth(1).unwrap();
        let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(claims).unwrap();
        assert_eq!(String::from_utf8(decoded).unwrap(), r#"{"n":7,"sub":"ann"}"#);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn loopback_callback_returns_the_redirect_parameters() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let waiter = tokio::spawn(wait_for_callback(listener, "/cb", std::time::Duration::from_secs(10)));
        let get = |target: &'static str| async move {
            let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            s.write_all(format!("GET {target} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes()).await.unwrap();
            let mut out = String::new();
            s.read_to_string(&mut out).await.unwrap();
            out
        };
        assert!(get("/favicon.ico").await.starts_with("HTTP/1.1 404"));
        assert!(get("/cb").await.contains("location.hash"), "fragment bounce page");
        assert!(get("/cb?code=abc&state=xyz").await.contains("Pulse received the authorization"));
        let params = waiter.await.unwrap().unwrap();
        assert_eq!((params["code"].as_str(), params["state"].as_str()), ("abc", "xyz"));
    }

    #[test]
    fn oauth_callback_must_be_a_loopback_http_url_with_a_port() {
        assert_eq!(loopback_callback("http://localhost:8765/callback").unwrap(), ("127.0.0.1", 8765, "/callback".to_string()));
        assert_eq!(loopback_callback("http://127.0.0.1:9000/").unwrap(), ("127.0.0.1", 9000, "/".to_string()));
        assert!(loopback_callback("http://[::1]:9000/cb").is_ok());
        for bad in ["https://localhost:8765/cb", "http://example.com:8765/cb", "http://localhost/cb", "nonsense"] {
            assert!(loopback_callback(bad).is_err(), "{bad} must be rejected");
        }
    }

    #[test]
    fn ui_pref_keys_are_namespaced_and_validated() {
        assert_eq!(ui_pref_key("headerPresets").unwrap(), "ui:headerPresets");
        assert_eq!(ui_pref_key("a.b-c_d").unwrap(), "ui:a.b-c_d");
        for bad in ["", "globals'--", "a b", "x/y", &"k".repeat(65)] {
            assert!(ui_pref_key(bad).is_err(), "{bad:?} must be rejected");
        }
    }
    use crate::model::{Auth, Body};

    #[test]
    fn substitutes_variables_in_url_and_auth() {
        let mut vars = HashMap::new();
        vars.insert("base".to_string(), "https://api.example.com".to_string());
        vars.insert("tok".to_string(), "secret-token".to_string());

        let req = HttpRequest {
            method: "GET".into(),
            url: "{{base}}/users".into(),
            query_params: vec![],
            headers: vec![],
            body: Body::default(),
            auth: Auth {
                kind: "bearer".into(),
                token: "{{tok}}".into(),
                ..Auth::default()
            },
            follow_redirects: true,
            timeout_ms: 30_000,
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

        let out = substitute_request(&req, &vars);
        assert_eq!(out.url, "https://api.example.com/users");
        assert_eq!(out.auth.token, "secret-token");
    }

    #[test]
    fn leaves_unknown_placeholders_untouched() {
        let vars = HashMap::new();
        assert_eq!(apply_vars("{{missing}}/x", &vars), "{{missing}}/x");
    }

    #[test]
    fn resolves_multiple_and_keeps_surrounding_text() {
        let mut vars = HashMap::new();
        vars.insert("a".to_string(), "1".to_string());
        vars.insert("b".to_string(), "2".to_string());
        assert_eq!(apply_vars("x={{a}}&y={{b}}&z={{c}}", &vars), "x=1&y=2&z={{c}}");
        // UTF-8 before/after a token must survive intact.
        assert_eq!(apply_vars("café/{{a}}/£", &vars), "café/1/£");
        // Unterminated braces are copied verbatim, not dropped.
        assert_eq!(apply_vars("{{a}}/{{open", &vars), "1/{{open");
    }

    #[test]
    fn dynamic_guid_is_a_uuid() {
        let vars = HashMap::new();
        let out = apply_vars("id={{$guid}}", &vars);
        let id = out.strip_prefix("id=").unwrap();
        assert_eq!(id.len(), 36, "uuid v4 string is 36 chars: {id}");
        assert_eq!(id.matches('-').count(), 4);
        // Two occurrences resolve independently (fresh each time).
        let two = apply_vars("{{$guid}}|{{$randomUUID}}", &vars);
        let parts: Vec<&str> = two.split('|').collect();
        assert_ne!(parts[0], parts[1]);
    }

    #[test]
    fn dynamic_timestamp_and_int() {
        let vars = HashMap::new();
        let ts = apply_vars("{{$timestamp}}", &vars);
        assert!(ts.chars().all(|c| c.is_ascii_digit()) && ts.len() >= 10, "ts={ts}");
        let iso = apply_vars("{{$isoTimestamp}}", &vars);
        assert!(iso.ends_with(".000Z") && iso.contains('T') && iso.len() == 24, "iso={iso}");
        for _ in 0..50 {
            let n: u32 = apply_vars("{{$randomInt}}", &vars).parse().unwrap();
            assert!(n <= 1000, "randomInt out of range: {n}");
        }
        // An unsupported dynamic name stays literal (honest "undefined" signal)…
        assert_eq!(apply_vars("{{$randomWidget}}", &vars), "{{$randomWidget}}");
        // …but a value the frontend generated for it is used.
        let mut injected = HashMap::new();
        injected.insert("$randomEmail".to_string(), "user1@example.com".to_string());
        assert_eq!(apply_vars("{{$randomEmail}}", &injected), "user1@example.com");
    }

    #[test]
    fn iso_civil_matches_known_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(18_993), (2022, 1, 1));
        assert_eq!(civil_from_days(19_723), (2024, 1, 1)); // leap-year boundary
    }

    #[test]
    fn substitutes_variables_in_aws_signature_fields() {
        let mut vars = HashMap::new();
        vars.insert("ak".to_string(), "AKIDEXAMPLE".to_string());
        vars.insert("sk".to_string(), "secret".to_string());
        vars.insert("region".to_string(), "ap-southeast-1".to_string());
        vars.insert("svc".to_string(), "execute-api".to_string());
        vars.insert("tok".to_string(), "session-token".to_string());
        let req = HttpRequest {
            method: "GET".into(),
            url: "https://x.execute-api.ap-southeast-1.amazonaws.com/".into(),
            query_params: vec![],
            headers: vec![],
            body: Body::default(),
            auth: Auth {
                kind: "awsv4".into(),
                aws_access_key: "{{ak}}".into(),
                aws_secret_key: "{{sk}}".into(),
                aws_region: "{{region}}".into(),
                aws_service: "{{svc}}".into(),
                aws_session_token: "{{tok}}".into(),
                ..Auth::default()
            },
            follow_redirects: true,
            timeout_ms: 30_000,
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
        let out = substitute_request(&req, &vars);
        assert_eq!(out.auth.aws_access_key, "AKIDEXAMPLE");
        assert_eq!(out.auth.aws_secret_key, "secret");
        assert_eq!(out.auth.aws_region, "ap-southeast-1");
        assert_eq!(out.auth.aws_service, "execute-api");
        assert_eq!(out.auth.aws_session_token, "session-token");
    }

    #[test]
    fn geo_lookup_only_accepts_public_ips() {
        // Public addresses may be looked up.
        for ip in ["8.8.8.8", "1.1.1.1", "13.250.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"] {
            assert!(is_public_ip(ip), "{ip} should be public");
        }
        // Internal, special-purpose or malformed input never leaves the machine.
        for ip in [
            "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.10", // RFC 1918
            "127.0.0.1", "169.254.1.1", "100.64.0.1", "100.127.255.254", // loopback, link-local, CGNAT
            "0.0.0.0", "255.255.255.255", "224.0.0.1", "240.0.0.1",
            "192.0.2.1", "198.51.100.1", "203.0.113.1", "198.18.0.1", "192.0.0.8",
            "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "fec0::1", "2001:db8::1",
            "ff02::1", "::ffff:10.0.0.1", "fe80::1%en0",
            "", "localhost", "intranet.corp", "10.0.0.1/8", "not-an-ip",
        ] {
            assert!(!is_public_ip(ip), "{ip:?} must be refused");
        }
        // 172.32/12 boundary: 172.32.x is public, 172.15.x is public.
        assert!(is_public_ip("172.32.0.1"));
        assert!(is_public_ip("172.15.255.255"));
    }
}
