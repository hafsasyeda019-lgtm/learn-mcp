// The network fetch Better Auth's CIMD plugin uses to read a Client ID
// Metadata Document (and a client's jwks_uri).
//
// Why we write our own: the client_id URL comes from whoever is connecting, so
// a bad actor could point it at something they shouldn't reach through our
// server (SSRF). Better Auth's Node transport pins DNS answers to public
// addresses, but it only runs in Node. On Cloudflare Workers:
// - outbound fetch() goes out through Cloudflare's network and cannot reach
//   private or loopback addresses on our side, so there is no internal network
//   to reach; and
// - the CIMD plugin already refuses client_id URLs that are not HTTPS or that
//   name a private, loopback or link-local host before calling us.
// What is left for us: HTTPS only, no IP-literal hosts, a short timeout, a size
// limit, and never following a redirect (a redirect could send the fetch
// somewhere the URL check never saw).
//
// 304 Not Modified is NOT a redirect: the plugin revalidates a cached document
// with If-None-Match and expects 304 back, so it passes through.

type ClientMetadataResourceFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 5_000;
const MAX_BYTES = 64 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// IPv4 like 10.0.0.1, or IPv6 in brackets like [::1].
const IP_LITERAL = /^(\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:.]+\])$/i;

export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.protocol !== "https:") {
    throw new Error(`Refusing to fetch client metadata over ${url.protocol}; only https is allowed.`);
  }
  if (IP_LITERAL.test(url.hostname)) {
    throw new Error("Refusing to fetch client metadata from an IP address; a public host name is required.");
  }

  const response = await fetch(url, {
    ...init,
    method: "GET",
    // Hand redirects back to us instead of following them.
    redirect: "manual",
    signal: init?.signal ?? AbortSignal.timeout(TIMEOUT_MS),
  });

  if (REDIRECT_STATUSES.has(response.status)) {
    throw new Error(`Client metadata at ${url.href} answered with a redirect (${response.status}); redirects are not followed.`);
  }
  if (response.status === 304) return response;

  // Read at most MAX_BYTES, so a huge document can't tie up the Worker.
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_BYTES) {
    throw new Error(`Client metadata at ${url.href} is too large (${declared} bytes).`);
  }
  const body = await response.arrayBuffer();
  if (body.byteLength > MAX_BYTES) {
    throw new Error(`Client metadata at ${url.href} is too large (${body.byteLength} bytes).`);
  }
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
};
