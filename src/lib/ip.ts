// Classify an IP for the server-location lookup. Only globally routable
// addresses may ever be sent to the third-party geolocation service; private,
// internal and special-purpose ranges never leave the machine.
//
// This mirrors `is_public_ip` in src-tauri/src/commands.rs, which enforces the
// rule at the backend boundary. This copy only drives the UI (so we can say
// "nothing was sent" instead of attempting a refused lookup). It fails closed:
// anything it can't parse counts as not public.

function parseV4(s: string): number[] | null {
  const m = s.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((x) => x <= 255) ? o : null;
}

function isPublicV4([a, b, c]: number[]): boolean {
  if (a === 0 || a === 10 || a === 127) return false; // this-network, RFC 1918, loopback
  if (a === 172 && b >= 16 && b <= 31) return false; // RFC 1918
  if (a === 192 && b === 168) return false; // RFC 1918
  if (a === 169 && b === 254) return false; // link-local
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // IETF / TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

/** Expand an IPv6 address to its 8 16-bit groups, or null if malformed. */
function expandV6(s: string): number[] | null {
  if (!/^[0-9a-f:]+$/.test(s)) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  let groups: string[];
  if (halves.length === 1) {
    groups = head;
  } else {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null; // "::" stands for at least one zero group
    groups = [...head, ...Array<string>(fill).fill("0"), ...tail];
  }
  if (groups.length !== 8 || groups.some((g) => g.length < 1 || g.length > 4)) return null;
  return groups.map((g) => parseInt(g, 16));
}

/** True only for a globally routable unicast IPv4/IPv6 address. */
export function isPublicIp(raw: string): boolean {
  const s = raw.trim().replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  const v4 = parseV4(s);
  if (v4) return isPublicV4(v4);
  if (!s.includes(":") || s.includes("%")) return false; // not IPv6, or a zone id
  const mapped = s.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (mapped) {
    const m = parseV4(mapped[1]);
    return m ? isPublicV4(m) : false;
  }
  const g = expandV6(s);
  if (!g) return false;
  if (g.every((x) => x === 0)) return false; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1
  if ((g[0] & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if ((g[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return false; // fec0::/10 site-local
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  return true;
}
