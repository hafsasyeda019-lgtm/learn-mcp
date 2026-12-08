// Step 05: the step 04 server, now answering from a real sales database.
//
// What changed in step 05:
// - Business data lives in Neon Postgres (DATABASE_URL, a secret), designed in
//   third normal form by the migrations in db/migrations. D1 still holds
//   sign-in data only.
// - The KV notes tools, resources and prompt are gone. In their place are three
//   read-only tools over the sales data: describe_schema,
//   answer_business_question and compare_designs.
// - Every query is fixed SQL in sales-queries.ts. The model chooses a named
//   question; it never sends SQL.
// - Each request's identity (user, company, role) still comes from the
//   verified token plus a fresh D1 lookup (identity.ts), never from tool
//   arguments, and every query is scoped to that company.
//
// The tool design from step 02 still applies: names, descriptions and schemas
// are written as prompts for the model; annotations say these tools only read;
// every result has a short text line plus structuredContent; errors say what
// went wrong and what to do next, instead of throwing.
//
// Lifetimes, as before: the handler is created once per isolate, and
// `buildServer` makes a fresh McpServer for every request. No data is kept in
// memory between requests: each query opens and closes its own connection.
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer, type AuthInfo, type McpRequestContext } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { z } from "zod";
import { getAuth, MCP_RESOURCE } from "./auth";
import { MCP_SCOPE } from "./auth-options";
import { resolveIdentity, type Identity } from "./identity";
import { servePage } from "./pages";
import {
  answerQuestion,
  compareDesigns,
  COMPARISONS,
  describeSchema,
  QUESTION_HELP,
  QUESTIONS,
  resultRow,
  tableSchema,
  type ResultRow,
} from "./sales-queries";

const SERVER_INFO = { name: "learn-mcp-step-05", version: "0.5.0" };

// ---- Schemas: one Zod schema gives the TS type, the runtime check and the JSON Schema.

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the form YYYY-MM-DD, for example 2026-11-01.")
  .refine((d) => !Number.isNaN(Date.parse(d)), "Not a real date.");

const describeSchemaInput = z.object({});
const describeSchemaOutput = z.object({
  tables: z.array(tableSchema).describe("The five sales tables with their columns, keys and links."),
});

const questionInput = z.object({
  question: z
    .enum(QUESTIONS)
    .describe("Which business question to answer. " + QUESTIONS.map((q) => `${q}: ${QUESTION_HELP[q]}`).join("; ") + "."),
  from: isoDate.optional().describe("Only count orders on or after this date (YYYY-MM-DD). Leave it out for no start limit."),
  to: isoDate.optional().describe("Only count orders on or before this date (YYYY-MM-DD). Leave it out for no end limit."),
  limit: z.number().int().min(1).max(50).default(12).describe("At most this many rows, 1 to 50. Defaults to 12."),
});
const questionOutput = z.object({
  question: z.enum(QUESTIONS),
  from: z.string().nullable().describe("The start date used, or null for none."),
  to: z.string().nullable().describe("The end date used, or null for none."),
  rows: z.array(resultRow).describe("The answer, one object per row. Money is in the company's currency."),
});

const compareInput = z.object({
  comparison: z
    .enum(COMPARISONS)
    .describe(
      "What to compare between the old flat spreadsheet and the normalized tables: " +
        "cities_per_customer (shops with conflicting cities), revenue_by_city, revenue_by_category (typos and list cells) " +
        "or total_revenue (rows the flat sheet can't add up).",
    ),
});
const compareOutput = z.object({
  comparison: z.enum(COMPARISONS),
  explain: z.string().describe("The design problem this comparison shows."),
  flat: z.array(resultRow).describe("The answer from the flat spreadsheet (staging.flat_sales)."),
  normalized: z.array(resultRow).describe("The answer from the normalized tables."),
  flatRowsSkipped: z.number().int().describe("Flat-sheet rows that couldn't be added up because a cell held a list."),
  differences: z.array(z.string()).describe("Every place the two answers disagree."),
});

// ---- Helpers for results.

// A clear, recoverable error: the model reads the text and can act on it.
function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

// A few rows as plain text lines, for people reading the text result.
function rowsAsText(rows: ResultRow[]): string {
  return rows.map((r) => "- " + Object.entries(r).map(([k, v]) => `${k}: ${v ?? "none"}`).join(", ")).join("\n");
}

// Neon can fail (a network blip, a sleeping branch waking up). Say so plainly.
const DATABASE_ERROR = "The sales database could not be reached just now. Nothing was changed. Try the same call again in a moment.";

// Shown when the company has no sales rows yet (a new company, not seeded).
const NO_DATA =
  "Your company has no sales data yet, so there is nothing to answer from. " +
  "An admin can load the demo sales with: npm run db:seed -- <company id>.";

// ---- Admin-only: the company's members.

