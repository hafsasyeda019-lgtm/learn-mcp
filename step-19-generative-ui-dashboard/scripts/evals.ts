// Step 17: the eval run (book lesson 17.6). Tests prove the code works; this
// proves the MODEL still picks the right tool from our descriptions.
//
//   npm run evals                 both parts below
//   npm run evals -- --choice     part 1 only
//   npm run evals -- --live       part 2 only
//   npm run evals -- --set dashboard   step 19: the 20 prompts of evals/dashboard.json
//                                      instead of the 30 of evals/cases.json
//   npm run evals -- --dry        reads tools/list and checks the setup, calls no model (free)
//
// Part 1, choice only. Reads the tool definitions from the STAGING server's
// tools/list, sends each of the 30 prompts in evals/cases.json to the Claude
// API with those definitions, and records which tool and arguments Claude
// chooses. Nothing runs: the tools are only described to Claude.
//
// Part 2, live. The read-only cases (live: true) go through the Claude API's
// MCP connector with the staging server attached, so Claude really calls the
// tools. Only read-only tools are enabled there (readOnlyHint), so a run can
// never change data. The connector returns no widgets: widgets are checked in
// the manual pass in claude.ai and ChatGPT (evals/manual-pass.md).
//
// Needs, in .dev.vars (never in the code or the chat):
//   ANTHROPIC_API_KEY   from console.anthropic.com (or sign in with `ant auth login`)
//   EVAL_MCP_TOKEN      an access token for the staging server: connect the
//                       MCP Inspector to EVAL_MCP_URL, sign in, and copy the
//                       access token it shows. It expires, so get a fresh one per run.
// Optional: EVAL_MCP_URL (default: this step's deployed /mcp), EVAL_MODEL.
//
// Each run costs a little (about 46 short requests). Results go to
// evals/results/<date>-api.md (a table) and .json.
import Anthropic from "@anthropic-ai/sdk";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";

const root = path.join(import.meta.dirname, "..");
const args = new Set(process.argv.slice(2));
const runChoice = !args.has("--live");
const runLive = !args.has("--choice");
const dry = args.has("--dry");
// Step 19: which eval set to run.
const dashboardSet = process.argv.includes("--set") && process.argv[process.argv.indexOf("--set") + 1] === "dashboard";
const setFile = dashboardSet ? "dashboard.json" : "cases.json";

// Step 18 made staging the default. Step 19 has no staging Worker, so it is production.
const MCP_URL = process.env.EVAL_MCP_URL ?? "https://learn-mcp-step-19.busterblocking.workers.dev/mcp";
const MCP_TOKEN = process.env.EVAL_MCP_TOKEN;
const MODEL = process.env.EVAL_MODEL ?? "claude-opus-5-5";
const PROTOCOL_VERSION = "2026-07-28";

// What the assistant in claude.ai or ChatGPT knows: nothing but the tools.
const SYSTEM =
  "You are the sales assistant for a small distributor that uses Stockroom. " +
  "Use the available tools to answer the user's request. If a tool fits, call it rather than asking a question first.";

interface EvalCase {
  id: string;
  persona: string;
  prompt: string;
  tool: string;
  args: Record<string, unknown>;
  widget: string | null;
  live: boolean;
  also_ok?: string[];
  panels?: string[]; // step 19: show_dashboard panels that must be there, e.g. "chart:month"
}
interface ListedTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
  _meta?: { ui?: { resourceUri?: string } };
}
interface Row {
  id: string;
  part: "choice" | "live";
  prompt: string;
  expected: string;
  chosen: string;
  argsOk: boolean;
  widget: string;
  pass: boolean;
  note: string;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

// tools/list from the staging server, the same request Claude's apps make.
async function listTools(): Promise<ListedTool[]> {
  if (!MCP_TOKEN) fail("Set EVAL_MCP_TOKEN in .dev.vars (see the top of scripts/evals.ts).");
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${MCP_TOKEN}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/list",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: { [PROTOCOL_VERSION_META_KEY]: PROTOCOL_VERSION, [CLIENT_CAPABILITIES_META_KEY]: {} } },
    }),
  });
  if (response.status === 401) fail("The staging server said 401: EVAL_MCP_TOKEN is missing, wrong or expired. Get a fresh one from the MCP Inspector.");
  if (!response.ok) fail(`tools/list failed: HTTP ${response.status}`);
  const text = await response.text();
  // The reply is JSON or a one-event SSE stream.
  const json = text.trimStart().startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
  return JSON.parse(json).result.tools;
}

