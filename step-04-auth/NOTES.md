# Step 04 notes: Sign-in with Better Auth and D1

**Live MCP URL:** https://learn-mcp-step-04.hafsasyeda019.workers.dev/mcp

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

_(Put this in your own words.)_ Change in `src/auth-options.ts` (`shouldRedirect`): someone in only one company goes straight from sign-in to the consent page. Anyone in two or more companies still sees the picker. Trade-off: one click fewer, but you no longer see the company named before you allow access. Tests: `test/auth.test.ts`, "the company page". Tests now: 38 pass.

## Security choices (draft, check them and put them in your own words)

- Tokens are checked on the server for every call: signature, issuer, audience (this `/mcp` only), expiry and scope.
- The company comes only from the token, and the role comes from D1 on every call. No tool takes a company or user ID.
- The admin check runs inside `list_company_members` on every call. Hiding the tool would not be enough.
- Step 03's "notes changed" broadcast is gone. It reached every connected user, so it told other companies that someone changed something.
- The sign-in pages forbid framing (`frame-ancestors 'none'`), so another site can't trick you into clicking Allow.
- Secrets: `BETTER_AUTH_SECRET` is in `.dev.vars` locally (git-ignored) and a Wrangler secret online, and the two are different.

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
