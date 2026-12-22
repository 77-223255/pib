import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { PROTOCOL_VERSION, validateServerEvent } from "../src/protocol.mjs";
import { createSessionStore } from "../src/session-store.mjs";
import {
  REPO,
  SERVER,
  freePort,
  jsonRequest,
  openSse,
  startServer,
  tempRoot,
  writeSessionFile,
} from "./support/helpers.mjs";

const PIB = path.join(REPO, "bin/pib.mjs");
const SUPERVISOR = path.join(REPO, "src/supervisor.mjs");
const CRASH_SERVER = path.join(REPO, "test/support/crash-server.mjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function waitExit(child, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      reject(new Error("process did not exit in time"));
    }, timeoutMs);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function waitForLease(leaseFile, token, deadlineMs = 15000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      const lease = JSON.parse(readFileSync(leaseFile, "utf8"));
      if (lease && lease.instance === token && lease.state === "live" && lease.port) return lease;
    } catch {}
    await sleep(40);
  }
  throw new Error(`lease did not become live at ${leaseFile}`);
}

test("SSE reconnect mid-run gets hello, replay and monotonic v1 events", async (t) => {
  const root = tempRoot("pib-edge-sse-");
  const srv = await startServer({ env: root.env({ PIB_FAKE_DELAY_MS: "800" }), token: "tok-edge-sse" });
  const streams = [];
  t.after(async () => {
    for (const s of streams) s.close();
    await srv.stop();
    root.cleanup();
  });

  const minted = await jsonRequest(srv.base, "/api/v1/sessions", { method: "POST", body: { cwd: root.cwd } });
  assert.equal(minted.status, 200);
  const id = minted.data.id;

  const first = await openSse(srv.base, `/api/v1/s/${id}/events`);
  streams.push(first);
  const firstHello = await first.next((e) => e.type === "hello");
  assert.equal(firstHello.v, PROTOCOL_VERSION);

  const send = await jsonRequest(srv.base, `/api/v1/s/${id}/send`, {
    method: "POST",
    body: { text: "reconnect while streaming" },
  });
  assert.equal(send.status, 200);
  const firstDelta = await first.next((e) => e.type === "message_update", 8000);
  assert.equal(firstDelta.v, PROTOCOL_VERSION);

  // Attach a second viewer while fake pi is still producing the answer.
  const second = await openSse(srv.base, `/api/v1/s/${id}/events`);
  streams.push(second);
  assert.equal(second.response.status, 200);
  assert.match(second.response.headers.get("content-type") || "", /text\/event-stream/);

  const events = [];
  let settled = false;
  while (!settled) {
    const ev = await second.next(() => true, 8000);
    events.push(ev);
    if (ev.type === "agent_settled") settled = true;
  }

  assert.equal(events[0].type, "hello");
  assert.equal(events[0].v, PROTOCOL_VERSION);
  assert.equal(events[0].dead, false);
  assert.equal(events[0].state.isStreaming, true);
  assert.ok(events[0].messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("reconnect while streaming")));

  assert.equal(events[1].type, "replay");
  const replay = events[1];
  assert.equal(replay.v, PROTOCOL_VERSION);
  assert.ok(Array.isArray(replay.events) && replay.events.length > 0);
  assert.ok(replay.events.some((e) => e.type === "message_start"));
  assert.ok(replay.events.some((e) => e.type === "message_update"));
  for (const ev of replay.events) {
    assert.equal(typeof ev.type, "string");
    assert.ok(Number.isInteger(ev.seq) && ev.seq >= 1, `replay event needs seq: ${JSON.stringify(ev)}`);
  }

  const live = events.slice(2);
  assert.ok(live.length > 0);
  for (const ev of live) {
    const check = validateServerEvent(ev);
    assert.equal(check.ok, true, check.error);
  }
  const seqs = [...replay.events.map((e) => e.seq), ...live.filter((e) => Number.isInteger(e.seq)).map((e) => e.seq)];
  for (let i = 1; i < seqs.length; i++) {
    assert.ok(seqs[i] > seqs[i - 1], `seq must be strictly monotonic: ${seqs.join(",")}`);
  }

  const firstSettled = await first.next((e) => e.type === "agent_settled", 8000);
  assert.equal(firstSettled.v, PROTOCOL_VERSION);
});

