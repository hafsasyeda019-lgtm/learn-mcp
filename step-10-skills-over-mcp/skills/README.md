# Skills served by this server (step 10)

These folders are the skills the server serves through the Skills over MCP
extension (`io.modelcontextprotocol/skills`). They are versioned here, next to
the tools they use, and bundled into the Worker as text (see the `rules` in
`wrangler.jsonc`).

- `monthly-sales-review/` is the SHARED skill: every company gets the same
  file. It must never hold any company's data, and it uses only tools that are
  already scoped to the caller's company.
- `company-playbook` has no folder: the server builds it for each company from
  that company's row in the Neon table `company_playbooks` (see
  `src/playbook.ts`), and serves it only to that company's users.

The extension has no version field. A client notices a change because each
file's SHA-256 digest changes, and then asks the user to approve the skill
again. `test/skills.test.ts` checks that every tool a skill names still exists.
