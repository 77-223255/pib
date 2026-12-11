#!/usr/bin/env node
// A stand-in for `pi --mode rpc`: enough of the JSON-lines protocol for the
// server to bootstrap, take a prompt, and stream one answer back. State lives
// in this process for the whole test, the way a real session does.
import { createInterface } from "node:readline";

const state = {
  sessionId: "fake-session",
  sessionFile: process.env.FAKE_SESSION_FILE || "/tmp/fake-session.jsonl",
  messages: [],
  streaming: false,
};

const out = (record) => process.stdout.write(JSON.stringify(record) + "\n");
const reply = (id, data) => out({ type: "response", id, success: true, data });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const queue = [];

async function answer(text) {
  state.streaming = true;
  out({ type: "agent_start" });
  const user = { role: "user", content: [{ type: "text", text }] };
  state.messages.push(user);
  out({ type: "message_start", message: user });

  const assistant = { role: "assistant", content: [{ type: "text", text: "" }] };
  state.messages.push(assistant);
  out({ type: "message_start", message: assistant });
  const words = `answering: ${text}`.split(" ");
  for (const w of words) {
    assistant.content[0].text += (assistant.content[0].text ? " " : "") + w;
    out({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: (w ? " " : "") + w },
    });
    await sleep(1);
  }
  out({ type: "message_end", message: assistant });
  state.streaming = false;
  if (queue.length) {
    const next = queue.shift();
    out({ type: "queue_update", steering: queue.slice(), followUp: [] });
    await answer(next);
    return;
  }
  out({ type: "agent_settled" });
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const rec = JSON.parse(line);
  switch (rec.type) {
    case "get_state":
      return reply(rec.id, {
        sessionId: state.sessionId,
        sessionFile: state.sessionFile,
        isStreaming: state.streaming,
        model: { provider: "fake", id: "fake", name: "fake", contextWindow: 1000 },
        thinkingLevel: "off",
        pendingMessageCount: queue.length,
      });
    case "get_messages":
      return reply(rec.id, { messages: state.messages });
    case "prompt": {
      const text = String(rec.message || "");
      if (state.streaming) {
        queue.push(text);
        reply(rec.id, { disposition: "queued" });
        out({ type: "queue_update", steering: queue.slice(), followUp: [] });
        return;
      }
      reply(rec.id, { disposition: "started" });
      setTimeout(() => answer(text), 1);
      return;
    }
    case "switch_session":
    case "new_session":
    case "clone":
      return reply(rec.id, {});
    default:
      if (rec.id) return reply(rec.id, {});
  }
});

process.on("SIGTERM", () => process.exit(0));
