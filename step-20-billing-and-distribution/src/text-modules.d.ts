// Step 10: the skills in skills/ ship inside the Worker as plain text. Since
// step 12, Vite bundles them: an import ending in "?raw" gives the file's text.
declare module "*.md?raw" {
  const text: string;
  export default text;
}
