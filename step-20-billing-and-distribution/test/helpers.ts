// Shared test helpers. Every request goes through the Worker's real fetch
// handler (exports.default.fetch), inside the Workers runtime, with a local
// D1, so the tests never touch your Cloudflare account. Sales queries go to
// the dev (main) Neon branch: the Worker through the HYPERDRIVE binding (the
// connector role), test setup as the owner (DATABASE_URL). Never step-20.
//
// connectUser() runs the same OAuth flow Claude and ChatGPT run when you add
// the connector: register an app, authorize with PKCE, sign up, sign in,
// choose a company, allow access, and swap the code for an access token.
import { env, exports } from "cloudflare:workers";
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";

export const BASE = "http://localhost:8787";
export const PROTOCOL_VERSION = "2026-07-28";
const REDIRECT_URI = "http://localhost:9999/callback";
const PASSWORD = "correct-horse-battery";

// A tiny cookie jar, standing in for the browser during sign-in.
class Browser {
  private cookies = new Map<string, string>();
  async fetch(path: string, body?: unknown): Promise<Response> {
    const response = await exports.default.fetch(
      new Request(path.startsWith("http") ? path : BASE + path, {
        method: body === undefined ? "GET" : "POST",
        redirect: "manual",
        headers: {
          Cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
          Origin: BASE,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair.indexOf("=");
      this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return response;
  }
  async json(path: string, body?: unknown): Promise<any> {
    const response = await this.fetch(path, body);
    const data = await response.json<any>();
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status} ${JSON.stringify(data)}`);
    return data;
  }
}

// Keep only the signed part of a page's query, as the page script does.
function signedQuery(url: string): string {
  const params = new URL(url, BASE).searchParams;
  const names = new Set(params.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [k, v] of params) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
  return out.toString();
}

const base64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export interface Connected {
  token: string;
  userId: string;
  orgId: string;
  browser: Browser;
}

let userCount = 0;

// Whether the last connectUser() was shown the "Choose a company" page.
export let lastSawCompanyPage = false;

// Signs a new user up (or, with `existingEmail`, signs an existing one in)
// and connects an app for the company named `companyName` (default: the
// user's personal company). Returns the access token the app would get.
// Step 16: by default the app asks for all three sales scopes, as Claude and
// ChatGPT do after the 401; pass `scope` to connect an app with fewer.
export const ALL_SCOPES = "openid profile email offline_access sales:read sales:write sales:admin";
export async function connectUser(options: { name?: string; existingEmail?: string; companyName?: string; scope?: string } = {}): Promise<Connected> {
  const browser = new Browser();
  const email = options.existingEmail ?? `user${++userCount}-${crypto.randomUUID().slice(0, 8)}@example.com`;
  const name = options.name ?? `Test User ${userCount}`;

  // 1. The app registers (MCP Inspector style; Claude and ChatGPT use CIMD).
  const client = await browser.json("/api/auth/oauth2/register", {
    client_name: "test app",
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });

  // 2. The app sends the browser to /oauth2/authorize with a PKCE challenge.
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URL(BASE + "/api/auth/oauth2/authorize");
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT_URI,
    scope: options.scope ?? ALL_SCOPES,
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  })) authorize.searchParams.set(k, v);
  const toSignIn = await browser.fetch(authorize.href);
  const signInUrl = toSignIn.headers.get("location") ?? (await toSignIn.json<any>()).url;

  // 3. The sign-in page: sign up if new, then sign in with the signed query.
  if (!options.existingEmail) await browser.json("/api/auth/sign-up/email", { name, email, password: PASSWORD });
  const toCompany = await browser.json("/api/auth/sign-in/email", { email, password: PASSWORD, oauth_query: signedQuery(signInUrl) });

  // 4. The company page, which only appears for someone in two or more
  //    companies. With one company, sign-in goes straight to consent.
  let toConsent = toCompany;
  lastSawCompanyPage = new URL(toCompany.url, BASE).pathname === "/select-company";
  if (lastSawCompanyPage) {
    const orgs: { id: string; name: string }[] = await browser.json("/api/auth/organization/list");
    const org = options.companyName ? orgs.find((o) => o.name === options.companyName) : orgs[0];
    if (!org) throw new Error(`No company named ${options.companyName}`);
    await browser.json("/api/auth/organization/set-active", { organizationId: org.id });
    toConsent = await browser.json("/api/auth/oauth2/continue", { postLogin: true, oauth_query: signedQuery(toCompany.url) });
  }

  // 5. The consent page: Allow.
  const toApp = await browser.json("/api/auth/oauth2/consent", { accept: true, oauth_query: signedQuery(toConsent.url) });
  const code = new URL(toApp.url).searchParams.get("code");
  if (!code) throw new Error(`No code in ${toApp.url}`);

  // 6. The app swaps the code for tokens.
  const tokenResponse = await exports.default.fetch(
    new Request(BASE + "/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        client_id: client.client_id,
        code_verifier: verifier,
        resource: `${BASE}/mcp`,
      }),
    }),
  );
  const tokens = await tokenResponse.json<any>();
  if (!tokens.access_token) throw new Error(`Token exchange failed: ${JSON.stringify(tokens)}`);
  const claims = JSON.parse(atob(tokens.access_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
  return { token: tokens.access_token, userId: claims.sub, orgId: claims.org_id, browser };
}

let nextId = 1;

// One self-describing 2026-07-28 request: no session, no initialize. The
// protocol version and client capabilities travel in `_meta`, and the
// standard MCP headers repeat the method (and tool name for tools/call).
// Step 14: pass capabilities to declare client support, e.g. the Tasks extension.
export function mcpRequest(token: string | undefined, method: string, params: Record<string, unknown> = {}, name?: string, capabilities: Record<string, unknown> = {}): Request {
  const headers: Record<string, string> = {
    // A real HTTP request always has a Host header; an in-test Request does not.
    Host: "localhost:8787",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (name) headers["Mcp-Name"] = name;
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request(`${BASE}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: { ...params, _meta: { [PROTOCOL_VERSION_META_KEY]: PROTOCOL_VERSION, [CLIENT_CAPABILITIES_META_KEY]: capabilities } },
    }),
  });
}

