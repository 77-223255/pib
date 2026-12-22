// Shared test helpers: temp dirs, a real server child with fake pi, SSE reader.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const SERVER = path.join(REPO, "server.mjs");
export const FAKE_PI = path.join(REPO, "test/support/fake-pi.mjs");

try {
  chmodSync(FAKE_PI, 0o755);
} catch {}

export function tempRoot(name = "pib-test-") {
  const root = mkdtempSync(path.join(tmpdir(), name));
  const home = path.join(root, "home");
  const cache = path.join(root, "cache");
  const sessions = path.join(root, "sessions");
  const cwd = path.join(root, "work");
  for (const dir of [home, cache, sessions, cwd]) mkdirSync(dir, { recursive: true });
  return {
    root,
    home,
    cache,
    sessions,
    cwd,
    env(extra = {}) {
      return {
        ...process.env,
        HOME: home,
        XDG_CACHE_HOME: cache,
        XDG_CONFIG_HOME: path.join(root, "config"),
        PI_CODING_AGENT_SESSION_DIR: sessions,
        PIB_FONT: "TestMono",
        PIB_PI: FAKE_PI,
        PIB_SESSION_IDLE: "0",
        PIB_RESTART_BASE_MS: "10",
        PIB_RESTART_MAX_MS: "40",
        PIB_STABLE_MS: "1000",
        ...extra,
      };
    },
    cleanup() {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {}
    },
  };
}

export function freePort() {
  return new Promise((resolve, reject) => {
    import("node:net").then(({ createServer }) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const port = probe.address().port;
        probe.close(() => resolve(port));
      });
    }, reject);
  });
}

export async function startServer({ env, token = "test-token", args = [] } = {}) {
  const root = env ? null : tempRoot("pib-server-");
  const e = env || root.env();
  const child = spawn(process.execPath, [SERVER, "--port", "0", "--token", token, ...args], {
    cwd: REPO,
    env: e,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const cacheDir = path.join(e.XDG_CACHE_HOME, "pib");
  const leaseFile = path.join(cacheDir, "server.json");
  const deadline = Date.now() + 15000;
  let lease = null;
  while (Date.now() < deadline) {
    try {
      lease = JSON.parse(readFileSync(leaseFile, "utf8"));
      if (lease && lease.instance === token && lease.state === "live" && lease.port) break;
    } catch {}
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode})\n${out}\n${err}`);
    await new Promise((r) => setTimeout(r, 40));
  }
  if (!lease || !lease.port) {
    child.kill("SIGKILL");
    throw new Error(`server did not start\n${out}\n${err}`);
  }
  const base = `http://127.0.0.1:${lease.port}`;
  async function stop() {
    try {
      await fetch(`${base}/api/v1/shutdown`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
        signal: AbortSignal.timeout(10000),
      });
    } catch {}
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      const t = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 8000);
      child.once("close", () => {
        clearTimeout(t);
        resolve();
      });
    });
    root?.cleanup();
  }
  return { root, env: e, child, lease, port: lease.port, base, getOutput: () => ({ out, err }), stop };
}

export async function jsonRequest(base, pathname, { method = "GET", body, headers = {} } = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data, headers: res.headers };
}

export async function openSse(base, pathname, { headers = {} } = {}) {
  const controller = new AbortController();
  const res = await fetch(base + pathname, { headers, signal: controller.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const queue = [];
  let closed = false;
  const pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of frame.split("\n")) {
            if (!line.startsWith("data: ")) continue;
            try {
              queue.push(JSON.parse(line.slice(6)));
            } catch {}
          }
        }
      }
    } catch {}
    closed = true;
  })();
  return {
    response: res,
    async next(predicate = () => true, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        while (queue.length) {
          const ev = queue.shift();
          if (predicate(ev)) return ev;
        }
        if (closed) throw new Error("SSE closed before matching event");
        if (Date.now() > deadline) throw new Error("SSE event timeout");
        await new Promise((r) => setTimeout(r, 20));
      }
    },
    close() {
      controller.abort();
    },
  };
}

export function writeSessionFile(sessionsDir, { id, cwd, title, content = "" }) {
  const dir = path.join(sessionsDir, "--fixture--");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-01-01T00-00-00.000Z_${id}.jsonl`);
  const lines = [
    JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd }),
    JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: title }] }, timestamp: "2026-01-01T00:00:01.000Z" }),
  ];
  if (content) lines.push(JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: content }] } }));
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

/** Raw HTTP request (no automatic decompression) for header/encoding tests. */
export function browserRequest(port, pathname, { method = "GET", headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path: pathname, method, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}
