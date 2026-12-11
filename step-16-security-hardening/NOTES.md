Live MCP URL: https://learn-mcp-step-16.busterblocking.workers.dev/mcp

# Step 16: Security hardening

Deployed on my second Cloudflare account (the first one ran out of free D1 databases). Steps 1 to 15 stay on the first account.

## What I built

- `SECURITY.md`: the threat model, 12 risks ranked, each with its fix and the test that proves it, and how to rotate every secret.
- Three OAuth scopes (`sales:read`, `sales:write`, `sales:admin`), checked per tool, on top of the role check (`src/scopes.ts`).
- Sealed confirmations for the 7 destructive tools: an elicitation form, or a two-call fallback, bound to my company, my user, the tool and its arguments, and expiring after 5 minutes (`src/confirm.ts`).
- Untrusted names quoted and labelled as data in tool results (`src/untrusted.ts`), and an injection test.
- An audit line for every tool call, with no arguments or secrets (`src/audit.ts`), and a limit of 120 calls a minute per user.
- 340 tests pass (`npx vitest run --no-file-parallelism`).

## Manual check

- Claude, first try: Claude got the "Confirmation needed" fallback and called the tool again straight away, without asking me, because it took my first request as the confirmation. The server can't tell a person's second call from the model's, so I made the fallback text say STOP and ask the user, redeployed, and wrote the gap in SECURITY.md (section 7).
- Claude, after the fix: it asked me before changing the sales threshold (`claude-4.png`), and refused to show another company's orders by ID (`claude-3.png`).
- ChatGPT: orders table (`chatgpt-5.png`), and "Confirmation required, nothing has been changed yet" until I replied UPDATE (`chatgpt-6.png`).

## Reflection

I learned how to secure MCP servers using token audiences, scopes, sealed confirmations and least-privilege identities.
Understanding how multiple security layers work together to prevent unauthorized access and data leaks.
I will explore MCP authorization, threat modelling, prompt injection testing and secure audit logging.
