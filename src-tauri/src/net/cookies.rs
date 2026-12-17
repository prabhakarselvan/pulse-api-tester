//! A process-wide cookie jar (RFC 6265 subset) so login/session flows chain the
//! way they do in Postman: `Set-Cookie` from any hop (including redirects) is
//! captured, and matching cookies are auto-sent on later requests to the same
//! domain/path. The jar lives for the app session (not persisted to disk — it
//! holds session secrets, and in-memory keeps them off disk).

use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use url::Url;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cookie {
    pub domain: String,
    pub path: String,
    pub name: String,
    pub value: String,
    pub secure: bool,
    pub http_only: bool,
    pub same_site: String,
    /// true when the cookie had no explicit Domain (exact-host match only).
    pub host_only: bool,
    /// Epoch millis; None = session cookie.
    pub expires: Option<i64>,
}

#[derive(Default)]
pub struct CookieJar {
    pub cookies: Vec<Cookie>,
}

static JAR: OnceLock<Mutex<CookieJar>> = OnceLock::new();
static ENABLED: AtomicBool = AtomicBool::new(true);

pub fn jar() -> &'static Mutex<CookieJar> {
    JAR.get_or_init(|| Mutex::new(CookieJar::default()))
}
pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}
pub fn set_enabled(v: bool) {
    ENABLED.store(v, Ordering::Relaxed);
}

/// Build the `Cookie:` header value for a request to `url`, or None.
pub fn cookie_header_for(url: &Url, now_ms: i64) -> Option<String> {
    let j = jar().lock().ok()?;
    j.cookie_header(url, now_ms)
}

/// Record every `Set-Cookie` value from a response at `url`.
pub fn store(url: &Url, set_cookies: &[String], now_ms: i64) {
    if let Ok(mut j) = jar().lock() {
        j.store_from_response(url, set_cookies, now_ms);
    }
}

impl CookieJar {
    /// The unexpired cookies a request to `url` would carry, longest path first
    /// (RFC 6265 §5.4 order).
    pub fn matching(&self, url: &Url, now_ms: i64) -> Vec<&Cookie> {
        let Some(host) = url.host_str().map(|h| h.to_ascii_lowercase()) else {
            return Vec::new();
        };
        let is_secure = url.scheme() == "https";
        let req_path = {
            let p = url.path();
            if p.is_empty() {
                "/"
            } else {
                p
            }
        };
        let mut matched: Vec<&Cookie> = self
            .cookies
            .iter()
            .filter(|c| {
                if let Some(exp) = c.expires {
                    if exp <= now_ms {
                        return false;
                    }
                }
                if c.secure && !is_secure {
                    return false;
                }
                domain_match(&host, &c.domain, c.host_only) && path_match(req_path, &c.path)
            })
            .collect();
        matched.sort_by(|a, b| b.path.len().cmp(&a.path.len()));
        matched
    }

    pub fn cookie_header(&self, url: &Url, now_ms: i64) -> Option<String> {
        let matched = self.matching(url, now_ms);
        if matched.is_empty() {
            return None;
        }
        Some(
            matched
                .iter()
                .map(|c| format!("{}={}", c.name, c.value))
                .collect::<Vec<_>>()
                .join("; "),
        )
    }

    pub fn store_from_response(&mut self, url: &Url, set_cookies: &[String], now_ms: i64) {
        for raw in set_cookies {
            if let Some(c) = parse_set_cookie(url, raw, now_ms) {
                // Replace any existing cookie with the same identity tuple.
                self.cookies
                    .retain(|e| !(e.name == c.name && e.domain == c.domain && e.path == c.path));
                let expired = c.expires.map(|e| e <= now_ms).unwrap_or(false);
                if !expired {
                    self.cookies.push(c);
                }
            }
        }
    }
}

/// RFC 6265 §5.1.3 domain matching.
fn domain_match(host: &str, cookie_domain: &str, host_only: bool) -> bool {
    if host_only {
        host == cookie_domain
    } else {
        host == cookie_domain || host.ends_with(&format!(".{cookie_domain}"))
    }
}

