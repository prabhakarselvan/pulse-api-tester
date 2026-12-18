//! Shared data contract between the Rust core and the React frontend.
//!
//! Every struct serializes as `camelCase` so the TypeScript side (see
//! `src/lib/types.ts`) can mirror these shapes 1:1. This module is the single
//! source of truth for the Tauri `invoke` boundary.

use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

fn default_true() -> bool {
    true
}
fn default_timeout() -> u64 {
    30_000
}

/// Current wall-clock time in epoch milliseconds (used for history timestamps).
pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// A toggleable key/value pair used for query params and headers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyValue {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub value: String,
    /// Environment/global variables only: mask the value in the UI.
    #[serde(default, skip_serializing_if = "is_false")]
    pub secret: bool,
    /// Optional note shown next to the row (params, headers, variables).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
}

fn is_false(b: &bool) -> bool {
    !*b
}

impl Default for KeyValue {
    fn default() -> Self {
        Self {
            enabled: true,
            key: String::new(),
            value: String::new(),
            secret: false,
            description: String::new(),
        }
    }
}

/// A single field in a multipart/form-data body.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MultipartField {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub key: String,
    /// "text" | "file"
    #[serde(default)]
    pub kind: String,
    /// Text value, or an absolute file path when `kind == "file"`.
    #[serde(default)]
    pub value: String,
    /// Explicit Content-Type for this part (empty: none for text, guessed for files).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub content_type: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
}

/// Request body. `mode` selects which of the sibling fields is meaningful.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Body {
    /// "none" | "json" | "text" | "xml" | "html" | "javascript" | "form" |
    /// "multipart" | "binary" | "graphql" | "soap"
    pub mode: String,
    /// Raw text for json/text/soap (the SOAP envelope), and the query for graphql.
    #[serde(default)]
    pub raw: String,
    /// x-www-form-urlencoded fields.
    #[serde(default)]
    pub form: Vec<KeyValue>,
    /// multipart/form-data fields.
    #[serde(default)]
    pub multipart: Vec<MultipartField>,
    /// GraphQL variables (JSON text).
    #[serde(default)]
    pub graphql_variables: String,
    /// Absolute path to a file for `mode == "binary"`.
    #[serde(default)]
    pub binary_path: String,
    /// SOAP version for `mode == "soap"`: "1.1" | "1.2".
    #[serde(default = "default_soap_version")]
    pub soap_version: String,
    /// SOAP action URI (SOAPAction header for 1.1, Content-Type `action` for 1.2).
    #[serde(default)]
    pub soap_action: String,
    /// SOAP envelope XML (kept separate from `raw` so switching body modes
    /// doesn't clobber a JSON/text body).
    #[serde(default)]
    pub soap_envelope: String,
}

fn default_soap_version() -> String {
    "1.1".into()
}

impl Default for Body {
    fn default() -> Self {
        Body {
            mode: "none".into(),
            raw: String::new(),
            form: Vec::new(),
            multipart: Vec::new(),
            graphql_variables: String::new(),
            binary_path: String::new(),
            soap_version: default_soap_version(),
            soap_action: String::new(),
            soap_envelope: String::new(),
        }
    }
}

