// Copies the browser build of marked and KaTeX into public/vendor.
// Run after npm install: npm run vendor
import { build } from "esbuild";
import { mkdir, copyFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const nm = path.join(root, "node_modules");
const out = path.join(root, "public", "vendor");

await mkdir(out, { recursive: true });
await copyFile(path.join(nm, "marked/lib/marked.umd.js"), path.join(out, "marked.js"));
await copyFile(path.join(nm, "katex/dist/katex.min.js"), path.join(out, "katex.min.js"));
await copyFile(path.join(nm, "katex/dist/katex.min.css"), path.join(out, "katex.min.css"));
// Only woff2: every browser pib targets supports it, and it is half the weight.
const fontDir = path.join(out, "fonts");
await mkdir(fontDir, { recursive: true });
for (const name of await readdir(path.join(nm, "katex/dist/fonts"))) {
  if (!name.endsWith(".woff2")) continue;
  await copyFile(path.join(nm, "katex/dist/fonts", name), path.join(fontDir, name));
}
await build({
  entryPoints: [path.join(root, "scripts/highlight-entry.js")],
  bundle: true,
  minify: true,
  format: "iife",
  outfile: path.join(out, "highlight.min.js"),
  logLevel: "warning",
});
console.log("vendored marked + katex + highlight.js into public/vendor");
