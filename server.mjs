// pib server: one pi RPC child, one browser page, nothing else.
import { execFileSync, spawn } from "node:child_process";
import { gzipSync } from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, statSync, truncateSync, watch } from "node:fs";
import { open, readFile, readdir, realpath, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, "public");

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const CWD = path.resolve(opt("--cwd", process.cwd()));
const PORT = Number(opt("--port", process.env.PIB_PORT || 4780));
const HOST = "127.0.0.1";
const PI = process.env.PIB_PI || "pi";
const SESSION_DIR = process.env.PI_CODING_AGENT_SESSION_DIR || path.join(homedir(), ".pi/agent/sessions");
// Same log file the CLI opens for the server's stdout/stderr.
const LOG_FILE = path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "pib", "pib.log");
const LOG_LIMIT = 1024 * 1024;
const INSTANCE = randomUUID();
let currentSessionId = null;

const GLYPH_TERMINAL =
  "M17 665Q0 682 0.0 706.0Q0 730 17.0 747.0Q34 764 58.0 764.0Q82 764 99 747L445 400Q462 384 462.0 360.0Q462 336 445 319L99 -27Q82 -44 58.0 -44.0Q34 -44 17.0 -27.0Q0 -10 0.0 14.0Q0 38 17 54L322 360ZM462 71H981Q1006 70 1022.0 54.0Q1038 38 1038.0 14.0Q1038 -10 1022.0 -27.0Q1006 -44 981 -44H462Q438 -44 421.0 -27.0Q404 -10 404.0 14.0Q404 38 421.0 54.0Q438 70 462 71Z";

// ---------------------------------------------------------------- theme

const THEME_DIR = path.join(homedir(), ".local/state/omarchy/current/theme");
const COLORS_FILE = path.join(THEME_DIR, "colors.toml");

function readColors() {
  const out = {};
  try {
    for (const line of readFileSync(COLORS_FILE, "utf8").split("\n")) {
      const m = /^\s*([a-z_]+)\s*=\s*"([^"]*)"/.exec(line);
      if (m) out[m[1]] = m[2];
    }
  } catch {}
  return out;
}

function themeFrom(colors) {
  const c = colors;
  return {
    mode: c.mode === "light" ? "light" : "dark",
    bg: c.background || "#121212",
    bgDeep: c.dark_background || c.darker_background || "#0d0d0d",
    bgRaised: c.lighter_background || "#1e1e1e",
    fg: c.foreground || "#bebebe",
    dim: c.light_foreground || "#8a8a8d",
    faint: c.dark_foreground || "#555555",
    accent: c.accent || "#e68e0d",
    sel: c.selection || "#2a2a2a",
    red: c.red || "#d35f5f",
    green: c.green || "#ffc107",
    yellow: c.yellow || "#ffd75f",
    orange: c.orange || "#ff9f43",
    cyan: c.cyan || "#6fc3df",
    blue: c.blue || "#7aa2f7",
    magenta: c.magenta || "#d183e8",
    brown: c.brown || "#a0715a",
  };
}

// ---------------------------------------------------------------- palette

// Every colour on the page is the theme's. A theme names eight colours, and a
// packed palette repeats a hue — accent is often the same as blue, and a
// monochrome theme can name red four times — so the roles are seated one at a
// time at the nearest free hue the theme can give. A provider, a thinking
// level, a tool and a syntax token then never wear the same colour by accident,
// and the only colours on the page are turns of the theme's own.
// Red is the error colour everywhere, so it is seated first and never moves.
const ROLES = ["red", "blue", "green", "magenta", "orange", "cyan", "accent", "yellow"];

const TOOLS = {
  read: "blue",
  write: "green",
  edit: "magenta",
  bash: "orange",
  grep: "cyan",
  web: "accent",
  codemode: "yellow",
};

// Token roles borrow the palette wholesale: a keyword and an edit are the same
// family of colour, which is the point.
const SYNTAX = {
  text: "text",
  subtext: "subtext",
  overlay: "overlay",
  red: "red",
  green: "green",
  yellow: "yellow",
  blue: "blue",
  mauve: "magenta",
  teal: "cyan",
  sky: "accent",
  peach: "orange",
  grey: "muted",
};

// A theme may pack its palette close — starship puts five of its eight colours
// inside 45°, gruvbox puts orange and yellow 17° apart — so a role first steps
// to another lightness of its own hue, which keeps the family, and only turns
// the wheel once the levels are spent. Red is the error colour everywhere, so
// it is seated first and never moves.
const MIN_HUE_GAP = 24;
const MIN_L_GAP = 0.07;
const SEATS = [
  ...([0, 0.07, -0.07, 0.14, -0.14, 0.21, -0.21].map((dl) => ({ dh: 0, dl }))),
  ...([30, -30, 60, -60, 90, -90, 120, -120, 150, -150, 180].map((dh) => ({ dh, dl: 0 }))),
];

function hslOf(hex) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return null;
  const s = m[1].length === 3 ? m[1].replace(/./g, (c) => c + c) : m[1];
  const n = parseInt(s, 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const sat = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h =
    max === r ? ((g - b) / d + (g < b ? 6 : 0)) * 60 : max === g ? ((b - r) / d + 2) * 60 : ((r - g) / d + 4) * 60;
  return { h, s: sat, l };
}

function hexOf({ h, s, l }) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = ((((h % 360) + 360) % 360) / 60);
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const [r, g, b] =
    hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x] : hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x];
  const m = l - c / 2;
  const to = (v) => Math.round(Math.min(1, Math.max(0, v + m)) * 255).toString(16).padStart(2, "0");
  return `#${to(r)}${to(g)}${to(b)}`;
}

const hueGap = (a, b) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

