// The Better Auth configuration, in one place.
//
// Better Auth is the *authorization server* for this MCP server: it signs
// people in, asks them to approve an app such as Claude or ChatGPT, and hands
// that app a short-lived access token for /mcp. It keeps its data (users,
// sessions, companies, members, OAuth clients and tokens) in Cloudflare D1.
//
// This file has no Cloudflare imports on purpose: Better Auth's CLI
// (`npx auth generate`) loads it through auth.cli.ts to write the D1 schema,
// and the CLI runs in Node, not in the Workers runtime.
import type { BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { SALES_SCOPES } from "./scope-names";

// Where the auth routes live: /api/auth/sign-in/email, /api/auth/oauth2/token...
export const AUTH_BASE_PATH = "/api/auth";

// The three small pages in pages.ts.
export const SIGN_IN_PAGE = "/sign-in";
export const SELECT_COMPANY_PAGE = "/select-company";
export const CONSENT_PAGE = "/consent";

// Step 16: three sales scopes instead of one (see scopes.ts for which tool
// needs which), plus the standard OpenID ones Claude and ChatGPT request (who
// you are, and a refresh token so you aren't asked to sign in again every hour).
const SCOPES = ["openid", "profile", "email", "offline_access", ...SALES_SCOPES];

export interface AuthSettings {
  // This Worker's public address, e.g. https://learn-mcp-step-17.<you>.workers.dev
  baseURL: string;
  // Signs session cookies and the OAuth query. From .dev.vars or a deployed secret (cf workers secrets update).
  secret: string;
  // The D1 binding. Missing only when the CLI loads this file to write the schema.
  db?: D1Database;
}

// The MCP resource: the exact URL of /mcp. Every token is issued *for* this
// URL (its audience), so a token made for another server is refused here.
export const mcpResource = (baseURL: string) => `${baseURL.replace(/\/$/, "")}/mcp`;

export function authOptions(settings: AuthSettings) {
  const { baseURL, secret, db } = settings;

  return {
    baseURL,
    basePath: AUTH_BASE_PATH,
    secret,
    // Better Auth recognises a D1 binding and talks to it with its SQLite
    // dialect. D1 holds sign-in data only; business data goes to Neon (step 5).
    database: db,
    // Only pages served by this Worker may call the auth routes from a browser.
    trustedOrigins: [baseURL],

    // Email and password: the simplest sign-in, with nothing to set up at
    // Google or GitHub. Step 4's optional SSO adds company sign-in later.
    emailAndPassword: { enabled: true, minPasswordLength: 10 },

    // The jwt() plugin adds a /token route that would turn a browser session
    // into a JWT. We switch it off so the only tokens that reach /mcp are
    // OAuth access tokens issued by mcp() below (Better Auth's MCP docs say so).
    disabledPaths: ["/token"],

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys at
      // /api/auth/jwks, so /mcp can check a token's signature.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants), members and roles. Whoever creates a company is
      // its admin; people they add later are members.
      organization({
        creatorRole: "admin",
        // Step 07: the server sends no email, so an invitation link alone
        // proves nothing. Better Auth only lets a signed-in user accept when
        // their email matches the invitation; this also requires that email
        // to be VERIFIED (see TENANCY.md for the limit this leaves).
        requireEmailVerificationOnInvitation: true,
      }),

      // The OAuth 2.1 server for MCP. It serves the discovery documents,
      // /oauth2/authorize, /oauth2/token and the protected-resource metadata.
      mcp({
        resource: mcpResource(baseURL),
        scopes: SCOPES,
        loginPage: SIGN_IN_PAGE,
        consentPage: CONSENT_PAGE,
        // Access tokens live one hour; the app refreshes them quietly.
        accessTokenExpiresIn: 60 * 60,
        // No grace window for reusing a refresh token: a stolen, already-used
        // refresh token is refused straight away.
        refreshTokenReuseInterval: 0,
        // Dynamic Client Registration (POST /oauth2/register) is kept only as
        // the fallback the 2026-07-28 spec still allows for older clients
        // (MCP Inspector, for one). Claude and ChatGPT use Client ID Metadata
        // Documents instead (cimd() below). Registering an app gives it
        // nothing by itself: the person must still sign in and click Allow.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultScopes: SCOPES,
        clientRegistrationAllowedScopes: SCOPES,
        // Work out "web" or "native" from the redirect URIs, so a local tool
        // such as MCP Inspector (http://localhost:6274/...) can register.
        clientRegistrationDefaultApplicationType: "infer",
        // We build Better Auth once per Worker isolate, so seed the /mcp
        // resource record per process.
        resourceSeedScope: "process",

        // After sign-in, before consent: choose which company this connection
        // is for. The choice is stored on the consent and copied into the
        // token, so tools never take a company ID from the model.
        postLogin: {
          page: SELECT_COMPANY_PAGE,
          // My change (Syeda): skip the picker when there is nothing to pick.
          // Someone in exactly one company, which is already active for this
          // session, goes straight to the consent page. Anyone in two or more
          // companies always sees the picker, so they choose on purpose.
          // Trade-off: one click fewer, but a one-company user no longer sees
          // the company named before they allow access.
          shouldRedirect: async ({ session, isContinuation }) => {
            const activeOrgId = typeof session.activeOrganizationId === "string" ? session.activeOrganizationId : undefined;
            // Coming back from the picker: carry on once a company is active.
            if (isContinuation) return activeOrgId === undefined;
            if (!db || !activeOrgId) return true;
            const { results } = await db
              .prepare(`SELECT organizationId FROM member WHERE userId = ? LIMIT 2`)
              .bind(session.userId)
              .all<{ organizationId: string }>();
            const onlyCompanyIsActive = results.length === 1 && results[0].organizationId === activeOrgId;
            return !onlyCompanyIsActive;
          },
          consentReferenceId: async ({ session }) => {
            const orgId = session.activeOrganizationId;
            if (typeof orgId !== "string" || orgId.length === 0) {
              throw new Error("Choose a company before connecting.");
            }
            return orgId;
          },
        },

        // Put the chosen company in the token as `org_id`. The role is NOT
        // put in the token: /mcp looks it up in D1 on every request, so a
        // removal or demotion takes effect on the next call.
        customAccessTokenClaims: async ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),

      // Client ID Metadata Documents: an app's client_id is a URL to a JSON
      // file describing it (for example https://chatgpt.com/oauth/client.json).
      // Better Auth fetches and checks that file instead of asking the app to
      // register first. See cimd-fetch.ts for how the fetch is kept safe.
      cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
    ],

    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company. A first sign-up gets a personal
          // company, with the new user as its admin.
          after: async (user) => {
            if (!db) return;
            await createPersonalCompany(db, user.id, user.name || user.email);
          },
        },
      },
      session: {
        create: {
          // Start each browser session with the user's first company active,
          // so the company picker has a sensible default.
          before: async (session) => {
            if (!db) return;
            const first = await db
              .prepare(`SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1`)
              .bind(session.userId)
              .first<{ organizationId: string }>();
            if (!first) return;
            return { data: { ...session, activeOrganizationId: first.organizationId } };
          },
        },
      },
    },
  } satisfies BetterAuthOptions;
}

// Two inserts in one D1 batch, so we never end up with a company that has no
// admin. (D1 has no interactive transactions; a batch runs all or nothing.)
async function createPersonalCompany(db: D1Database, userId: string, displayName: string): Promise<void> {
  const orgId = crypto.randomUUID();
  // Better Auth stores dates in SQLite as ISO strings, so we do the same.
  const now = new Date().toISOString();
  const name = `${displayName.slice(0, 80)}'s company`;
  await db.batch([
    db
      .prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`)
      .bind(orgId, name, `personal-${userId}`, now),
    db
      .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)`)
      .bind(crypto.randomUUID(), orgId, userId, now),
  ]);
}
