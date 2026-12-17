// Step 17: what the logs and traces promise (OBSERVABILITY.md).
//   - every tool call writes ONE structured line, with a fixed errorType when
//     it fails, and never the arguments or the error's text;
//   - errors are labelled the same way every time, so they can be counted;
//   - background work can carry the starting span's ids, and a bad trace
//     field in a message is rejected, not trusted.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { errorTypeOfResult, traceRefSchema } from "../src/telemetry";
import { callToolAs, connectUser, seedCompany, type Connected } from "./helpers";

let user: Connected;
beforeAll(async () => {
  user = await connectUser({ name: "Observed User" });
  await seedCompany(user.orgId);
});
afterEach(() => vi.restoreAllMocks());

async function toolCallLines(fn: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
  await fn();
  return lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).filter((e) => e.audit === true);
}

describe("the tool-call log line", () => {
  it("has the fields support needs, and no errorType when the call worked", async () => {
    const [line, ...rest] = await toolCallLines(() => callToolAs(user.token, "list_products", {}));
    expect(rest).toEqual([]);
    expect(line).toMatchObject({ tool: "list_products", org: user.orgId, user: user.userId, outcome: "ok" });
    expect(typeof line.ms).toBe("number");
    expect(typeof line.requestId).toBe("string");
    expect(line).not.toHaveProperty("errorType");
  });

  it("labels a failure with a fixed errorType, without the error's text or the arguments", async () => {
    const [line] = await toolCallLines(() => callToolAs(user.token, "get_purchase_order", { po_ref: "PO-999999" }));
    expect(line).toMatchObject({ tool: "get_purchase_order", outcome: "error", errorType: "not_found" });
    expect(JSON.stringify(line)).not.toContain("PO-999999");
  });

  it("labels input the tool itself refuses as invalid_input", async () => {
    const [line] = await toolCallLines(() => callToolAs(user.token, "record_stock_movement", { sku: "A4-500", kind: "issued", quantity: 100000 }));
    expect(line).toMatchObject({ tool: "record_stock_movement", outcome: "error", errorType: "invalid_input" });
  });

  // A known gap, written down in OBSERVABILITY.md: input the SCHEMA refuses
  // is rejected by the MCP SDK before the tool runs, so it leaves no tool-call
  // line, only the request line. If this test starts failing, the SDK now
  // runs our wrapper first: update OBSERVABILITY.md.
  it("writes no tool-call line when the schema refuses the input (the tool never ran)", async () => {
    const lines = await toolCallLines(() => callToolAs(user.token, "get_purchase_order", { po_ref: "x".repeat(40) }));
    expect(lines).toEqual([]);
  });
});

describe("error labels", () => {
  const err = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
  it.each([
    ["403 Forbidden: only company admins can remove members, and you are a member.", "forbidden"],
    ["No purchase order PO-1 was found in your company. Check it with list_purchase_orders.", "not_found"],
    ["The settings could not be saved just now. Try again in a moment.", "unavailable"],
    ["Another order was saved at the same moment. Try again.", "conflict"],
    ["Only 25 A4 Copy Paper in stock, so 100000 can't go out. Check the number.", "invalid_input"],
    ["Input validation error: Invalid arguments for tool get_purchase_order", "invalid_input"],
    ["PO-2 is received, not waiting for approval, so there is nothing to decide.", "tool_error"],
    ["Confirmation needed. Nothing has been changed yet.\n\nRemove Sara from your company.", "confirmation_required"],
    ["The user didn't confirm, so nothing was changed.", "not_confirmed"],
    ["Nobody with the email sara@example.com is a member of your company. Nobody was removed.", "not_found"],
  ])("%s -> %s", (text, expected) => {
    expect(errorTypeOfResult(err(text))).toBe(expected);
  });
  it("gives no label to a result that worked", () => {
    expect(errorTypeOfResult({ content: [{ type: "text", text: "Done." }] })).toBeUndefined();
  });
});

describe("trace ids in background messages", () => {
  it("accepts W3C-shaped ids and rejects anything else", () => {
    expect(traceRefSchema.safeParse({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" }).success).toBe(true);
    expect(traceRefSchema.safeParse({ traceId: "<script>", spanId: "00f067aa0ba902b7" }).success).toBe(false);
    expect(traceRefSchema.safeParse({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736" }).success).toBe(false);
  });
});
