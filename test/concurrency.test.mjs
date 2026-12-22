import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createSessionStore } from "../src/session-store.mjs";
import { FAKE_PI, jsonRequest, openSse, startServer, tempRoot, writeSessionFile } from "./support/helpers.mjs";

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

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

test("concurrent POST /api/v1/sessions mints distinct ids", async (t) => {
  const root = tempRoot("pib-conc-mint-");
  const srv = await startServer({ env: root.env(), token: "tok-conc-mint" });
  t.after(async () => {
    await srv.stop();
    root.cleanup();
  });

  const count = 8;
  const results = await Promise.all(
    Array.from({ length: count }, () =>
      jsonRequest(srv.base, "/api/v1/sessions", { method: "POST", body: { cwd: root.cwd } }),
    ),
  );
  for (const res of results) {
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.ok, true);
    assert.match(res.data.id, /^[A-Za-z0-9._-]+$/);
  }
  const ids = results.map((r) => r.data.id);
  assert.equal(new Set(ids).size, count, `minted duplicate ids: ${ids.join(", ")}`);
});

test("deleting a session file while its pi runtime is active is refused with 409", async (t) => {
  const root = tempRoot("pib-conc-delete-");
  const srv = await startServer({ env: root.env(), token: "tok-conc-delete" });
  t.after(async () => {
    await srv.stop();
    root.cleanup();
  });

  const file = writeSessionFile(root.sessions, { id: "open-session", cwd: root.cwd, title: "Open session" });
  const sse = await openSse(srv.base, "/api/v1/s/open-session/events");
  t.after(() => sse.close());
  const hello = await sse.next((e) => e.type === "hello");
  assert.equal(hello.missing, undefined);
  assert.equal(hello.dead, false);

  const del = await jsonRequest(srv.base, "/api/v1/session/delete", {
    method: "POST",
    body: { path: file },
  });
  assert.equal(del.status, 409, JSON.stringify(del.data));
  assert.equal(del.data.ok, false);
  assert.equal(existsSync(file), true, "active session file must not be unlinked");
});

test("shutdown while a mint is in flight exits cleanly without orphan pi children", async (t) => {
  const root = tempRoot("pib-conc-shutdown-");
  const token = "tok-conc-shutdown";
  const pidLog = path.join(root.root, "pi-pids.log");
  const wrapper = path.join(root.root, "delayed-pi.sh");
  // Delay pi startup so the mint is still waiting on get_state when shutdown
  // arrives, and record the child pid so we can check for orphans afterwards.
  writeFileSync(
    wrapper,
    [
      "#!/bin/sh",
      'printf \'%s\\n\' "$$" >> "$PIB_PID_LOG"',
      "sleep 1",
      'exec "$PIB_NODE" "$PIB_FAKE_PI" "$@"',
      "",
    ].join("\n"),
  );
  chmodSync(wrapper, 0o755);

  const env = root.env({
    PIB_PI: wrapper,
    PIB_PID_LOG: pidLog,
    PIB_NODE: process.execPath,
    PIB_FAKE_PI: FAKE_PI,
  });
  const srv = await startServer({ env, token });
  let mintPromise = null;
  t.after(async () => {
    if (srv.child.exitCode === null && srv.child.signalCode === null) {
      try {
        srv.child.kill("SIGKILL");
      } catch {}
      await waitExit(srv.child, 1000).catch(() => {});
    }
    await mintPromise?.catch?.(() => {});
    root.cleanup();
  });

  mintPromise = jsonRequest(srv.base, "/api/v1/sessions", { method: "POST", body: { cwd: root.cwd } }).catch(
    () => null,
  );
  const spawnDeadline = Date.now() + 5000;
  let pids = [];
  while (Date.now() < spawnDeadline) {
    try {
      pids = readFileSync(pidLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(Number);
    } catch {}
    if (pids.length) break;
    await sleep(10);
  }
  assert.ok(pids.length > 0, "mint should have spawned a pi child before shutdown");

  const started = Date.now();
  const shutdown = await jsonRequest(srv.base, "/api/v1/shutdown", { method: "POST", body: { token } });
  assert.equal(shutdown.status, 200, JSON.stringify(shutdown.data));
  const exit = await waitExit(srv.child, 8000);
  const elapsed = Date.now() - started;
  const output = srv.getOutput();
  assert.equal(
    exit.code,
    0,
    `server did not exit cleanly after ${elapsed}ms: ${JSON.stringify(exit)}\n${output.out}\n${output.err}`,
  );

  let alive = pids.filter(pidAlive);
  const orphanDeadline = Date.now() + 2000;
  while (alive.length && Date.now() < orphanDeadline) {
    await sleep(25);
    alive = alive.filter(pidAlive);
  }
  assert.deepEqual(alive, [], `orphan fake-pi processes still alive: ${alive.join(", ")}`);
});

test("concurrent session index list/find/sync calls do not throw", async (t) => {
  const root = tempRoot("pib-conc-index-");
  t.after(() => root.cleanup());
  const files = [];
  for (let i = 0; i < 12; i++) {
    files.push(writeSessionFile(root.sessions, { id: `conc-${i}`, cwd: "/w", title: `Task ${i}` }));
  }
  const store = createSessionStore({ sessionDir: root.sessions, dbPath: path.join(root.root, "index.sqlite") });
  t.after(() => store.close());

  const ops = [];
  for (let i = 0; i < 40; i++) {
    ops.push(store.list());
    ops.push(store.findById(`conc-${i % files.length}`));
    ops.push(store.findById(`missing-${i}`));
    ops.push(store.sync());
  }
  await Promise.all(ops);

  for (let i = 0; i < files.length; i++) {
    assert.equal(await store.findById(`conc-${i}`), files[i]);
  }
  const rows = await store.list();
  assert.equal(rows.length, files.length);
});