const rgbOf = (hex) => {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || "").trim());
  if (!m) return null;
  const n = parseInt(m[1].length === 3 ? m[1].replace(/./g, (c) => c + c) : m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

// The tone between two colours the theme already ships: used for the text
// tiers, which are a hierarchy of quiet and must not depend on what a theme
// happens to call `light_foreground`.
function mixHex(a, b, amount) {
  const pa = rgbOf(a);
  const pb = rgbOf(b);
  if (!pa || !pb) return a;
  const to = (i) => Math.round(pa[i] + (pb[i] - pa[i]) * amount).toString(16).padStart(2, "0");
  return `#${to(0)}${to(1)}${to(2)}`;
}

function palette(t) {
  const light = t.mode === "light";
  // Some themes ship colours meant for a background they are not on, and a
  // stepped or turned role has no author behind it: hold both in a band that
  // stays legible over the page.
  const clampL = (l) => (light ? Math.min(Math.max(l, 0.28), 0.56) : Math.min(Math.max(l, 0.4), 0.76));
  const accent = hslOf(t.accent) || { h: 38, s: 0.6, l: 0.5 };
  const seats = [];
  const out = {};
  for (const name of ROLES) {
    const source = hslOf(t[name]) || accent;
    // A grey has no hue to give: borrow the accent's rather than tinting grey
    // at hue 0, which is red.
    const base = source.s < 0.15 ? { h: accent.h, s: accent.s, l: source.l } : source;
    let seat = null;
    for (const { dh, dl } of SEATS) {
      const h = (base.h + dh + 360) % 360;
      const l = clampL(base.l + dl);
      // Far enough apart to read: another turn of the wheel, or the same hue at
      // a level the colours above it do not already use.
      if (seats.every((o) => hueGap(o.h, h) >= MIN_HUE_GAP || Math.abs(o.l - l) >= MIN_L_GAP)) {
        seat = { h, l };
        break;
      }
    }
    seat = seat || { h: base.h, l: clampL(base.l) };
    seats.push(seat);
    out[name] = hexOf({ h: seat.h, s: Math.max(base.s, 0.3), l: seat.l });
  }
  // The text tiers are the page's own foreground, stepped toward its
  // background: a hierarchy of quiet, not a colour.
  out.text = t.fg;
  out.subtext = mixHex(t.fg, t.bg, 0.3);
  out.muted = mixHex(t.fg, t.bg, 0.45);
  out.overlay = mixHex(t.fg, t.bg, 0.62);
  return out;
}

function toolColors(roles) {
  const out = {};
  for (const [tool, role] of Object.entries(TOOLS)) out[tool] = roles[role];
  out.other = roles.muted;
  return out;
}

function syntaxColors(roles) {
  const out = {};
  for (const [token, role] of Object.entries(SYNTAX)) out[token] = roles[role];
  return out;
}

function readFont() {
  if (process.env.PIB_FONT) return process.env.PIB_FONT;
  try {
    return execFileSync("omarchy", ["font", "current"], { encoding: "utf8", timeout: 2000 }).trim();
  } catch {
    return "";
  }
}

// fontconfig is the source of truth: `omarchy font set` rewrites its config, and
// a reload of this page should pick the new monospace up without a restart.
function readFontStack() {
  return `"${readFont() || "JetBrainsMono Nerd Font"}", ui-monospace, SFMono-Regular, Menlo, monospace`;
}

let mono = readFontStack();
let theme = themeFrom(readColors());
{
  const roles = palette(theme);
  theme = { ...theme, syntax: syntaxColors(roles), tool: toolColors(roles), mono };
}

try {
  const stateDir = path.dirname(THEME_DIR);
  let timer = null;
  watch(stateDir, { persistent: false }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const next = { ...themeFrom(readColors()), mono };
      const roles = palette(next);
      next.syntax = syntaxColors(roles);
      next.tool = toolColors(roles);
      if (JSON.stringify(next) !== JSON.stringify(theme)) {
        theme = next;
        broadcast({ type: "theme", theme });
      }
    }, 120);
  });
} catch {}

try {
  const fontDir = path.join(homedir(), ".config/fontconfig");
  let timer = null;
  watch(fontDir, { persistent: false }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const next = readFontStack();
      if (next === mono) return;
      mono = next;
      theme = { ...theme, mono };
      broadcast({ type: "theme", theme });
    }, 200);
  });
} catch {}

// ---------------------------------------------------------------- SSE

const clients = new Set();

const HISTORY_BUDGET = 1500 * 1000;
// A phone that fell asleep with the socket half open stops reading while TCP
// keeps accepting writes. The hello is capped well below this, so only a
// stream that stopped draining can trip it.
const MAX_BACKLOG = 12 * 1024 * 1024;

function dropClient(client, why) {
  if (client.closed) return;
  client.closed = true;
  clients.delete(client);
  console.error(`pib: viewer dropped (${why}), ${client.res.writableLength} buffered`);
  try {
    client.res.destroy();
  } catch {}
}

let eventSeq = 0;

function broadcast(payload) {
  // Records from onRecord already carry a seq; locally generated payloads get
  // theirs here, so every broadcast can be ordered against the replay journal.
  if (payload.seq == null) payload.seq = ++eventSeq;
  for (const c of clients) {
    if (c.booting) c.queue.push(payload);
    else c.send(payload);
  }
}

// ---------------------------------------------------------------- pi RPC

let streaming = false;
let piDead = false;
let lastQueue = { steering: [], followUp: [] };

const piArgs = ["--mode", "rpc"];
if (process.env.PIB_MODEL) piArgs.push("--model", process.env.PIB_MODEL);
if (process.env.PIB_PROVIDER) piArgs.push("--provider", process.env.PIB_PROVIDER);

const pi = spawn(PI, piArgs, {
  cwd: CWD,
  env: process.env,
  stdio: ["pipe", "pipe", "pipe"],
});

// A dead pi turns later writes into async EPIPE errors; without these
// listeners node would treat them as uncaught exceptions.
pi.stdin.on("error", () => {});
pi.stdout.on("error", () => {});
pi.stderr.on("error", () => {});

