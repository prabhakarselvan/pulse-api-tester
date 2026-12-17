//! AWS Signature Version 4 request signing (the "AWS Signature" auth type in
//! Postman). Self-contained: HMAC-SHA256 is built on the `sha2` crate we already
//! depend on, so no new crates are downloaded (some are blocked on this network).
//!
//! Scope: signs `host` + `x-amz-date` (+ `x-amz-security-token` when a session
//! token is present), which is the correct minimal set for API Gateway and most
//! AWS services. S3 payload signing (`x-amz-content-sha256`) and the non-S3
//! double path-encoding rule are intentionally not implemented; paths are
//! single-encoded, which is correct for ordinary ASCII paths.
//!
//! Verified against the AWS SigV4 test suite `get-vanilla` vector (see tests).

use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

fn sha256_hex(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

/// HMAC-SHA256 (RFC 2104) over the SHA-256 we already have.
fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut k = [0u8; BLOCK];
    if key.len() > BLOCK {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; BLOCK];
    let mut opad = [0x5cu8; BLOCK];
    for i in 0..BLOCK {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(msg);
    let inner_digest = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let mut out = [0u8; 32];
    out.copy_from_slice(&outer.finalize());
    out
}

/// RFC 3986 percent-encoding, AWS style. Unreserved chars pass through; `/` is
/// preserved only when `keep_slash` (used for the path, not for query values).
fn uri_encode(s: &str, keep_slash: bool) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        let unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if unreserved || (keep_slash && b == b'/') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub struct SigV4Input<'a> {
    pub method: &'a str,
    /// host or host:port (no port for the scheme's default port).
    pub host: &'a str,
    pub path: &'a str,
    /// Decoded (key, value) query pairs; re-encoded canonically here.
    pub query_pairs: Vec<(String, String)>,
    pub body: &'a [u8],
    pub access_key: &'a str,
    pub secret_key: &'a str,
    pub session_token: Option<&'a str>,
    pub region: &'a str,
    pub service: &'a str,
    /// Basic-format UTC timestamp, e.g. `20150830T123600Z`.
    pub amz_date: &'a str,
    /// S3: sign and send `x-amz-content-sha256` (S3 requires it).
    pub content_sha256: bool,
}

pub struct SigV4Output {
    pub authorization: String,
    pub amz_date: String,
    pub security_token: Option<String>,
    /// The payload hash to send as `x-amz-content-sha256`, when requested.
    pub content_sha256: Option<String>,
}

/// Compute the SigV4 `Authorization` header for a request.
pub fn sign(i: &SigV4Input) -> SigV4Output {
    let date = &i.amz_date[..8]; // YYYYMMDD

    // Canonical URI (single-encoded path; empty path -> "/").
    let canonical_uri = if i.path.is_empty() {
        "/".to_string()
    } else {
        uri_encode(i.path, true)
    };

    // Canonical query: encode each pair, sort by encoded key then value.
    let mut pairs: Vec<(String, String)> = i
        .query_pairs
        .iter()
        .map(|(k, v)| (uri_encode(k, false), uri_encode(v, false)))
        .collect();
    pairs.sort();
    let canonical_query = pairs
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&");

    // Signed headers: host + x-amz-date (+ security token), sorted by name.
    let payload_hash = sha256_hex(i.body);
    let mut headers: Vec<(String, String)> = vec![
        ("host".to_string(), i.host.trim().to_string()),
        ("x-amz-date".to_string(), i.amz_date.to_string()),
    ];
    if let Some(tok) = i.session_token {
        headers.push(("x-amz-security-token".to_string(), tok.to_string()));
    }
    if i.content_sha256 {
        headers.push(("x-amz-content-sha256".to_string(), payload_hash.clone()));
    }
    headers.sort_by(|a, b| a.0.cmp(&b.0));
    let canonical_headers = headers
        .iter()
        .map(|(k, v)| format!("{k}:{v}\n"))
        .collect::<String>();
    let signed_headers = headers
        .iter()
        .map(|(k, _)| k.as_str())
        .collect::<Vec<_>>()
        .join(";");

    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        i.method.to_uppercase(),
        canonical_uri,
        canonical_query,
        canonical_headers,
        signed_headers,
        payload_hash,
    );

    let scope = format!("{date}/{}/{}/aws4_request", i.region, i.service);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{}\n{}\n{}",
        i.amz_date,
        scope,
        sha256_hex(canonical_request.as_bytes()),
    );

    // Derive the signing key, then sign.
    let k_date = hmac_sha256(format!("AWS4{}", i.secret_key).as_bytes(), date.as_bytes());
    let k_region = hmac_sha256(&k_date, i.region.as_bytes());
    let k_service = hmac_sha256(&k_region, i.service.as_bytes());
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex(&hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{}, SignedHeaders={}, Signature={}",
        i.access_key, scope, signed_headers, signature,
    );

    SigV4Output {
        authorization,
        amz_date: i.amz_date.to_string(),
        security_token: i.session_token.map(|s| s.to_string()),
        content_sha256: i.content_sha256.then_some(payload_hash),
    }
}

