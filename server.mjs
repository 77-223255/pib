// pib server: one pi RPC child per open session, addressed by the page URL.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, renameSync, statSync, truncateSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { open, readFile, readdir, realpath, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIN_NODE = [26, 15, 1];
const node = process.versions.node.split(".").map(Number);
if (node[0] < MIN_NODE[0] || (node[0] === MIN_NODE[0] && (node[1] < MIN_NODE[1] || (node[1] === MIN_NODE[1] && node[2] < MIN_NODE[2])))) {
  console.error(`pib: Node ${MIN_NODE.join(".")}+ is required (running ${process.versions.node})`);
  process.exit(1);
}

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
const CACHE_DIR = path.dirname(LOG_FILE);
const LEASE_FILE = path.join(CACHE_DIR, "server.json");
// One identity, supplied by the CLI so it can address us before we exist.
const INSTANCE = opt("--token", randomUUID());

// The server owns its lease: it publishes it, marks it stopping, and removes
// it only if it is still ours. The CLI never writes or deletes this file.
function writeLease(state) {
  try {
    const tmp = LEASE_FILE + ".tmp";
    writeFileSync(
      tmp,
      JSON.stringify({ instance: INSTANCE, pid: process.pid, cwd: CWD, port: actualPort, url: `http://${HOST}:${actualPort}`, state }),
    );
    renameSync(tmp, LEASE_FILE);
  } catch {}
}

function clearLease() {
  try {
    const lease = JSON.parse(readFileSync(LEASE_FILE, "utf8"));
    if (lease.instance === INSTANCE) unlinkSync(LEASE_FILE);
  } catch {}
}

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
        broadcastAll({ type: "theme", theme });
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
      broadcastAll({ type: "theme", theme });
    }, 200);
  });
} catch {}

// ---------------------------------------------------------------- sessions
//
// One pi process is one session, exactly as it is in a terminal. pib keeps a
// pool of them, keyed by the session id in the page URL, and every viewer of a
// session talks to the same child. The pool is disposable: the session file is
// the truth, so a URL brings the runtime back after an idle close or a restart.

const RECENT_TURNS = 3;
// A phone that fell asleep with the socket half open stops reading while TCP
// keeps accepting writes. A single turn can still be large, so the hello is
// bounded by this only as a last-resort stalled-stream check.
const MAX_BACKLOG = 12 * 1024 * 1024;