pi.on("error", (err) => {
  piDead = true;
  streaming = false;
  const reason = String(err.message || err);
  for (const [, p] of pending) p.reject(new Error(reason));
  pending = new Map();
  for (const c of clients) c.send({ type: "dead", code: null, error: reason });
});

let pending = new Map();
let seq = 0;

function rpc(command, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (piDead) return reject(new Error("pi process is not running"));
    const id = `pib-${++seq}`;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout: ${command.type}`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });
    try {
      pi.stdin.write(JSON.stringify({ ...command, id }) + "\n");
    } catch (e) {
      pending.delete(id);
      clearTimeout(timer);
      reject(e);
    }
  });
}

function onRecord(rec) {
  if (rec.type === "response" && rec.id && pending.has(rec.id)) {
    // Everything before this answer is what the answer reflects; records that
    // share its stdout chunk but come after it are not in it.
    rec.atSeq = eventSeq;
    const p = pending.get(rec.id);
    pending.delete(rec.id);
    p.resolve(rec);
    return;
  }
  if (rec.type === "extension_ui_request") {
    // No dialog UI in pib: cancel blocking dialogs so the agent never waits,
    // and surface notifications as transcript lines.
    if (["select", "confirm", "input", "editor"].includes(rec.method)) {
      try {
        pi.stdin.write(JSON.stringify({ type: "extension_ui_response", id: rec.id, cancelled: true }) + "\n");
      } catch {}
      broadcast({
        type: "ui_note",
        tone: "err",
        text: `${rec.title || rec.method}: needs an interactive dialog, cancelled`,
      });
      return;
    }
    if (rec.method === "notify" && rec.message) {
      broadcast({ type: "ui_note", tone: rec.notifyType === "error" ? "err" : "", text: rec.message });
      return;
    }
    return;
  }
  if (rec.type === "agent_start") streaming = true;
  if (rec.type === "agent_settled") streaming = false;
  if (rec.type === "queue_update") lastQueue = { steering: rec.steering || [], followUp: rec.followUp || [] };
  rec.seq = ++eventSeq;
  trackReplay(rec);
  broadcast(rec);
}

// Events after the last persisted message, replayed to a page that reconnects
// mid-run: the assistant message currently streaming, or the running tool.
// Deltas are merged so a long stream stays small.
let replay = [];

function trackReplay(rec) {
  const t = rec.type;
  // A turn can be replayed as: the answer being written, plus the latest state
  // of every tool it started — tools run in parallel, so one slot is not enough.
  if (t === "agent_start" || t === "agent_settled") {
    replay = [];
    return;
  }
  const dropAnswer = () => {
    replay = replay.filter((e) => e.type !== "message_start" && e.type !== "message_update");
  };
  if (t === "message_start") {
    if (rec.message?.role === "assistant") {
      dropAnswer();
      replay.push(rec);
    }
    return;
  }
  if (t === "message_end") {
    if (rec.message?.role === "assistant") dropAnswer();
    return;
  }
  if (t === "tool_execution_start") {
    replay = replay.filter((e) => !(e.type === "tool_execution_start" && e.toolCallId === rec.toolCallId));
    replay.push(rec);
    return;
  }
  if (t === "tool_execution_update") {
    const i = replay.findIndex((e) => e.type === "tool_execution_update" && e.toolCallId === rec.toolCallId);
    if (i >= 0) replay[i] = rec;
    else replay.push(rec);
    return;
  }
  if (t === "tool_execution_end") {
    // The end carries the result, so the start and the partials are noise now.
    replay = replay.filter((e) => !(e.toolCallId === rec.toolCallId && e.type !== "tool_execution_end"));
    replay.push(rec);
    return;
  }
  if (t === "message_update") {
    const e = rec.assistantMessageEvent;
    if (e && (e.type === "text_delta" || e.type === "thinking_delta")) {
      const key = `${e.type}:${e.contentIndex}`;
      const i = replay.findLastIndex(
        (x) =>
          x.type === "message_update" &&
          x.assistantMessageEvent &&
          `${x.assistantMessageEvent.type}:${x.assistantMessageEvent.contentIndex}` === key,
      );
      if (i >= 0) {
        // A new record: the old one may already sit in a client's queue, and
        // growing it there would send the same text twice on reconnect.
        const prev = replay[i];
        replay[i] = {
          ...rec,
          usage: rec.usage || prev.usage,
          assistantMessageEvent: { ...e, delta: (prev.assistantMessageEvent.delta || "") + (e.delta || "") },
        };
        return;
      }
    }
    replay.push(rec);
  }
}

// Strict JSONL framing on LF only (see pi docs: readline splits on U+2028).
let stdoutBuf = "";
pi.stdout.setEncoding("utf8");
pi.stdout.on("data", (chunk) => {
  stdoutBuf += chunk;
  let i;
  while ((i = stdoutBuf.indexOf("\n")) >= 0) {
    const line = stdoutBuf.slice(0, i).replace(/\r$/, "");
    stdoutBuf = stdoutBuf.slice(i + 1);
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    onRecord(rec);
  }
});

pi.stderr.setEncoding("utf8");
pi.stderr.on("data", (d) => process.stderr.write(d));

pi.on("exit", (code) => {
  piDead = true;
  streaming = false;
  for (const [, p] of pending) p.reject(new Error("pi process exited"));
  pending = new Map();
  broadcast({ type: "dead", code });
});

// ---------------------------------------------------------------- sessions

function sessionText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text")
    .map((b) => b.text || "")
    .join(" ");
}

async function readSessionHead(file) {
  const fh = await open(file, "r");
  try {
    const size = Math.min((await fh.stat()).size, 64 * 1024);
    const buf = Buffer.alloc(size);
    const { bytesRead } = await fh.read(buf, 0, size, 0);
    let header = null;
    let title = "";
    for (const line of buf.subarray(0, bytesRead).toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        if (header) break;
        continue;
      }
      if (!header) {
        if (rec.type !== "session") return null;
        header = rec;
        continue;
      }
      if (rec.type === "message" && rec.message && rec.message.role === "user") {
        title = sessionText(rec.message.content);
        if (title.trim()) break;
      }
    }
    return header ? { header, title } : null;
  } finally {
    await fh.close();
  }
}

function fmtCount(n) {
  n = Number(n) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1e3) return Math.round(n / 1e3) + "k";
  return String(Math.round(n));
}

async function stateForClient() {
  const st = await rpc({ type: "get_state" });
  if (!st.success || !st.data) return null;
  return {
    model: st.data.model || null,
    thinkingLevel: st.data.thinkingLevel || null,
  };
}

async function listSessions() {
  const out = [];
  let groups = [];
  try {
    groups = await readdir(SESSION_DIR, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const group of groups) {
    if (!group.isDirectory()) continue;
    const dir = path.join(SESSION_DIR, group.name);
    let files = [];
    try {
      files = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of files) {
      if (!name.endsWith(".jsonl")) continue;
      const file = path.join(dir, name);
      try {
        const st = await stat(file);
        const head = await readSessionHead(file);
        if (!head) continue;
        const title = head.title.replace(/\s+/g, " ").trim();
        out.push({
          id: head.header.id,
          path: file,
          cwd: head.header.cwd || "",
          modified: st.mtimeMs,
          title: title ? (title.length > 120 ? title.slice(0, 120) + "…" : title) : "(empty)",
          current: head.header.id === currentSessionId,
        });
      } catch {}
    }
  }
  out.sort((a, b) => b.modified - a.modified);
  return out.slice(0, 200);
}

function isSessionPath(file) {
  const resolved = path.resolve(String(file || ""));
  return resolved.startsWith(SESSION_DIR + path.sep) && resolved.endsWith(".jsonl");
}

// Switching, creating, cloning and deleting all move the same state; running
// them concurrently lets two devices interleave a check and a change.
let sessionMutation = Promise.resolve();

function withSessionLock(fn) {
  const run = sessionMutation.then(fn, fn);
  sessionMutation = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function syncSessionId() {
  try {
    const state = await rpc({ type: "get_state" });
    if (state.success && state.data?.sessionId) {
      currentSessionId = state.data.sessionId;
      // Another device changed the session: say so, so its page can follow
      // instead of appending a new session's turns to the old transcript.
      broadcast({ type: "state", sessionId: currentSessionId });
    }
  } catch {}
}

async function handleSessions(req, res) {
  try {
    return json(res, 200, { ok: true, sessions: await listSessions(), currentSessionId });
  } catch (e) {
    return json(res, 500, { ok: false, error: String(e.message || e) });
  }
}

async function handleSwitchSessions(req, res) {
  const body = await readJson(req, res);
  if (!body) return;
  return withSessionLock(async () => {
    const file = String(body.path || "");
    if (!isSessionPath(file)) return json(res, 400, { ok: false, error: "invalid session path" });
    if (streaming) return json(res, 409, { ok: false, error: "a run is in progress" });
    try {
      await stat(file);
      const result = await rpc({ type: "switch_session", sessionPath: file });
      if (!result.success) return json(res, 400, { ok: false, error: result.error || "switch failed" });
      if (result.data?.cancelled) return json(res, 409, { ok: false, error: "switch was cancelled" });
      await syncSessionId();
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message || e) });
    }
  });
}

async function handleNewSession(req, res) {
  return withSessionLock(async () => {
    if (streaming) return json(res, 409, { ok: false, error: "a run is in progress" });
    try {
      const result = await rpc({ type: "new_session" });
      if (!result.success) return json(res, 400, { ok: false, error: result.error || "new session failed" });
      if (result.data?.cancelled) return json(res, 409, { ok: false, error: "new session was cancelled" });
      await syncSessionId();
      return json(res, 200, { ok: true });
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message || e) });
    }
  });
}

async function handleDeleteSession(req, res) {
  const body = await readJson(req, res);
  if (!body) return;
  const file = String(body.path || "");
  if (!isSessionPath(file)) return json(res, 400, { ok: false, error: "invalid session path" });
  return withSessionLock(async () => {
    try {
      const head = await readSessionHead(file);
      if (!head) return json(res, 400, { ok: false, error: "not a session file" });
      // The cached id can be stale or null (before the first page connects),
      // and deleting the file pi is writing loses the history silently.
      let current = null;
      try {
        const state = await rpc({ type: "get_state" });
        if (state.success && state.data?.sessionFile) current = path.resolve(state.data.sessionFile);
      } catch {}
      const isCurrent = current ? path.resolve(file) === current : head.header.id === currentSessionId;
      if (isCurrent) return json(res, 409, { ok: false, error: "cannot delete the current session" });
      await unlink(file);
      return json(res, 200, { ok: true, deleted: file });
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message || e) });
    }
  });
}

// ---------------------------------------------------------------- local commands

const LOCAL_COMMANDS = new Set(["compact", "name", "thinking", "model", "session", "clone", "export"]);

async function handleCommand(req, res) {
  const body = await readJson(req, res);
  if (!body) return;
  const text = String(body.text || "").trim();
  const match = /^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return json(res, 400, { ok: false, error: "not a command" });
  const name = match[1];
  const rest = (match[2] || "").trim();
  if (!LOCAL_COMMANDS.has(name)) return json(res, 400, { ok: false, error: `unknown command: /${name}` });

  try {
    if (name === "compact") {
      const result = await rpc(rest ? { type: "compact", customInstructions: rest } : { type: "compact" }, 600000);
      if (!result.success) throw new Error(result.error || "compact failed");
      const d = result.data || {};
      const range =
        d.tokensBefore != null && d.estimatedTokensAfter != null
          ? `: ${fmtCount(d.tokensBefore)} → ~${fmtCount(d.estimatedTokensAfter)} tokens`
          : "";
      return json(res, 200, { ok: true, note: `compacted${range}`, state: await stateForClient() });
    }

    if (name === "name") {
      if (rest) {
        const r = await rpc({ type: "set_session_name", name: rest });
        if (!r.success) throw new Error(r.error || "rename failed");
        return json(res, 200, { ok: true, note: `session name: ${rest}` });
      }
      const st = await rpc({ type: "get_state" });
      const current = st.success && st.data?.sessionName;
      return json(res, 200, { ok: true, note: current ? `session name: ${current}` : "session has no name" });
    }

    if (name === "thinking") {
      const available = await rpc({ type: "get_available_thinking_levels" });
      const levels = (available.success && available.data?.levels) || [];
      const st = await rpc({ type: "get_state" });
      const current = st.success ? st.data?.thinkingLevel : null;
      if (!rest) {
        return json(res, 200, { ok: true, note: `thinking: ${current || "?"} · levels: ${levels.join(" ")}` });
      }
      if (!levels.includes(rest)) throw new Error(`unknown level: ${rest} (${levels.join(", ")})`);
      const r = await rpc({ type: "set_thinking_level", level: rest });
      if (!r.success) throw new Error(r.error || "failed");
      return json(res, 200, { ok: true, note: `thinking: ${rest}`, state: await stateForClient() });
    }

    if (name === "model") {
      const st = await rpc({ type: "get_state" });
      const current = st.success ? st.data?.model : null;
      if (!rest) {
        return json(res, 200, { ok: true, note: current ? `model: ${current.provider}/${current.id}` : "no model selected" });
      }
      let provider;
      let modelId;
      const slash = rest.indexOf("/");
      if (slash > 0) {
        provider = rest.slice(0, slash);
        modelId = rest.slice(slash + 1);
      } else {
        const available = await rpc({ type: "get_available_models" });
        const models = (available.success && available.data?.models) || [];
        const hit =
          models.find((m) => m.id === rest) ||
          models.find((m) => m.id.endsWith("/" + rest)) ||
          models.find((m) => m.name === rest);
        if (!hit) throw new Error(`model not found: ${rest}`);
        provider = hit.provider;
        modelId = hit.id;
      }
      const r = await rpc({ type: "set_model", provider, modelId });
      if (!r.success) throw new Error(r.error || "failed");
      return json(res, 200, { ok: true, note: `model: ${provider}/${modelId}`, state: await stateForClient() });
    }

    if (name === "session") {
      const r = await rpc({ type: "get_session_stats" });
      if (!r.success) throw new Error(r.error || "failed");
      const d = r.data || {};
      const ctx = d.contextUsage;
      const note =
        `${d.assistantMessages || 0} replies · ${fmtCount(d.tokens?.total || 0)} tokens · ` +
        `$${(Number(d.cost) || 0).toFixed(4)}` +
        (ctx && ctx.percent != null ? ` · ctx ${ctx.percent}%` : "") +
        ` · ${String(d.sessionId || "").slice(0, 8)}`;
      return json(res, 200, { ok: true, note });
    }

    if (name === "export") {
      const result = await rpc(rest ? { type: "export_html", outputPath: rest } : { type: "export_html" }, 120000);
      if (!result.success) throw new Error(result.error || "export failed");
      const path = result.data?.path || rest || "";
      return json(res, 200, { ok: true, note: path ? `exported: ${path}` : "session exported" });
    }

    if (name === "clone") {
      return withSessionLock(async () => {
        if (streaming) return json(res, 409, { ok: false, error: "a run is in progress" });
        try {
          const r = await rpc({ type: "clone" });
          if (!r.success) throw new Error(r.error || "failed");
          if (r.data?.cancelled) throw new Error("clone was cancelled");
          await syncSessionId();
          return json(res, 200, { ok: true, note: "session cloned", reload: true });
        } catch (e) {
          return json(res, 400, { ok: false, error: String(e.message || e) });
        }
      });
    }
  } catch (e) {
    return json(res, 400, { ok: false, error: String(e.message || e) });
  }
}

// ---------------------------------------------------------------- HTTP

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(data),
  });
  res.end(data);
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  let host;
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  // Compare against the Host the request reached us on: a local reverse proxy
  // (tailscale serve) keeps working, cross-site POSTs stay blocked.
  const forwarded = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  return [req.headers.host, forwarded].some((h) => h && String(h) === host);
}

const ALLOWED_HOSTS = new Set(
  String(process.env.PIB_ALLOWED_HOSTS || "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
);

// DNS rebinding defense, applied to every route.
function hostAllowed(req) {
  const raw = String(req.headers.host || "").toLowerCase();
  const host = raw.startsWith("[") ? raw.slice(0, raw.indexOf("]") + 1) : raw.replace(/:\d+$/, "");
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host.endsWith(".ts.net") ||
    ALLOWED_HOSTS.has(host)
  );
}

function parseUrl(raw) {
  try {
    return new URL(raw || "/", `http://${HOST}`);
  } catch {
    return null;
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".svg": "image/svg+xml",
  ".map": "application/json",
};

