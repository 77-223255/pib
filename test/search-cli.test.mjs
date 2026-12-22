import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { REPO, tempRoot, writeSessionFile } from "./support/helpers.mjs";

const PIB = path.join(REPO, "bin/pib.mjs");

function run(args, env) {
  const res = spawnSync(process.execPath, [PIB, ...args], {
    env,
    cwd: REPO,
    encoding: "utf8",
    timeout: 30000,
  });
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "", error: res.error };
}

function runAsync(args, env, { timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PIB, ...args], {
      env,
      cwd: REPO,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeout);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

test("pib search --limit 1 --json returns at most one result when multiple sessions match", () => {
  const root = tempRoot("pib-search-cli-limit-");
  try {
    writeSessionFile(root.sessions, { id: "limit-a", cwd: "/w", title: "commonterm alpha" });
    writeSessionFile(root.sessions, { id: "limit-b", cwd: "/w", title: "commonterm beta" });
    const res = run(["search", "--limit", "1", "--json", "commonterm"], root.env());
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout);
    assert.equal(data.query, "commonterm");
    assert.equal(data.results.length, 1);
    assert.ok(["limit-a", "limit-b"].includes(data.results[0].id));
  } finally {
    root.cleanup();
  }
});

test("pib search -- --json treats --json as a literal query term", () => {
  const root = tempRoot("pib-search-cli-dashdash-");
  try {
    writeSessionFile(root.sessions, { id: "literal-hit", cwd: "/w", title: "contains --json literally" });
    writeSessionFile(root.sessions, { id: "other-hit", cwd: "/w", title: "unrelated content" });
    const res = run(["search", "--", "--json"], root.env());
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /contains --json literally/);
    assert.doesNotMatch(res.stdout, /unrelated content/);
    // After --, --json is a query term, not the JSON output option.
    assert.doesNotMatch(res.stdout, /^\s*\{/, "output must stay human-readable when --json follows --");
  } finally {
    root.cleanup();
  }
});

test("pib search rejects unknown options with exit code 2 and stderr", () => {
  const root = tempRoot("pib-search-cli-unknown-");
  try {
    const res = run(["search", "--definitely-unknown", "needle"], root.env());
    assert.equal(res.status, 2);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /unknown search option: --definitely-unknown/);
  } finally {
    root.cleanup();
  }
});

test("pib search with a missing query exits 2", () => {
  const root = tempRoot("pib-search-cli-missing-");
  try {
    for (const args of [["search"], ["search", "--json"], ["search", "--limit", "2"]]) {
      const res = run(args, root.env());
      assert.equal(res.status, 2, `${args.join(" ")}\n${res.stderr}`);
      assert.match(res.stderr, /usage: pib search/, args.join(" "));
    }
  } finally {
    root.cleanup();
  }
});

test("pib search reports a running-server search failure and falls back to the local index", async () => {
  const root = tempRoot("pib-search-cli-fallback-");
  const instance = "fake-search-failure";
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/api/v1/health" || url.pathname === "/api/health") {
      res.writeHead(200);
      res.end(JSON.stringify({ v: 1, ok: true, instance, shuttingDown: false }));
      return;
    }
    if (url.pathname === "/api/v1/search" || url.pathname === "/api/search") {
      res.writeHead(500);
      res.end(JSON.stringify({ ok: false, error: "simulated search failure" }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ ok: false, error: "not found" }));
  });
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = server.address().port;
    const leaseFile = path.join(root.cache, "pib", "server.json");
    mkdirSync(path.dirname(leaseFile), { recursive: true });
    writeFileSync(
      leaseFile,
      JSON.stringify({
        instance,
        pid: process.pid,
        cwd: root.cwd,
        port,
        url: `http://127.0.0.1:${port}`,
        state: "live",
      }),
    );
    writeSessionFile(root.sessions, { id: "local-fallback", cwd: "/w", title: "fallbackterm local" });

    const res = await runAsync(["search", "--json", "fallbackterm"], root.env());
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /search via running server failed \(simulated search failure\); trying local index/);
    const data = JSON.parse(res.stdout);
    assert.equal(data.query, "fallbackterm");
    assert.equal(data.results.length, 1);
    assert.equal(data.results[0].id, "local-fallback");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    root.cleanup();
  }
});
