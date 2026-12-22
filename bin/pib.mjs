#!/usr/bin/env node
// pib — start the pib web page, stop it, reload it, inspect its state, run
// diagnostics, check layered config and rebuild the derived session index.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultCacheDir, formatConfig, loadConfig } from "../src/config.mjs";
import { pathsFor, readLease } from "../src/lease.mjs";
import { createSessionStore, rebuildIndex, sessionDirOf } from "../src/session-store.mjs";

const MIN_NODE = [26, 15, 1];
const node = process.versions.node.split(".").map(Number);
if (node[0] < MIN_NODE[0] || (node[0] === MIN_NODE[0] && (node[1] < MIN_NODE[1] || (node[1] === MIN_NODE[1] && node[2] < MIN_NODE[2])))) {
  console.error(`pib: Node ${MIN_NODE.join(".")}+ is required (running ${process.versions.node})`);
  process.exit(1);
}

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SERVER = path.join(ROOT, "server.mjs");
const SUPERVISOR = path.join(ROOT, "src", "supervisor.mjs");
const env = process.env;
const argvAll = process.argv.slice(2);
const command = argvAll[0] || "open";
const cfg = loadConfig({ argv: command === "search" ? [] : argvAll, env });
const CACHE = defaultCacheDir(env);
const paths = pathsFor(env);
const RECORD = paths.leaseFile;
const LOCK = paths.lockDir;
const LOCK_TOUCH = paths.lockTouch;
const LOCK_STALE = 5 * 60 * 1000;
const LOG = paths.logFile;
const INDEX = paths.indexFile;
const BASE_PORT = cfg.values.port;
const JSON_OUT = argvAll.includes("--json");

if (cfg.problems.length) for (const problem of cfg.problems) console.error(`pib: config: ${problem}`);

function usage() {
  console.error(`usage: pib [open|start]    open the pib page (starts it if needed)
       pib stop             stop the running pib and wait for it to finish
       pib reload           stop gracefully, then open a new pib
       pib status [--json]  running state, lease and health as JSON or lines
       pib doctor [--json]  dependencies, config, lease, server and session index
       pib config [check] [--json]  show layered config values and sources
       pib search <query> [--limit n] [--json]   search indexed session messages (stored as JSONL; index derived)
       pib index rebuild    rebuild the derived SQLite session index from JSONL`);
}
if (command === "--help" || command === "-h" || command === "help") {
  usage();
  process.exit(0);
}
if (command === "stop") process.exit((await stop()) ? 0 : 1);
if (command === "reload") {
  if (!(await stop())) process.exit(1);
  if (!(await open())) process.exit(1);
  process.exit(0);
}
if (command === "status") process.exit(await status());
if (command === "doctor") process.exit(await doctor());
if (command === "config") process.exit(config());
if (command === "search") process.exit(await search());
if (command === "index" && argvAll[1] === "rebuild") process.exit(await indexRebuild());
if (command === "index") {
  console.error("usage: pib index rebuild");
  process.exit(2);
}
if (command !== "open" && command !== "start") {
  usage();
  process.exit(2);
}
if (!(await open())) process.exit(1);

// ------------------------------------------------------------------ open

