// Step 15: sending events to a client's WEBHOOK, safely.
//
// A webhook is a URL the client gives us ("POST each event here"). That is a
// server-side request to an address someone else chose, so three checks come
// first, done here ourselves rather than trusting the platform to block
// internal addresses (SSRF, book lesson 17.8):
//   1. https only, no user:password@, the default port only;
//   2. the host is not local or private, and every address its name
//      resolves to is a public internet address;
//   3. redirects are never followed (a public URL could redirect to an
//      internal one), and a 3xx answer counts as a failed delivery.
// The checks run when the client subscribes AND again before every delivery,
// because DNS can change in between. (A Worker can't pin the connection to
// the address we checked, so a name that changes address in the moment
// between the check and the fetch could still slip through; on Cloudflare
// Workers, fetch can't reach private networks either, a second guard.)
//
// Each delivery is SIGNED, the Standard Webhooks way the Events spec uses:
//   webhook-id         the event's ID (the same on every retry: the receiver
//                      ignores an ID it has already processed)
//   webhook-timestamp  Unix seconds, new on each try (receivers reject old ones)
//   webhook-signature  "v1," + base64 HMAC-SHA256 of "<id>.<timestamp>.<body>",
//                      keyed with the secret the client gave when subscribing
// so the receiver can prove the event came from this server, unchanged.

// The secret format the spec asks clients for: "whsec_" + base64 of 24 to 64
// random bytes. We never generate or show it; the client keeps its own copy.
export function secretBytes(secret: string): Uint8Array | null {
  const m = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!m) return null;
  try {
    const bytes = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

const toBase64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

export async function signWebhook(secret: string, id: string, timestamp: number, body: string): Promise<string> {
  const key = secretBytes(secret);
  if (!key) throw new Error("Not a valid webhook secret.");
  const hmac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(`${id}.${timestamp}.${body}`));
  return `v1,${toBase64(mac)}`;
}

// ---- Is this address on the public internet?

function ipv4Public(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = p;
  if (a === 0 || a === 10 || a === 127) return false; // "this" network, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local (includes cloud metadata 169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // protocol assignments, documentation
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // documentation
  if (a === 203 && b === 0 && c === 113) return false; // documentation
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

// Expands an IPv6 address to its eight 16-bit groups, or null if it isn't one.
function ipv6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase();
  // An embedded IPv4 tail (::ffff:10.0.0.1) becomes two groups.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const p = v4[1].split(".").map(Number);
    if (p.some((n) => n > 255)) return null;
    s = s.slice(0, -v4[1].length) + `${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const part = (h: string) => (h ? h.split(":") : []);
  const head = part(halves[0]);
  const tail = halves.length === 2 ? part(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const all = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (all.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return all.map((g) => parseInt(g, 16));
}

function ipv6Public(ip: string): boolean {
  const g = ipv6Groups(ip);
  if (!g) return false;
  if (g.every((x) => x === 0)) return false; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false; // ::1 loopback
  // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d): judge the IPv4 inside.
  const v4 = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return ipv4Public(v4);
  if (g[0] === 0x64 && g[1] === 0xff9b) return ipv4Public(v4);
  if ((g[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((g[0] & 0xff00) === 0xff00) return false; // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false; // documentation
  if (g[0] === 0x0100 && g.slice(1, 4).every((x) => x === 0)) return false; // discard-only
  return (g[0] & 0xe000) === 0x2000; // only global unicast (2000::/3) is public
}

export function isPublicIp(ip: string): boolean {
  return ip.includes(":") ? ipv6Public(ip) : ipv4Public(ip);
}

const isIpLiteral = (host: string) => /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":");

// Names that can only mean something inside a private network.
const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".intranet", ".corp"];

// Looks a name up and returns its IPv4 and IPv6 addresses.
export type Resolver = (host: string) => Promise<string[]>;

// The default resolver: DNS over HTTPS at Cloudflare's public resolver
// (1.1.1.1), because a Worker has no DNS lookup of its own.
export const dohResolve: Resolver = async (host) => {
  const addresses: string[] = [];
  for (const type of ["A", "AAAA"]) {
    const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`;
    const res = await fetch(url, { headers: { Accept: "application/dns-json" }, signal: AbortSignal.timeout(5_000) });
    if (!res.ok) throw new Error(`DNS lookup failed (${res.status}).`);
    const body = await res.json<{ Answer?: { type: number; data: string }[] }>();
    for (const a of body.Answer ?? []) if (a.type === 1 || a.type === 28) addresses.push(a.data);
  }
  return addresses;
};