/// Authentication settings.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Auth {
    /// "none" | "bearer" | "basic" | "apikey" | "oauth2" | "digest"
    pub kind: String,
    #[serde(default)]
    pub token: String,
    /// Shared by basic, digest, and the OAuth2 password grant.
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub api_key_name: String,
    #[serde(default)]
    pub api_key_value: String,
    /// "header" | "query"
    #[serde(default)]
    pub api_key_in: String,

    // --- OAuth 2.0 ---
    /// "client_credentials" | "password" | "authorization_code"
    #[serde(default)]
    pub grant_type: String,
    #[serde(default)]
    pub token_url: String,
    #[serde(default)]
    pub client_id: String,
    #[serde(default)]
    pub client_secret: String,
    #[serde(default)]
    pub scope: String,
    /// Some providers (Auth0, etc.) require an audience parameter.
    #[serde(default)]
    pub audience: String,
    /// How client credentials are sent to the token endpoint:
    /// "body" (form fields) | "basic" (HTTP Basic header).
    #[serde(default)]
    pub client_auth: String,
    /// The access token fetched from the token endpoint (applied on send).
    #[serde(default)]
    pub access_token: String,
    /// Header prefix for the access token (default "Bearer").
    #[serde(default)]
    pub token_prefix: String,

    // --- AWS Signature v4 ---
    #[serde(default)]
    pub aws_access_key: String,
    #[serde(default)]
    pub aws_secret_key: String,
    #[serde(default)]
    pub aws_region: String,
    #[serde(default)]
    pub aws_service: String,
    /// Optional STS session token.
    #[serde(default)]
    pub aws_session_token: String,
    /// "header" (Authorization header) | "query" (presigned URL).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub aws_add_to: String,
    /// Presigned URL lifetime in seconds (default 3600).
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    pub aws_expires_secs: u32,

    // --- OAuth 2.0 browser flows and token lifecycle ---
    /// Authorization endpoint (authorization code / PKCE / implicit).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub auth_url: String,
    /// Loopback callback, e.g. http://localhost:8765/callback.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub redirect_uri: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub refresh_token: String,
    /// When the access token expires, ms since the epoch (0 = unknown).
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub expires_at: i64,
    /// Refresh the token before a send once it has expired.
    #[serde(default, skip_serializing_if = "is_false")]
    pub auto_refresh: bool,
    /// PKCE: "S256" (default) | "plain".
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub code_challenge_method: String,

    // --- Signature-based schemes (empty = not used) ---
    #[serde(default, skip_serializing_if = "JwtAuth::is_empty")]
    pub jwt: JwtAuth,
    #[serde(default, skip_serializing_if = "OAuth1Auth::is_empty")]
    pub oauth1: OAuth1Auth,
    #[serde(default, skip_serializing_if = "HawkAuth::is_empty")]
    pub hawk: HawkAuth,
    #[serde(default, skip_serializing_if = "EdgeGridAuth::is_empty")]
    pub edgegrid: EdgeGridAuth,
    #[serde(default, skip_serializing_if = "AsapAuth::is_empty")]
    pub asap: AsapAuth,
}

fn is_zero_u32(v: &u32) -> bool {
    *v == 0
}
fn is_zero_i64(v: &i64) -> bool {
    *v == 0
}

macro_rules! empty_check {
    ($t:ty) => {
        impl $t {
            pub fn is_empty(&self) -> bool {
                *self == Self::default()
            }
        }
    };
}

/// JWT Bearer: a token signed on every send. Empty strings mean defaults.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct JwtAuth {
    /// HS256/384/512, RS256/384/512, PS256/384/512, ES256/384, EdDSA.
    pub algorithm: String,
    /// The HMAC secret, or a PEM private key for RS/PS/ES/EdDSA.
    pub secret: String,
    pub secret_base64: bool,
    /// Claims, as JSON.
    pub payload: String,
    /// Extra JWT header fields, as JSON (alg/typ are set for you).
    pub headers: String,
    /// "header" (default) | "query".
    pub add_to: String,
    /// Authorization header prefix (default "Bearer").
    pub header_prefix: String,
    /// Query parameter name when added to the URL (default "token").
    pub query_param: String,
}
empty_check!(JwtAuth);

/// OAuth 1.0a request signing (RFC 5849).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OAuth1Auth {
    pub consumer_key: String,
    pub consumer_secret: String,
    pub token: String,
    pub token_secret: String,
    /// HMAC-SHA1 (default), HMAC-SHA256, HMAC-SHA512, RSA-SHA256, RSA-SHA512, PLAINTEXT.
    pub signature_method: String,
    /// PEM private key for the RSA methods.
    pub private_key: String,
    pub realm: String,
    pub callback: String,
    pub verifier: String,
    /// "header" (default) | "query".
    pub add_to: String,
    /// Add oauth_body_hash for non-form bodies.
    pub include_body_hash: bool,
}
empty_check!(OAuth1Auth);

