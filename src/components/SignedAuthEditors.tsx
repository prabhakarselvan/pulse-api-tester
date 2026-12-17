import type { AsapAuth, Auth, EdgeGridAuth, HawkAuth, JwtAuth, OAuth1Auth } from "../lib/types";
import { Select, TextInput } from "./ui";

type SetAuth = (partial: Partial<Auth>) => void;

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <label className="w-24 shrink-0 pt-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">{label}</label>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

function Area({ value, onChange, placeholder, rows = 4, label }: { value: string; onChange: (v: string) => void; placeholder?: string; rows?: number; label: string }) {
  return (
    <textarea
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      rows={rows}
      spellCheck={false}
      aria-label={label}
      className="no-drag w-full resize-y rounded-lg border border-slate-200 bg-white px-3 py-2 font-mono text-[11px] leading-relaxed text-slate-800 outline-none placeholder:text-slate-400 focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/20 dark:border-white/10 dark:bg-white/[0.03] dark:text-slate-100 dark:placeholder:text-slate-500"
    />
  );
}

function Check({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: React.ReactNode }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 pl-[6.75rem] text-xs text-slate-600 dark:text-slate-300">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="h-3.5 w-3.5 cursor-pointer accent-indigo-500" />
      {children}
    </label>
  );
}

const Note = ({ children }: { children: React.ReactNode }) => (
  <p className="pl-[6.75rem] text-[11px] leading-snug text-slate-400 dark:text-slate-500">{children}</p>
);

