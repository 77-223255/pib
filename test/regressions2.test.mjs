import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { browserRequest, startServer, tempRoot } from "./support/helpers.mjs";
import { createSessionStore } from "../src/session-store.mjs";

test("Accept-Encoding q-values and If-None-Match lists/weak tags are honored", async (t) => {
  const root = tempRoot("pib-enc-");
  const srv = await startServer({ env: root.env(), token: "tok-enc" });
  t.after(async () => {
    await srv.stop();
    root.cleanup();
  });

  const gzipWins = await browserRequest(srv.port, "/app.js", { headers: { "accept-encoding": "gzip;q=0.9, br;q=0.1" } });
  assert.equal(gzipWins.headers["content-encoding"], "gzip");
  const brTie = await browserRequest(srv.port, "/app.js", { headers: { "accept-encoding": "gzip;q=0.5, br;q=0.5" } });
  assert.equal(brTie.headers["content-encoding"], "br");
  const bothRefused = await browserRequest(srv.port, "/app.js", { headers: { "accept-encoding": "gzip;q=0, br;q=0" } });
  assert.equal(bothRefused.headers["content-encoding"], undefined);
  assert.equal(bothRefused.headers["vary"], "Accept-Encoding");
  const wildcard = await browserRequest(srv.port, "/app.js", { headers: { "accept-encoding": "*;q=0.5" } });
  assert.equal(wildcard.headers["content-encoding"], "br");

  const etag = brTie.headers.etag;
  const weak = await browserRequest(srv.port, "/app.js", {
    headers: { "accept-encoding": "br", "if-none-match": `W/${etag}` },
  });
  assert.equal(weak.status, 304);
  const list = await browserRequest(srv.port, "/app.js", {
    headers: { "accept-encoding": "br", "if-none-match": `"other", ${etag}` },
  });
  assert.equal(list.status, 304);
  const star = await browserRequest(srv.port, "/app.js", { headers: { "accept-encoding": "br", "if-none-match": "*" } });
  assert.equal(star.status, 304);
});

test("concurrent stores do not duplicate appended messages", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pib-conc-index-"));
  const sessions = path.join(root, "sessions");
  mkdirSync(sessions, { recursive: true });
  const dbPath = path.join(root, "index.sqlite");
  const file = path.join(sessions, "--c--", "2026-01-01T00-00-00.000Z-shared.jsonl");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({ type: "session", version: 3, id: "shared", cwd: "/w" }) +
      "\n" +
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "first" }] } }) +
      "\n",
  );
  const a = createSessionStore({ sessionDir: sessions, dbPath });
  const b = createSessionStore({ sessionDir: sessions, dbPath });
  assert.equal((await a.list()).length, 1);
  const { appendFileSync } = await import("node:fs");
  appendFileSync(
    file,
    JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "second" }] } }) + "\n",
  );
  const [ra, rb] = await Promise.all([a.list(), b.list()]);
  assert.equal(ra.length, 1);
  assert.equal(rb.length, 1);
  // Both stores may now query; exactly two message rows in the shared DB.
  const sa = await a.search("second");
  const sb = await b.search("second");
  assert.equal(sa.length, 1);
  assert.equal(sb.length, 1);
  assert.equal(a.stats().messages, 2);
  a.close();
  b.close();
});

test("id/path swaps in one sync keep both sessions' message rows", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pib-swap-index-"));
  const sessions = path.join(root, "sessions");
  mkdirSync(path.join(sessions, "--swap--"), { recursive: true });
  const dbPath = path.join(root, "index.sqlite");
  const f1 = path.join(sessions, "--swap--", "a.jsonl");
  const f2 = path.join(sessions, "--swap--", "b.jsonl");
  const sessionLine = (id) => JSON.stringify({ type: "session", version: 3, id, cwd: "/w" }) + "\n";
  const msgLine = (text) => JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text }] } }) + "\n";
  writeFileSync(f1, sessionLine("id1") + msgLine("alpha first"));
  writeFileSync(f2, sessionLine("id2") + msgLine("beta second"));
  const store = createSessionStore({ sessionDir: sessions, dbPath });
  assert.equal((await store.list()).length, 2);
  // Swap session ids between the two files in one rewrite; both messages change.
  writeFileSync(f1, sessionLine("id2") + msgLine("gamma from a"));
  writeFileSync(f2, sessionLine("id1") + msgLine("delta from b"));
  const rows = await store.list();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.id).sort(), ["id1", "id2"]);
  assert.equal((await store.search("gamma")).length, 1);
  assert.equal((await store.search("delta")).length, 1);
  assert.equal((await store.search("gamma"))[0].id, "id2");
  assert.equal((await store.search("delta"))[0].id, "id1");
  assert.equal(store.stats().messages, 2);
  store.close();
});

test("same-path same-inode rewrite to a larger file resets message index", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pib-rewrite-index-"));
  const sessions = path.join(root, "sessions");
  mkdirSync(path.join(sessions, "--rewrite--"), { recursive: true });
  const dbPath = path.join(root, "index.sqlite");
  const file = path.join(sessions, "--rewrite--", "same.jsonl");
  const sessionLine = JSON.stringify({ type: "session", version: 3, id: "same", cwd: "/w" }) + "\n";
  const msgLine = (text) => JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text }] } }) + "\n";
  writeFileSync(file, sessionLine + msgLine("old prefix message"));
  const store = createSessionStore({ sessionDir: sessions, dbPath });
  assert.equal((await store.search("old prefix")).length, 1);
  assert.equal(store.stats().messages, 1);
  // Overwrite in place (same path/inode) with a longer file whose old-offset
  // byte happens to be a newline.
  const filler = "x".repeat(200);
  writeFileSync(file, sessionLine + msgLine("brand new rewritten content " + filler) + msgLine("second new message"));
  const rows = await store.search("brand new");
  assert.equal(rows.length, 1);
  assert.equal((await store.search("old prefix")).length, 0);
  assert.equal(store.stats().messages, 2);
  store.close();
});

test("rebuild concurrent with a normal sync still rebuilds and keeps data", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pib-rebuild-conc-"));
  const sessions = path.join(root, "sessions");
  mkdirSync(path.join(sessions, "--rb--"), { recursive: true });
  const dbPath = path.join(root, "index.sqlite");
  const file = path.join(sessions, "--rb--", "a.jsonl");
  writeFileSync(
    file,
    JSON.stringify({ type: "session", version: 3, id: "rb1", cwd: "/w" }) +
      "\n" +
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "alpha result" }] } }) +
      "\n",
  );
  const store = createSessionStore({ sessionDir: sessions, dbPath });
  const [list, stats] = await Promise.all([store.list(), store.rebuild()]);
  assert.equal(list.length, 1);
  assert.equal(stats.count, 1);
  assert.equal(stats.messages, 1);
  assert.equal((await store.search("alpha")).length, 1);
  store.close();
});
