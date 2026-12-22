// pib supervisor: keeps the background server alive across crashes.
//
// The CLI spawns this detached; it spawns server.mjs and restarts it with
// bounded exponential backoff when the server exits on its own. A clean exit
// (code 0, our shutdown path) or a termination signal ends the supervisor.
// The server lease stays owned by the server; the supervisor only clears it on
// final exit if the instance still matches.

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { clearLease, pathsFor } from "./lease.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_SERVER = path.join(ROOT, "server.mjs");
const args = process.argv.slice(2);
const tokenAt = args.indexOf("--token");
const token = tokenAt >= 0 ? args[tokenAt + 1] : null;
const env = process.env;
const paths = pathsFor(env);
const baseMs = Math.max(10, Number(env.PIB_RESTART_BASE_MS || 500));
const maxMs = Math.max(baseMs, Number(env.PIB_RESTART_MAX_MS || 10000));
const stableMs = Math.max(0, Number(env.PIB_STABLE_MS || 30000));
const maxStarts = Math.max(0, Number(env.PIB_SUPERVISOR_MAX_STARTS || 0));
const serverEntry = env.PIB_SERVER_ENTRY || DEFAULT_SERVER;
const log = (...line) => console.log(...line);

let stopping = false;
let child = null;
let starts = 0;
let backoff = baseMs;
let restartTimer = null;
let stableTimer = null;

let finished = false;
function finish(code = 0) {
  if (finished) return;
  finished = true;
  if (restartTimer) clearTimeout(restartTimer);
  if (stableTimer) clearTimeout(stableTimer);
  // Only clear a lease that still names this supervisor's instance; on a
  // clean server shutdown the server already removed it. This must also run
  // after a hard-kill deadline, when the child's exit fields may not be set yet.
  if (token) {
    try {
      clearLease(paths.leaseFile, token);
    } catch {}
  }
  process.exit(code);
}

function startChild() {
  starts += 1;
  if (maxStarts && starts > maxStarts) return finish(0);
  const startedAt = Date.now();
  const childEnv = { ...env, PIB_SUPERVISOR_PID: String(process.pid) };
  child = spawn(process.execPath, [serverEntry, ...args], {
    cwd: env.PIB_CWD || process.cwd(),
    env: childEnv,
    stdio: "inherit",
  });
  log(`pib: supervisor ${process.pid} started server pid ${child.pid || "?"} (start ${starts})`);
  if (stableTimer) clearTimeout(stableTimer);
  stableTimer = setTimeout(() => {
    backoff = baseMs;
  }, stableMs);
  stableTimer.unref?.();

  let childSettled = false;
  const settleChild = (info) => {
    if (childSettled) return;
    childSettled = true;
    onChildExit(info);
  };
  child.on("error", (err) => {
    // Only a failed spawn has no close; a later spawn error is logged without
    // counting as a second exit.
    if (!child.pid) {
      log(`pib: supervisor spawn failed: ${String(err.message || err)}`);
      settleChild({ code: null, signal: null, error: String(err.message || err), startedAt });
    } else {
      log(`pib: supervisor child error: ${String(err.message || err)}`);
    }
  });
  child.on("close", (code, signal) => {
    settleChild({ code, signal, error: null, startedAt });
  });
}

function onChildExit({ code, signal, error, startedAt }) {
  const lived = Date.now() - startedAt;
  child = null;
  if (stableTimer) clearTimeout(stableTimer);
  if (stopping) return finish(0);
  if (code === 0 && !signal && !error) {
    // The server's own graceful shutdown (API shutdown or SIGHUP/SIGTERM).
    return finish(0);
  }
  const why = error ? error : signal ? `signal ${signal}` : `code ${code}`;
  if (lived >= stableMs && stableMs > 0) backoff = baseMs;
  const delay = backoff;
  backoff = Math.min(maxMs, Math.max(baseMs, Math.round(backoff * 2)));
  log(`pib: supervisor server exited (${why}) after ${lived}ms; restarting in ${delay}ms`);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    if (!stopping) startChild();
  }, delay);
}

function stop(signal = "SIGTERM") {
  if (stopping) return;
  stopping = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (stableTimer) clearTimeout(stableTimer);
  if (child && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(signal);
    } catch {}
    // The child's close handler sees `stopping` and exits.
    const deadline = setTimeout(() => {
      if (child) {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      finish(0);
    }, 30000);
    deadline.unref?.();
  } else {
    finish(0);
  }
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGHUP", () => stop("SIGHUP"));

// Keep reference alive even if timers are unref'd: process should stay until
// child exits. The child itself keeps the event loop alive.
startChild();