const MEDIA_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const MEDIA_ROOTS = [homedir(), "/tmp"].map((root) => path.resolve(root));

// Serve a local image referenced from a reply, so `![alt](/path/to.png)`
// renders instead of 404. Only image files under the home directory or /tmp.
async function serveMedia(res, url) {
  const raw = url.searchParams.get("path") || "";
  if (!raw) return false;
  let file;
  try {
    file = await realpath(path.resolve(raw));
  } catch {
    return false;
  }
  if (!MEDIA_ROOTS.some((root) => file === root || file.startsWith(root + path.sep))) return false;
  const ext = path.extname(file).toLowerCase();
  if (!MEDIA_EXTS.has(ext)) return false;
  const type = MIME[ext];
  try {
    const st = await stat(file);
    if (!st.isFile() || st.size > 24 * 1024 * 1024) return false;
    const body = await readFile(file);
    res.writeHead(200, { "content-type": type, "content-length": body.length, "cache-control": "no-store" });
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

// Vendor bundles are the bulk of a cold start and they never change between
// builds of this file, so keep their gzip in memory and hand out 304s.
const gzipCache = new Map();

// A URL that changes with the content can be cached forever: the browser then
// paints from cache on a reload — /new and /resume both reload — instead of
// waiting for the stylesheet, and an edited file gets a new URL by itself.
const assetVersions = new Map();
function assetVersion(rel) {
  let st;
  try {
    st = statSync(path.join(PUBLIC_DIR, rel));
  } catch {
    return "";
  }
  const stamp = `${st.mtimeMs}:${st.size}`;
  const hit = assetVersions.get(rel);
  if (hit && hit.stamp === stamp) return hit.version;
  let version = "";
  try {
    version = createHash("sha1").update(readFileSync(path.join(PUBLIC_DIR, rel))).digest("base64url").slice(0, 10);
  } catch {}
  assetVersions.set(rel, { stamp, version });
  return version;
}

async function serveStatic(req, res, pathname, version) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return false;
  let body;
  try {
    body = await readFile(file);
  } catch {
    return false;
  }
  const dynamic = rel === "index.html";
  if (dynamic) body = Buffer.from(injectTheme(body.toString("utf8")));
  // Only a URL the page itself asked for by version is immutable.
  const fixed = !dynamic && version && version === assetVersion(rel);

  const etag = `"${createHash("sha1").update(body).digest("base64url").slice(0, 16)}"`;
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { etag, "cache-control": fixed ? IMMUTABLE : "no-cache" });
    res.end();
    return true;
  }

  const type = MIME[path.extname(file)] || "application/octet-stream";
  const headers = {
    "content-type": type,
    // The page names each asset by its content, so a versioned URL never
    // changes and a reload paints from cache without revalidating. Anything
    // unversioned (a hard reload, a stale tab) revalidates as before.
    "cache-control": fixed ? IMMUTABLE : "no-cache",
    etag,
    vary: "accept-encoding",
  };
  const compressible = /^(text\/|application\/(json|javascript)|image\/svg)/.test(type);
  let out = body;
  if (compressible && /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""))) {
    const key = etag;
    let gz = gzipCache.get(key);
    if (!gz) {
      gz = gzipSync(body);
      gzipCache.set(key, gz);
    }
    out = gz;
    headers["content-encoding"] = "gzip";
  }
  res.writeHead(200, headers);
  res.end(out);
  return true;
}