/// Hawk HTTP authentication.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HawkAuth {
    pub id: String,
    pub key: String,
    /// "sha256" (default) | "sha1".
    pub algorithm: String,
    pub ext: String,
    pub include_payload_hash: bool,
}
empty_check!(HawkAuth);

/// Akamai EdgeGrid (EG1-HMAC-SHA256).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EdgeGridAuth {
    pub client_token: String,
    pub client_secret: String,
    pub access_token: String,
    /// Comma-separated request headers to include in the signature.
    pub headers_to_sign: String,
    /// Bytes of a POST body that are hashed (default 131072).
    pub max_body: u32,
}
empty_check!(EdgeGridAuth);

/// Atlassian ASAP (service-to-service JWT).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AsapAuth {
    pub issuer: String,
    pub subject: String,
    pub audience: String,
    pub key_id: String,
    pub private_key: String,
    /// RS256 (default), RS384/512, PS256/384/512, ES256/384.
    pub algorithm: String,
    /// Token lifetime in seconds (default 3600).
    pub expiry_secs: u32,
    /// Extra claims, as JSON.
    pub claims: String,
}
empty_check!(AsapAuth);

impl Default for Auth {
    fn default() -> Self {
        Auth {
            kind: "none".into(),
            token: String::new(),
            username: String::new(),
            password: String::new(),
            api_key_name: String::new(),
            api_key_value: String::new(),
            api_key_in: "header".into(),
            grant_type: "client_credentials".into(),
            token_url: String::new(),
            client_id: String::new(),
            client_secret: String::new(),
            scope: String::new(),
            audience: String::new(),
            client_auth: "body".into(),
            access_token: String::new(),
            token_prefix: "Bearer".into(),
            aws_access_key: String::new(),
            aws_secret_key: String::new(),
            aws_region: String::new(),
            aws_service: String::new(),
            aws_session_token: String::new(),
            aws_add_to: String::new(),
            aws_expires_secs: 0,
            auth_url: String::new(),
            redirect_uri: String::new(),
            refresh_token: String::new(),
            expires_at: 0,
            auto_refresh: false,
            code_challenge_method: String::new(),
            jwt: JwtAuth::default(),
            oauth1: OAuth1Auth::default(),
            hawk: HawkAuth::default(),
            edgegrid: EdgeGridAuth::default(),
            asap: AsapAuth::default(),
        }
    }
}

