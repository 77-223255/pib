import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createSessionStore } from "../src/session-store.mjs";
import {
  REPO,
  browserRequest,
  jsonRequest,
  openSse,
  startServer,
  tempRoot,
} from "./support/helpers.mjs";

const PIB = path.join(REPO, "bin/pib.mjs");
const textMsg = (role, text) => ({ role, content: [{ type: "text", text }] });

function writeConversation(sessions, id, messages) {
  const dir = path.join(sessions, "--edge--");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `2026-01-01T00-00-00.000Z_${id}.jsonl`);
  const lines = [JSON.stringify({ type: "session", version: 3, id, cwd: "/w", timestamp: new Date().toISOString() })];
  for (const m of messages) {
    lines.push(JSON.stringify({ type: "message", message: m, timestamp: new Date().toISOString() }));
  }
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}

test("search treats %, _, backslash, quotes and short queries literally without throwing", async (t) => {
  const root = tempRoot("pib-search-edge-");
  const fixtures = [
    ["pct", "discount 100% off"],
    ["nopct", "discount 100x off"],
    ["under", "under_score value"],
    ["nounder", "underXscore value"],
    ["slash", "path back\\slash here"],
    ["noslash", "path backslash here"],
    ["quote", 'say "hello" now'],
    ["noquote", "say hello now"],
    ["short", "prefix ab suffix"],
    ["ones", "solo q marker"],
    ["other", "zz top"],
  ];
  for (const [id, text] of fixtures) writeConversation(root.sessions, id, [textMsg("user", text)]);
  const store = createSessionStore({ sessionDir: root.sessions, dbPath: path.join(root.cache, "edge.sqlite") });
  t.after(() => {
    store.close();
    root.cleanup();
  });

  const cases = [
    ["%", ["pct"]],
    ["_", ["under"]],
    ["\\", ["slash"]],
    ['"', ["quote"]],
    ["100%", ["pct"]],
    ["under_score", ["under"]],
    ["back\\slash", ["slash"]],
    ['say "hello"', ["quote"]],
    ["q", ["ones"]],
    ["ab", ["short"]],
    ["zz", ["other"]],
    ["qq", []],
  ];
  for (const [query, expected] of cases) {
    const results = await store.search(query);
    assert.deepEqual(
      results.map((r) => r.id).sort(),
      [...expected].sort(),
      `query ${JSON.stringify(query)} matched the wrong sessions`,
    );
  }
  store.close();

  // The same literal queries over HTTP must not throw or escape their wildcards.
  const srv = await startServer({ env: root.env(), token: "tok-search-edge" });
  t.after(async () => {
    await srv.stop();
    root.cleanup();
  });
  for (const [query, expected] of cases) {
    const res = await jsonRequest(srv.base, `/api/v1/search?q=${encodeURIComponent(query)}`);
    assert.equal(res.status, 200, `query ${JSON.stringify(query)}: ${res.data?.error}`);
    assert.equal(res.data.ok, true);
    assert.deepEqual(
      res.data.results.map((r) => r.id).sort(),
      [...expected].sort(),
      `API query ${JSON.stringify(query)} matched the wrong sessions`,
    );
  }
});

test("deleting a session file and syncing removes its indexed messages from search", async () => {
  const root = tempRoot("pib-search-delete-");
  const store = createSessionStore({ sessionDir: root.sessions, dbPath: path.join(root.cache, "delete.sqlite") });
  try {
    const doomed = writeConversation(root.sessions, "gone", [textMsg("user", "obsolete phoenix marker")]);
    writeConversation(root.sessions, "kept", [textMsg("user", "remaining marker")]);
    assert.deepEqual((await store.search("phoenix")).map((r) => r.id), ["gone"]);
    assert.deepEqual((await store.search("remaining")).map((r) => r.id), ["kept"]);
    assert.equal((await store.list()).length, 2);

    unlinkSync(doomed);
    await store.sync();

    assert.deepEqual(await store.search("phoenix"), []);
    assert.deepEqual((await store.search("remaining")).map((r) => r.id), ["kept"]);
    assert.deepEqual((await store.list()).map((r) => r.id), ["kept"]);
    assert.equal(store.stats().messages, 1);
  } finally {
    store.close();
    root.cleanup();
  }
});

