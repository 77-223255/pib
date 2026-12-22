import test from "node:test";
import assert from "node:assert/strict";
import { browserRequest } from "./support/helpers.mjs";
import http from "node:http";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { appendFileSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { REPO, jsonRequest, startServer, tempRoot, writeSessionFile } from "./support/helpers.mjs";
import { createSessionStore } from "../src/session-store.mjs";

function writeConversation(sessions, id, messages) {
  const dir = path.join(sessions, "--conv--");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-01-01T00-00-00.000Z_${id}.jsonl`);
  const lines = [JSON.stringify({ type: "session", version: 3, id, cwd: "/w", timestamp: new Date().toISOString() })];
  for (const m of messages) {
    lines.push(JSON.stringify({ type: "message", message: m, timestamp: new Date().toISOString() }));
  }
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}
const textMsg = (role, text) => ({ role, content: [{ type: "text", text }] });

test("message index searches full history, appends incrementally, resets/replaces cleanly", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "pib-search-"));
  const sessions = path.join(root, "sessions");
  mkdirSync(sessions, { recursive: true });
  const dbPath = path.join(root, "index.sqlite");
  const f = writeConversation(sessions, "s-chat", [
    textMsg("user", "帮我整理网易云歌单"),
    textMsg("assistant", "好的，已找到 playlists 文件夹"),
  ]);
  const store = createSessionStore({ sessionDir: sessions, dbPath });
  let res = await store.search("网易云");
  assert.equal(res.length, 1);
  assert.equal(res[0].id, "s-chat");
  assert.match(res[0].matches[0].snippet, /网易云/);
  assert.equal((await store.search("playlists")).length, 1);
  // 1-2 char query falls back to LIKE and still matches Chinese.
  assert.equal((await store.search("歌单")).length, 1);
  assert.equal((await store.search("不存在的内容")).length, 0);
  assert.equal(store.stats().messages, 2);

  // Append-only growth: only the tail is parsed; earlier messages stay once.
  appendFileSync(f, JSON.stringify({ type: "message", message: textMsg("assistant", "new tail word xylophone"), timestamp: new Date().toISOString() }) + "\n");
  res = await store.search("xylophone");
  assert.equal(res.length, 1);
  assert.equal((await store.search("网易云")).length, 1);
  assert.equal(store.stats().messages, 3);

  // Rewritten shorter file with a different id: old messages must not linger.
  writeConversation(sessions, "s-new", [textMsg("user", "replacement text only")]);
  unlinkSync(f);
  res = await store.search("xylophone");
  assert.equal(res.length, 0);
  res = await store.search("replacement");
  assert.equal(res.length, 1);
  assert.equal(res[0].id, "s-new");
  assert.equal(store.stats().messages, 1);
  store.close();
});

test("GET /api/v1/search and pib search expose indexed results", async (t) => {
  const root = tempRoot("pib-search-api-");
  const env = root.env();
  const srv = await startServer({ env, token: "tok-search" });
  t.after(async () => {
    await srv.stop();
    root.cleanup();
  });
  const minted = await jsonRequest(srv.base, "/api/v1/sessions", { method: "POST", body: { cwd: root.cwd } });
  const id = minted.data.id;
  const sse = await (await import("./support/helpers.mjs")).openSse(srv.base, `/api/v1/s/${id}/events`);
  t.after(() => sse.close());
  await sse.next((e) => e.type === "hello");
  await jsonRequest(srv.base, `/api/v1/s/${id}/send`, { method: "POST", body: { text: "find nebula in history" } });
  await sse.next((e) => e.type === "agent_settled", 8000);
  sse.close();

  const api = await jsonRequest(srv.base, `/api/v1/search?q=${encodeURIComponent("nebula")}`);
  assert.equal(api.status, 200);
  assert.equal(api.data.v, 1);
  assert.equal(api.data.results.length, 1);
  assert.equal(api.data.results[0].id, id);
  assert.match(api.data.results[0].matches[0].snippet, /nebula/);
  const short = await jsonRequest(srv.base, `/api/v1/search?q=${encodeURIComponent("ne")}`);
  assert.equal(short.status, 200);
  assert.equal(short.data.results.some((r) => r.id === id), true);
  const none = await jsonRequest(srv.base, `/api/v1/search?q=zzzzzz`);
  assert.equal(none.status, 200);
  assert.deepEqual(none.data.results, []);
  const empty = await jsonRequest(srv.base, `/api/v1/search?q=`);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data.results, []);

  // CLI uses the running server when healthy.
  const cli = spawnSync(process.execPath, [path.join(REPO, "bin/pib.mjs"), "search", "nebula", "--json"], {
    env,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(cli.status, 0, cli.stderr);
  const cliData = JSON.parse(cli.stdout);
  assert.equal(cliData.results.length, 1);
  assert.equal(cliData.results[0].id, id);
});

test("CLI search works offline from the derived index", () => {
  const root = tempRoot("pib-search-cli-");
  try {
    writeSessionFile(root.sessions, { id: "offline-1", cwd: "/w", title: "offline search target" });
    const res = spawnSync(process.execPath, [path.join(REPO, "bin/pib.mjs"), "search", "offline"], {
      env: root.env(),
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /offline search target/);
    const none = spawnSync(process.execPath, [path.join(REPO, "bin/pib.mjs"), "search", "no-such-term"], {
      env: root.env(),
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(none.status, 0);
    assert.match(none.stdout, /no matches/);
  } finally {
    root.cleanup();
  }
});

test("static assets compress with br/gzip and carry security headers", async (t) => {
  const root = tempRoot("pib-compress-");
  const srv = await startServer({ env: root.env(), token: "tok-compress" });
  t.after(async () => {
    await srv.stop();
    root.cleanup();
  });
  const plain = await (await fetch(`${srv.base}/app.js`)).text();
  assert.ok(plain.length > 50000);

  for (const encoding of ["gzip", "br"]) {
    const res = await browserRequest(srv.port, "/app.js", { headers: { "accept-encoding": encoding } });
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-encoding"], encoding);
    assert.equal(res.headers["vary"], "Accept-Encoding");
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.headers["referrer-policy"], "no-referrer");
    assert.equal(res.headers["x-frame-options"], "DENY");
    const decoded = (encoding === "br" ? brotliDecompressSync(res.body) : gunzipSync(res.body)).toString("utf8");
    assert.equal(decoded, plain);
    // Conditional request matches the encoded variant's ETag.
    const cached = await browserRequest(srv.port, "/app.js", {
      headers: { "accept-encoding": encoding, "if-none-match": res.headers.etag },
    });
    assert.equal(cached.status, 304);
    assert.equal(cached.body.length, 0);
  }

  const html = await browserRequest(srv.port, "/", { headers: { "accept-encoding": "gzip" } });
  assert.equal(html.status, 200);
  assert.match(String(html.headers["content-security-policy"]), /frame-ancestors 'none'/);
  assert.equal(html.headers["x-frame-options"], "DENY");
  const api = await browserRequest(srv.port, "/api/v1/health");
  assert.equal(api.headers["x-content-type-options"], "nosniff");
  assert.equal(api.headers["cross-origin-resource-policy"], "same-origin");
});
