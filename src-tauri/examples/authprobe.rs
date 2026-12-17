//! Live auth probe for the networking core (no UI). Verifies Digest 401-retry
//! and OAuth2 token flow against real endpoints.
//!
//! Digest: cargo run --example authprobe -- digest https://httpbin.org/digest-auth/auth/usr/pwd usr pwd
//! OAuth2: cargo run --example authprobe -- oauth2 <tokenUrl> <clientId> <clientSecret> [scope]

use pulse_lib::model::{Auth, Body, HttpRequest};
use pulse_lib::net;

fn base_request(url: String) -> HttpRequest {
    HttpRequest {
        method: "GET".into(),
        url,
        query_params: vec![],
        headers: vec![],
        body: Body::default(),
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
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mode = args.get(1).map(|s| s.as_str()).unwrap_or("digest");

    if mode == "oauth2" {
        // authprobe oauth2 <tokenUrl> <clientId> <clientSecret> [scope]
        // Mirrors the oauth2_token command's client_credentials path (body auth).
        let token_url = args.get(2).cloned().unwrap_or_default();
        let client_id = args.get(3).cloned().unwrap_or_default();
        let client_secret = args.get(4).cloned().unwrap_or_default();
        let scope = args.get(5).cloned().unwrap_or_default();

        let mut form: Vec<(String, String)> =
            vec![("grant_type".into(), "client_credentials".into())];
        if !scope.is_empty() {
            form.push(("scope".into(), scope));
        }
        form.push(("client_id".into(), client_id));
        form.push(("client_secret".into(), client_secret));
        let body_raw = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs(form.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .finish();

        let mut req = base_request(token_url.clone());
        req.method = "POST".into();
        req.headers = vec![
            pulse_lib::model::KeyValue {
                enabled: true,
                key: "Content-Type".into(),
                value: "application/x-www-form-urlencoded".into(),
            },
            pulse_lib::model::KeyValue {
                enabled: true,
                key: "Accept".into(),
                value: "application/json".into(),
            },
        ];
        req.body = Body {
            mode: "text".into(),
            raw: body_raw,
            ..Default::default()
        };

        println!("OAUTH2 : POST {token_url}");
        match net::execute(req).await {
            Ok(res) => {
                println!("STATUS : {} {}", res.status, res.status_text);
                let json: serde_json::Value =
                    serde_json::from_str(&res.body).unwrap_or(serde_json::Value::Null);
                let tok = json
                    .get("access_token")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if tok.is_empty() {
                    println!("BODY   : {}", res.body.chars().take(240).collect::<String>());
                    println!("RESULT : no access_token ❌");
                    std::process::exit(1);
                } else {
                    println!(
                        "TOKEN  : {}… ({} chars) type={:?} expires_in={:?}",
                        &tok.chars().take(24).collect::<String>(),
                        tok.len(),
                        json.get("token_type").and_then(|v| v.as_str()),
                        json.get("expires_in").and_then(|v| v.as_i64()),
                    );
                    println!("RESULT : OAUTH2 OK ✅");
                }
            }
            Err(e) => {
                eprintln!("ERROR  : {e}");
                std::process::exit(1);
            }
        }
        return;
    }

    if mode == "cookies" {
        // httpbin /cookies/set?k=v returns 302 Set-Cookie then redirects to
        // /cookies, which echoes the cookies it RECEIVED — so a correct jar
        // makes the final body contain the cookie.
        let url = args
            .get(2)
            .cloned()
            .unwrap_or_else(|| "https://httpbin.org/cookies/set?pulse=works".to_string());
        let req = base_request(url);
        match net::execute(req).await {
            Ok(res) => {
                println!("STATUS : {} {}", res.status, res.status_text);
                println!("HOPS   : {}", res.network.hops.len());
                for (i, h) in res.network.hops.iter().enumerate() {
                    println!("  {}. {} {} {}", i + 1, h.method, h.status, h.url);
                }
                println!("BODY   : {}", res.body.chars().take(240).collect::<String>().replace('\n', " "));
                if res.body.contains("pulse") && res.body.contains("works") {
                    println!("RESULT : COOKIE JAR OK ✅ (set on 302, sent on redirect)");
                } else {
                    println!("RESULT : cookie not echoed ❌");
                    std::process::exit(1);
                }
            }
            Err(e) => {
                eprintln!("ERROR  : {e}");
                std::process::exit(1);
            }
        }
        return;
    }

    // digest
    let url = args
        .get(2)
        .cloned()
        .unwrap_or_else(|| "https://httpbin.org/digest-auth/auth/myuser/mypass".to_string());
    let user = args.get(3).cloned().unwrap_or_else(|| "myuser".to_string());
    let pass = args.get(4).cloned().unwrap_or_else(|| "mypass".to_string());

    let mut req = base_request(url);
    req.auth.kind = "digest".into();
    req.auth.username = user;
    req.auth.password = pass;

    match net::execute(req).await {
        Ok(res) => {
            println!("STATUS : {} {}", res.status, res.status_text);
            println!("HOPS   : {}", res.network.hops.len());
            for (i, h) in res.network.hops.iter().enumerate() {
                println!("  {}. {} {} {}", i + 1, h.method, h.status, h.url);
            }
            let preview: String = res.body.chars().take(240).collect();
            println!("BODY   : {}", preview.replace('\n', " "));
            if res.status == 200 {
                println!("RESULT : DIGEST OK ✅");
            } else {
                println!("RESULT : unexpected status {}", res.status);
                std::process::exit(1);
            }
        }
        Err(e) => {
            eprintln!("ERROR  : {e}");
            std::process::exit(1);
        }
    }
}
