// HTTP routing: protocol prefix normalization, security admission, health,
// sessions, media and the static shell. Session behaviour lives in the pool.

import { json, parseUrl, readJson } from "./http-util.mjs";
import { normalizeApiPath, PROTOCOL_VERSION } from "./protocol.mjs";

export function createHttpApp({
  pool,
  store,
  staticAssets,
  security,
  instance,
  cwd,
  getPort = () => 0,
  startedAt = Date.now(),
  isShuttingDown = () => false,
  onShutdown = () => {},
  stallWatch = { stats: () => ({}) },
  version = "0.4.0",
} = {}) {
  async function route(req, res) {
    // Baseline hardening headers for every response (static and JSON alike).
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("cross-origin-resource-policy", "same-origin");
    res.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=()");
    const url = parseUrl(req.url);
    if (!url) return json(res, 400, { ok: false, error: "bad request url" });
    if (!security.hostAllowed(req)) return json(res, 403, { ok: false, error: "host not allowed" });
    // Every write comes from the page, and the page sends its Origin.
    if (req.method === "POST" && !security.sameOrigin(req)) {
      return json(res, 403, { ok: false, error: "origin not allowed" });
    }
    if (req.method === "POST" && security.isCrossSite(req)) {
      return json(res, 403, { ok: false, error: "cross-site request" });
    }
    let pathname;
    try {
      pathname = decodeURIComponent(normalizeApiPath(url.pathname));
    } catch {
      // malformed escapes are decoded leniently below as a bad path
      return json(res, 400, { ok: false, error: "bad request path" });
    }
    // Health and shutdown stay reachable while draining so the CLI can watch
    // the lease it owns instead of guessing from pid liveness.
    if (isShuttingDown() && pathname !== "/api/health" && pathname !== "/api/shutdown") {
      return json(res, 503, { ok: false, error: "shutting down" });
    }

    // One URL per session; the shell is the same at every one of them, and it
    // never spawns pi. A GET is a paint, not an action.
    const page = /^\/s\/([^/]+)\/?$/.exec(pathname);
    if (req.method === "GET" && (pathname === "/" || (page && pool.sessionIdPattern.test(page[1])))) {
      return staticAssets.serveStatic(req, res, "/", url.searchParams.get("v"));
    }

    if (req.method === "GET" && pathname === "/favicon.svg") {
      return staticAssets.serveFavicon(res);
    }

    if (req.method === "GET" && pathname === "/manifest.webmanifest") {
      return staticAssets.serveManifest(res);
    }

    if (req.method === "GET" && pathname === "/api/health") {
      return json(res, 200, {
        v: PROTOCOL_VERSION,
        ok: !isShuttingDown(),
        shuttingDown: isShuttingDown(),
        instance,
        pid: process.pid,
        supervisor: Number(process.env.PIB_SUPERVISOR_PID) || null,
        cwd,
        port: getPort(),
        version,
        uptimeMs: Date.now() - startedAt,
        sessions: pool.stats().live,
        runtimes: pool.stats(),
        index: store.stats(),
        eventLoop: stallWatch.stats(),
        memory: { rss: process.memoryUsage().rss },
      });
    }

    if (req.method === "POST" && pathname === "/api/shutdown") {
      const body = await readJson(req, res);
      if (!body) return;
      if (body.token !== instance) return json(res, 403, { ok: false, error: "bad token" });
      json(res, 200, { ok: true });
      setTimeout(() => onShutdown(0), 10);
      return;
    }

    if (pathname === "/api/sessions") {
      if (req.method === "GET") return pool.handleSessions(req, res);
      if (req.method === "POST") return pool.handleMint(req, res);
    }

    if (req.method === "GET" && pathname === "/api/search") {
      if (security.isCrossSite(req)) return json(res, 403, { ok: false, error: "cross-site request" });
      const q = url.searchParams.get("q") || "";
      const limit = Number(url.searchParams.get("limit") || 30);
      try {
        const results = await store.search(q, { limit: Number.isFinite(limit) ? limit : 30 });
        return json(res, 200, { v: PROTOCOL_VERSION, ok: true, query: q, results });
      } catch (e) {
        return json(res, 500, { ok: false, error: String(e.message || e) });
      }
    }

    if (req.method === "POST" && pathname === "/api/session/delete") {
      return pool.handleDeleteSession(req, res);
    }

    const sessionMatch = /^\/api\/s\/([^/]+)(\/.*)?$/.exec(pathname);
    if (sessionMatch) {
      const id = sessionMatch[1];
      const sub = sessionMatch[2] || "/";
      if (!pool.sessionIdPattern.test(id)) return json(res, 400, { ok: false, error: "bad session id" });
      if (!pool.isSessionMethod(sub, req.method)) return json(res, 404, { ok: false, error: "not found" });
      // A cross-site <img>/fetch to localhost must not spawn a pi child. Same-
      // origin pages, same-site local pages and non-browser clients (no header)
      // still pass.
      if (security.isCrossSite(req)) return json(res, 403, { ok: false, error: "cross-site request" });
      const rt = await pool.getRuntime(id);
      if (!rt) {
        if (sub === "/events") return pool.missingSession(res);
        return json(res, 404, { ok: false, error: "session not found" });
      }
      return pool.handleSessionRoute(rt, req, res, url, sub);
    }

    if (req.method === "GET" && pathname === "/api/media") {
      if (await staticAssets.serveMedia(res, url)) return;
      res.writeHead(404, { "content-type": "text/plain", "cache-control": "no-store" });
      res.end("not found");
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      if (await staticAssets.serveStatic(req, res, pathname, url.searchParams.get("v"))) return;
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  }

  return { route };
}