const runtimes = new Map();
const opening = new Map();
// Every runtime owns one `exited` promise. It is the only "finished" signal:
// reopen, delete, idle close and shutdown all wait on that same promise.
// pi's assertValidSessionId: ids are mostly uuidv7, but --session-id and the
// SDK accept custom ones, and the UI must be able to open what /resume lists.
const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const SESSION_METHODS = {
  "/events": "GET",
  "/send": "POST",
  "/stop": "POST",
  "/command": "POST",
  "/models": "GET",
  "/thinking": "GET",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function broadcast(rt, payload) {
  // Records from onRecord already carry a seq; locally generated payloads get
  // theirs here, so every broadcast can be ordered against the replay journal.
  if (payload.seq == null) payload.seq = ++rt.eventSeq;
  let size;
  for (const c of rt.clients) {
    if (!c.booting) {
      c.send(payload);
      continue;
    }
    // The hello waits on several RPCs. Events during that window are queued
    // instead of written, so the socket backpressure check cannot see them.
    size ??= JSON.stringify(payload).length;
    c.queue.push(payload);
    c.queueBytes += size;
    if (c.queueBytes > MAX_BACKLOG) dropClient(rt, c, "boot backlog");
  }
}

function broadcastAll(payload) {
  for (const rt of runtimes.values()) broadcast(rt, { ...payload });
}

function dropClient(rt, client, why) {
  if (client.closed) return;
  client.closed = true;
  rt.clients.delete(client);
  console.error(`pib: viewer dropped (${why}), ${client.res.writableLength} buffered`);
  try {
    client.res.destroy();
  } catch {}
}

// ---------------------------------------------------------------- pi RPC

const PI_ARGS = ["--mode", "rpc"];
if (process.env.PIB_MODEL) PI_ARGS.push("--model", process.env.PIB_MODEL);
if (process.env.PIB_PROVIDER) PI_ARGS.push("--provider", process.env.PIB_PROVIDER);

function makeRuntime({ id = null, file = null, cwd = CWD } = {}) {
  const rt = {
    id,
    file,
    cwd,
    pi: null,
    pending: new Map(),
    seq: 0,
    clients: new Set(),
    eventSeq: 0,
    // One lifecycle state. get_state is the authority for what clients see;
    // these two flags only keep an in-flight run or compaction from being
    // reaped while no events happen to arrive. agent_start can repeat before
    // a single agent_settled, so streaming is idempotent (not a counter).
    state: "live", // "live" -> "closing" -> "ended"
    streaming: false,
    compacting: false,
    lastQueue: { steering: [], followUp: [] },
    closeReason: null,
    snapshot: { model: null, thinkingLevel: null, retrying: null, dead: null, contextUsage: null },
    replay: [],
    stdoutBuf: "",
    lastUsed: Date.now(),
    contextTimer: null,
    exited: null,
  };
  startRuntime(rt);
  return rt;
}

// exitCode/signalCode are set as soon as the child exits, while `close` may
// still be draining stdout. In that window the runtime is no longer usable,
// but it stays in the pool so no second writer can start.
function gone(rt) {
  return rt.state !== "live" || rt.pi.exitCode !== null || rt.pi.signalCode !== null;
}

function dropRuntime(rt) {
  // A dead child leaves the pool; the next page load attaches a fresh one to
  // the same session file instead of talking to a corpse.
  if (rt.id && runtimes.get(rt.id) === rt) runtimes.delete(rt.id);
}

function startRuntime(rt) {
  const args = PI_ARGS.slice();
  // A file is a session that has run. A minted session has no file until its
  // first message; it has no id to pass yet either.
  if (rt.file) args.push("--session", rt.file);

  const pi = spawn(PI, args, { cwd: rt.cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
  rt.pi = pi;
  // `close` (not `exit`) is the finish line: stdout is drained by then, so a
  // second writer cannot land on the same file and a new runtime cannot
  // collide with the old one's event sequence.
  let settle;
  rt.exited = new Promise((resolve) => {
    settle = resolve;
  });
  pi.on("error", (err) => {
    // Only a failed spawn has no close; write errors have their own listeners.
    if (!pi.pid) settle({ error: String(err.message || err), code: null });
  });
  pi.on("close", (code, signal) => settle({ code, signal }));
  rt.exited.then((result) => finishRuntime(rt, result));

  // A dead pi turns later writes into async EPIPE errors; without these
  // listeners node would treat them as uncaught exceptions.
  pi.stdin.on("error", () => {});
  pi.stdout.on("error", () => {});
  pi.stderr.on("error", () => {});

  // Strict JSONL framing on LF only (see pi docs: readline splits on U+2028).
  pi.stdout.setEncoding("utf8");
  pi.stdout.on("data", (chunk) => {
    rt.stdoutBuf += chunk;
    let i;
    while ((i = rt.stdoutBuf.indexOf("\n")) >= 0) {
      const line = rt.stdoutBuf.slice(0, i).replace(/\r$/, "");
      rt.stdoutBuf = rt.stdoutBuf.slice(i + 1);
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      onRecord(rt, rec);
    }
  });

  pi.stderr.setEncoding("utf8");
  pi.stderr.on("data", (d) => process.stderr.write(d));

  // A pending RPC must not wait for stdout to drain when pi is already gone;
  // final cleanup still belongs to close -> finishRuntime.
  pi.on("exit", () => {
    for (const [, p] of rt.pending) p.reject(new Error("pi process exited"));
    rt.pending = new Map();
  });
}

// The only place that declares a runtime finished. Clients get `dead` before
// their streams are closed, pending RPCs settle once, and the id leaves the
// pool only here.
function finishRuntime(rt, result) {
  if (rt.state === "ended") return;
  rt.state = "ended";
  rt.snapshot.dead = {
    kind: rt.closeReason || (result.error ? "spawn_error" : "exited"),
    code: result.code ?? null,
    error: result.error || null,
  };
  rt.snapshot.retrying = null;
  publishState(rt);
  for (const [, p] of rt.pending) p.reject(new Error(result.error || "pi process exited"));
  rt.pending = new Map();
  if (rt.contextTimer) {
    clearTimeout(rt.contextTimer);
    rt.contextTimer = null;
  }
  // Through broadcast so a viewer still booting gets it after hello.
  broadcast(rt, {
    type: "dead",
    kind: rt.snapshot.dead?.kind || "exited",
    code: result.code ?? null,
    error: result.error,
  });
  for (const c of rt.clients) {
    c.closed = true;
    try {
      c.res.end();
    } catch {}
  }
  rt.clients.clear();
  dropRuntime(rt);
}

function rpc(rt, command, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (gone(rt)) return reject(new Error("pi process is not running"));
    const id = `pib-${++rt.seq}`;
    const timer = setTimeout(() => {
      rt.pending.delete(id);
      reject(new Error(`timeout: ${command.type}`));
    }, timeoutMs);
    rt.pending.set(id, {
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
      rt.pi.stdin.write(JSON.stringify({ ...command, id }) + "\n");
    } catch (e) {
      rt.pending.delete(id);
      clearTimeout(timer);
      reject(e);
    }
  });
}

async function refreshContext(rt) {
  if (!rt.clients.size || gone(rt)) return;
  try {
    const stats = await rpc(rt, { type: "get_session_stats" }, 20000);
    if (!stats.success || gone(rt)) return;
    rt.snapshot.contextUsage = stats.data?.contextUsage || null;
    // Old cached pages still listen for `context`; keep one release of both.
    broadcast(rt, { type: "context", contextUsage: rt.snapshot.contextUsage });
    publishState(rt);
  } catch {}
}

function queueContext(rt) {
  if (!rt.clients.size || gone(rt) || rt.contextTimer) return;
  rt.contextTimer = setTimeout(() => {
    rt.contextTimer = null;
    refreshContext(rt);
  }, 200);
  rt.contextTimer.unref?.();
}

function onRecord(rt, rec) {
  // Any traffic means this runtime is in use: the idle clock follows the run,
  // not just viewer connects and commands.
  rt.lastUsed = Date.now();
  if (rec.type === "response" && rec.id && rt.pending.has(rec.id)) {
    // Everything before this answer is what the answer reflects; records that
    // share its stdout chunk but come after it are not in it.
    rec.atSeq = rt.eventSeq;
    const p = rt.pending.get(rec.id);
    rt.pending.delete(rec.id);
    p.resolve(rec);
    return;
  }
  if (rec.type === "extension_ui_request") {
    // No dialog UI in pib: cancel blocking dialogs so the agent never waits,
    // and surface notifications as transcript lines.
    if (["select", "confirm", "input", "editor"].includes(rec.method)) {
      try {
        rt.pi.stdin.write(JSON.stringify({ type: "extension_ui_response", id: rec.id, cancelled: true }) + "\n");
      } catch {}
      broadcast(rt, {
        type: "ui_note",
        tone: "err",
        text: `${rec.title || rec.method}: needs an interactive dialog, cancelled`,
      });
      return;
    }
    if (rec.method === "notify" && rec.message) {
      broadcast(rt, { type: "ui_note", tone: rec.notifyType === "error" ? "err" : "", text: rec.message });
      return;
    }
    return;
  }
  // pi may emit several agent_start/agent_end runs before one agent_settled
  // (retries, steering, follow-ups), so streaming is a flag, not a counter.
  // These only guard idle reaping; clients read pi's own get_state.
  if (rec.type === "agent_start") rt.streaming = true;
  if (rec.type === "agent_settled") rt.streaming = false;
  if (rec.type === "compaction_start") rt.compacting = true;
  if (rec.type === "compaction_end") rt.compacting = false;
  if (rec.type === "queue_update") rt.lastQueue = { steering: rec.steering || [], followUp: rec.followUp || [] };
  if (rec.type === "auto_retry_start") {
    rt.snapshot.retrying = {
      attempt: rec.attempt ?? null,
      maxAttempts: rec.maxAttempts ?? null,
      delayMs: rec.delayMs ?? null,
      error: rec.errorMessage || null,
    };
  }
  if (rec.type === "auto_retry_end") rt.snapshot.retrying = null;
  if (rec.type === "thinking_level_changed" && rec.level) rt.snapshot.thinkingLevel = rec.level;
  rec.seq = ++rt.eventSeq;
  trackReplay(rt, rec);
  broadcast(rt, rec);
  if (
    rec.type === "agent_start" ||
    rec.type === "agent_settled" ||
    rec.type === "compaction_start" ||
    rec.type === "compaction_end" ||
    rec.type === "auto_retry_start" ||
    rec.type === "auto_retry_end" ||
    rec.type === "thinking_level_changed"
  ) {
    publishState(rt);
  }
  if (rec.type === "turn_end" || rec.type === "agent_settled") queueContext(rt);
}

// Events after the last persisted message, replayed to a page that reconnects
// mid-run: the assistant message currently streaming, or the running tool.
// Deltas are merged so a long stream stays small.
function trackReplay(rt, rec) {
  const t = rec.type;
  // A turn can be replayed as: the answer being written, plus the latest state
  // of every tool it started — tools run in parallel, so one slot is not enough.
  if (t === "agent_start" || t === "agent_settled") {
    rt.replay = [];
    return;
  }
  const dropAnswer = () => {
    rt.replay = rt.replay.filter((e) => e.type !== "message_start" && e.type !== "message_update");
  };
  if (t === "message_start") {
    if (rec.message?.role === "assistant") {
      dropAnswer();
      rt.replay.push(rec);
    }
    return;
  }
  if (t === "message_end") {
    if (rec.message?.role === "assistant") dropAnswer();
    return;
  }
  if (t === "tool_execution_start") {
    rt.replay = rt.replay.filter((e) => !(e.type === "tool_execution_start" && e.toolCallId === rec.toolCallId));
    rt.replay.push(rec);
    return;
  }
  if (t === "tool_execution_update") {
    const i = rt.replay.findIndex((e) => e.type === "tool_execution_update" && e.toolCallId === rec.toolCallId);
    if (i >= 0) rt.replay[i] = rec;
    else rt.replay.push(rec);
    return;
  }
  if (t === "tool_execution_end") {
    // The end carries the result, so the start and the partials are noise now.
    rt.replay = rt.replay.filter((e) => !(e.toolCallId === rec.toolCallId && e.type !== "tool_execution_end"));
    rt.replay.push(rec);
    return;
  }
  if (t === "message_update") {
    const e = rec.assistantMessageEvent;
    if (e && (e.type === "text_delta" || e.type === "thinking_delta")) {
      const key = `${e.type}:${e.contentIndex}`;
      const i = rt.replay.findLastIndex(
        (x) =>
          x.type === "message_update" &&
          x.assistantMessageEvent &&
          `${x.assistantMessageEvent.type}:${x.assistantMessageEvent.contentIndex}` === key,
      );
      if (i >= 0) {
        // A new record: the old one may already sit in a client's queue, and
        // growing it there would send the same text twice on reconnect.
        const prev = rt.replay[i];
        rt.replay[i] = {
          ...rec,
          usage: rec.usage || prev.usage,
          assistantMessageEvent: { ...e, delta: (prev.assistantMessageEvent.delta || "") + (e.delta || "") },
        };
        return;
      }
    }
    rt.replay.push(rec);
  }
}

// ---------------------------------------------------------------- pool

// The default layout puts sessions in one directory per working directory; a
// custom PI_CODING_AGENT_SESSION_DIR writes them flat. Support both.
async function sessionFiles() {
  const out = [];
  let entries;
  try {
    entries = await readdir(SESSION_DIR, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      out.push(path.join(SESSION_DIR, entry.name));
      continue;
    }
    if (!entry.isDirectory()) continue;
    const dir = path.join(SESSION_DIR, entry.name);
    let files;
    try {
      files = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of files) if (name.endsWith(".jsonl")) out.push(path.join(dir, name));
  }
  return out;
}

async function findSessionFile(id) {
  for (const file of await sessionFiles()) {
    if (!path.basename(file).endsWith(`_${id}.jsonl`)) continue;
    // The filename suffix is not unique for custom ids (`x_abc` vs `abc`).
    try {
      const head = await readSessionHead(file);
      if (head && head.header.id === id) return file;
    } catch {}
  }
  return null;
}

// A new tab asks for a new session; pi allocates the id, exactly as it does
// when it starts in a terminal. The file appears with the first message.
async function mintRuntime(cwd) {
  const rt = makeRuntime({ cwd });
  let state;
  try {
    state = await rpc(rt, { type: "get_state" }, 20000);
  } catch (e) {
    disposeRuntime(rt);
    throw e;
  }
  const data = state.success ? state.data : null;
  if (!data?.sessionId) {
    disposeRuntime(rt);
    throw new Error(state.error || "pi did not start");
  }
  rt.id = data.sessionId;
  if (data.sessionFile) rt.file = data.sessionFile;
  runtimes.set(rt.id, rt);
  return rt;
}

async function getRuntime(id) {
  if (opening.has(id)) return opening.get(id);
  // The whole wait-and-reopen must be shared by concurrent callers. If the
  // await happened before `opening` was registered, two requests arriving in
  // the exit window would each start a writer on the same session file.
  const pendingOpen = (async () => {
    const existing = runtimes.get(id);
    if (existing) {
      if (existing.state === "live") return existing;
      await existing.exited;
      dropRuntime(existing);
    }
    const file = await findSessionFile(id);
    // An empty session leaves nothing on disk. If the server that minted it is
    // gone, there is nothing to reattach to; the page starts a new session.
    if (!file) return null;
    let head = null;
    try {
      head = await readSessionHead(file);
    } catch {}
    const dir = head && head.header.cwd ? head.header.cwd : CWD;
    const rt = makeRuntime({ id, file, cwd: dir });
    runtimes.set(id, rt);
    // A spawn error can land before this line; do not keep a corpse.
    if (gone(rt)) runtimes.delete(id);
    return rt;
  })();
  opening.set(id, pendingOpen);
  try {
    return await pendingOpen;
  } finally {
    opening.delete(id);
  }
}

// Graceful close with escalation: stdin EOF, SIGTERM, SIGKILL. One entry
// point for idle close and shutdown; `hold` keeps the timers referenced so
// Node stays alive long enough for the escalation.
function disposeRuntime(rt, { hold = false, reason = null } = {}) {
  if (reason) rt.closeReason = reason;
  if (rt.state !== "live") {
    // Shutdown may arrive after an idle close: re-reference the timers.
    if (hold) for (const t of rt._exitTimers || []) t.ref?.();
    return rt.exited;
  }
  rt.state = "closing";
  if (rt.contextTimer) {
    clearTimeout(rt.contextTimer);
    rt.contextTimer = null;
  }
  try {
    rt.pi.stdin.end();
  } catch {}
  const term = setTimeout(() => {
    try {
      rt.pi.kill("SIGTERM");
    } catch {}
  }, 5000);
  const kill = setTimeout(() => {
    try {
      rt.pi.kill("SIGKILL");
    } catch {}
  }, 12000);
  rt._exitTimers = [term, kill];
  if (!hold) {
    term.unref?.();
    kill.unref?.();
  }
  rt.exited.then(() => {
    clearTimeout(term);
    clearTimeout(kill);
    rt._exitTimers = [];
  });
  return rt.exited;
}

// ---------------------------------------------------------------- sessions on disk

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

async function listSessions() {
  const out = [];
  for (const file of await sessionFiles()) {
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
      });
    } catch {}
  }
  out.sort((a, b) => b.modified - a.modified);
  return out.slice(0, 200);
}

