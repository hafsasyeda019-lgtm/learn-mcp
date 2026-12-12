// Creates this step's Stripe objects in TEST MODE, and saves what they return
// in the git-ignored env files, so no key is ever typed or shown:
//   npm run stripe:setup
// It needs STRIPE_SECRET_KEY (sk_test_...) in .dev.vars, and makes:
//   - the Pro and Team products, each with a monthly price;
//   - the webhook endpoint on the deployed Worker, for the four events it reads.
// It writes the price IDs and the webhook's signing secret to .dev.vars, and
// the full set of deployed secrets to .dev.vars.production. Running it again
// reuses what exists. It refuses a live key.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

const root = path.join(import.meta.dirname, "..");
const DEV = path.join(root, ".dev.vars");
const PROD = path.join(root, ".dev.vars.production");

const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!key.startsWith("sk_test_") || key.includes("replace-with")) {
  console.error("Put your Stripe TEST secret key (sk_test_...) in .dev.vars as STRIPE_SECRET_KEY first. Live keys are refused.");
  process.exit(1);
}

async function stripe(method: "GET" | "POST" | "DELETE", route: string, body?: Record<string, string>): Promise<any> {
  const response = await fetch(`https://api.stripe.com/v1/${route}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: body ? new URLSearchParams(body) : undefined,
  });
  const data: any = await response.json();
  if (!response.ok) throw new Error(`Stripe ${method} ${route.split("?")[0]}: ${data.error?.message ?? response.status}`);
  return data;
}

// Sets NAME=value in an env file, replacing the line if it is there.
function setVar(file: string, name: string, value: string): void {
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const line = `${name}=${value}`;
  const pattern = new RegExp(`^${name}=.*$`, "m");
  writeFileSync(file, pattern.test(text) ? text.replace(pattern, () => line) : `${text.trimEnd()}${text.trim() ? "\n" : ""}${line}\n`);
}
const readVar = (file: string, name: string): string | undefined => {
  const value = existsSync(file) ? parseEnv(readFileSync(file, "utf8"))[name] : undefined;
  return value && !value.includes("replace-with") ? value : undefined;
};

// The amounts match the words in src/plans.ts. A lookup key finds the price again.
const PLANS = [
  { env: "STRIPE_PRICE_PRO", lookup: "stockroom_step20_pro", name: "Stockroom Pro", cents: "4900" },
  { env: "STRIPE_PRICE_TEAM", lookup: "stockroom_step20_team", name: "Stockroom Team", cents: "19900" },
];
const secrets: Record<string, string> = { STRIPE_SECRET_KEY: key };
for (const plan of PLANS) {
  const found = await stripe("GET", `prices?active=true&lookup_keys[]=${plan.lookup}`);
  const price = found.data[0] ?? (await stripe("POST", "prices", {
    currency: "usd",
    unit_amount: plan.cents,
    "recurring[interval]": "month",
    lookup_key: plan.lookup,
    "product_data[name]": plan.name,
  }));
  secrets[plan.env] = price.id;
  console.log(`${plan.name}: ${price.id}`);
}

const base = readFileSync(path.join(root, "cloudflare.config.ts"), "utf8").match(/production:\s*\{[\s\S]*?url:\s*"([^"]+)"/)?.[1];
if (!base) throw new Error("No production url in cloudflare.config.ts.");
const url = `${base}/billing/webhook`;
const existing = (await stripe("GET", "webhook_endpoints?limit=100")).data.filter((e: { url: string }) => e.url === url);
let signing = existing.length === 1 ? readVar(PROD, "STRIPE_WEBHOOK_SECRET") : undefined;
if (!signing) {
  // Stripe shows a signing secret only once, at creation. If ours is lost,
  // replace the endpoint (only ones with exactly this step's URL).
  for (const e of existing) await stripe("DELETE", `webhook_endpoints/${e.id}`);
  const events = ["checkout.session.completed", "checkout.session.async_payment_succeeded", "customer.subscription.updated", "customer.subscription.deleted"];
  const made = await stripe("POST", "webhook_endpoints", { url, ...Object.fromEntries(events.map((e, i) => [`enabled_events[${i}]`, e])) });
  signing = made.secret as string;
}
secrets.STRIPE_WEBHOOK_SECRET = signing;
console.log(`Webhook endpoint: ${url}`);

for (const [name, value] of Object.entries(secrets)) {
  setVar(DEV, name, value);
  setVar(PROD, name, value);
}
// The deployed Worker's own two secrets, never the local ones.
for (const name of ["BETTER_AUTH_SECRET", "CONFIRM_STATE_KEY"]) {
  if (!readVar(PROD, name)) setVar(PROD, name, randomBytes(32).toString("base64url"));
}
console.log("Saved to .dev.vars and .dev.vars.production (both git-ignored). No secret was printed.");
