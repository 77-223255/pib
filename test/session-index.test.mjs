import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createSessionStore, formatSessionTitle, INDEX_VERSION, readSessionHead, rebuildIndex } from "../src/session-store.mjs";
import { writeSessionFile } from "./support/helpers.mjs";

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "pib-index-"));
  const sessions = path.join(root, "sessions");
  mkdirSync(sessions, { recursive: true });
  const dbPath = path.join(root, "index.sqlite");
  return { root, sessions, dbPath };
}

test("index syncs session files incrementally and survives changes", async () => {
  const { sessions, dbPath } = setup();
  const f1 = writeSessionFile(sessions, { id: "id-one", cwd: "/tmp/work", title: "First task" });
  const f2 = writeSessionFile(sessions, { id: "id-two", cwd: "/tmp/other", title: "Second task" });
  const store = createSessionStore({ sessionDir: sessions, dbPath });
  let rows = await store.list();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].id === "id-one" || rows[0].id === "id-two", true);
  assert.equal(rows.find((r) => r.id === "id-one").title, "First task");
  assert.equal(await store.findById("id-two"), f2);
  assert.equal(store.stats().count, 2);
  assert.equal(store.isSessionPath(f1), true);
  assert.equal(store.isSessionPath(path.join(sessions, "..", "evil.jsonl")), false);
  assert.equal(store.isSessionPath("/tmp/evil.jsonl"), false);

  // Modify title in place; same path/id. Sync must pick up the change.
  writeSessionFile(sessions, { id: "id-one", cwd: "/tmp/work", title: "Renamed task" });
  rows = await store.list();
  assert.equal(rows.find((r) => r.id === "id-one").title, "Renamed task");

  // Remove one file; sync drops it.
  unlinkSync(f2);
  rows = await store.list();
  assert.deepEqual(rows.map((r) => r.id), ["id-one"]);
  assert.equal(await store.findById("id-two"), null);
  store.close();
});

test("corrupt or old-version index is rebuilt from JSONL", async () => {
  const { sessions, dbPath } = setup();
  writeSessionFile(sessions, { id: "id-a", cwd: "/w", title: "A" });
  // Write garbage -> open must rebuild.
  writeFileSync(dbPath, "not a sqlite database");
  let store = createSessionStore({ sessionDir: sessions, dbPath });
  let rows = await store.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "id-a");
  store.close();

  // Old schema version -> rebuild, not crash.
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA user_version = 99");
  db.close();
  store = createSessionStore({ sessionDir: sessions, dbPath });
  rows = await store.list();
  assert.equal(rows.length, 1);
  assert.equal(store.stats().version, INDEX_VERSION);
  store.close();
});

test("rebuildIndex recreates the database from session files", async () => {
  const { sessions, dbPath } = setup();
  writeSessionFile(sessions, { id: "id-r1", cwd: "/w", title: "R1" });
  writeSessionFile(sessions, { id: "id-r2", cwd: "/w", title: "R2" });
  const stats = await rebuildIndex({ sessionDir: sessions, dbPath });
  assert.equal(stats.count, 2);
  assert.equal(stats.version, INDEX_VERSION);
});

test("readSessionHead and title formatting match pib's contract", async () => {
  const { sessions } = setup();
  const file = writeSessionFile(sessions, { id: "id-h", cwd: "/w", title: "  Hello   world  " });
  const head = await readSessionHead(file);
  assert.equal(head.header.id, "id-h");
  assert.equal(head.header.cwd, "/w");
  assert.match(head.title, /Hello\s+world/);
  assert.equal(formatSessionTitle(""), "(empty)");
  assert.equal(formatSessionTitle("x".repeat(200)).length, 121);
  // A file without a session header is ignored.
  const bad = path.join(sessions, "--fixture--", "bad.jsonl");
  writeFileSync(bad, '{"type":"message"}\n');
  assert.equal(await readSessionHead(bad), null);
});
