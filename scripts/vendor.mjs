// Copies the browser build of marked and KaTeX into public/vendor.
// Run after npm install: npm run vendor
import { build } from "esbuild";
import { cp, mkdir, copyFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const nm = path.join(root, "node_modules");
const out = path.join(root, "public", "vendor");

await mkdir(out, { recursive: true });
await copyFile(path.join(nm, "marked/lib/marked.umd.js"), path.join(out, "marked.js"));
await copyFile(path.join(nm, "katex/dist/katex.min.js"), path.join(out, "katex.min.js"));
await copyFile(path.join(nm, "katex/dist/katex.min.css"), path.join(out, "katex.min.css"));
await cp(path.join(nm, "katex/dist/fonts"), path.join(out, "fonts"), { recursive: true });
await build({
  entryPoints: [path.join(root, "scripts/highlight-entry.js")],
  bundle: true,
  minify: true,
  format: "iife",
  outfile: path.join(out, "highlight.min.js"),
  logLevel: "warning",
});
console.log("vendored marked + katex + highlight.js into public/vendor");
