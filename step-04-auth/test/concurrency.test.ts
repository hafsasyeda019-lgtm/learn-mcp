// Proves the server keeps no request state in memory: 20 create_note calls run
// at the same time, and each reply must contain its own title and nobody else's.
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectUser, mcpRequest, readResult } from "./helpers";

let token: string;
beforeAll(async () => {
  token = (await connectUser()).token;
});

const createNoteCall = (title: string) =>
  mcpRequest(token, "tools/call", { name: "create_note", arguments: { title, body: `Body for ${title}` } }, "create_note");

describe("stateless server", () => {
  it("answers 20 concurrent create_note calls, each with its own title", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `User${i + 1}`);

    const replies = await Promise.all(
      titles.map(async (title, i) => {
        const response = await exports.default.fetch(createNoteCall(title));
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
