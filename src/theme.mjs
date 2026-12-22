// Theme, palette and font: everything the page needs from the Omarchy theme.
// The window and the browser read the same theme; the browser only paints.

import { execFileSync } from "node:child_process";
import { readFileSync, watch } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export function createTheme({ fontOverride = "", home = homedir(), log = () => {} } = {}) {
  const themeDir = path.join(home, ".local/state/omarchy/current/theme");
  const colorsFile = path.join(themeDir, "colors.toml");

  function readColors() {
    const out = {};
    try {
      for (const line of readFileSync(colorsFile, "utf8").split("\n")) {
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

  // Every colour on the page is the theme's. A theme names eight colours, and
  // a packed palette repeats a hue — accent is often the same as blue, and a
  // monochrome theme can name red four times — so the roles are seated one at
  // a time at the nearest free hue the theme can give. A provider, a thinking
  // level, a tool and a syntax token then never wear the same colour by
  // accident, and the only colours on the page are turns of the theme's own.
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

  // Token roles borrow the palette wholesale: a keyword and an edit are the
  // same family of colour, which is the point.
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
        // Far enough apart to read: another turn of the wheel, or the same hue
        // at a level the colours above it do not already use.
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
    if (fontOverride) return fontOverride;
    try {
      return execFileSync("omarchy", ["font", "current"], { encoding: "utf8", timeout: 2000 }).trim();
    } catch {
      return "";
    }
  }

  // fontconfig is the source of truth: `omarchy font set` rewrites its config,
  // and a reload of this page should pick the new monospace up without a restart.
  function readFontStack() {
    return `"${readFont() || "JetBrainsMono Nerd Font"}", ui-monospace, SFMono-Regular, Menlo, monospace`;
  }

  function compose(mono) {
    let next = themeFrom(readColors());
    const roles = palette(next);
    next = { ...next, syntax: syntaxColors(roles), tool: toolColors(roles), mono };
    return next;
  }

  let mono = readFontStack();
  let current = compose(mono);

  let stopWatching = () => {};

  function startWatching(onChange = () => {}) {
    const stops = [];
    const refresh = () => {
      const next = compose(readFontStack());
      if (JSON.stringify(next) !== JSON.stringify(current)) {
        current = next;
        onChange(current);
      }
    };
    try {
      let timer = null;
      const w = watch(path.dirname(themeDir), { persistent: false }, () => {
        clearTimeout(timer);
        timer = setTimeout(refresh, 120);
      });
      stops.push(() => w.close());
    } catch (e) {
      if (e.code !== "ENOENT") log(`pib: theme watch unavailable: ${String(e.message || e)}`);
    }
    try {
      let timer = null;
      const w = watch(path.join(home, ".config/fontconfig"), { persistent: false }, () => {
        clearTimeout(timer);
        timer = setTimeout(refresh, 200);
      });
      stops.push(() => w.close());
    } catch (e) {
      if (e.code !== "ENOENT") log(`pib: font watch unavailable: ${String(e.message || e)}`);
    }
    stopWatching = () => {
      for (const stop of stops) {
        try {
          stop();
        } catch {}
      }
    };
    return stopWatching;
  }

  return {
    get current() {
      return current;
    },
    startWatching,
    stopWatching: () => stopWatching(),
  };
}