/// RFC 6265 §5.1.4 path matching.
fn path_match(req_path: &str, cookie_path: &str) -> bool {
    if req_path == cookie_path {
        return true;
    }
    if req_path.starts_with(cookie_path) {
        return cookie_path.ends_with('/')
            || req_path.as_bytes().get(cookie_path.len()) == Some(&b'/');
    }
    false
}

/// RFC 6265 §5.1.4 default path (the directory of the request path).
fn default_path(url: &Url) -> String {
    let p = url.path();
    if !p.starts_with('/') {
        return "/".into();
    }
    match p.rfind('/') {
        Some(0) | None => "/".into(),
        Some(i) => p[..i].to_string(),
    }
}

pub fn parse_set_cookie(url: &Url, raw: &str, now_ms: i64) -> Option<Cookie> {
    let mut parts = raw.split(';');
    let nv = parts.next()?.trim();
    let eq = nv.find('=')?;
    let name = nv[..eq].trim().to_string();
    let value = nv[eq + 1..].trim().to_string();
    if name.is_empty() {
        return None;
    }

    let host = url.host_str()?.to_ascii_lowercase();
    let mut domain = host.clone();
    let mut host_only = true;
    let mut path = default_path(url);
    let mut secure = false;
    let mut http_only = false;
    let mut same_site = String::new();
    let mut expires: Option<i64> = None;
    let mut max_age: Option<i64> = None;

    for attr in parts {
        let attr = attr.trim();
        let (k, v) = match attr.find('=') {
            Some(i) => (
                attr[..i].trim().to_ascii_lowercase(),
                attr[i + 1..].trim().to_string(),
            ),
            None => (attr.to_ascii_lowercase(), String::new()),
        };
        match k.as_str() {
            "domain" => {
                let d = v.trim_start_matches('.').to_ascii_lowercase();
                // Only honour a Domain the request host actually belongs to.
                if !d.is_empty() && (host == d || host.ends_with(&format!(".{d}"))) {
                    domain = d;
                    host_only = false;
                }
            }
            "path" => {
                if v.starts_with('/') {
                    path = v;
                }
            }
            "secure" => secure = true,
            "httponly" => http_only = true,
            "samesite" => same_site = v,
            "max-age" => max_age = v.parse::<i64>().ok(),
            "expires" => expires = parse_http_date(&v),
            _ => {}
        }
    }

    let final_expires = match max_age {
        Some(ma) => Some(now_ms + ma * 1000),
        None => expires,
    };

    Some(Cookie {
        domain,
        path,
        name,
        value,
        secure,
        http_only,
        same_site,
        host_only,
        expires: final_expires,
    })
}

fn month_num(m: &str) -> Option<i64> {
    Some(match &m.to_ascii_lowercase()[..m.len().min(3)] {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return None,
    })
}

