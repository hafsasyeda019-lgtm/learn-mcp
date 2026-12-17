// Step 16, risk 7 in SECURITY.md: every tool input has a limit. A string needs
// a max length (or a fixed format: enum, pattern, uuid, email, date), a number
// a range, an array a max number of items. This walks the JSON Schema each tool
// publishes, so a new tool or field without a limit fails here.
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { callToolOnceAs, connectUser, mcpRequest, readResult, type Connected } from "./helpers";

type Schema = Record<string, any>;

function unbounded(schema: Schema, path: string, out: string[]): void {
  if (!schema || typeof schema !== "object") return;
  for (const key of ["anyOf", "oneOf", "allOf"]) for (const s of schema[key] ?? []) unbounded(s, path, out);
  const types: string[] = [schema.type].flat().filter(Boolean);
  if (schema.enum || schema.const !== undefined) return;
  if (types.includes("string") && schema.maxLength === undefined && !schema.pattern && !schema.format) out.push(`${path}: string with no maxLength`);
  if ((types.includes("number") || types.includes("integer")) && schema.maximum === undefined && schema.exclusiveMaximum === undefined) {
    out.push(`${path}: number with no maximum`);
  }
  if (types.includes("array")) {
    if (schema.maxItems === undefined) out.push(`${path}: array with no maxItems`);
    unbounded(schema.items, `${path}[]`, out);
  }
  if (types.includes("object") || schema.properties) {
    for (const [k, v] of Object.entries(schema.properties ?? {})) unbounded(v as Schema, `${path}.${k}`, out);
    if (schema.additionalProperties && typeof schema.additionalProperties === "object") out.push(`${path}: open-ended object`);
  }
}

let user: Connected;
beforeAll(async () => {
  user = await connectUser();
});

describe("tool inputs are bounded", () => {
  it("every string, number and array in every tool's input schema has a limit", async () => {
    const reply = await readResult(await exports.default.fetch(mcpRequest(user.token, "tools/list")));
    const problems: string[] = [];
    for (const tool of reply.result.tools) unbounded(tool.inputSchema, tool.name, problems);
    expect(problems).toEqual([]);
  });

  it("oversized or malformed input is refused with a clear error, before the tool runs", async () => {
    const tooLong = await callToolOnceAs(user.token, "list_products", { search: "x".repeat(10_000) });
    expect(tooLong.isError).toBe(true);
    const badEmail = await callToolOnceAs(user.token, "remove_member", { email: "not-an-email" });
    expect(badEmail.isError).toBe(true);
    const badId = await callToolOnceAs(user.token, "record_stock_movement", { sku: "'; DROP TABLE products; --", kind: "issued", quantity: 1 });
    expect(badId.isError).toBe(true);
  });
});
