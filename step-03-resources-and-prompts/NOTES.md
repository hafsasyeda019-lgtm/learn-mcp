# Step 03 notes: Resources and prompts

**Live MCP URL:** https://learn-mcp-step-03.hafsasyeda019.workers.dev/mcp

The step 02 notes server, now offering the same notes three ways: as **tools** (the model calls them), as **resources** at `note://{id}` (the app or the user attaches them), and through one **prompt**, `summarize_notes` (the user picks it). The notes live in their own KV namespace, `learn-mcp-step-03-notes`, so step 02 keeps its notes while it is graded.

## Files

| File | What it is |
| --- | --- |
| `src/index.ts` | The Worker, the per-request factory, the four notes tools, and the list-changed notice after create and delete |
| `src/notes-resources.ts` | The `note://{id}` resource template: list (newest 50 notes) and read (one note's text) |
| `src/notes-prompts.ts` | The `summarize_notes` prompt with an optional `tag` |
| `src/notes-store.ts` | KV storage helpers (unchanged from step 02) |
| `test/resources-prompts.test.ts` | Creates a note, lists and reads it as a resource, checks "not found", and gets the prompt with and without a tag |

## Watching the list-changed notification (curl)

When `create_note` or `delete_note` changes the notes, the server calls `notify.resourcesChanged()`. That sends `notifications/resources/list_changed` to every open `subscriptions/listen` stream **on the same handler**. The handler's notice board (an in-memory bus) lives inside one copy of the Worker, so a client connected to another copy doesn't hear it. That's fine here: the notice is only a hint to refresh, and every client still gets the current list the next time it asks. (A later step could share notices across copies, for example with a Durable Object.)

Start `npm run dev`, then in a **first** PowerShell window, open a listen stream and leave it running:

```powershell
curl.exe -N http://localhost:8787/mcp -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: subscriptions/listen" --data '{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"subscriptions/listen\",\"params\":{\"notifications\":{\"resourcesListChanged\":true},\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientCapabilities\":{}}}}'
```

It prints `notifications/subscriptions/acknowledged` and waits. In a **second** window, create a note:

```powershell
curl.exe http://localhost:8787/mcp -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: tools/call" -H "Mcp-Name: create_note" --data '{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"create_note\",\"arguments\":{\"title\":\"Curl test\",\"body\":\"Hello from curl\"},\"_meta\":{\"io.modelcontextprotocol/protocolVersion\":\"2026-07-28\",\"io.modelcontextprotocol/clientCapabilities\":{}}}}'
```

The first window then shows `notifications/resources/list_changed`. Press Ctrl+C there to stop it. (Claude checked this under `wrangler dev` on 2026-12-07. An automated test can't hold the stream open in the Vitest pool, so this check is by hand.)

## Tool, resource or prompt? (draft, check it and put it in your own words)

| Feature | Kind | Who picks it | Why |
| --- | --- | --- | --- |
| `list_notes` | Tool | The model | It takes choices the model makes (tag, page size, cursor) and the model needs it to find IDs |
| `get_note` | Tool | The model | The model fetches a note when a task needs it. Kept beside the resource because not every client shows resources |
| `create_note` | Tool | The model | It changes data, and only tools may have side effects |
| `delete_note` | Tool | The model | It changes data permanently; `destructiveHint` lets the host ask first |
| `note://{id}` | Resource | The app or the user | A note is fixed data with an address that a rep attaches on purpose |
| `summarize_notes` | Prompt | The user | A task people repeat, started from a menu with one optional argument |

Possible moves: none needed now. Later, the summary procedure fits better as a skill (step 10).

## Why prompts are rare, and how a skill differs (draft)

- **Who picks it.** A prompt waits for the user to choose it from a menu. A skill is offered to the model, which loads it when the task needs it, so the user doesn't have to know it exists.
- **When it loads.** A prompt's text arrives only when the user runs it. A skill shows the model a short description first and loads the full instructions only when they are needed, which keeps the context small.
- **Across clients.** Clients show prompts in different ways (or not at all), so a prompt can be invisible. A skill is served as a `skill://` resource and read by the model, so it works the same wherever the model can read resources.

## Testing in the clients

Tested on 2026-12-07 (check this matches what you saw, and reword it).

| Client | Prompt (`summarize_notes`) | Note resources (`note://{id}`) | Screenshot |
| --- | --- | --- | --- |
| Claude Desktop | Shown under **+ → Plugins → Summarize my notes**. It asked for the optional `tag`; with `call` Claude used the tools and summarized the one call note, with its note ID | Not shown: the connector appears under **+ → Connectors**, but no notes to attach. The server does list them (checked with `resources/list`), so the client simply doesn't offer them yet | `claude.png` |
| ChatGPT | Not looked for in a menu: I asked in plain words instead, and ChatGPT used the tools | Asked in a message, ChatGPT read the "Call with Ali at Karachi Foods" note through the server | `chatgpt.png` |
| MCP Inspector (v2.18.0) | **Prompts** tab: `summarize_notes` with tag `call` returns the prompt message | **Resources** tab: the three notes listed; reading one shows its text | `claude-2.png`, `claude-3.png` |

What this shows: clients differ in how (and whether) they show resources and prompts, so the tools stay as a route to the same notes that works everywhere.

## Practice questions

Practice: 1 B, 2 A, 3 B, 4 D, 5 A, 6 A, 7 B, 8 C, 9 C, 10 B

Score: 6/10 (missed 1, 4, 5 and 9)

## Reflection

1. I learned about something new, resources, which I never knew about before.
2. The notes part was hard, especially seeing them in Claude, but I got it by following the steps carefully.
3. Next, I will learn to understand and read things by myself.