const PEM_PLACEHOLDER = "-----BEGIN PRIVATE KEY-----\n…\n-----END PRIVATE KEY-----";
const JWT_ALGS = ["HS256", "HS384", "HS512", "RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "EdDSA"];

export function JwtEditor({ auth, setAuth }: { auth: Auth; setAuth: SetAuth }) {
  const j: JwtAuth = auth.jwt ?? {};
  const set = (p: Partial<JwtAuth>) => setAuth({ jwt: { ...j, ...p } });
  const alg = j.algorithm || "HS256";
  const hmac = alg.startsWith("HS");
  return (
    <>
      <Field label="Algorithm">
        <Select value={alg} onChange={(e) => set({ algorithm: e.target.value })}>
          {JWT_ALGS.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </Select>
      </Field>
      {hmac ? (
        <>
          <Field label="Secret">
            <TextInput type="password" value={j.secret ?? ""} onChange={(e) => set({ secret: e.target.value })} placeholder="shared secret" />
          </Field>
          <Check checked={!!j.secretBase64} onChange={(v) => set({ secretBase64: v })}>
            Secret is base64-encoded
          </Check>
        </>
      ) : (
        <Field label="Private key">
          <Area label="JWT private key" value={j.secret ?? ""} onChange={(v) => set({ secret: v })} placeholder={PEM_PLACEHOLDER} rows={5} />
        </Field>
      )}
      <Field label="Payload">
        <Area
          label="JWT payload"
          value={j.payload ?? ""}
          onChange={(v) => set({ payload: v })}
          placeholder={'{\n  "sub": "user-123",\n  "iat": {{$timestamp}}\n}'}
          rows={5}
        />
      </Field>
      <Field label="Add token to">
        <Select value={j.addTo === "query" ? "query" : "header"} onChange={(e) => set({ addTo: e.target.value as "header" | "query" })}>
          <option value="header">Authorization header</option>
          <option value="query">Query parameter</option>
        </Select>
      </Field>
      {j.addTo === "query" ? (
        <Field label="Param name">
          <TextInput value={j.queryParam ?? ""} onChange={(e) => set({ queryParam: e.target.value })} placeholder="token" className="w-40" />
        </Field>
      ) : (
        <Field label="Header prefix">
          <TextInput value={j.headerPrefix ?? ""} onChange={(e) => set({ headerPrefix: e.target.value })} placeholder="Bearer" className="w-40" />
        </Field>
      )}
      <Field label="JWT headers">
        <Area label="JWT headers" value={j.headers ?? ""} onChange={(v) => set({ headers: v })} placeholder={'{ "kid": "key-1" }  (optional — alg and typ are set for you)'} rows={2} />
      </Field>
      <Note>Signed fresh on every send. Variables work everywhere, e.g. {"{{$timestamp}}"} in the payload.</Note>
    </>
  );
}

export function AsapEditor({ auth, setAuth }: { auth: Auth; setAuth: SetAuth }) {
  const a: AsapAuth = auth.asap ?? {};
  const set = (p: Partial<AsapAuth>) => setAuth({ asap: { ...a, ...p } });
  return (
    <>
      <Field label="Algorithm">
        <Select value={a.algorithm || "RS256"} onChange={(e) => set({ algorithm: e.target.value })}>
          {JWT_ALGS.filter((x) => !x.startsWith("HS") && x !== "EdDSA").map((x) => (
            <option key={x} value={x}>
              {x}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Issuer">
        <TextInput value={a.issuer ?? ""} onChange={(e) => set({ issuer: e.target.value })} placeholder="micros/my-service" />
      </Field>
      <Field label="Audience">
        <TextInput value={a.audience ?? ""} onChange={(e) => set({ audience: e.target.value })} placeholder="target-service (comma-separate several)" />
      </Field>
      <Field label="Key ID">
        <TextInput value={a.keyId ?? ""} onChange={(e) => set({ keyId: e.target.value })} placeholder="micros/my-service/key-1" className="font-mono" />
      </Field>
      <Field label="Private key">
        <Area label="ASAP private key" value={a.privateKey ?? ""} onChange={(v) => set({ privateKey: v })} placeholder={PEM_PLACEHOLDER} rows={5} />
      </Field>
      <Field label="Subject">
        <TextInput value={a.subject ?? ""} onChange={(e) => set({ subject: e.target.value })} placeholder="optional (defaults to the issuer)" />
      </Field>
      <Field label="Expiry">
        <TextInput
          type="number"
          min={1}
          max={3600}
          value={a.expirySecs ? String(a.expirySecs) : ""}
          onChange={(e) => set({ expirySecs: Math.max(0, Math.min(3600, Math.round(Number(e.target.value) || 0))) })}
          placeholder="3600"
          className="w-28"
        />
      </Field>
      <Field label="Extra claims">
        <Area label="ASAP extra claims" value={a.claims ?? ""} onChange={(v) => set({ claims: v })} placeholder='{ "scope": "read" }  (optional)' rows={2} />
      </Field>
      <Note>A new token (iss, sub, aud, iat, exp, jti; kid header) is signed for every send and sent as a Bearer token.</Note>
    </>
  );
}

const OAUTH1_METHODS = ["HMAC-SHA1", "HMAC-SHA256", "HMAC-SHA512", "RSA-SHA256", "RSA-SHA512", "PLAINTEXT"];

export function OAuth1Editor({ auth, setAuth }: { auth: Auth; setAuth: SetAuth }) {
  const o: OAuth1Auth = auth.oauth1 ?? {};
  const set = (p: Partial<OAuth1Auth>) => setAuth({ oauth1: { ...o, ...p } });
  const method = o.signatureMethod || "HMAC-SHA1";
  const rsa = method.startsWith("RSA");
  return (
    <>
      <Field label="Signature">
        <Select value={method} onChange={(e) => set({ signatureMethod: e.target.value })}>
          {OAUTH1_METHODS.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Consumer key">
        <TextInput value={o.consumerKey ?? ""} onChange={(e) => set({ consumerKey: e.target.value })} className="font-mono" />
      </Field>
      {!rsa && (
        <Field label="Consumer secret">
          <TextInput type="password" value={o.consumerSecret ?? ""} onChange={(e) => set({ consumerSecret: e.target.value })} />
        </Field>
      )}
      <Field label="Access token">
        <TextInput value={o.token ?? ""} onChange={(e) => set({ token: e.target.value })} placeholder="optional" className="font-mono" />
      </Field>
      {!rsa && (
        <Field label="Token secret">
          <TextInput type="password" value={o.tokenSecret ?? ""} onChange={(e) => set({ tokenSecret: e.target.value })} placeholder="optional" />
        </Field>
      )}
      {rsa && (
        <Field label="Private key">
          <Area label="OAuth 1.0 private key" value={o.privateKey ?? ""} onChange={(v) => set({ privateKey: v })} placeholder={PEM_PLACEHOLDER} rows={5} />
        </Field>
      )}
      <Field label="Callback URL">
        <TextInput value={o.callback ?? ""} onChange={(e) => set({ callback: e.target.value })} placeholder="optional (request-token step)" />
      </Field>
      <Field label="Verifier">
        <TextInput value={o.verifier ?? ""} onChange={(e) => set({ verifier: e.target.value })} placeholder="optional (access-token step)" />
      </Field>
      <Field label="Realm">
        <TextInput value={o.realm ?? ""} onChange={(e) => set({ realm: e.target.value })} placeholder="optional" />
      </Field>
      <Field label="Add auth to">
        <Select value={o.addTo === "query" ? "query" : "header"} onChange={(e) => set({ addTo: e.target.value as "header" | "query" })}>
          <option value="header">Authorization header</option>
          <option value="query">URL query parameters</option>
        </Select>
      </Field>
      <Check checked={!!o.includeBodyHash} onChange={(v) => set({ includeBodyHash: v })}>
        Add a body hash (oauth_body_hash) for non-form bodies
      </Check>
      <Note>Timestamp, nonce and signature are generated for every send (RFC 5849).</Note>
    </>
  );
}

export function HawkEditor({ auth, setAuth }: { auth: Auth; setAuth: SetAuth }) {
  const h: HawkAuth = auth.hawk ?? {};
  const set = (p: Partial<HawkAuth>) => setAuth({ hawk: { ...h, ...p } });
  return (
    <>
      <Field label="Hawk ID">
        <TextInput value={h.id ?? ""} onChange={(e) => set({ id: e.target.value })} className="font-mono" />
      </Field>
      <Field label="Hawk key">
        <TextInput type="password" value={h.key ?? ""} onChange={(e) => set({ key: e.target.value })} />
      </Field>
      <Field label="Algorithm">
        <Select value={h.algorithm || "sha256"} onChange={(e) => set({ algorithm: e.target.value as "sha256" | "sha1" })}>
          <option value="sha256">SHA-256</option>
          <option value="sha1">SHA-1</option>
        </Select>
      </Field>
      <Field label="Ext">
        <TextInput value={h.ext ?? ""} onChange={(e) => set({ ext: e.target.value })} placeholder="optional application data" />
      </Field>
      <Check checked={!!h.includePayloadHash} onChange={(v) => set({ includePayloadHash: v })}>
        Include a payload hash
      </Check>
    </>
  );
}

export function EdgeGridEditor({ auth, setAuth }: { auth: Auth; setAuth: SetAuth }) {
  const e: EdgeGridAuth = auth.edgegrid ?? {};
  const set = (p: Partial<EdgeGridAuth>) => setAuth({ edgegrid: { ...e, ...p } });
  return (
    <>
      <Field label="Access token">
        <TextInput value={e.accessToken ?? ""} onChange={(ev) => set({ accessToken: ev.target.value })} placeholder="akab-…" className="font-mono" />
      </Field>
      <Field label="Client token">
        <TextInput value={e.clientToken ?? ""} onChange={(ev) => set({ clientToken: ev.target.value })} placeholder="akab-…" className="font-mono" />
      </Field>
      <Field label="Client secret">
        <TextInput type="password" value={e.clientSecret ?? ""} onChange={(ev) => set({ clientSecret: ev.target.value })} />
      </Field>
      <Field label="Headers to sign">
        <TextInput value={e.headersToSign ?? ""} onChange={(ev) => set({ headersToSign: ev.target.value })} placeholder="optional, comma-separated" />
      </Field>
      <Field label="Max body">
        <TextInput
          type="number"
          min={0}
          value={e.maxBody ? String(e.maxBody) : ""}
          onChange={(ev) => set({ maxBody: Math.max(0, Math.round(Number(ev.target.value) || 0)) })}
          placeholder="131072"
          className="w-32"
        />
      </Field>
      <Note>Each request is signed with EG1-HMAC-SHA256 using the host you send to. Use your .edgerc values.</Note>
    </>
  );
}

/** AWS: headers (default) or a presigned URL. */
export function AwsPlacement({ auth, setAuth }: { auth: Auth; setAuth: SetAuth }) {
  return (
    <>
      <Field label="Add auth to">
        <Select value={auth.awsAddTo === "query" ? "query" : "header"} onChange={(e) => setAuth({ awsAddTo: e.target.value as "header" | "query" })}>
          <option value="header">Request headers</option>
          <option value="query">URL (presigned)</option>
        </Select>
      </Field>
      {auth.awsAddTo === "query" && (
        <Field label="Expires in">
          <TextInput
            type="number"
            min={1}
            max={604800}
            value={auth.awsExpiresSecs ? String(auth.awsExpiresSecs) : ""}
            onChange={(e) => setAuth({ awsExpiresSecs: Math.max(0, Math.min(604800, Math.round(Number(e.target.value) || 0))) })}
            placeholder="3600 (seconds)"
            className="w-40"
          />
        </Field>
      )}
    </>
  );
}