// Android installs the page as an app from this: its own icon and splash screen,
// a standalone window. The colors are fixed: the splash belongs to the app, not
// to whichever theme the desktop happens to run.
function serveManifest(res) {
  const body = JSON.stringify({
    id: "/",
    name: "pib",
    short_name: "pib",
    description: "pi coding agent in a terminal-like web UI",
    lang: "zh-CN",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#121212",
    theme_color: "#121212",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "monochrome" },
      { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  });
  res.writeHead(200, {
    "content-type": "application/manifest+json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(body);
}

function injectTheme(html) {
  // `html:root` so that the seated palette beats the fallbacks in style.css,
  // which is loaded after this block. The bare `html` rule is what the first
  // painted frame uses, before style.css has arrived: without it a reload shows
  // the browser's own canvas — and /new and /resume both reload.
  const vars = `html:root{
  --bg:${theme.bg};--bg-deep:${theme.bgDeep};--bg-raised:${theme.bgRaised};
  --fg:${theme.fg};--dim:${theme.dim};--faint:${theme.faint};
  --accent:${theme.accent};--sel:${theme.sel};--red:${theme.red};--green:${theme.green};
  ${Object.entries(theme.tool)
    .map(([k, v]) => `--tool-${k}:${v};`)
    .join("")}
  ${Object.entries(theme.syntax)
    .map(([k, v]) => `--syn-${k}:${v};`)
    .join("")}
  --wash-mix:${theme.mode === "light" ? "30%" : "22%"};
  --mono:${theme.mono};
}
html{background:${theme.bg};color:${theme.fg};color-scheme:${theme.mode}}`;
  return html
    .replace("/* THEME */", vars)
    .replace('<meta name="theme-color" content="#121212" />', `<meta name="theme-color" content="${theme.bg}" />`)
    .replace(/(href|src)="(\/(?:style\.css|app\.js|vendor\/[^"?]+))"/g, (whole, attr, url) => {
      const version = assetVersion(url.slice(1));
      return version ? `${attr}="${url}?v=${version}"` : whole;
    });
}

