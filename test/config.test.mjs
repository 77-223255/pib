import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, formatConfig, loadConfig } from "../src/config.mjs";

function root() {
  return mkdtempSync(path.join(tmpdir(), "pib-config-"));
}

test("precedence defaults < config file < env < CLI", () => {
  const dir = root();
  const configPath = path.join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ port: 5000, pi: "/cfg/pi", allowedHosts: ["cfg.test"], sessionIdle: 12 }));
  const env = {
    HOME: dir,
    XDG_CONFIG_HOME: dir,
    PIB_CONFIG: configPath,
    PIB_PORT: "6000",
    PIB_ALLOWED_HOSTS: "env.test,env2.test",
  };
  const cfg = loadConfig({ argv: ["--port", "7000"], env });
  assert.equal(cfg.values.port, 7000);
  assert.equal(cfg.sources.port, "cli");
  assert.equal(cfg.values.pi, "/cfg/pi");
  assert.equal(cfg.sources.pi, "config");
  assert.deepEqual(cfg.values.allowedHosts, ["env.test", "env2.test"]);
  assert.equal(cfg.sources.allowedHosts, "env");
  assert.equal(cfg.values.sessionIdle, 12);
  assert.equal(cfg.sources.sessionIdle, "config");
  assert.equal(cfg.problems.length, 0);
  assert.match(formatConfig(cfg), /port\s+7000\s+\(cli\)/);
});

test("defaults apply when no file exists", () => {
  const dir = root();
  const cfg = loadConfig({ argv: [], env: { HOME: dir, XDG_CONFIG_HOME: dir } });
  assert.equal(cfg.values.port, DEFAULT_CONFIG.port);
  assert.equal(cfg.values.sessionIdle, 30);
  assert.equal(cfg.configFound, false);
  assert.equal(cfg.problems.length, 0);
});

test("sessionIdle accepts off/0 and rejects negatives", () => {
  const dir = root();
  const off = loadConfig({ argv: [], env: { HOME: dir, XDG_CONFIG_HOME: dir, PIB_SESSION_IDLE: "off" } });
  assert.equal(off.values.sessionIdle, 0);
  const bad = loadConfig({ argv: [], env: { HOME: dir, XDG_CONFIG_HOME: dir, PIB_PORT: "nope", PIB_SESSION_IDLE: "-2" } });
  assert.equal(bad.values.port, 4780);
  assert.equal(bad.values.sessionIdle, 30);
  assert.equal(bad.problems.length, 2);
});

test("invalid config files report problems with path", () => {
  const dir = root();
  const configPath = path.join(dir, "bad.json");
  writeFileSync(configPath, "{ nope");
  const cfg = loadConfig({ argv: [], env: { HOME: dir, XDG_CONFIG_HOME: dir, PIB_CONFIG: configPath } });
  assert.equal(cfg.configFound, true);
  assert.equal(cfg.problems.length, 1);
  assert.match(cfg.problems[0], /bad\.json/);
  writeFileSync(configPath, JSON.stringify({ unknownKey: 1, port: 99999 }));
  const cfg2 = loadConfig({ argv: [], env: { HOME: dir, XDG_CONFIG_HOME: dir, PIB_CONFIG: configPath } });
  assert.ok(cfg2.problems.some((p) => p.includes("unknown key")));
  assert.ok(cfg2.problems.some((p) => p.includes("invalid port")));
});
