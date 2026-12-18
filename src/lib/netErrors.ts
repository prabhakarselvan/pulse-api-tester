// Plain-language explanations for the network failures people hit most, so
// an error says what happened and what to do — the raw text stays available.

export interface Explained {
  /** What happened, in a sentence. */
  title: string;
  /** What to try. */
  hint: string;
}

const RULES: [RegExp, Explained][] = [
  [
    /UnknownIssuer|unable to get local issuer|self[- ]signed/i,
    {
      title: "The server's certificate isn't trusted (it's self-signed or from a private CA).",
      hint: "For a test server, turn off Verify TLS. For a company CA, add its certificate in Settings → Certificates.",
    },
  ],
  [
    /certificate (has )?expired|invalid peer certificate: Expired|CertExpired/i,
    { title: "The server's certificate has expired.", hint: "Tell the server's owners. To test anyway, turn off Verify TLS." },
  ],
  [
    /NotValidForName|not valid for name|CertNotValidForName|hostname mismatch/i,
    {
      title: "The certificate belongs to a different host name than the one in the URL.",
      hint: "Use the host name the certificate was issued for, or turn off Verify TLS for testing.",
    },
  ],
  [
    /CertificateRequired|certificate required|handshake_failure.*client|AlertReceived\(CertificateRequired\)/i,
    {
      title: "The server wants a client certificate (mutual TLS).",
      hint: "Add your certificate and key in the Network tab, or for this host in Settings → Certificates.",
    },
  ],
  [
    /corrupt message|InvalidContentType|wrong version number|record overflow/i,
    {
      title: "The server didn't answer with TLS on this port.",
      hint: "It probably expects a plain connection: try http:// (ws://, grpc://) or check the port.",
    },
  ],
  [
    /proxy connect|connecting to proxy|to proxy\b|via proxy|proxy (refused|returned|responded|closed|authentication|error)/i,
    {
      title: "The proxy refused or couldn't make the connection.",
      hint: "Check the proxy in Settings → Proxy (or the Network tab), or try without it.",
    },
  ],
  [
    /connection refused|os error 61|os error 111|ECONNREFUSED/i,
    {
      title: "Nothing is accepting connections at that address and port.",
      hint: "Check the port number and that the server is running (and listening on this interface).",
    },
  ],
  [
    /DNS resolution failed|failed to lookup address|nodename nor servname|no IP addresses found|Name or service not known/i,
    {
      title: "That host name couldn't be found.",
      hint: "Check the spelling. Company-internal hosts may need the VPN; a {{variable}} in the host may not be set.",
    },
  ],
  [
    /timed out|deadline has elapsed|os error 60/i,
    {
      title: "The server didn't respond in time.",
      hint: "Check that the address is reachable from this Mac (VPN, firewall), or raise the timeout.",
    },
  ],
  [
    /connection reset|os error 54|broken pipe|unexpected eof|connection closed before message completed/i,
    {
      title: "The server closed the connection unexpectedly.",
      hint: "If it uses TLS, check the scheme (https://, wss://, grpcs://); otherwise check the server's logs.",
    },
  ],
  [
    /network is unreachable|no route to host|os error 51|os error 65/i,
    { title: "This Mac has no route to that address.", hint: "Check the network connection, VPN, or the IP address." },
  ],
];

/** A plain explanation of a network error, or null when it's not a known kind. */
export function explainError(raw: string): Explained | null {
  for (const [re, ex] of RULES) if (re.test(raw)) return ex;
  return null;
}