/// A full HTTP request as described by the UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequest {
    #[serde(default = "default_method")]
    pub method: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub query_params: Vec<KeyValue>,
    #[serde(default)]
    pub headers: Vec<KeyValue>,
    #[serde(default)]
    pub body: Body,
    #[serde(default)]
    pub auth: Auth,
    #[serde(default = "default_true")]
    pub follow_redirects: bool,
    #[serde(default = "default_timeout")]
    pub timeout_ms: u64,
    #[serde(default = "default_true")]
    pub verify_tls: bool,
    /// JavaScript run before the request is sent (pm-style API).
    #[serde(default)]
    pub pre_request_script: String,
    /// JavaScript run after the response arrives (tests/assertions).
    #[serde(default)]
    pub post_response_script: String,
    /// Keep-alive: reuse a pooled connection to the same origin when possible.
    #[serde(default)]
    pub reuse_connection: bool,
    /// Optional upstream HTTP proxy "host:port" or "http://host:port"
    /// (HTTPS targets are tunnelled via CONNECT).
    #[serde(default)]
    pub proxy_url: String,
    /// Optional client certificate chain (PEM) for mutual TLS.
    #[serde(default)]
    pub client_cert_pem: String,
    /// Optional client private key (PEM) for mutual TLS.
    #[serde(default)]
    pub client_key_pem: String,
    /// Request kind: "" or "http" (default), "ws" or "sse". Stored with the
    /// request so a saved WebSocket/SSE request reopens in the right mode.
    #[serde(default)]
    pub mode: String,
    /// Markdown notes about this request (Postman's request documentation).
    #[serde(default)]
    pub description: String,
    /// Values for `:name` path segments in the URL (Postman path variables).
    #[serde(default)]
    pub path_variables: Vec<KeyValue>,
    /// Auto-generated headers the user switched off for this request
    /// (lower- or mixed-case names, e.g. "User-Agent", "Content-Type").
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub disabled_auto_headers: Vec<String>,
    /// Most redirects to follow (Postman's default, 10).
    #[serde(default = "default_max_redirects")]
    pub max_redirects: u32,
    /// Keep the method and body on 301/302 instead of switching to GET.
    #[serde(default, skip_serializing_if = "is_false")]
    pub follow_original_method: bool,
    /// Keep the Authorization header when a redirect goes to another origin.
    #[serde(default, skip_serializing_if = "is_false")]
    pub follow_auth_header: bool,
    /// Neither send nor store cookie-jar cookies for this request.
    #[serde(default, skip_serializing_if = "is_false")]
    pub disable_cookie_jar: bool,
    /// "" / "auto" (HTTP/2 when the server offers it) or "http1" (HTTP/1.1 only).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub http_version: String,
    /// Socket.IO connection options (mode "socketio").
    #[serde(default, skip_serializing_if = "SocketIoOptions::is_default")]
    pub socket_io: SocketIoOptions,
    /// MCP connection options (mode "mcp").
    #[serde(default, skip_serializing_if = "McpOptions::is_default")]
    pub mcp: McpOptions,
    /// Send over this Unix domain socket instead of TCP (curl's --unix-socket).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub unix_socket: String,
    /// MQTT connection options (mode "mqtt").
    #[serde(default, skip_serializing_if = "MqttOptions::is_default")]
    pub mqtt: MqttOptions,
    /// gRPC call settings (mode "grpc").
    #[serde(default, skip_serializing_if = "GrpcOptions::is_default")]
    pub grpc: GrpcOptions,
}

/// A gRPC request: the method, the message (JSON) and where the service
/// definition comes from (server reflection, or .proto files saved here).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GrpcOptions {
    /// "package.Service/Method".
    pub method: String,
    /// The request message as JSON (may hold {{variables}}).
    pub message: String,
    /// "" / "reflection" (ask the server) or "proto" (the files below).
    pub source: String,
    pub proto_files: Vec<ProtoFile>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProtoFile {
    /// The path other files import it by (e.g. "shop/v1/catalog.proto").
    pub name: String,
    /// .proto text, or "base64:…" for a compiled descriptor set.
    pub content: String,
}

impl GrpcOptions {
    pub fn is_default(&self) -> bool {
        *self == GrpcOptions::default()
    }
}

/// MQTT request settings saved with the request.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MqttOptions {
    /// "" = a random pulse-xxxxxxxx id per connection.
    pub client_id: String,
    /// 0 = the default (60 s).
    pub keep_alive_secs: u16,
    /// Keep the session (subscriptions, queued QoS 1/2 messages) between connections.
    pub persistent_session: bool,
    pub subscriptions: Vec<MqttTopic>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MqttTopic {
    pub topic: String,
    pub qos: u8,
}

impl MqttOptions {
    pub fn is_default(&self) -> bool {
        *self == MqttOptions::default()
    }
}

/// How an MCP request connects: over HTTP (the URL) or stdio (the URL field
/// holds the command line).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct McpOptions {
    /// "" / "http" or "stdio".
    pub transport: String,
    /// Environment variables for a stdio server.
    pub env: Vec<KeyValue>,
}

impl McpOptions {
    pub fn is_default(&self) -> bool {
        *self == McpOptions::default()
    }
}

