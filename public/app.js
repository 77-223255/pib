// pib client: render the RPC event stream like a terminal, plus KaTeX.
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const logEl = $("log");
  const transcript = $("transcript");
  const queuedEl = $("queued");
  const input = $("input");
  const stopBtn = $("stop");
  const sendBtn = $("send");
  const attachBtn = $("attach");
  const fileInput = $("file");
  const jumpBtn = $("jump");
  const attachmentsEl = $("attachments");
  const tagsEl = $("tags");
  const statusLeft = $("status-left");
  const statusRight = $("status-right");
  const slash = $("slash");
  const slashList = $("slash-list");
  const picker = $("picker");
  const pickerPanel = $("picker-panel");
  const pickerList = $("picker-list");
  const pickerMsg = $("picker-msg");
  const pickerSearchWrap = $("picker-search-wrap");
  const pickerSearch = $("picker-search");
  const overlay = $("resume");
  const resumePanel = $("resume-panel");
  const resumeList = $("resume-list");
  const resumeMsg = $("resume-msg");

  const S = {
    messages: [],
    nodes: [],
    streaming: false,
    dead: false,
    model: null,
    thinking: null,
    phase: "idle",
    cwd: "",
    home: "",
    theme: null,
    contextTokens: 0,
    rate: 0,
    turn: null,
    pendingUsers: [],
    pending: [],
    blocks: [],
    images: [],
    queued: 0,
    instance: null,
    link: "connecting",
  };

  const R = { open: false, loading: false, all: [], scope: "cwd", items: [], index: 0, pendingDelete: null, error: "" };
  const C = { open: false, items: [], index: 0, all: null };
  const P = { open: false, kind: null, all: [], items: [], query: "", index: 0, loading: false, error: "" };

  const PIB_COMMANDS = [
    { name: "/new", description: "new conversation", source: "pib" },
    { name: "/resume", description: "switch conversation", source: "pib" },
    { name: "/compact", description: "compact context (optional instructions)", source: "pib" },
    { name: "/name", description: "show or set session name", source: "pib" },
    { name: "/session", description: "session stats", source: "pib" },
    { name: "/thinking", description: "show or set thinking level", source: "pib" },
    { name: "/model", description: "show or set model (provider/id)", source: "pib" },
    { name: "/clone", description: "duplicate this session", source: "pib" },
    { name: "/copy", description: "copy the last reply", source: "pib" },
    { name: "/export", description: "export session as HTML [path]", source: "pib" },
    { name: "/quit", description: "stop the pib server", source: "pib" },
  ];
  const LOCAL_COMMANDS = new Set(["/compact", "/name", "/session", "/thinking", "/model", "/clone", "/export"]);

  // ------------------------------------------------------------ text utils

  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  const stripAnsi = (s) => String(s ?? "").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");

  function textOf(content) {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .filter((b) => b && b.type === "text")
      .map((b) => b.text || "")
      .join("\n\n");
  }

  function imagesOf(content) {
    if (!Array.isArray(content)) return [];
    return content
      .filter((b) => b && b.type === "image" && typeof b.data === "string" && /^image\//.test(b.mimeType || ""))
      .map((b) => `data:${b.mimeType};base64,${b.data}`);
  }

  function imagesHtml(images) {
    if (!images || !images.length) return "";
    return images
      .map((src) => `<img class="msg-img" src="${esc(src)}" alt="" loading="lazy">`)
      .join("");
  }

  // Tool output is always complete; boxes scroll instead of dropping lines.
  function outText(text) {
    return stripAnsi(text).replace(/\r\n?/g, "\n").replace(/\s+$/, "");
  }

  // pi appends a footer naming the full-output file; the box header already shows it.
  function stripTruncationFooter(text, details) {
    const truncation = details && details.truncation;
    const marker = details && (details.fullOutputPath || details.fullOutputError);
    if (!truncation || !truncation.truncated || !marker || !text.endsWith("]")) return text;
    const start = text.lastIndexOf("\n\n[");
    if (start === -1 || !text.slice(start).includes(marker)) return text;
    return text.slice(0, start).replace(/\s+$/, "");
  }

  function cleanOutput(text, details) {
    return text ? stripTruncationFooter(outText(text), details) : "";
  }

  function oneLine(s) {
    return String(s ?? "").replace(/\s+/g, " ").trim();
  }

  // ------------------------------------------------------------ markdown + math

  function mathHtml(source, display) {
    try {
      return katex.renderToString(source, {
        displayMode: display,
        throwOnError: true,
        strict: "ignore",
        output: "htmlAndMathml",
      });
    } catch {
      const wrapped = display ? "$$" + source + "$$" : "$" + source + "$";
      return `<code>${esc(wrapped)}</code>`;
    }
  }

  const mathBlock = {
    name: "mathBlock",
    level: "block",
    start(src) {
      const i = src.search(/^\$\$|^\\\[/m);
      return i >= 0 ? i : undefined;
    },
    tokenizer(src) {
      let m = /^\$\$[ \t]*\n?([\s\S]+?)\n?[ \t]*\$\$[ \t]*(?:\n|$)/.exec(src);
      if (!m) m = /^\\\[([\s\S]+?)\\\][ \t]*(?:\n|$)/.exec(src);
      if (!m) return undefined;
      return { type: "mathBlock", raw: m[0], text: m[1] };
    },
    renderer(token) {
      return mathHtml(token.text, true);
    },
  };

  // Find the first $ or \( outside backtick code spans, so code stays literal.
  function inlineMathStart(src) {
    let tick = 0;
    let i = 0;
    while (i < src.length) {
      const ch = src[i];
      if (ch === "\\") {
        if (tick === 0 && src[i + 1] === "(") return i;
        i += 2;
        continue;
      }
      if (ch === "`") {
        let n = 1;
        while (src[i + n] === "`") n++;
        if (tick === 0) tick = n;
        else if (tick === n) tick = 0;
        i += n;
        continue;
      }
      if (tick === 0 && ch === "$" && src[i + 1] !== "$" && !/\s/.test(src[i + 1] || "")) return i;
      i++;
    }
    return undefined;
  }

  const mathInline = {
    name: "mathInline",
    level: "inline",
    start: inlineMathStart,
    tokenizer(src) {
      let m = /^\$(?!\s)((?:\\.|[^\\$\n])+?)(?<!\s)\$/.exec(src);
      if (!m) m = /^\\\(([\s\S]+?)\\\)/.exec(src);
      if (!m) return undefined;
      return { type: "mathInline", raw: m[0], text: m[1] };
    },
    renderer(token) {
      return mathHtml(token.text, false);
    },
  };

  marked.use({
    gfm: true,
    breaks: false,
    renderer: {
      html(token) {
        return esc(token.text ?? token.raw ?? "");
      },
      // Absolute local image paths load through /api/media, so a reply can
      // show a file the agent just wrote.
      image(token) {
        let src = token.href || "";
        if (src.startsWith("file://")) src = src.slice("file://".length);
        if (/^\/(home|tmp)\//.test(src)) src = "/api/media?path=" + encodeURIComponent(src);
        const alt = esc(token.text || "");
        const title = token.title ? ` title="${esc(token.title)}"` : "";
        return `<img src="${esc(src)}" alt="${alt}"${title}>`;
      },
      // Fenced code is the thing most often wanted in an editor, so every
      // block carries its own copy control.
      code(token) {
        const lang = String(token.lang || "").trim().split(/\s+/)[0].toLowerCase();
        const cls = lang ? ` class="language-${esc(lang)}"` : "";
        return copyBlock(`<pre><code${cls}>${esc(token.text)}</code></pre>`, lang);
      },
      // A click on a link must not navigate the chat away; open it in a tab.
      link(token) {
        const text = this.parser.parseInline(token.tokens);
        const href = esc(token.href || "");
        const title = token.title ? ` title="${esc(token.title)}"` : "";
        return `<a href="${href}"${title} target="_blank" rel="noopener noreferrer">${text}</a>`;
      },
    },
    extensions: [mathBlock, mathInline],
  });

  // A streaming message repaints all of its blocks, not just the one that
  // changed; remembering the last parse per text keeps a tool update from
  // re-parsing the prose above it.
  const mdCache = new Map();

  function md(text) {
    const hit = mdCache.get(text);
    if (hit !== undefined) return hit;
    let html;
    try {
      html = marked.parse(text);
    } catch {
      html = `<pre>${esc(text)}</pre>`;
    }
    if (mdCache.size >= 80) mdCache.delete(mdCache.keys().next().value);
    mdCache.set(text, html);
    return html;
  }

  // ------------------------------------------------------------ pi messages

  function blocksFrom(content, resultFor) {
    const blocks = [];
    if (typeof content === "string") {
      if (content) blocks.push({ kind: "text", text: content });
      return blocks;
    }
    if (!Array.isArray(content)) return blocks;
    for (const b of content) {
      if (!b) continue;
      if (b.type === "text") {
        blocks.push({ kind: "text", text: b.text || "" });
      } else if (b.type === "thinking") {
        blocks.push({ kind: "thinking", text: b.thinking || "" });
      } else if (b.type === "toolCall") {
        const r = resultFor && resultFor.get(b.id);
        blocks.push({
          kind: "tool",
          id: b.id,
          name: b.name || "",
          args: b.arguments || {},
          output: r ? r.output || "" : "",
          images: r ? r.images || [] : [],
          details: r ? r.details : undefined,
          durationMs: r ? r.durationMs : undefined,
          isError: Boolean(r && r.isError),
        });
      }
    }
    return blocks;
  }

  function fromPiMessages(messages) {
    const results = new Map();
    for (const m of messages) {
      if (m && m.role === "toolResult") {
        results.set(m.toolCallId, {
          output: textOf(m.content),
          images: imagesOf(m.content),
          details: m.details,
          durationMs: m.durationMs,
          isError: m.isError,
        });
      }
    }
    const used = new Set();
    const out = [];
    for (const m of messages) {
      if (!m) continue;
      if (m.role === "user") {
        out.push({ role: "user", text: textOf(m.content), images: imagesOf(m.content) });
      } else if (m.role === "assistant") {
        const blocks = blocksFrom(m.content, results);
        for (const b of blocks) if (b.kind === "tool" && b.id) used.add(b.id);
        out.push({
          role: "assistant",
          blocks,
          live: false,
          error: m.errorMessage || "",
          stopReason: m.stopReason || "",
        });
      } else if (m.role === "bashExecution") {
        out.push({
          role: "bash",
          command: m.command || "",
          output: m.output || "",
          exitCode: m.exitCode,
          cancelled: Boolean(m.cancelled),
          truncated: Boolean(m.truncated),
        });
      } else if (m.role === "custom") {
        if (m.display !== false) {
          out.push({ role: "custom", label: m.customType || "custom", text: textOf(m.content), images: imagesOf(m.content) });
        }
      } else if (m.role === "branchSummary") {
        out.push({ role: "summary", label: "branch summary", text: m.summary || "" });
      } else if (m.role === "compactionSummary") {
        out.push({ role: "summary", label: `context compacted (${fmtTokens(m.tokensBefore || 0)})`, text: m.summary || "" });
      }
    }
    for (const m of messages) {
      if (m && m.role === "toolResult" && !used.has(m.toolCallId)) {
        out.push({
          role: "assistant",
          live: false,
          blocks: [
            {
              kind: "tool",
              id: m.toolCallId,
              name: m.toolName,
              args: {},
              output: textOf(m.content),
              images: imagesOf(m.content),
              details: m.details,
              isError: Boolean(m.isError),
            },
          ],
        });
      }
    }
    return out;
  }

  function collectResults() {
    const map = new Map();
    for (const m of S.messages) {
      if (m.role !== "assistant" || !m.blocks) continue;
      for (const b of m.blocks) {
        if (b.kind === "tool" && b.id) {
          map.set(b.id, {
            output: b.output,
            images: b.images,
            details: b.details,
            durationMs: b.durationMs,
            isError: b.isError,
          });
        }
      }
    }
    return map;
  }

  function findTool(id) {
    for (const m of S.messages) {
      if (m.role !== "assistant" || !m.blocks) continue;
      for (const b of m.blocks) if (b.kind === "tool" && b.id === id) return b;
    }
    return null;
  }

  function ownerOf(block) {
    for (const m of S.messages) if (m.blocks && m.blocks.includes(block)) return m;
    return null;
  }

  function currentLive() {
    for (let i = S.messages.length - 1; i >= 0; i--) {
      const m = S.messages[i];
      if (m.role === "assistant" && m.live) return m;
      if (m.role === "user") break;
    }
    return null;
  }

  // ------------------------------------------------------------ usage

  function usageTokens(u) {
    if (!u) return 0;
    return u.totalTokens || (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) + (u.output || 0);
  }

  function estimateTokens(text) {
    const s = String(text || "");
    const cjk = (s.match(/[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g) || []).length;
    return cjk + (Array.from(s).length - cjk) * 0.25;
  }

  function fmtTokens(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (n >= 1e3) return Math.round(n / 1e3) + "k";
    return String(Math.round(n));
  }

  function contextFromMessages(messages) {
    let ctx = 0;
    let rate = 0;
    for (const m of messages || []) {
      if (!m || m.role !== "assistant") continue;
      if (m.usage) {
        ctx = usageTokens(m.usage);
        if (m.usage.output && m.durationMs > 0) rate = m.usage.output / (m.durationMs / 1000);
      }
    }
    if (ctx) S.contextTokens = ctx;
    if (rate) S.rate = rate;
  }

  // ------------------------------------------------------------ colors

  const hex = (v) => (/^#[0-9a-f]{3}$/i.test(String(v || "")) || /^#[0-9a-f]{6}$/i.test(String(v || "")) ? v : null);

  function hexToRgb(value) {
    let h = String(value).replace("#", "");
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    const n = parseInt(h, 16);
    return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
  }

  function rgbToHex({ r, g, b }) {
    return "#" + [r, g, b].map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0")).join("");
  }

  function luminance({ r, g, b }) {
    const f = (v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  }

  function contrast(a, b) {
    const l1 = luminance(a);
    const l2 = luminance(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  }

  function mix(a, b, t) {
    return { r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t };
  }

  // Nudge a theme color toward the foreground until it reads on the background.
  function readable(color) {
    if (!hex(color)) return "var(--dim)";
    const t = S.theme || {};
    const bg = hexToRgb(hex(t.bg) || "#000000");
    const fg = hexToRgb(hex(t.fg) || "#ffffff");
    let c = hexToRgb(color);
    for (let i = 0; i < 8 && contrast(c, bg) < 4.5; i++) c = mix(c, fg, 0.15);
    return rgbToHex(c);
  }

  function palette() {
    const t = S.theme || {};
    const list = [t.blue, t.magenta, t.cyan, t.green, t.yellow, t.orange, t.red, t.accent].map(hex).filter(Boolean);
    return [...new Set(list)];
  }

  const providerColors = new Map();

  function providerColor(id) {
    const key = String(id);
    const cached = providerColors.get(key);
    if (cached) return cached;
    const list = palette();
    if (!list.length) return "var(--dim)";
    let h = 0;
    for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) | 0;
    const color = readable(list[Math.abs(h) % list.length]);
    providerColors.set(key, color);
    return color;
  }

  const THINK_COLOR = {
    off: "var(--syn-overlay)",
    minimal: "var(--syn-sky)",
    low: "var(--syn-blue)",
    medium: "var(--syn-green)",
    high: "var(--syn-yellow)",
    xhigh: "var(--syn-peach)",
    max: "var(--syn-red)",
  };
  const THINK_LABEL = {
    off: "Off",
    minimal: "Minimal",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "XHigh",
    max: "Max",
  };

  function thinkColor(level) {
    return THINK_COLOR[level] || "var(--syn-subtext)";
  }

  // ------------------------------------------------------------ rendering

  // The header names the target in full: no ellipsis, it wraps instead. Tools
  // that fall back to raw arguments show them in the body, so the header stays
  // empty rather than repeating a cut-down copy.
  function toolTarget(name, args) {
    if (!args || typeof args !== "object") return "";
    if (name === "bash" && typeof args.command === "string") return oneLine(args.command);
    if (name === "codemode") return "";
    if (name === "subagent") {
      return oneLine([args.agent, args.task].filter(Boolean).join(" · "));
    }
    if (name === "read" && typeof (args.path || args.file_path) === "string") {
      return oneLine(args.path || args.file_path) + readRange(args);
    }
    for (const k of ["path", "file_path", "filePath", "pattern", "url", "query", "description", "prompt", "name"]) {
      if (typeof args[k] === "string" && args[k].trim()) return oneLine(args[k]);
    }
    return "";
  }

  function readRange(args) {
    if (!args) return "";
    const offset = Number(args.offset);
    const limit = Number(args.limit);
    if (!Number.isFinite(offset) && !Number.isFinite(limit)) return "";
    const start = Number.isFinite(offset) ? offset : 1;
    const end = Number.isFinite(limit) ? start + limit - 1 : start;
    return start === end ? `:${start}` : `:${start}-${end}`;
  }

  const EXT_LANG = {
    py: "python", pyi: "python",
    js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
    ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
    rs: "rust", go: "go", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp",
    java: "java", kt: "kotlin", kts: "kotlin", rb: "ruby", php: "php",
    sh: "bash", bash: "bash", zsh: "bash", fish: "bash",
    json: "json", jsonc: "json", yaml: "yaml", yml: "yaml", toml: "ini", ini: "ini",
    md: "markdown", markdown: "markdown", html: "html", htm: "html", xml: "xml", svg: "xml",
    css: "css", scss: "scss", sql: "sql", lua: "lua", swift: "swift", dart: "dart",
    ex: "elixir", exs: "elixir", erl: "erlang", hs: "haskell", clj: "clojure",
    nix: "nix", vim: "vim", diff: "diff", patch: "diff",
  };

  function langFor(path) {
    const ext = String(path || "").split(".").pop().toLowerCase();
    return EXT_LANG[ext] || "";
  }

  function lineDiff(oldText, newText) {
    const a = String(oldText == null ? "" : oldText).split("\n");
    const b = String(newText == null ? "" : newText).split("\n");
    const n = a.length;
    const m = b.length;
    if (n * m > 40000) return null;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const lines = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        lines.push({ t: " ", s: a[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        lines.push({ t: "-", s: a[i++] });
      } else {
        lines.push({ t: "+", s: b[j++] });
      }
    }
    while (i < n) lines.push({ t: "-", s: a[i++] });
    while (j < m) lines.push({ t: "+", s: b[j++] });
    return lines;
  }

  function diffHtml(lines) {
    if (!lines || !lines.length) return "";
    const body = lines
      .map((l) => `<span class="d-${l.t === "+" ? "add" : l.t === "-" ? "del" : "ctx"}">${esc(l.t + l.s)}</span>`)
      .join("\n");
    return copyBlock(`<pre class="diff">${body}</pre>`, "diff");
  }

  function codeHtml(text, lang, details) {
    const s = cleanOutput(text, details);
    if (!s) return "";
    const cls = lang ? ` class="language-${lang}"` : "";
    return copyBlock(`<pre class="tool-code"><code${cls}>${esc(s)}</code></pre>`, lang);
  }

  // A block says what it is on its top border: the label comes from the fence
  // or from the file the tool touched, and raw output is just "text" — guessing
  // a language from arbitrary output is wrong more often than it is right.
  // Same shape as GitHub's code header and Shiki's header transformer.
  function copyBlock(html, label) {
    const text = html.replace(/<[^>]*>/g, "");
    if (!text.trim()) return "";
    const name = String(label || "text").toLowerCase();
    return (
      `<div class="cb"><div class="cb-h"><span class="lang">${esc(name)}</span>` +
      `<button class="copy" type="button" title="copy">copy</button></div>${html}</div>`
    );
  }



  function outputHtml(b) {
    const text = cleanOutput(b.output, b.details);
    return text ? copyBlock(`<pre class="tool-o">${esc(text)}</pre>`, "") : "";
  }

  // The meta line (running, duration, size) closes the block on the left,
  // the same place in every tool box.
  // The bare number is the line count; the word for it was noise.
  function outputLines(b) {
    return lineCount(cleanOutput(b.output, b.details));
  }

  function toolStatus(b) {
    let out = "";
    if (b.running) out += `<span class="dur">running…</span>`;
    else if (b.durationMs != null) {
      const d = b.durationMs >= 1000 ? (b.durationMs / 1000).toFixed(1) + "s" : Math.round(b.durationMs) + "ms";
      out += `<span class="dur">${d}</span>`;
    }
    const lines = outputLines(b);
    if (lines > 1) out += `<span class="lines">${lines}</span>`;
    return out;
  }

  function toolWarnings(b) {
    const details = b.details || {};
    const t = details.truncation;
    const parts = [];
    if (t && t.truncated) {
      parts.push(
        t.outputLines != null && t.totalLines != null && t.outputLines < t.totalLines
          ? `truncated: showing ${t.outputLines} of ${t.totalLines} lines`
          : "truncated",
      );
    }
    if (details.fullOutputPath) parts.push(`full output: ${details.fullOutputPath}`);
    else if (details.fullOutputError) parts.push(`full output not saved: ${details.fullOutputError}`);
    return parts.length ? `<div class="tool-warn">${parts.map(esc).join(" · ")}</div>` : "";
  }

  function diffTextHtml(text) {
    const lines = outText(text).split("\n");
    return diffHtml(
      lines.map((line) => {
        const ch = line[0];
        if (ch === "+" || ch === "-") return { t: ch, s: line.slice(1) };
        return { t: " ", s: line };
      }),
    );
  }

  function editBody(args, b) {
    let out = "";
    if (b.details && typeof b.details.diff === "string" && b.details.diff.trim()) {
      out += diffTextHtml(b.details.diff);
    } else if (args && Array.isArray(args.edits)) {
      for (const e of args.edits) out += diffHtml(lineDiff(e.oldText, e.newText));
    } else if (args && args.oldText != null && args.newText != null) {
      out += diffHtml(lineDiff(args.oldText, args.newText));
    }
    if (b.isError) out += outputHtml(b);
    return out;
  }

  function writeBody(args, b) {
    let out = codeHtml(args && args.content, langFor(args && args.path), b.details);
    if (b.isError) out += outputHtml(b);
    return out;
  }

  // Dedicated layouts per tool, like pi's terminal tool blocks; anything else falls
  // back to a JSON argument block plus its output.
  const PLAIN_OUTPUT = new Set(["bash", "powershell", "grep", "find", "ls", "web_fetch", "web_search", "tool_search"]);

  function toolHtml(b, index) {
    const name = b.name || "tool";
    const args = b.args || {};
    const target = toolTarget(name, args);
    let body;
    if (name === "edit") body = editBody(args, b);
    else if (name === "write") body = writeBody(args, b);
    else if (name === "read") body = codeHtml(b.output, langFor(args.path || args.file_path), b.details) || outputHtml(b);
    else if (name === "codemode" && typeof args.code === "string") {
      body = codeHtml(args.code, "javascript", b.details) + outputHtml(b);
    } else if (PLAIN_OUTPUT.has(name)) body = outputHtml(b);
    else {
      const argText = args && Object.keys(args).length ? JSON.stringify(args, null, 2) : "";
      const argsBlock =
        argText && argText !== "{}" ? copyBlock(`<pre class="tool-code tool-args">${esc(argText)}</pre>`, "json") : "";
      body = argsBlock + outputHtml(b);
    }
    const state = b.running ? " running" : b.isError ? " err" : " ok";
    const open = b.open === true;
    // Folded, a call is one bar and nothing else: the tool in its own hue and
    // its state. What it acted on is a detail, and details live behind the tap.
    return (
      `<div class="tool${state}${open ? " open" : ""}" data-tool="${esc(name)}">` +
      `<button class="tool-h" type="button" data-i="${index}" aria-expanded="${open}">` +
      `<span class="name">${esc(name)}</span>` +
      (open && target ? `<span class="args">${esc(target)}</span>` : "") +
      `<span class="tool-status">${toolStatus(b)}</span>` +
      `</button>` +
      (open
        ? body +
          (b.images && b.images.length ? `<div class="tool-imgs">${imagesHtml(b.images)}</div>` : "")
        : "") +
      toolWarnings(b) +
      `</div>`
    );
  }

  function bashHtml(m) {
    const exit = typeof m.exitCode === "number" ? m.exitCode : null;
    const text = outText(m.output || "");
    const state = m.cancelled || (exit != null && exit !== 0) ? " err" : " ok";
    const lines = lineCount(text);
    const foot =
      (exit != null && exit !== 0 ? `<span class="exit">exit ${exit}</span>` : "") +
      (m.cancelled ? `<span class="exit">cancelled</span>` : "") +
      (lines > 1 ? `<span class="lines">${lines}</span>` : "");
    return (
      `<div class="tool${state}" data-tool="shell">` +
      `<div class="tool-h"><span class="name">shell</span>` +
      (m.command ? `<span class="args">${esc(oneLine(m.command))}</span>` : "") +
      `</div>` +
      (text ? `<pre class="tool-o">${esc(text)}</pre>` : "") +
      (m.truncated ? `<div class="tool-warn">truncated</div>` : "") +
      (foot ? `<div class="tool-foot">${foot}</div>` : "") +
      `</div>`
    );
  }

  // Thinking is a state, not prose: one line saying that it is thinking, how
  // long it thought, and — only if asked — the text itself. The rail on the
  // left keeps the message whole while the body is folded away.
  function lineCount(text) {
    return text ? text.split("\n").length : 0;
  }

  function lastIndexOfKind(blocks, kind) {
    for (let i = (blocks || []).length - 1; i >= 0; i--) if (blocks[i].kind === kind) return i;
    return -1;
  }

  function thinkHtml(b, index, live) {
    const open = b.open === true;
    const lines = lineCount(String(b.text || "").trim());
    return (
      `<div class="think${live ? " live" : ""}${open ? " open" : ""}">` +
      `<button class="think-h" type="button" data-i="${index}" aria-expanded="${open}">` +
      `<span class="name">${live ? "thinking…" : "thinking"}</span>` +
      (live || !lines ? "" : `<span class="meta">· ${lines}</span>`) +
      `</button>` +
      (open ? `<div class="think-t">${esc(b.text)}</div>` : "") +
      `</div>`
    );
  }

  function assistantHtml(msg) {
    // Which thinking block, if any, is being written right now: the last one,
    // and only while the model is actually thinking.
    const thinkingAt =
      S.streaming && !S.dead && msg.live && S.phase === "thinking" ? lastIndexOfKind(msg.blocks, "thinking") : -1;
    const blocks = msg.blocks || [];
    let out = "";
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.kind === "text") {
        if (!b.text) continue;
        out += `<div class="md">${md(b.text)}</div>`;
      } else if (b.kind === "thinking") {
        if (!b.text) continue;
        out += thinkHtml(b, i, i === thinkingAt);
      } else if (b.kind === "tool") {
        // Tool results never mutate in place, so reference comparison is exact
        // and avoids re-escaping a large output on every streaming frame.
        if (
          !b._html ||
          b._cOpen !== b.open ||
          b._cName !== b.name ||
          b._cArgs !== b.args ||
          b._cRunning !== b.running ||
          b._cError !== b.isError ||
          b._cOutput !== b.output ||
          b._cDuration !== b.durationMs ||
          b._cDetails !== b.details ||
          b._cImages !== b.images
        ) {
          b._html = toolHtml(b, i);
          b._cOpen = b.open;
          b._cName = b.name;
          b._cArgs = b.args;
          b._cRunning = b.running;
          b._cError = b.isError;
          b._cOutput = b.output;
          b._cDuration = b.durationMs;
          b._cDetails = b.details;
          b._cImages = b.images;
        }
        out += b._html;
      }
    }
    if (!msg.live && msg.error) out += `<div class="note err">${esc(msg.error)}</div>`;
    else if (!msg.live && msg.stopReason === "length") out += `<div class="note">reply hit the output limit</div>`;
    return out;
  }

  function highlightIn(node) {
    if (!window.hljs) return;
    for (const el of node.querySelectorAll("pre code")) {
      if (el.dataset.highlighted) continue;
      if ((el.textContent || "").length > 30000) continue;
      try {
        hljs.highlightElement(el);
      } catch {}
    }
  }

  function paint(node, msg, isLast) {
    node._msg = msg;
    if (msg.role === "user") {
      node.innerHTML =
        `<div class="user"><div class="txt">` +
        `<div class="utext">${esc(msg.text)}</div>` +
        (msg.images && msg.images.length ? `<div class="msg-imgs">${imagesHtml(msg.images)}</div>` : "") +
        `</div></div>`;
    } else if (msg.role === "note") {
      node.innerHTML = `<div class="note${msg.tone === "err" ? " err" : ""}">${esc(msg.text)}</div>`;
    } else if (msg.role === "bash") {
      node.innerHTML = bashHtml(msg);
    } else if (msg.role === "summary" || msg.role === "custom") {
      node.innerHTML =
        `<div class="note ${msg.role}"><span class="note-label">${esc(msg.label)}</span>` +
        `${esc(msg.text)}` +
        (msg.images && msg.images.length ? `<div class="msg-imgs">${imagesHtml(msg.images)}</div>` : "") +
        `</div>`;
    } else {
      node.innerHTML = assistantHtml(msg, isLast);
    }
    if (msg.role !== "assistant" || !msg.live) highlightIn(node);
  }

  let frame = 0;
  let lastFlush = 0;
  const dirty = new Set();

  // Repaint at most ~20x/s: long thinking texts are re-rendered whole.
  function schedule(msg) {
    dirty.add(msg);
    if (frame) return;
    frame = setTimeout(flush, Math.max(0, 50 - (performance.now() - lastFlush)));
  }

  function flush() {
    frame = 0;
    lastFlush = performance.now();
    const pinned = stick;
    for (const msg of dirty) {
      const i = S.messages.indexOf(msg);
      if (i >= 0) paint(S.nodes[i], msg, i === S.messages.length - 1);
    }
    dirty.clear();
    if (S.streaming) updateStatus();
    if (pinned) pinBottom();
    updateJump();
  }

  // Content can grow after the paint — an image decoding, a tool box
  // expanding — so follow the newest line by intent (stick) rather than by
  // where the scroll bar happened to be when the frame was scheduled.
  let stick = true;
  let lastTop = 0;

  function nearBottom() {
    return logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 60;
  }

  function updateJump() {
    const show = S.messages.length > 0 && !nearBottom() && !R.open && !C.open && !P.open;
    jumpBtn.hidden = !show;
  }

  function pinBottom() {
    logEl.scrollTop = logEl.scrollHeight;
    stick = true;
  }

  function push(msg) {
    const pinned = stick;
    const node = document.createElement("div");
    node.className = "msg";
    transcript.appendChild(node);
    S.messages.push(msg);
    S.nodes.push(node);
    paint(node, msg, true);
    if (pinned) pinBottom();
    return msg;
  }

  function removeMessage(msg) {
    const i = S.messages.indexOf(msg);
    if (i < 0) return;
    S.messages.splice(i, 1);
    const node = S.nodes.splice(i, 1)[0];
    if (node) node.remove();
  }

  function renderAll() {
    transcript.innerHTML = "";
    S.nodes = [];
    const frag = document.createDocumentFragment();
    for (const _ of S.messages) {
      const node = document.createElement("div");
      node.className = "msg";
      frag.appendChild(node);
      S.nodes.push(node);
    }
    transcript.appendChild(frag);
    S.messages.forEach((m, i) => paint(S.nodes[i], m, i === S.messages.length - 1));
    renderQueued();
    pinBottom();
    updateJump();
  }

  function shortenPath(p, maxParts) {
    let s = String(p || "");
    if (!s) return "";
    // Prefer the real user name over "~": /home/me -> me, /home/me/x -> me/x.
    if (S.home && s === S.home) s = "~";
    else if (S.home && s.startsWith(S.home + "/")) s = "~" + s.slice(S.home.length);
    const absolute = s.startsWith("/");
    const parts = s.split("/").filter(Boolean);
    if (maxParts && parts.length > maxParts) {
      return "…/" + parts.slice(-maxParts).join("/");
    }
    return (absolute ? "/" : "") + parts.join("/");
  }

  function currentFolder(p) {
    if (S.home && p === S.home) return "~";
    const parts = String(p || "").split("/").filter(Boolean);
    return parts.length ? parts[parts.length - 1] : "/";
  }

  function updateStatus() {
    const model = S.model || {};
    const name = model.name || model.id || "pi";
    const provider = model.provider || "";
    const window = Number(model.contextWindow) || 0;
    const pct = window ? Math.min(100, (S.contextTokens / window) * 100) : 0;
    // The detail half of both readouts is dropped by CSS on narrow screens:
    // context keeps only the percentage, and the rate keeps only its number.
    const ctx = window
      ? `<span class="ctx-pct">${pct.toFixed(0)}%</span><span class="ctx-detail"> ${fmtTokens(S.contextTokens)}/${fmtTokens(window)}</span>`
      : "—";
    const rate = S.rate
      ? `<span class="rate-num">${Math.round(S.rate)}</span><span class="rate-unit"> t/s</span>`
      : "—";
    const think = S.thinking || "";
    const phase = S.dead ? "idle" : S.streaming ? S.phase || "running" : "idle";
    const running = phase !== "idle";

    const leftHtml = S.dead
      ? `<span class="status-dead">● pi exited</span>`
      : S.link === "live"
      ? `<span class="status-cwd">${esc(shortenPath(S.cwd, 3))}</span>` +
        `<span class="status-ctx"><span class="sep">·</span><span class="ctx${window && pct > 70 ? " hot" : ""}">${ctx}</span></span>` +
        `<span class="status-rate"><span class="sep">·</span><span class="rate">${rate}</span></span>`
      : S.link === "connecting"
      ? `<span class="status-wait">connecting…</span>`
      : `<span class="status-link">● reconnecting</span>`;
    if (statusLeft._html !== leftHtml) {
      statusLeft.innerHTML = leftHtml;
      statusLeft._html = leftHtml;
    }

    const rightKey = [name, phase, provider, think].join("\u0000");
    if (statusRight._key !== rightKey) {
      const rightHtml =
        modelNameHtml(name, phase) +
        (provider
          ? `<span class="status-provider"><span class="sep">·</span><span class="provider" style="color:${providerColor(provider)}">${esc(provider)}</span></span>`
          : "") +
        (think
          ? `<span class="status-think"><span class="sep">·</span><span class="think-level${think === "max" ? " level-max" : ""}" style="--lv:${thinkColor(think)}">${esc(THINK_LABEL[think] || think)}</span></span>`
          : "");
      // Rebuilding innerHTML restarts CSS animations, so only replace it when it changes.
      if (statusRight._html !== rightHtml) {
        statusRight.innerHTML = rightHtml;
        statusRight._html = rightHtml;
      }
      statusRight._key = rightKey;
    }

    stopBtn.hidden = !running;
    const title = S.cwd ? currentFolder(S.cwd) : "~";
    if (document.title !== title) document.title = title;
  }

  // The model name is the run indicator: a breathing rainbow while the agent
  // works or thinks, a per-character rainbow marquee while it outputs text.
  function modelNameHtml(name, phase) {
    if (phase !== "output") {
      const breathe = phase === "running" || phase === "thinking" ? " breathe" : "";
      return `<span class="model${breathe}">${esc(name)}</span>`;
    }
    const chars = Array.from(String(name))
      .map((ch, i) => `<span class="ch" style="--i:${i}">${esc(ch)}</span>`)
      .join("");
    return `<span class="model output">${chars}</span>`;
  }

  function applyTheme(t) {
    if (!t) return;
    S.theme = t;
    providerColors.clear();
    statusRight._key = null;
    const root = document.documentElement.style;
    const map = {
      "--bg": t.bg,
      "--bg-deep": t.bgDeep,
      "--bg-raised": t.bgRaised,
      "--fg": t.fg,
      "--dim": t.dim,
      "--faint": t.faint,
      "--accent": t.accent,
      "--sel": t.sel,
      "--red": t.red,
      "--green": t.green,
      "--yellow": t.yellow,
      "--orange": t.orange,
      "--cyan": t.cyan,
      "--blue": t.blue,
      "--magenta": t.magenta,
      "--brown": t.brown,
    };
    for (const [k, v] of Object.entries(map)) if (hex(v)) root.setProperty(k, v);
    if (t.mono) root.setProperty("--mono", t.mono);
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "theme-color";
      document.head.appendChild(meta);
    }
    meta.content = t.bg;
    const icon = document.querySelector('link[rel="icon"]');
    if (icon) icon.href = `/favicon.svg?v=${encodeURIComponent(t.bg + t.accent)}`;
    updateStatus();
  }

  // ------------------------------------------------------------ send / stop

  function grow() {
    input.style.height = "auto";
    const line = parseFloat(getComputedStyle(input).lineHeight) || 22;
    const maxLines = Math.max(2, Math.min(5, Math.floor((window.innerHeight * 0.35) / line)));
    input.style.height = Math.min(input.scrollHeight, line * maxLines) + "px";
    syncSend();
  }

  function syncSend() {
    sendBtn.disabled = !(input.value.trim() || S.blocks.length || S.images.length);
  }

  function renderAttachments() {
    attachmentsEl.hidden = S.images.length === 0;
    attachmentsEl.innerHTML = S.images
      .map((img) => `<img class="attach-img" src="${esc(img.url)}" alt="">`)
      .join("");
    syncSend();
  }

  async function addImage(file) {
    if (!file || !/^image\//.test(file.type || "")) return;
    let url;
    try {
      url = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
    } catch {
      return;
    }
    const m = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(url);
    if (!m) return;
    S.images.push({ mimeType: m[1], data: m[2], url });
    renderAttachments();
    input.focus({ preventScroll: true });
  }

  function renderTags() {
    tagsEl.hidden = S.blocks.length === 0;
    tagsEl.innerHTML = S.blocks
      .map((b) => {
        const lines = String(b).split("\n").length;
        return `<span class="tag">▤ ${lines} lines</span>`;
      })
      .join("");
    syncSend();
  }

  // ------------------------------------------------------------ slash completion

  let commandsPromise = null;

  function ensureCommands() {
    if (!commandsPromise) {
      commandsPromise = (async () => {
        C.all = [...PIB_COMMANDS];
        try {
          const res = await fetch("/api/commands");
          const data = await res.json();
          if (data.ok) {
            const seen = new Set(C.all.map((c) => c.name));
            for (const c of data.commands || []) {
              // Extension commands want terminal dialogs; pib auto-cancels those.
              // Skills are rarely invoked by slash, so keep them out of the menu.
              if (c.source === "extension" || c.source === "skill") continue;
              const name = "/" + c.name;
              if (seen.has(name)) continue;
              seen.add(name);
              C.all.push({ name, description: c.description || "", source: c.source || "" });
            }
          }
        } catch {}
      })();
    }
    return commandsPromise;
  }

  function renderSlash() {
    if (!C.open) {
      slash.hidden = true;
      return;
    }
    slash.hidden = false;
    slashList.innerHTML = C.items
      .map(
        (c, i) =>
          `<div class="slash-row${i === C.index ? " sel" : ""}">` +
          `<span class="cmd">${esc(c.name)}</span>` +
          `</div>`,
      )
      .join("");
    const row = slashList.children[C.index];
    if (row) row.scrollIntoView({ block: "nearest" });
  }

  // Typing is still the fast path, but a phone can also just tap the command.
  slashList.addEventListener("click", (event) => {
    const row = event.target.closest(".slash-row");
    if (!row) return;
    const index = Array.prototype.indexOf.call(slashList.children, row);
    if (index < 0 || index >= C.items.length) return;
    C.index = index;
    runSlash();
  });

  function closeSlash() {
    C.open = false;
    updateJump();
    C.items = [];
    C.index = 0;
    slash.hidden = true;
  }

  function updateSlash() {
    if (R.open) return;
    const raw = input.value;
    if (!raw.startsWith("/") || raw.includes("\n") || raw.includes(" ")) {
      closeSlash();
      return;
    }
    const prefix = raw.trim().toLowerCase();
    ensureCommands().then(() => {
      const current = input.value;
      if (R.open || !current.startsWith("/") || current.includes(" ")) return;
      const items = C.all.filter((c) => fuzzyIncludes(prefix, c.name));
      if (!items.length) {
        closeSlash();
        return;
      }
      C.items = items;
      if (!C.open) C.index = 0;
      C.index = Math.min(C.index, items.length - 1);
      C.open = true;
      updateJump();
      renderSlash();
    });
  }

  function moveSlash(delta) {
    if (!C.items.length) return;
    C.index = Math.max(0, Math.min(C.items.length - 1, C.index + delta));
    renderSlash();
  }

  function runSlash() {
    const item = C.items[C.index];
    closeSlash();
    if (!item) return;
    input.value = item.name;
    grow();
    send();
  }

  function completeSlash() {
    const item = C.items[C.index];
    closeSlash();
    if (!item) return;
    input.value = item.name + " ";
    grow();
    input.focus();
  }

  async function send() {
    const typed = input.value;
    const blocks = S.blocks.slice();
    const images = S.images.slice();
    const text = [typed, ...blocks].filter((s) => s && s.trim()).join("\n\n");
    if (!text.trim() && !images.length) return;
    closeSlash();
    const command = typed.trim();
    const plain = !blocks.length && !images.length;

    if (plain && (command === "/resume" || command === "/resume all")) {
      input.value = "";
      grow();
      openResume(command === "/resume all" ? "all" : "cwd");
      return;
    }
    if (plain && command === "/new") {
      input.value = "";
      grow();
      await newSession();
      return;
    }
    if (plain && command === "/copy") {
      input.value = "";
      grow();
      await copyLast();
      return;
    }
    if (plain && command === "/quit") {
      await quitServer();
      return;
    }
    const head = command.split(/\s+/)[0];
    if (plain && head === "/model" && command === "/model") {
      input.value = "";
      grow();
      openPicker("model");
      return;
    }
    if (plain && head === "/thinking" && command === "/thinking") {
      input.value = "";
      grow();
      openPicker("thinking");
      return;
    }
    if (plain && LOCAL_COMMANDS.has(head)) {
      await runLocal(command);
      return;
    }

    input.value = "";
    S.blocks = [];
    S.images = [];
    renderTags();
    renderAttachments();
    grow();

    // While the agent runs, a new prompt is queued by pi. Keep it out of the
    // transcript (it is not part of the conversation yet) and pin it below the
    // streaming answer until pi delivers it.
    const isQueued = S.streaming && !S.dead;
    let queued = null;
    let optimistic = null;
    if (isQueued) {
      queued = { text, images: images.map((img) => img.url), awaiting: true };
      S.pending.push(queued);
      S.queued = S.pending.length;
      renderQueued();
      updateStatus();
      pinBottom();
    } else {
      optimistic = push({ role: "user", text, images: images.map((img) => img.url) });
      S.pendingUsers.push(optimistic);
      pinBottom();
    }
    const restoreComposer = () => {
      input.value = typed;
      S.blocks = blocks.slice();
      S.images = images.slice();
      renderTags();
      renderAttachments();
      grow();
    };
    const drop = () => {
      if (queued) {
        const i = S.pending.indexOf(queued);
        if (i >= 0) S.pending.splice(i, 1);
        S.queued = S.pending.length;
        renderQueued();
        updateStatus();
        return;
      }
      const i = S.pendingUsers.indexOf(optimistic);
      if (i >= 0) S.pendingUsers.splice(i, 1);
      removeMessage(optimistic);
    };
    try {
      const res = await fetch("/api/send", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, images: images.map(({ data, mimeType }) => ({ data, mimeType })) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        drop();
        restoreComposer();
        push({ role: "note", tone: "err", text: `send failed: ${data.error || res.status}` });
      } else if (data.disposition === "handled") {
        // Extension commands never emit a user message; do not leave this queued.
        drop();
      } else if (queued) {
        queued.awaiting = false;
      }
    } catch (err) {
      drop();
      restoreComposer();
      push({ role: "note", tone: "err", text: `send failed: ${err.message || err}` });
    }
  }

  // Queued sends are shown below the running answer; pi moves each one into the
  // transcript (message_start) when it is delivered.
  function renderQueued() {
    queuedEl.hidden = S.pending.length === 0;
    if (!S.pending.length) {
      queuedEl.innerHTML = "";
      return;
    }
    queuedEl.innerHTML = S.pending
      .map(
        (q) =>
          `<div class="queued">` +
          `<div class="queued-h">queued</div>` +
          `<div class="queued-t">${esc(q.text)}</div>` +
          (q.images && q.images.length ? `<div class="msg-imgs">${imagesHtml(q.images)}</div>` : "") +
          `</div>`,
      )
      .join("");
  }

  // pi's queue is shared: what another device queued is queued here too, so a
  // prompt this page never sent still shows below the answer. The one thing not
  // to adopt back is a prompt that was just delivered — pi can list it for a
  // moment after its message_start, and it would come back as a ghost.
  const justDelivered = new Map();

  function recentlyDelivered(text) {
    const at = justDelivered.get(text);
    if (at == null) return false;
    if (performance.now() - at < 15000) return true;
    justDelivered.delete(text);
    return false;
  }

  function reconcileQueued(texts) {
    const pool = S.pending.slice();
    const next = [];
    for (const text of texts) {
      const i = pool.findIndex((q) => q.text === text);
      if (i >= 0) next.push(pool.splice(i, 1)[0]);
      else if (!recentlyDelivered(text)) next.push({ text, images: [], awaiting: false });
    }
    for (const q of pool) if (q.awaiting) next.push(q);
    S.pending = next;
    S.queued = next.length;
    renderQueued();
  }

  async function quitServer() {
    input.value = "";
    grow();
    try {
      await fetch("/api/quit", { method: "POST" });
    } catch {}
    source.close();
    S.streaming = false;
    S.pending = [];
    S.queued = 0;
    renderQueued();
    input.disabled = true;
    input.blur();
    updateStatus();
    push({ role: "note", text: "pib stopped — run `pib` to start it again" });
  }

  async function stop() {
    if (!S.streaming) return;
    try {
      const res = await fetch("/api/stop", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      // Esc in pi pulls the queued prompts back into the editor instead of
      // letting them run after the abort.
      const cleared = Array.isArray(data.cleared) ? data.cleared : [];
      // Only restore what pi still had queued, plus sends it has not echoed yet.
      for (const q of S.pending) if (q.awaiting && !cleared.includes(q.text)) cleared.push(q.text);
      if (cleared.length) restoreToEditor(cleared);
      S.pending = [];
      S.queued = 0;
      renderQueued();
      updateStatus();
    } catch {}
  }

  function restoreToEditor(texts) {
    const queued = texts.filter((t) => t && t.trim()).join("\n\n");
    if (!queued) return;
    input.value = [queued, input.value].filter((t) => t && t.trim()).join("\n\n");
    grow();
    input.focus({ preventScroll: true });
  }

  async function newSession() {
    if (S.streaming) {
      push({ role: "note", tone: "err", text: "a run is in progress — stop it first" });
      return;
    }
    try {
      const res = await fetch("/api/session/new", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        push({ role: "note", tone: "err", text: `/new failed: ${data.error || res.status}` });
        return;
      }
      location.reload();
    } catch (err) {
      push({ role: "note", tone: "err", text: `/new failed: ${err.message || err}` });
    }
  }

  function applyState(state) {
    if (!state) return;
    if (state.model) S.model = state.model;
    if (state.thinkingLevel) S.thinking = state.thinkingLevel;
    updateStatus();
  }

  async function runLocal(text) {
    input.value = "";
    grow();
    closeSlash();
    try {
      const res = await fetch("/api/command", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        push({ role: "note", tone: "err", text: `${text.split(/\s+/)[0]}: ${data.error || res.status}` });
        return;
      }
      if (data.state) applyState(data.state);
      if (data.note) push({ role: "note", text: data.note });
      if (data.reload) setTimeout(() => location.reload(), 250);
    } catch (err) {
      push({ role: "note", tone: "err", text: `${text.split(/\s+/)[0]}: ${err.message || err}` });
    }
  }

  async function copyLast() {
    const last = [...S.messages].reverse().find((m) => m.role === "assistant");
    const text = last
      ? (last.blocks || [])
          .filter((b) => b.kind === "text")
          .map((b) => b.text)
          .join("\n\n")
      : "";
    if (!text.trim()) {
      push({ role: "note", text: "nothing to copy" });
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      push({ role: "note", text: `copied ${text.length} chars` });
    } catch (err) {
      push({ role: "note", tone: "err", text: `copy failed: ${err.message || err}` });
    }
  }

  // ------------------------------------------------------------ pickers

  async function openPicker(kind) {
    closeSlash();
    if (R.open) return;
    P.open = true;
    P.kind = kind;
    P.all = [];
    P.items = [];
    P.query = "";
    P.index = 0;
    P.loading = true;
    P.error = "";
    picker.hidden = false;
    updateJump();
    pickerSearchWrap.hidden = kind !== "model";
    pickerSearch.value = "";
    input.blur();
    renderPicker();
    try {
      const res = await fetch(kind === "model" ? "/api/models" : "/api/thinking");
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || res.statusText);
      if (kind === "model") {
        P.all = (data.models || []).map((m) => ({
          provider: m.provider,
          id: m.id,
          name: m.name,
          ctx: m.contextWindow,
          current: `${m.provider}/${m.id}` === data.current,
        }));
      } else {
        P.all = (data.levels || []).map((lv) => ({
          value: lv,
          label: THINK_LABEL[lv] || lv,
          current: lv === data.current,
        }));
      }
      applyPickerFilter(true);
    } catch (err) {
      P.error = String(err.message || err);
    }
    P.loading = false;
    renderPicker();
    if (kind === "model") pickerSearch.focus();
  }

  // pi's own fuzzy matching is a case-insensitive substring over id and name.
  function fuzzyIncludes(query, ...values) {
    return values.some((v) => String(v || "").toLowerCase().includes(query));
  }

  function applyPickerFilter(selectCurrent) {
    const q = P.query.trim().toLowerCase();
    P.items = !q
      ? P.all.slice()
      : P.all.filter((it) =>
          P.kind === "model"
            ? fuzzyIncludes(q, it.id, it.name, it.provider, `${it.provider}/${it.id}`)
            : fuzzyIncludes(q, it.label, it.value),
        );
    if (selectCurrent) {
      const current = P.items.findIndex((x) => x.current);
      P.index = current >= 0 ? current : 0;
    } else {
      P.index = 0;
    }
  }

  function renderPicker() {
    if (!P.open) {
      picker.hidden = true;
      return;
    }
    picker.hidden = false;
    if (P.loading) {
      pickerList.innerHTML = '<div class="pick-row empty">loading…</div>';
      pickerMsg.hidden = true;
      return;
    }
    if (!P.items.length) {
      pickerList.innerHTML = `<div class="pick-row empty">${esc(P.error || (P.query ? "no match" : "nothing to pick"))}</div>`;
      pickerMsg.hidden = true;
      return;
    }
    pickerList.innerHTML = P.items
      .map((it, i) => {
        const selected = i === P.index;
        if (P.kind === "model") {
          return (
            `<div class="pick-row${selected ? " sel" : ""}${it.current ? " current" : ""}">` +
            `<span class="prov" style="color:${providerColor(it.provider)}">${esc(it.provider)}</span>` +
            `<span class="id">${esc(it.id)}</span>` +
            `<span class="meta">${esc(it.name)}${it.ctx ? ` · ${fmtTokens(it.ctx)}` : ""}</span>` +
            `</div>`
          );
        }
        return (
          `<div class="pick-row${selected ? " sel" : ""}${it.current ? " current" : ""}">` +
          `<span class="label">${esc(it.label)}</span></div>`
        );
      })
      .join("");
    const row = pickerList.children[P.index];
    if (row) row.scrollIntoView({ block: "nearest" });
    pickerMsg.hidden = !P.error;
    pickerMsg.textContent = P.error || "";
  }

  function closePicker(refocus = true) {
    P.open = false;
    picker.hidden = true;
    if (refocus) input.focus({ preventScroll: true });
    updateJump();
  }

  function movePicker(delta) {
    if (!P.items.length) return;
    P.index = Math.max(0, Math.min(P.items.length - 1, P.index + delta));
    P.error = "";
    renderPicker();
  }

  // A phone has no arrow keys: the rows themselves are the controls.
  pickerList.addEventListener("click", (event) => {
    const row = event.target.closest(".pick-row");
    if (!row || row.classList.contains("empty")) return;
    const index = Array.prototype.indexOf.call(pickerList.children, row);
    if (index < 0 || index >= P.items.length) return;
    P.index = index;
    choosePicker();
  });

  pickerSearch.addEventListener("input", () => {
    P.query = pickerSearch.value;
    P.error = "";
    applyPickerFilter(false);
    renderPicker();
  });

  async function choosePicker() {
    const item = P.items[P.index];
    if (!item) return;
    if (item.current) {
      closePicker();
      return;
    }
    const text = P.kind === "model" ? `/model ${item.provider}/${item.id}` : `/thinking ${item.value}`;
    try {
      const res = await fetch("/api/command", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        P.error = data.error || String(res.status);
        renderPicker();
        return;
      }
      applyState(data.state);
      closePicker();
    } catch (err) {
      P.error = String(err.message || err);
      renderPicker();
    }
  }

  // ------------------------------------------------------------ /resume

  function fmtWhen(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return "";
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const pad = (n) => String(n).padStart(2, "0");
    if (sameDay) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function renderResume() {
    overlay.classList.toggle("scope-cwd", R.scope === "cwd");
    if (R.loading) {
      resumeList.innerHTML = '<div class="resume-row empty">loading…</div>';
      resumeMsg.hidden = true;
      resumeMsg.textContent = "";
      return;
    }
    if (!R.items.length) {
      resumeList.innerHTML = `<div class="resume-row empty">${esc(R.error || "no sessions")}</div>`;
      resumeMsg.hidden = true;
      resumeMsg.textContent = "";
      return;
    }
    resumeList.innerHTML = R.items
      .map((s, i) => {
        const selected = i === R.index;
        const del = R.pendingDelete === s.path;
        return (
          `<div class="resume-row${selected ? " sel" : ""}${del ? " confirm" : ""}${s.current ? " current" : ""}">` +
          `<span class="when">${esc(fmtWhen(s.modified))}</span>` +
          `<span class="dir">${esc(shortenPath(s.cwd))}</span>` +
          `<span class="title">${esc(s.title)}</span>` +
          (s.current ? "" : `<span class="resume-del" role="button" aria-label="delete session">×</span>`) +
          `</div>`
        );
      })
      .join("");
    resumeMsg.hidden = !R.error;
    resumeMsg.textContent = R.error || "";
    resumeMsg.classList.toggle("err", Boolean(R.error));
    const row = resumeList.children[R.index];
    if (row) row.scrollIntoView({ block: "nearest" });
  }

  function applyResumeFilter() {
    R.items = R.scope === "all" ? R.all.slice() : R.all.filter((s) => s.cwd === S.cwd);
    const current = R.items.findIndex((s) => s.current);
    R.index = current >= 0 ? current : 0;
    R.pendingDelete = null;
  }

  async function openResume(scope = "cwd") {
    closeSlash();
    closePicker();
    R.open = true;
    R.loading = true;
    R.error = "";
    R.all = [];
    R.scope = scope;
    R.items = [];
    R.index = 0;
    R.pendingDelete = null;
    overlay.hidden = false;
    updateJump();
    input.blur();
    renderResume();
    try {
      const res = await fetch("/api/sessions");
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || res.statusText);
      R.all = data.sessions || [];
      applyResumeFilter();
    } catch (err) {
      R.error = String(err.message || err);
    }
    R.loading = false;
    renderResume();
  }

  function closeResume(refocus = true) {
    R.open = false;
    R.pendingDelete = null;
    overlay.hidden = true;
    if (refocus) input.focus();
    updateJump();
  }

  // Tap a row to switch; tap its x to delete (twice, like Ctrl+D then Enter).
  resumeList.addEventListener("click", (event) => {
    const row = event.target.closest(".resume-row");
    if (!row || row.classList.contains("empty")) return;
    const index = Array.prototype.indexOf.call(resumeList.children, row);
    if (index < 0 || index >= R.items.length) return;
    R.index = index;
    if (event.target.closest(".resume-del")) {
      deleteResume();
      return;
    }
    chooseResume();
  });

  function moveResume(delta) {
    if (!R.items.length) return;
    R.index = Math.max(0, Math.min(R.items.length - 1, R.index + delta));
    R.pendingDelete = null;
    R.error = "";
    renderResume();
  }

  async function chooseResume() {
    const item = R.items[R.index];
    if (!item) return;
    // Ctrl+D arms the row; Enter then confirms the delete, as in the TUI picker.
    if (R.pendingDelete === item.path) {
      await deleteResume();
      return;
    }
    if (item.current) {
      closeResume();
      return;
    }
    if (S.streaming) {
      R.error = "a run is in progress — stop it first";
      renderResume();
      return;
    }
    try {
      const res = await fetch("/api/session/switch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: item.path }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || String(res.status));
      location.reload();
    } catch (err) {
      R.error = String(err.message || err);
      renderResume();
    }
  }

  async function deleteResume() {
    const item = R.items[R.index];
    if (!item) return;
    if (item.current) {
      R.error = "cannot delete the current session";
      renderResume();
      return;
    }
    if (R.pendingDelete !== item.path) {
      R.pendingDelete = item.path;
      R.error = "";
      renderResume();
      return;
    }
    try {
      const res = await fetch("/api/session/delete", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: item.path }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) throw new Error(data.error || String(res.status));
      const ai = R.all.findIndex((s) => s.path === item.path);
      if (ai >= 0) R.all.splice(ai, 1);
      R.items.splice(R.index, 1);
      R.index = Math.max(0, Math.min(R.items.length - 1, R.index));
      R.pendingDelete = null;
      R.error = "";
      renderResume();
    } catch (err) {
      R.error = String(err.message || err);
      renderResume();
    }
  }

  // ------------------------------------------------------------ event handling

  // hello: who we are talking to, nothing more. It arrives as the first byte of
  // the stream, whether or not pi is free to answer.
  function onHello(d) {
    if (S.instance && d.instance && d.instance !== S.instance) {
      // the server restarted: reload so this tab runs the new assets
      location.reload();
      return;
    }
    if (d.instance) S.instance = d.instance;
    S.cwd = d.cwd || S.cwd;
    S.home = d.home || S.home;
    if (d.state && d.state.model) S.model = d.state.model;
    if (d.state && d.state.thinkingLevel) S.thinking = d.state.thinkingLevel;
    S.dead = Boolean(d.dead);
    if (d.state && d.state.isStreaming) {
      S.streaming = true;
      S.phase = "running";
    }
    applyTheme(d.theme);
    updateStatus();
  }

  // history: the transcript so far. Slow to build (pi answers RPC between
  // turns), so it is not allowed to hold up the shell or the live stream.
  function onHistory(d) {
    const messages = d.messages || [];
    S.messages = fromPiMessages(messages);
    for (const m of S.messages) m.live = false;
    if (d.omitted) S.messages.unshift({ role: "note", text: `${d.omitted} earlier messages not shown` });
    contextFromMessages(messages);
    const state = d.state || {};
    if (state.model) S.model = state.model;
    if (state.thinkingLevel) S.thinking = state.thinkingLevel;
    if (state.isStreaming) S.streaming = true;
    if (d.dead) S.dead = true;
    if (S.streaming) {
      const last = S.messages[S.messages.length - 1];
      if (last && last.role === "assistant" && !last.stopReason) last.live = true;
    }
    renderAll();
    updateStatus();
  }

  function onMessageStart(message) {
    if (!message) return;
    if (message.role === "user") {
      const text = textOf(message.content);
      justDelivered.set(text, performance.now());
      const images = imagesOf(message.content);
      // A queued prompt reaches the transcript only when pi delivers it.
      // pi removes it from queue_update before message_start, so match by text
      // instead of taking the first entry.
      const idx = S.pending.findIndex((q) => q.text === text);
      if (idx >= 0) {
        const delivered = S.pending.splice(idx, 1)[0];
        S.queued = S.pending.length;
        renderQueued();
        // We may already show this prompt: the server and the page can disagree
        // about whether a run is in progress, so a steer can come back as a
        // delivery. One message, one bubble.
        const oi = S.pendingUsers.findIndex((m) => m.text === text);
        if (oi >= 0) {
          S.pendingUsers.splice(oi, 1);
          updateStatus();
          return;
        }
        push({ role: "user", text, images: images.length ? images : delivered.images });
        updateStatus();
        return;
      }
      // Slash commands and templates are expanded by pi: the event text differs
      // from what was typed. Keep the echoed prompt, matched in send order.
      if (S.pendingUsers.shift()) return;
      // A reconnect can clear the optimistic queue while its message is already
      // on screen; the tail is then the same prompt, drawn once.
      const tail = S.messages[S.messages.length - 1];
      if (tail && tail.role === "user" && tail.text === text) return;
      push({ role: "user", text, images });
      return;
    }
    if (message.role === "custom") {
      if (message.display !== false) {
        push({ role: "custom", label: message.customType || "custom", text: textOf(message.content), images: imagesOf(message.content) });
      }
      return;
    }
    if (message.role === "branchSummary") {
      push({ role: "summary", label: "branch summary", text: message.summary || "" });
      return;
    }
    if (message.role === "compactionSummary") {
      push({ role: "summary", label: "context compacted", text: message.summary || "" });
      return;
    }
    if (message.role === "assistant") {
      push({ role: "assistant", blocks: blocksFrom(message.content || [], new Map()), live: true });
      S.streaming = true;
      S.phase = "running";
      S.turn = { t0: performance.now(), est: 0 };
      updateStatus();
    }
  }

  function onMessageUpdate(rec) {
    const e = rec.assistantMessageEvent;
    if (!e) return;
    let msg = currentLive();
    if (!msg) {
      msg = push({ role: "assistant", blocks: [], live: true });
      S.streaming = true;
      if (!S.turn) S.turn = { t0: performance.now(), est: 0 };
      updateStatus();
    }
    const idx = Number.isInteger(e.contentIndex) ? e.contentIndex : 0;
    const kind = e.type.startsWith("text") ? "text" : e.type.startsWith("thinking") ? "thinking" : e.type.startsWith("toolcall") ? "tool" : null;
    if (!kind) return;
    S.phase = kind === "thinking" ? "thinking" : kind === "text" ? "output" : "running";

    let b = msg.blocks[idx];
    if (e.type.endsWith("_start")) {
      b = kind === "tool"
        ? { kind: "tool", id: e.id, name: e.toolName, args: {}, output: "", isError: false }
        : { kind, text: "" };
      msg.blocks[idx] = b;
    } else if (!b || b.kind !== kind) {
      b = kind === "tool"
        ? { kind: "tool", id: e.id || "", name: e.toolName || "", args: {}, output: "", isError: false }
        : { kind, text: "" };
      msg.blocks[idx] = b;
    }

    if (kind === "text") {
      if (e.type === "text_delta") {
        b.text = (b.text || "") + (e.delta || "");
        if (S.turn) S.turn.est += estimateTokens(e.delta || "");
      } else if (e.type === "text_end" && typeof e.content === "string") {
        b.text = e.content;
      }
    } else if (kind === "thinking") {
      if (e.type === "thinking_delta") b.text = (b.text || "") + (e.delta || "");
      else if (e.type === "thinking_end" && typeof e.content === "string") b.text = e.content;
    } else if (e.type === "toolcall_end" && e.toolCall) {
      b.id = e.toolCall.id || b.id;
      b.name = e.toolCall.name || b.name;
      b.args = e.toolCall.arguments || {};
    }

    if (S.turn && rec.usage) {
      const out = Math.max(Number(rec.usage.output) || 0, S.turn.est);
      const secs = (performance.now() - S.turn.t0) / 1000;
      if (out > 0 && secs > 0.4) S.rate = out / secs;
    }
    schedule(msg);
  }

  function onMessageEnd(message) {
    if (!message || message.role !== "assistant") return;
    const msg = currentLive() || S.messages[S.messages.length - 1];
    if (!msg || msg.role !== "assistant") return;
    msg.blocks = blocksFrom(message.content || [], collectResults());
    msg.live = false;
    msg.error = message.errorMessage || "";
    msg.stopReason = message.stopReason || "";
    const u = message.usage;
    if (u) {
      S.contextTokens = usageTokens(u) || S.contextTokens;
      const secs = Number(message.durationMs) > 0 ? message.durationMs / 1000 : S.turn ? (performance.now() - S.turn.t0) / 1000 : 0;
      if (u.output && secs > 0) S.rate = u.output / secs;
    }
    S.turn = null;
    schedule(msg);
    updateStatus();
  }

  function onTool(rec, phase) {
    const b = findTool(rec.toolCallId);
    if (!b) return;
    S.phase = "running";
    if (phase === "start") {
      if (rec.args) b.args = rec.args;
      if (rec.toolName) b.name = rec.toolName;
      b.running = true;
    } else if (phase === "update") {
      const out = textOf(rec.partialResult && rec.partialResult.content);
      if (out) b.output = out;
      const imgs = imagesOf(rec.partialResult && rec.partialResult.content);
      if (imgs.length) b.images = imgs;
    } else {
      b.running = false;
      b.output = textOf(rec.result && rec.result.content);
      const imgs = imagesOf(rec.result && rec.result.content);
      if (imgs.length) b.images = imgs;
      b.isError = Boolean(rec.isError);
      b.details = rec.result ? rec.result.details : undefined;
      b.durationMs = rec.durationMs;
    }
    const owner = ownerOf(b);
    if (owner) schedule(owner);
  }

  function onCompactionEnd(rec) {
    if (rec.errorMessage) push({ role: "note", tone: "err", text: `compaction failed: ${rec.errorMessage}` });
    else if (rec.aborted) push({ role: "note", text: "compaction aborted" });
    else {
      if (rec.result?.estimatedTokensAfter) S.contextTokens = rec.result.estimatedTokensAfter;
      push({ role: "note", text: "context compacted" });
    }
    updateStatus();
  }

  function handle(rec) {
    switch (rec.type) {
      case "hello":
        return onHello(rec);
      case "history":
        return onHistory(rec);
      case "tick":
        return;
      case "replay":
        // Events missed while the page was reloading mid-run: rebuild the
        // streaming assistant message or the running tool.
        for (const e of rec.events || []) handle(e);
        return;
      case "theme":
        return applyTheme(rec.theme);
      case "agent_start":
        S.streaming = true;
        S.phase = "running";
        S.turn = { t0: performance.now(), est: 0 };
        return updateStatus();
      case "agent_settled": {
        S.streaming = false;
        S.phase = "idle";
        S.turn = null;
        S.queued = 0;
        S.pending = [];
        S.pendingUsers = [];
        renderQueued();
        const last = S.messages[S.messages.length - 1];
        if (last && last.role === "assistant") last.live = false;
        updateStatus();
        if (last) schedule(last);
        return;
      }
      case "message_start":
        return onMessageStart(rec.message);
      case "message_update":
        return onMessageUpdate(rec);
      case "message_end":
        return onMessageEnd(rec.message);
      case "tool_execution_start":
        return onTool(rec, "start");
      case "tool_execution_update":
        return onTool(rec, "update");
      case "tool_execution_end":
        return onTool(rec, "end");
      case "compaction_start":
        updateStatus();
        return push({ role: "note", text: `compacting context (${rec.reason || "auto"})…` });
      case "compaction_end":
        return onCompactionEnd(rec);
      case "auto_retry_start":
        return push({
          role: "note",
          text: `retry ${rec.attempt}/${rec.maxAttempts} in ${Math.round((rec.delayMs || 0) / 1000)}s — ${rec.errorMessage || ""}`,
        });
      case "auto_retry_end":
        if (!rec.success) push({ role: "note", tone: "err", text: `retry failed: ${rec.finalError || ""}` });
        return;
      case "extension_error":
        return push({ role: "note", tone: "err", text: `extension error: ${rec.extensionPath || ""} ${rec.error || ""}` });
      case "ui_note":
        return push({ role: "note", tone: rec.tone === "err" ? "err" : "", text: rec.text });
      case "thinking_level_changed":
        S.thinking = rec.level;
        return updateStatus();
      case "queue_update":
        reconcileQueued([...(rec.steering || []), ...(rec.followUp || [])]);
        return updateStatus();
      case "dead": {
        S.dead = true;
        S.streaming = false;
        S.phase = "idle";
        S.pending = [];
        S.pendingUsers = [];
        S.queued = 0;
        renderQueued();
        const last = S.messages[S.messages.length - 1];
        for (const m of S.messages) m.live = false;
        if (last) schedule(last);
        updateStatus();
        return push({
          role: "note",
          tone: "err",
          text: `pi exited${rec.code != null ? ` (code ${rec.code})` : ""} — restart pib`,
        });
      }
      default:
        return;
    }
  }

  // ------------------------------------------------------------ wiring

  input.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (C.open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        moveSlash(e.key === "ArrowDown" ? 1 : -1);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        completeSlash();
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        runSlash();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeSlash();
        return;
      }
    }
    if (e.key === "Backspace" && !input.value && S.images.length) {
      e.preventDefault();
      S.images.pop();
      renderAttachments();
      return;
    }
    if (e.key === "Backspace" && !input.value && S.blocks.length) {
      e.preventDefault();
      S.blocks.pop();
      renderTags();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });

  // What changed between two values, for edits that arrive without a paste
  // event: some Android keyboards paste through the IME and the text simply
  // appears in the field.
  function insertedText(before, after) {
    let head = 0;
    const max = Math.min(before.length, after.length);
    while (head < max && before[head] === after[head]) head++;
    let tail = 0;
    while (
      tail < before.length - head &&
      tail < after.length - head &&
      before[before.length - 1 - tail] === after[after.length - 1 - tail]
    ) {
      tail++;
    }
    return { at: head, text: after.slice(head, after.length - tail) };
  }

  let beforeValue = null;
  input.addEventListener("beforeinput", () => {
    beforeValue = input.value;
  });

  input.addEventListener("input", (event) => {
    const before = beforeValue;
    beforeValue = null;
    const undo = event.inputType === "historyUndo" || event.inputType === "historyRedo";
    if (before != null && !undo) {
      const ins = insertedText(before, input.value);
      const lines = ins.text.split("\n").length;
      if (ins.text.length > 2000 || lines > 12) {
        // Same rule as the paste handler: a long block becomes a tag, not text.
        input.value = before;
        const at = Math.min(ins.at, before.length);
        input.setSelectionRange(at, at);
        S.blocks.push(ins.text);
        renderTags();
        grow();
        return;
      }
    }
    grow();
    updateSlash();
  });

  input.addEventListener("paste", (e) => {
    const items = e.clipboardData ? Array.from(e.clipboardData.items) : [];
    const imageItems = items.filter((it) => it.kind === "file" && /^image\//.test(it.type || ""));
    if (imageItems.length) {
      e.preventDefault();
      for (const it of imageItems) {
        const file = it.getAsFile();
        if (file) addImage(file);
      }
      return;
    }
    const text = e.clipboardData && e.clipboardData.getData("text");
    if (!text) return;
    const lines = text.split("\n").length;
    if (lines > 12 || text.length > 2000) {
      e.preventDefault();
      S.blocks.push(text);
      renderTags();
    }
  });

  // Tapping the transcript (or anywhere outside) closes an open panel, the way
  // Esc does on a keyboard; taps inside a panel never travel further, because a
  // row's own tap can re-render the list and take the target out of the tree.
  for (const panel of [pickerPanel, resumePanel]) {
    panel.addEventListener("click", (event) => event.stopPropagation());
  }
  document.addEventListener("click", (event) => {
    if (event.target.closest("#composer")) return;
    if (P.open) closePicker(false);
    else if (R.open) closeResume(false);
  });

  stopBtn.addEventListener("click", stop);
  // A phone has no drop target: the picker is the only way to reach the camera
  // or the gallery from here.
  attachBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    for (const file of fileInput.files || []) addImage(file);
    fileInput.value = "";
  });
  sendBtn.addEventListener("click", () => {
    send();
    input.focus({ preventScroll: true });
  });

  document.addEventListener(
    "keydown",
    (e) => {
      if (!P.open) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        movePicker(e.key === "ArrowDown" ? 1 : -1);
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        choosePicker();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closePicker();
      }
    },
    true,
  );

  document.addEventListener(
    "keydown",
    (e) => {
      if (!R.open) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        moveResume(e.key === "ArrowDown" ? 1 : -1);
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        chooseResume();
      } else if (e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        R.scope = R.scope === "all" ? "cwd" : "all";
        R.pendingDelete = null;
        applyResumeFilter();
        renderResume();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (R.pendingDelete) {
          R.pendingDelete = null;
          renderResume();
        } else {
          closeResume();
        }
      } else if ((e.key === "d" || e.key === "D") && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        e.stopPropagation();
        deleteResume();
      }
    },
    true,
  );

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || R.open || P.open) return;
    if (C.open) {
      e.preventDefault();
      closeSlash();
      return;
    }
    if (S.streaming) {
      e.preventDefault();
      stop();
    }
  });

  document.addEventListener("mouseup", (e) => {
    if (R.open || C.open || P.open) return;
    if (e.target.closest("a, button, textarea, input, #stop")) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && String(selection).trim()) return;
    input.focus({ preventScroll: true });
  });

  // Installed as an app (Chrome on Android) the page keeps this worker; it does
  // not cache anything, it only makes the app installable.
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

  // EventSource reconnects on its own but always at the same pace: in a tunnel
  // that is a radio kept awake for nothing. Own the retry so it backs off, and
  // say on the status line when the link is down.
  // One connection, one owner. Every handler closes over its own EventSource,
  // so a source that was replaced can never reach in and kill its successor.
  let source = null;
  let retry = 1000;
  let retryTimer = 0;
  let lastSeen = 0;

  function setLink(state) {
    if (S.link === state) return;
    S.link = state;
    updateStatus();
  }

  function retryLater() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, retry);
    retry = Math.min(retry * 2, 15000);
  }

  function connect() {
    clearTimeout(retryTimer);
    if (source) {
      const old = source;
      source = null;
      old.close();
    }
    const es = new EventSource("/api/events");
    source = es;
    lastSeen = performance.now();
    setLink("connecting");

    // The same rule covers a handshake that hangs and a socket that opens onto
    // nothing: no data for 45 s (the server sends a tick every 20) means the
    // connection is gone, whatever readyState says.
    const stale = setInterval(() => {
      if (es !== source) return clearInterval(stale);
      if (performance.now() - lastSeen < 45000) return;
      clearInterval(stale);
      es.close();
      if (es === source) source = null;
      setLink("down");
      retryLater();
    }, 5000);

    es.onmessage = (event) => {
      lastSeen = performance.now();
      let rec;
      try {
        rec = JSON.parse(event.data);
      } catch {
        return;
      }
      if (rec.type === "tick") return;
      if (rec.type === "hello") {
        retry = 1000;
        setLink("live");
      }
      handle(rec);
    };

    es.onerror = () => {
      clearInterval(stale);
      if (es !== source) return;
      source = null;
      es.close();
      setLink("down");
      retryLater();
    };
  }

  connect();

  window.addEventListener("online", () => {
    retry = 1000;
    connect();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (!source || performance.now() - lastSeen > 20000) connect();
  });

  document.addEventListener("dragover", (e) => {
    if (e.dataTransfer && Array.from(e.dataTransfer.items).some((i) => i.kind === "file")) e.preventDefault();
  });
  document.addEventListener("drop", (e) => {
    const files = e.dataTransfer ? Array.from(e.dataTransfer.files).filter((f) => /^image\//.test(f.type || "")) : [];
    if (!files.length) return;
    e.preventDefault();
    files.forEach((f) => addImage(f));
  });

  // ------------------------------------------------------------ clipboard

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;top:0;left:-9999px;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  logEl.addEventListener("click", (event) => {
    const head = event.target.closest(".think-h, .tool-h");
    if (!head) return;
    const msg = head.closest(".msg")?._msg;
    const b = msg && msg.blocks && msg.blocks[Number(head.dataset.i)];
    if (!b) return;
    const want = head.classList.contains("think-h") ? "thinking" : "tool";
    if (b.kind !== want) return;
    b.open = !b.open;
    schedule(msg);
  });

  logEl.addEventListener("click", async (event) => {
    const btn = event.target.closest("button.copy");
    if (!btn) return;
    event.preventDefault();
    const pre = btn.closest(".cb")?.querySelector("pre");
    const text = pre ? pre.innerText.replace(/\n+$/, "") : "";
    if (!text) return;
    const ok = await copyText(text);
    btn.textContent = ok ? "copied" : "failed";
    btn.classList.toggle("done", ok);
    btn.classList.toggle("failed", !ok);
    clearTimeout(btn._reset);
    btn._reset = setTimeout(() => {
      btn.textContent = "copy";
      btn.classList.remove("done", "failed");
    }, 1200);
  });

  logEl.addEventListener(
    "scroll",
    () => {
      // Only a real move unsticks: growing content leaves scrollTop alone.
      if (nearBottom()) stick = true;
      else if (logEl.scrollTop < lastTop - 1) stick = false;
      lastTop = logEl.scrollTop;
      updateJump();
    },
    { passive: true },
  );

  // Images and expanding tool boxes grow the transcript after the frame is
  // painted; keep the view on the newest line if that is where the reader is.
  new ResizeObserver(() => {
    if (stick) pinBottom();
    else updateJump();
  }).observe(transcript);

  jumpBtn.addEventListener("click", () => {
    pinBottom();
    updateJump();
    input.focus({ preventScroll: true });
  });

  window.addEventListener("resize", () => {
    grow();
    if (logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 120) pinBottom();
    updateJump();
  });

  // On a phone the keyboard changes the height without a window resize on every
  // browser; stay on the newest line when it opens or closes under us.
  if (window.visualViewport) {
    visualViewport.addEventListener("resize", () => {
      grow();
      if (stick) pinBottom();
    });
  }

  grow();
  updateStatus();
  input.focus();
})();