function isSessionPath(file) {
  const resolved = path.resolve(String(file || ""));
  return resolved.startsWith(SESSION_DIR + path.sep) && resolved.endsWith(".jsonl");
}

async function handleSessions(req, res) {
  try {
    return json(res, 200, { ok: true, sessions: await listSessions() });
  } catch (e) {
    return json(res, 500, { ok: false, error: String(e.message || e) });
  }
}

async function handleMint(req, res) {
  const body = await readJson(req, res);
  if (!body) return;
  let cwd = CWD;
  if (typeof body.cwd === "string" && body.cwd.trim()) {
    cwd = path.resolve(body.cwd.trim());
    try {
      const st = await stat(cwd);
      if (!st.isDirectory()) throw new Error();
    } catch {
      return json(res, 400, { ok: false, error: "not a directory" });
    }
  }
  try {
    const rt = await mintRuntime(cwd);
    return json(res, 200, { ok: true, id: rt.id });
  } catch (e) {
    return json(res, 500, { ok: false, error: String(e.message || e) });
  }
}

async function handleDeleteSession(req, res) {
  const body = await readJson(req, res);
  if (!body) return;
  const file = String(body.path || "");
  if (!isSessionPath(file)) return json(res, 400, { ok: false, error: "invalid session path" });
  try {
    const head = await readSessionHead(file);
    if (!head) return json(res, 400, { ok: false, error: "not a session file" });
    for (const rt of [...runtimes.values()]) {
      if ((rt.file && path.resolve(rt.file) === path.resolve(file)) || rt.id === head.header.id) {
        if (rt.state !== "closing") return json(res, 409, { ok: false, error: "cannot delete an open session" });
        // A closing runtime may still be writing its last entries. Delete only
        // after pi is really gone, so the file cannot come back to life.
        rt.closeReason = "deleted";
        await rt.exited;
      }
    }
    if (opening.has(head.header.id)) {
      return json(res, 409, { ok: false, error: "cannot delete an open session" });
    }
    await unlink(file);
    return json(res, 200, { ok: true, deleted: file });
  } catch (e) {
    return json(res, 500, { ok: false, error: String(e.message || e) });
  }
}