const IMMUTABLE = "public, max-age=31536000, immutable";

const BODY_LIMIT = 48 * 1024 * 1024;

// Reads a JSON object body, or answers 400 itself and returns null.
async function readJson(req, res) {
  try {
    const body = await readBody(req);
    return body && typeof body === "object" && !Array.isArray(body) ? body : {};
  } catch (e) {
    json(res, 400, { ok: false, error: String(e.message || e) });
    return null;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on("data", (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > BODY_LIMIT) {
        // Stop reading but keep the socket alive so the route can answer 400.
        tooLarge = true;
        chunks.length = 0;
        req.pause();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) return;
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

async function handleSend(req, res) {
  const body = await readJson(req, res);
  if (!body) return;
  const message = typeof body.text === "string" ? body.text.trim() : "";
  const images = (Array.isArray(body.images) ? body.images : [])
    .filter((img) => img && typeof img.data === "string" && /^image\/[a-z0-9.+-]+$/i.test(img.mimeType || ""))
    .map((img) => ({ type: "image", data: img.data, mimeType: img.mimeType }));
  if (!message && images.length === 0) return json(res, 400, { ok: false, error: "empty message" });

  const command = { type: "prompt", message };
  if (images.length) command.images = images;
  if (streaming) command.streamingBehavior = "steer";
  try {
    const result = await rpc(command);
    if (!result.success) return json(res, 400, { ok: false, error: result.error || "prompt failed" });
    return json(res, 200, {
      ok: true,
      disposition: result.data?.disposition,
    });
  } catch (e) {
    return json(res, 500, { ok: false, error: String(e.message || e) });
  }
}

async function handleStop(req, res) {
  // pi's interactive Esc behavior: pull queued messages out of the queue
  // before aborting, so the client can put them back in the editor.
  let cleared = [];
  try {
    const q = await rpc({ type: "clear_queue" }, 10000);
    if (q.success && q.data) {
      cleared = [...(q.data.steering || []), ...(q.data.followUp || [])];
    }
  } catch {}
  try {
    const result = await rpc({ type: "abort" }, 10000);
    return json(res, 200, { ok: true, aborted: result.success, cleared });
  } catch (e) {
    // The queue is already cleared: return the texts even if abort failed.
    return json(res, 200, { ok: true, aborted: false, cleared, error: String(e.message || e) });
  }
}

async function bootstrap(client, known = {}) {
  let events = [];
  let epoch = eventSeq;
  try {
    const state = await rpc({ type: "get_state" });
    const s = state.success ? state.data : {};
    if (s.sessionId) currentSessionId = s.sessionId;
    let sessionDir = CWD;
    if (s.sessionFile) {
      try {
        const head = await readSessionHead(s.sessionFile);
        if (head && head.header.cwd) sessionDir = head.header.cwd;
      } catch {}
    }
    const messages = await rpc({ type: "get_messages" });
    // Everything pi has said up to here is in the hello. Records after this
    // point are not, and are flushed from the queue below; nothing may await
    // between here and the hello.
    epoch = messages.atSeq ?? eventSeq;
    if (client.closed) return;
    const all = (messages.success && messages.data?.messages) || [];
    // A session that has run all day is megabytes of history, and every page
    // load pays for all of it. Keep the newest part that fits and say how much
    // was left behind; the terminal still has everything.
    const kept = [];
    let bytes = 0;
    for (let i = all.length - 1; i >= 0; i--) {
      const size = JSON.stringify(all[i]).length + 2;
      if (kept.length && bytes + size > HISTORY_BUDGET) break;
      kept.push(all[i]);
      bytes += size;
    }
    kept.reverse();
    // A reconnect usually needs the last few messages, not the whole session.
    // Only a page that says how much it already has gets the delta.
    let append = false;
    let out = kept;
    let omitted = all.length - kept.length;
    if (
      Number.isInteger(known.since) &&
      known.since >= 0 &&
      known.since <= all.length &&
      known.session &&
      known.session === (s.sessionId || "")
    ) {
      const delta = all.slice(known.since);
      const size = delta.reduce((n, m) => n + JSON.stringify(m).length + 2, 0);
      if (delta.length <= 400 && size <= HISTORY_BUDGET) {
        append = true;
        out = delta;
        omitted = 0;
      }
    }
    client.send({
      type: "hello",
      cwd: sessionDir,
      home: homedir(),
      instance: INSTANCE,
      theme,
      dead: piDead,
      queue: lastQueue,
      append,
      count: all.length,
      state: {
        model: s.model || null,
        thinkingLevel: s.thinkingLevel || null,
        isStreaming: streaming,
        sessionId: s.sessionId || null,
      },
      messages: out,
      omitted,
    });
    events = replay.slice();
    if (events.length) client.send({ type: "replay", events });
  } catch (e) {
    client.send({
      type: "hello",
      cwd: CWD,
      home: homedir(),
      instance: INSTANCE,
      theme,
      error: String(e.message || e),
      state: {},
      messages: [],
    });
  }
  client.booting = false;
  // The replay journal already carries the latest delta of every text stream
  // and tool it covers. Sending those queued copies as well would append the
  // same words twice on reconnect.
  const replayed = new Set(events.map((e) => e.seq));
  const covered = new Map();
  for (const e of events) {
    const a = e.assistantMessageEvent;
    if (e.type === "message_update" && a && /_delta$/.test(a.type || "")) {
      const key = `${a.type}:${a.contentIndex}`;
      covered.set(key, Math.max(covered.get(key) || 0, e.seq));
    }
    if (e.type === "tool_execution_update" && e.toolCallId) {
      covered.set(`tool:${e.toolCallId}`, Math.max(covered.get(`tool:${e.toolCallId}`) || 0, e.seq));
    }
  }
  for (const payload of client.queue.splice(0)) {
    if (payload.seq <= epoch || replayed.has(payload.seq)) continue;
    const a = payload.assistantMessageEvent;
    const key =
      payload.type === "message_update" && a && /_delta$/.test(a.type || "")
        ? `${a.type}:${a.contentIndex}`
        : payload.type === "tool_execution_update" && payload.toolCallId
          ? `tool:${payload.toolCallId}`
          : null;
    if (key && (covered.get(key) || 0) >= payload.seq) continue;
    client.send(payload);
  }
}

async function route(req, res) {
  const url = parseUrl(req.url);
  if (!url) return json(res, 400, { ok: false, error: "bad request url" });
  if (!hostAllowed(req)) return json(res, 403, { ok: false, error: "host not allowed" });
  // Every write comes from the page, and the page sends its Origin.
  if (req.method === "POST" && !sameOrigin(req)) {
    return json(res, 403, { ok: false, error: "origin not allowed" });
  }
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return json(res, 400, { ok: false, error: "bad path" });
  }

  if (req.method === "GET" && url.pathname === "/api/health") {
    return json(res, 200, {
      ok: true,
      pid: process.pid,
      cwd: CWD,
      port: actualPort,
      viewers: clients.size,
      localViewers: [...clients].filter((c) => c.local && !c.closed).length,
    });
  }

  if (req.method === "GET" && url.pathname === "/api/sessions") {
    return handleSessions(req, res);
  }

  if (req.method === "GET" && url.pathname === "/api/models") {
    try {
      const [available, state] = [await rpc({ type: "get_available_models" }), await rpc({ type: "get_state" })];
      const models = (available.success && available.data?.models) || [];
      const current = state.success && state.data?.model ? `${state.data.model.provider}/${state.data.model.id}` : null;
      return json(res, 200, {
        ok: true,
        current,
        models: models.map((m) => ({
          provider: m.provider,
          id: m.id,
          name: m.name || m.id,
          contextWindow: m.contextWindow || 0,
        })),
      });
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message || e) });
    }
  }

  if (req.method === "GET" && url.pathname === "/api/thinking") {
    try {
      const [available, state] = [await rpc({ type: "get_available_thinking_levels" }), await rpc({ type: "get_state" })];
      return json(res, 200, {
        ok: true,
        current: (state.success && state.data?.thinkingLevel) || null,
        levels: (available.success && available.data?.levels) || [],
      });
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message || e) });
    }
  }

  if (req.method === "GET" && url.pathname === "/api/commands") {
    try {
      const result = await rpc({ type: "get_commands" });
      const commands = (result.success && result.data?.commands) || [];
      return json(res, 200, {
        ok: true,
        commands: commands.map((c) => ({ name: c.name, description: c.description || "", source: c.source || "" })),
      });
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message || e) });
    }
  }

  if (req.method === "POST" && url.pathname === "/api/session/new") {
    return handleNewSession(req, res);
  }

  if (req.method === "POST" && url.pathname === "/api/session/switch") {
    return handleSwitchSessions(req, res);
  }

  if (req.method === "POST" && url.pathname === "/api/session/delete") {
    return handleDeleteSession(req, res);
  }

  if (req.method === "GET" && url.pathname === "/favicon.svg") {
    // U+F120 (nf-fa-terminal) outline from JetBrainsMono Nerd Font, 1000 upem.
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">` +
      `<g transform="translate(8 8) scale(0.011561 -0.011561) translate(-519 -360)">` +
      `<path d="${GLYPH_TERMINAL}" fill="#ffffff"/>` +
      `</g></svg>`;
    res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" });
    return res.end(svg);
  }

  if (req.method === "GET" && url.pathname === "/manifest.webmanifest") {
    return serveManifest(res);
  }

  if (req.method === "GET" && url.pathname === "/api/events") {
    const sinceRaw = url.searchParams.get("since");
    const since = sinceRaw == null ? null : Number(sinceRaw);
    const session = String(url.searchParams.get("session") || "");
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("retry: 1000\n\n");
    const client = {
      res,
      // A tab on this machine arrives with 127.0.0.1 as its Host; a phone comes
      // through tailscale serve and carries the tailnet name.
      local: /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(req.headers.host || "")),
      booting: true,
      closed: false,
      queue: [],
      send(payload) {
        if (this.closed) return;
        try {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        } catch {
          this.closed = true;
          clients.delete(this);
          return;
        }
        if (res.writableLength > MAX_BACKLOG) dropClient(this, "backlog");
      },
    };
    clients.add(client);
    req.on("close", () => {
      client.closed = true;
      clients.delete(client);
      try {
        res.end();
      } catch {}
    });
    bootstrap(client, { since, session }).catch(() => {});
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/command") {
    return handleCommand(req, res);
  }

  if (req.method === "POST" && url.pathname === "/api/send") {
    return handleSend(req, res);
  }

  if (req.method === "POST" && url.pathname === "/api/stop") {
    return handleStop(req, res);
  }

  if (req.method === "POST" && url.pathname === "/api/quit") {
    json(res, 200, { ok: true });
    setTimeout(() => shutdown(0), 150);
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/media") {
    if (await serveMedia(res, url)) return;
    res.writeHead(404, { "content-type": "text/plain", "cache-control": "no-store" });
    res.end("not found");
    return;
  }

  if (req.method === "GET" || req.method === "HEAD") {
    if (await serveStatic(req, res, pathname, url.searchParams.get("v"))) return;
  }

  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
}

