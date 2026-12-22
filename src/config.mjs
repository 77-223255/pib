// Layered pib configuration: defaults < config file < environment < CLI.
//
// The config file is optional: ~/.config/pib/config.json (or PIB_CONFIG).
// Invalid entries are reported in `problems`; valid values still load and
// every value keeps the source it came from, so `pib config check` can explain
// precedence without guessing.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { normalizeHostList } from "./protocol.mjs";

export const DEFAULT_CONFIG = Object.freeze({
  port: 4780,
  pi: "pi",
  model: "",
  provider: "",
  allowedHosts: [],
  sessionIdle: 30,
  font: "",
});

const FILE_KEYS = new Set(["port", "pi", "model", "provider", "allowedHosts", "sessionIdle", "font"]);

function flagValue(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : undefined;
}

function parsePort(raw) {
  let n;
  if (typeof raw === "number") n = raw;
  else if (typeof raw === "string" && /^\s*\d+\s*$/.test(raw)) n = Number(raw.trim());
  else return { error: `port must be a number 0-65535 (got ${JSON.stringify(raw)})` };
  if (!Number.isInteger(n) || n < 0 || n > 65535) return { error: `invalid port: ${String(raw)}` };
  return { value: n };
}

function parseIdle(raw) {
  if (typeof raw === "string" && raw.trim().toLowerCase() === "off") return { value: 0 };
  let n;
  if (typeof raw === "number") n = raw;
  else if (typeof raw === "string" && /^\s*\d+(?:\.\d+)?\s*$/.test(raw)) n = Number(raw.trim());
  else return { error: `sessionIdle must be a number or off (got ${JSON.stringify(raw)})` };
  if (!Number.isFinite(n) || n < 0) return { error: `invalid sessionIdle: ${String(raw)}` };
  return { value: n };
}

function readConfigFile(configPath) {
  if (!existsSync(configPath)) return { values: {}, problems: [], found: false };
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { values: {}, problems: [`${configPath}: config must be a JSON object`], found: true };
    }
    const values = {};
    const problems = [];
    for (const [key, value] of Object.entries(parsed)) {
      if (!FILE_KEYS.has(key)) {
        problems.push(`${configPath}: unknown key "${key}"`);
        continue;
      }
      values[key] = value;
    }
    return { values, problems, found: true };
  } catch (e) {
    return { values: {}, problems: [`${configPath}: ${String(e.message || e)}`], found: true };
  }
}

export function configFilePath(env = process.env) {
  if (env.PIB_CONFIG) return path.resolve(env.PIB_CONFIG);
  const base = env.XDG_CONFIG_HOME || path.join(env.HOME || homedir(), ".config");
  return path.join(base, "pib", "config.json");
}

export function defaultCacheDir(env = process.env) {
  return path.join(env.XDG_CACHE_HOME || path.join(env.HOME || homedir(), ".cache"), "pib");
}

export function sessionDirFromEnv(env = process.env) {
  return env.PI_CODING_AGENT_SESSION_DIR || path.join(env.HOME || homedir(), ".pi/agent/sessions");
}

/**
 * Load pib's layered config.
 * @param {{argv?: string[], env?: Record<string, string|undefined>}} options
 */
export function loadConfig({ argv = [], env = process.env } = {}) {
  const values = { ...DEFAULT_CONFIG, allowedHosts: [] };
  const sources = Object.fromEntries(Object.keys(DEFAULT_CONFIG).map((k) => [k, "default"]));
  const problems = [];
  const file = configFilePath(env);
  const fileResult = readConfigFile(file);
  problems.push(...fileResult.problems);

  const apply = (key, raw, source, parser, label) => {
    if (raw === undefined) return;
    const parsed = parser(raw);
    if (parsed.error) {
      problems.push(`${source} ${label || key}: ${parsed.error}`);
      return;
    }
    values[key] = parsed.value;
    sources[key] = source;
  };

  // Config file layer.
  for (const [key, raw] of Object.entries(fileResult.values)) {
    if (key === "port") apply("port", raw, "config", parsePort);
    else if (key === "sessionIdle") apply("sessionIdle", raw, "config", parseIdle);
    else if (key === "allowedHosts") {
      if (typeof raw !== "string" && !Array.isArray(raw)) problems.push(`config allowedHosts: must be a string or array`);
      else {
        values.allowedHosts = normalizeHostList(raw);
        sources.allowedHosts = "config";
      }
    } else if (typeof raw !== "string") problems.push(`config ${key}: must be a string`);
    else {
      values[key] = raw;
      sources[key] = "config";
    }
  }

  // Environment layer.
  if (env.PIB_PORT !== undefined) apply("port", env.PIB_PORT, "env", parsePort, "PIB_PORT");
  if (env.PIB_SESSION_IDLE !== undefined) apply("sessionIdle", env.PIB_SESSION_IDLE, "env", parseIdle, "PIB_SESSION_IDLE");
  if (env.PIB_PI !== undefined) {
    values.pi = env.PIB_PI;
    sources.pi = "env";
  }
  if (env.PIB_MODEL !== undefined) {
    values.model = env.PIB_MODEL;
    sources.model = "env";
  }
  if (env.PIB_PROVIDER !== undefined) {
    values.provider = env.PIB_PROVIDER;
    sources.provider = "env";
  }
  if (env.PIB_ALLOWED_HOSTS !== undefined) {
    values.allowedHosts = normalizeHostList(env.PIB_ALLOWED_HOSTS);
    sources.allowedHosts = "env";
  }
  if (env.PIB_FONT !== undefined) {
    values.font = env.PIB_FONT;
    sources.font = "env";
  }

  // CLI layer. A bare `--port` with no value is a problem, not a silent default.
  const portIdx = argv.indexOf("--port");
  if (portIdx >= 0) {
    const cliPort = argv[portIdx + 1];
    if (cliPort === undefined || cliPort.startsWith("--")) {
      problems.push("cli --port: missing value");
    } else {
      apply("port", cliPort, "cli", parsePort, "--port");
    }
  }

  return { values, sources, problems, configPath: file, configFound: fileResult.found };
}

export function formatConfig(cfg) {
  const lines = [
    `config file  ${cfg.configPath}${cfg.configFound ? "" : " (absent)"}`,
    `port         ${cfg.values.port}  (${cfg.sources.port})`,
    `pi           ${cfg.values.pi || "(unset)"}  (${cfg.sources.pi})`,
    `model        ${cfg.values.model || "(default)"}  (${cfg.sources.model})`,
    `provider     ${cfg.values.provider || "(default)"}  (${cfg.sources.provider})`,
    `allowedHosts ${cfg.values.allowedHosts.length ? cfg.values.allowedHosts.join(", ") : "(none)"}  (${cfg.sources.allowedHosts})`,
    `sessionIdle  ${cfg.values.sessionIdle === 0 ? "off" : `${cfg.values.sessionIdle}s`}  (${cfg.sources.sessionIdle})`,
    `font         ${cfg.values.font || "(omarchy default)"}  (${cfg.sources.font})`,
  ];
  if (cfg.problems.length) lines.push(...cfg.problems.map((p) => `problem: ${p}`));
  return lines.join("\n");
}
