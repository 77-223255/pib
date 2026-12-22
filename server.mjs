// pib server: composition root. Config -> theme -> session store/pool -> HTTP.
// Session/RPC mechanics live in src/session-pool.mjs, pi transport in
// src/pi-rpc.mjs, storage/index in src/session-store.mjs, HTTP in
// src/http-app.mjs, static assets in src/static.mjs, theme in src/theme.mjs.

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { statSync, truncateSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, formatConfig, sessionDirFromEnv } from "./src/config.mjs";
import { createHttpApp } from "./src/http-app.mjs";
import { createSessionStore } from "./src/session-store.mjs";
import { createStallWatch } from "./src/observability.mjs";
import { clearLease, pathsFor, writeLease } from "./src/lease.mjs";
import { createSecurity } from "./src/security.mjs";
import { createSessionPool } from "./src/session-pool.mjs";
import { createStatic } from "./src/static.mjs";
import { createTheme } from "./src/theme.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, "public");
const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const cfg = loadConfig({ argv, env: process.env });
if (cfg.problems.length) for (const problem of cfg.problems) console.error(`pib: config: ${problem}`);

const CWD = path.resolve(opt("--cwd", process.cwd()));
const HOST = "127.0.0.1";
const PORT = cfg.values.port;
const PI = cfg.values.pi;
const SESSION_DIR = sessionDirFromEnv(process.env);
const paths = pathsFor(process.env);
const LOG_FILE = paths.logFile;
const LOG_LIMIT = 1024 * 1024;
const LEASE_FILE = paths.leaseFile;
// One identity, supplied by the CLI so it can address us before we exist.
const INSTANCE = opt("--token", randomUUID());

const log = (...args) => console.log(...args);

function writeLeaseState(state, port) {
  writeLease(LEASE_FILE, {
    instance: INSTANCE,
    pid: process.pid,
    supervisor: Number(process.env.PIB_SUPERVISOR_PID) || null,
    cwd: CWD,
    port,
    url: `http://${HOST}:${port}`,
    state,
    protocol: 1,
  });
}

function clearOwnLease() {
  clearLease(LEASE_FILE, INSTANCE);
}

const theme = createTheme({ fontOverride: cfg.values.font, log: (line) => console.error(line) });
const store = createSessionStore({
  sessionDir: SESSION_DIR,
  dbPath: paths.indexFile,
  log: (line) => console.error(line),
});
const pool = createSessionPool({
  instance: INSTANCE,
  cwd: CWD,
  pi: PI,
  model: cfg.values.model,
  provider: cfg.values.provider,
  sessionDir: SESSION_DIR,
  sessionIdle: cfg.values.sessionIdle,
  store,
  getTheme: () => theme.current,
  log: console,
});
theme.startWatching((next) => pool.broadcastAll({ type: "theme", theme: next }));

const security = createSecurity({ allowedHosts: cfg.values.allowedHosts });
const staticAssets = createStatic({ publicDir: PUBLIC_DIR, theme });
const stallWatch = createStallWatch({
  thresholdMs: Number(process.env.PIB_STALL_MS || 500),
  log: (line) => console.error(line),
});
const startedAt = Date.now();
let actualPort = PORT;
let shuttingDown = false;

const { route } = createHttpApp({
  pool,
  store,
  staticAssets,
  security,
  instance: INSTANCE,
  cwd: CWD,
  getPort: () => actualPort,
  startedAt,
  isShuttingDown: () => shuttingDown,
  onShutdown: (code) => shutdown(code),
  stallWatch,
  version: "0.3.0",
});

const server = createServer((req, res) => {
  const started = Date.now();
  // One bad request must not take down the server or orphan a pi child.
  route(req, res)
    .catch((err) => {
      console.error("pib: request failed", err);
      try {
        if (!res.headersSent) {
          const body = JSON.stringify({ ok: false, error: "internal error" });
          res.writeHead(500, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
          res.end(body);
        } else res.end();
      } catch {}
    })
    .finally(() => {
      const ms = Date.now() - started;
      if (ms >= Number(process.env.PIB_SLOW_REQUEST_MS || 1000)) {
        console.error(`pib: slow request ${req.method} ${req.url || ""} ${ms}ms`);
      }
    });
});

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  writeLeaseState("stopping", actualPort);
  // A wedged pi must not hold the CLI forever; the lease still names us.
  const deadline = setTimeout(() => {
    pool.forceKill?.();
    clearOwnLease();
    process.exit(code);
  }, 30000);
  deadline.unref?.();
  // Keep listening while pi drains: the CLI reads health to know we are still
  // alive, and closes the listener only after the children are gone.
  await pool.disposeAll({ hold: true, reason: "shutdown" });
  clearTimeout(deadline);
  pool.stopTimers();
  stallWatch.stop();
  theme.stopWatching?.();
  store.close();
  clearOwnLease();
  server.close();
  process.exit(code);
}

const bye = (code) => () => {
  if (shuttingDown) {
    pool.forceKill?.();
    clearOwnLease();
    process.exit(code);
  }
  shutdown(code);
};
process.on("SIGTERM", bye(0));
process.on("SIGINT", bye(0));
process.on("SIGHUP", bye(0));

// Log and keep serving: a stray rejection must not leave pi running without us.
process.on("unhandledRejection", (err) => {
  console.error("pib: unhandled rejection", err);
});
process.on("uncaughtException", (err) => {
  console.error("pib: uncaught exception", err);
});
server.on("clientError", (_err, socket) => socket.destroy());

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") console.error(`pib: port ${actualPort} in use`);
  else console.error(err);
  clearOwnLease();
  stallWatch.stop();
  theme.stopWatching?.();
  store.close();
  process.exit(1);
});

// Keep the CLI's log file from growing without bound across restarts.
try {
  if (statSync(LOG_FILE).size > LOG_LIMIT) truncateSync(LOG_FILE, 0);
} catch {}

server.listen(actualPort, HOST, () => {
  actualPort = server.address().port;
  writeLeaseState("live", actualPort);
  stallWatch.start();
  console.log(`pib: http://${HOST}:${actualPort}  (${CWD})`);
  if (cfg.problems.length) console.error(formatConfig(cfg));
});
