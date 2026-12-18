// TypeScript mirror of the Rust data contract in `src-tauri/src/model.rs`.
// Field names are camelCase to match serde's `rename_all = "camelCase"`.

export interface KeyValue {
  enabled: boolean;
  key: string;
  value: string;
  /** Environment/global variables: mask the value on screen. */
  secret?: boolean;
  /** Optional note shown with the row. */
  description?: string;
}

export type BodyMode =
  | "none"
  | "json"
  | "text"
  | "xml"
  | "html"
  | "javascript"
  | "form"
  | "multipart"
  | "binary"
  | "graphql"
  | "soap";

/** Raw body modes edited as text in a code editor. */
export const RAW_MODES = ["json", "text", "xml", "html", "javascript"] as const;

export interface MultipartField {
  enabled: boolean;
  key: string;
  kind: "text" | "file";
  value: string;
  /** Explicit Content-Type for this part (blank: none for text, guessed for files). */
  contentType?: string;
  description?: string;
}

export interface Body {
  mode: BodyMode;
  raw: string;
  form: KeyValue[];
  multipart: MultipartField[];
  graphqlVariables: string;
  binaryPath: string;
  soapVersion: "1.1" | "1.2";
  soapAction: string;
  soapEnvelope: string;
}

export type AuthKind =
  | "none"
  | "bearer"
  | "basic"
  | "apikey"
  | "oauth2"
  | "digest"
  | "awsv4"
  | "jwt"
  | "oauth1"
  | "hawk"
  | "edgegrid"
  | "asap"
  | "inherit";

export interface Auth {
  kind: AuthKind;
  token: string;
  /** Shared by basic, digest, and the OAuth2 password grant. */
  username: string;
  password: string;
  apiKeyName: string;
  apiKeyValue: string;
  apiKeyIn: "header" | "query";
  // --- OAuth 2.0 ---
  grantType: "client_credentials" | "password" | "authorization_code" | "authorization_code_pkce" | "implicit";
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  scope: string;
  audience: string;
  /** How client credentials reach the token endpoint. */
  clientAuth: "body" | "basic";
  /** Access token fetched from the token endpoint (applied on send). */
  accessToken: string;
  /** Header prefix for the access token (default "Bearer"). */
  tokenPrefix: string;
  // --- AWS Signature v4 ---
  awsAccessKey: string;
  awsSecretKey: string;
  awsRegion: string;
  awsService: string;
  awsSessionToken: string;
  /** "header" (default) or "query" (presigned URL). */
  awsAddTo?: "header" | "query" | "";
  /** Presigned URL lifetime, seconds (default 3600). */
  awsExpiresSecs?: number;
  // --- OAuth 2.0 browser flows / token lifecycle ---
  authUrl?: string;
  /** Loopback callback, e.g. http://localhost:8765/callback. */
  redirectUri?: string;
  refreshToken?: string;
  /** Access-token expiry, ms since the epoch (0 = unknown). */
  expiresAt?: number;
  autoRefresh?: boolean;
  codeChallengeMethod?: "S256" | "plain" | "";
  // --- Signature-based schemes ---
  jwt?: JwtAuth;
  oauth1?: OAuth1Auth;
  hawk?: HawkAuth;
  edgegrid?: EdgeGridAuth;
  asap?: AsapAuth;
}

/** JWT Bearer, signed on every send. Empty fields mean defaults. */
export interface JwtAuth {
  algorithm?: string;
  secret?: string;
  secretBase64?: boolean;
  payload?: string;
  headers?: string;
  addTo?: "header" | "query" | "";
  headerPrefix?: string;
  queryParam?: string;
}
export interface OAuth1Auth {
  consumerKey?: string;
  consumerSecret?: string;
  token?: string;
  tokenSecret?: string;
  signatureMethod?: string;
  privateKey?: string;
  realm?: string;
  callback?: string;
  verifier?: string;
  addTo?: "header" | "query" | "";
  includeBodyHash?: boolean;
}
export interface HawkAuth {
  id?: string;
  key?: string;
  algorithm?: "sha256" | "sha1" | "";
  ext?: string;
  includePayloadHash?: boolean;
}
export interface EdgeGridAuth {
  clientToken?: string;
  clientSecret?: string;
  accessToken?: string;
  headersToSign?: string;
  maxBody?: number;
}
export interface AsapAuth {
  issuer?: string;
  subject?: string;
  audience?: string;
  keyId?: string;
  privateKey?: string;
  algorithm?: string;
  expirySecs?: number;
  claims?: string;
}

export interface ProtoFile {
  /** The path other files import it by (e.g. "shop/v1/catalog.proto"). */
  name: string;
  /** .proto text, or "base64:…" for a compiled descriptor set (protoc -o / buf build -o). */
  content: string;
}
export interface GrpcOptions {
  /** "package.Service/Method". */
  method?: string;
  /** The request message as JSON. */
  message?: string;
  /** "" / "reflection": ask the server; "proto": the saved files. */
  source?: "" | "reflection" | "proto";
  protoFiles?: ProtoFile[];
}

