//! App-wide network settings (Postman's Settings → Certificates / Proxy, plus
//! a response-size limit): extra trusted CAs, client certificates by host, a
//! system or custom proxy with a bypass list. Kept in memory for the network
//! code and persisted by the commands layer.

use serde::{Deserialize, Serialize};
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HostCert {
    /// `api.example.com`, `*.example.com` or `host:port`.
    pub host: String,
    pub cert_pem: String,
    pub key_pem: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NetSettings {
    /// Extra trusted CA certificates (PEM), on top of the bundled and system roots.
    pub ca_pem: String,
    /// Client certificates by host, used when a request doesn't set its own.
    pub client_certs: Vec<HostCert>,
    /// "" (no app-wide proxy) | "system" | "custom".
    pub proxy_mode: String,
    pub proxy_url: String,
    /// Hosts that skip the proxy: comma or space separated, `*.example.com`,
    /// `.example.com`, `10.*`, `localhost`…
    pub proxy_bypass: String,
    /// Stop reading a response body past this many MB (0 = no limit).
    /// `None` in older saved settings means the default.
    pub max_response_mb: Option<u32>,
}

pub const DEFAULT_MAX_RESPONSE_MB: u32 = 100;

/// Tests that change the global settings run one at a time.
#[cfg(test)]
pub static TEST_LOCK: Mutex<()> = Mutex::new(());

fn cell() -> &'static RwLock<NetSettings> {
    static S: OnceLock<RwLock<NetSettings>> = OnceLock::new();
    S.get_or_init(|| RwLock::new(NetSettings::default()))
}

pub fn get() -> NetSettings {
    cell().read().map(|s| s.clone()).unwrap_or_default()
}

pub fn set(s: NetSettings) {
    if let Ok(mut g) = cell().write() {
        *g = s;
    }
}

/// The response body limit in bytes (None = unlimited).
pub fn max_response_bytes() -> Option<usize> {
    match get().max_response_mb.unwrap_or(DEFAULT_MAX_RESPONSE_MB) {
        0 => None,
        mb => Some(mb as usize * 1024 * 1024),
    }
}

/// Does `host` (and `port`) match a host pattern?
pub fn host_matches(pattern: &str, host: &str, port: u16) -> bool {
    let p = pattern.trim().to_ascii_lowercase();
    let h = host.to_ascii_lowercase();
    if p.is_empty() {
        return false;
    }
    if p == "*" {
        return true;
    }
    // Optional port: "host:443".
    let (pat_host, pat_port) = match p.rsplit_once(':') {
        Some((hh, pp)) if pp.chars().all(|c| c.is_ascii_digit()) && !hh.is_empty() => (hh.to_string(), pp.parse::<u16>().ok()),
        _ => (p.clone(), None),
    };
    if pat_port.is_some_and(|pp| pp != port) {
        return false;
    }
    if let Some(suffix) = pat_host.strip_prefix("*.") {
        return h.ends_with(&format!(".{suffix}"));
    }
    if let Some(suffix) = pat_host.strip_prefix('.') {
        return h == suffix || h.ends_with(&format!(".{suffix}"));
    }
    if let Some(prefix) = pat_host.strip_suffix('*') {
        return h.starts_with(prefix);
    }
    h == pat_host
}

/// The client certificate configured for this host, if any.
pub fn client_cert_for(host: &str, port: u16) -> Option<HostCert> {
    get().client_certs.into_iter().find(|c| !c.cert_pem.trim().is_empty() && host_matches(&c.host, host, port))
}

fn bypassed(list: &str, host: &str, port: u16) -> bool {
    // Loopback never goes through a proxy.
    if matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]") {
        return true;
    }
    list.split([',', ' ', ';']).any(|p| host_matches(p, host, port))
}

/// The proxy a request should use: its own setting first, then the app-wide
/// custom or system proxy (unless the host is bypassed).
pub fn effective_proxy(request_proxy: &str, scheme: &str, host: &str, port: u16) -> String {
    let own = request_proxy.trim();
    if !own.is_empty() {
        return own.to_string();
    }
    let s = get();
    match s.proxy_mode.as_str() {
        "custom" if !s.proxy_url.trim().is_empty() && !bypassed(&s.proxy_bypass, host, port) => s.proxy_url.trim().to_string(),
        "system" => match system_proxy(scheme) {
            Some((url, exceptions)) if !bypassed(&format!("{} {}", s.proxy_bypass, exceptions), host, port) => url,
            _ => String::new(),
        },
        _ => String::new(),
    }
}

/// The OS proxy for `scheme`: environment variables first (HTTPS_PROXY,
/// HTTP_PROXY, ALL_PROXY, NO_PROXY), then on macOS the System Settings proxy
/// (`scutil --proxy`, cached for 30 s). Returns (proxy URL, bypass list).
pub fn system_proxy(scheme: &str) -> Option<(String, String)> {
    let env = |k: &str| std::env::var(k).ok().or_else(|| std::env::var(k.to_lowercase()).ok()).filter(|v| !v.trim().is_empty());
    let no_proxy = env("NO_PROXY").unwrap_or_default();
    let from_env = if scheme == "https" || scheme == "wss" { env("HTTPS_PROXY") } else { env("HTTP_PROXY") }.or_else(|| env("ALL_PROXY"));
    if let Some(p) = from_env {
        return Some((p, no_proxy));
    }
    macos_proxy(scheme)
}

