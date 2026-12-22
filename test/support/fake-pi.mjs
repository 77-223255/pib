#!/usr/bin/env node
// Scripted pi RPC stand-in for pib tests. Speaks the JSONL RPC protocol
// pib uses and writes compatible JSONL session files under
// PI_CODING_AGENT_SESSION_DIR (or a temp fallback).

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("pi 0.0.0-fake");
  process.exit(0);
}

const argValue = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const sessionFileArg = argValue("--session");
const sessionDir = process.env.PI_CODING_AGENT_SESSION_DIR || path.join(tmpdir(), "pib-fake-sessions");
const delay = Number(process.env.PIB_FAKE_DELAY_MS ?? 2);
const cwd = process.cwd();

let sessionId = null;
let sessionFile = null;
let messages = [];
let model = { provider: "fake", id: "fake-model", name: "Fake Model" };
let thinkingLevel = "medium";
let isStreaming = false;

function readExistingSession(file) {
  try {
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    for (const line of lines) {
      const rec = JSON.parse(line);
      if (rec.type === "session") sessionId = rec.id;
      else if (rec.type === "message" && rec.message) messages.push(rec.message);
    }
  } catch {}
}

if (sessionFileArg) {
  sessionFile = sessionFileArg;
  readExistingSession(sessionFile);
}
if (!sessionId) sessionId = randomUUID();

function ensureSessionFile() {
  if (!sessionId) sessionId = randomUUID();
  if (!sessionFile) {
    const dir = path.join(sessionDir, "--fake--");
    mkdirSync(dir, { recursive: true });
    sessionFile = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
    writeFileSync(
      sessionFile,
      JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd }) + "\n",
    );
  }
  return sessionFile;
}

function appendRecord(rec) {
  ensureSessionFile();
  appendFileSync(sessionFile, JSON.stringify(rec) + "\n");
}

function emit(rec) {
  process.stdout.write(JSON.stringify(rec) + "\n");
}

function respond(id, data = {}, success = true, error) {
  const rec = { type: "response", id, success, ...(success ? { data } : { error: error || "failed" }) };
  // An explicit id field on the wire is what pib matches; keep command id first.
  process.stdout.write(JSON.stringify(rec) + "\n");
}

let eventSeq = 0;
function emitEvent(type, extra = {}) {
  eventSeq += 1;
  emit({ type, ...extra });
}

function currentState() {
  return {
    sessionId,
    sessionFile,
    model,
    thinkingLevel,
    isStreaming,
    isCompacting: false,
    cwd,
  };
}

async function onPrompt(cmd, id) {
  ensureSessionFile();
  const text = String(cmd.message || "");
  const userMessage = { role: "user", content: [{ type: "text", text }] };
  messages.push(userMessage);
  appendRecord({ type: "message", message: userMessage, timestamp: new Date().toISOString() });

  respond(id, { disposition: isStreaming ? "queued" : "handled" });
  const answer = `fake reply: ${text}`;
  const assistant = { role: "assistant", content: [{ type: "text", text: answer }] };

  isStreaming = true;
  emitEvent("agent_start");
  emitEvent("message_start", { message: userMessage });
  emitEvent("message_start", { message: { role: "assistant", content: [] } });
  for (const part of [answer.slice(0, 5), answer.slice(5)]) {
    await new Promise((r) => setTimeout(r, Math.max(0, delay)));
    emitEvent("message_update", {
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: part },
    });
  }
  emitEvent("message_end", { message: assistant });
  messages.push(assistant);
  appendRecord({ type: "message", message: assistant, timestamp: new Date().toISOString() });
  emitEvent("turn_end", { message: assistant });
  isStreaming = false;
  emitEvent("agent_settled");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let cmd;
  try {
    cmd = JSON.parse(line);
  } catch {
    return;
  }
  const id = cmd.id;
  switch (cmd.type) {
    case "get_state":
      respond(id, currentState());
      break;
    case "get_messages":
      respond(id, { messages });
      break;
    case "get_session_stats":
      respond(id, { contextUsage: { tokens: 123, contextWindow: 100000, percent: 0.1 } });
      break;
    case "get_available_models":
      respond(id, {
        models: [
          { provider: "fake", id: "fake-model", name: "Fake Model", contextWindow: 100000 },
          { provider: "fake", id: "fake-other", name: "Fake Other", contextWindow: 200000 },
        ],
      });
      break;
    case "get_available_thinking_levels":
      respond(id, { levels: ["off", "low", "medium", "high"] });
      break;
    case "set_thinking_level":
      thinkingLevel = String(cmd.level || thinkingLevel);
      emitEvent("thinking_level_changed", { level: thinkingLevel });
      respond(id, {});
      break;
    case "set_model":
      model = { provider: cmd.provider || "fake", id: cmd.modelId || "fake-model", name: cmd.modelId || "Fake Model" };
      respond(id, model);
      break;
    case "prompt":
      onPrompt(cmd, id).catch(() => {});
      break;
    case "abort":
      isStreaming = false;
      emitEvent("agent_settled");
      respond(id, {});
      break;
    case "abort_retry":
    case "clear_queue":
      respond(id, { steering: [], followUp: [] });
      break;
    case "compact":
      emitEvent("compaction_start", { reason: "manual" });
      setTimeout(() => {
        emitEvent("compaction_end", { aborted: false });
        respond(id, { tokensBefore: 1000, estimatedTokensAfter: 200 });
      }, Math.max(0, delay));
      break;
    default:
      respond(id, {}, false, `unknown command ${cmd.type}`);
  }
});
rl.on("close", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
