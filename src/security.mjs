// HTTP request admission: loopback/host allowlist, same-origin POSTs and
// cross-site fetch refusal. Kept free of route logic so the rules can be
// tested directly.

import { normalizeHostList } from "./protocol.mjs";

export function createSecurity({ allowedHosts = [] } = {}) {
  const allowed = new Set(
    normalizeHostList(allowedHosts).flatMap((h) => {
      const bare = h.startsWith("[") ? h : h.replace(/:\d+$/, "");
      return h === bare ? [bare] : [h, bare];
    }),
  );

  // DNS rebinding defense, applied to every route.
  function hostAllowed(req) {
    const raw = String(req.headers.host || "").toLowerCase();
    const host = raw.startsWith("[") ? raw.slice(0, raw.indexOf("]") + 1) : raw.replace(/:\d+$/, "");
    return host === "127.0.0.1" || host === "localhost" || host.endsWith(".ts.net") || allowed.has(host);
  }

  function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;
    let host;
    try {
      host = new URL(origin).host;
    } catch {
      return false;
    }
    // Compare against the Host the request reached us on, plus hosts explicitly
    // allowed for a proxy that rewrites it. Cross-site POSTs stay blocked.
    const forwarded = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
    return [req.headers.host, forwarded, ...allowed].some((h) => h && String(h).toLowerCase() === host.toLowerCase());
  }

  function isCrossSite(req) {
    return String(req.headers["sec-fetch-site"] || "") === "cross-site";
  }

  return { hostAllowed, sameOrigin, isCrossSite, allowedHosts: [...allowed] };
}
