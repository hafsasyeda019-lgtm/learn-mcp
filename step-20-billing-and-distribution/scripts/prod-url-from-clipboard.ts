// Puts the step-20 Neon branch's connection string into .dev.vars without
// showing it anywhere:
//   1. Neon console > branch step-20 > Connect > Copy snippet
//   2. npm run setup:prod-url
// It reads the clipboard (Windows), checks it is a Neon owner string for
// another branch than DATABASE_URL, switches to the direct host and full
// certificate checks, saves it as PROD_DATABASE_URL and prints only the host.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

const clipboard = execFileSync("powershell.exe", ["-NoProfile", "-Command", "Get-Clipboard -Raw"], { encoding: "utf8" });
const found = clipboard.match(/postgres(?:ql)?:\/\/[^\s'"]+/)?.[0];
if (!found) stop("The clipboard has no postgresql:// address. Press Copy snippet in Neon's Connect window, then run this again.");
const url = new URL(found);
if (url.username !== "neondb_owner" || !url.password || url.password.includes("*")) {
  stop("That is not the owner's full address. In Neon's Connect window pick the role neondb_owner, then press Copy snippet (it copies the hidden password too).");
}
const host = url.host.replace("-pooler", "");
if (!host.endsWith(".neon.tech")) stop(`Unexpected host ${host}: this should be a neon.tech address.`);

const file = path.join(import.meta.dirname, "..", ".dev.vars");
const text = readFileSync(file, "utf8");
const step19 = readFileSync(path.join(import.meta.dirname, "..", "..", "step-19-generative-ui-dashboard", ".dev.vars"), "utf8");
const step18 = readFileSync(path.join(import.meta.dirname, "..", "..", "step-18-deploy-and-test", ".dev.vars"), "utf8");
if (text.match(/^DATABASE_URL=(.*)$/m)?.[1].includes(host)) stop("That is the main (dev) branch. Pick the branch step-20 in Neon's Connect window and copy again.");
if (step19.includes(host)) stop("That is step 19's branch. Pick the branch step-20 in Neon's Connect window and copy again.");
if (step18.includes(host)) stop("That is one of step 18's branches. Pick the branch step-20 in Neon's Connect window and copy again.");

const line = `PROD_DATABASE_URL=postgresql://${url.username}:${url.password}@${host}/neondb?sslmode=verify-full`;
writeFileSync(file, text.replace(/^PROD_DATABASE_URL=.*$/m, () => line));
console.log(`Saved PROD_DATABASE_URL for host ${host}. You can clear the clipboard now.`);