/// Days since the Unix epoch for a civil (proleptic Gregorian) date.
/// Howard Hinnant's algorithm.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = (if y >= 0 { y } else { y - 399 }) / 400;
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// Parse the common `Wdy, DD Mon YYYY HH:MM:SS GMT` cookie date → epoch millis.
/// Returns None on anything it doesn't recognise (treated as a session cookie).
fn parse_http_date(s: &str) -> Option<i64> {
    let after_comma = s.split_once(',').map(|(_, r)| r.trim()).unwrap_or(s.trim());
    let mut it = after_comma.split_whitespace();
    let day: i64 = it.next()?.parse().ok()?;
    let mon = month_num(it.next()?)?;
    let year: i64 = it.next()?.parse().ok()?;
    let time = it.next()?;
    let mut t = time.split(':');
    let h: i64 = t.next()?.parse().ok()?;
    let mi: i64 = t.next()?.parse().ok()?;
    let se: i64 = t.next().unwrap_or("0").parse().ok()?;
    let days = days_from_civil(year, mon, day);
    Some((days * 86400 + h * 3600 + mi * 60 + se) * 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn http_date_parses_rfc1123() {
        // Sun, 06 Nov 1994 08:49:37 GMT = 784111777 s.
        assert_eq!(
            parse_http_date("Sun, 06 Nov 1994 08:49:37 GMT"),
            Some(784111777_000)
        );
    }

    #[test]
    fn domain_and_path_matching() {
        assert!(domain_match("api.example.com", "example.com", false));
        assert!(!domain_match("api.example.com", "example.com", true));
        assert!(domain_match("example.com", "example.com", true));
        assert!(!domain_match("evilexample.com", "example.com", false));
        assert!(path_match("/a/b", "/a"));
        assert!(path_match("/a", "/a"));
        assert!(!path_match("/ab", "/a"));
        assert!(path_match("/a/b", "/a/"));
    }

    #[test]
    fn matching_lists_cookies_for_a_url_longest_path_first() {
        let mut jar = CookieJar::default();
        jar.store_from_response(
            &u("https://api.example.com/v1/users"),
            &[
                "root=1; Path=/".to_string(),
                "deep=2; Path=/v1".to_string(),
                "wide=3; Domain=example.com; Path=/".to_string(),
                "sec=4; Path=/; Secure".to_string(),
            ],
            0,
        );
        let names = |url: &str| -> Vec<String> {
            jar.matching(&u(url), 0).iter().map(|c| c.name.clone()).collect()
        };
        assert_eq!(names("https://api.example.com/v1/x"), vec!["deep", "root", "wide", "sec"]);
        // Secure cookies stay off plain http; host-only ones off other subdomains.
        assert_eq!(names("http://api.example.com/"), vec!["root", "wide"]);
        assert_eq!(names("https://www.example.com/"), vec!["wide"]);
        // A URL without a host matches nothing (no panic).
        assert!(jar.matching(&u("data:text/plain,hi"), 0).is_empty());
    }

    #[test]
    fn capture_then_send_roundtrip() {
        let mut jar = CookieJar::default();
        jar.store_from_response(
            &u("https://example.com/login"),
            &["session=abc; Path=/; HttpOnly".to_string()],
            0,
        );
        // Sent back to a matching path.
        assert_eq!(
            jar.cookie_header(&u("https://example.com/home"), 0).as_deref(),
            Some("session=abc")
        );
        // Not sent to a different host.
        assert!(jar.cookie_header(&u("https://other.com/"), 0).is_none());
    }

    #[test]
    fn secure_cookie_not_sent_over_http() {
        let mut jar = CookieJar::default();
        jar.store_from_response(
            &u("https://example.com/"),
            &["s=1; Secure".to_string()],
            0,
        );
        assert!(jar.cookie_header(&u("http://example.com/"), 0).is_none());
        assert_eq!(
            jar.cookie_header(&u("https://example.com/"), 0).as_deref(),
            Some("s=1")
        );
    }

    #[test]
    fn expired_and_maxage() {
        let mut jar = CookieJar::default();
        // Max-Age 0 deletes / never stores.
        jar.store_from_response(&u("https://example.com/"), &["a=1; Max-Age=0".to_string()], 1000);
        assert!(jar.cookie_header(&u("https://example.com/"), 1000).is_none());
        // Future max-age sends; past-expiry filtered at read time.
        jar.store_from_response(&u("https://example.com/"), &["b=2; Max-Age=100".to_string()], 1000);
        assert_eq!(
            jar.cookie_header(&u("https://example.com/"), 1000).as_deref(),
            Some("b=2")
        );
        assert!(jar.cookie_header(&u("https://example.com/"), 9_999_999).is_none());
    }

    #[test]
    fn host_only_vs_domain_cookie() {
        let mut jar = CookieJar::default();
        jar.store_from_response(
            &u("https://api.example.com/"),
            &["d=1; Domain=example.com".to_string()],
            0,
        );
        // Domain cookie reaches a sibling subdomain.
        assert_eq!(
            jar.cookie_header(&u("https://www.example.com/"), 0).as_deref(),
            Some("d=1")
        );
    }
}