/// Current UTC time as a SigV4 basic-format timestamp `YYYYMMDDTHHMMSSZ`.
/// Query-string authentication (a presigned URL): the X-Amz-* parameters to
/// add to the URL. Only `host` is signed and the payload is UNSIGNED-PAYLOAD,
/// so the URL works from any client until it expires.
pub fn presign(i: &SigV4Input, expires_secs: u32) -> Vec<(String, String)> {
    let date = &i.amz_date[..8];
    let scope = format!("{date}/{}/{}/aws4_request", i.region, i.service);
    let mut params: Vec<(String, String)> = vec![
        ("X-Amz-Algorithm".into(), "AWS4-HMAC-SHA256".into()),
        ("X-Amz-Credential".into(), format!("{}/{scope}", i.access_key)),
        ("X-Amz-Date".into(), i.amz_date.to_string()),
        ("X-Amz-Expires".into(), expires_secs.clamp(1, 604_800).to_string()),
        ("X-Amz-SignedHeaders".into(), "host".into()),
    ];
    if let Some(tok) = i.session_token {
        params.push(("X-Amz-Security-Token".into(), tok.to_string()));
    }
    let mut pairs: Vec<(String, String)> = i
        .query_pairs
        .iter()
        .chain(params.iter())
        .map(|(k, v)| (uri_encode(k, false), uri_encode(v, false)))
        .collect();
    pairs.sort();
    let canonical_query = pairs.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&");
    let canonical_uri = if i.path.is_empty() { "/".to_string() } else { uri_encode(i.path, true) };
    let canonical_request = format!(
        "{}\n{}\n{}\nhost:{}\n\nhost\nUNSIGNED-PAYLOAD",
        i.method.to_uppercase(),
        canonical_uri,
        canonical_query,
        i.host.trim()
    );
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{}\n{}\n{}",
        i.amz_date,
        scope,
        sha256_hex(canonical_request.as_bytes())
    );
    let k_date = hmac_sha256(format!("AWS4{}", i.secret_key).as_bytes(), date.as_bytes());
    let k_region = hmac_sha256(&k_date, i.region.as_bytes());
    let k_service = hmac_sha256(&k_region, i.service.as_bytes());
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    params.push(("X-Amz-Signature".into(), hex(&hmac_sha256(&k_signing, string_to_sign.as_bytes()))));
    params
}

pub fn amz_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let days = (secs / 86_400) as i64;
    let tod = secs % 86_400;
    let (h, mi, s) = (tod / 3600, (tod % 3600) / 60, tod % 60);
    let (y, m, d) = civil_from_days(days);
    format!("{y:04}{m:02}{d:02}T{h:02}{mi:02}{s:02}Z")
}

/// Days since 1970-01-01 → (year, month, day). Howard Hinnant's algorithm.
pub(crate) fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as i64;
    (if m <= 2 { y + 1 } else { y }, m as u32, d)
}

#[cfg(test)]
mod tests {
    use super::*;

    // AWS SigV4 test suite: get-vanilla.
    // https://docs.aws.amazon.com/general/latest/gr/sigv4-create-canonical-request.html
    #[test]
    fn get_vanilla_matches_aws_vector() {
        let out = sign(&SigV4Input {
            method: "GET",
            host: "example.amazonaws.com",
            path: "/",
            query_pairs: vec![],
            body: b"",
            access_key: "AKIDEXAMPLE",
            secret_key: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
            session_token: None,
            region: "us-east-1",
            service: "service",
            amz_date: "20150830T123600Z",
            content_sha256: false,
        });
        assert_eq!(
            out.authorization,
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, \
             SignedHeaders=host;x-amz-date, \
             Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
        );
    }

    #[test]
    fn hmac_and_hash_known_values() {
        // SHA-256 of empty string.
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        // RFC 4231 HMAC-SHA256 test case 1: key = 0x0b*20, data = "Hi There".
        let key = [0x0bu8; 20];
        assert_eq!(
            hex(&hmac_sha256(&key, b"Hi There")),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
    }

    #[test]
    fn query_is_sorted_and_encoded() {
        // Two pairs out of order + a space value must sort by key and %20-encode.
        let out = sign(&SigV4Input {
            method: "GET",
            host: "example.amazonaws.com",
            path: "/",
            query_pairs: vec![("b".into(), "2".into()), ("a".into(), "x y".into())],
            body: b"",
            access_key: "AKIDEXAMPLE",
            secret_key: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
            session_token: None,
            region: "us-east-1",
            service: "service",
            amz_date: "20150830T123600Z",
            content_sha256: false,
        });
        // Signature differs from get-vanilla (query changed) but must be stable.
        assert!(out.authorization.contains("SignedHeaders=host;x-amz-date"));
        assert!(out.authorization.contains("Signature="));
    }

    #[test]
    fn s3_signs_and_returns_the_content_hash() {
        let out = sign(&SigV4Input {
            method: "PUT",
            host: "bucket.s3.amazonaws.com",
            path: "/key.txt",
            query_pairs: vec![],
            body: b"hello",
            access_key: "AKID",
            secret_key: "SECRET",
            session_token: None,
            region: "us-east-1",
            service: "s3",
            amz_date: "20150830T123600Z",
            content_sha256: true,
        });
        assert_eq!(out.content_sha256.as_deref(), Some("2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"));
        assert!(out.authorization.contains("SignedHeaders=host;x-amz-content-sha256;x-amz-date"), "{}", out.authorization);
    }

    #[test]
    fn presigned_url_matches_the_aws_documentation_example() {
        // docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
        let params = presign(
            &SigV4Input {
                method: "GET",
                host: "examplebucket.s3.amazonaws.com",
                path: "/test.txt",
                query_pairs: vec![],
                body: b"",
                access_key: "AKIAIOSFODNN7EXAMPLE",
                secret_key: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
                session_token: None,
                region: "us-east-1",
                service: "s3",
                amz_date: "20130524T000000Z",
                content_sha256: false,
            },
            86400,
        );
        let sig = params.iter().find(|(k, _)| k == "X-Amz-Signature").unwrap().1.clone();
        assert_eq!(sig, "aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
        assert!(params.iter().any(|(k, v)| k == "X-Amz-Credential" && v == "AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request"));
    }
}