const widgetOf = (t: ListedTool | undefined) => t?._meta?.ui?.resourceUri?.match(/\/([a-z-]+)\.html$/)?.[1] ?? null;

// Step 19: every expected panel must be among the ones the model picked. A
// chart with no group_by is by month, as the server treats it.
function panelsMatch(expected: string[] | undefined, input: Record<string, unknown>): boolean {
  if (!expected) return true;
  const picked = (Array.isArray(input.panels) ? input.panels : []) as { kind?: string; group_by?: string }[];
  const names = new Set(picked.map((p) => (p.kind === "chart" ? `chart:${p.group_by ?? "month"}` : p.kind)));
  return expected.every((p) => names.has(p));
}

// The expected arguments must appear in the chosen ones. Text matches if it is
// contained, ignoring case ("Noor" matches "Noor Traders"); anything else must
// be equal. Arguments the case doesn't name are free.
function argsMatch(expected: Record<string, unknown>, actual: Record<string, unknown>): boolean {
  return Object.entries(expected).every(([key, want]) => {
    const got = actual[key];
    if (typeof want === "string" && typeof got === "string") return got.toLowerCase().includes(want.toLowerCase());
    return JSON.stringify(got) === JSON.stringify(want);
  });
}

// One request: no forced tool (the model must choose), and if the model
// declines on safety grounds the API retries on a fallback model.
function request(c: EvalCase, extra: Partial<Anthropic.Beta.MessageCreateParamsNonStreaming>): Anthropic.Beta.MessageCreateParamsNonStreaming {
  return {
    model: MODEL,
    max_tokens: 4000,
    system: SYSTEM,
    messages: [{ role: "user", content: c.prompt }],
    tool_choice: { type: "auto" },
    fallbacks: "default",
    ...extra,
    betas: ["server-side-fallback-2026-07-01", ...(extra.betas ?? [])],
  };
}

async function choicePart(client: Anthropic, cases: EvalCase[], tools: ListedTool[]): Promise<Row[]> {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const definitions: Anthropic.Beta.BetaTool[] = tools.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
  }));
  const rows: Row[] = [];
  for (const c of cases) {
    const response = await client.beta.messages.create(request(c, { tools: definitions }));
    const call = response.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    const chosen = call?.name ?? "(no tool)";
    const input = (call?.input ?? {}) as Record<string, unknown>;
    const toolOk = chosen === c.tool || (c.also_ok ?? []).includes(chosen);
    const argsOk = chosen === c.tool ? argsMatch(c.args, input) && panelsMatch(c.panels, input) : toolOk;
    const widget = widgetOf(byName.get(chosen));
    const widgetOk = chosen !== c.tool || widget === c.widget;
    rows.push({
      id: c.id,
      part: "choice",
      prompt: c.prompt.split("\n")[0],
      expected: c.tool,
      chosen,
      argsOk,
      widget: widget ?? "-",
      pass: toolOk && argsOk && widgetOk,
      note: response.stop_reason === "refusal" ? "refused" : call ? JSON.stringify(input).slice(0, 80) : "answered in text",
    });
    console.log(`${c.id} ${rows.at(-1)!.pass ? "PASS" : "FAIL"}  expected ${c.tool}, chose ${chosen}`);
  }
  return rows;
}

async function livePart(client: Anthropic, cases: EvalCase[], tools: ListedTool[]): Promise<Row[]> {
  // Only read-only tools can run through the connector.
  const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
  const configs = Object.fromEntries(readOnly.map((name) => [name, { enabled: true }]));
  const rows: Row[] = [];
  for (const c of cases.filter((x) => x.live)) {
    const response = await client.beta.messages.create(
      request(c, {
        betas: ["mcp-client-2025-11-20"],
        mcp_servers: [{ type: "url", url: MCP_URL, name: "stockroom", authorization_token: MCP_TOKEN }],
        tools: [{ type: "mcp_toolset", mcp_server_name: "stockroom", default_config: { enabled: false }, configs }],
      }),
    );
    const call = response.content.find((b): b is Anthropic.Beta.BetaMCPToolUseBlock => b.type === "mcp_tool_use");
    const result = response.content.find((b): b is Anthropic.Beta.BetaMCPToolResultBlock => b.type === "mcp_tool_result");
    const chosen = call?.name ?? "(no tool)";
    const input = (call?.input ?? {}) as Record<string, unknown>;
    const toolOk = chosen === c.tool || (c.also_ok ?? []).includes(chosen);
    const argsOk = chosen === c.tool ? argsMatch(c.args, input) && panelsMatch(c.panels, input) : toolOk;
    const ran = result ? !result.is_error : false;
    rows.push({
      id: c.id,
      part: "live",
      prompt: c.prompt.split("\n")[0],
      expected: c.tool,
      chosen,
      argsOk,
      widget: "manual pass",
      pass: toolOk && argsOk && ran,
      note: !call ? "answered in text" : ran ? "ran OK" : "tool returned an error",
    });
    console.log(`${c.id} ${rows.at(-1)!.pass ? "PASS" : "FAIL"}  expected ${c.tool}, called ${chosen}${call && !ran ? " (error)" : ""}`);
  }
  return rows;
}