test("pib index rebuild while a live server runs keeps search and list intact", async (t) => {
  const root = tempRoot("pib-search-rebuild-");
  const env = root.env();
  const srv = await startServer({ env, token: "tok-search-rebuild" });
  t.after(async () => {
    await srv.stop();
    root.cleanup();
  });

  const minted = await jsonRequest(srv.base, "/api/v1/sessions", { method: "POST", body: { cwd: root.cwd } });
  assert.equal(minted.status, 200);
  const id = minted.data.id;
  const sse = await openSse(srv.base, `/api/v1/s/${id}/events`);
  t.after(() => sse.close());
  await sse.next((e) => e.type === "hello");
  await jsonRequest(srv.base, `/api/v1/s/${id}/send`, {
    method: "POST",
    body: { text: "find quasar in history" },
  });
  await sse.next((e) => e.type === "agent_settled", 8000);
  sse.close();

  const beforeSearch = await jsonRequest(srv.base, `/api/v1/search?q=quasar`);
  assert.equal(beforeSearch.status, 200);
  assert.equal(beforeSearch.data.results.length, 1);
  assert.equal(beforeSearch.data.results[0].id, id);
  const beforeList = await jsonRequest(srv.base, "/api/v1/sessions");
  assert.equal(beforeList.status, 200);
  assert.ok(beforeList.data.sessions.some((s) => s.id === id));

  const rebuild = spawnSync(process.execPath, [PIB, "index", "rebuild", "--json"], {
    env,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(rebuild.status, 0, rebuild.stderr);
  const stats = JSON.parse(rebuild.stdout);
  assert.equal(stats.count, 1);
  assert.ok(stats.messages >= 1);
  assert.equal(stats.path, path.join(root.cache, "pib", "index.sqlite"));

  const afterSearch = await jsonRequest(srv.base, `/api/v1/search?q=quasar`);
  assert.equal(afterSearch.status, 200);
  assert.equal(afterSearch.data.results.length, 1);
  assert.equal(afterSearch.data.results[0].id, id);
  assert.match(afterSearch.data.results[0].matches[0].snippet, /quasar/);

  const afterList = await jsonRequest(srv.base, "/api/v1/sessions");
  assert.equal(afterList.status, 200);
  assert.ok(afterList.data.sessions.some((s) => s.id === id));

  const health = await jsonRequest(srv.base, "/api/v1/health");
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);
  assert.equal(health.data.index.count, 1);
});

test("missing or unknown Accept-Encoding returns identity and HEAD /app.js is sane", async (t) => {
  const root = tempRoot("pib-encoding-edge-");
  const srv = await startServer({ env: root.env(), token: "tok-encoding-edge" });
  t.after(async () => {
    await srv.stop();
    root.cleanup();
  });
  const plain = await (await fetch(`${srv.base}/app.js`)).text();
  assert.ok(plain.length > 50000);

  const noEncoding = await browserRequest(srv.port, "/app.js");
  assert.equal(noEncoding.status, 200);
  assert.equal(noEncoding.headers["content-encoding"], undefined);
  assert.equal(noEncoding.headers.vary, "Accept-Encoding");
  assert.equal(noEncoding.body.toString("utf8"), plain);

  const unknown = await browserRequest(srv.port, "/app.js", {
    headers: { "accept-encoding": "zstd, deflate" },
  });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.headers["content-encoding"], undefined);
  assert.equal(unknown.headers.vary, "Accept-Encoding");
  assert.equal(unknown.body.toString("utf8"), plain);

  const head = await browserRequest(srv.port, "/app.js", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.match(String(head.headers["content-type"]), /javascript/);
  assert.equal(head.headers["x-content-type-options"], "nosniff");
  assert.equal(head.headers["content-encoding"], undefined);
  assert.equal(Number(head.headers["content-length"]), Buffer.byteLength(plain));
  assert.equal(head.body.length, 0);
});