test("POST /api/v1/shutdown clears the lease and exits cleanly", async (t) => {
  const root = tempRoot("pib-edge-shutdown-");
  const token = "tok-edge-shutdown";
  const leaseFile = path.join(root.cache, "pib", "server.json");
  const srv = await startServer({ env: root.env(), token });
  t.after(async () => {
    if (srv.child.exitCode === null && srv.child.signalCode === null) {
      try {
        srv.child.kill("SIGKILL");
      } catch {}
      await waitExit(srv.child, 1000).catch(() => {});
    }
    root.cleanup();
  });

  const lease = JSON.parse(readFileSync(leaseFile, "utf8"));
  assert.equal(lease.instance, token);
  assert.equal(lease.state, "live");

  const bad = await jsonRequest(srv.base, "/api/v1/shutdown", { method: "POST", body: { token: "wrong" } });
  assert.equal(bad.status, 403);
  assert.equal(existsSync(leaseFile), true, "bad token must not disturb the lease");

  const exitPromise = waitExit(srv.child, 8000);
  const res = await jsonRequest(srv.base, "/api/v1/shutdown", { method: "POST", body: { token } });
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  const exit = await exitPromise;
  assert.equal(exit.code, 0, `expected clean exit, got ${JSON.stringify(exit)}`);
  assert.equal(existsSync(leaseFile), false, "shutdown must remove the lease");
});