function writeResults(rows: Row[], toolCount: number): void {
  const date = new Date().toISOString().slice(0, 10);
  const resultName = `${date}-${dashboardSet ? "dashboard" : "api"}`;
  const dir = path.join(root, "evals", "results");
  mkdirSync(dir, { recursive: true });
  const score = (part: Row["part"]) => {
    const r = rows.filter((x) => x.part === part);
    return r.length ? `${r.filter((x) => x.pass).length} / ${r.length}` : "not run";
  };
  const md = [
    `# Eval results, ${date} (Claude API)`,
    "",
    `Model ${MODEL}, ${toolCount} tools from ${MCP_URL}.`,
    "",
    `- Choice only: **${score("choice")}**`,
    `- Live, read-only tools through the MCP connector: **${score("live")}**`,
    "",
    "| Case | Part | Prompt | Expected | Chosen | Args | Widget | Result | Note |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map((r) => `| ${r.id} | ${r.part} | ${r.prompt.replace(/\|/g, "/")} | ${r.expected} | ${r.chosen} | ${r.argsOk ? "ok" : "wrong"} | ${r.widget} | ${r.pass ? "PASS" : "FAIL"} | ${r.note.replace(/\|/g, "/")} |`),
    "",
  ].join("\n");
  writeFileSync(path.join(dir, `${resultName}.md`), md);
  writeFileSync(path.join(dir, `${resultName}.json`), JSON.stringify({ date, model: MODEL, server: MCP_URL, rows }, null, 2));
  console.log(`\nChoice ${score("choice")}, live ${score("live")}. Written to evals/results/${resultName}.md`);
}

const { cases } = JSON.parse(readFileSync(path.join(root, "evals", setFile), "utf8")) as { cases: EvalCase[] };
const tools = await listTools();
const missing = cases.filter((c) => !tools.some((t) => t.name === c.tool)).map((c) => `${c.id} ${c.tool}`);
if (missing.length) fail(`The server has no tool for: ${missing.join(", ")}. Deploy this step first, or fix evals/${setFile}.`);
console.log(`${tools.length} tools on ${MCP_URL}; ${cases.length} cases, ${cases.filter((c) => c.live).length} of them live.`);
if (dry) {
  console.log("--dry: setup is fine. No model was called.");
  process.exit(0);
}

const client = new Anthropic(); // ANTHROPIC_API_KEY from .dev.vars, or an `ant auth login` profile
const rows: Row[] = [];
try {
  if (runChoice) rows.push(...(await choicePart(client, cases, tools)));
  if (runLive) rows.push(...(await livePart(client, cases, tools)));
} catch (err) {
  if (err instanceof Anthropic.AuthenticationError) fail("The Claude API refused the key: check ANTHROPIC_API_KEY in .dev.vars.");
  if (err instanceof Anthropic.RateLimitError) fail("Rate limited by the Claude API: wait a minute and run again.");
  if (err instanceof Anthropic.APIError) fail(`Claude API error ${err.status}: ${err.message}`);
  throw err;
}
writeResults(rows, tools.length);

// Step 18: the release gate. CI runs the evals against staging before the
// production approval and stops the release when the pass rate drops below
// EVAL_MIN_PASS_RATE (default 0.9, from step 17's baseline). A failed exit
// code is what blocks the GitHub Actions job, and so the production deploy.
const minPassRate = Number(process.env.EVAL_MIN_PASS_RATE ?? "0.9");
const passRate = rows.length ? rows.filter((r) => r.pass).length / rows.length : 0;
console.log(`Pass rate ${(passRate * 100).toFixed(1)}%, gate ${(minPassRate * 100).toFixed(1)}%.`);
if (passRate < minPassRate) fail(`Pass rate ${(passRate * 100).toFixed(1)}% is below the gate of ${(minPassRate * 100).toFixed(1)}%: the release is blocked.`);
