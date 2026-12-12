// Step 12: runs the Cloudflare CLI (cf) from this step's node_modules, with
// Node directly and no shell, so arguments such as SQL or JSON arrive exactly
// as written (a Windows shell would split them at spaces and quotes).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");

export function runCf(args: string[]): number {
  const bin = path.join(root, "node_modules", "cf", "bin", "cf");
  const result = spawnSync(process.execPath, [bin, ...args], { stdio: "inherit", cwd: root });
  return result.status ?? 1;
}

// The D1 sign-in database's id, read from cloudflare.config.ts so it lives in
// one place. (`cf d1` commands take the id, not the name.)
// Step 18: one per environment, from the ENVIRONMENTS table.
export function authDbId(env: "production" | "staging" = "production"): string {
  const config = readFileSync(path.join(root, "cloudflare.config.ts"), "utf8");
  const pattern = new RegExp(`${env}:\\s*\\{[\\s\\S]*?authDb:\\s*\\{[^}]*?id:\\s*"([^"]+)"`);
  const id = config.match(pattern)?.[1];
  if (!id || id.toLowerCase().startsWith("replace-with")) {
    console.error(`Put the ${env} D1 database id into ENVIRONMENTS in cloudflare.config.ts first.`);
    process.exit(1);
  }
  return id;
}
