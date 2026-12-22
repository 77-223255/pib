// One pi RPC child: strict JSONL framing on stdout, newline-delimited commands
// on stdin, request ids and timeouts. Session lifecycle lives in session-pool.

import { spawn } from "node:child_process";

export function spawnPi({
  command,
  args,
  cwd,
  env = process.env,
  onRecord = () => {},
  onStderr = (chunk) => process.stderr.write(chunk),
  currentSeq = () => 0,
} = {}) {
  const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let seq = 0;
  let stdoutBuf = "";
  let settled = false;
  let ended = false;
  let settle;
  const exited = new Promise((resolve) => {
    settle = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
  });

  child.on("error", (err) => {
    // Only a failed spawn has no close; write errors have their own listeners.
    if (!child.pid) {
      ended = true;
      settle({ error: String(err.message || err), code: null });
    }
  });
  child.on("close", (code, signal) => {
    ended = true;
    settle({ code, signal });
  });

  // A dead pi turns later writes into async EPIPE errors; without these
  // listeners node would treat them as uncaught exceptions.
  child.stdin.on("error", () => {});
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});

  // Strict JSONL framing on LF only (see pi docs: readline splits on U+2028).
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk;
    let i;
    while ((i = stdoutBuf.indexOf("\n")) >= 0) {
      const line = stdoutBuf.slice(0, i).replace(/\r$/, "");
      stdoutBuf = stdoutBuf.slice(i + 1);
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec && rec.type === "response" && rec.id && pending.has(rec.id)) {
        // Everything before this answer is what the answer reflects; records
        // that share its stdout chunk but come after it are not in it.
        rec.atSeq = currentSeq();
        const p = pending.get(rec.id);
        pending.delete(rec.id);
        p.resolve(rec);
        continue;
      }
      try {
        onRecord(rec);
      } catch (err) {
        console.error("pib: record handler failed", err);
      }
    }
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", onStderr);

  // A pending RPC must not wait for stdout to drain when pi is already gone;
  // final cleanup still belongs to close -> finishRuntime.
  child.on("exit", () => {
    for (const [, p] of pending) p.reject(new Error("pi process exited"));
    pending.clear();
  });

  function rejectPending(message) {
    for (const [, p] of pending) p.reject(new Error(message));
    pending.clear();
  }

  function send(command) {
    child.stdin.write(JSON.stringify(command) + "\n");
  }

  function request(command, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      if (hasExited()) return reject(new Error("pi process is not running"));
      const id = `pib-${++seq}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout: ${command.type}`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        send({ ...command, id });
      } catch (e) {
        pending.delete(id);
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  function hasExited() {
    return ended || child.exitCode !== null || child.signalCode !== null;
  }

  return {
    child,
    pid: child.pid,
    exited,
    request,
    send,
    hasExited,
    closeStdin() {
      try {
        child.stdin.end();
      } catch {}
    },
    kill(signal) {
      try {
        child.kill(signal);
      } catch {}
    },
    rejectPending,
  };
}
