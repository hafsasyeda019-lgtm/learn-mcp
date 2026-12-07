// Step 01: a minimal remote MCP server on Cloudflare Workers.
//
// Two lifetimes matter here:
// - The handler below is created ONCE, when the Worker's isolate starts. It
//   holds no request data, so sharing it between requests is safe.
// - The factory (`buildServer`) runs on EVERY request and returns a brand-new
//   McpServer. Nothing about one request can leak into another, because no
//   request state ever lives in module scope.
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const SERVER_INFO = { name: "learn-mcp-step-01", version: "0.1.0" };

// ---- Schemas: one Zod schema gives the TS type, the runtime check and the JSON Schema.

const greetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("The name of the person to greet, for example \"Hafsa\"."),
});

const greetOutput = z.object({
  greeting: z.string().describe("The greeting text."),
});

const getTimeInput = z.object({
  timezone: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "An IANA time zone name such as \"Asia/Karachi\" or \"Europe/London\". Leave it out to get UTC.",
    ),
});

const getTimeOutput = z.object({
  timezone: z.string().describe("The IANA time zone the time is shown in."),
  localTime: z.string().describe("The current date and time in that zone, human readable."),
  iso: z.string().describe("The same instant in ISO 8601 UTC format."),
});

// Returns true if the runtime recognises the IANA time zone name.
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

// ---- The factory: builds a fresh server and registers the tools, once per request.

function buildServer(): McpServer {
  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Say hello to a person by name. Use this when the user asks you to greet someone or say hello. Not for questions about time.",
      inputSchema: greetInput,
      outputSchema: greetOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom's MCP server.` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time, optionally in a given IANA time zone (for example \"Asia/Karachi\" for Lahore or Karachi). Use this whenever the user asks what time or date it is somewhere.",
      inputSchema: getTimeInput,
      outputSchema: getTimeOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      if (!isValidTimeZone(zone)) {
        // A clear, recoverable error the model can act on (ask again with a valid zone).
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA time zone. Try a name like "Asia/Karachi", "America/New_York" or "UTC".`,
            },
          ],
        };
      }
      const now = new Date();
      const output = {
        timezone: zone,
        localTime: new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now),
        iso: now.toISOString(),
      };
      return {
        content: [{ type: "text", text: `It is ${output.localTime} in ${zone}.` }],
        structuredContent: output,
      };
    },
  );

  return server;
}

// Created once at module level: it calls `buildServer` for every request.
const mcpHandler = createMcpHandler(buildServer, { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