#[cfg(target_os = "macos")]
fn macos_proxy(scheme: &str) -> Option<(String, String)> {
    static CACHE: OnceLock<Mutex<Option<(Instant, String)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    let text = {
        let mut g = cache.lock().ok()?;
        match g.as_ref() {
            Some((at, t)) if at.elapsed() < Duration::from_secs(30) => t.clone(),
            _ => {
                let out = std::process::Command::new("/usr/sbin/scutil").arg("--proxy").output().ok()?;
                let t = String::from_utf8_lossy(&out.stdout).to_string();
                *g = Some((Instant::now(), t.clone()));
                t
            }
        }
    };
    parse_scutil(&text, scheme)
}

#[cfg(not(target_os = "macos"))]
fn macos_proxy(_scheme: &str) -> Option<(String, String)> {
    None
}

/// Parse `scutil --proxy` output for the HTTP(S) proxy and its exceptions.
pub fn parse_scutil(text: &str, scheme: &str) -> Option<(String, String)> {
    let field = |name: &str| {
        text.lines().find_map(|l| {
            let (k, v) = l.split_once(" : ")?;
            (k.trim() == name).then(|| v.trim().to_string())
        })
    };
    let (enable, host, port) = if scheme == "https" || scheme == "wss" {
        ("HTTPSEnable", "HTTPSProxy", "HTTPSPort")
    } else {
        ("HTTPEnable", "HTTPProxy", "HTTPPort")
    };
    if field(enable).as_deref() != Some("1") {
        return None;
    }
    let h = field(host)?;
    let p = field(port).unwrap_or_else(|| "8080".into());
    // ExceptionsList is a multi-line array: "0 : *.local", "1 : 169.254/16".
    let mut exceptions = Vec::new();
    let mut in_list = false;
    for l in text.lines() {
        let t = l.trim();
        if t.starts_with("ExceptionsList") {
            in_list = true;
            continue;
        }
        if in_list {
            if t.starts_with('}') {
                break;
            }
            if let Some((_, v)) = t.split_once(" : ") {
                exceptions.push(v.trim().to_string());
            }
        }
    }
    Some((format!("http://{h}:{p}"), exceptions.join(",")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_patterns() {
        assert!(host_matches("api.test", "API.test", 443));
        assert!(host_matches("*.test", "a.b.test", 443) && !host_matches("*.test", "test", 443));
        assert!(host_matches(".test", "test", 1) && host_matches(".test", "x.test", 1));
        assert!(host_matches("10.*", "10.1.2.3", 80) && !host_matches("10.*", "110.1.2.3", 80));
        assert!(host_matches("api.test:8443", "api.test", 8443) && !host_matches("api.test:8443", "api.test", 443));
        assert!(!host_matches("", "x", 1) && host_matches("*", "anything", 1));
    }

    #[test]
    fn proxy_choice_respects_request_settings_and_bypass() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        set(NetSettings {
            proxy_mode: "custom".into(),
            proxy_url: "http://proxy.corp:8080".into(),
            proxy_bypass: "*.internal, 10.*".into(),
            ..Default::default()
        });
        assert_eq!(effective_proxy("", "https", "api.example.com", 443), "http://proxy.corp:8080");
        assert_eq!(effective_proxy("", "https", "svc.internal", 443), "");
        assert_eq!(effective_proxy("", "http", "10.0.0.5", 80), "");
        assert_eq!(effective_proxy("", "http", "localhost", 3000), "", "loopback is never proxied");
        assert_eq!(effective_proxy("http://mine:1", "https", "api.example.com", 443), "http://mine:1", "a request's own proxy wins");
        set(NetSettings::default());
        assert_eq!(effective_proxy("", "https", "api.example.com", 443), "");
    }

    #[test]
    fn scutil_output_is_parsed() {
        let text = "<dictionary> {\n  ExceptionsList : <array> {\n    0 : *.local\n    1 : 169.254/16\n  }\n  HTTPEnable : 1\n  HTTPPort : 3128\n  HTTPProxy : proxy.lan\n  HTTPSEnable : 1\n  HTTPSPort : 3129\n  HTTPSProxy : sproxy.lan\n}\n";
        assert_eq!(parse_scutil(text, "https"), Some(("http://sproxy.lan:3129".into(), "*.local,169.254/16".into())));
        assert_eq!(parse_scutil(text, "http"), Some(("http://proxy.lan:3128".into(), "*.local,169.254/16".into())));
        assert_eq!(parse_scutil("HTTPEnable : 0\n", "http"), None);
    }
}
