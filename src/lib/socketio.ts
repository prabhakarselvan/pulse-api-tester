// Socket.IO packets (the part inside an Engine.IO "message" frame; the
// backend adds/strips the Engine.IO "4"). https://socket.io/docs/v4/socket-io-protocol/

import type { SocketIoOptions } from "./types";

export const SIO = { CONNECT: 0, DISCONNECT: 1, EVENT: 2, ACK: 3, CONNECT_ERROR: 4, BINARY_EVENT: 5, BINARY_ACK: 6 } as const;

export interface SioPacket {
  type: number;
  nsp: string;
  /** ack id */
  id: number | null;
  /** binary attachments that follow (types 5 and 6) */
  attachments: number;
  data: unknown;
}

export function parseSioPacket(raw: string): SioPacket | null {
  if (!raw || !/^[0-6]/.test(raw)) return null;
  let i = 0;
  const type = Number(raw[i++]);
  let attachments = 0;
  if (type === SIO.BINARY_EVENT || type === SIO.BINARY_ACK) {
    const dash = raw.indexOf("-", i);
    if (dash < 0 || !/^\d+$/.test(raw.slice(i, dash))) return null;
    attachments = Number(raw.slice(i, dash));
    i = dash + 1;
  }
  let nsp = "/";
  if (raw[i] === "/") {
    const comma = raw.indexOf(",", i);
    nsp = comma < 0 ? raw.slice(i) : raw.slice(i, comma);
    i = comma < 0 ? raw.length : comma + 1;
  }
  let idStr = "";
  while (i < raw.length && raw[i] >= "0" && raw[i] <= "9") idStr += raw[i++];
  const rest = raw.slice(i);
  let data: unknown = undefined;
  if (rest) {
    try {
      data = JSON.parse(rest);
    } catch {
      return null;
    }
  }
  return { type, nsp, id: idStr ? Number(idStr) : null, attachments, data };
}

/** `2/nsp,<ack>["event",…args]` */
export function encodeEvent(nsp: string, event: string, args: unknown[], ackId?: number): string {
  return `${SIO.EVENT}${nsp && nsp !== "/" ? `${nsp},` : ""}${ackId ?? ""}${JSON.stringify([event, ...args])}`;
}

/** The namespace a request joins: the option, else the URL path, else "/". */
export function sioNamespace(url: string, opts?: SocketIoOptions): string {
  const n = (opts?.namespace ?? "").trim();
  if (n && n !== "/") return n.startsWith("/") ? n : `/${n}`;
  const u = url.trim().replace(/^\{\{[^{}]+\}\}/, "");
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/i.exec(u) ?? /^[^/?#]*(\/[^?#]*)?/.exec(u);
  const p = (m?.[1] ?? "").replace(/\/+$/, "");
  return p || "/";
}

/** Arguments typed in the composer: JSON when it parses, else the plain text. */
export function parseArgs(text: string, spread: boolean): { ok: true; args: unknown[] } | { ok: false; error: string } {
  const t = text.trim();
  if (!t) return { ok: true, args: [] };
  let value: unknown = t;
  try {
    value = JSON.parse(t);
  } catch {
    if (spread) return { ok: false, error: "Several arguments must be a JSON array, like [\"a\", 1]." };
  }
  if (spread) {
    if (!Array.isArray(value)) return { ok: false, error: "Several arguments must be a JSON array, like [\"a\", 1]." };
    return { ok: true, args: value };
  }
  return { ok: true, args: [value] };
}

// ---------------------------------------------------------------------------
// Binary helpers for the WebSocket composer and viewer.

export function hexToBase64(hex: string): string | null {
  const clean = hex.replace(/0x/gi, "").replace(/[\s,:]/g, "");
  if (!clean || clean.length % 2 || /[^0-9a-f]/i.test(clean)) return null;
  let bin = "";
  for (let i = 0; i < clean.length; i += 2) bin += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16));
  return btoa(bin);
}

export function isBase64(s: string): boolean {
  const clean = s.replace(/\s/g, "");
  if (!clean || clean.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return false;
  try {
    atob(clean.padEnd(clean.length + ((4 - (clean.length % 4)) % 4), "="));
    return true;
  } catch {
    return false;
  }
}

export function base64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** "00 01 ff  …" with 16 bytes per line and an offset column. */
export function hexDump(bytes: Uint8Array, max = 4096): string {
  const lines: string[] = [];
  const n = Math.min(bytes.length, max);
  for (let off = 0; off < n; off += 16) {
    const row = Array.from(bytes.slice(off, Math.min(off + 16, n)));
    const hex = row.map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const ascii = row.map((b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : ".")).join("");
    lines.push(`${off.toString(16).padStart(6, "0")}  ${hex.padEnd(47, " ")}  ${ascii}`);
  }
  if (bytes.length > n) lines.push(`… ${bytes.length - n} more bytes`);
  return lines.join("\n");
}

/** UTF-8 text of the bytes, or null when they aren't valid UTF-8. */
export function utf8OrNull(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
