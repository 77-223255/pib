// pib client: render the RPC event stream like a terminal, plus KaTeX.
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const logEl = $("log");
  const transcript = $("transcript");
  const queuedEl = $("queued");
  const notesEl = $("notes");
  const input = $("input");
  const stopBtn = $("stop");
  const sendBtn = $("send");
  const fileInput = $("file");
  const jumpBtn = $("jump");
  const progress = $("progress");
  const progressBar = $("progress-bar");

  const zoom = $("zoom");
  const zoomImg = $("zoom-img");
  const zoomClose = $("zoom-close");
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
    streaming: false,
    model: null,
    thinking: null,
    phase: "idle",
    cwd: "",
    home: "",
    contextUsage: null,
    // One authoritative per-session snapshot from the server. Local UI bits
    // (phase, pending, justDelivered) stay local; lifecycle facts do not.
    state: {},
    pending: [],
    blocks: [],
    images: [],
    instance: null,
  };

  const R = { open: false, loading: false, all: [], scope: "cwd", items: [], index: 0, pendingDelete: null, error: "" };
  const C = { open: false, items: [], index: 0 };
  const P = { open: false, kind: null, all: [], items: [], query: "", index: 0, loading: false, error: "" };
  // A late fetch must not write into a picker the user already closed/reopened.
  let pickerGen = 0;

  // One window, one session: the URL names it. "/" mints a new one; every
  // other request is scoped to this page's session.
  const pageMatch = /^\/s\/([^/]+)\/?$/.exec(location.pathname);
  let SID = pageMatch ? decodeURIComponent(pageMatch[1]) : "";
  let API = SID ? `/api/s/${encodeURIComponent(SID)}` : "";
  const GLOBAL_API = /^\/api\/(sessions|session\/delete|health|media)(?:[/?]|$)/;
  function apiUrl(url) {
    if (!API) return url;
    if (GLOBAL_API.test(url)) return url;
    return url.startsWith("/api/") ? API + url.slice(4) : url;
  }

  const PIB_COMMANDS = ["/new", "/resume", "/compact", "/thinking", "/model", "/add"].map(
    (name) => ({ name }),
  );

  const LOCAL_COMMANDS = new Set(["/compact", "/thinking", "/model"]);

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

  // A settled message is parsed once and cached by text. A streaming one grows
  // by appending: tokenize only the pending tail, freeze every completed
  // top-level block once, and re-parse just the last two blocks (the frontier
  // plus a margin). A delta then costs O(tail), not O(whole reply). The final
  // message gets one canonical full parse, which heals any mid-stream guess.
  const mdCache = new Map();
  const streamMd = new WeakMap();

  function parseHtml(src) {
    try {
      return marked.parse(src);
    } catch {
      return `<pre>${esc(src)}</pre>`;
    }
  }

  function parseTokens(tokens) {
    try {
      return marked.parser(tokens);
    } catch {
      return tokens.map((t) => esc(t.raw)).join("");
    }
  }

  // A token that is only a list marker, or a setext-looking heading, will be
  // reinterpreted when the next characters arrive. Freezing it would keep the
  // wrong interpretation forever, so leave it in the unstable tail.
  function settledToken(t) {
    if (t.type === "list") return (t.items || []).some((item) => String(item.text || "").trim());
    if (t.type === "heading") return /^#{1,6}\s/.test(t.raw);
    return true;
  }

  function md(text, block, streaming) {
    if (!streaming || !block) {
      const hit = mdCache.get(text);
      if (hit !== undefined) return hit;
      const html = parseHtml(text);
      if (mdCache.size >= 80) mdCache.delete(mdCache.keys().next().value);
      mdCache.set(text, html);
      return html;
    }
    let st = streamMd.get(block);
    if (!st) {
      st = { text: "", frozen: "", pending: "", html: "" };
      streamMd.set(block, st);
    }
    if (st.text === text) return st.html;
    if (!text.startsWith(st.text)) {
      // Not an append — the settled blocks replaced the live ones.
      st.text = "";
      st.frozen = "";
      st.pending = "";
    }
    const src = st.pending + text.slice(st.text.length);
    st.text = text;
    let tokens;
    try {
      tokens = marked.lexer(src);
    } catch {
      return (st.html = `<pre>${esc(text)}</pre>`);
    }
    // Freeze only up to the last blank line: a block after it can still be
    // reinterpreted by the characters that follow (a bare list marker, a
    // setext heading, a mid-token chunk boundary). The rest stays live.
    const cut = src.lastIndexOf("\n\n") + 2;
    let used = 0;
    let freeze = 0;
    while (cut > 0 && freeze < tokens.length && used + tokens[freeze].raw.length <= cut) {
      used += tokens[freeze].raw.length;
      freeze++;
    }
    while (freeze > 0 && tokens.slice(0, freeze).some((t) => !settledToken(t))) freeze--;
    if (freeze > 0) {
      used = 0;
      for (let i = 0; i < freeze; i++) used += tokens[i].raw.length;
      const settled = tokens.slice(0, freeze);
      settled.links = tokens.links;
      st.frozen += parseTokens(settled);
      st.pending = src.slice(used);
    } else {
      st.pending = src;
    }
    st.html = st.frozen + (st.pending ? parseHtml(st.pending) : "");
    return st.html;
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
          isError: m.isError,
        });
      }
    }
    const out = [];
    for (const m of messages) {
      if (!m) continue;
      if (m.role === "user") {
        out.push({ role: "user", text: textOf(m.content), images: imagesOf(m.content) });
      } else if (m.role === "assistant") {
        const blocks = blocksFrom(m.content, results);
        out.push({
          role: "assistant",
          blocks,
          live: false,
          error: m.errorMessage || "",
          stopReason: m.stopReason || "",
        });
      } else if (m.role === "custom") {
        if (m.display !== false) {
          out.push({ role: "custom", label: m.customType || "custom", text: textOf(m.content), images: imagesOf(m.content) });
        }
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

  function fmtTokens(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (n >= 1e3) return Math.round(n / 1e3) + "k";
    return String(Math.round(n));
  }

  // ------------------------------------------------------------ colors

  const hex = (v) => (/^#[0-9a-f]{3}$/i.test(String(v || "")) || /^#[0-9a-f]{6}$/i.test(String(v || "")) ? v : null);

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

  // The meta line (duration, size) closes the block on the right, the same
  // place in every box. The bare number is the line count; the word was noise.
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

  function diffLines(text) {
    return outText(text).split("\n").map((line) => {
      const ch = line[0];
      if (ch === "+" || ch === "-") return { t: ch, s: line.slice(1) };
      return { t: " ", s: line };
    });
  }

  function diffTextHtml(text) {
    return diffHtml(diffLines(text));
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

  // Tool results never mutate in place, so reference comparison is exact
  // and avoids re-escaping a large output on every streaming frame. The index
  // is part of the key too: a block that moves needs fresh data-i/data-key.
  const toolHtmlCache = new WeakMap();

  function cachedToolHtml(b, index) {
    const cached = toolHtmlCache.get(b);
    if (
      cached &&
      cached.index === index &&
      cached.id === b.id &&
      cached.open === b.open &&
      cached.name === b.name &&
      cached.args === b.args &&
      cached.running === b.running &&
      cached.error === b.isError &&
      cached.output === b.output &&
      cached.details === b.details &&
      cached.images === b.images
    ) {
      return cached.html;
    }
    const html = toolHtml(b, index);
    toolHtmlCache.set(b, {
      index,
      html,
      id: b.id,
      open: b.open,
      name: b.name,
      args: b.args,
      running: b.running,
      error: b.isError,
      output: b.output,
      details: b.details,
      images: b.images,
    });
    return html;
  }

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
        argText && argText !== "{}"
          ? copyBlock(`<pre class="tool-code tool-args"><code class="language-json">${esc(argText)}</code></pre>`, "json")
          : "";
      body = argsBlock + outputHtml(b);
    }
    const state = b.running ? " running" : b.isError ? " err" : " ok";
    const open = b.open === true;
    // The bar names what the call touched. That is the whole call while folded;
    // opened, it is the same line with the detail under it. No numbers: a bar
    // that counts while it streams is a bar that flickers.
    const failed = !open && b.isError ? oneLine(cleanOutput(b.output, b.details)).slice(0, 160) : "";
    return (
      `<div class="tool${state}${open ? " open" : ""}" data-tool="${esc(name)}" data-b="${esc(blockKey(b, index))}" data-key="${esc(blockKey(b, index))}">` +
      `<button class="tool-h" type="button" data-i="${index}" aria-expanded="${open}">` +
      `<span class="name">${esc(name)}</span>` +
      (target ? `<span class="args">${esc(target)}</span>` : "") +
      `</button>` +
      (open
        ? body +
          (b.images && b.images.length ? `<div class="tool-imgs">${imagesHtml(b.images)}</div>` : "")
        : "") +
      (failed ? `<div class="tool-warn err">${esc(failed)}</div>` : "") +
      toolWarnings(b) +
      `</div>`
    );
  }



  // Thinking is a state, not prose: one line saying that it is thinking, and —
  // only if asked — the text itself.
  function lastIndexOfKind(blocks, kind) {
    for (let i = (blocks || []).length - 1; i >= 0; i--) if (blocks[i].kind === kind) return i;
    return -1;
  }

  function thinkHtml(b, index, live) {
    const open = b.open === true;
    return (
      `<div class="think${live ? " live" : ""}${open ? " open" : ""}" data-b="think:${index}" data-key="think:${index}">` +
      `<button class="think-h" type="button" data-i="${index}" aria-expanded="${open}">` +
      `<span class="name">${live ? "thinking…" : "thinking"}</span>` +
      `</button>` +
      (open ? `<div class="think-t">${esc(b.text)}</div>` : "") +
      `</div>`
    );
  }

  // Each block owns its DOM node. A streaming delta only touches the block it
  // changed; every other tool row, image and settled paragraph stays put.
  function assistantParts(msg) {
    const thinkingAt =
      S.streaming && msg.live && S.phase === "thinking" ? lastIndexOfKind(msg.blocks, "thinking") : -1;
    const blocks = msg.blocks || [];
    const parts = [];
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (!b) continue;
      if (b.kind === "text") {
        if (!b.text) continue;
        const key = `t${i}`;
        parts.push({ key, html: `<div class="md" data-b="${key}">${md(b.text, b, msg.live)}</div>` });
      } else if (b.kind === "thinking") {
        if (!b.text) continue;
        parts.push({ key: `think:${i}`, html: thinkHtml(b, i, i === thinkingAt) });
      } else if (b.kind === "tool") {
        const key = blockKey(b, i);
        parts.push({ key, html: cachedToolHtml(b, i) });
      }
    }
    if (!msg.live && msg.error) parts.push({ key: "note", html: `<div class="note err" data-b="note">${esc(msg.error)}</div>` });
    else if (!msg.live && msg.stopReason === "length")
      parts.push({ key: "note", html: `<div class="note" data-b="note">reply hit the output limit</div>` });
    return parts;
  }

  // Patch one block at a time. The root element is kept (so a running WAAPI
  // animation is not cut off); only its attributes and inner HTML are updated.
  function patchParts(node, parts) {
    const old = new Map();
    for (const el of node.children) if (el.dataset.b) old.set(el.dataset.b, el);
    const keep = new Set();
    let cursor = node.firstChild;
    for (const part of parts) {
      keep.add(part.key);
      let el = old.get(part.key);
      if (!el) {
        const tpl = document.createElement("template");
        tpl.innerHTML = part.html;
        el = tpl.content.firstElementChild;
        node.insertBefore(el, cursor || null);
        el._html = part.html;
      } else {
        if (el !== cursor) node.insertBefore(el, cursor || null);
        else cursor = cursor.nextSibling;
        if (el._html !== part.html) {
          const tpl = document.createElement("template");
          tpl.innerHTML = part.html;
          const fresh = tpl.content.firstElementChild;
          for (const attr of [...fresh.attributes]) {
            if (attr.name === "style") continue;
            if (el.getAttribute(attr.name) !== attr.value) el.setAttribute(attr.name, attr.value);
          }
          for (const attr of [...el.attributes]) {
            if (attr.name === "style") {
              // Overflow/contain belong to a running WAAPI animation and live
              // only in the DOM; generated markup never sets them.
              const styleParts = [];
              if (el.style.overflow) styleParts.push(`overflow: ${el.style.overflow}`);
              if (el.style.contain) styleParts.push(`contain: ${el.style.contain}`);
              if (styleParts.length) el.setAttribute("style", styleParts.join("; "));
              else el.removeAttribute("style");
              continue;
            }
            if (!fresh.hasAttribute(attr.name)) el.removeAttribute(attr.name);
          }
          el.innerHTML = fresh.innerHTML;
          el._html = part.html;
        }
      }
    }
    for (const el of [...node.children]) if (!keep.has(el.dataset.b)) el.remove();
  }

  // Code colouring can wait a frame or two: run it when the main thread is
  // free instead of piling it onto the frame that ends a stream.
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 1));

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

  // ------------------------------------------------------------ motion

  // A damped spring written out as a CSS `linear()` easing: one small overshoot,
  // then settled. Generated, because it is a curve, not a list to hand-tune.
  const SPRING = (() => {
    // Underdamped, ζ = 0.55: it goes past the mark once by about a tenth of the
    // distance it travelled, then settles. Under 0.7 is what makes it read as
    // elastic rather than merely eased.
    const z = 0.55;
    const w0 = 16;
    const wd = w0 * Math.sqrt(1 - z * z);
    const at = (t) => 1 - Math.exp(-z * w0 * t) * (Math.cos(wd * t) + ((z * w0) / wd) * Math.sin(wd * t));
    const n = 36;
    const stops = [];
    for (let i = 0; i <= n; i++) stops.push(+at((i / n) * 0.75).toFixed(4));
    stops[n] = 1;
    return `linear(${stops.join(", ")})`;
  })();

  // The reader asked the system not to move things: honour it everywhere, and
  // follow the setting when it changes instead of asking once per frame.
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  let stillOn = still.matches;
  still.addEventListener("change", (e) => {
    stillOn = e.matches;
  });
  const reduced = () => stillOn;

  const blockKey = (b, index) => String(b.id || `t${index}`);

  // The row rises the last few pixels into place instead of being there.
  function reveal(el, rise = 8, delay = 0) {
    el.animate([{ opacity: 0, transform: `translateY(${rise}px) scale(0.985)` }, { opacity: 1, transform: "none" }], {
      duration: 480,
      easing: SPRING,
      delay,
    });
  }

  // Each row animates once, on the frame it first appears. The message is
  // rebuilt whole twenty times a second while it streams, so anything keyed to
  // the node would restart every frame; the key is the block, not the element.
  // A whole page or a resumed session is not "arriving": its rows are already
  // history, and a hundred of them rising at once would be noise.
  let quiet = false;

  function revealNew(node, msg) {
    if (!msg._shown) msg._shown = new Set();
    let i = 0;
    for (const el of node.querySelectorAll("[data-key]")) {
      const key = el.dataset.key;
      if (!key || msg._shown.has(key)) continue;
      msg._shown.add(key);
      if (quiet || reduced()) continue;
      // A burst of calls lands as a cascade rather than a single thud.
      reveal(el, 8, Math.min(i++ * 26, 160));
    }
  }

  // Which tool rows are running, and which are open, so that the paint can tell
  // a state change from a repaint.
  function blockStates(msg) {
    const map = new Map();
    for (const [i, b] of (msg.blocks || []).entries()) {
      if (!b) continue;
      if (b.kind === "tool") map.set(blockKey(b, i), { running: !!b.running, open: b.open === true });
      else if (b.kind === "thinking") map.set(`think:${i}`, { running: false, open: b.open === true });
    }
    return map;
  }

  const byKey = (node, key) => node.querySelector(`[data-key="${CSS.escape(key)}"]`);

  const HEAD = ".tool-h, .think-h";

  // How tall this row will be once it is folded — which is not how tall it is
  // now, and not the header either. An open row wraps a long target onto extra
  // lines; a folded one cuts it with an ellipsis, and a failed one carries an
  // error line the open row does not have at all. So rather than guess at the
  // difference, render the folded markup itself into a hidden box and measure
  // that: whatever the paint is about to draw, this is its height.
  function foldedHeight(row, block, index) {
    const html =
      block.kind === "thinking" ? thinkHtml({ ...block, open: false }, index, false) : toolHtml({ ...block, open: false }, index);
    const holder = document.createElement("div");
    holder.style.cssText = `position:absolute;left:0;top:0;width:${row.getBoundingClientRect().width}px;visibility:hidden;pointer-events:none`;
    holder.innerHTML = html;
    row.parentElement.appendChild(holder);
    const height = holder.firstElementChild.getBoundingClientRect().height;
    holder.remove();
    return height;
  }

  let folds = 0;

  // Closing animates the row that is still on screen, then asks for the paint
  // that will drop the body: the other way round there is nothing left to
  // animate. Ease-out, no spring — a fold that bounces open again would read
  // as hesitation, and closing is the one direction that should feel final.
  function foldRow(el, to, done) {
    const from = el.getBoundingClientRect().height;
    if (!el.isConnected || Math.abs(from - to) < 2) return done();
    el.style.overflow = "hidden";
    // `contain: paint` keeps the fading body inside the shrinking box: an
    // opacity animation promotes its content to a layer of its own, and a
    // promoted layer is what escapes an `overflow: hidden` clip.
    el.style.contain = "paint";
    // The page shorts itself by the row's height as it folds. Let the browser
    // re-anchor the scroll and it lands somewhere else, in steps.
    if (folds++ === 0) logEl.style.overflowAnchor = "none";
    // `fill: forwards` keeps the row at the folded height until the paint
    // replaces it. Without it the height reverts to auto the instant the
    // animation ends, and the body — already transparent — flashes a full row
    // tall for a frame or two before the paint arrives.
    const anim = el.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration: 180,
      easing: "cubic-bezier(.2, 0, .2, 1)",
      fill: "forwards",
    });
    for (const child of [...el.children]) {
      if (child.matches(HEAD)) continue;
      child.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, easing: "ease-out", fill: "forwards" });
    }
    // The row is reused by patchParts, so cancel the forwards fill here and
    // clear the animation-only styles; `oncancel` re-enters finish, and the
    // `fired` guard keeps the paint to one call.
    let fired = false;
    const finish = () => {
      if (fired) return;
      fired = true;
      if (--folds === 0) logEl.style.overflowAnchor = "";
      done();
      // The row is reused by patchParts now, so cancel the forwards fill and
      // drop the animation-only styles here instead of relying on removal.
      anim.cancel();
      el.style.overflow = "";
      el.style.contain = "";
    };
    anim.onfinish = finish;
    anim.oncancel = finish;
  }

  function paint(node, msg) {
    // A fold runs on the row that is on screen, so a repaint during those
    // 180ms would replace the row and cut the animation in half — the row
    // would stall and then jump. The paint is rebuilt from the message, not
    // from the DOM, so skipping a frame loses nothing: the fold's own paint
    // brings the transcript up to date when it ends.
    if (msg._folding) return;
    node._msg = msg;
    let html;
    let parts = null;
    if (msg.role === "user") {
      html =
        `<div class="user"><div class="txt">` +
        `<div class="utext">${esc(msg.text)}</div>` +
        (msg.images && msg.images.length ? `<div class="msg-imgs">${imagesHtml(msg.images)}</div>` : "") +
        `</div></div>`;
    } else if (msg.role === "note") {
      html = `<div class="note${msg.tone === "err" ? " err" : ""}">${esc(msg.text)}</div>`;
    } else if (msg.role === "custom") {
      html =
        `<div class="note ${msg.role}"><span class="note-label">${esc(msg.label)}</span>` +
        `${esc(msg.text)}` +
        (msg.images && msg.images.length ? `<div class="msg-imgs">${imagesHtml(msg.images)}</div>` : "") +
        `</div>`;
    } else {
      parts = assistantParts(msg);
      html = parts.map((p) => p.html).join("");
    }
    // A running tool emits updates whose only visible effect is a line count
    // that is not on screen while the bar is folded: rebuilding the whole
    // message twenty times a second for nothing makes the bar flicker.
    if (html !== node._html) {
      const before = msg._states;
      const after = msg.role === "assistant" ? blockStates(msg) : null;
      // A bar that was running and is not any more settles: its wash is
      // captured from the element that is about to be replaced, so the colour
      // carries across instead of snapping.
      const washes = new Map();
      if (before && after && !reduced()) {
        for (const [key, state] of after) {
          if (!before.get(key)?.running || state.running) continue;
          const el = byKey(node, key);
          if (el) washes.set(key, getComputedStyle(el).backgroundColor);
        }
      }
      node._html = html;
      if (parts) patchParts(node, parts);
      else node.innerHTML = html;
      if (after) {
        msg._states = after;
        if (before) {
          for (const [key, state] of after) {
            const was = before.get(key);
            if (!was) continue;
            const el = byKey(node, key);
            if (!el) continue;
            if (!was.open && state.open) {
              // Opening: what was behind the tap slides out from the bar, and
              // the row grows from the height it had while folded.
              for (const child of [...el.children].slice(1)) reveal(child, -4);
              const from = msg._grow?.get(key);
              if (from != null) {
                msg._grow.delete(key);
                const to = el.getBoundingClientRect().height;
                if (!reduced() && Math.abs(to - from) > 2) {
                  el.style.overflow = "hidden";
                  const grow = el.animate([{ height: `${from}px` }, { height: `${to}px` }], {
                    duration: 420,
                    easing: SPRING,
                  });
                  const settle = () => {
                    el.style.overflow = "";
                  };
                  grow.onfinish = settle;
                  grow.oncancel = settle;
                }
              }
            }
            const from = washes.get(key);
            if (from) {
              const to = getComputedStyle(el).backgroundColor;
              if (to !== from) el.animate([{ backgroundColor: from }, { backgroundColor: to }], { duration: 520, easing: SPRING });
            }
          }
        }
      }
      revealNew(node, msg);
    }
    // Highlighting is not part of the HTML: the last frame of a streaming
    // message can be byte-identical to the finished one, and this is the paint
    // that has to colour it.
    if (msg.role !== "assistant" || !msg.live) {
      idle(() => {
        if (node.isConnected) highlightIn(node);
      });
    }
  }

  let frame = 0;
  const dirty = new Set();

  // One paint per display frame. Deltas can arrive many times between frames;
  // the dirty set folds them into a single repaint.
  function schedule(msg) {
    dirty.add(msg);
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      flush();
    });
  }

  function flush() {
    const pinned = stick;
    for (const msg of dirty) {
      if (msg._node) paint(msg._node, msg);
    }
    dirty.clear();
    if (S.streaming) updateStatus();
    if (pinned && !scrolling()) pinBottom(true);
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
    // While the page is following the reply, a few pixels behind the bottom is
    // not "scrolled away": the arrow would flicker on every frame of a glide.
    const show = S.messages.length > 0 && !nearBottom() && !stick && !R.open && !C.open && !P.open;
    jumpBtn.hidden = !show;
  }

  // Following is a glide, not a jump. Content arrives in ~50ms steps, and
  // stepping after it reads as stutter; the loop asks for the bottom again
  // every frame instead of storing it, because the bottom keeps moving.
  let gliding = 0;
  function pinBottom(glide) {
    const bottom = () => logEl.scrollHeight - logEl.clientHeight;
    if (!glide || reduced()) {
      cancelAnimationFrame(gliding);
      gliding = 0;
      logEl.scrollTop = logEl.scrollHeight;
      return;
    }
    if (gliding) return;
    const step = () => {
      if (!stick || scrolling()) {
        gliding = 0;
        return;
      }
      const gap = bottom() - logEl.scrollTop;
      if (gap <= 1) {
        logEl.scrollTop = bottom();
        gliding = 0;
        return;
      }
      // Closes most of the gap in about four frames: quick enough to keep up
      // with a streaming reply, slow enough to be seen as movement.
      logEl.scrollTop += gap * 0.32;
      gliding = requestAnimationFrame(step);
    };
    gliding = requestAnimationFrame(step);
  }

  // While a finger or a wheel is on the transcript, the newest line is not the
  // reader's problem: pinning to it in the middle of a gesture drags the
  // transcript back under the hand and the page shudders in place.
  let gesture = 0;
  function gestureBegins() {
    clearTimeout(gesture);
    gesture = -1;
  }
  function gestureEnds() {
    clearTimeout(gesture);
    gesture = setTimeout(() => {
      gesture = 0;
    }, 160);
  }
  const scrolling = () => gesture !== 0;

  function push(msg) {
    const pinned = stick;
    const node = document.createElement("div");
    node.className = "msg";
    transcript.appendChild(node);
    msg._node = node;
    S.messages.push(msg);
    paint(node, msg);
    if (!reduced()) reveal(node, 8);
    if (pinned && !scrolling()) pinBottom();
    return msg;
  }

  function removeMessage(msg) {
    const i = S.messages.indexOf(msg);
    if (i < 0) return;
    S.messages.splice(i, 1);
    if (msg._node) msg._node.remove();
    msg._node = null;
  }

  function renderAll() {
    transcript.innerHTML = "";
    quiet = true;
    const frag = document.createDocumentFragment();
    for (const msg of S.messages) {
      const node = document.createElement("div");
      node.className = "msg";
      msg._node = node;
      frag.appendChild(node);
      paint(node, msg);
    }
    transcript.appendChild(frag);
    quiet = false;
    renderQueued();
    stick = true;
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
    const percent = Number(S.contextUsage?.percent);
    const pct = Number.isFinite(percent) ? Math.min(100, percent) : 0;
    const meter = pct.toFixed(1);
    if (progressBar._pct !== meter) {
      progressBar._pct = meter;
      progressBar.style.width = pct ? meter + "%" : "0";
    }
    const level = pct > 90 ? "hot" : pct > 70 ? "warn" : "";
    // Nothing moves on its own: the line grows with the context and stops.
    if (progress.className !== level) progress.className = level;
    const think = S.thinking || "";
    const running = stateRunning();

    const leftHtml = `<span class="status-cwd">${esc(shortenPath(S.cwd, 3))}</span>`;
    if (statusLeft._html !== leftHtml) {
      statusLeft.innerHTML = leftHtml;
      statusLeft._html = leftHtml;
    }

    const rightHtml =
      modelNameHtml(name) +
      (provider
        ? `<span class="provider">${esc(provider)}</span>`
        : "") +
      (think
        ? `<span class="think-level" style="--lv:${thinkColor(think)}">${esc(THINK_LABEL[think] || think)}</span>`
        : "");
    // Rebuilding innerHTML restarts CSS animations, so only replace it when it changes.
    if (statusRight._html !== rightHtml) {
      statusRight.innerHTML = rightHtml;
      statusRight._html = rightHtml;
    }

    stopBtn.hidden = !running;
    syncStateNotes();
    const title = S.cwd ? currentFolder(S.cwd) : "~";
    if (document.title !== title) document.title = title;
  }

  // The model name is plain; the stop button is the run indicator.
  function modelNameHtml(name) {
    return `<span class="model">${esc(name)}</span>`;
  }


  function applyTheme(t) {
    if (!t) return;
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
    };
    for (const [k, v] of Object.entries(map)) if (hex(v)) root.setProperty(k, v);
    // Which colour a tool wears, and what code is highlighted with, come from
    // the theme as well: the page has no palette of its own.
    for (const [k, v] of Object.entries(t.tool || {})) if (hex(v)) root.setProperty(`--tool-${k}`, v);
    for (const [k, v] of Object.entries(t.syntax || {})) if (hex(v)) root.setProperty(`--syn-${k}`, v);
    root.setProperty("--wash-mix", t.mode === "light" ? "30%" : "22%");
    document.documentElement.style.colorScheme = t.mode === "light" ? "light" : "dark";
    if (t.mono) root.setProperty("--mono", t.mono);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = t.bg;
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

  // The three panels are the same list: rows, one highlighted, an empty or
  // loading line, and an error under it.
  function renderPanel(cfg) {
    if (cfg.before) cfg.before();
    if (!cfg.open) {
      cfg.root.hidden = true;
      return;
    }
    cfg.root.hidden = false;
    if (cfg.loading) {
      cfg.list.innerHTML = `<div class="${cfg.rowClass} empty">loading…</div>`;
    } else if (!cfg.items.length) {
      cfg.list.innerHTML = `<div class="${cfg.rowClass} empty">${esc(cfg.error || cfg.empty)}</div>`;
    } else {
      cfg.list.innerHTML = cfg.items.map(cfg.row).join("");
      const selected = cfg.list.children[cfg.index];
      if (selected) selected.scrollIntoView({ block: "nearest" });
    }
    if (cfg.msg) {
      cfg.msg.hidden = !cfg.error;
      cfg.msg.textContent = cfg.error || "";
    }
  }

  function renderSlash() {
    renderPanel({
      open: C.open,
      root: slash,
      list: slashList,
      rowClass: "slash-row",
      items: C.items,
      index: C.index,
      empty: "",
      row: (c, i) => `<div class="slash-row${i === C.index ? " sel" : ""}"><span class="cmd">${esc(c.name)}</span></div>`,
    });
  }

  // The three panels share the same gestures: tap a row, step a highlight.
  function tapRow(list, state, event, selector) {
    const row = event.target.closest(selector);
    if (!row || row.classList.contains("empty")) return -1;
    const index = Array.prototype.indexOf.call(list.children, row);
    if (index < 0 || index >= state.items.length) return -1;
    state.index = index;
    return index;
  }

  function moveIn(state, delta, render) {
    if (!state.items.length) return;
    state.index = Math.max(0, Math.min(state.items.length - 1, state.index + delta));
    render();
  }

  // Typing is still the fast path, but a phone can also just tap the command.
  slashList.addEventListener("click", (event) => {
    if (tapRow(slashList, C, event, ".slash-row") >= 0) runSlash();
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
    const items = PIB_COMMANDS.filter((c) => fuzzyIncludes(prefix, c.name));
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
  }

  function moveSlash(delta) {
    moveIn(C, delta, renderSlash);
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
    if (plain && command === "/quit") {
      input.value = "";
      grow();
      push({ role: "note", text: "stopping is terminal-only: run `pib stop`" });
      return;
    }
    if (plain && command === "/add") {
      input.value = "";
      grow();
      // A click on the hidden file input opens the camera/gallery sheet; it
      // needs this call to still be inside the keypress that asked for it.
      fileInput.click();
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
    // One entry per prompt in flight: `shown` means its bubble is already in
    // the transcript, `awaiting` means it is still in pi's queue.
    const isQueued = stateRunning();
    const entry = { text, images: images.map((img) => img.url), shown: !isQueued, awaiting: isQueued };
    S.pending.push(entry);
    const bubble = isQueued ? null : push({ role: "user", text, images: entry.images });
    renderQueued();
    updateStatus();
    stick = true;
    pinBottom();
    const restoreComposer = () => {
      input.value = typed;
      S.blocks = blocks.slice();
      S.images = images.slice();
      renderTags();
      renderAttachments();
      grow();
    };
    const drop = () => {
      const i = S.pending.indexOf(entry);
      if (i >= 0) S.pending.splice(i, 1);
      if (bubble) removeMessage(bubble);
      renderQueued();
      updateStatus();
    };
    try {
      const data = await post("/api/send", {
        text,
        images: images.map(({ data, mimeType }) => ({ data, mimeType })),
      });
      if (data.disposition === "handled") {
        // Extension commands never emit a user message; do not leave this queued.
        drop();
      } else if (isQueued) {
        entry.awaiting = false;
      }
    } catch (err) {
      drop();
      restoreComposer();
      push({ role: "note", tone: "err", text: `send failed: ${err.message}` });
    }
  }

  // Queued sends are shown below the running answer; pi moves each one into the
  // transcript (message_start) when it is delivered.
  function renderQueued() {
    // Only prompts still waiting in pi's queue are drawn here; the ones whose
    // bubble is already in the transcript would just leave an empty strip.
    const waiting = S.pending.filter((q) => !q.shown);
    queuedEl.hidden = waiting.length === 0;
    if (!waiting.length) {
      queuedEl.innerHTML = "";
      return;
    }
    queuedEl.innerHTML = waiting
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
      else if (!recentlyDelivered(text)) next.push({ text, images: [], shown: false, awaiting: false });
    }
    for (const q of pool) if (q.awaiting) next.push(q);
    S.pending = next;
    renderQueued();
  }

  async function get(url) {
    const res = await fetch(apiUrl(url));
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  // The POSTs below differ only in what they do with the answer.
  async function post(url, body) {
    const res = await fetch(apiUrl(url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) throw new Error(data.error || String(res.status));
    return data;
  }

  async function stop() {
    if (!stateRunning()) return;
    try {
      const data = await post("/api/stop");
      if (data.aborted === false) {
        push({ role: "note", tone: "err", text: `stop failed: ${data.error || "no answer from pi"}` });
      }
      // Esc in pi pulls the queued prompts back into the editor instead of
      // letting them run after the abort.
      const cleared = Array.isArray(data.cleared) ? data.cleared : [];
      // Only restore what pi still had queued, plus sends it has not echoed yet.
      for (const q of S.pending) if (q.awaiting && !cleared.includes(q.text)) cleared.push(q.text);
      if (cleared.length) restoreToEditor(cleared);
      S.pending = [];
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
    // Mint in this session's folder, not the folder the server was started
    // from: a page in ~/a must keep sending /new sessions to ~/a.
    try {
      const data = await post("/api/sessions", S.cwd ? { cwd: S.cwd } : {});
      if (!data.id) throw new Error("no session id");
      location.assign(`/s/${encodeURIComponent(data.id)}`);
    } catch (err) {
      push({ role: "note", tone: "err", text: `/new failed: ${err.message || err}` });
    }
  }

  function stateRunning() {
    return !S.state.dead && Boolean(S.state.busy || S.state.retrying);
  }

  function applyState(state) {
    if (!state) return;
    Object.assign(S.state, state);
    if (state.model !== undefined) S.model = state.model;
    if (state.thinkingLevel !== undefined) S.thinking = state.thinkingLevel;
    if (state.contextUsage !== undefined) S.contextUsage = state.contextUsage;
    // Local flags follow the authoritative snapshot; they never override it.
    if (state.isStreaming !== undefined) S.streaming = Boolean(state.isStreaming);
    else if (state.busy !== undefined) S.streaming = Boolean(state.busy);
    updateStatus();
  }

  // State-derived notes live outside the transcript so a hello/renderAll
  // cannot erase them, and clearing the state clears the note automatically.
  function syncStateNotes() {
    const notes = [];
    if (S.state.dead) {
      const d = S.state.dead;
      notes.push({
        key: "dead",
        tone: "err",
        text:
          d.kind === "shutdown" || d.kind === "idle" || d.kind === "deleted"
            ? `pi stopped (${d.kind})`
            : d.kind === "spawn_error" && d.error
              ? `pi could not start — ${d.error}`
              : `pi exited${d.code != null ? ` (code ${d.code})` : ""} — reopen to retry`,
      });
    } else if (S.state.retrying) {
      const r = S.state.retrying;
      notes.push({
        key: "retry",
        text: `retry ${r.attempt ?? "?"}/${r.maxAttempts ?? "?"} in ${Math.round((r.delayMs || 0) / 1000)}s${r.error ? ` — ${r.error}` : ""}`,
      });
    }
    const html = notes
      .map((n) => `<div class="note${n.tone ? ` ${n.tone}` : ""}" data-note="${n.key}">${esc(n.text)}</div>`)
      .join("");
    if (notesEl._html !== html) {
      notesEl.innerHTML = html;
      notesEl._html = html;
    }
    notesEl.hidden = notes.length === 0;
  }

  async function runLocal(text) {
    input.value = "";
    grow();
    closeSlash();
    try {
      const data = await post("/api/command", { text });
      if (data.state) applyState(data.state);
      if (data.note) push({ role: "note", text: data.note });
    } catch (err) {
      push({ role: "note", tone: "err", text: `${text.split(/\s+/)[0]}: ${err.message || err}` });
    }
  }

  // ------------------------------------------------------------ pickers

  async function openPicker(kind) {
    closeSlash();
    if (R.open) return;
    const gen = ++pickerGen;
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
      const data = await get(kind === "model" ? "/api/models" : "/api/thinking");
      if (!P.open || P.kind !== kind || gen !== pickerGen) return;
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
      if (P.open && P.kind === kind && gen === pickerGen) P.error = String(err.message || err);
      return;
    }
    if (!P.open || P.kind !== kind || gen !== pickerGen) return;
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
    renderPanel({
      open: P.open,
      root: picker,
      list: pickerList,
      msg: pickerMsg,
      rowClass: "pick-row",
      loading: P.loading,
      error: P.error,
      empty: P.query ? "no match" : "nothing to pick",
      items: P.items,
      index: P.index,
      row: (it, i) => {
        const cls = `pick-row${i === P.index ? " sel" : ""}${it.current ? " current" : ""}`;
        if (P.kind === "thinking")
          // The level is picked by the colour it wears up in the status line.
          return (
            `<div class="${cls}">` +
            `<span class="label lv" style="--lv:${thinkColor(it.value)}">${esc(it.label)}</span>` +
            `</div>`
          );
        if (P.kind !== "model")
          return `<div class="${cls}"><span class="label">${esc(it.label)}</span></div>`;
        return (
          `<div class="${cls}">` +
          `<span class="prov">${esc(it.provider)}</span>` +
          `<span class="id">${esc(it.id)}</span>` +
          `<span class="meta">${esc(it.name)}${it.ctx ? ` · ${fmtTokens(it.ctx)}` : ""}</span>` +
          `</div>`
        );
      },
    });
  }


  function closePicker(refocus = true) {
    P.open = false;
    picker.hidden = true;
    if (refocus) input.focus({ preventScroll: true });
    updateJump();
  }

  function movePicker(delta) {
    P.error = "";
    moveIn(P, delta, renderPicker);
  }


  // A phone has no arrow keys: the rows themselves are the controls.
  pickerList.addEventListener("click", (event) => {
    if (tapRow(pickerList, P, event, ".pick-row") >= 0) choosePicker();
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
      const data = await post("/api/command", { text });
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
    renderPanel({
      open: true,
      root: overlay,
      list: resumeList,
      msg: resumeMsg,
      rowClass: "resume-row",
      loading: R.loading,
      error: R.error,
      empty: "no sessions",
      items: R.items,
      index: R.index,
      before: () => overlay.classList.toggle("scope-cwd", R.scope === "cwd"),
      row: (s, i) => {
        const cls =
          `resume-row${i === R.index ? " sel" : ""}` +
          `${R.pendingDelete === s.path ? " confirm" : ""}${s.current ? " current" : ""}`;
        return (
          `<div class="${cls}">` +
          `<span class="when">${esc(fmtWhen(s.modified))}</span>` +
          `<span class="dir">${esc(shortenPath(s.cwd))}</span>` +
          `<span class="title">${esc(s.title)}</span>` +
          (s.current ? "" : `<span class="resume-del" role="button" aria-label="delete session">×</span>`) +
          `</div>`
        );
      },
    });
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
      const data = await get("/api/sessions");
      R.all = (data.sessions || []).map((s) => ({
        ...s,
        current: s.id === SID,
      }));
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
    if (tapRow(resumeList, R, event, ".resume-row") < 0) return;
    if (event.target.closest(".resume-del")) deleteResume();
    else chooseResume();
  });

  function moveResume(delta) {
    R.pendingDelete = null;
    R.error = "";
    moveIn(R, delta, renderResume);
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
    // Switching is navigation: this window moves to that session's URL, and
    // any other window already there stays attached as a second viewer.
    location.assign(`/s/${encodeURIComponent(item.id)}`);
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
      await post("/api/session/delete", { path: item.path });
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

  function onHello(d) {
    if (d.missing) {
      // An empty session leaves no file; a server restart has nothing to
      // reattach. Start a fresh one instead of showing a dead page.
      if (SID) {
        location.replace("/");
        return;
      }
    }
    if (S.instance && d.instance && d.instance !== S.instance) {
      // the server restarted: reload so this tab runs the new assets
      location.reload();
      return;
    }
    if (d.instance) S.instance = d.instance;
    S.cwd = d.cwd || "";
    S.home = d.home || "";
    // Older servers only send a boolean dead flag; keep one compatibility
    // conversion so the lifecycle note still comes from state.
    if (d.dead && !d.state?.dead) {
      d.state = {
        ...(d.state || {}),
        dead: { kind: d.error ? "spawn_error" : "exited", code: null, error: d.error || null },
      };
    }
    applyState(d.state || {});
    S.streaming = Boolean(d.state?.isStreaming ?? d.state?.busy);
    S.phase = S.streaming ? "running" : "idle";
    S.pending = [];
    applyTheme(d.theme);
    S.messages = fromPiMessages(d.messages || []);
    for (const m of S.messages) m.live = false;
    if (d.omitted) S.messages.unshift({ role: "note", text: `${d.omitted} earlier messages not shown` });
    if (d.error) S.messages.push({ role: "note", tone: "err", text: d.error });
    renderAll();
    if (d.queue) reconcileQueued([...(d.queue.steering || []), ...(d.queue.followUp || [])]);
    updateStatus();
    if (!R.open && !C.open && !P.open) input.focus({ preventScroll: true });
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
        renderQueued();
        updateStatus();
        // Already drawn as an optimistic bubble, or waiting in the queue strip.
        if (delivered.shown) return;
        push({ role: "user", text, images: images.length ? images : delivered.images });
        return;
      }
      // Slash commands and templates are expanded by pi: the event text differs
      // from what was typed, so take the oldest bubble that is already drawn.
      const shownAt = S.pending.findIndex((q) => q.shown);
      if (shownAt >= 0) {
        S.pending.splice(shownAt, 1);
        updateStatus();
        return;
      }
      // A reconnect can clear the optimistic queue while its message is already
      // on screen; the tail is then the same prompt, drawn once.
      const tail = S.messages[S.messages.length - 1];
      if (tail && tail.role === "user" && tail.text === text) return;
      push({ role: "user", text, images });
      return;
    }
    if (message.role === "toolResult") {
      const b = message.toolCallId ? findTool(message.toolCallId) : null;
      if (b) {
        b.running = false;
        b.output = textOf(message.content);
        const imgs = imagesOf(message.content);
        if (imgs.length) b.images = imgs;
        if (message.details) b.details = message.details;
        b.isError = Boolean(message.isError);
        const owner = ownerOf(b);
        if (owner) schedule(owner);
      }
      return;
    }
    if (message.role === "custom") {
      if (message.display !== false) {
        push({ role: "custom", label: message.customType || "custom", text: textOf(message.content), images: imagesOf(message.content) });
      }
      return;
    }
    if (message.role === "assistant") {
      push({ role: "assistant", blocks: blocksFrom(message.content || [], new Map()), live: true });
      S.streaming = true;
      S.phase = "running";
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
      updateStatus();
    }
    const idx = Number.isInteger(e.contentIndex) ? e.contentIndex : 0;
    const kind = e.type.startsWith("text") ? "text" : e.type.startsWith("thinking") ? "thinking" : e.type.startsWith("toolcall") ? "tool" : null;
    // contentIndex can skip a slot or arrive with a type we do not draw. Fill
    // the gap with an empty block so no hole reaches the renderer.
    while (msg.blocks.length <= idx) msg.blocks.push({ kind: "text", text: "" });
    if (!kind) {
      if (!msg.blocks[idx]) msg.blocks[idx] = { kind: "text", text: "" };
      return;
    }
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
      } else if (e.type === "text_end" && typeof e.content === "string") {
        b.text = e.content;
      }
    } else if (kind === "thinking") {
      if (e.type === "thinking_delta") b.text = (b.text || "") + (e.delta || "");
      else if (e.type === "thinking_end") {
        if (typeof e.content === "string") b.text = e.content;
      }
    } else if (e.type === "toolcall_end" && e.toolCall) {
      b.id = e.toolCall.id || b.id;
      b.name = e.toolCall.name || b.name;
      b.args = e.toolCall.arguments || {};
    }

    schedule(msg);
  }

  function onMessageEnd(message) {
    if (!message || message.role !== "assistant") return;
    const msg = currentLive() || [...S.messages].reverse().find((m) => m.role === "assistant");
    if (!msg) return;
    const kept = (msg.blocks || []).map((b) => ({ open: b.open === true }));
    msg.blocks = blocksFrom(message.content || [], collectResults());
    msg.blocks.forEach((b, i) => {
      if (kept[i]?.open) b.open = true;
    });
    msg.live = false;
    msg.error = message.errorMessage || "";
    msg.stopReason = message.stopReason || "";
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
    }
    const owner = ownerOf(b);
    if (owner) schedule(owner);
  }

  function onCompactionEnd(rec) {
    if (rec.errorMessage) push({ role: "note", tone: "err", text: `compaction failed: ${rec.errorMessage}` });
    else if (rec.aborted) push({ role: "note", text: "compaction aborted" });
    else {
      S.contextUsage = null;
      push({ role: "note", text: "context compacted" });
    }
    updateStatus();
  }

  function handle(rec) {
    switch (rec.type) {
      case "hello":
        return onHello(rec);
      case "context":
        S.contextUsage = rec.contextUsage || null;
        return updateStatus();
      case "replay":
        // Events missed while the page was reloading mid-run: rebuild the
        // streaming assistant message or the running tool.
        for (const e of rec.events || []) handle(e);
        return;
      case "state":
        return applyState(rec.state);
      case "theme":
        return applyTheme(rec.theme);
      case "agent_start":
        applyState({ busy: true, dead: null });
        S.streaming = true;
        S.phase = "running";
          return updateStatus();
      case "agent_settled": {
        applyState({ busy: false, retrying: null });
        S.streaming = false;
        S.phase = "idle";
        S.pending = [];
        renderQueued();
        for (const m of S.messages) {
          if (m.role === "assistant" && m.live) {
            m.live = false;
            schedule(m);
          }
        }
        updateStatus();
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
        return applyState({
          retrying: {
            attempt: rec.attempt ?? null,
            maxAttempts: rec.maxAttempts ?? null,
            delayMs: rec.delayMs ?? null,
            error: rec.errorMessage || null,
          },
        });
      case "auto_retry_end":
        applyState({ retrying: null });
        if (!rec.success) push({ role: "note", tone: "err", text: `retry failed: ${rec.finalError || ""}` });
        return;
      case "extension_error":
        return push({ role: "note", tone: "err", text: `extension error: ${rec.extensionPath || ""} ${rec.error || ""}` });
      case "ui_note":
        return push({ role: "note", tone: rec.tone === "err" ? "err" : "", text: rec.text });
      case "thinking_level_changed":
        return applyState({ thinkingLevel: rec.level });
      case "queue_update":
        reconcileQueued([...(rec.steering || []), ...(rec.followUp || [])]);
        return updateStatus();
      case "dead": {
        applyState({
          dead: S.state.dead || { kind: rec.kind || "exited", code: rec.code ?? null, error: rec.error || null },
          busy: false,
          retrying: null,
        });
        S.streaming = false;
        S.phase = "idle";
        S.pending = [];
        renderQueued();
        for (const m of S.messages) {
          if (m.role !== "assistant") continue;
          m.live = false;
          for (const b of m.blocks || []) {
            if (b.kind === "tool" && b.running) b.running = false;
          }
          schedule(m);
        }
        updateStatus();
        return;
      }
      default:
        return;
    }
  }

  // ------------------------------------------------------------ wiring

  input.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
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

  zoom.addEventListener("click", (event) => {
    if (event.target === zoomClose) return closeZoom();
    if (event.target === zoomImg) return zoom.classList.toggle("fit");
    if (event.target === zoom) closeZoom();
  });

  stopBtn.addEventListener("click", stop);
  // A phone has no drop target: the picker is the only way to reach the camera
  // or the gallery from here.
  fileInput.addEventListener("change", () => {
    for (const file of fileInput.files || []) addImage(file);
    fileInput.value = "";
  });
  sendBtn.addEventListener("click", () => {
    send();
    input.focus({ preventScroll: true });
  });

  // One keyboard for all three panels: whichever is open gets the keys, and
  // nothing else does.
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (!zoom.hidden) {
        if (e.key === "Escape") {
          e.preventDefault();
          closeZoom();
        }
        return;
      }
      const up = e.key === "ArrowUp";
      const down = e.key === "ArrowDown";
      if (C.open) {
        if (up || down) {
          e.preventDefault();
          e.stopPropagation();
          moveSlash(down ? 1 : -1);
        } else if (e.key === "Tab") {
          e.preventDefault();
          completeSlash();
        } else if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          runSlash();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          closeSlash();
        }
        return;
      }
      if (P.open) {
        if (up || down) {
          e.preventDefault();
          e.stopPropagation();
          movePicker(down ? 1 : -1);
        } else if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          choosePicker();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          closePicker();
        }
        return;
      }
      if (R.open) {
        if (up || down) {
          e.preventDefault();
          e.stopPropagation();
          moveResume(down ? 1 : -1);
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
        return;
      }
      // Esc stops a run when no panel is open.
      if (e.key === "Escape" && stateRunning()) {
        e.preventDefault();
        stop();
      }
    },
    true,
  );

  document.addEventListener("mouseup", (e) => {
    if (R.open || C.open || P.open) return;
    if (e.target.closest("a, button, textarea, input, #stop, img, #zoom")) return;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && String(selection).trim()) return;
    input.focus({ preventScroll: true });
  });

  // Installable as an app, and its shell works offline; see public/sw.js.
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

  // One connection; on error the client closes it and reconnects itself with
  // capped exponential backoff, reset on hello. The server's `retry: 1000` is
  // only a hint.
  let source = null;
  let retry = 1000;
  let retryTimer = 0;

  function connect() {
    clearTimeout(retryTimer);
    if (source) {
      const old = source;
      source = null;
      old.close();
    }
    const es = new EventSource(
      apiUrl("/api/events"),
    );
    source = es;
    es.onmessage = (event) => {
      let rec;
      try {
        rec = JSON.parse(event.data);
      } catch {
        return;
      }
      if (rec.type === "hello") retry = 1000;
      handle(rec);
    };
    es.onerror = () => {
      if (es !== source) return;
      source = null;
      es.close();
      clearTimeout(retryTimer);
      retryTimer = setTimeout(connect, retry);
      retry = Math.min(retry * 2, 15000);
    };
  }

  // A page that navigates away can keep its EventSource alive in the
  // back/forward cache: the server would count a viewer nobody can see, and the
  // old session would never be reaped. Close it on pagehide, and reconnect if
  // the page comes back.
  addEventListener("pagehide", () => {
    try {
      source?.close();
    } catch {}
    source = null;
    clearTimeout(retryTimer);
  });
  addEventListener("pageshow", (event) => {
    if (event.persisted) connect();
  });

  async function boot() {
    if (!SID) {
      try {
        const data = await post("/api/sessions", {});
        if (!data.id) throw new Error("no session id");
        SID = data.id;
        API = `/api/s/${encodeURIComponent(SID)}`;
        history.replaceState(null, "", `/s/${encodeURIComponent(SID)}${location.hash}`);
      } catch (err) {
        push({ role: "note", tone: "err", text: `could not start a session: ${err.message || err}` });
        input.disabled = true;
        updateStatus();
        return;
      }
    }
    connect();
  }

  boot();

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

  function openZoom(src) {
    zoomImg.src = src;
    zoom.hidden = false;
    zoom.scrollTop = 0;
  }

  function closeZoom() {
    zoom.hidden = true;
    zoom.classList.remove("fit");
    zoomImg.removeAttribute("src");
  }

  logEl.addEventListener("click", (event) => {
    const img = event.target.closest("img");
    if (img && logEl.contains(img)) {
      openZoom(img.currentSrc || img.src);
      return;
    }
    const head = event.target.closest(".think-h, .tool-h");
    if (!head) return;
    const msg = head.closest(".msg")?._msg;
    const b = msg && msg.blocks && msg.blocks[Number(head.dataset.i)];
    if (!b) return;
    const want = head.classList.contains("think-h") ? "thinking" : "tool";
    if (b.kind !== want) return;
    const wasOpen = b.open === true;
    b.open = !wasOpen;
    const row = head.closest(".tool, .think");
    if (row && !reduced()) {
      if (wasOpen) {
        // Closing folds the row that is still here, then paints it away at
        // once. Paints are held for the length of the fold (see paint()).
        msg._folding = true;
        const index = Number(head.dataset.i);
        foldRow(row, foldedHeight(row, b, index), () => {
          msg._folding = false;
          if (msg._node) paint(msg._node, msg);
          if (stick && !scrolling()) pinBottom(true);
          updateJump();
        });
        return;
      }
      // Opening grows the row out of the folded bar, on the spring.
      if (!msg._grow) msg._grow = new Map();
      msg._grow.set(row.dataset.key, row.getBoundingClientRect().height);
    }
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

  logEl.addEventListener("touchstart", gestureBegins, { passive: true });
  logEl.addEventListener("touchend", gestureEnds, { passive: true });
  logEl.addEventListener("touchcancel", gestureEnds, { passive: true });
  logEl.addEventListener(
    "wheel",
    () => {
      gestureBegins();
      gestureEnds();
    },
    { passive: true },
  );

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
    if (stick && !scrolling()) pinBottom(true);
    else updateJump();
  }).observe(transcript);

  jumpBtn.addEventListener("click", () => {
    stick = true;
    pinBottom(true);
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