const server = createServer((req, res) => {
  // One bad request must not take down the server or orphan the pi child.
  route(req, res).catch((err) => {
    console.error("pib: request failed", err);
    try {
      if (!res.headersSent) json(res, 500, { ok: false, error: "internal error" });
      else res.end();
    } catch {}
  });
});

setInterval(() => {
  for (const c of clients) {
    if (c.closed) continue;
    try {
      c.res.write(": ping\n\n");
    } catch {
      c.closed = true;
      clients.delete(c);
    }
  }
}, 20000).unref();

let actualPort = PORT;

function shutdown(code = 0) {
  for (const c of clients) c.res.end();
  clients.clear();
  server.close();
  try {
    pi.stdin.end();
  } catch {}
  const force = setTimeout(() => {
    try {
      pi.kill("SIGKILL");
    } catch {}
    process.exit(code);
  }, 2500);
  force.unref();
  pi.once("exit", () => process.exit(code));
  setTimeout(() => process.exit(code), 3000).unref();
}

process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));
process.on("SIGHUP", () => shutdown(0));

// Log and keep serving: a stray rejection must not leave pi running without us.
process.on("unhandledRejection", (err) => {
  console.error("pib: unhandled rejection", err);
});
process.on("uncaughtException", (err) => {
  console.error("pib: uncaught exception", err);
});
process.on("exit", () => {
  try {
    pi.kill();
  } catch {}
});

server.on("clientError", (_err, socket) => socket.destroy());

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") console.error(`pib: port ${actualPort} in use`);
  else console.error(err);
  process.exit(1);
});

// Keep the CLI's log file from growing without bound across restarts.
try {
  if (statSync(LOG_FILE).size > LOG_LIMIT) truncateSync(LOG_FILE, 0);
} catch {}

server.listen(actualPort, HOST, () => {
  actualPort = server.address().port;
  console.log(`pib: http://${HOST}:${actualPort}  (${CWD})`);
});
