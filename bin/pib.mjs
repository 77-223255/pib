#!/usr/bin/env node
// pib — start the pib web page, stop it, or reload it. That is the whole CLI.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIN_NODE = [26, 15, 1];
const node = process.versions.node.split(".").map(Number);
if (node[0] < MIN_NODE[0] || (node[0] === MIN_NODE[0] && (node[1] < MIN_NODE[1] || (node[1] === MIN_NODE[1] && node[2] < MIN_NODE[2])))) {
  console.error(`pib: Node ${MIN_NODE.join(".")}+ is required (running ${process.versions.node})`);
  process.exit(1);
}

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SERVER = path.join(ROOT, "server.mjs");

const CACHE = path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "pib");
const RECORD = path.join(CACHE, "server.json");
const LOCK = path.join(CACHE, "lock");
const LOCK_TOUCH = path.join(LOCK, "touch");
const LOCK_STALE = 5 * 60 * 1000;
const LOG = path.join(CACHE, "pib.log");
const BASE_PORT = Number(process.env.PIB_PORT || 4780);
const command = process.argv[2] || "open";

if (command === "stop") {
  process.exit((await stop()) ? 0 : 1);
}

if (command === "reload") {
  if (!(await stop())) process.exit(1);
  if (!(await open())) process.exit(1);
  process.exit(0);
}

if (command !== "open" && command !== "start") {
  console.error("usage: pib         open the pib page (starts it if needed)");
  console.error("       pib stop    stop the running pib and wait for it to finish");
  console.error("       pib reload  stop gracefully, then open a new pib");
  process.exit(2);
}

if (!(await open())) process.exit(1);

// ------------------------------------------------------------------ open

async function open() {
  return withLock(async () => {
    const root = path.parse(process.cwd()).root;
    const cwd = process.cwd() === root ? homedir() : process.cwd();
    for (let attempt = 0; attempt < 3; attempt++) {
      const lease = readLease();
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
      // Refused or mismatched health means the record no longer describes a
      // server we can use; clear it only while it still names that instance.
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
  const child = spawn(process.execPath, [SERVER, "--cwd", cwd, "--port", String(port), "--token", token], {
    cwd,
    detached: true,
    stdio: ["ignore", fd, fd],
    env: process.env,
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
    const lease = readLease();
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
        console.log(`pib: stop successfully in ${formatDuration(Date.now() - started)}`);
        return true;
      }
      clearLease(lease);
      console.log("pib: not running");
      return true;
    }
    // No signals: ask the server to shut down and let it finish its pi children.
    if (!(await requestShutdown(lease.port, lease.instance)) && !live.shuttingDown) {
      // It may have left between the health check and the request.
      const current = readLease();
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
    console.log(`pib: stop successfully in ${formatDuration(Date.now() - started)}`);
    return true;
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

function readLease() {
  try {
    return JSON.parse(readFileSync(RECORD, "utf8"));
  } catch {
    return null;
  }
}

// The server owns its record; clear it only while it still names the instance
// we inspected, so a replacement started in the meantime is never lost.
function clearLease(lease) {
  try {
    const current = readLease();
    if (current && current.instance === lease.instance) rmSync(RECORD, { force: true });
  } catch {}
}

async function waitForLeaseChange(lease, label, timeoutMs) {
  console.log(label);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = readLease();
    if (!current || current.instance !== lease.instance) return true;
    await sleep(120);
  }
  return false;
}

async function mint(port, cwd) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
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
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(800) });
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
    const res = await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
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