const listMembersInput = z.object({});
const memberSchema = z.object({
  name: z.string().describe("The member's display name."),
  email: z.string().describe("The member's email address."),
  role: z.enum(["admin", "member"]).describe("What they may do in the company."),
  joinedAt: z.string().describe("When they joined the company, ISO 8601 UTC."),
});
const listMembersOutput = z.object({
  members: z.array(memberSchema).describe("Everyone in the caller's company, oldest member first."),
});

// The company always comes from the verified identity, never from input.
async function listCompanyMembers(db: D1Database, orgId: string): Promise<z.infer<typeof memberSchema>[]> {
  const { results } = await db
    .prepare(
      `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
       FROM member m JOIN "user" u ON u.id = m.userId
       WHERE m.organizationId = ? ORDER BY m.createdAt LIMIT 200`,
    )
    .bind(orgId)
    .all<{ name: string; email: string; role: string; joinedAt: string }>();
  return results.map((r) => ({ ...r, role: r.role.includes("admin") || r.role.includes("owner") ? "admin" : "member" }));
}

// ---- The factory: builds a fresh server and registers the tools, once per request.
//
// The identity arrives in ctx.authInfo, put there by the /mcp route below
// after it verified the token and looked up the role. If it is missing, the
// request never passed the sign-in check, so we refuse to build a server.
function identityFrom(ctx: McpRequestContext): Identity {
  const identity = ctx.authInfo?.extra?.identity as Identity | undefined;
  if (!identity) throw new Error("No verified identity on this request.");
  return identity;
}

function buildServer(ctx: McpRequestContext): McpServer {
  const server = new McpServer(SERVER_INFO);
  const identity = identityFrom(ctx);
  // Every query below is scoped to this company, from the verified token.
  const orgId = identity.orgId;
  const databaseUrl = env.DATABASE_URL;

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe the sales database's design: its five tables (customers, categories, products, orders, order_items), " +
        "each table's purpose, columns, primary key, foreign keys (links between tables) and unique columns. " +
        "Use this when the user asks how the data is organized, what a table holds, or why the design is normalized. " +
        "It returns the design only, no sales figures; use answer_business_question for figures.",
      inputSchema: describeSchemaInput,
      outputSchema: describeSchemaOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const tables = await describeSchema(databaseUrl);
        const text = tables
          .map((t) => `${t.name}: ${t.purpose} Key ${t.primaryKey}.${t.foreignKeys.length ? " Links: " + t.foreignKeys.join("; ") + "." : ""}`)
          .join("\n");
        return { content: [{ type: "text", text }], structuredContent: { tables } };
      } catch {
        return toolError(DATABASE_ERROR);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of ten fixed business questions from the company's sales data, optionally for a date range: " +
        QUESTIONS.map((q) => `${q} (${QUESTION_HELP[q]})`).join(", ") +
        ". Use this when the user asks about revenue, products, customers, cities, order values or prices, " +
        "for example 'who were our best customers last month?' (best_customers with from and to). " +
        "Pick the closest question; it can't run any other query. Dates are YYYY-MM-DD.",
      inputSchema: questionInput,
      outputSchema: questionOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ question, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`The start date ${from} is after the end date ${to}. Swap them or change one, then try again.`);
      }
      try {
        const rows = await answerQuestion(databaseUrl, orgId, question, { from, to }, limit);
        const period = from || to ? ` (${from ?? "start"} to ${to ?? "today"})` : " (all time)";
        const text =
          rows.length === 0
            ? `No results for ${question}${period}. ${question === "products_never_sold" || question === "inactive_customers" ? "That's good news." : NO_DATA}`
            : `${question}${period}, ${rows.length} row(s):\n${rowsAsText(rows)}`;
        return { content: [{ type: "text", text }], structuredContent: { question, from: from ?? null, to: to ?? null, rows } };
      } catch {
        return toolError(DATABASE_ERROR);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the old spreadsheet with the normalized design",
      description:
        "Run the same question against the company's old flat sales spreadsheet and against the normalized tables, " +
        "and report where the answers differ and why (the update anomaly, typos, and cells holding lists). " +
        "Use this when the user asks why the spreadsheet was a problem, why a customer had two cities, " +
        "or why normalizing the data matters. For ordinary sales figures, use answer_business_question instead.",
      inputSchema: compareInput,
      outputSchema: compareOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ comparison }) => {
      try {
        const result = await compareDesigns(databaseUrl, orgId, comparison);
        if (result.flat.length === 0 && result.normalized.length === 0) return toolError(NO_DATA);
        const text =
          `${result.explain}\n` +
          (result.differences.length ? `Differences:\n- ${result.differences.join("\n- ")}` : "The two designs agree here.") +
          (result.flatRowsSkipped ? `\n${result.flatRowsSkipped} flat-sheet row(s) couldn't be added up because a cell held a list.` : "");
        return { content: [{ type: "text", text }], structuredContent: { comparison, ...result } };
      } catch {
        return toolError(DATABASE_ERROR);
      }
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admins only)",
      description:
        "List everyone in the signed-in user's company, with their role (admin or member) and when they joined. " +
        "Only company admins may use this; for anyone else it returns a 'not allowed' error. " +
        "Use it when an admin asks who is in their company or team.",
      inputSchema: listMembersInput,
      outputSchema: listMembersOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      // The role check runs on the server, on every call. Hiding the tool
      // from members would not be enough: anyone who knows its name can call it.
      if (identity.role !== "admin") {
        return toolError(
          "403 Forbidden: only company admins can list members, and you are a member. Ask an admin of your company if you need this list.",
        );
      }
      try {
        const members = await listCompanyMembers(env.AUTH_DB, identity.orgId);
        const lines = members.map((m) => `- ${m.name} <${m.email}>: ${m.role}`);
        return {
          content: [{ type: "text", text: `Your company has ${members.length} member(s):\n${lines.join("\n")}` }],
          structuredContent: { members },
        };
      } catch {
        return toolError("The member list could not be read just now. Try again in a moment.");
      }
    },
  );

  return server;
}

