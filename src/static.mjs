// Static shell, manifest, favicon, media files and the theme/version injection
// into index.html.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
import { homedir } from "node:os";
import path from "node:path";

const GLYPH_TERMINAL =
  "M17 665Q0 682 0.0 706.0Q0 730 17.0 747.0Q34 764 58.0 764.0Q82 764 99 747L445 400Q462 384 462.0 360.0Q462 336 445 319L99 -27Q82 -44 58.0 -44.0Q34 -44 17.0 -27.0Q0 -10 0.0 14.0Q0 38 17 54L322 360ZM462 71H981Q1006 70 1022.0 54.0Q1038 38 1038.0 14.0Q1038 -10 1022.0 -27.0Q1006 -44 981 -44H462Q438 -44 421.0 -27.0Q404 -10 404.0 14.0Q404 38 421.0 54.0Q438 70 462 71Z";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".svg": "image/svg+xml",
  ".map": "application/json",
};

const MEDIA_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const IMMUTABLE = "public, max-age=31536000, immutable";
const COMPRESSIBLE = /^(text\/|application\/(json|manifest\+json|javascript)|image\/svg\+xml)/;
const HTML_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
  "font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

// Accept-Encoding negotiator: honours q-values, `*`, and q=0 refusals; ties go
// to Brotli over gzip.
function pickEncoding(req) {
  const raw = String(req.headers["accept-encoding"] || "").toLowerCase();
  if (!raw.trim()) return "";
  const explicit = new Map();
  let wildcard = null;
  for (const part of raw.split(",")) {
    const [token, ...params] = part.split(";").map((v) => v.trim());
    if (!token) continue;
    let q = 1;
    for (const param of params) {
      const m = /^q\s*=\s*(0(?:\.\d+)?|1(?:\.0+)?)$/.exec(param);
      if (m) q = Number(m[1]);
    }
    if (token === "*") wildcard = q;
    else explicit.set(token, q);
  }
  const qOf = (name) => (explicit.has(name) ? explicit.get(name) : wildcard ?? 0);
  const candidates = [
    ["br", qOf("br")],
    ["gzip", qOf("gzip")],
  ].sort((a, b) => b[1] - a[1] || (a[0] === "br" ? -1 : 1));
  return candidates[0][1] > 0 ? candidates[0][0] : "";
}

