// Proves the server keeps no state between requests: 20 greet calls run at the
// same time, and each reply must contain its own name and nobody else's.
import { exports } from "cloudflare:workers";
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";

// The spec revision this bootcamp follows. (The SDK's LATEST_PROTOCOL_VERSION
// constant still names the older 2025 handshake-era revision.)
const PROTOCOL_VERSION = "2026-07-28";

// Builds one self-describing 2026-07-28 request: no session, no initialize.
// The protocol version and the client's capabilities travel in `_meta`, and
// the standard MCP headers repeat the method and tool name.
function toolCall(id: number, toolName: string, args: Record<string, unknown>): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A real HTTP request always has a Host header; an in-test Request does not,
      // and the handler (rightly) refuses requests without one.
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": toolName,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: args,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: PROTOCOL_VERSION,
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });
}

// The reply may be plain JSON or a one-event SSE stream; read either.
async function readResult(response: Response): Promise<any> {
  const text = await response.text();
  const json = text.trimStart().startsWith("{")
    ? text
    : text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("");
  return JSON.parse(json);
}

describe("stateless server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User${i + 1}`);

    const replies = await Promise.all(
      names.map(async (name, i) => {
        const response = await exports.default.fetch(toolCall(i + 1, "greet", { name }));
        // Show the server's error body if a call is refused, to make failures readable.
        if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
        return readResult(response);
      }),
    );

    replies.forEach((reply, i) => {
      expect(reply.id).toBe(i + 1);
      expect(reply.error).toBeUndefined();
      const greeting: string = reply.result.structuredContent.greeting;
      expect(greeting).toContain(names[i]);
      // No other user's name may appear in this reply. Match whole words so
      // "User1" doesn't count as appearing inside "User12".
      for (const other of names) {
        if (other !== names[i]) expect(greeting).not.toMatch(new RegExp(`\b${other}\b`));
      }
    });
  });

  it("returns a recoverable error for an unknown time zone", async () => {
    const response = await exports.default.fetch(
      toolCall(99, "get_time", { timezone: "Mars/Olympus_Mons" }),
    );
    const reply = await readResult(response);
    expect(reply.result.isError).toBe(true);
  });
});
