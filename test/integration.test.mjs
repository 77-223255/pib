import test from "node:test";
import assert from "node:assert/strict";
import { statSync, unlinkSync } from "node:fs";
import { jsonRequest, openSse, startServer, tempRoot, writeSessionFile } from "./support/helpers.mjs";
import { PROTOCOL_VERSION, validateServerEvent } from "../src/protocol.mjs";

test("server exposes v1 protocol, SSE stream, commands and indexed sessions", async (t) => {
  const root = tempRoot("pib-integration-");
  const env = root.env({ PIB_ALLOWED_HOSTS: "extra.test" });
  const srv = await startServer({ env, token: "tok-int" });
  t.after(async () => {
    await srv.stop();
    root.cleanup();
  });

  const health = await jsonRequest(srv.base, "/api/v1/health");
  assert.equal(health.status, 200);
  assert.equal(health.data.v, PROTOCOL_VERSION);
  assert.equal(health.data.ok, true);
  assert.equal(health.data.instance, "tok-int");
  assert.equal(health.data.protocol, undefined);
  assert.equal(typeof health.data.port, "number");
  assert.equal(health.data.index.version, 1);
  assert.equal(typeof health.data.eventLoop.stalls, "number");

  // Legacy alias still answers for an old cached page.
  const legacy = await jsonRequest(srv.base, "/api/health");
  assert.equal(legacy.status, 200);
  assert.equal(legacy.data.v, PROTOCOL_VERSION);

  const minted = await jsonRequest(srv.base, "/api/v1/sessions", { method: "POST", body: { cwd: root.cwd } });
  assert.equal(minted.status, 200);
  assert.equal(minted.data.ok, true);
  const id = minted.data.id;
  assert.match(id, /^[A-Za-z0-9._-]+$/);

  const sse = await openSse(srv.base, `/api/v1/s/${id}/events`);
  t.after(() => sse.close());
  const hello = await sse.next((e) => e.type === "hello");
  assert.equal(hello.v, PROTOCOL_VERSION);
  assert.equal(hello.instance, "tok-int");
  assert.equal(hello.dead, false);
  assert.ok(Array.isArray(hello.messages));

  const send = await jsonRequest(srv.base, `/api/v1/s/${id}/send`, { method: "POST", body: { text: "hello integration" } });
  assert.equal(send.status, 200);
  assert.equal(send.data.ok, true);

  const events = [];
  let sawSettled = false;
  while (!sawSettled) {
    const ev = await sse.next(() => true, 8000);
    events.push(ev);
    const check = validateServerEvent(ev);
    assert.equal(check.ok, true, check.error);
    if (ev.type === "agent_settled") sawSettled = true;
  }
  const types = events.map((e) => e.type);
  assert.ok(types.includes("agent_start"), types.join(","));
  assert.ok(types.includes("message_update"), types.join(","));
  assert.ok(types.includes("message_end"), types.join(","));
  const seqs = events.filter((e) => Number.isInteger(e.seq)).map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "seq is monotonic");
  assert.equal(new Set(seqs).size, seqs.length, "seq is unique per session");

  const models = await jsonRequest(srv.base, `/api/v1/s/${id}/models`);
  assert.equal(models.status, 200);
  assert.equal(models.data.models.length, 2);
  const thinking = await jsonRequest(srv.base, `/api/v1/s/${id}/thinking`);
  assert.equal(thinking.status, 200);
  assert.deepEqual(thinking.data.levels, ["off", "low", "medium", "high"]);

  const cmd = await jsonRequest(srv.base, `/api/v1/s/${id}/command`, { method: "POST", body: { text: "/thinking high" } });
  assert.equal(cmd.status, 200);
  assert.equal(cmd.data.ok, true);
  assert.match(cmd.data.note, /thinking: high/);
  const state = await sse.next((e) => e.type === "state" && e.state?.thinkingLevel === "high", 4000);
  assert.equal(state.v, PROTOCOL_VERSION);

  // Session file created by fake pi is visible through the derived index.
  const sessions = await jsonRequest(srv.base, "/api/v1/sessions");
  assert.equal(sessions.status, 200);
  const indexed = sessions.data.sessions.find((s) => s.id === id);
  assert.ok(indexed, JSON.stringify(sessions.data));
  assert.equal(indexed.title, "hello integration");

  // Inactive fixture session can be deleted; list reflects it after sync.
  const file = writeSessionFile(root.sessions, { id: "del-target", cwd: "/tmp", title: "Delete me" });
  const before = await jsonRequest(srv.base, "/api/v1/sessions");
  assert.ok(before.data.sessions.some((s) => s.id === "del-target"));
  const del = await jsonRequest(srv.base, "/api/v1/session/delete", { method: "POST", body: { path: file } });
  assert.equal(del.status, 200);
  assert.equal(del.data.deleted, file);
  let removed = false;
  try {
    statSync(file);
  } catch {
    removed = true;
  }
  assert.equal(removed, true);
  const after = await jsonRequest(srv.base, "/api/v1/sessions");
  assert.equal(after.data.sessions.some((s) => s.id === "del-target"), false);

  // Missing session SSE returns a v1 hello with missing=true, not a hang.
  const missing = await openSse(srv.base, "/api/v1/s/no-such-session/events");
  const mhello = await missing.next((e) => e.type === "hello");
  assert.equal(mhello.missing, true);
  assert.equal(mhello.v, PROTOCOL_VERSION);
  missing.close();
  t.after(() => missing.close());

  // Cross-site and foreign-origin writes are refused.
  const cross = await jsonRequest(srv.base, `/api/v1/s/${id}/send`, {
    method: "POST",
    headers: { "sec-fetch-site": "cross-site" },
    body: { text: "nope" },
  });
  assert.equal(cross.status, 403);
  const foreign = await jsonRequest(srv.base, `/api/v1/s/${id}/send`, {
    method: "POST",
    headers: { origin: "https://evil.test" },
    body: { text: "nope" },
  });
  assert.equal(foreign.status, 403);
  const badToken = await jsonRequest(srv.base, "/api/v1/shutdown", { method: "POST", body: { token: "wrong" } });
  assert.equal(badToken.status, 403);
});

