//! Request signing for JWT Bearer, Atlassian ASAP, OAuth 1.0a (RFC 5849),
//! Hawk and Akamai EdgeGrid. Signatures are computed here, next to SigV4, over
//! exactly the URL/method/body that is sent.

use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use ring::rand::{SecureRandom, SystemRandom};
use ring::{digest, hmac, signature};
use serde_json::{json, Map, Value};
use url::Url;

use crate::model::{AsapAuth, EdgeGridAuth, HawkAuth, JwtAuth, OAuth1Auth};

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;
const B64URL: base64::engine::GeneralPurpose = base64::engine::general_purpose::URL_SAFE_NO_PAD;

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Random letters and digits (nonces).
fn nonce(len: usize) -> String {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let mut buf = vec![0u8; len];
    let _ = SystemRandom::new().fill(&mut buf);
    buf.iter().map(|b| CHARS[(*b as usize) % CHARS.len()] as char).collect()
}

// --- keys and algorithms ---------------------------------------------------

enum Alg {
    Hmac(hmac::Algorithm),
    Rsa(&'static dyn signature::RsaEncoding),
    Ecdsa(&'static signature::EcdsaSigningAlgorithm),
    Ed25519,
}

fn alg(name: &str) -> Result<Alg> {
    Ok(match name {
        "HS256" => Alg::Hmac(hmac::HMAC_SHA256),
        "HS384" => Alg::Hmac(hmac::HMAC_SHA384),
        "HS512" => Alg::Hmac(hmac::HMAC_SHA512),
        "RS256" => Alg::Rsa(&signature::RSA_PKCS1_SHA256),
        "RS384" => Alg::Rsa(&signature::RSA_PKCS1_SHA384),
        "RS512" => Alg::Rsa(&signature::RSA_PKCS1_SHA512),
        "PS256" => Alg::Rsa(&signature::RSA_PSS_SHA256),
        "PS384" => Alg::Rsa(&signature::RSA_PSS_SHA384),
        "PS512" => Alg::Rsa(&signature::RSA_PSS_SHA512),
        "ES256" => Alg::Ecdsa(&signature::ECDSA_P256_SHA256_FIXED_SIGNING),
        "ES384" => Alg::Ecdsa(&signature::ECDSA_P384_SHA384_FIXED_SIGNING),
        "EdDSA" => Alg::Ed25519,
        other => bail!("Unsupported signing algorithm {other:?}"),
    })
}

/// The first PEM block of a private key: (label, DER).
fn private_key_der(pem: &str) -> Result<(String, Vec<u8>)> {
    crate::net::tls::pem_blocks(pem)
        .into_iter()
        .find(|(label, _)| label.ends_with("PRIVATE KEY"))
        .ok_or_else(|| anyhow!("Paste a PEM private key (-----BEGIN PRIVATE KEY----- …)."))
}

const PKCS8_HINT: &str = "Convert it to PKCS#8 with: openssl pkcs8 -topk8 -nocrypt -in key.pem";

/// Sign `msg` with `alg_name`. `key` is the secret (HMAC) or PEM text.
pub fn sign_bytes(alg_name: &str, key: &[u8], msg: &[u8]) -> Result<Vec<u8>> {
    let rng = SystemRandom::new();
    match alg(alg_name)? {
        Alg::Hmac(a) => Ok(hmac::sign(&hmac::Key::new(a, key), msg).as_ref().to_vec()),
        Alg::Rsa(enc) => {
            let (label, der) = private_key_der(std::str::from_utf8(key).unwrap_or(""))?;
            let kp = if label == "RSA PRIVATE KEY" {
                signature::RsaKeyPair::from_der(&der)
            } else {
                signature::RsaKeyPair::from_pkcs8(&der)
            }
            .map_err(|e| anyhow!("That isn't a usable RSA private key ({e}). {PKCS8_HINT}"))?;
            let mut sig = vec![0u8; kp.public().modulus_len()];
            kp.sign(enc, &rng, msg, &mut sig).map_err(|_| anyhow!("RSA signing failed"))?;
            Ok(sig)
        }
        Alg::Ecdsa(a) => {
            let (label, der) = private_key_der(std::str::from_utf8(key).unwrap_or(""))?;
            if label != "PRIVATE KEY" {
                bail!("EC keys must be PKCS#8 (BEGIN PRIVATE KEY). {PKCS8_HINT}");
            }
            let kp = signature::EcdsaKeyPair::from_pkcs8(a, &der, &rng)
                .map_err(|e| anyhow!("That isn't a usable EC private key for {alg_name} ({e})."))?;
            Ok(kp.sign(&rng, msg).map_err(|_| anyhow!("ECDSA signing failed"))?.as_ref().to_vec())
        }
        Alg::Ed25519 => {
            let (_, der) = private_key_der(std::str::from_utf8(key).unwrap_or(""))?;
            let kp = signature::Ed25519KeyPair::from_pkcs8_maybe_unchecked(&der)
                .map_err(|e| anyhow!("That isn't a usable Ed25519 private key ({e})."))?;
            Ok(kp.sign(msg).as_ref().to_vec())
        }
    }
}

/// A compact JWS: base64url(header).base64url(claims).base64url(signature).
pub fn jwt(alg_name: &str, key: &[u8], extra_header: &Map<String, Value>, claims: &Value) -> Result<String> {
    let mut header = Map::new();
    for (k, v) in extra_header {
        header.insert(k.clone(), v.clone());
    }
    header.insert("alg".into(), json!(alg_name));
    header.entry("typ").or_insert(json!("JWT"));
    let input = format!(
        "{}.{}",
        B64URL.encode(serde_json::to_vec(&Value::Object(header))?),
        B64URL.encode(serde_json::to_vec(claims)?)
    );
    let sig = sign_bytes(alg_name, key, input.as_bytes())?;
    Ok(format!("{input}.{}", B64URL.encode(sig)))
}

fn json_object(text: &str, what: &str) -> Result<Map<String, Value>> {
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_str::<Value>(text).with_context(|| format!("{what} isn't valid JSON"))? {
        Value::Object(m) => Ok(m),
        _ => bail!("{what} must be a JSON object"),
    }
}

/// JWT Bearer: the token for this send.
pub fn jwt_bearer(j: &JwtAuth) -> Result<String> {
    let alg_name = if j.algorithm.trim().is_empty() { "HS256" } else { j.algorithm.trim() };
    let claims = Value::Object(json_object(&j.payload, "The JWT payload")?);
    let header = json_object(&j.headers, "The JWT headers")?;
    let key: Vec<u8> = if alg_name.starts_with("HS") {
        if j.secret.is_empty() {
            bail!("Enter the JWT secret.");
        }
        if j.secret_base64 {
            let s = j.secret.trim();
            B64.decode(s)
                .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(s))
                .or_else(|_| B64URL.decode(s))
                .map_err(|_| anyhow!("The JWT secret isn't valid base64."))?
        } else {
            j.secret.as_bytes().to_vec()
        }
    } else {
        j.secret.as_bytes().to_vec()
    };
    jwt(alg_name, &key, &header, &claims)
}

/// Atlassian ASAP: a short-lived JWT with the standard claims.
pub fn asap_token(a: &AsapAuth) -> Result<String> {
    if a.issuer.trim().is_empty() || a.audience.trim().is_empty() || a.key_id.trim().is_empty() {
        bail!("ASAP needs an issuer, an audience and a key ID.");
    }
    let alg_name = if a.algorithm.trim().is_empty() { "RS256" } else { a.algorithm.trim() };
    let now = now_secs();
    let ttl = if a.expiry_secs == 0 { 3600 } else { a.expiry_secs.min(3600) } as i64;
    let audiences: Vec<&str> = a.audience.split(',').map(str::trim).filter(|s| !s.is_empty()).collect();
    let mut claims = json_object(&a.claims, "The additional ASAP claims")?;
    claims.insert("iss".into(), json!(a.issuer.trim()));
    claims.insert("sub".into(), json!(if a.subject.trim().is_empty() { a.issuer.trim() } else { a.subject.trim() }));
    claims.insert("aud".into(), if audiences.len() == 1 { json!(audiences[0]) } else { json!(audiences) });
    claims.insert("iat".into(), json!(now));
    claims.insert("exp".into(), json!(now + ttl));
    claims.insert("jti".into(), json!(uuid::Uuid::new_v4().to_string()));
    let mut header = Map::new();
    header.insert("kid".into(), json!(a.key_id.trim()));
    jwt(alg_name, a.private_key.as_bytes(), &header, &Value::Object(claims))
}

// --- OAuth 1.0a --------------------------------------------------------------

/// RFC 3986 percent-encoding (unreserved: ALPHA DIGIT - . _ ~).
pub fn pct(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The oauth_* parameters (including oauth_signature) for this request.
/// `form` holds the decoded fields of an x-www-form-urlencoded body, which
/// RFC 5849 includes in the signature; other bodies can carry a body hash.
pub fn oauth1_params(o: &OAuth1Auth, method: &str, url: &Url, form: &[(String, String)], raw_body: &[u8], is_form: bool) -> Result<Vec<(String, String)>> {
    if o.consumer_key.trim().is_empty() {
        bail!("OAuth 1.0 needs a consumer key.");
    }
    let method_name = if o.signature_method.trim().is_empty() { "HMAC-SHA1" } else { o.signature_method.trim() };
    let mut oauth: Vec<(String, String)> = vec![
        ("oauth_consumer_key".into(), o.consumer_key.trim().into()),
        ("oauth_nonce".into(), nonce(32)),
        ("oauth_signature_method".into(), method_name.into()),
        ("oauth_timestamp".into(), now_secs().to_string()),
        ("oauth_version".into(), "1.0".into()),
    ];
    if !o.token.trim().is_empty() {
        oauth.push(("oauth_token".into(), o.token.trim().into()));
    }
    if !o.callback.trim().is_empty() {
        oauth.push(("oauth_callback".into(), o.callback.trim().into()));
    }
    if !o.verifier.trim().is_empty() {
        oauth.push(("oauth_verifier".into(), o.verifier.trim().into()));
    }
    if o.include_body_hash && !is_form {
        let d = if method_name.ends_with("SHA256") {
            digest::digest(&digest::SHA256, raw_body)
        } else if method_name.ends_with("SHA512") {
            digest::digest(&digest::SHA512, raw_body)
        } else {
            digest::digest(&digest::SHA1_FOR_LEGACY_USE_ONLY, raw_body)
        };
        oauth.push(("oauth_body_hash".into(), B64.encode(d.as_ref())));
    }

    // Signature base string: METHOD & base URI & normalized parameters.
    let mut base_uri = format!("{}://{}", url.scheme().to_lowercase(), url.host_str().unwrap_or("").to_lowercase());
    if let Some(p) = url.port() {
        base_uri.push_str(&format!(":{p}"));
    }
    base_uri.push_str(url.path());
    let mut params: Vec<(String, String)> = url.query_pairs().map(|(k, v)| (pct(&k), pct(&v))).collect();
    params.extend(oauth.iter().map(|(k, v)| (pct(k), pct(v))));
    if is_form {
        params.extend(form.iter().map(|(k, v)| (pct(k), pct(v))));
    }
    params.sort();
    let normalized = params.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&");
    let base = format!("{}&{}&{}", method.to_uppercase(), pct(&base_uri), pct(&normalized));
    let key = format!("{}&{}", pct(&o.consumer_secret), pct(&o.token_secret));
    let sig = match method_name {
        "HMAC-SHA1" => B64.encode(hmac::sign(&hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, key.as_bytes()), base.as_bytes()).as_ref()),
        "HMAC-SHA256" => B64.encode(hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key.as_bytes()), base.as_bytes()).as_ref()),
        "HMAC-SHA512" => B64.encode(hmac::sign(&hmac::Key::new(hmac::HMAC_SHA512, key.as_bytes()), base.as_bytes()).as_ref()),
        "RSA-SHA256" => B64.encode(sign_bytes("RS256", o.private_key.as_bytes(), base.as_bytes())?),
        "RSA-SHA512" => B64.encode(sign_bytes("RS512", o.private_key.as_bytes(), base.as_bytes())?),
        "PLAINTEXT" => key,
        other => bail!("Unsupported OAuth 1.0 signature method {other:?}"),
    };
    oauth.push(("oauth_signature".into(), sig));
    Ok(oauth)
}

