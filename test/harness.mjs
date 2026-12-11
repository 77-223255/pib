// The real server in its own process, with a fake pi, plus a client that speaks
// the same SSE protocol the browser does.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

export async function startServer() {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, "server.mjs"), "--port", String(port)], {
    cwd: ROOT,
    env: { ...process.env, PIB_PI: path.join(ROOT, "test/fake-pi.mjs"), FAKE_SESSION_FILE: "/tmp/fake-session.jsonl" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(base + "/api/health");
      if (res.ok) break;
    } catch {}
    await sleep(50);
  }
  return {
    base,
    async stop() {
      child.kill("SIGKILL");
    },
    stderr: () => stderr,
  };
}

export class Client {
  constructor(base) {
    this.base = base;
    this.view = { hello: 0, messages: [], userTexts: [], replies: [], assistantStarts: 0, settled: 0, queued: 0, connected: false, omitted: 0 };
  }

  async connect() {
    // The page has exactly one stream: connecting again replaces it.
    if (this.abort) {
      this.abort.abort();
      this.abort = null;
      await sleep(20);
    }
    this.abort = new AbortController();
    const res = await fetch(this.base + "/api/events", { signal: this.abort.signal });
    this.view.connected = true;
    this.buf = "";
    this.reader = res.body.getReader();
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          this.buf += new TextDecoder().decode(value);
          let i;
          while ((i = this.buf.indexOf("\n\n")) >= 0) {
            const chunk = this.buf.slice(0, i);
            this.buf = this.buf.slice(i + 2);
            for (const line of chunk.split("\n")) {
              if (!line.startsWith("data: ")) continue;
              try {
                this.apply(JSON.parse(line.slice(6)));
              } catch {}
            }
          }
        }
      } catch {}
      this.view.connected = false;
    })();
    return this.view.hello;
  }

  async connected() {
    await this.waitFor(() => this.view.hello > 0, 5000);
    return this.view.connected;
  }

  async waitHello(after) {
    await this.waitFor(() => this.view.hello > after, 5000);
    return this.view.hello;
  }

  apply(rec) {
    switch (rec.type) {
      case "hello":
        this.view.hello += 1;
        this.view.omitted = rec.omitted || 0;
        this.view.messages = (rec.messages || []).map(textOf).filter(Boolean);
        this.view.userTexts = (rec.messages || []).filter((m) => m.role === "user").map(textOf);
        this.view.replies = (rec.messages || []).filter((m) => m.role === "assistant").map(textOf);
        this.view.assistantStarts = 0;
        this.view.queued = 0;
        break;
      case "message_start":
        if (rec.message?.role === "assistant") this.view.assistantStarts += 1;
        if (rec.message?.role === "user") {
          this.view.messages.push(textOf(rec.message));
          this.view.userTexts.push(textOf(rec.message));
        }
        break;
      case "message_end":
        if (rec.message?.role === "assistant") this.view.replies.push(textOf(rec.message));
        break;
      case "agent_settled":
        this.view.settled += 1;
        break;
      case "queue_update":
        this.view.queued = (rec.steering || []).length + (rec.followUp || []).length;
        break;
    }
  }

  drop() {
    this.abort?.abort();
    this.view.connected = false;
  }

  async waitFor(pred, ms = 5000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (pred()) return true;
      await sleep(10);
    }
    return false;
  }
}

function textOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text")
    .map((b) => b.text || "")
    .join("");
}

export async function send(base, text) {
  const res = await fetch(base + "/api/send", {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ text }),
  });
  return res.json();
}