// The reply may be plain JSON or a one-event SSE stream; read either.
export async function readResult(response: Response): Promise<any> {
  const text = await response.text();
  const json = text.trimStart().startsWith("{")
    ? text
    : text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("");
  return JSON.parse(json);
}

export async function rpcAs(token: string, method: string, params: Record<string, unknown> = {}, name?: string): Promise<any> {
  const response = await exports.default.fetch(mcpRequest(token, method, params, name));
  if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  return readResult(response);
}

// One tools/call, exactly as sent (no confirmation step).
export const callToolOnceAs = (token: string, name: string, args: Record<string, unknown>) =>
  rpcAs(token, "tools/call", { name, arguments: args }, name).then((reply) => reply.result);

// Step 16: destructive tools now ask first. Most tests are about what the tool
// DOES, so this helper plays a user who says yes: if the first call answers
// "Confirmation needed" (the two-call fallback, as these test requests declare
// no elicitation), it calls again with the sealed confirmation it was given.
// test/confirmations.test.ts tests the confirmation itself with callToolOnceAs.
export async function callToolAs(token: string, name: string, args: Record<string, unknown>): Promise<any> {
  const first = await callToolOnceAs(token, name, args);
  const text: string = first?.content?.[0]?.text ?? "";
  const sealed = /^Confirmation needed\.[\s\S]*confirmation: "([^"]+)"/.exec(text)?.[1];
  return sealed ? callToolOnceAs(token, name, { ...args, confirmation: sealed }) : first;
}

// Direct D1 access for test setup (adding someone to a company, removing them).
export const authDb = () => env.AUTH_DB;

