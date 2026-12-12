// Step 17: the tool contract. tools/list is what the model reads before it
// picks a tool, so its shape is part of the server's behaviour. These checks
// run over EVERY tool, so a new tool is held to them without anyone
// remembering to add a test:
//   - a real description (the model's only guide to when to use the tool);
//   - annotations that say whether it only reads or can change or delete data;
//   - an object input schema with no company or user ID in it (the company
//     and user come only from the verified token, never from the model).
// They catch a broken shape, not a bad choice: whether the model still picks
// the right tool is what the eval set (evals/, npm run evals) measures.
import { beforeAll, describe, expect, it } from "vitest";
import { connectUser, rpcAs, seedCompany } from "./helpers";

interface ListedTool {
  name: string;
  description?: string;
  inputSchema?: { type?: string; properties?: Record<string, unknown> };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
}

// Field names that would let the model choose whose data a tool touches.
const IDENTITY_FIELDS = /^(org_?id|organi[sz]ation_?id|company_?id|tenant(_?id)?|user_?id|member_?id)$/i;

// Every property name in a JSON Schema, however deeply nested.
function propertyNames(schema: unknown, out: string[] = []): string[] {
  if (!schema || typeof schema !== "object") return out;
  const s = schema as Record<string, unknown>;
  if (s.properties && typeof s.properties === "object") {
    for (const [key, child] of Object.entries(s.properties)) {
      out.push(key);
      propertyNames(child, out);
    }
  }
  for (const key of ["items", "anyOf", "oneOf", "allOf", "additionalProperties"]) {
    const child = s[key];
    if (Array.isArray(child)) child.forEach((c) => propertyNames(c, out));
    else propertyNames(child, out);
  }
  return out;
}

let tools: ListedTool[] = [];
beforeAll(async () => {
  // An admin with every scope sees every tool.
  const admin = await connectUser({ name: "Contract Admin" });
  await seedCompany(admin.orgId);
  tools = (await rpcAs(admin.token, "tools/list")).result.tools;
});

describe("the tool contract (tools/list)", () => {
  it("lists the tools, each name unique and in snake_case", () => {
    expect(tools.length).toBeGreaterThan(20);
    const names = tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name, name).toMatch(/^[a-z][a-z0-9_]{2,63}$/);
  });

  it("gives every tool a description long enough to choose by", () => {
    const short = tools.filter((t) => (t.description ?? "").trim().length < 40).map((t) => t.name);
    expect(short, `tools with a missing or very short description: ${short.join(", ")}`).toEqual([]);
  });

  it("says, for every tool, whether it only reads (readOnlyHint), and for every write whether it destroys (destructiveHint)", () => {
    const missing: string[] = [];
    for (const t of tools) {
      const a = t.annotations ?? {};
      if (typeof a.readOnlyHint !== "boolean") missing.push(`${t.name}: no readOnlyHint`);
      else if (a.readOnlyHint === false && typeof a.destructiveHint !== "boolean") missing.push(`${t.name}: writes, but no destructiveHint`);
      else if (a.readOnlyHint === true && a.destructiveHint === true) missing.push(`${t.name}: read-only and destructive at once`);
    }
    expect(missing).toEqual([]);
  });

  it("takes an object as input, with no company or user ID anywhere in it", () => {
    const problems: string[] = [];
    for (const t of tools) {
      if (t.inputSchema?.type !== "object") problems.push(`${t.name}: input schema is not an object`);
      for (const field of propertyNames(t.inputSchema)) {
        if (IDENTITY_FIELDS.test(field)) problems.push(`${t.name}: input field "${field}"`);
      }
    }
    expect(problems).toEqual([]);
  });
});