/// How a Socket.IO request connects (Postman's Socket.IO request settings).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SocketIoOptions {
    /// Handshake path; "" = "/socket.io".
    pub path: String,
    /// Namespace; "" or "/" = the default namespace.
    pub namespace: String,
    /// Client protocol: "" / "v4" (Socket.IO 3 and 4 servers) or "v2" (Socket.IO 2).
    pub version: String,
    /// JSON sent as the connection's auth payload (v4 only).
    pub auth: String,
}

impl SocketIoOptions {
    pub fn is_default(&self) -> bool {
        *self == SocketIoOptions::default()
    }
}

fn default_max_redirects() -> u32 {
    10
}

fn default_method() -> String {
    "GET".into()
}

/// Per-phase timing breakdown, all in milliseconds.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Timings {
    pub dns_ms: f64,
    pub tcp_ms: f64,
    pub tls_ms: f64,
    /// Time from request sent to first response byte (server processing + wait).
    pub ttfb_ms: f64,
    pub download_ms: f64,
    pub total_ms: f64,
}

/// DNS resolution detail.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DnsInfo {
    /// System-configured nameservers (the "resolver").
    pub resolver: Vec<String>,
    /// All resolved IP addresses.
    pub addresses: Vec<String>,
    /// The address we actually connected to.
    pub used_address: Option<String>,
    pub ttl: Option<u32>,
    pub lookup_ms: f64,
    pub was_ip_literal: bool,
}

/// One X.509 certificate in the peer chain.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CertInfo {
    pub subject: String,
    pub issuer: String,
    pub not_before: String,
    pub not_after: String,
    /// Validity bounds as epoch seconds (for expiry countdowns).
    pub not_before_ts: Option<i64>,
    pub not_after_ts: Option<i64>,
    pub san: Vec<String>,
    pub serial: String,
    pub signature_algorithm: String,
    pub fingerprint_sha256: String,
    pub is_ca: bool,
}

/// Negotiated TLS parameters + peer certificate chain.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TlsInfo {
    pub version: String,
    pub cipher_suite: String,
    pub alpn: Option<String>,
    pub certificates: Vec<CertInfo>,
}

/// Socket + protocol detail for the final connection.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub local_addr: Option<String>,
    pub remote_addr: Option<String>,
    pub http_version: String,
}

/// One hop in a redirect chain.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedirectHop {
    pub status: u16,
    pub url: String,
    pub location: String,
}

/// A single network hop actually performed for a request (each redirect, plus
/// the final request), with its own status and timing.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hop {
    pub method: String,
    pub url: String,
    pub status: u16,
    pub status_text: String,
    pub http_version: String,
    pub remote_addr: Option<String>,
    pub timings: Timings,
}

/// Everything we learned about the network path for a request.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInfo {
    pub dns: DnsInfo,
    pub tls: Option<TlsInfo>,
    pub connection: Connection,
    pub redirects: Vec<RedirectHop>,
    /// Every hop performed (redirects + final), in order.
    pub hops: Vec<Hop>,
    pub request_size_bytes: u64,
    pub response_size_bytes: u64,
    pub scheme: String,
}

