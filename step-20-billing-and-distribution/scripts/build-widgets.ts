// Step 09: builds the React widgets into self-contained HTML pages.
//   npm run build:widgets
// (It also runs on its own before dev, deploy, test and typecheck.)
//
// Each widget in widgets/ becomes ONE HTML file with its JavaScript and CSS
// inlined (vite-plugin-singlefile). It has to be one file: the chat shows the
// widget in a sandboxed frame that may not download anything, so a separate
// .js file or a CDN script would leave a blank box.
//
// The pages are then written into dist/widget-html.ts as plain strings, which
// src/widgets.ts imports. So the Worker, the tests and tsc all see the same
// pages, and no extra Wrangler rule is needed. dist/ is git-ignored.
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

// The page names. Each has widgets/<name>.html and widgets/src/<name>.tsx.
const WIDGETS = ["orders-table", "sales-chart", "order-form", "task-status", "dashboard", "plan"] as const;

const root = path.join(import.meta.dirname, "..");
const widgetsDir = path.join(root, "widgets");
const outDir = path.join(root, "dist", "widgets");

const pages: Record<string, string> = {};
for (const name of WIDGETS) {
  await build({
    root: widgetsDir,
    configFile: false,
    logLevel: "warn",
    plugins: [react(), viteSingleFile()],
    build: {
      outDir,
      // Several builds share one folder, so never wipe it between them.
      emptyOutDir: false,
      rollupOptions: { input: path.join(widgetsDir, `${name}.html`) },
    },
  });
  pages[name] = readFileSync(path.join(outDir, `${name}.html`), "utf8");
  console.log(`Built ${name}.html (${Math.round(pages[name].length / 1024)} KB)`);
}

mkdirSync(path.join(root, "dist"), { recursive: true });
writeFileSync(
  path.join(root, "dist", "widget-html.ts"),
  "// Written by npm run build:widgets. Do not edit, and never commit (dist/ is git-ignored).\n" +
    `export const WIDGET_HTML = ${JSON.stringify(pages)} as const;\n`,
);
console.log("Wrote dist/widget-html.ts");
