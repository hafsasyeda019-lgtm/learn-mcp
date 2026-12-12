// Step 17: the eval set stays in step with the server. evals/cases.json names
// the tool, arguments and widget the model should choose for 30 realistic
// requests. If a tool is renamed, removed or loses its widget, the evals would
// quietly score against a tool that no longer exists, so this test fails
// first, with no model and no API key (it runs in CI on every push).
import { beforeAll, describe, expect, it } from "vitest";
import evalSet from "../evals/cases.json";
import dashboardSet from "../evals/dashboard.json";
import { PANEL_KINDS } from "../src/dashboard";
import { SUMMARY_GROUPS } from "../src/sales-queries";
import { connectUser, rpcAs, seedCompany } from "./helpers";

interface ListedTool {
  name: string;
  inputSchema?: { properties?: Record<string, unknown> };
  annotations?: { readOnlyHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
}

const WIDGET_URI = /^ui:\/\/stockroom\/([a-z-]+)\.html$/;
// The widget page a tool opens, e.g. "sales-chart", or null.
const widgetOf = (t: ListedTool): string | null => t._meta?.ui?.resourceUri?.match(WIDGET_URI)?.[1] ?? null;

let tools = new Map<string, ListedTool>();
beforeAll(async () => {
  const admin = await connectUser({ name: "Eval Admin" });
  await seedCompany(admin.orgId);
  const listed: ListedTool[] = (await rpcAs(admin.token, "tools/list")).result.tools;
  tools = new Map(listed.map((t) => [t.name, t]));
});

describe("the eval set (evals/cases.json)", () => {
  const { cases } = evalSet;

  it("has 30 cases with unique ids, from both a manager and staff", () => {
    expect(cases).toHaveLength(30);
    expect(new Set(cases.map((c) => c.id)).size).toBe(30);
    expect(new Set(cases.map((c) => c.persona))).toEqual(new Set(["manager", "staff"]));
  });

  it.each(cases.map((c) => [c.id, c] as const))("%s expects a tool, arguments and widget the server really has", (_id, c) => {
    const tool = tools.get(c.tool);
    expect(tool, `${c.id}: no tool named ${c.tool}`).toBeDefined();
    for (const alt of c.also_ok ?? []) expect(tools.has(alt), `${c.id}: also_ok names unknown tool ${alt}`).toBe(true);
    const fields = Object.keys(tool!.inputSchema?.properties ?? {});
    for (const arg of Object.keys(c.args)) expect(fields, `${c.id}: ${c.tool} has no argument ${arg}`).toContain(arg);
    expect(widgetOf(tool!), `${c.id}: widget`).toBe(c.widget);
  });

  it("only runs read-only tools in the live run (live: true)", () => {
    const unsafe = cases.filter((c) => c.live && tools.get(c.tool)?.annotations?.readOnlyHint !== true).map((c) => `${c.id} ${c.tool}`);
    expect(unsafe).toEqual([]);
  });
});

// Step 19: the same check for the dashboard's 20 prompts, panels included.
describe("the dashboard eval set (evals/dashboard.json)", () => {
  const cases = dashboardSet.cases as { id: string; tool: string; args: Record<string, unknown>; widget: string | null; live: boolean; panels?: string[]; also_ok?: string[] }[];

  it("has 20 cases with unique ids, half of them for the dashboard", () => {
    expect(cases).toHaveLength(20);
    expect(new Set(cases.map((c) => c.id)).size).toBe(20);
    expect(cases.filter((c) => c.tool === "show_dashboard")).toHaveLength(10);
  });

  it.each(cases.map((c) => [c.id, c] as const))("%s expects a tool, arguments, panels and widget the server really has", (_id, c) => {
    const tool = tools.get(c.tool);
    expect(tool, `no tool named ${c.tool}`).toBeDefined();
    for (const alt of c.also_ok ?? []) expect(tools.has(alt), alt).toBe(true);
    const fields = Object.keys(tool!.inputSchema?.properties ?? {});
    for (const arg of Object.keys(c.args)) expect(fields).toContain(arg);
    expect(widgetOf(tool!)).toBe(c.widget);
    for (const p of c.panels ?? []) {
      const [kind, group] = p.split(":");
      expect(PANEL_KINDS).toContain(kind);
      if (group) expect(SUMMARY_GROUPS).toContain(group);
    }
    if (c.live) expect(tool!.annotations?.readOnlyHint).toBe(true);
  });
});