// pi has no model_changed event and no retry in get_state, so the server
// caches what it observes and broadcasts one snapshot to every viewer.
async function sampleState(rt) {
  const st = await rpc(rt, { type: "get_state" });
  if (st.success && st.data) {
    rt.snapshot.model = st.data.model || null;
    rt.snapshot.thinkingLevel = st.data.thinkingLevel || null;
    // pi is authoritative: a missed settle must not leave us showing "busy"
    // forever, and this is also what a new viewer is told in hello.
    if (typeof st.data.isStreaming === "boolean") rt.streaming = st.data.isStreaming;
    if (typeof st.data.isCompacting === "boolean") rt.compacting = st.data.isCompacting;
  }
  return st;
}

function stateForClient(rt) {
  return {
    // legacy fields stay for one release so an old cached page keeps working
    model: rt.snapshot.model,
    thinkingLevel: rt.snapshot.thinkingLevel,
    isStreaming: rt.streaming,
    busy: rt.streaming || rt.compacting || Boolean(rt.snapshot.retrying),
    retrying: rt.snapshot.retrying,
    dead: rt.snapshot.dead,
    queue: rt.lastQueue,
    contextUsage: rt.snapshot.contextUsage,
  };
}

function publishState(rt) {
  broadcast(rt, { type: "state", state: stateForClient(rt) });
}