// transient: the name couldn't be looked up just now (try again later),
// as opposed to an address that is never allowed.
export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string; transient?: true };

// The three checks from the top of this file (1 and 2; 3 is in postSigned).
export async function checkWebhookUrl(raw: string, resolve: Resolver = dohResolve): Promise<UrlCheck> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "The webhook URL is not a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "The webhook URL must use https." };
  if (url.username || url.password) return { ok: false, reason: "The webhook URL must not contain a user name or password." };
  if (url.port && url.port !== "443") return { ok: false, reason: "The webhook URL must use the standard https port." };
  if (raw.length > 500) return { ok: false, reason: "The webhook URL is too long (500 characters at most)." };
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (host === "localhost" || LOCAL_SUFFIXES.some((s) => host.endsWith(s)) || !host.includes(".") && !host.includes(":")) {
    return { ok: false, reason: "The webhook URL must point at a public internet address, not a local name." };
  }
  if (isIpLiteral(host)) {
    return isPublicIp(host) ? { ok: true, url } : { ok: false, reason: "The webhook URL must point at a public internet address, not a private or local one." };
  }
  let addresses: string[];
  try {
    addresses = await resolve(host);
  } catch {
    return { ok: false, reason: "The webhook URL's host name could not be looked up just now. Try again in a moment.", transient: true };
  }
  if (addresses.length === 0) return { ok: false, reason: "The webhook URL's host name has no address.", transient: true };
  if (addresses.some((a) => !isPublicIp(a))) {
    return { ok: false, reason: "The webhook URL's host name points at a private or local address, which is not allowed." };
  }
  return { ok: true, url };
}

export type Fetcher = (input: Request | string | URL, init?: RequestInit) => Promise<Response>;

// One signed POST. Redirects are not followed (check 3), and a slow endpoint
// is given up on after 10 seconds, so one bad receiver can't hold the queue.
export async function postSigned(
  fetcher: Fetcher,
  url: string,
  secret: string,
  id: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ ok: boolean; status: number; text: string }> {
  const raw = JSON.stringify(body);
  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const res = await fetcher(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: {
        "Content-Type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await signWebhook(secret, id, timestamp, raw),
        ...extraHeaders,
      },
      body: raw,
    });
    // Read at most a little of the answer: we only need a challenge echo.
    const text = (await res.text()).slice(0, 2_000);
    return { ok: res.status >= 200 && res.status < 300, status: res.status, text };
  } catch {
    return { ok: false, status: 0, text: "" };
  }
}

// Constant-time comparison, so the time taken doesn't reveal how much matched.
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// The spec's verification handshake, before the first delivery: we POST a
// random challenge, and the endpoint must echo it back. This proves the
// endpoint really wants our events, so no one can turn this server into a
// tool for POSTing at someone else's.
export async function verifyEndpoint(fetcher: Fetcher, url: string, secret: string, subscriptionId: string): Promise<boolean> {
  const challenge = crypto.randomUUID();
  const res = await postSigned(fetcher, url, secret, `verify_${crypto.randomUUID()}`, { type: "verification", challenge }, { "X-MCP-Subscription-Id": subscriptionId });
  if (!res.ok) return false;
  try {
    const echoed = (JSON.parse(res.text) as { challenge?: unknown }).challenge;
    return typeof echoed === "string" && sameText(echoed, challenge);
  } catch {
    return false;
  }
}