test("supervisor restarts crashed servers with bounded backoff", async (t) => {
  const root = tempRoot("pib-sup-");
  const crashLog = root.root + "/crash.log";
  const { spawn } = await import("node:child_process");
  const supervisor = root.root + "/src-does-not-exist";
  const path = await import("node:path");
  const repo = path.resolve((await import("./support/helpers.mjs")).REPO);
  const child = spawn(process.execPath, [path.join(repo, "src/supervisor.mjs"), "--token", "sup-token"], {
    env: root.env({
      PIB_SERVER_ENTRY: path.join(repo, "test/support/crash-server.mjs"),
      CRASH_LOG: crashLog,
      PIB_RESTART_BASE_MS: "10",
      PIB_RESTART_MAX_MS: "30",
      PIB_STABLE_MS: "1000",
      PIB_SUPERVISOR_MAX_STARTS: "3",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const code = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve("timeout");
    }, 8000);
    child.on("close", (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  t.after(() => root.cleanup());
  assert.equal(code, 0, `supervisor should stop after max starts: ${out}`);
  const lines = (await import("node:fs")).readFileSync(crashLog, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 3);
  assert.match(out, /restarting in 10ms/);
  assert.match(out, /restarting in 20ms/);
  assert.equal((await import("node:fs")).existsSync(leasePath(root)), false);

  // Clean exit 0 is a shutdown, not a crash: no restart.
  const cleanLog = root.root + "/clean.log";
  const child2 = spawn(process.execPath, [path.join(repo, "src/supervisor.mjs"), "--token", "sup-token-2"], {
    env: root.env({
      PIB_SERVER_ENTRY: path.join(repo, "test/support/crash-server.mjs"),
      CRASH_LOG: cleanLog,
      CRASH_CODE: "0",
      PIB_RESTART_BASE_MS: "10",
      PIB_RESTART_MAX_MS: "30",
      PIB_SUPERVISOR_MAX_STARTS: "5",
    }),
    stdio: "ignore",
  });
  const code2 = await new Promise((resolve) => child2.on("close", resolve));
  assert.equal(code2, 0);
  const cleanLines = (await import("node:fs")).readFileSync(cleanLog, "utf8").trim().split("\n");
  assert.equal(cleanLines.length, 1);
});

function leasePath(root) {
  return `${root.cache}/pib/server.json`;
}