function matchesIfNoneMatch(header, etag) {
  if (!header) return false;
  const strip = (tag) => String(tag).trim().replace(/^W\//, "");
  const target = strip(etag);
  return String(header)
    .split(",")
    .some((tag) => {
      const t = tag.trim();
      return t === "*" || strip(t) === target;
    });
}

export function createStatic({ publicDir, theme, home = homedir(), mediaRoots } = {}) {
  const dir = path.resolve(publicDir);
  const roots = (mediaRoots || [home, "/tmp"]).map((root) => path.resolve(root));
  const assetVersions = new Map();
  const compressCache = new Map();

  // A URL that changes with the content can be cached forever: the browser then
  // paints from cache on a reload — /new and /resume both reload — instead of
  // waiting for the stylesheet, and an edited file gets a new URL by itself.
  function assetVersion(rel) {
    let st;
    try {
      st = statSync(path.join(dir, rel));
    } catch {
      return "";
    }
    const stamp = `${st.mtimeMs}:${st.size}`;
    const hit = assetVersions.get(rel);
    if (hit && hit.stamp === stamp) return hit.version;
    let version = "";
    try {
      version = createHash("sha1").update(readFileSync(path.join(dir, rel))).digest("base64url").slice(0, 10);
    } catch {}
    assetVersions.set(rel, { stamp, version });
    return version;
  }

  function injectTheme(html) {
    const t = theme.current;
    // `html:root` so that the seated palette beats the fallbacks in style.css,
    // which is loaded after this block. The bare `html` rule is what the first
    // painted frame uses, before style.css has arrived: without it a reload shows
    // the browser's own canvas — and /new and /resume both reload.
    const vars = `html:root{
  --bg:${t.bg};--bg-deep:${t.bgDeep};--bg-raised:${t.bgRaised};
  --fg:${t.fg};--dim:${t.dim};--faint:${t.faint};
  --accent:${t.accent};--sel:${t.sel};--red:${t.red};--green:${t.green};
  ${Object.entries(t.tool)
    .map(([k, v]) => `--tool-${k}:${v};`)
    .join("")}
  ${Object.entries(t.syntax)
    .map(([k, v]) => `--syn-${k}:${v};`)
    .join("")}
  --wash-mix:${t.mode === "light" ? "30%" : "22%"};
  --mono:${t.mono};
}
html{background:${t.bg};color:${t.fg};color-scheme:${t.mode}}`;
    return html
      .replace("/* THEME */", vars)
      .replace('<meta name="theme-color" content="#121212" />', `<meta name="theme-color" content="${t.bg}" />`)
      .replace(/(href|src)="(\/(?:style\.css|app\.js|core\.js|store\.js|vendor\/[^"?]+))"/g, (whole, attr, url) => {
        const version = assetVersion(url.slice(1));
        return version ? `${attr}="${url}?v=${version}"` : whole;
      });
  }

  async function serveStatic(req, res, pathname, version) {
    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const file = path.resolve(dir, rel);
    if (!file.startsWith(dir + path.sep)) return false;
    let body;
    try {
      body = await readFile(file);
    } catch {
      return false;
    }
    const dynamic = rel === "index.html";
    if (dynamic) body = Buffer.from(injectTheme(body.toString("utf8")));
    // Only a URL the page itself asked for by version is immutable.
    const fixed = !dynamic && version && version === assetVersion(rel);

    const rawEtag = `"${createHash("sha1").update(body).digest("base64url").slice(0, 16)}"`;
    const type = MIME[path.extname(file)] || "application/octet-stream";
    const compressible = COMPRESSIBLE.test(type) && body.length >= 1024;
    const chosen = compressible ? pickEncoding(req) : "";
    let payload = body;
    let encoding = "";
    let etag = rawEtag;
    if (chosen) {
      encoding = chosen;
      const cacheKey = `${rel}|${rawEtag}|${chosen}`;
      let cached = compressCache.get(cacheKey);
      if (!cached) {
        cached = (async () => {
          const compressed =
            chosen === "br"
              ? await brotliAsync(body, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } })
              : await gzipAsync(body, { level: 6 });
          return { body: compressed, etag: rawEtag.replace(/"$/, `-${chosen}"`) };
        })();
        if (compressCache.size > 200) compressCache.clear();
        compressCache.set(cacheKey, cached);
        cached.catch(() => compressCache.delete(cacheKey));
      }
      try {
        const variant = await cached;
        payload = variant.body;
        etag = variant.etag;
      } catch {
        payload = body;
        encoding = "";
        etag = rawEtag;
      }
    }
    const baseHeaders = {
      "content-type": type,
      "cache-control": fixed ? IMMUTABLE : "no-cache",
      etag,
      ...(compressible ? { vary: "Accept-Encoding" } : {}),
      ...(encoding ? { "content-encoding": encoding } : {}),
      ...(dynamic ? { "content-security-policy": HTML_CSP } : {}),
    };
    if (matchesIfNoneMatch(req.headers["if-none-match"], etag)) {
      res.writeHead(304, baseHeaders);
      res.end();
      return true;
    }

    // The page names each asset by its content, so a versioned URL never
    // changes and the browser's own cache holds it. No second cache here.
    res.writeHead(200, { ...baseHeaders, "content-length": payload.length });
    res.end(req.method === "HEAD" ? undefined : payload);
    return true;
  }

  // Serve a local image referenced from a reply, so `![alt](/path/to.png)`
  // renders instead of 404. Only image files under the allowed roots.
  async function serveMedia(res, url) {
    const raw = url.searchParams.get("path") || "";
    if (!raw) return false;
    let file;
    try {
      file = await realpath(path.resolve(raw));
    } catch {
      return false;
    }
    if (!roots.some((root) => file === root || file.startsWith(root + path.sep))) return false;
    const ext = path.extname(file).toLowerCase();
    if (!MEDIA_EXTS.has(ext)) return false;
    const type = MIME[ext];
    try {
      const st = await stat(file);
      if (!st.isFile() || st.size > 24 * 1024 * 1024) return false;
      const body = await readFile(file);
      res.writeHead(200, { "content-type": type, "content-length": body.length, "cache-control": "no-store" });
      res.end(body);
      return true;
    } catch {
      return false;
    }
  }

  // Android installs the page as an app from this: its own icon and splash screen,
  // a standalone window. The colors are fixed: the splash belongs to the app, not
  // to whichever theme the desktop happens to run.
  function serveManifest(res) {
    const body = JSON.stringify({
      id: "/",
      name: "pib",
      short_name: "pib",
      description: "pi coding agent in a terminal-like web UI",
      lang: "zh-CN",
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: "#121212",
      theme_color: "#121212",
      icons: [
        { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "monochrome" },
        { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
      ],
    });
    res.writeHead(200, {
      "content-type": "application/manifest+json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(body);
  }

  function serveFavicon(res) {
    // U+F120 (nf-fa-terminal) outline from JetBrainsMono Nerd Font, 1000 upem.
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">` +
      `<g transform="translate(8 8) scale(0.011561 -0.011561) translate(-519 -360)">` +
      `<path d="${GLYPH_TERMINAL}" fill="#ffffff"/>` +
      `</g></svg>`;
    res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" });
    res.end(svg);
  }

  return { assetVersion, injectTheme, serveStatic, serveMedia, serveManifest, serveFavicon };
}
