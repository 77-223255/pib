#!/usr/bin/env node
// pib — start the pib web page, stop it, or reload it. That is the whole CLI.
import { spawn } from "node:child_process";
import { mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SERVER = path.join(ROOT, "server.mjs");

const CACHE = path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "pib");
const RECORD = path.join(CACHE, "server.json");
const LOG = path.join(CACHE, "pib.log");
const BASE_PORT = Number(process.env.PIB_PORT || 4780);
const command = process.argv[2] || "open";

if (command === "stop") {
  process.exit((await stop()) ? 0 : 1);
}

if (command === "reload") {
  if (!(await stop())) process.exit(1);
  await open();
  process.exit(0);
}

if (command !== "open" && command !== "start") {
  console.error("usage: pib         open the pib page (starts it if needed)");
  console.error("       pib stop    stop the running pib and wait for it to finish");
  console.error("       pib reload  stop gracefully, then open a new pib");
  process.exit(2);
}

await open();

// ------------------------------------------------------------------ open

async function open() {
  const root = path.parse(process.cwd()).root;
  const cwd = process.cwd() === root ? homedir() : process.cwd();
  const record = readRecord();
  const live = record ? await probe(record) : null;
  if (live) {
    // Every run is a new session, like `pi` in a terminal; the server is just
    // the shared pool. Minting before the tab opens means the URL is unique,
    // so the browser cannot focus an older window instead of making a new one.
    const id = await mint(record.port, cwd);
    const url = id ? `${record.url}/s/${id}` : record.url;
    console.log(`pib: ${url}  (${cwd})`);
    return;
  }
  // Health closes as soon as shutdown begins while pi may still be writing.
  // Wait only for a process we can identify as this server's, so no second
  // writer starts on the same session file. A stale pid is never signalled.
  if (record && isPibServer(record.pid, record)) {
    await waitForServerExit(record.pid, "pib: pib is stopping...");
  }
  if (record) rmSync(RECORD, { force: true });

  const taken = await healthBody(BASE_PORT);
  const port = await freePort(BASE_PORT);
  if (port !== BASE_PORT && taken) {
    console.error(`pib: port ${BASE_PORT} is already serving ${taken.cwd}`);
    console.error(`pib: this one is on ${port}; the phone URL still points at ${BASE_PORT}`);
  }
  mkdirSync(CACHE, { recursive: true });
  const fd = openSync(LOG, "a");
  const child = spawn(process.execPath, [SERVER, "--cwd", cwd, "--port", String(port)], {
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
    // Only adopt the child we started: another pib may own this port.
    if (h && h.pid === child.pid) {
      const startedAt = new Date().toISOString();
      writeFileSync(RECORD + ".tmp", JSON.stringify({ pid: child.pid, port, url, cwd, startedAt }));
      renameSync(RECORD + ".tmp", RECORD);
      const id = await mint(port, cwd);
      const page = id ? `${url}/s/${id}` : url;
      if (!id) console.error("pib: could not create a session; opening the page anyway");
      console.log(`pib: ${page}  (${cwd})`);
      return;
    }
    if (child.exitCode !== null) break;
    await sleep(150);
  }

  console.error(`pib: server did not start; see ${LOG}`);
  try {
    child.kill();
  } catch {}
  process.exit(1);
}

// ------------------------------------------------------------------ stop

async function stop() {
  const started = Date.now();
  const record = readRecord();
  if (!record) {
    console.log("pib: not running");
    return true;
  }
  // Health carries the server's own pid and a matching cwd; that is the only
  // identity we trust before signalling a process.
  const live = await probe(record);
  const pid = live?.pid ?? (isPibServer(record.pid, record) ? record.pid : null);
  if (!pid || !isRunning(pid)) {
    rmSync(RECORD, { force: true });
    console.log("pib: not running");
    return true;
  }
  if (live) {
    // The server owns every pi child; signal only the server so it can close
    // their stdin and let pi finish its pending work in its own time. A server
    // that already closed health is shutting down: it needs no second signal.
    try {
      process.kill(pid, "SIGTERM");
    } catch (e) {
      if (e.code !== "ESRCH") {
        console.error(`pib: could not stop pid ${pid}: ${e.message || e}`);
        return false;
      }
    }
  }
  // Wait for the process itself, not for its port: the server stops listening
  // as soon as shutdown begins, while pi is still finishing behind it. Never
  // kill a process we did not just signal — it may still be healthy.
  const exited = await waitForServerExit(pid, "pib: stopping...", { kill: Boolean(live) });
  if (!exited) {
    console.error(`pib: pid ${pid} did not exit; record kept at ${RECORD}`);
    return false;
  }
  rmSync(RECORD, { force: true });
  console.log(`pib: stop successfully in ${formatDuration(Date.now() - started)}`);
  return true;
}

// ------------------------------------------------------------------ helpers

function readRecord() {
  try {
    return JSON.parse(readFileSync(RECORD, "utf8"));
  } catch {
    return null;
  }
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
    return body && body.ok ? body : null;
  } catch {
    return null;
  }
}


// The pid changes whenever the server is restarted by hand, so identity is the
// working directory, not the number. A single 800 ms timeout on a busy machine
// used to declare a healthy server dead and start a second one beside it.
async function probe(record) {
  for (let i = 0; i < 3; i++) {
    const body = await healthBody(record.port);
    if (body && body.cwd === record.cwd) return body;
    if (i < 2) await sleep(400);
  }
  return null;
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// Read-only identity check for the shutdown window, when health is already
// gone. Verifying the command line keeps a recycled pid from being waited on.
function isPibServer(pid, record) {
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
    if (!args.includes(SERVER)) return false;
    const port = args.indexOf("--port");
    const cwd = args.indexOf("--cwd");
    return port >= 0 && args[port + 1] === String(record.port) && cwd >= 0 && args[cwd + 1] === record.cwd;
  } catch {
    return false;
  }
}

function formatDuration(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

// One bounded waiter shared by `open` and `stop`. The server escalates its
// pi children itself; this is only the CLI's last resort if the server itself
// refuses to go away.
async function waitForServerExit(pid, label, { kill = true } = {}) {
  if (!isRunning(pid)) return true;
  const started = Date.now();
  const limit = 5 * 60 * 1000;
  let forced = false;
  console.log(label);
  while (isRunning(pid)) {
    if (kill && Date.now() - started > limit && !forced) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
      forced = true;
    }
    if (Date.now() - started > limit + 10000) {
      console.error(`pib: pid ${pid} did not exit; giving up`);
      break;
    }
    await sleep(120);
  }
  return !isRunning(pid);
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

