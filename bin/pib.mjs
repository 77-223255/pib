#!/usr/bin/env node
// pib — open the pib web page, or stop it. That is the whole CLI.
import { spawn } from "node:child_process";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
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
const NO_OPEN = /^(1|true|yes|on)$/i.test(process.env.PIB_NO_OPEN || "");

const command = process.argv[2] || "open";

if (command === "stop") {
  await stop();
  process.exit(0);
}

if (command !== "open" && command !== "start") {
  console.error("usage: pib        open the pib page (starts it if needed)");
  console.error("       pib stop   stop the running pib");
  process.exit(2);
}

await open();

// ------------------------------------------------------------------ open

async function open() {
  const record = readRecord();
  if (record && (await alive(record))) {
    console.log(`pib: ${record.url}  (${record.cwd})`);
    // Give a previously open tab time to reconnect after a server restart.
    await sleep(1500);
    const h = await healthBody(record.port);
    if (h && h.viewers > 0) {
      console.log("     already open in a browser tab");
      return;
    }
    openBrowser(record.url);
    return;
  }
  if (record) rmSync(RECORD, { force: true });

  const root = path.parse(process.cwd()).root;
  const cwd = process.cwd() === root ? homedir() : process.cwd();
  const port = await freePort(BASE_PORT);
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
      writeFileSync(RECORD, JSON.stringify({ pid: child.pid, port, url, cwd, startedAt }));
      console.log(`pib: ${url}  (${cwd})`);
      await sleep(1500);
      const after = await healthBody(port);
      if (after && after.viewers > 0) {
        console.log("     already open in a browser tab");
        return;
      }
      openBrowser(url);
      return;
    }
    if (child.exitCode !== null) break;
    await sleep(150);
  }

  console.error("pib: server did not start. Last log lines:");
  console.error(tailLog());
  try {
    child.kill();
  } catch {}
  process.exit(1);
}

// ------------------------------------------------------------------ stop

async function stop() {
  const record = readRecord();
  if (!record) {
    console.log("pib: not running");
    return;
  }
  if (!(await alive(record))) {
    rmSync(RECORD, { force: true });
    console.log("pib: not running");
    return;
  }
  try {
    process.kill(record.pid, "SIGTERM");
  } catch {
    // already gone
  }
  // Wait for the process itself, not for its port: the server stops listening
  // the moment it gets the signal, while pi is still shutting down behind it.
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (!isRunning(record.pid)) break;
    await sleep(120);
  }
  // Still alive after the grace period: force it down before dropping the record.
  if (isRunning(record.pid)) {
    try {
      process.kill(record.pid, "SIGKILL");
    } catch {}
    const hardStop = Date.now() + 1500;
    while (Date.now() < hardStop && isRunning(record.pid)) await sleep(60);
  }
  rmSync(RECORD, { force: true });
  console.log(`pib: stopped ${record.url}  (${record.cwd})`);
}

// ------------------------------------------------------------------ helpers

function readRecord() {
  try {
    return JSON.parse(readFileSync(RECORD, "utf8"));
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


async function alive(record) {
  const body = await healthBody(record.port);
  return Boolean(body && body.pid === record.pid);
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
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

function openBrowser(url) {
  if (NO_OPEN) return;
  try {
    spawn("xdg-open", [url], { detached: true, stdio: "ignore" })
      .on("error", () => {})
      .unref();
  } catch {}
}

function tailLog() {
  let fd;
  try {
    fd = openSync(LOG, "r");
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - 8192);
    const buf = Buffer.alloc(size - start);
    const bytes = readSync(fd, buf, 0, buf.length, start);
    return buf.subarray(0, bytes).toString("utf8").trim().split("\n").slice(-12).join("\n");
  } catch {
    return "(no log)";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

