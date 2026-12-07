// Proves the server keeps no request state in memory: 20 create_note calls run
// at the same time, and each reply must contain its own title and nobody else's.
import { exports } from "cloudflare:workers";
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

function createNoteCall(id: number, title: string): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "create_note",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: { title, body: `Body for ${title}` },
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: PROTOCOL_VERSION,
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    }),
  });
}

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
  it("answers 20 concurrent create_note calls, each with its own title", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `User${i + 1}`);

    const replies = await Promise.all(
      titles.map(async (title, i) => {
        const response = await exports.default.fetch(createNoteCall(i + 1, title));
        if (response.status !== 200) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
        return readResult(response);
      }),
    );

    const ids = new Set<string>();
    replies.forEach((reply, i) => {
      expect(reply.id).toBe(i + 1);
      expect(reply.error).toBeUndefined();
      const note = reply.result.structuredContent;
      expect(note.title).toBe(titles[i]);
      ids.add(note.id);
      // No other title may appear in this reply. "\\b" (two backslashes) puts a
      // real regex word boundary in the string, so "User1" doesn't match "User12".
      for (const other of titles) {
        if (other !== titles[i]) expect(reply.result.content[0].text).not.toMatch(new RegExp(`\\b${other}\\b`));
      }
    });
    // Every note got its own ID.
    expect(ids.size).toBe(20);
  });
});
