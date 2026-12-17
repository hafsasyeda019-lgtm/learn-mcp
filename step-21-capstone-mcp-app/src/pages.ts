// The three small pages a person sees while connecting this server from
// Claude or ChatGPT:
//
//   1. /sign-in         sign in, or create an account (email and password)
//   2. /select-company  choose which company this connection is for
//   3. /consent         allow (or deny) the app access to your stockroom data
//
// Step 07 adds a fourth page, /accept-invitation?id=..., where someone an
// admin invited (with the invite_member tool) signs in and joins the company.
// Better Auth's accept-invitation endpoint refuses unless the signed-in
// user's email matches the invitation AND is verified (see TENANCY.md).
//
// Better Auth's /oauth2/authorize sends the browser to each page with a
// *signed* query string. The page script sends that query back with each step
// (as `oauth_query`), so Better Auth knows which authorization to continue and
// can tell if anyone tampered with it.
//
// The pages are plain HTML plus one script file (/auth-pages.js), so a strict
// Content-Security-Policy can forbid inline scripts, and `frame-ancestors
// 'none'` stops another site from hiding the consent page in a frame and
// tricking someone into clicking Allow.
import { AUTH_BASE_PATH, CONSENT_PAGE, SELECT_COMPANY_PAGE, SIGN_IN_PAGE } from "./auth-options";

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

const STYLE = `
  body { font-family: system-ui, sans-serif; max-width: 26rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; } label { display: block; margin-top: .8rem; font-size: .9rem; }
  input, select { width: 100%; padding: .5rem; margin-top: .25rem; box-sizing: border-box; font-size: 1rem; }
  button { margin-top: 1rem; padding: .6rem 1rem; font-size: 1rem; cursor: pointer; }
  .muted { color: #57606a; font-size: .9rem; } .error { color: #b42318; min-height: 1.2rem; }
  .row { display: flex; gap: .5rem; } .row button { flex: 1; }
`;

function page(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom Inventory</title><style>${STYLE}</style></head>
<body>${body}<p class="error" id="error" role="alert"></p>
<script src="/auth-pages.js"></script></body></html>`;
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", ...SECURITY_HEADERS } });
}

const signInPage = () =>
  page(
    "Sign in",
    `<h1>Sign in to Stockroom Inventory</h1>
<p class="muted">An app (such as Claude or ChatGPT) wants to use your company's stockroom data. Sign in first.</p>
<form id="sign-in">
  <label>Email <input name="email" type="email" autocomplete="email" required></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" minlength="10" required></label>
  <button type="submit">Sign in</button>
</form>
<details><summary>New here? Create an account</summary>
<form id="sign-up">
  <label>Your name <input name="name" autocomplete="name" required maxlength="80"></label>
  <label>Email <input name="email" type="email" autocomplete="email" required></label>
  <label>Password (at least 10 characters) <input name="password" type="password" autocomplete="new-password" minlength="10" required></label>
  <button type="submit">Create account</button>
</form></details>`,
  );

const selectCompanyPage = () =>
  page(
    "Choose a company",
    `<h1>Choose a company</h1>
<p class="muted">This connection will only see this company's data. To use another company, connect again.</p>
<form id="select-company">
  <label>Company <select name="organizationId" id="companies" required></select></label>
  <button type="submit">Continue</button>
</form>`,
  );

const consentPage = () =>
  page(
    "Allow access",
    `<h1>Allow access?</h1>
<p><strong id="client-name">An app</strong> wants to use the stockroom of the company you chose: see stock, suppliers and purchase orders, and, as you ask it, record stock and make or approve orders. It can do only what your role in the company allows.</p>
<p class="muted">App address: <code id="client-id"></code></p>
<p class="muted">Only allow apps you started connecting yourself.</p>
<div class="row"><button id="deny" type="button">Deny</button><button id="allow" type="button">Allow</button></div>`,
  );

export const ACCEPT_INVITATION_PAGE = "/accept-invitation";

const acceptInvitationPage = () =>
  page(
    "Join a company",
    `<h1>Join a company on Stockroom Inventory</h1>
<p class="muted">An admin invited you. Sign in with the email address the invitation was sent to, then you join their company.</p>
<form id="accept-invitation">
  <label>Email <input name="email" type="email" autocomplete="email" required></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" minlength="10" required></label>
  <button type="submit">Sign in and join</button>
</form>
<p id="joined" class="muted"></p>`,
  );

// The script for all the pages. It only talks to this Worker's own
// /api/auth routes, and it shows client details with textContent, never as
// HTML, because the app's name comes from the app itself.
const PAGE_SCRIPT = `"use strict";
const AUTH = ${JSON.stringify(AUTH_BASE_PATH)};
const showError = (m) => { document.getElementById("error").textContent = m; };

// Keep only the signed part of the query (sig, ba_param and the names it lists),
// as Better Auth's own browser plugin does.
function signedOAuthQuery() {
  const params = new URLSearchParams(location.search);
  const names = new Set(params.getAll("ba_param"));
  if (!params.has("sig") || names.size === 0) return undefined;
  const out = new URLSearchParams();
  for (const [k, v] of params) if (k === "sig" || k === "ba_param" || names.has(k)) out.append(k, v);
  return out.toString();
}

async function call(path, body) {
  const res = await fetch(AUTH + path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data && data.message) || ("Request failed (" + res.status + ")"));
  return data;
}

