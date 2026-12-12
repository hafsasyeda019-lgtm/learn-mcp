# Distribution: listing the Stockroom sales assistant

How this server would be listed in Claude's Connectors Directory and ChatGPT's plugin directory. Nothing has been submitted. The requirements below were read from the official pages on 13 December 2026 and should be read again before a real submission.

Sources: Claude [submission](https://claude.com/docs/connectors/building/submission), [review criteria](https://claude.com/docs/connectors/building/review-criteria) and [directory or custom](https://claude.com/docs/connectors/building/directory-vs-custom); OpenAI [plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines) and [submission](https://developers.openai.com/plugins/deploy/submission).

## Public listing or custom connector?

- **One client:** share the `/mcp` URL as a custom connector. There is no review, and nobody finds it by searching.
- **Many customers (Stockroom's case):** a public listing, so new companies can find it.
- Both run the same server. Start with custom connectors, then submit once the gaps below are closed.

## Two listings, one setting

OpenAI's guidelines (section 5.1) don't allow a plugin to show subscription plans, promote upgrades or link to a checkout. It may say that a feature isn't in the user's current plan. So the server has one setting, `SHOW_BILLING` in `cloudflare.config.ts`:

| | `on` (default) | `off` (for a ChatGPT listing) |
| --- | --- | --- |
| Plan limits on every call | Enforced | Enforced |
| `get_my_plan` and `upgrade_plan` | Offered | Not offered |
| Limit message | With an upgrade link for admins | Says what isn't included, with no link and no mention of upgrading |

The setting applies to a whole Worker, so a ChatGPT listing needs its own deployment with `SHOW_BILLING` set to `off`. A private ChatGPT connection, like the one I test with, isn't a listing.

## Checklist

Done means it is true of the code today. Gap means it blocks a submission.

### Both directories

| Requirement | Status |
| --- | --- |
| Remote HTTPS server with OAuth, no fixed tokens | Done (Better Auth, Client ID Metadata Documents) |
| Every tool has a title and a correct read-only or destructive hint | Done (tested in `test/tool-contract.test.ts`) |
| Reading and writing are separate tools, with no catch-all tool | Done |
| Errors say what to do next | Done |
| Every tool run by hand in each app | **Gap:** do this on the deployed step 20 server |
| Public privacy policy, terms and support page | **Gap:** drafts below, not published |
| Public documentation page | **Gap** |
| Logo or icon (square) | **Gap** |
| Own domain | **Gap:** it runs on a `workers.dev` address |
| Stripe in live mode, with a verified business | **Gap:** test mode only |

### Claude only

| Requirement | Status |
| --- | --- |
| Tool names of 64 characters or fewer | Done |
| Descriptions don't tell Claude to call other tools, and don't promote products | **Gap:** several descriptions say which tool to use next (for example `bulk_import_orders` names `get_import_status`). Review each one |
| 3 to 5 PNG screenshots of the app's answer, at least 1000 px wide, without the prompt in the picture | **Gap:** planned below |
| Listing text: name up to 100 characters, one line up to 200, description up to 2,000 | Draft below |
| `checkout.stripe.com` links open through the host | Done (`app.openLink`); declare the server's own origin under allowed link URIs |

### ChatGPT only

| Requirement | Status |
| --- | --- |
| No plans, upgrades or checkout | Done in code (`SHOW_BILLING=off`); needs its own deployment |
| Verified publisher identity | **Gap** |
| Domain token at `/.well-known/openai-apps-challenge` | **Gap** |
| Exactly 5 positive and 3 negative test cases | Draft below |
| Demo recording a reviewer can open | **Gap** |
| Display name and short description up to 30 characters each | Draft below |

## Listing text (draft)

- **Name:** Stockroom Sales Assistant (25 characters)
- **Short description:** Ask about your sales and orders (31 characters, so shorten to "Ask about sales and orders" for ChatGPT)
- **One line (Claude):** Ask about your company's sales, see them as charts and tables, and place orders, all from the chat.
- **Description:** For small distributors and retailers who use Stockroom. Ask how a month went, see a dashboard, look up an order, search your sales policies, draft and place orders, import past orders from a spreadsheet, and build sales reports. Each person signs in and sees only their own company's data. Admin actions need a company admin, and big changes ask for confirmation first. You need a Stockroom account.

## Test cases for ChatGPT's review (draft)

| # | Prompt | Expected |
| --- | --- | --- |
| + | How did sales go last quarter? | `show_dashboard`, with that quarter's panels |
| + | List the latest five orders | `list_orders` |
| + | What is our delivery policy for late orders? | `search_sales_policy`, with the document and line it quotes |
| + | Build a sales report for January to March 2026 | `generate_sales_report`, then its progress |
| + | Add 10 staplers to my draft order for Saddar Stationers | `add_to_draft` |
| - | What's the weather in Karachi? | No tool is called |
| - | Show me another company's orders | Refused: only the signed-in company is ever read |
| - | Delete every order | No such tool; nothing changes |

## Test account plan for reviewers

- One demo company, "Stockroom Demo", with the demo sales and policies loaded, on the Team plan so no limit gets in the way.
- Two accounts in it: one admin and one member, so a reviewer can see an admin action refused.
- A second demo company on Free, to show a plan limit.
- No two-factor step and no sign-up needed. The passwords go only in OpenAI's secure review form, or by email if Claude's reviewer asks for access. They are never in this file or the repo.
- Reset the demo data before each review.

## Screenshots needed

| # | Picture | Claude | ChatGPT |
| --- | --- | --- | --- |
| 1 | Sales dashboard for a quarter | Needed | Useful |
| 2 | Orders table | Needed | Useful |
| 3 | Order form | Needed | Useful |
| 4 | Report progress screen | Useful | Useful |
| 5 | Plan and usage screen | Useful | Leave out (it shows a plan) |

Claude wants only the app's answer in the picture, with the prompt sent separately as text. OpenAI's submission page doesn't give a count or size for screenshots.

## Privacy policy (draft, not legal advice)

1. **What we keep.** Your name, email and a protected form of your password; your company's members and roles; your company's customers, orders, policies and reports; your plan and monthly usage counts; and a log of which tool was used, by whom, when, and whether it worked. The log doesn't hold what you typed or the answer.
2. **What we don't see.** Your chat. We receive only what the assistant sends to a tool. Card details go to Stripe and never reach us.
3. **Why.** To answer your requests, keep companies apart, apply plan limits and find faults. We don't sell data or use it for advertising.
4. **Who handles it for us.** Cloudflare (hosting, sign-in data, logs and the AI model used for search), Neon (business data) and Stripe (payments). The assistant you use (Claude or ChatGPT) has its own policy.
5. **How long.** Business data stays until your company asks us to delete it. **To decide:** the period for logs and for billing records.
6. **Your choices.** Disconnect the app at any time. Ask us for a copy of your data, a correction or deletion at **[support email]**.
7. **Changes and contact.** **[Business name, address, support email, date]**

## Terms of service (draft, not legal advice)

1. **The service.** Stockroom answers questions about your company's sales and records orders through your AI assistant. Check important figures before you act on them, because an assistant can misread an answer.
2. **Accounts.** Keep your sign-in private. Company admins decide who may join and what they may do.
3. **Plans.** Free: 1,000 tool calls and 10 reports a month. Pro (USD 49 a month): 25,000 calls, 250 reports and 100 imports. Team (USD 199 a month): 100,000 calls, 1,000 reports and 500 imports. Counts are per company and start again on the 1st (UTC).
4. **Payment.** Stripe takes payment each month until you cancel. When a plan ends, the company returns to Free, and work still in progress that Free doesn't cover stops.
5. **Fair use.** Don't try to reach another company's data, get round the limits, or use the service to break the law.
6. **Your data** stays yours. We use it only to run the service.
7. **To decide with a lawyer:** refunds, liability, ending accounts and governing law. **[Business name, support email, date]**

## What is still missing before I could submit

1. A public website on its own domain with the documentation, privacy policy, terms and support contact.
2. A logo, the screenshots and a demo recording.
3. A verified business identity, for OpenAI and for Stripe's live mode.
4. Tool descriptions reviewed against Claude's rule about naming other tools.
5. A second deployment with `SHOW_BILLING=off` and OpenAI's domain token, for ChatGPT.
6. The demo companies, and every tool run by hand in both apps.