// Copies the demo sales into a test company on the Neon test branch, with the
// same SQL as `npm run db:seed`. Each test company is new, so tests never
// share or change each other's rows.
// Step 07: with `enterprise`, into the dedicated enterprise database instead.
export async function seedCompany(orgId: string, enterprise = false): Promise<void> {
  const { Client } = await import("pg");
  const { DEMO_ORG, SEED_STEPS } = await import("../db/seed-steps.ts");
  const client = new Client({ connectionString: enterprise ? env.ENTERPRISE_DATABASE_URL : env.DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    for (const [, sql] of SEED_STEPS) await client.query(sql, [orgId, DEMO_ORG]);
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
  // Step 20: most tests are about what a tool does, not what a plan allows,
  // so a seeded company is on Team. test/billing.test.ts sets its own plans.
  await setPlan(orgId, "team");
}

// Step 20: puts a company on a plan directly, as the owner role. The real
// server only does this from a signed Stripe webhook. Plans always live in
// the shared database, whatever the company's tier.
export async function setPlan(orgId: string, plan: "free" | "pro" | "team"): Promise<void> {
  const { Client } = await import("pg");
  const client = new Client({ connectionString: env.DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query(`INSERT INTO company_plan (org_id, plan) VALUES ($1, $2) ON CONFLICT (org_id) DO UPDATE SET plan = EXCLUDED.plan`, [orgId, plan]);
  } finally {
    await client.end();
  }
  await env.CACHE.delete(`org:${orgId}:plan`);
}

// Runs raw SQL on the dev (main) branch, in one transaction, as either role:
//   "app"    the connector role stockroom_app, exactly what the Worker uses
//   "owner"  neondb_owner (BYPASSRLS), for setup and the query check
// With `tenant`, the company is set the same way forTenant() does it.
// The transaction is always rolled back, so these checks never leave rows.
// Step 07: with `enterprise`, on the dedicated enterprise database instead.
export async function sqlAs<Row = Record<string, unknown>>(
  role: "app" | "owner",
  sql: string,
  params: unknown[] = [],
  tenant?: string,
  enterprise = false,
): Promise<Row[]> {
  const { Client } = await import("pg");
  const url = enterprise
    ? role === "app" ? env.HYPERDRIVE_ENTERPRISE.connectionString : env.ENTERPRISE_DATABASE_URL
    : role === "app" ? env.HYPERDRIVE.connectionString : env.DATABASE_URL;
  const client = new Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    if (tenant) await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
    return (await client.query(sql, params)).rows as Row[];
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end();
  }
}

// Step 08 adds the policy tables (migration 008), so the data matrix and the
// security checks cover them too.
export const BUSINESS_TABLES = ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales", "policy_documents", "policy_passages"] as const;

// Step 07: a shared-tier tenant context for calling forTenant() directly.
export function sharedTenant(c: Pick<Connected, "orgId" | "userId">): import("../src/tenant").TenantContext {
  return { orgId: c.orgId, userId: c.userId, role: "admin", tier: "shared", dbBinding: null, clientId: "test", requestId: crypto.randomUUID() };
}

// Step 07: put a company on the enterprise tier (its own database) in the
// local test D1, the same row `npm run tenant:enterprise` writes.
export async function makeEnterprise(orgId: string): Promise<void> {
  await env.AUTH_DB.prepare(`INSERT INTO tenant (org_id, tier, db_binding) VALUES (?, 'enterprise', 'HYPERDRIVE_ENTERPRISE')`).bind(orgId).run();
}

// Step 07: add an existing user to a company with a role, as an admin's invite would.
export async function addMember(orgId: string, userId: string, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

// Step 08: loads a policy set (db/policies.ts) into a test company with the
// test embedder, and embeds its product descriptions, the same way
// `npm run embed` does, as the owner role with the company set.
export async function loadPolicies(orgId: string, set: import("../db/policies.ts").PolicySet, enterprise = false): Promise<void> {
  const { Client } = await import("pg");
  const { loadPolicySet } = await import("../db/policies.ts");
  const { testEmbedder } = await import("../src/embeddings.ts");
  const client = new Client({ connectionString: enterprise ? env.ENTERPRISE_DATABASE_URL : env.DATABASE_URL });
  client.on("error", () => {});
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await loadPolicySet({ query: async (sql, params = []) => (await client.query(sql, params)).rows }, orgId, set, testEmbedder);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}
