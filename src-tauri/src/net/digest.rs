//! HTTP Digest access authentication (RFC 2617 + RFC 7616).
//!
//! MD5 is the default (and still most common) digest algorithm, but `ring`
//! deliberately omits MD5 and we avoid pulling a new crate (the corporate proxy
//! blocks some .crate downloads). So MD5 is implemented inline here and
//! unit-tested against the RFC 1321 vectors; the SHA-256 variant (RFC 7616)
//! reuses the `sha2` crate that's already a dependency.

use crate::model::{Auth, KeyValue};
use url::Url;

// ----------------------------- MD5 (RFC 1321) -----------------------------

/// Compute the MD5 digest of `input`. Dependency-free; verified against the
/// RFC 1321 test vectors in the unit tests below.
pub fn md5(input: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613,
        0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193,
        0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d,
        0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122,
        0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
        0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244,
        0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
        0xeb86d391,
    ];

    let (mut a0, mut b0, mut c0, mut d0): (u32, u32, u32, u32) =
        (0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476);

    let mut msg = input.to_vec();
    let bit_len = (input.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_le_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut m = [0u32; 16];
        for (i, word) in m.iter_mut().enumerate() {
            *word = u32::from_le_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i {
                0..=15 => ((b & c) | (!b & d), i),
                16..=31 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                32..=47 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let f = f
                .wrapping_add(a)
                .wrapping_add(K[i])
                .wrapping_add(m[g]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(f.rotate_left(S[i]));
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }

    let mut out = [0u8; 16];
    out[0..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..16].copy_from_slice(&d0.to_le_bytes());
    out
}

fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

/// H(data) — MD5 or SHA-256 hex, per the negotiated algorithm.
fn h(use_sha: bool, data: &[u8]) -> String {
    if use_sha {
        use sha2::{Digest, Sha256};
        let mut hasher = Sha256::new();
        hasher.update(data);
        hex(&hasher.finalize())
    } else {
        hex(&md5(data))
    }
}

// --------------------------- Challenge parsing ----------------------------

struct Challenge {
    realm: String,
    nonce: String,
    qop: Option<String>,
    opaque: Option<String>,
    algorithm: String,
}

/// Parse `key=value, key="value", …` respecting quotes (qop can be
/// `"auth,auth-int"`, so a naive comma split is wrong).
fn parse_params(s: &str) -> Vec<(String, String)> {
    let bytes = s.as_bytes();
    let n = bytes.len();
    let mut out = Vec::new();
    let mut i = 0;
    while i < n {
        while i < n && (bytes[i] == b' ' || bytes[i] == b',' || bytes[i] == b'\t') {
            i += 1;
        }
        let key_start = i;
        while i < n && bytes[i] != b'=' && bytes[i] != b',' {
            i += 1;
        }
        if i >= n || bytes[i] != b'=' {
            continue;
        }
        let key = s[key_start..i].trim().to_string();
        i += 1; // skip '='
        let value;
        if i < n && bytes[i] == b'"' {
            i += 1;
            let vstart = i;
            while i < n && bytes[i] != b'"' {
                if bytes[i] == b'\\' && i + 1 < n {
                    i += 1;
                }
                i += 1;
            }
            value = s[vstart..i].to_string();
            if i < n {
                i += 1; // closing quote
            }
        } else {
            let vstart = i;
            while i < n && bytes[i] != b',' {
                i += 1;
            }
            value = s[vstart..i].trim().to_string();
        }
        if !key.is_empty() {
            out.push((key, value));
        }
    }
    out
}

fn parse_challenge(headers: &[KeyValue]) -> Option<Challenge> {
    let val = headers
        .iter()
        .find(|hh| {
            hh.key.eq_ignore_ascii_case("www-authenticate")
                && hh.value.trim_start().to_ascii_lowercase().starts_with("digest")
        })
        .map(|hh| hh.value.clone())?;
    let rest = val.trim_start();
    let rest = &rest[rest.char_indices().nth(6).map(|(i, _)| i).unwrap_or(rest.len())..]; // after "Digest"
    let params = parse_params(rest);
    let get = |k: &str| {
        params
            .iter()
            .find(|(pk, _)| pk.eq_ignore_ascii_case(k))
            .map(|(_, v)| v.clone())
    };
    let nonce = get("nonce")?;
    let qop = get("qop").and_then(|q| {
        let opts: Vec<&str> = q.split(',').map(|s| s.trim()).collect();
        if opts.iter().any(|o| o.eq_ignore_ascii_case("auth")) {
            Some("auth".to_string())
        } else if opts.iter().any(|o| o.eq_ignore_ascii_case("auth-int")) {
            Some("auth-int".to_string())
        } else {
            None
        }
    });
    Some(Challenge {
        realm: get("realm").unwrap_or_default(),
        nonce,
        qop,
        opaque: get("opaque"),
        algorithm: get("algorithm").unwrap_or_else(|| "MD5".into()),
    })
}

// ----------------------------- Response build -----------------------------

#[allow(clippy::too_many_arguments)]
fn compute_response(
    use_sha: bool,
    sess: bool,
    username: &str,
    realm: &str,
    password: &str,
    nonce: &str,
    cnonce: &str,
    nc: &str,
    qop: Option<&str>,
    method: &str,
    uri: &str,
    body: &[u8],
) -> String {
    let mut ha1 = h(use_sha, format!("{username}:{realm}:{password}").as_bytes());
    if sess {
        ha1 = h(use_sha, format!("{ha1}:{nonce}:{cnonce}").as_bytes());
    }
    let ha2 = match qop {
        Some("auth-int") => {
            let body_hash = h(use_sha, body);
            h(use_sha, format!("{method}:{uri}:{body_hash}").as_bytes())
        }
        _ => h(use_sha, format!("{method}:{uri}").as_bytes()),
    };
    match qop {
        Some(q) => h(
            use_sha,
            format!("{ha1}:{nonce}:{nc}:{cnonce}:{q}:{ha2}").as_bytes(),
        ),
        None => h(use_sha, format!("{ha1}:{nonce}:{ha2}").as_bytes()),
    }
}

/// Given a 401 response's headers, build the `Authorization: Digest …` value to
/// retry with. Returns `None` if there's no usable Digest challenge or no
/// username is configured.
pub fn respond(
    auth: &Auth,
    method: &str,
    url: &Url,
    resp_headers: &[KeyValue],
    body: &[u8],
) -> Option<String> {
    if auth.username.is_empty() {
        return None;
    }
    let chal = parse_challenge(resp_headers)?;
    let algo = chal.algorithm.to_ascii_uppercase();
    let use_sha = algo.starts_with("SHA-256");
    let sess = algo.ends_with("-SESS");

    let mut uri = url.path().to_string();
    if let Some(q) = url.query() {
        uri.push('?');
        uri.push_str(q);
    }
    if uri.is_empty() {
        uri.push('/');
    }

    let cnonce = uuid::Uuid::new_v4().simple().to_string();
    let nc = "00000001";

    let response = compute_response(
        use_sha,
        sess,
        &auth.username,
        &chal.realm,
        &auth.password,
        &chal.nonce,
        &cnonce,
        nc,
        chal.qop.as_deref(),
        method,
        &uri,
        body,
    );

    let mut hv = format!(
        "Digest username=\"{}\", realm=\"{}\", nonce=\"{}\", uri=\"{}\", algorithm={}, response=\"{}\"",
        auth.username, chal.realm, chal.nonce, uri, chal.algorithm, response
    );
    if let Some(q) = &chal.qop {
        hv.push_str(&format!(", qop={q}, nc={nc}, cnonce=\"{cnonce}\""));
    }
    if let Some(o) = &chal.opaque {
        hv.push_str(&format!(", opaque=\"{o}\""));
    }
    Some(hv)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn md5_rfc1321_vectors() {
        assert_eq!(hex(&md5(b"")), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(hex(&md5(b"a")), "0cc175b9c0f1b6a831c399e269772661");
        assert_eq!(hex(&md5(b"abc")), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(
            hex(&md5(b"message digest")),
            "f96b697d7cb7938d525a2f31aaf161d0"
        );
        assert_eq!(
            hex(&md5(b"The quick brown fox jumps over the lazy dog")),
            "9e107d9d372bb6826bd81d3542a419d6"
        );
        // 64-byte input exercises the padding into a second block.
        assert_eq!(
            hex(&md5(
                b"12345678901234567890123456789012345678901234567890123456789012345678901234567890"
            )),
            "57edf4a22be3c955ac49da2e2107b67a"
        );
    }

    #[test]
    fn digest_rfc2617_example() {
        // RFC 2617 §3.5 worked example.
        let resp = compute_response(
            false,
            false,
            "Mufasa",
            "testrealm@host.com",
            "Circle Of Life",
            "dcd98b7102dd2f0e8b11d0f600bfb0c093",
            "0a4f113b",
            "00000001",
            Some("auth"),
            "GET",
            "/dir/index.html",
            b"",
        );
        assert_eq!(resp, "6629fae49393a05397450978507c4ef1");
    }

    #[test]
    fn parse_params_respects_quoted_commas() {
        let p = parse_params(
            r#"realm="testrealm@host.com", qop="auth,auth-int", nonce="abc", algorithm=MD5"#,
        );
        let get = |k: &str| p.iter().find(|(pk, _)| pk == k).map(|(_, v)| v.as_str());
        assert_eq!(get("realm"), Some("testrealm@host.com"));
        assert_eq!(get("qop"), Some("auth,auth-int"));
        assert_eq!(get("nonce"), Some("abc"));
        assert_eq!(get("algorithm"), Some("MD5"));
    }
}
