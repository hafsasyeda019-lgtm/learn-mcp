/// <reference types="vite/client" /> // types for import.meta.glob (Vite reads the source files at build time)
// Step 16, risks 8, 10 and 11 in SECURITY.md:
//   - every tool call leaves one audit line: who, which company, which app,
//     which tool, the result and how long, but never arguments or secrets;
//   - no secret or token appears in logs, errors or tool results, or in the code;
//   - every /mcp call is rate limited per user (429 past the limit).
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { callToolAs, callToolOnceAs, connectUser, mcpRequest, seedCompany, type Connected } from "./helpers";

let user: Connected;
beforeAll(async () => {
  user = await connectUser({ name: "Audit User" });
  await seedCompany(user.orgId);
});

// Every console line written while `fn` runs.
async function captureLogs(fn: () => Promise<unknown>): Promise<{ lines: string[]; result: unknown }> {
  const lines: string[] = [];
  const keep = (...a: unknown[]) => void lines.push(a.map(String).join(" "));
  const spies = [vi.spyOn(console, "log").mockImplementation(keep), vi.spyOn(console, "error").mockImplementation(keep), vi.spyOn(console, "warn").mockImplementation(keep)];
  try {
    const result = await fn();
    return { lines, result };
  } finally {
    for (const s of spies) s.mockRestore();
  }
}
const auditLines = (lines: string[]) =>
  lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).filter((e) => e.audit === true);

afterEach(() => vi.restoreAllMocks());

describe("the audit log", () => {
  it("writes one line per tool call: company, user, app, tool, result, time; never the arguments", async () => {
    const secretSearch = "Customer-Name-That-Must-Not-Be-Logged";
    const { lines } = await captureLogs(() => callToolAs(user.token, "list_products", { search: secretSearch }));
    const entries = auditLines(lines);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ audit: true, org: user.orgId, user: user.userId, tool: "list_products", outcome: "ok" });
    expect(typeof entries[0].client).toBe("string");
    expect(entries[0].ms).toBeGreaterThanOrEqual(0);
    expect(Object.keys(entries[0]).sort()).toEqual(["at", "audit", "client", "ms", "org", "outcome", "requestId", "tool", "user"]);
    expect(lines.join("\n")).not.toContain(secretSearch);
  });

  it("records refusals and confirmations too", async () => {
    const { lines } = await captureLogs(() => callToolOnceAs(user.token, "update_company_settings", { po_approval_limit: 30000 }));
    expect(auditLines(lines)[0]).toMatchObject({ tool: "update_company_settings", outcome: "error" }); // "Confirmation needed" (fallback)
  });
});

describe("secrets stay secret", () => {
  it("no token, signing secret, confirmation key or database password appears in logs or tool results", async () => {
    const dbPassword = new URL(env.DATABASE_URL).password;
    const secrets = [user.token, env.BETTER_AUTH_SECRET, env.CONFIRM_STATE_KEY, dbPassword].filter((s) => s && s.length >= 8);
    const { lines, result } = await captureLogs(async () => [
      await callToolAs(user.token, "list_my_companies", {}),
      await callToolAs(user.token, "get_company_settings", {}),
      await callToolOnceAs(user.token, "remove_member", { email: "nobody@example.com" }),
      await callToolAs(user.token, "get_purchase_order", { po_ref: "NOPE-0000" }),
    ]);
    const everything = lines.join("\n") + JSON.stringify(result);
    for (const secret of secrets) expect(everything).not.toContain(secret);
  });

  it("no secret is written in the source code", () => {
    // Every source file, as text (Vite reads them at build time).
    const files = import.meta.glob(["../src/**/*.ts", "../scripts/**/*.ts", "../cloudflare.config.ts"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    expect(Object.keys(files).length).toBeGreaterThan(10);
    const leaks: string[] = [];
    for (const [file, text] of Object.entries(files)) {
      if (/postgres(ql)?:\/\/[^:\s"'`]+:[^@\s"'`$]{6,}@/.test(text) && !/replace-with/.test(text)) leaks.push(`${file}: connection string with a password`);
      if (/\b(sk|rk)_(live|test)_[A-Za-z0-9]{10,}/.test(text)) leaks.push(`${file}: Stripe key`);
      if (/BETTER_AUTH_SECRET\s*[:=]\s*["'][^"']{16,}["']/.test(text)) leaks.push(`${file}: hard-coded BETTER_AUTH_SECRET`);
    }
    expect(leaks).toEqual([]);
  });
});

describe("rate limit on every call", () => {
  it("answers 429 with Retry-After once a user passes the per-minute limit, and the next user is unaffected", async () => {
    const busy = await connectUser({ name: "Busy" });
    let limited: Response | undefined;
    for (let i = 0; i < 130 && !limited; i++) {
      const response = await exports.default.fetch(mcpRequest(busy.token, "tools/list"));
      if (response.status === 429) limited = response;
      else await response.body?.cancel();
    }
    expect(limited?.status).toBe(429);
    expect(limited?.headers.get("Retry-After")).toBe("60");
    const other = await exports.default.fetch(mcpRequest(user.token, "tools/list"));
    expect(other.status).toBe(200);
  });
});