/// `Authorization: OAuth realm="…", oauth_…="…"`.
pub fn oauth1_header(o: &OAuth1Auth, params: &[(String, String)]) -> String {
    let mut parts: Vec<String> = Vec::new();
    if !o.realm.trim().is_empty() {
        parts.push(format!("realm=\"{}\"", pct(o.realm.trim())));
    }
    parts.extend(params.iter().map(|(k, v)| format!("{}=\"{}\"", pct(k), pct(v))));
    format!("OAuth {}", parts.join(", "))
}

// --- Hawk ------------------------------------------------------------------

/// `Authorization: Hawk id="…", ts="…", nonce="…", [hash="…",] [ext="…",] mac="…"`.
pub fn hawk_header(h: &HawkAuth, method: &str, url: &Url, body: &[u8], content_type: Option<&str>) -> Result<String> {
    if h.id.trim().is_empty() || h.key.is_empty() {
        bail!("Hawk needs an ID and a key.");
    }
    let (hmac_alg, dig_alg) = match h.algorithm.trim() {
        "" | "sha256" => (hmac::HMAC_SHA256, &digest::SHA256),
        "sha1" => (hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, &digest::SHA1_FOR_LEGACY_USE_ONLY),
        other => bail!("Unsupported Hawk algorithm {other:?}"),
    };
    let ts = now_secs().to_string();
    let nonce = nonce(6);
    let mut resource = url.path().to_string();
    if let Some(q) = url.query() {
        resource.push('?');
        resource.push_str(q);
    }
    let host = url.host_str().unwrap_or("").to_lowercase();
    let port = url.port_or_known_default().unwrap_or(80);
    let hash = if h.include_payload_hash {
        let mime = content_type.unwrap_or("").split(';').next().unwrap_or("").trim().to_lowercase();
        let mut payload = format!("hawk.1.payload\n{mime}\n").into_bytes();
        payload.extend_from_slice(body);
        payload.push(b'\n');
        B64.encode(digest::digest(dig_alg, &payload).as_ref())
    } else {
        String::new()
    };
    let normalized = format!(
        "hawk.1.header\n{ts}\n{nonce}\n{}\n{resource}\n{host}\n{port}\n{hash}\n{}\n",
        method.to_uppercase(),
        h.ext.replace('\\', "\\\\").replace('\n', "\\n")
    );
    let mac = B64.encode(hmac::sign(&hmac::Key::new(hmac_alg, h.key.as_bytes()), normalized.as_bytes()).as_ref());
    let mut header = format!("Hawk id=\"{}\", ts=\"{ts}\", nonce=\"{nonce}\"", h.id.trim());
    if !hash.is_empty() {
        header.push_str(&format!(", hash=\"{hash}\""));
    }
    if !h.ext.is_empty() {
        header.push_str(&format!(", ext=\"{}\"", h.ext.replace('\\', "\\\\").replace('"', "\\\"")));
    }
    header.push_str(&format!(", mac=\"{mac}\""));
    Ok(header)
}