test("supervisor exits promptly on SIGTERM during restart backoff without restarting", async (t) => {
  const root = tempRoot("pib-edge-supervisor-");
  const crashLog = path.join(root.root, "crash.log");
  const child = spawn(process.execPath, [SUPERVISOR, "--token", "tok-edge-supervisor"], {
    env: root.env({
      PIB_SERVER_ENTRY: CRASH_SERVER,
      CRASH_LOG: crashLog,
      PIB_RESTART_BASE_MS: "1500",
      PIB_RESTART_MAX_MS: "1500",
      PIB_STABLE_MS: "10000",
      PIB_SUPERVISOR_MAX_STARTS: "5",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {}
      await waitExit(child, 1000).catch(() => {});
    }
    root.cleanup();
  });

  const deadline = Date.now() + 5000;
  while (!/restarting in 1500ms/.test(out)) {
    if (child.exitCode !== null) assert.fail(`supervisor exited before backoff: ${out}`);
    if (Date.now() > deadline) assert.fail(`supervisor never scheduled a restart: ${out}`);
    await sleep(20);
  }
  const before = readFileSync(crashLog, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(before.length, 1);

  const startedAt = Date.now();
  child.kill("SIGTERM");
  const exit = await waitExit(child, 1200);
  const elapsed = Date.now() - startedAt;
  assert.equal(exit.code, 0, `supervisor should exit 0 on SIGTERM: ${out}`);
  assert.ok(elapsed < 1000, `SIGTERM during backoff took ${elapsed}ms`);
  await sleep(100);
  const after = readFileSync(crashLog, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(after.length, 1, "no server should be restarted after SIGTERM");
  assert.doesNotMatch(out, /\(start 2\)/);
});

test("config edge: PIB_SESSION_IDLE=off and CLI --port precedence", () => {
  const root = tempRoot("pib-edge-config-");
  try {
    const configPath = path.join(root.root, "config.json");
    writeFileSync(configPath, JSON.stringify({ port: 5511, sessionIdle: 42 }));
    const env = root.env({
      PIB_CONFIG: configPath,
      PIB_PORT: "5522",
      PIB_SESSION_IDLE: "off",
    });

    const cfg = loadConfig({ argv: ["--port", "5533"], env });
    assert.equal(cfg.values.sessionIdle, 0);
    assert.equal(cfg.sources.sessionIdle, "env");
    assert.equal(cfg.values.port, 5533);
    assert.equal(cfg.sources.port, "cli");
    assert.equal(cfg.problems.length, 0);

    const res = spawnSync(process.execPath, [PIB, "config", "--json", "--port", "5533"], {
      env,
      cwd: REPO,
      encoding: "utf8",
      timeout: 20000,
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const data = JSON.parse(res.stdout);
    assert.equal(data.values.sessionIdle, 0);
    assert.equal(data.sources.sessionIdle, "env");
    assert.equal(data.values.port, 5533);
    assert.equal(data.sources.port, "cli");
    assert.equal(data.problems.length, 0);
  } finally {
    root.cleanup();
  }
});

test("config edge: invalid config JSON is reported and env/CLI values still apply", () => {
  const root = tempRoot("pib-edge-config-bad-");
  try {
    const configPath = path.join(root.root, "broken.json");
    writeFileSync(configPath, "{ definitely not json");
    const env = root.env({
      PIB_CONFIG: configPath,
      PIB_PORT: "5544",
      PIB_SESSION_IDLE: "off",
    });

    const cfg = loadConfig({ argv: ["--port", "5555"], env });
    assert.equal(cfg.configFound, true);
    assert.equal(cfg.problems.length, 1);
    assert.match(cfg.problems[0], /broken\.json/);
    assert.equal(cfg.values.port, 5555);
    assert.equal(cfg.values.sessionIdle, 0);

    const res = spawnSync(process.execPath, [PIB, "config", "--json", "--port", "5555"], {
      env,
      cwd: REPO,
      encoding: "utf8",
      timeout: 20000,
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /pib: config:/);
    assert.match(res.stderr, /broken\.json/);
    const data = JSON.parse(res.stdout);
    assert.equal(data.configFound, true);
    assert.equal(data.problems.length, 1);
    assert.match(data.problems[0], /broken\.json/);
    assert.equal(data.values.port, 5555);
    assert.equal(data.values.sessionIdle, 0);
  } finally {
    root.cleanup();
  }
});

test("server binds CLI --port over config file and PIB_PORT", async (t) => {
  const root = tempRoot("pib-edge-port-");
  const cliPort = await freePort();
  const token = "tok-edge-port";
  const configPath = path.join(root.root, "config.json");
  writeFileSync(configPath, JSON.stringify({ port: 0, sessionIdle: 0 }));
  const env = root.env({ PIB_CONFIG: configPath, PIB_PORT: "0" });
  const child = spawn(process.execPath, [SERVER, "--port", String(cliPort), "--token", token], {
    cwd: REPO,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {}
      await waitExit(child, 1000).catch(() => {});
    }
    root.cleanup();
  });

  const leaseFile = path.join(root.cache, "pib", "server.json");
  let lease;
  try {
    lease = await waitForLease(leaseFile, token);
  } catch (err) {
    assert.fail(`${err.message}\n${out}`);
  }
  assert.equal(lease.port, cliPort);
  assert.equal(lease.url, `http://127.0.0.1:${cliPort}`);
  child.kill("SIGTERM");
  const exit = await waitExit(child, 4000);
  assert.equal(exit.code, 0, out);
});

test("session index supports :memory: and falls back to memory for invalid DB paths", async (t) => {
  const root = tempRoot("pib-edge-index-");
  t.after(() => root.cleanup());
  const file = writeSessionFile(root.sessions, { id: "edge-mem", cwd: "/w", title: "Memory row" });

  let store = createSessionStore({ sessionDir: root.sessions, dbPath: ":memory:" });
  let rows = await store.list();
  assert.deepEqual(rows.map((r) => r.id), ["edge-mem"]);
  assert.equal(rows[0].title, "Memory row");
  assert.equal(await store.findById("edge-mem"), file);
  assert.equal(store.stats().path, ":memory:");
  assert.equal(store.stats().fallback, false);
  assert.equal(store.stats().count, 1);
  store.close();

  // A path SQLite cannot open as a database still leaves sessions readable.
  const badPath = path.join(root.root, "not-a-db.sqlite");
  mkdirSync(badPath, { recursive: true });
  const logs = [];
  store = createSessionStore({
    sessionDir: root.sessions,
    dbPath: badPath,
    log: (line) => logs.push(line),
  });
  rows = await store.list();
  assert.deepEqual(rows.map((r) => r.id), ["edge-mem"]);
  const stats = store.stats();
  assert.equal(stats.path, ":memory:");
  assert.equal(stats.fallback, true);
  assert.equal(stats.count, 1);
  assert.ok(logs.some((line) => line.includes("using memory")), logs.join("\n"));
  store.close();
});
