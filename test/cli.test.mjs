import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FAKE_PI, REPO, freePort, tempRoot, writeSessionFile } from "./support/helpers.mjs";

const PIB = path.join(REPO, "bin/pib.mjs");

function run(args, { env, cwd = REPO, timeout = 30000 } = {}) {
  const res = spawnSync(process.execPath, [PIB, ...args], { env, cwd, encoding: "utf8", timeout });
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "", error: res.error };
}

test("pib config check reports values, sources and invalid entries", () => {
  const root = tempRoot("pib-cli-config-");
  try {
    const configPath = path.join(root.root, "config.json");
    writeFileSync(configPath, JSON.stringify({ port: 5511, allowedHosts: ["proxy.test"], pi: FAKE_PI }));
    const env = root.env({ PIB_CONFIG: configPath });
    const ok = run(["config", "--json"], { env });
    assert.equal(ok.status, 0, ok.stderr);
    const cfg = JSON.parse(ok.stdout);
    assert.equal(cfg.values.port, 5511);
    assert.equal(cfg.sources.port, "config");
    assert.deepEqual(cfg.values.allowedHosts, ["proxy.test"]);
    assert.equal(cfg.values.pi, FAKE_PI);

    writeFileSync(configPath, JSON.stringify({ port: 99999, bogus: true }));
    const bad = run(["config"], { env });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr + bad.stdout, /Invalid|invalid port|unknown key/);
  } finally {
    root.cleanup();
  }
});

test("pib doctor passes with fake pi and reports a missing pi binary", () => {
  const root = tempRoot("pib-cli-doctor-");
  try {
    const ok = run(["doctor", "--json"], { env: root.env() });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const data = JSON.parse(ok.stdout);
    assert.equal(data.ok, true);
    assert.ok(data.checks.some((c) => c.name === "index" && c.ok));
    assert.ok(data.checks.some((c) => c.name === "pi" && c.ok));

    const bad = run(["doctor", "--json"], { env: root.env({ PIB_PI: "/nonexistent/pi-binary" }) });
    assert.equal(bad.status, 1);
    const badData = JSON.parse(bad.stdout);
    assert.equal(badData.ok, false);
    assert.ok(badData.problems.some((p) => p.startsWith("pi:")));
  } finally {
    root.cleanup();
  }
});

test("cli open/status/doctor/reload/stop drive a supervised server", async (t) => {
  const root = tempRoot("pib-cli-run-");
  const port = await freePort();
  const env = root.env({ PIB_PORT: String(port) });
  let started = false;
  t.after(() => {
    if (started) run(["stop"], { env, timeout: 40000 });
    root.cleanup();
  });

  const open = run(["open"], { env, cwd: root.cwd, timeout: 30000 });
  assert.equal(open.status, 0, open.stdout + open.stderr);
  const m = /pib: (http:\/\/127\.0\.0\.1:(\d+)\/s\/[A-Za-z0-9._-]+)/.exec(open.stdout);
  assert.ok(m, open.stdout);
  const pageUrl = m[1];
  const actualPort = Number(m[2]);
  started = true;

  const page = await fetch(pageUrl);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<script type="module" src="\/app\.js\?v=/);
  assert.match(html, /--bg:/);
  for (const asset of ["/core.js", "/store.js", "/app.js", "/sw.js", "/manifest.webmanifest"]) {
    const res = await fetch(`http://127.0.0.1:${actualPort}${asset}`);
    assert.equal(res.status, 200, asset);
  }
  const js = await (await fetch(`http://127.0.0.1:${actualPort}/app.js`)).text();
  assert.match(js, /from "\/core\.js"/);
  assert.match(js, /\/api\/v1/);

  const status = run(["status", "--json"], { env, timeout: 15000 });
  assert.equal(status.status, 0, status.stderr);
  const st = JSON.parse(status.stdout);
  assert.equal(st.state, "running");
  assert.equal(st.running, true);
  assert.equal(st.lease.port, actualPort);
  assert.equal(st.lease.state, "live");
  assert.equal(typeof st.lease.supervisor, "number");
  assert.equal(st.health.port, actualPort);
  assert.equal(st.health.index.version, 2);
  assert.equal(st.health.eventLoop.thresholdMs >= 1, true);

  const doc = run(["doctor", "--json"], { env, timeout: 15000 });
  assert.equal(doc.status, 0, doc.stdout + doc.stderr);
  const dd = JSON.parse(doc.stdout);
  assert.equal(dd.ok, true);
  assert.ok(dd.checks.some((c) => c.name === "server" && c.ok));

  // Reload stops and starts a new supervised instance.
  const reload = run(["reload"], { env, cwd: root.cwd, timeout: 40000 });
  assert.equal(reload.status, 0, reload.stdout + reload.stderr);
  const status2 = JSON.parse(run(["status", "--json"], { env, timeout: 15000 }).stdout);
  assert.equal(status2.state, "running");
  assert.notEqual(status2.lease.instance, st.lease.instance);
  assert.notEqual(status2.lease.pid, st.lease.pid);
  assert.equal(status2.lease.supervisor, status2.health.supervisor);
  assert.equal(status2.health.v, 1);
  assert.equal(status2.health.protocol, undefined);

  const stop = run(["stop"], { env, timeout: 40000 });
  assert.equal(stop.status, 0, stop.stdout + stop.stderr);
  started = false;
  assert.equal(existsSync(path.join(root.cache, "pib", "server.json")), false);
  const status3 = JSON.parse(run(["status", "--json"], { env, timeout: 15000 }).stdout);
  assert.equal(status3.state, "stopped");
  assert.equal(status3.lease, null);
});

test("index rebuild command recreates the derived index", () => {
  const root = tempRoot("pib-cli-index-");
  try {
    writeSessionFile(root.sessions, { id: "idx-1", cwd: "/w", title: "Index me" });
    writeSessionFile(root.sessions, { id: "idx-2", cwd: "/w", title: "Index me too" });
    const res = run(["index", "rebuild", "--json"], { env: root.env() });
    assert.equal(res.status, 0, res.stderr);
    const stats = JSON.parse(res.stdout);
    assert.equal(stats.count, 2);
    const res2 = run(["index", "rebuild"], { env: root.env() });
    assert.equal(res2.status, 0);
    assert.match(res2.stdout, /2 rows/);
  } finally {
    root.cleanup();
  }
});