// --- Akamai EdgeGrid ---------------------------------------------------------

fn edgegrid_timestamp() -> String {
    let secs = now_secs();
    let (y, mo, d) = crate::net::sigv4::civil_from_days(secs.div_euclid(86_400));
    let rem = secs.rem_euclid(86_400);
    format!("{y:04}{mo:02}{d:02}T{:02}:{:02}:{:02}+0000", rem / 3600, (rem % 3600) / 60, rem % 60)
}

/// `Authorization: EG1-HMAC-SHA256 client_token=…;access_token=…;timestamp=…;nonce=…;signature=…`.
pub fn edgegrid_header(e: &EdgeGridAuth, method: &str, url: &Url, headers: &[(String, String)], body: &[u8]) -> Result<String> {
    if e.client_token.trim().is_empty() || e.client_secret.trim().is_empty() || e.access_token.trim().is_empty() {
        bail!("EdgeGrid needs a client token, client secret and access token.");
    }
    edgegrid_sign(e, method, url, headers, body, &edgegrid_timestamp(), &uuid::Uuid::new_v4().to_string())
}

fn edgegrid_sign(e: &EdgeGridAuth, method: &str, url: &Url, headers: &[(String, String)], body: &[u8], ts: &str, nonce: &str) -> Result<String> {
    let auth_base = format!(
        "EG1-HMAC-SHA256 client_token={};access_token={};timestamp={ts};nonce={nonce};",
        e.client_token.trim(),
        e.access_token.trim()
    );
    let signing_key = B64.encode(hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, e.client_secret.trim().as_bytes()), ts.as_bytes()).as_ref());
    let canon_headers = e
        .headers_to_sign
        .split(',')
        .map(|n| n.trim().to_lowercase())
        .filter(|n| !n.is_empty())
        .filter_map(|n| {
            headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(&n)).map(|(_, v)| {
                format!("{n}:{}", v.split_whitespace().collect::<Vec<_>>().join(" "))
            })
        })
        .collect::<Vec<_>>()
        .join("\t");
    let max = if e.max_body == 0 { 131_072 } else { e.max_body as usize };
    let content_hash = if method.eq_ignore_ascii_case("POST") && !body.is_empty() {
        B64.encode(digest::digest(&digest::SHA256, &body[..body.len().min(max)]).as_ref())
    } else {
        String::new()
    };
    let mut path = url.path().to_string();
    if let Some(q) = url.query() {
        path.push('?');
        path.push_str(q);
    }
    let data = [
        method.to_uppercase(),
        url.scheme().to_string(),
        url.host_str().unwrap_or("").to_string(),
        path,
        canon_headers,
        content_hash,
        auth_base.clone(),
    ]
    .join("\t");
    let sig = B64.encode(hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, signing_key.as_bytes()), data.as_bytes()).as_ref());
    Ok(format!("{auth_base}signature={sig}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hs256_jwt_matches_the_rfc7515_style_known_answer() {
        // jwt.io's default HS256 example (secret "your-256-bit-secret").
        let header = Map::new();
        let claims = json!({"sub": "1234567890", "name": "John Doe", "iat": 1516239022});
        let t = jwt("HS256", b"your-256-bit-secret", &header, &claims).unwrap();
        let parts: Vec<&str> = t.split('.').collect();
        assert_eq!(parts.len(), 3);
        // Re-verify the MAC independently.
        let mac = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, b"your-256-bit-secret"), format!("{}.{}", parts[0], parts[1]).as_bytes());
        assert_eq!(parts[2], B64URL.encode(mac.as_ref()));
        let h: Value = serde_json::from_slice(&B64URL.decode(parts[0]).unwrap()).unwrap();
        assert_eq!((h["alg"].as_str(), h["typ"].as_str()), (Some("HS256"), Some("JWT")));
    }

    #[test]
    fn jwt_bearer_validates_inputs() {
        let j = |payload: &str, secret: &str| JwtAuth { payload: payload.into(), secret: secret.into(), ..Default::default() };
        assert!(jwt_bearer(&j("{\"a\":1}", "s")).is_ok());
        assert!(jwt_bearer(&j("[1]", "s")).unwrap_err().to_string().contains("JSON object"));
        assert!(jwt_bearer(&j("{bad", "s")).unwrap_err().to_string().contains("valid JSON"));
        assert!(jwt_bearer(&j("{}", "")).unwrap_err().to_string().contains("secret"));
        let rs = JwtAuth { algorithm: "RS256".into(), secret: "not a key".into(), ..Default::default() };
        assert!(jwt_bearer(&rs).unwrap_err().to_string().contains("PEM private key"));
    }

    #[test]
    fn rfc5849_percent_encoding_and_hmac_sha1_signature() {
        // RFC 5849 §3.6 encoding examples.
        assert_eq!(pct("Ladies + Gentlemen"), "Ladies%20%2B%20Gentlemen");
        assert_eq!(pct("An encoded string!"), "An%20encoded%20string%21");
        assert_eq!(pct("Dogs, Cats & Mice"), "Dogs%2C%20Cats%20%26%20Mice");
        assert_eq!(pct("☃"), "%E2%98%83");
        // The signature verifies against an independently built base string.
        let o = OAuth1Auth { consumer_key: "ck".into(), consumer_secret: "cs".into(), token: "tk".into(), token_secret: "ts".into(), ..Default::default() };
        let url = Url::parse("https://api.example.com/r?b=2&a=1").unwrap();
        let p = oauth1_params(&o, "post", &url, &[("c".into(), "hi there".into())], b"c=hi+there", true).unwrap();
        let get = |k: &str| p.iter().find(|(n, _)| n == k).unwrap().1.clone();
        let mut norm = vec![
            ("a".to_string(), "1".to_string()),
            ("b".into(), "2".into()),
            ("c".into(), pct("hi there")),
            ("oauth_consumer_key".into(), "ck".into()),
            ("oauth_nonce".into(), get("oauth_nonce")),
            ("oauth_signature_method".into(), "HMAC-SHA1".into()),
            ("oauth_timestamp".into(), get("oauth_timestamp")),
            ("oauth_token".into(), "tk".into()),
            ("oauth_version".into(), "1.0".into()),
        ];
        norm.sort();
        let ps = norm.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&");
        let base = format!("POST&{}&{}", pct("https://api.example.com/r"), pct(&ps));
        let want = B64.encode(hmac::sign(&hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, b"cs&ts"), base.as_bytes()).as_ref());
        assert_eq!(get("oauth_signature"), want);
        assert!(oauth1_header(&OAuth1Auth { realm: "Photos".into(), ..o }, &p).starts_with("OAuth realm=\"Photos\", oauth_consumer_key=\"ck\""));
    }

    #[test]
    fn hawk_header_mac_is_reproducible() {
        let h = HawkAuth { id: "dh37fgj492je".into(), key: "werxhqb98rpaxn39848xrunpaw3489ruxnpa98w4rxn".into(), ext: "some-app-ext-data".into(), ..Default::default() };
        let url = Url::parse("http://example.com:8000/resource/1?b=1&a=2").unwrap();
        let hdr = hawk_header(&h, "GET", &url, b"", None).unwrap();
        let field = |k: &str| hdr.split(&format!("{k}=\"")).nth(1).unwrap().split('"').next().unwrap().to_string();
        let normalized = format!("hawk.1.header\n{}\n{}\nGET\n/resource/1?b=1&a=2\nexample.com\n8000\n\nsome-app-ext-data\n", field("ts"), field("nonce"));
        let mac = B64.encode(hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, h.key.as_bytes()), normalized.as_bytes()).as_ref());
        assert_eq!(field("mac"), mac);
        assert!(hdr.starts_with("Hawk id=\"dh37fgj492je\""));
    }

    #[test]
    fn edgegrid_signature_follows_the_documented_algorithm() {
        // Akamai's documented EG1-HMAC-SHA256 scheme, re-derived independently:
        // signing key = b64(HMAC(secret, timestamp)); signature = b64(HMAC(key,
        // method\tscheme\thost\tpath?query\theaders\tcontent-hash\tauth-base)).
        let e = EdgeGridAuth {
            client_token: "akab-client-token-xxx-xxxxxxxxxxxxxxxx".into(),
            client_secret: "SOMESECRETVALUE".into(),
            access_token: "akab-access-token-xxx-xxxxxxxxxxxxxxxx".into(),
            headers_to_sign: "X-Test1, x-test2".into(),
            max_body: 4,
        };
        let url = Url::parse("https://akaa-baseurl.luna.akamaiapis.net/api/v1?x=1").unwrap();
        let (ts, nonce) = ("20140321T19:34:21+0000", "nonce-xx-xxxx");
        let headers = vec![("x-test1".to_string(), "  a   b ".to_string()), ("Other".to_string(), "z".to_string())];
        let got = edgegrid_sign(&e, "post", &url, &headers, b"0123456789", ts, nonce).unwrap();
        let base = format!("EG1-HMAC-SHA256 client_token={};access_token={};timestamp={ts};nonce={nonce};", e.client_token, e.access_token);
        let key = B64.encode(hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, b"SOMESECRETVALUE"), ts.as_bytes()).as_ref());
        let content_hash = B64.encode(digest::digest(&digest::SHA256, b"0123").as_ref()); // max_body = 4
        let data = format!("POST\thttps\takaa-baseurl.luna.akamaiapis.net\t/api/v1?x=1\tx-test1:a b\t{content_hash}\t{base}");
        let want = B64.encode(hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key.as_bytes()), data.as_bytes()).as_ref());
        assert_eq!(got, format!("{base}signature={want}"));
        // GET bodies are never hashed.
        let get = edgegrid_sign(&e, "GET", &url, &[], b"body", ts, nonce).unwrap();
        let data_get = format!("GET\thttps\takaa-baseurl.luna.akamaiapis.net\t/api/v1?x=1\t\t\t{base}");
        let want_get = B64.encode(hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key.as_bytes()), data_get.as_bytes()).as_ref());
        assert!(get.ends_with(&want_get));
        assert!(edgegrid_header(&EdgeGridAuth::default(), "GET", &url, &[], b"").is_err());
    }
}