// ---------------------------------------------------------------- local commands

const LOCAL_COMMANDS = new Set(["compact", "thinking", "model"]);

async function handleCommand(rt, req, res) {
  const body = await readJson(req, res);
  if (!body) return;
  rt.lastUsed = Date.now();
  const text = String(body.text || "").trim();
  const match = /^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return json(res, 400, { ok: false, error: "not a command" });
  const name = match[1];
  const rest = (match[2] || "").trim();
  if (!LOCAL_COMMANDS.has(name)) return json(res, 400, { ok: false, error: `unknown command: /${name}` });

  try {
    if (name === "compact") {
      const result = await rpc(rt, rest ? { type: "compact", customInstructions: rest } : { type: "compact" }, 600000);
      if (!result.success) throw new Error(result.error || "compact failed");
      const d = result.data || {};
      const range =
        d.tokensBefore != null && d.estimatedTokensAfter != null
          ? `: ${fmtCount(d.tokensBefore)} → ~${fmtCount(d.estimatedTokensAfter)} tokens`
          : "";
      return json(res, 200, { ok: true, note: `compacted${range}`, state: stateForClient(rt) });
    }

    if (name === "thinking") {
      const available = await rpc(rt, { type: "get_available_thinking_levels" });
      const levels = (available.success && available.data?.levels) || [];
      const st = await rpc(rt, { type: "get_state" });
      const current = st.success ? st.data?.thinkingLevel : null;
      if (!rest) {
        return json(res, 200, { ok: true, note: `thinking: ${current || "?"} · levels: ${levels.join(" ")}` });
      }
      if (!levels.includes(rest)) throw new Error(`unknown level: ${rest} (${levels.join(", ")})`);
      const r = await rpc(rt, { type: "set_thinking_level", level: rest });
      if (!r.success) throw new Error(r.error || "failed");
      rt.snapshot.thinkingLevel = rest;
      publishState(rt);
      return json(res, 200, {
        ok: true,
        note: `thinking: ${rest}`,
        state: { model: st.success ? st.data?.model || null : null, thinkingLevel: rest },
      });
    }

    if (name === "model") {
      const st = await rpc(rt, { type: "get_state" });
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
        const available = await rpc(rt, { type: "get_available_models" });
        const models = (available.success && available.data?.models) || [];
        const hit =
          models.find((m) => m.id === rest) ||
          models.find((m) => m.id.endsWith("/" + rest)) ||
          models.find((m) => m.name === rest);
        if (!hit) throw new Error(`model not found: ${rest}`);
        provider = hit.provider;
        modelId = hit.id;
      }
      const r = await rpc(rt, { type: "set_model", provider, modelId });
      if (!r.success) throw new Error(r.error || "failed");
      // A model switch can clamp the thinking level; only pi knows the result.
      await sampleState(rt);
      publishState(rt);
      refreshContext(rt);
      return json(res, 200, {
        ok: true,
        note: `model: ${provider}/${modelId}`,
        state: { model: r.data || st.data?.model || null, thinkingLevel: st.success ? st.data?.thinkingLevel || null : null },
      });
    }

  } catch (e) {
    return json(res, 400, { ok: false, error: String(e.message || e) });
  }
}