export interface HttpRequest {
  method: string;
  url: string;
  queryParams: KeyValue[];
  headers: KeyValue[];
  body: Body;
  auth: Auth;
  followRedirects: boolean;
  timeoutMs: number;
  verifyTls: boolean;
  preRequestScript: string;
  postResponseScript: string;
  reuseConnection: boolean;
  proxyUrl: string;
  clientCertPem: string;
  clientKeyPem: string;
  /** Request kind, saved with the request so WebSocket/SSE requests reopen in
   *  the right mode. Absent or "" means HTTP. */
  mode?: "http" | "ws" | "sse" | "socketio" | "mcp" | "mqtt" | "grpc" | "";
  /** gRPC: the method, the message (JSON) and where the service definition comes from. */
  grpc?: GrpcOptions;
  /** MQTT settings: client id, keep-alive, persistent session, subscriptions. */
  mqtt?: { clientId?: string; keepAliveSecs?: number; persistentSession?: boolean; subscriptions?: { topic: string; qos: number }[] };
  /** How a Socket.IO request connects. */
  socketIo?: SocketIoOptions;
  /** Send over this Unix domain socket instead of TCP (curl's --unix-socket). */
  unixSocket?: string;
  /** How an MCP request connects ("http": url is the endpoint; "stdio": url is the command line). */
  mcp?: { transport?: "http" | "stdio" | ""; env?: KeyValue[] };
  /** Markdown notes about this request. */
  description?: string;
  /** Values for `:name` path segments in the URL. */
  pathVariables?: KeyValue[];
  /** Auto-generated headers switched off for this request (e.g. "User-Agent"). */
  disabledAutoHeaders?: string[];
  /** Most redirects to follow (default 10). */
  maxRedirects?: number;
  /** Keep method and body on 301/302 instead of switching to GET. */
  followOriginalMethod?: boolean;
  /** Keep Authorization when a redirect goes to another origin. */
  followAuthHeader?: boolean;
  /** Neither send nor store cookie-jar cookies. */
  disableCookieJar?: boolean;
  /** "" / "auto" or "http1" (HTTP/1.1 only). */
  httpVersion?: "" | "auto" | "http1";
}

export interface Timings {
  dnsMs: number;
  tcpMs: number;
  tlsMs: number;
  ttfbMs: number;
  downloadMs: number;
  totalMs: number;
}

export interface DnsInfo {
  resolver: string[];
  addresses: string[];
  usedAddress: string | null;
  ttl: number | null;
  lookupMs: number;
  wasIpLiteral: boolean;
}

export interface CertInfo {
  subject: string;
  issuer: string;
  notBefore: string;
  notAfter: string;
  notBeforeTs: number | null;
  notAfterTs: number | null;
  san: string[];
  serial: string;
  signatureAlgorithm: string;
  fingerprintSha256: string;
  isCa: boolean;
}

export interface TlsInfo {
  version: string;
  cipherSuite: string;
  alpn: string | null;
  certificates: CertInfo[];
}

export interface Connection {
  localAddr: string | null;
  remoteAddr: string | null;
  httpVersion: string;
}

export interface RedirectHop {
  status: number;
  url: string;
  location: string;
}

export interface Hop {
  method: string;
  url: string;
  status: number;
  statusText: string;
  httpVersion: string;
  remoteAddr: string | null;
  timings: Timings;
}

export interface NetworkInfo {
  dns: DnsInfo;
  tls: TlsInfo | null;
  connection: Connection;
  redirects: RedirectHop[];
  hops: Hop[];
  requestSizeBytes: number;
  responseSizeBytes: number;
  scheme: string;
}

export interface HttpResponse {
  status: number;
  statusText: string;
  headers: KeyValue[];
  body: string;
  bodyBase64: string | null;
  contentType: string | null;
  timings: Timings;
  network: NetworkInfo;
  finalUrl: string;
  bodySizeBytes: number;
  rawRequest: string;
  rawResponseHead: string;
  tlsTxB64: string;
  tlsRxB64: string;
  tlsTxTotal: number;
  tlsRxTotal: number;
  h2TxB64: string;
  h2RxB64: string;
  h2TxTotal: number;
  h2RxTotal: number;
}

export interface SavedRequest {
  id: string;
  name: string;
  request: HttpRequest;
  createdAt: number;
  updatedAt: number;
}

export interface HistoryEntry {
  id: string;
  request: HttpRequest;
  status: number | null;
  totalMs: number;
  ok: boolean;
  createdAt: number;
}

export interface SavedEnvironment {
  id: string;
  name: string;
  variables: KeyValue[];
  createdAt: number;
  updatedAt: number;
}

/** A response saved with a collection request (Postman "example"). */
export interface SavedExample {
  id: string;
  name: string;
  /** The request as it was when the example was saved. */
  request: HttpRequest;
  status: number;
  statusText: string;
  headers: KeyValue[];
  body: string;
  contentType?: string | null;
  savedAt: number;
}

export interface CollectionItem {
  id: string;
  name: string;
  kind: "folder" | "request";
  request?: HttpRequest | null;
  children: CollectionItem[];
  /** Folder-level auth descendants can inherit. */
  auth?: Auth;
  /** Folder documentation (markdown). */
  description?: string;
  /** Folder scripts, run for every request inside the folder. */
  preRequestScript?: string;
  postResponseScript?: string;
  /** Saved example responses (requests only). */
  examples?: SavedExample[];
}

export interface Collection {
  id: string;
  name: string;
  items: CollectionItem[];
  createdAt: number;
  updatedAt: number;
  /** Collection-level auth descendants can inherit. */
  auth?: Auth;
  /** Collection variables, resolved for every request in the collection. */
  variables?: KeyValue[];
  /** Collection documentation (markdown). */
  description?: string;
  /** Scripts run before / after every request in the collection. */
  preRequestScript?: string;
  postResponseScript?: string;
  /** Environment selected automatically when a request from this collection opens. */
  pinnedEnvId?: string;
}

/** Socket.IO connection options. */
export interface SocketIoOptions {
  /** Handshake path; "" = /socket.io */
  path?: string;
  /** "" or "/" = default namespace (the URL path also names one). */
  namespace?: string;
  /** "" / "v4" (Socket.IO 3–4 servers) or "v2" (Socket.IO 2). */
  version?: string;
  /** JSON object sent as the auth payload (v4). */
  auth?: string;
}
