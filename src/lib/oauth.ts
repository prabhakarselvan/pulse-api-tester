// OAuth 2.0 flows run from the app: client credentials / password (token
// endpoint only), authorization code with or without PKCE and implicit (system
// browser + loopback redirect, see oauth2_browser_authorize in commands.rs),
// and refresh-token renewal.

import * as api from "./api";
import type { Auth } from "./types";

export const DEFAULT_REDIRECT = "http://localhost:8765/callback";

type Vars = Record<string, string>;
const resolve = (s: string | undefined, vars: Vars) => (s ?? "").replace(/\{\{([^{}]+?)\}\}/g, (m, k: string) => vars[k] ?? m);

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** A random string from the PKCE unreserved alphabet. */
export function randomString(n = 64): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  return Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => chars[b % chars.length]).join("");
}

/** RFC 7636 code challenge for a verifier. */
export async function pkceChallenge(verifier: string, method: "S256" | "plain" = "S256"): Promise<string> {
  if (method === "plain") return verifier;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

/** The provider's authorization URL with the flow's parameters added. */
export function authorizeUrl(
  a: Auth,
  vars: Vars,
  opts: { state: string; challenge?: string; method?: string; implicit?: boolean },
): string {
  const base = resolve(a.authUrl, vars).trim();
  if (!base) throw new Error("Enter the Auth URL — the provider's authorization endpoint.");
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    throw new Error(`The Auth URL isn't valid: ${base}`);
  }
  const p = u.searchParams;
  p.set("response_type", opts.implicit ? "token" : "code");
  p.set("client_id", resolve(a.clientId, vars));
  p.set("redirect_uri", resolve(a.redirectUri || DEFAULT_REDIRECT, vars));
  if (a.scope.trim()) p.set("scope", resolve(a.scope, vars));
  if (a.audience?.trim()) p.set("audience", resolve(a.audience, vars));
  p.set("state", opts.state);
  if (opts.challenge) {
    p.set("code_challenge", opts.challenge);
    p.set("code_challenge_method", opts.method ?? "S256");
  }
  return u.toString();
}

export interface TokenOutcome {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number | null;
  tokenType?: string;
  scope?: string;
  idToken?: string;
}

function checkCallback(params: Record<string, string>, state: string) {
  if (params.error) {
    throw new Error(`The provider declined: ${params.error}${params.error_description ? ` — ${params.error_description}` : ""}`);
  }
  if (params.state !== state) {
    throw new Error("The reply's state didn't match this sign-in, so it was ignored (protects against forged redirects). Try again.");
  }
}

/** Run the configured grant and return the tokens. */
export async function obtainToken(a: Auth, vars: Vars): Promise<TokenOutcome> {
  const g = a.grantType;
  if (g === "client_credentials" || g === "password") {
    const r = await api.oauth2Token(a, vars);
    if (!r.accessToken) throw new Error(r.error || "The token endpoint returned no access token.");
    return { accessToken: r.accessToken, refreshToken: r.refreshToken, expiresIn: r.expiresIn, tokenType: r.tokenType, scope: r.scope, idToken: r.idToken };
  }
  const redirect = resolve(a.redirectUri || DEFAULT_REDIRECT, vars);
  const state = randomString(24);
  if (g === "implicit") {
    const params = await api.oauth2BrowserAuthorize(authorizeUrl(a, vars, { state, implicit: true }), redirect);
    checkCallback(params, state);
    if (!params.access_token) throw new Error("The provider didn't return an access token.");
    return {
      accessToken: params.access_token,
      expiresIn: params.expires_in ? Number(params.expires_in) : null,
      tokenType: params.token_type,
      scope: params.scope,
    };
  }
  // Authorization code, with PKCE when chosen.
  const pkce = g === "authorization_code_pkce";
  const method = a.codeChallengeMethod === "plain" ? "plain" : "S256";
  const verifier = pkce ? randomString(64) : undefined;
  const challenge = verifier ? await pkceChallenge(verifier, method) : undefined;
  const params = await api.oauth2BrowserAuthorize(authorizeUrl(a, vars, { state, challenge, method }), redirect);
  checkCallback(params, state);
  if (!params.code) throw new Error("The provider didn't return an authorization code.");
  const r = await api.oauth2Token(a, vars, "authorization_code", {
    code: params.code,
    redirect_uri: redirect,
    ...(verifier ? { code_verifier: verifier } : {}),
  });
  if (!r.accessToken) throw new Error(r.error || "The token endpoint returned no access token.");
  return { accessToken: r.accessToken, refreshToken: r.refreshToken, expiresIn: r.expiresIn, tokenType: r.tokenType, scope: r.scope, idToken: r.idToken };
}

/** The auth fields to store after getting tokens (expiry made absolute). */
export function tokenFields(a: Auth, t: TokenOutcome): Partial<Auth> {
  return {
    accessToken: t.accessToken,
    refreshToken: t.refreshToken || a.refreshToken || "",
    expiresAt: t.expiresIn ? Date.now() + t.expiresIn * 1000 : 0,
  };
}

/** Is the token expired (or within 30 s of it)? Unknown expiry counts as valid. */
export const tokenExpired = (a: Auth) => !!a.expiresAt && a.expiresAt - Date.now() < 30_000;

// Refreshed tokens, so a run of requests sharing one token refreshes it once.
const refreshed = new Map<string, Partial<Auth>>();

/** With auto-refresh on and a refresh token, renew an expired token. */
export async function refreshIfExpired(a: Auth, vars: Vars): Promise<Partial<Auth> | null> {
  if (a.kind !== "oauth2" || !a.autoRefresh || !a.refreshToken || !tokenExpired(a)) return null;
  const key = `${a.tokenUrl}|${a.clientId}|${a.refreshToken}`;
  const hit = refreshed.get(key);
  if (hit && !tokenExpired({ ...a, ...hit })) return hit;
  const r = await api.oauth2Token(a, vars, "refresh_token");
  if (!r.accessToken) throw new Error(`Couldn't refresh the OAuth 2.0 token: ${r.error || "no access token returned"}`);
  const out = tokenFields(a, { accessToken: r.accessToken, refreshToken: r.refreshToken, expiresIn: r.expiresIn });
  refreshed.set(key, out);
  return out;
}
