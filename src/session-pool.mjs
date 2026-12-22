// Session runtime pool: one pi RPC child per open session, SSE fan-out,
// replay journal, idle reaping and the session HTTP handlers. The pi JSONL
// file is the source of truth; the pool is disposable and rebuilt on demand.

import { homedir } from "node:os";
import { stat, unlink } from "node:fs/promises";
import path from "node:path";
import { readJson, json } from "./http-util.mjs";
import { spawnPi } from "./pi-rpc.mjs";
import { stampEvent } from "./protocol.mjs";
import { readSessionHead } from "./session-store.mjs";

const RECENT_TURNS = 3;
const MAX_BACKLOG = 12 * 1024 * 1024;
const SESSION_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const SESSION_METHODS = {
  "/events": "GET",
  "/send": "POST",
  "/stop": "POST",
  "/command": "POST",
  "/models": "GET",
  "/thinking": "GET",
};
const LOCAL_COMMANDS = new Set(["compact", "thinking", "model"]);

export function createSessionPool({
  instance,
  cwd: initialCwd,
  pi = "pi",
  model = "",
  provider = "",
  sessionDir,
  sessionIdle = 30,
  store,
  getTheme,
  log = console,
} = {}) {
  const CWD = path.resolve(initialCwd || process.cwd());
  const PI_ARGS = ["--mode", "rpc"];
  if (model) PI_ARGS.push("--model", model);
  if (provider) PI_ARGS.push("--provider", provider);

  const runtimes = new Map();
  const opening = new Map();
  // Runtimes created by mintRuntime() before they get an id/file (and before
  // they enter `runtimes`): shutdown must still see and dispose them.
  const pendingRuntimes = new Set();
  let disposing = false;

  function logError(...args) {
    (log.error || console.error)(...args);
  }

  function gone(rt) {
    return rt.state !== "live" || !rt.pi || rt.pi.hasExited();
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

    const child = spawnPi({
      command: pi,
      args,
      cwd: rt.cwd,
      env: process.env,
      onRecord: (rec) => onRecord(rt, rec),
      onStderr: (chunk) => process.stderr.write(chunk),
      currentSeq: () => rt.eventSeq,
    });
    rt.pi = child;
    rt.exited = child.exited;
    rt.exited.then((result) => finishRuntime(rt, result));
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
    rt.pi?.rejectPending?.(result.error || "pi process exited");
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
    pendingRuntimes.delete(rt);
    dropRuntime(rt);
  }

  function rpc(rt, command, timeoutMs = 30000) {
    if (gone(rt)) return Promise.reject(new Error("pi process is not running"));
    return rt.pi.request(command, timeoutMs);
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
    if (rec.type === "extension_ui_request") {
      // No dialog UI in pib: cancel blocking dialogs so the agent never waits,
      // and surface notifications as transcript lines.
      if (["select", "confirm", "input", "editor"].includes(rec.method)) {
        try {
          rt.pi.send({ type: "extension_ui_response", id: rec.id, cancelled: true });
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
    logError(`pib: viewer dropped (${why}), ${client.res.writableLength} buffered`);
    try {
      client.res.destroy();
    } catch {}
  }

  function makeRuntime({ id = null, file = null, cwd = CWD } = {}) {
    if (disposing) throw new Error("server is shutting down");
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
    pendingRuntimes.add(rt);
    startRuntime(rt);
    return rt;
  }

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
        if (existing.state === "live" && !gone(existing)) return existing;
        await existing.exited;
        dropRuntime(existing);
      }
      const file = await store.findById(id);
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
    rt.pi?.closeStdin?.();
    const term = setTimeout(() => {
      rt.pi?.kill?.("SIGTERM");
    }, 5000);
    const kill = setTimeout(() => {
      rt.pi?.kill?.("SIGKILL");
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

  function fmtCount(n) {
    n = Number(n) || 0;
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (n >= 1e3) return Math.round(n / 1e3) + "k";
    return String(Math.round(n));
  }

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
      let sessionDirOut = rt.cwd;
      if (s.sessionFile) {
        try {
          const head = await readSessionHead(s.sessionFile);
          if (head && head.header.cwd) sessionDirOut = head.header.cwd;
        } catch {}
      }
      rt.cwd = sessionDirOut;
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
        cwd: sessionDirOut,
        home: homedir(),
        instance,
        theme: getTheme(),
        dead: gone(rt),
        queue: rt.lastQueue,
        contextUsage,
        state: stateForClient(rt),
        messages: kept,
        omitted,
      });
      events = rt.replay.slice().sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
      if (events.length) client.send({ type: "replay", events });
    } catch (e) {
      client.send({
        type: "hello",
        cwd: rt.cwd,
        home: homedir(),
        instance,
        theme: getTheme(),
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
          res.write(`data: ${JSON.stringify(stampEvent(payload))}\n\n`);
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
      `data: ${JSON.stringify(
        stampEvent({
          type: "hello",
          cwd: "",
          home: homedir(),
          instance,
          theme: getTheme(),
          dead: true,
          missing: true,
          error: "session not found",
          state: {},
          messages: [],
        }),
      )}\n\n`,
    );
    res.end();
  }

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

  async function handleSessions(req, res) {
    try {
      return json(res, 200, { ok: true, sessions: await store.list() });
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
    if (!store.isSessionPath(file)) return json(res, 400, { ok: false, error: "invalid session path" });
    try {
      const head = await readSessionHead(file);
      if (!head) return json(res, 400, { ok: false, error: "not a session file" });
      const openOnFile = () =>
        [...runtimes.values()].filter(
          (rt) => (rt.file && path.resolve(rt.file) === path.resolve(file)) || rt.id === head.header.id,
        );
      const waiting = [];
      for (const rt of openOnFile()) {
        if (rt.state !== "closing") return json(res, 409, { ok: false, error: "cannot delete an open session" });
        // A closing runtime may still be writing its last entries. Delete only
        // after pi is really gone, so the file cannot come back to life.
        rt.closeReason = "deleted";
        waiting.push(rt.exited);
      }
      await Promise.all(waiting);
      // A new request may have opened the session while we waited on a closing
      // runtime: re-check before unlinking.
      if (opening.has(head.header.id) || openOnFile().some((rt) => rt.state !== "closing")) {
        return json(res, 409, { ok: false, error: "cannot delete an open session" });
      }
      await unlink(file);
      store.removeByPath(file);
      return json(res, 200, { ok: true, deleted: file });
    } catch (e) {
      return json(res, 500, { ok: false, error: String(e.message || e) });
    }
  }

  function stats() {
    let live = 0;
    let clients = 0;
    for (const rt of runtimes.values()) {
      if (rt.state === "live") live += 1;
      clients += rt.clients.size;
    }
    return { live, pooled: runtimes.size, clients, opening: opening.size };
  }

  function allRuntimes() {
    return [...new Set([...runtimes.values(), ...pendingRuntimes])];
  }

  async function disposeAll({ hold = true, reason = "shutdown" } = {}) {
    disposing = true;
    const all = allRuntimes();
    for (const rt of all) disposeRuntime(rt, { hold, reason });
    await Promise.all(all.map((rt) => rt.exited));
  }

  // Timers: SSE pings keep idle phone connections from being reaped by
  // proxies; idle close releases pi children when no viewer is attached.
  const pingTimer = setInterval(() => {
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
  }, 20000);
  pingTimer.unref?.();

  const idleTimer = setInterval(() => {
    if (!sessionIdle) return;
    const now = Date.now();
    for (const [id, rt] of runtimes) {
      if (rt.state !== "live" || rt.streaming || rt.compacting || rt.clients.size) continue;
      if (now - rt.lastUsed < sessionIdle * 1000) continue;
      // Keep it in the pool until `exited` settles; a URL opened in that window
      // waits for the old pi instead of starting a second writer.
      (log.log || console.log)(`pib: closing idle session ${id}`);
      rt.closeReason = "idle";
      disposeRuntime(rt);
    }
  }, 5000);
  idleTimer.unref?.();

  function stopTimers() {
    clearInterval(pingTimer);
    clearInterval(idleTimer);
  }

  return {
    getRuntime,
    mintRuntime,
    handleSessions,
    handleMint,
    handleDeleteSession,
    handleSessionRoute,
    handleCommand,
    handleSend,
    handleStop,
    stats,
    disposeAll,
    stopTimers,
    broadcastAll,
    sessionIdPattern: SESSION_ID,
    sessionMethods: SESSION_METHODS,
    isSessionMethod: (sub, method) => SESSION_METHODS[sub] === method,
    missingSession,
    forceKill() {
      for (const rt of allRuntimes()) rt.pi?.kill?.("SIGKILL");
    },
  };
}