// Created once at module level: it calls `buildServer` for every request.
const mcpHandler = createMcpHandler(buildServer, { route: "/mcp" });

// ---- The /mcp gate.
//
// requireMcpAuth (from Better Auth's MCP package) checks the bearer token's
// signature against our own signing keys, its issuer, its audience (it must
// be made for THIS /mcp URL) and its expiry. With no valid token it answers
// 401 with a WWW-Authenticate header naming our protected-resource metadata,
// which is how Claude and ChatGPT discover where to sign in.
//
// After that we look the user up in D1 (identity.ts). If they are no longer
// in the company, we answer 403 instead of serving the request.
export async function serveMcp(request: Request, identity: Identity, token: string, expiresAt?: number): Promise<Response> {
  const authInfo: AuthInfo = {
    token,
    clientId: identity.clientId,
    scopes: [],
    expiresAt,
    resource: new URL(MCP_RESOURCE()),
    extra: { identity },
  };
  return mcpHandler.fetch(request, { authInfo });
}

function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32003, message }, id: null }, { status: 403 });
}

let protectedMcp: ((request: Request) => Promise<Response>) | undefined;
function getProtectedMcp() {
  protectedMcp ??= requireMcpAuth(
    getAuth(),
    async (request, claims) => {
      const result = await resolveIdentity(env.AUTH_DB, claims);
      if (!result.ok) return forbidden(result.reason);
      const token = request.headers.get("Authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
      return serveMcp(request, result.identity, token, typeof claims.exp === "number" ? claims.exp : undefined);
    },
    // The token must carry the "sales" scope (the user allowed the app to
    // read their company's sales data). The 401 also names it, so apps know what to ask for.
    { resource: MCP_RESOURCE(), requiredScopes: [MCP_SCOPE] },
  );
  return protectedMcp;
}

// Browser-based MCP clients (such as MCP Inspector) call the discovery
// documents, client registration, the token endpoint and the signing keys
// straight from a web page on another origin, so those answer CORS with "*".
// They use no cookies, so this lets no site act as a signed-in person. The
// sign-in, company and consent routes are NOT in this list: they use the
// session cookie and only accept calls from our own pages.
const PUBLIC_OAUTH_PATHS = ["/api/auth/oauth2/register", "/api/auth/oauth2/token", "/api/auth/oauth2/revoke", "/api/auth/jwks"];
const isPublicOAuthPath = (path: string) => path.startsWith("/.well-known/") || PUBLIC_OAUTH_PATHS.includes(path);
const PUBLIC_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};
function withHeaders(response: Response, headers: Record<string, string>): Response {
  const copy = new Response(response.body, response);
  for (const [k, v] of Object.entries(headers)) copy.headers.set(k, v);
  return copy;
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      // Browsers send a CORS preflight (OPTIONS) without a token; let the MCP
      // handler answer it. Everything else must pass the sign-in check.
      if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
      return getProtectedMcp()(request);
    }

    // Better Auth: sign-in, OAuth endpoints, signing keys and the discovery
    // documents (/.well-known/oauth-protected-resource and
    // /.well-known/oauth-authorization-server/api/auth).
    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      if (isPublicOAuthPath(url.pathname)) {
        if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: PUBLIC_CORS });
        return withHeaders(await getAuth().handler(request), PUBLIC_CORS);
      }
      return getAuth().handler(request);
    }

    // The sign-in, company and consent pages.
    const pageResponse = servePage(request);
    if (pageResponse) return pageResponse;

    return new Response("Stockroom sales MCP server. Connect an MCP client to /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
