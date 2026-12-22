// Pure transcript helpers shared by the browser page and Node tests.
// No DOM, no globals: everything here is a function of its arguments.

export const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export const stripAnsi = (s) => String(s ?? "").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");

export function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text")
    .map((b) => b.text || "")
    .join("\n\n");
}

export function imagesOf(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((b) => b && b.type === "image" && typeof b.data === "string" && /^image\//.test(b.mimeType || ""))
    .map((b) => `data:${b.mimeType};base64,${b.data}`);
}

export function imagesHtml(images) {
  if (!images || !images.length) return "";
  return images
    .map((src) => `<img class="msg-img" src="${esc(src)}" alt="" loading="lazy">`)
    .join("");
}

// Tool output is always complete; boxes scroll instead of dropping lines.
export function outText(text) {
  return stripAnsi(text).replace(/\r\n?/g, "\n").replace(/\s+$/, "");
}

// pi appends a footer naming the full-output file; the box header already shows it.
export function stripTruncationFooter(text, details) {
  const truncation = details && details.truncation;
  const marker = details && (details.fullOutputPath || details.fullOutputError);
  if (!truncation || !truncation.truncated || !marker || !text.endsWith("]")) return text;
  const start = text.lastIndexOf("\n\n[");
  if (start === -1 || !text.slice(start).includes(marker)) return text;
  return text.slice(0, start).replace(/\s+$/, "");
}

export function cleanOutput(text, details) {
  return text ? stripTruncationFooter(outText(text), details) : "";
}

export function oneLine(s) {
  return String(s ?? "").replace(/\s+/g, " ").trim();
}

export function blocksFrom(content, resultFor) {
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

export function fromPiMessages(messages) {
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

export function collectResults(messages) {
  const map = new Map();
  for (const m of messages) {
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
