import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PROTOCOL_VERSION, stampEvent, validateServerEvent } from "../src/protocol.mjs";
import { loadConfig } from "../src/config.mjs";
import { createSessionStore } from "../src/session-store.mjs";
import { jsonRequest, openSse, startServer, tempRoot, writeSessionFile } from "./support/helpers.mjs";

test("stampEvent overrides payload v and stamps replay inner events", () => {
  const weird = stampEvent({ v: 99, type: "message_start", seq: 4, message: { role: "assistant" } });
  assert.equal(weird.v, PROTOCOL_VERSION);
  const undefinedV = stampEvent({ v: undefined, type: "state", seq: 2, state: {} });
  assert.equal(undefinedV.v, PROTOCOL_VERSION);
  const replay = stampEvent({
    type: "replay",
    events: [
      { type: "message_start", seq: 1, message: { role: "assistant" } },
      { type: "message_update", seq: 2, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" } },
    ],
  });
  assert.equal(replay.v, PROTOCOL_VERSION);
  assert.equal(replay.events.every((e) => e.v === PROTOCOL_VERSION), true);
  assert.equal(validateServerEvent(replay).ok, true);
  // Legacy validation accepts old events without v or seq.
  assert.equal(validateServerEvent({ type: "state", state: {} }, { allowLegacy: false }).ok, false);
  assert.equal(validateServerEvent({ type: "state", state: {} }, { allowLegacy: true }).ok, true);
});

test("config rejects coerced garbage and missing --port values", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pib-config-edge-"));
  const env = { HOME: dir, XDG_CONFIG_HOME: dir, PIB_PORT: "  ", PIB_SESSION_IDLE: "  " };
  const bad = loadConfig({ argv: [], env });
  assert.equal(bad.problems.length, 2);
  assert.equal(bad.values.port, 4780);
  assert.equal(bad.values.sessionIdle, 30);
  const arr = loadConfig({ argv: [], env: { HOME: dir, XDG_CONFIG_HOME: dir, PIB_PORT: "true" } });
  assert.equal(arr.problems.length, 1);
  const missing = loadConfig({ argv: ["--port"], env: { HOME: dir, XDG_CONFIG_HOME: dir } });
  assert.ok(missing.problems.some((p) => p.includes("missing value")));
  const missing2 = loadConfig({ argv: ["--port", "--json"], env: { HOME: dir, XDG_CONFIG_HOME: dir } });
  assert.ok(missing2.problems.some((p) => p.includes("missing value")));
});

test("index drops rows when a file becomes unparseable or changes id", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pib-index-reg-"));
  const sessions = path.join(root, "sessions");
  mkdirSync(sessions, { recursive: true });
  const dbPath = path.join(root, "index.sqlite");
  const store = createSessionStore({ sessionDir: sessions, dbPath });
  const f = writeSessionFile(sessions, { id: "stable-id", cwd: "/w", title: "Original" });
  assert.equal((await store.list()).length, 1);

  // Corrupt the file in place (same path, new mtime/size).
  writeFileSync(f, "not json at all\n");
  const rows = await store.list();
  assert.equal(rows.length, 0);
  assert.equal(await store.findById("stable-id"), null);

  // Replace with a different session id at the same path.
  writeSessionFile(sessions, { id: "new-id", cwd: "/w", title: "Replaced" });
  // Make sure mtime/size are observed as changed; writeSessionFile overwrites.
  const rows2 = await store.list();
  assert.deepEqual(rows2.map((r) => r.id), ["new-id"]);
  assert.equal(await store.findById("stable-id"), null);
  assert.match(await store.findById("new-id"), /_new-id\.jsonl$/);
  store.close();
});

test("index falls back to memory when the DB parent path is invalid", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pib-index-parent-"));
  const sessions = path.join(root, "sessions");
  mkdirSync(sessions, { recursive: true });
  const blocker = path.join(root, "blocker");
  writeFileSync(blocker, "file, not a directory");
  const store = createSessionStore({ sessionDir: sessions, dbPath: path.join(blocker, "index.sqlite") });
  assert.equal(store.stats().fallback, true);
  writeSessionFile(sessions, { id: "mem-1", cwd: "/w", title: "In memory" });
  const rows = await store.list();
  assert.equal(rows.length, 1);
  store.close();
});

test("v1 replay envelope validates inner events on a real SSE reconnect", async (t) => {
  const root = tempRoot("pib-replay-");
  const env = root.env({ PIB_FAKE_DELAY_MS: "120" });
  const srv = await startServer({ env, token: "tok-replay" });
  t.after(async () => {
    await srv.stop();
    root.cleanup();
  });
  const minted = await jsonRequest(srv.base, "/api/v1/sessions", { method: "POST", body: { cwd: root.cwd } });
  const id = minted.data.id;
  const viewer1 = await openSse(srv.base, `/api/v1/s/${id}/events`);
  const hello1 = await viewer1.next((e) => e.type === "hello");
  assert.equal(hello1.v, PROTOCOL_VERSION);
  // Slow the stream so a second viewer attaches mid-run and gets a replay.
  const sent = await jsonRequest(srv.base, `/api/v1/s/${id}/send`, { method: "POST", body: { text: "replay me" } });
  assert.equal(sent.data.ok, true);
  await viewer1.next((e) => e.type === "agent_start");
  const viewer2 = await openSse(srv.base, `/api/v1/s/${id}/events`);
  let sawReplay = false;
  for (let i = 0; i < 20 && !sawReplay; i++) {
    const ev = await viewer2.next(() => true, 4000);
    if (ev.type === "replay") {
      const check = validateServerEvent(ev);
      assert.equal(check.ok, true, check.error);
      assert.ok(ev.events.length > 0);
      assert.equal(ev.events.every((e) => e.v === PROTOCOL_VERSION && Number.isInteger(e.seq)), true);
      const seqs = ev.events.map((e) => e.seq);
      assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "replay events ordered by seq");
      sawReplay = true;
    }
  }
  assert.equal(sawReplay, true, "second viewer should receive replay");
  viewer1.close();
  viewer2.close();
});

test("cross-site POST is refused on global session endpoints too", async (t) => {
  const root = tempRoot("pib-cross-");
  const srv = await startServer({ env: root.env(), token: "tok-cross" });
  t.after(async () => {
    await srv.stop();
    root.cleanup();
  });
  const res = await jsonRequest(srv.base, "/api/v1/sessions", {
    method: "POST",
    headers: { "sec-fetch-site": "cross-site" },
    body: {},
  });
  assert.equal(res.status, 403);
  const res2 = await jsonRequest(srv.base, "/api/v1/session/delete", {
    method: "POST",
    headers: { "sec-fetch-site": "cross-site" },
    body: { path: "/tmp/x.jsonl" },
  });
  assert.equal(res2.status, 403);
});