async function handleSend(rt, req, res) {
  const body = await readJson(req, res);
  if (!body) return;
  rt.lastUsed = Date.now();
  const message = typeof body.text === "string" ? body.text.trim() : "";
  const images = (Array.isArray(body.images) ? body.images : [])
    .filter((img) => img && typeof img.data === "string" && /^image\/[a-z0-9.+-]+$/i.test(img.mimeType || ""))
    .map((img) => ({ type: "image", data: img.data, mimeType: img.mimeType }));
  if (!message && images.length === 0) return json(res, 400, { ok: false, error: "empty message" });
  const command = { type: "prompt", message };
  if (images.length) command.images = images;
  try {
    // pi owns the streaming state; a failed probe must not block the prompt.
    let streaming = rt.streaming;
    try {
      const state = await rpc(rt, { type: "get_state" }, 5000);
      if (state.success) streaming = Boolean(state.data?.isStreaming);
    } catch {}
    if (streaming) command.streamingBehavior = "steer";
    const result = await rpc(rt, command);
    if (!result.success) return json(res, 400, { ok: false, error: result.error || "prompt failed" });
    return json(res, 200, {
      ok: true,
      disposition: result.data?.disposition,
    });
  } catch (e) {
    return json(res, 500, { ok: false, error: String(e.message || e) });
  }
}

async function handleStop(rt, req, res) {
  // pi's interactive Esc behavior: cancel a waiting retry, pull queued
  // messages out, then abort, so the client can put them back in the editor.
  rt.lastUsed = Date.now();
  let cleared = [];
  // A waiting auto-retry is not a running operation, so abort() alone can
  // return while the retry timer is still scheduled.
  try {
    await rpc(rt, { type: "abort_retry" }, 10000);
  } catch {}
  try {
    const q = await rpc(rt, { type: "clear_queue" }, 10000);
    if (q.success && q.data) {
      cleared = [...(q.data.steering || []), ...(q.data.followUp || [])];
    }
  } catch {}
  let aborted = false;
  let error = null;
  try {
    aborted = Boolean((await rpc(rt, { type: "abort" }, 10000)).success);
  } catch (e) {
    error = String(e.message || e);
  }
  // Publish what pi actually reports, not an optimistic idle snapshot.
  await sampleState(rt).catch(() => {});
  if (aborted) rt.snapshot.retrying = null;
  publishState(rt);
  // The queue is already cleared: return the texts even if abort failed.
  return json(res, 200, { ok: true, aborted, cleared, error });
}

// ---------------------------------------------------------------- hello and viewer

// Keep the most recent user turns. A turn starts at a user message and runs
// until the next user message. Compaction summaries are omitted entirely:
// they are context for pi, not something pib shows.
function recentTurns(messages) {
  const starts = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === "user") starts.push(i);
  }
  if (starts.length <= RECENT_TURNS) return messages.slice();
  const kept = messages.slice(starts[starts.length - RECENT_TURNS]);
  while (kept.length && kept[0]?.role === "toolResult") kept.shift();
  return kept;
}

