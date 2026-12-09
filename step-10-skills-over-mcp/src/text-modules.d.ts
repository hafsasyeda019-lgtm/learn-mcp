// Step 10: Wrangler bundles .md files as plain text (the "rules" in
// wrangler.jsonc), so the skills in skills/ ship inside the Worker.
declare module "*.md" {
  const text: string;
  export default text;
}
