# Step 04 notes: Sign-in with Better Auth and D1

**Live MCP URL:** https://learn-mcp-step-04.f7671825.workers.dev/mcp

> **Server status (15 December 2026):** this server is live again at the URL above. I had deleted its first sign-in database or Hyperdrive connection to stay under Cloudflare's free limit of 10 while building later steps, so I redeployed the same code on a second free Cloudflare account, with its D1 sign-in database and its KV notes store. The old `hafsasyeda019.workers.dev` address no longer works. Accounts made before 15 December are not on this server, so sign up again to test it.

**Defence video:** https://www.loom.com/share/084c43c6d9f94bb0b65cfe1bd973d833

The step 03 notes server, now behind OAuth sign-in. Better Auth runs inside the Worker as the authorization server, with its data (users, sessions, companies, members, OAuth clients and tokens) in its own D1 database, `learn-mcp-step-04-auth`. Every user belongs to a company with a role (`admin` or `member`), and a first sign-up creates a personal company with the new user as its admin. Notes live in their own KV namespace, `learn-mcp-step-04-notes`, under keys that start with the company and the user: `org:<orgId>:user:<userId>:note:<noteId>`.

## Files

| File | What it is |
| --- | --- |
| `src/index.ts` | The Worker: routes, the `/mcp` gate (token check, then a fresh role lookup), the notes tools and the admin-only `list_company_members` tool |
| `src/auth-options.ts` | The Better Auth config: D1, email and password, `jwt()`, `organization()`, `mcp()`, `cimd()`, the company picker and the personal-company hook |
| `src/auth.ts` | Builds the Better Auth instance once per Worker isolate from the env |
| `src/identity.ts` | Turns a verified token into `{ userId, orgId, role, clientId }`, reading the role from D1 on every request |
| `src/pages.ts` | The sign-in, choose-a-company and consent pages, plus their one script file |
| `src/cimd-fetch.ts` | The safe fetcher for Client ID Metadata Documents: https only, no IP hosts, no redirects (304 allowed), 5 s timeout, 64 KB limit |
| `src/notes-store.ts` | KV helpers, now taking the note owner (company and user) |
| `src/notes-resources.ts` | The `note://{id}` resources, scoped to the signed-in user |
| `auth.cli.ts` | Used only by Better Auth's CLI to write the D1 schema |
| `migrations/0001_better_auth.sql` | The D1 tables, generated with `npm run auth:generate` |
| `test/helpers.ts` | Runs the real OAuth flow in tests to get a token for a user |
| `test/auth.test.ts` | 401, discovery, isolation, roles, demotion and removal |
| `test/auth.test.ts` (company page) | The picker is skipped with one company and shown with two |
| `test/cimd-fetch.test.ts` | Redirects (301, 302, 303, 307, 308) refused, 304 passed through |

## How a connection works

1. The app calls `/mcp` with no token and gets **401**. The `WWW-Authenticate` header points to `/.well-known/oauth-protected-resource/mcp`.
2. That document names the authorization server, `…/api/auth`. Its metadata lives at `/.well-known/oauth-authorization-server/api/auth`.
3. The app identifies itself with a **Client ID Metadata Document**: its `client_id` is a URL to a JSON file about it. Claude uses `https://claude.ai/oauth/mcp-oauth-client-metadata`, and ChatGPT uses `https://chatgpt.com/oauth/client.json`. Better Auth fetches and checks that file. Dynamic Client Registration is on only as the fallback the spec still allows (MCP Inspector uses it).
4. The browser goes to `/sign-in`, then `/select-company` (only for someone in two or more companies), then `/consent`. Each step sends back the signed `oauth_query`.
5. The app swaps the code (with PKCE) for an access token. The token is a JWT whose audience is this `/mcp` URL, with the user in `sub`, the chosen company in `org_id`, and the `notes` scope.
6. On every request, `/mcp` checks the token's signature, issuer, audience, expiry and the `notes` scope. Then it looks up the user's membership and role in D1. If the user is no longer in the company, it answers 403.

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Local server at http://localhost:8787 (uses `.dev.vars`) |
| `npm test` | 38 tests in the Workers runtime, with a local D1 and KV |
| `npm run typecheck` | `wrangler types` then `tsc` |
| `npm run auth:generate` | Rewrites `migrations/0001_better_auth.sql` from the plugins (only after changing plugins) |
| `npm run db:migrate:local` / `db:migrate:remote` | Applies the D1 migrations locally / online |
| `npm run deploy` | Publishes the Worker |

## Things that went wrong, and the fix

- **`ZodLazy is not a constructor` at startup.** Two copies of Zod ended up in the bundle (`zod` and `zod/v4`). The fix was `"alias": { "zod/v4": "zod" }` in `wrangler.jsonc`.
- **The CLI couldn't read D1.** `npx auth generate` runs in Node, so `auth.cli.ts` gives it an empty in-memory SQLite database, which uses the same SQL as D1.
- **The new workers.dev URL showed `error code: 1042` for about a minute** after the first deploy. Then it came up on its own.

## My change: skip the company page for one company

I changed the code so users with only one company go directly to the consent page.
Users with two or more companies still see the company selection page.
This saves one click, and all 38 tests passed.

## Security choices 
- The server checks every token to make sure it is valid and has the correct permissions.
- Company and user roles come from trusted data, not from the tool input.
- Admin permission is checked every time someone lists company members.
- The old broadcast was removed because it could share information between different companies.
- Sign-in pages cannot be opened inside another website, preventing fake clicks on Allow.
- Local and online secrets are stored separately and use different values.


## Testing in the clients

| Client | What I did | Result | Screenshot |
| --- | --- | --- | --- |
| MCP Inspector (local) | Connected to `http://localhost:8787/mcp`, signed up, chose my company, allowed | `create_note` saved a note, and `list_company_members` showed me as admin | (none) |
| Claude Desktop | Added the custom connector with name and URL only (no client ID), signed up on the live server | Saved and listed my Karachi Foods note, and showed me as the only member, an admin | `claude.png` |
| ChatGPT desktop | Added the custom connector with OAuth, signed in with the same account | Listed the same note and the same member list | `chatgpt.png` |

## Practice questions

Practice: 1 B, 2 C, 3 D, 4 A, 5 B, 6 C, 7 B, 8 D, 9 C, 10 A

Score: 9/10 (missed 7: the right answer is A, Client ID Metadata Documents)

## Reflection

1. I learned a lot of new things today.
2. The video part was a little difficult, but Claude helped me complete it.
3. I will try to understand the concepts more clearly so that I can explain them confidently on my own next time.