/// A completed HTTP response, returned to the frontend.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpResponse {
    pub status: u16,
    pub status_text: String,
    pub headers: Vec<KeyValue>,
    /// Decoded body as UTF-8 (lossy). Empty for pure-binary bodies.
    pub body: String,
    /// Base64 body, set for images / non-UTF-8 payloads (for preview/download).
    pub body_base64: Option<String>,
    pub content_type: Option<String>,
    pub timings: Timings,
    pub network: NetworkInfo,
    pub final_url: String,
    /// Decoded (decompressed) body size in bytes.
    pub body_size_bytes: u64,
    /// Reconstructed raw HTTP request (request line + headers + body).
    #[serde(default)]
    pub raw_request: String,
    /// Reconstructed raw HTTP response head (status line + headers).
    #[serde(default)]
    pub raw_response_head: String,
    /// Base64 of the encrypted bytes we WROTE to the socket AFTER the handshake —
    /// the application-data TLS records (the request under the negotiated cipher).
    /// Handshake records are cleared. Capped; empty for non-TLS or reused conns.
    #[serde(default)]
    pub tls_tx_b64: String,
    /// Base64 of the encrypted bytes we READ from the socket after the handshake —
    /// the application-data TLS records (the response under the negotiated cipher).
    /// Handshake records are cleared. Capped; empty for non-TLS or reused conns.
    #[serde(default)]
    pub tls_rx_b64: String,
    /// Total bytes written to the socket (may exceed the captured sample).
    #[serde(default)]
    pub tls_tx_total: u64,
    /// Total bytes read from the socket (may exceed the captured sample).
    #[serde(default)]
    pub tls_rx_total: u64,
    /// Base64 of the decrypted HTTP/2 frames SENT (preface + frames). Empty
    /// unless HTTP/2 was negotiated on a fresh connection. Capped.
    #[serde(default)]
    pub h2_tx_b64: String,
    /// Base64 of the decrypted HTTP/2 frames RECEIVED. Capped.
    #[serde(default)]
    pub h2_rx_b64: String,
    #[serde(default)]
    pub h2_tx_total: u64,
    #[serde(default)]
    pub h2_rx_total: u64,
}

/// A saved/named request stored in a collection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedRequest {
    pub id: String,
    pub name: String,
    pub request: HttpRequest,
    pub created_at: i64,
    pub updated_at: i64,
}

/// A node in a collection tree: either a folder (with children) or a request.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionItem {
    pub id: String,
    pub name: String,
    /// "folder" | "request"
    pub kind: String,
    /// Present when `kind == "request"`.
    #[serde(default)]
    pub request: Option<HttpRequest>,
    /// Present when `kind == "folder"`.
    #[serde(default)]
    pub children: Vec<CollectionItem>,
    /// Folder-level auth that descendant requests can inherit (kind "inherit"
    /// or empty = no override at this level).
    #[serde(default)]
    pub auth: Auth,
    /// Folder documentation (markdown).
    #[serde(default)]
    pub description: String,
    /// Folder-level scripts, run for every request inside the folder.
    #[serde(default)]
    pub pre_request_script: String,
    #[serde(default)]
    pub post_response_script: String,
    /// Saved example responses for a request (opaque to the backend; the
    /// frontend owns the shape).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub examples: Vec<serde_json::Value>,
}

/// A named collection: a tree of folders and saved requests (Postman-style).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Collection {
    pub id: String,
    pub name: String,
    pub items: Vec<CollectionItem>,
    pub created_at: i64,
    pub updated_at: i64,
    /// Collection-level auth that descendant requests can inherit.
    #[serde(default)]
    pub auth: Auth,
    /// Collection variables: resolve for every request in this collection.
    #[serde(default)]
    pub variables: Vec<KeyValue>,
    /// Collection documentation (markdown).
    #[serde(default)]
    pub description: String,
    /// Collection-level scripts, run for every request in the collection.
    #[serde(default)]
    pub pre_request_script: String,
    #[serde(default)]
    pub post_response_script: String,
    /// Environment selected automatically when a request from this collection
    /// is opened ("" = none pinned).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub pinned_env_id: String,
}

/// The collection-level fields kept in the `extra` JSON column (everything
/// beyond id/name/items/auth), so new fields need no further migrations.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CollectionExtra {
    pub variables: Vec<KeyValue>,
    pub description: String,
    pub pre_request_script: String,
    pub post_response_script: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub pinned_env_id: String,
}

/// A named environment: a set of `{{variable}}` substitutions.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedEnvironment {
    pub id: String,
    pub name: String,
    pub variables: Vec<KeyValue>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// A lightweight record of a sent request, for the History list.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: String,
    pub request: HttpRequest,
    pub status: Option<u16>,
    pub total_ms: f64,
    pub ok: bool,
    pub created_at: i64,
}