// Better Auth answers each step with { redirect: true, url } when the browser
// should move on (to the next page, or back to the app with a code).
function follow(data) {
  if (data && data.url) { location.assign(data.url); return true; }
  return false;
}

function onSubmit(id, handler) {
  const form = document.getElementById(id);
  if (!form) return;
  form.addEventListener("submit", async (e) => {
    e.preventDefault(); showError("");
    const button = form.querySelector("button"); button.disabled = true;
    try { await handler(Object.fromEntries(new FormData(form))); }
    catch (err) { showError(err.message); }
    finally { button.disabled = false; }
  });
}

// 1. Sign in / create account.
onSubmit("sign-in", async ({ email, password }) => {
  const data = await call("/sign-in/email", { email, password, oauth_query: signedOAuthQuery() });
  if (!follow(data)) showError("Signed in, but there is no app waiting. Start connecting from Claude or ChatGPT.");
});
onSubmit("sign-up", async ({ name, email, password }) => {
  await call("/sign-up/email", { name, email, password });
  // Then sign in with the same details, which carries on the connection.
  const data = await call("/sign-in/email", { email, password, oauth_query: signedOAuthQuery() });
  if (!follow(data)) showError("Account created. Start connecting from Claude or ChatGPT.");
});

// 2. Choose a company.
const companies = document.getElementById("companies");
if (companies) {
  call("/organization/list").then((orgs) => {
    for (const org of orgs) {
      const option = document.createElement("option");
      option.value = org.id; option.textContent = org.name;
      companies.append(option);
    }
    if (orgs.length === 0) showError("You are not a member of any company yet.");
  }).catch((err) => showError(err.message));
}
onSubmit("select-company", async ({ organizationId }) => {
  await call("/organization/set-active", { organizationId });
  const data = await call("/oauth2/continue", { postLogin: true, oauth_query: signedOAuthQuery() });
  follow(data);
});

// 4. Accept an invitation: sign in (no app is waiting), then join.
onSubmit("accept-invitation", async ({ email, password }) => {
  const invitationId = new URLSearchParams(location.search).get("id") || "";
  if (!invitationId) throw new Error("This link has no invitation id. Ask the admin for a new link.");
  await call("/sign-in/email", { email, password });
  await call("/organization/accept-invitation", { invitationId });
  document.getElementById("joined").textContent = "You joined the company. Reconnect Stockroom Inventory in Claude or ChatGPT and choose it.";
});

// 3. Consent.
const allow = document.getElementById("allow");
if (allow) {
  const clientId = new URLSearchParams(location.search).get("client_id") || "";
  document.getElementById("client-id").textContent = clientId;
  call("/oauth2/public-client?client_id=" + encodeURIComponent(clientId))
    .then((client) => { if (client && client.client_name) document.getElementById("client-name").textContent = client.client_name; })
    .catch(() => {});
  const decide = async (accept) => {
    showError("");
    try { follow(await call("/oauth2/consent", { accept, oauth_query: signedOAuthQuery() })); }
    catch (err) { showError(err.message); }
  };
  allow.addEventListener("click", () => decide(true));
  document.getElementById("deny").addEventListener("click", () => decide(false));
}
`;

// Returns a response for one of our page paths, or undefined for any other path.
export function servePage(request: Request): Response | undefined {
  if (request.method !== "GET") return undefined;
  switch (new URL(request.url).pathname) {
    case SIGN_IN_PAGE:
      return signInPage();
    case SELECT_COMPANY_PAGE:
      return selectCompanyPage();
    case CONSENT_PAGE:
      return consentPage();
    case ACCEPT_INVITATION_PAGE:
      return acceptInvitationPage();
    case "/auth-pages.js":
      return new Response(PAGE_SCRIPT, {
        headers: { "Content-Type": "text/javascript; charset=utf-8", ...SECURITY_HEADERS },
      });
    default:
      return undefined;
  }
}