async function bootstrap(rt, client) {
  let events = [];
  let epoch = rt.eventSeq;
  try {
    const state = await sampleState(rt);
    const s = state.success ? state.data : {};
    if (s.sessionFile) rt.file = s.sessionFile;
    let sessionDir = rt.cwd;
    if (s.sessionFile) {
      try {
        const head = await readSessionHead(s.sessionFile);
        if (head && head.header.cwd) sessionDir = head.header.cwd;
      } catch {}
    }
    rt.cwd = sessionDir;
    const [stats, messages] = await Promise.all([
      rpc(rt, { type: "get_session_stats" }).catch(() => null),
      rpc(rt, { type: "get_messages" }),
    ]);
    const contextUsage = stats?.success ? stats.data?.contextUsage || null : null;
    rt.snapshot.contextUsage = contextUsage;
    // Everything pi has said up to here is in the hello. Records after this
    // point are not, and are flushed from the queue below; nothing may await
    // between here and the hello.
    epoch = messages.atSeq ?? rt.eventSeq;
    if (client.closed) return;
    const all = ((messages.success && messages.data?.messages) || []).filter(
      (m) => m?.role !== "compactionSummary" && m?.role !== "branchSummary",
    );
    // The page shows the most recent turns; the session file and the agent's
    // own context still have the rest.
    const kept = recentTurns(all);
    const omitted = all.length - kept.length;
    client.send({
      type: "hello",
      cwd: sessionDir,
      home: homedir(),
      instance: INSTANCE,
      theme,
      dead: gone(rt),
      queue: rt.lastQueue,
      contextUsage,
      state: stateForClient(rt),
      messages: kept,
      omitted,
    });
    events = rt.replay.slice();
    if (events.length) client.send({ type: "replay", events });
  } catch (e) {
    client.send({
      type: "hello",
      cwd: rt.cwd,
      home: homedir(),
      instance: INSTANCE,
      theme,
      dead: gone(rt),
      error: String(e.message || e),
      contextUsage: null,
      state: {},
      messages: [],
    });
  }
  client.booting = false;
  // The replay journal and the boot queue overlap, but replay is not a prefix:
  // it drops finished streams and merges deltas. Match by exact seq for whole
  // records, and by stream key for merged deltas and tool partials, so other
  // events in the overlap window are still delivered.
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
  client.queueBytes = 0;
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

function attach(rt, req, res) {
  if (gone(rt)) return missingSession(res);
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write("retry: 1000\n\n");
  const client = {
    res,
    booting: true,
    closed: false,
    queue: [],
    queueBytes: 0,
    send(payload) {
      if (this.closed) return;
      try {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      } catch {
        this.closed = true;
        rt.clients.delete(this);
        return;
      }
      if (res.writableLength > MAX_BACKLOG) dropClient(rt, this, "backlog");
    },
  };
  rt.clients.add(client);
  rt.lastUsed = Date.now();
  const forget = () => {
    if (client.closed) return;
    client.closed = true;
    rt.clients.delete(client);
    rt.lastUsed = Date.now();
    try {
      res.end();
    } catch {}
  };
  req.on("close", forget);
  res.on("error", forget);
  bootstrap(rt, client).catch(() => {});
}

// An empty session has no file to reattach to. Say so once, and let the page
// start a new one; do not create an empty session just to answer the URL.
function missingSession(res) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write("retry: 1000\n\n");
  res.write(
    `data: ${JSON.stringify({
      type: "hello",
      cwd: "",
      home: homedir(),
      instance: INSTANCE,
      theme,
      dead: true,
      missing: true,
      error: "session not found",
      state: {},
      messages: [],
    })}\n\n`,
  );
  res.end();
}

// ---------------------------------------------------------------- per-session routes

async function handleSessionRoute(rt, req, res, url, sub) {
  if (sub === "/events") {
    attach(rt, req, res);
    return;
  }

  if (sub === "/send") return handleSend(rt, req, res);
  if (sub === "/stop") return handleStop(rt, req, res);
  if (sub === "/command") return handleCommand(rt, req, res);

  if (sub === "/models") {
    rt.lastUsed = Date.now();
    try {
      const [available, state] = await Promise.all([
        rpc(rt, { type: "get_available_models" }),
        rpc(rt, { type: "get_state" }),
      ]);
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

  if (sub === "/thinking") {
    rt.lastUsed = Date.now();
    try {
      const [available, state] = await Promise.all([
        rpc(rt, { type: "get_available_thinking_levels" }),
        rpc(rt, { type: "get_state" }),
      ]);
      return json(res, 200, {
        ok: true,
        current: (state.success && state.data?.thinkingLevel) || null,
        levels: (available.success && available.data?.levels) || [],
      });
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message || e) });
    }
  }

  return json(res, 404, { ok: false, error: "not found" });
}

// ---------------------------------------------------------------- HTTP helpers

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
  // Compare against the Host the request reached us on, plus hosts explicitly
  // allowed for a proxy that rewrites it. Cross-site POSTs stay blocked.
  const forwarded = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  return [req.headers.host, forwarded, ...ALLOWED_HOSTS].some((h) => h && String(h) === host);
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
  // The page names each asset by its content, so a versioned URL never
  // changes and the browser's own cache holds it. No second cache here.
  res.writeHead(200, {
    "content-type": type,
    "cache-control": fixed ? IMMUTABLE : "no-cache",
    etag,
  });
  res.end(body);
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

