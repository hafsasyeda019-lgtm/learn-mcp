# Step 02 notes: Designing good tools

**Live MCP URL:** https://learn-mcp-step-02.hafsasyeda019.workers.dev/mcp

The step 01 server, turned into an account-notes toolset for Stockroom's sales reps. The notes are stored in Cloudflare Workers KV (namespace `learn-mcp-step-02-notes`, bound as `NOTES`), never in the Worker's memory, because any copy of the Worker may answer the next call.

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Short summaries, newest first, optional `tag` filter, pages of 1 to 50 with a `cursor` | `readOnlyHint: true` |
| `get_note` | One note in full, by ID; the note text is labelled as data, not instructions | `readOnlyHint: true` |
| `create_note` | Saves a note: `title` (1 to 120), `body` (1 to 5,000), optional `customer`, `tag` from an enum | `readOnlyHint: false`, `destructiveHint: false` |
| `delete_note` | Permanently deletes one note by ID | `destructiveHint: true` |

Every tool returns a short text line plus `structuredContent` that matches an output schema. Errors (a missing note, a bad ID, an empty title, a tag outside the enum, KV not reachable) come back as `isError: true` with a sentence saying what to do next.

## Files

| File | What it is |
| --- | --- |
| `src/index.ts` | The Worker, the per-request factory and the four notes tools |
| `src/notes-store.ts` | KV helpers: the note schema, IDs that sort newest first, list, get, create, delete |
| `src/bad-tool.ts` | A deliberately bad `notes` tool for comparison. Not registered on the server |
| `tool-design-comparison.md` | Why the good tools get called correctly more often |
| `test/notes.test.ts` | Tool list and annotations, create/read/list/delete, paging, tag filter, recoverable errors |
| `test/concurrency.test.ts` | 20 `create_note` calls at once, each reply with its own title |
| `wrangler.jsonc` | Worker `learn-mcp-step-02` and the `NOTES` KV binding |

## How to run, test and deploy

```powershell
cd D:\Panaversity\FDE102\learn-mcp\step-02-tool-design
npm install
npm run typecheck
npm test
npm run deploy
```

## Testing tool selection

I sent the same five prompts, without naming any tool, in one Claude chat and one ChatGPT chat: save a note, list notes, show a note's details, find pricing notes, delete the note.

- **Claude** (claude.ai, custom connector, no sign-in): `claude.png`, `claude-2.png`
- **ChatGPT** (custom MCP server): `chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`

## Things I ran into

- The Claude free plan allows only one custom connector, so I removed the step 01 connector and added step 02. The step 01 server is still live.
- The connector URL must end in `/mcp`. Without it, Claude reported that the server "asked for sign-in" (status 404).

## Practice questions

Practice: 1 B, 2 C, 3 B, 4 B, 5 D, 6 B, 7 D, 8 A, 9 D, 10 D

Marked: 5 out of 10. Missed 2 (A), 3 (C), 4 (D), 5 (A) and 9 (C).

## Reflection

- What I learned: I learned here about tool designing.
- What was hard and how I got past it: The hard part was KV, but I asked Claude to explain it to me and got past it.
- What I will learn next on my own: I will learn to read things on my own.