async function open() {
  return withLock(async () => {
    const root = path.parse(process.cwd()).root;
    const cwd = process.cwd() === root ? homedir() : process.cwd();
    for (let attempt = 0; attempt < 4; attempt++) {
      const lease = readLease(RECORD);
      if (!lease) return start(cwd);
      const live = await probe(lease);
      if (live && !live.shuttingDown) {
        // Every run is a new session, like `pi` in a terminal; the server is just
        // the shared pool. Minting before the tab opens means the URL is unique,
        // so the browser cannot focus an older window instead of making a new one.
        const id = await mint(lease.port, cwd);
        const url = id ? `${lease.url}/s/${id}` : lease.url;
        console.log(`pib: ${url}  (${cwd})`);
        return true;
      }
      if (live) {
        // Health stays up through shutdown; the lease is what says the server
        // is leaving. Wait for it to be removed or replaced rather than start
        // a second writer on the same session state.
        if (!(await waitForLeaseChange(lease, "pib: pib is stopping...", 30000))) {
          console.error(`pib: ${lease.instance} is still stopping; try again`);
          return false;
        }
        continue;
      }
      // A stopping lease is authoritative even if health briefly disappears:
      // deleting it would let a second writer start on the same session.
      if (lease.state === "stopping") {
        if (!(await waitForLeaseChange(lease, "pib: pib is stopping...", 30000))) {
          console.error(`pib: ${lease.instance} is still stopping; try again`);
          return false;
        }
        continue;
      }
      // The supervisor may be in its backoff window between a crashed server
      // and its restart. Wait for it rather than starting a competing writer.
      if (lease.supervisor && pidAlive(lease.supervisor)) {
        console.error("pib: server is restarting (supervisor alive); waiting...");
        const deadline = Date.now() + 20000;
        let recovered = null;
        while (Date.now() < deadline) {
          const current = readLease(RECORD);
          if (!current || current.instance !== lease.instance) break;
          const h = await healthBody(lease.port);
          if (h && h.instance === lease.instance && !h.shuttingDown) {
            recovered = h;
            break;
          }
          await sleep(300);
        }
        if (recovered) continue;
        if (readLease(RECORD)?.instance === lease.instance) {
          console.error(`pib: supervisor ${lease.supervisor} is alive but the server did not answer; try again`);
          return false;
        }
        continue;
      }
      // Refused or mismatched health means the record no longer describes a
      // server we can use. If the recorded server pid is still alive, keep the
      // lease: it may be slow or wedged, and starting a second writer on the
      // same sessions is worse than asking the person to check it.
      if (lease.pid && pidAlive(lease.pid)) {
        console.error(`pib: server pid ${lease.pid} is alive but not answering health; lease kept at ${RECORD}`);
        return false;
      }
      clearLease(lease);
      return start(cwd);
    }
    console.error("pib: server did not stop; try again");
    return false;
  });
}

async function start(cwd) {
  const token = randomUUID();
  const taken = await healthBody(BASE_PORT);
  const port = await freePort(BASE_PORT);
  if (port !== BASE_PORT) {
    if (taken && taken.cwd) console.error(`pib: port ${BASE_PORT} is already serving ${taken.cwd}`);
    else console.error(`pib: port ${BASE_PORT} is already in use`);
    console.error(`pib: this one is on ${port}; the phone URL still points at ${BASE_PORT}`);
  }
  mkdirSync(CACHE, { recursive: true });
  const fd = openSync(LOG, "a");
  const child = spawn(process.execPath, [SUPERVISOR, "--cwd", cwd, "--port", String(port), "--token", token], {
    cwd,
    detached: true,
    stdio: ["ignore", fd, fd],
    env: env,
  });
  child.unref();

  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const h = await healthBody(port);
    // The token is the server's instance id: only adopt the one we spawned.
    if (h && h.instance === token && !h.shuttingDown) {
      const id = await mint(port, cwd);
      const page = id ? `${url}/s/${id}` : url;
      if (!id) console.error("pib: could not create a session; opening the page anyway");
      console.log(`pib: ${page}  (${cwd})`);
      return true;
    }
    if (child.exitCode !== null) break;
    await sleep(150);
  }

  console.error(`pib: server did not start; see ${LOG}`);
  return false;
}

// ------------------------------------------------------------------ stop

async function stop() {
  const started = Date.now();
  return withLock(async () => {
    const lease = readLease(RECORD);
    if (!lease) {
      console.log("pib: not running");
      return true;
    }
    const live = await probe(lease);
    if (!live) {
      if (lease.state === "stopping") {
        if (!(await waitForLeaseChange(lease, "pib: stopping...", 30000))) {
          console.error(`pib: ${lease.instance} did not stop; record kept at ${RECORD}`);
          return false;
        }
        if (readLease(RECORD)) {
          console.error("pib: another server started while stopping; stop did not finish cleanly");
          return false;
        }
        console.log(`pib: stop successfully in ${formatDuration(Date.now() - started)}`);
        return true;
      }
      if (lease.supervisor && pidAlive(lease.supervisor)) {
        // The server is in a restart window: ask the supervisor to stop and
        // wait for it to finish. Never delete a live instance's lease on timeout.
        try {
          process.kill(lease.supervisor, "SIGTERM");
        } catch {}
        if (await waitForLeaseChange(lease, "pib: stopping...", 30000)) {
          if (readLease(RECORD)) {
            console.error("pib: another server started while stopping; stop did not finish cleanly");
            return false;
          }
          console.log(`pib: stop successfully in ${formatDuration(Date.now() - started)}`);
          return true;
        }
        console.error(`pib: supervisor ${lease.supervisor} did not stop; record kept at ${RECORD}`);
        return false;
      }
      if (lease.pid && pidAlive(lease.pid)) {
        console.error(`pib: server pid ${lease.pid} is unresponsive; record kept at ${RECORD}`);
        return false;
      }
      clearLease(lease);
      console.log("pib: not running");
      return true;
    }
    // No signals: ask the server to shut down and let it finish its pi children.
    if (!(await requestShutdown(lease.port, lease.instance)) && !live.shuttingDown) {
      // It may have left between the health check and the request.
      const current = readLease(RECORD);
      if (current && current.instance === lease.instance) {
        console.error(`pib: could not stop ${lease.instance}; record kept at ${RECORD}`);
        return false;
      }
    }
    // The server owns its record and removes it only once shutdown is done.
    if (!(await waitForLeaseChange(lease, "pib: stopping...", 30000))) {
      console.error(`pib: ${lease.instance} did not stop; record kept at ${RECORD}`);
      return false;
    }
    if (readLease(RECORD)) {
      console.error("pib: another server started while stopping; stop did not finish cleanly");
      return false;
    }
    console.log(`pib: stop successfully in ${formatDuration(Date.now() - started)}`);
    return true;
  });
}

