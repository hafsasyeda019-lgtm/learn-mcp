// ⚠️ A DELIBERATELY BAD tool, kept only for comparison with the real notes
// tools in index.ts. It is never registered on the server (index.ts does not
// import this file), so no client can call it.
//
// What is wrong with it (see tool-design-comparison.md for the full story):
// - the name "notes" says nothing about what it does, and claude.ai's tool
//   search won't match words like "save", "delete" or "remember"
// - there is no description, so the model has to guess
// - one tool does everything through an `action` string, so a harmless list
//   and a permanent delete share one schema and one set of annotations
// - the schema is loose: any action string, any data, no length limits
// - no annotations, so the host can't tell it may delete data
// - errors are cryptic codes, and the result is a raw JSON dump with no
//   structuredContent
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadNotesTool(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    "notes",
    {
      inputSchema: z.object({
        action: z.string(),
        data: z.string().optional(),
      }),
    },
    async ({ action, data }) => {
      if (action === "list") {
        const page = await kv.list();
        return { content: [{ type: "text", text: JSON.stringify(page) }] };
      }
      if (action === "get" || action === "delete") {
        const raw = await kv.get(`note:${data}`);
        if (raw === null) return { content: [{ type: "text", text: '{"error":"ERR_404"}' }] };
        if (action === "delete") await kv.delete(`note:${data}`);
        return { content: [{ type: "text", text: raw }] };
      }
      if (action === "add") {
        await kv.put(`note:${Date.now()}`, data ?? "");
        return { content: [{ type: "text", text: "ok" }] };
      }
      return { content: [{ type: "text", text: '{"error":"ERR_BAD_ACTION"}' }] };
    },
  );
}