// ---------------------------------------------------------------- HTTP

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
  // Health and shutdown stay reachable while draining so the CLI can watch
  // the lease it owns instead of guessing from pid liveness.
  if (shuttingDown && pathname !== "/api/health" && pathname !== "/api/shutdown") {
    return json(res, 503, { ok: false, error: "shutting down" });
  }

  // One URL per session; the shell is the same at every one of them, and it
  // never spawns pi. A GET is a paint, not an action.
  const page = /^\/s\/([^/]+)\/?$/.exec(pathname);
  if (req.method === "GET" && (pathname === "/" || (page && SESSION_ID.test(page[1])))) {
    return serveStatic(req, res, "/", url.searchParams.get("v"));
  }

  if (req.method === "GET" && pathname === "/favicon.svg") {
    // U+F120 (nf-fa-terminal) outline from JetBrainsMono Nerd Font, 1000 upem.
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">` +
      `<g transform="translate(8 8) scale(0.011561 -0.011561) translate(-519 -360)">` +
      `<path d="${GLYPH_TERMINAL}" fill="#ffffff"/>` +
      `</g></svg>`;
    res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" });
    return res.end(svg);
  }

  if (req.method === "GET" && pathname === "/manifest.webmanifest") {
    return serveManifest(res);
  }

  if (req.method === "GET" && pathname === "/api/health") {
    return json(res, 200, {
      ok: !shuttingDown,
      shuttingDown,
      instance: INSTANCE,
      pid: process.pid,
      cwd: CWD,
      port: actualPort,
      sessions: [...runtimes.values()].filter((rt) => rt.state === "live").length,
    });
  }

  if (req.method === "POST" && pathname === "/api/shutdown") {
    const body = await readJson(req, res);
    if (!body) return;
    if (body.token !== INSTANCE) return json(res, 403, { ok: false, error: "bad token" });
    json(res, 200, { ok: true });
    setTimeout(() => shutdown(0), 10);
    return;
  }

  if (pathname === "/api/sessions") {
    if (req.method === "GET") return handleSessions(req, res);
    if (req.method === "POST") return handleMint(req, res);
  }

  if (req.method === "POST" && pathname === "/api/session/delete") {
    return handleDeleteSession(req, res);
  }

  const sessionMatch = /^\/api\/s\/([^/]+)(\/.*)?$/.exec(pathname);
  if (sessionMatch) {
    const id = sessionMatch[1];
    const sub = sessionMatch[2] || "/";
    if (!SESSION_ID.test(id)) return json(res, 400, { ok: false, error: "bad session id" });
    if (SESSION_METHODS[sub] !== req.method) return json(res, 404, { ok: false, error: "not found" });
    // A cross-site <img>/fetch to localhost must not spawn a pi child. Same-
    // origin pages, same-site local pages and non-browser clients (no header)
    // still pass.
    const site = String(req.headers["sec-fetch-site"] || "");
    if (site === "cross-site") return json(res, 403, { ok: false, error: "cross-site request" });
    const rt = await getRuntime(id);
    if (!rt) {
      if (sub === "/events") return missingSession(res);
      return json(res, 404, { ok: false, error: "session not found" });
    }
    return handleSessionRoute(rt, req, res, url, sub);
  }

  if (req.method === "GET" && pathname === "/api/media") {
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
  // One bad request must not take down the server or orphan a pi child.
  route(req, res).catch((err) => {
    console.error("pib: request failed", err);
    try {
      if (!res.headersSent) json(res, 500, { ok: false, error: "internal error" });
      else res.end();
    } catch {}
  });
});

setInterval(() => {
  for (const rt of runtimes.values()) {
    for (const c of rt.clients) {
      if (c.closed) continue;
      try {
        c.res.write(": ping\n\n");
      } catch {
        c.closed = true;
        rt.clients.delete(c);
      }
    }
  }
}, 20000).unref();

// Idle sessions are closed, not deleted: the file stays, and the URL brings
// the process back. A run in flight, or any viewer, keeps the runtime alive.
const IDLE_SECONDS = (() => {
  const raw = String(process.env.PIB_SESSION_IDLE || "").trim().toLowerCase();
  if (raw === "off" || raw === "0") return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 30;
})();

setInterval(() => {
  if (!IDLE_SECONDS) return;
  const now = Date.now();
  for (const [id, rt] of runtimes) {
    if (rt.state !== "live" || rt.streaming || rt.compacting || rt.clients.size) continue;
    if (now - rt.lastUsed < IDLE_SECONDS * 1000) continue;
    // Keep it in the pool until `exited` settles; a URL opened in that window
    // waits for the old pi instead of starting a second writer.
    console.log(`pib: closing idle session ${id}`);
    rt.closeReason = "idle";
    disposeRuntime(rt);
  }
}, 5000).unref();

let actualPort = PORT;
let shuttingDown = false;

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  writeLease("stopping");
  // A wedged pi must not hold the CLI forever; the lease still names us.
  const deadline = setTimeout(() => {
    for (const rt of runtimes.values()) {
      try {
        rt.pi.kill("SIGKILL");
      } catch {}
    }
    clearLease();
    process.exit(code);
  }, 30000);
  deadline.unref?.();
  // Keep listening while pi drains: the CLI reads health to know we are
  // still alive, and closes the listener only after the children are gone.
  const all = [...runtimes.values()];
  for (const rt of all) disposeRuntime(rt, { hold: true, reason: "shutdown" });
  await Promise.all(all.map((rt) => rt.exited));
  clearTimeout(deadline);
  clearLease();
  server.close();
  process.exit(code);
}

const bye = (code) => () => {
  if (shuttingDown) {
    clearLease();
    process.exit(code);
  }
  shutdown(code);
};
process.on("SIGTERM", bye(0));
process.on("SIGINT", bye(0));
process.on("SIGHUP", bye(0));

// Log and keep serving: a stray rejection must not leave pi running without us.
process.on("unhandledRejection", (err) => {
  console.error("pib: unhandled rejection", err);
});
process.on("uncaughtException", (err) => {
  console.error("pib: uncaught exception", err);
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
  writeLease("live");
  console.log(`pib: http://${HOST}:${actualPort}  (${CWD})`);
});