// ------------------------------------------------------------------ status / doctor / config / index

async function status() {
  const lease = readLease(RECORD);
  const health = lease ? await probe(lease) : null;
  let state = "stopped";
  if (lease) {
    if (health) state = health.shuttingDown ? "stopping" : "running";
    else if (lease.state === "stopping") state = "stopping";
    else if (lease.supervisor && pidAlive(lease.supervisor)) state = "restarting";
    else state = "unresponsive";
  }
  const out = {
    v: 1,
    state,
    running: state === "running",
    lease: lease || null,
    health: health || null,
    paths: { lease: RECORD, log: LOG, index: INDEX, cache: CACHE },
  };
  if (JSON_OUT) {
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }
  console.log(`state    ${state}`);
  if (lease) {
    console.log(`url      ${lease.url || `http://127.0.0.1:${lease.port}`}`);
    console.log(`cwd      ${lease.cwd || ""}`);
    console.log(`pid      ${lease.pid ?? "?"}${lease.supervisor ? `  (supervisor ${lease.supervisor})` : ""}`);
  }
  if (health) {
    console.log(`sessions ${health.sessions ?? 0} live  (${health.runtimes?.clients ?? 0} viewers)`);
    console.log(`index    ${health.index?.count ?? "?"} rows  ${health.index?.path || ""}`);
    console.log(`uptime   ${formatDuration(health.uptimeMs || 0)}`);
    if (health.eventLoop?.stalls) console.log(`stalls   ${health.eventLoop.stalls} (max ${health.eventLoop.maxMs}ms)`);
  }
  console.log(`log      ${LOG}`);
  return 0;
}

async function doctor() {
  const checks = [];
  const problems = [];
  const ok = (name, detail = "") => checks.push({ name, ok: true, detail });
  const bad = (name, detail = "") => {
    checks.push({ name, ok: false, detail });
    problems.push(`${name}${detail ? `: ${detail}` : ""}`);
  };

  // Node
  ok("node", process.versions.node);

  // Config
  if (cfg.problems.length) for (const p of cfg.problems) bad("config", p);
  else ok("config", `${cfg.configPath}${cfg.configFound ? "" : " (absent, defaults)"}`);

  // Cache directory
  try {
    mkdirSync(CACHE, { recursive: true });
    const st = statSync(CACHE);
    if (!st.isDirectory()) throw new Error("not a directory");
    ok("cache", CACHE);
  } catch (e) {
    bad("cache", `${CACHE}: ${String(e.message || e)}`);
  }

  // pi binary
  try {
    const res = spawnSync(cfg.values.pi, ["--version"], { encoding: "utf8", timeout: 4000 });
    if (res.error) bad("pi", `${cfg.values.pi}: ${String(res.error.message || res.error)}`);
    else if (res.status !== 0) bad("pi", `${cfg.values.pi} --version exited ${res.status}`);
    else ok("pi", `${cfg.values.pi} ${String(res.stdout || "").trim().split("\n")[0] || ""}`.trim());
  } catch (e) {
    bad("pi", `${cfg.values.pi}: ${String(e.message || e)}`);
  }

  // Lease / server state first: if a live server owns the index, read its
  // health instead of opening/mutating the live SQLite file from the CLI.
  const lease = readLease(RECORD);
  let liveHealth = null;
  if (!lease) {
    ok("server", "not running");
  } else {
    const health = await probe(lease);
    if (health && !health.shuttingDown) {
      liveHealth = health;
      ok("server", `${lease.url} pid ${health.pid}${health.supervisor ? ` supervisor ${health.supervisor}` : ""}`);
      if (health.v !== undefined) ok("protocol", `v${health.v}`);
    } else if (health && health.shuttingDown) {
      ok("server", "shutting down");
    } else if (lease.supervisor && pidAlive(lease.supervisor)) {
      ok("server", `restarting (supervisor ${lease.supervisor})`);
    } else if (lease.state === "stopping") {
      bad("server", "stopping lease left behind");
    } else {
      bad("server", `lease at ${RECORD} is stale or unresponsive (pid ${lease.pid ?? "?"})`);
    }
  }

  // Session index + session dir
  try {
    if (liveHealth && liveHealth.index) {
      const stats = liveHealth.index;
      ok("index", `${stats.path} v${stats.version} ${stats.count} rows${stats.fallback ? " (memory fallback)" : ""} (live health)`);
      ok("sessions", `${liveHealth.sessions ?? 0} live from ${sessionDirOf(env)}`);
    } else {
      const store = createSessionStore({ sessionDir: sessionDirOf(env), dbPath: INDEX, log: () => {} });
      try {
        const rows = await store.list({ limit: 1000 });
        const stats = store.stats();
        ok("index", `${stats.path} v${stats.version} ${stats.count} rows${stats.fallback ? " (memory fallback)" : ""}`);
        ok("sessions", `${rows.length} indexed from ${sessionDirOf(env)}`);
      } finally {
        store.close();
      }
    }
  } catch (e) {
    bad("index", String(e.message || e));
  }

  // Lock directory
  try {
    const mtime = statSync(LOCK_TOUCH).mtimeMs;
    if (Date.now() - mtime > LOCK_STALE) bad("lock", `stale CLI lock at ${LOCK}`);
    else ok("lock", "held by a running pib command");
  } catch {
    ok("lock", "none");
  }

  // Log
  try {
    const st = statSync(LOG);
    ok("log", `${LOG} (${st.size} bytes)`);
  } catch {
    ok("log", `${LOG} (not created yet)`);
  }

  if (JSON_OUT) {
    console.log(JSON.stringify({ v: 1, ok: problems.length === 0, problems, checks }, null, 2));
  } else {
    for (const c of checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.name.padEnd(8)} ${c.detail}`);
    if (problems.length) console.log(`\n${problems.length} problem(s)`);
  }
  return problems.length ? 1 : 0;
}

function config() {
  if (JSON_OUT) {
    console.log(
      JSON.stringify(
        { v: 1, configPath: cfg.configPath, configFound: cfg.configFound, values: cfg.values, sources: cfg.sources, problems: cfg.problems },
        null,
        2,
      ),
    );
  } else {
    console.log(formatConfig(cfg));
  }
  return cfg.problems.length ? 1 : 0;
}

function parseSearchArgs() {
  const args = argvAll.slice(1);
  let limit = 30;
  let json = false;
  const terms = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") {
      json = true;
    } else if (arg === "--limit") {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 100) return { error: "--limit must be an integer 1-100", code: 2 };
      limit = n;
    } else if (arg === "--") {
      terms.push(...args.slice(i + 1));
      break;
    } else if (arg.startsWith("--")) {
      return { error: `unknown search option: ${arg}`, code: 2 };
    } else {
      terms.push(arg);
    }
  }
  const query = terms.join(" ").replace(/\s+/g, " ").trim();
  if (!query) return { error: "usage: pib search <query> [--limit n] [--json]", code: 2 };
  return { query, limit, json };
}

async function localSearch(query, limit) {
  const store = createSessionStore({ sessionDir: sessionDirOf(env), dbPath: INDEX, log: () => {} });
  try {
    return await store.search(query, { limit });
  } finally {
    store.close();
  }
}

async function search() {
  const options = parseSearchArgs();
  if (options.error) {
    console.error(`pib: ${options.error}`);
    return options.code;
  }
  const { query, limit, json } = options;
  let results = null;
  const lease = readLease(RECORD);
  const health = lease ? await probe(lease) : null;
  if (health && !health.shuttingDown) {
    try {
      const res = await fetch(`${lease.url}/api/v1/search?q=${encodeURIComponent(query)}&limit=${limit}`, {
        signal: AbortSignal.timeout(10000),
      });
      const body = await res.json();
      if (!res.ok || !body.ok) throw new Error(body.error || res.statusText);
      results = body.results || [];
    } catch (e) {
      console.error(`pib: search via running server failed (${String(e.message || e)}); trying local index`);
    }
  }
  if (results === null) {
    try {
      results = await localSearch(query, limit);
    } catch (e) {
      console.error(`pib: search failed: ${String(e.message || e)}`);
      return 1;
    }
  }
  if (json) {
    console.log(JSON.stringify({ v: 1, query, results }, null, 2));
    return 0;
  }
  if (!results.length) {
    console.log(`pib: no matches for "${query}"`);
    return 0;
  }
  for (const hit of results) {
    console.log(`${hit.title}  [${hit.id}]`);
    if (hit.cwd) console.log(`  ${hit.cwd}`);
    for (const match of hit.matches || []) console.log(`  ${match.role}: ${match.snippet}`);
  }
  return 0;
}

async function indexRebuild() {
  return withLock(async () => {
    const stats = await rebuildIndex({ sessionDir: sessionDirOf(env), dbPath: INDEX });
    if (JSON_OUT) console.log(JSON.stringify({ v: 1, ...stats }, null, 2));
    else console.log(`pib: session index rebuilt: ${stats.count} rows (${stats.path})`);
    return 0;
  });
}

// ------------------------------------------------------------------ helpers

// One command at a time: `reload` releases the lock between stop and open.
async function withLock(fn) {
  await acquireLock();
  const refresh = setInterval(touchLock, 15000);
  try {
    return await fn();
  } finally {
    clearInterval(refresh);
    releaseLock();
  }
}

async function acquireLock() {
  mkdirSync(CACHE, { recursive: true });
  for (;;) {
    try {
      mkdirSync(LOCK);
      touchLock();
      return;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const mtime = lockMtime();
      if (mtime !== null && Date.now() - mtime > LOCK_STALE) {
        // Only a lock whose touch has gone quiet for five minutes is ours to take.
        rmSync(LOCK, { recursive: true, force: true });
        continue;
      }
      await sleep(100);
    }
  }
}

function releaseLock() {
  try {
    if (readFileSync(LOCK_TOUCH, "utf8") !== String(process.pid)) return;
  } catch {
    return;
  }
  rmSync(LOCK, { recursive: true, force: true });
}

function touchLock() {
  try {
    writeFileSync(LOCK_TOUCH, String(process.pid));
  } catch {}
}

function lockMtime() {
  try {
    return statSync(LOCK_TOUCH).mtimeMs;
  } catch {
    try {
      return statSync(LOCK).mtimeMs;
    } catch {
      return null;
    }
  }
}

// The server owns its record; clear it only while it still names the instance
// we inspected, so a replacement started in the meantime is never lost.
function clearLease(lease) {
  try {
    const current = readLease(RECORD);
    if (current && current.instance === lease.instance) rmSync(RECORD, { force: true });
  } catch {}
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

async function waitForLeaseChange(lease, label, timeoutMs) {
  console.log(label);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = readLease(RECORD);
    if (!current || current.instance !== lease.instance) return true;
    await sleep(120);
  }
  return false;
}

async function mint(port, cwd) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    return body && body.ok && typeof body.id === "string" ? body.id : null;
  } catch {
    return null;
  }
}

async function healthBody(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`, { signal: AbortSignal.timeout(800) });
    if (!res.ok) return null;
    const body = await res.json();
    return body && typeof body === "object" ? body : null;
  } catch {
    return null;
  }
}

// Identity is the instance id, not the pid: health is reachable even while the
// server is shutting down, so the same check works in both states. A single
// 800 ms timeout on a busy machine used to declare a healthy server dead.
async function probe(lease) {
  for (let i = 0; i < 3; i++) {
    const body = await healthBody(lease.port);
    if (body && body.instance === lease.instance) return body;
    if (i < 2) await sleep(400);
  }
  return null;
}

async function requestShutdown(port, token) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/shutdown`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return false;
    const body = await res.json();
    return Boolean(body && body.ok);
  } catch {
    return false;
  }
}

function formatDuration(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function freePort(start) {
  return new Promise((resolve, reject) => {
    let port = start;
    let attempts = 0;
    const tryNext = () => {
      if (attempts++ > 40) return reject(new Error("no free port"));
      const probe = createServer();
      probe.once("error", () => {
        port += 1;
        tryNext();
      });
      probe.listen(port, "127.0.0.1", () => {
        const chosen = probe.address().port;
        probe.close(() => resolve(chosen));
      });
    };
    tryNext();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
