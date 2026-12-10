// The Better Auth instance this Worker uses.
//
// It is built lazily, once per Worker isolate, on the first request that
// needs it: building it does no I/O, and the D1 binding and secret come from
// the Worker's env. Nothing about any user is kept here between requests;
// all of that lives in D1.
import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { authOptions, mcpResource } from "./auth-options";

function createAuth() {
  const secret = env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("BETTER_AUTH_SECRET is missing or shorter than 32 characters. Set it in .dev.vars (local) or with `cf workers secrets update` (deployed).");
  }
  return betterAuth(authOptions({ baseURL: env.BETTER_AUTH_URL, secret, db: env.AUTH_DB }));
}

export type Auth = ReturnType<typeof createAuth>;

let instance: Auth | undefined;
export function getAuth(): Auth {
  instance ??= createAuth();
  return instance;
}

// The exact URL of /mcp: the audience every access token must carry.
export const MCP_RESOURCE = () => mcpResource(env.BETTER_AUTH_URL);
