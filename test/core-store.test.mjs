import test from "node:test";
import assert from "node:assert/strict";
import {
  blocksFrom,
  cleanOutput,
  collectResults,
  esc,
  fromPiMessages,
  imagesHtml,
  imagesOf,
  oneLine,
  outText,
  stripTruncationFooter,
  textOf,
} from "../public/core.js";
import {
  connectionNote,
  createStore,
  hold,
  isHold,
  reduceSessionState,
  sessionNotes,
  viewHold,
} from "../public/store.js";

test("text/image helpers handle strings, arrays and escaping", () => {
  assert.equal(esc('<a "x">&\''), "&lt;a &quot;x&quot;&gt;&amp;&#39;");
  assert.equal(textOf("hi"), "hi");
  assert.equal(textOf([{ type: "text", text: "a" }, { type: "image", data: "x" }, { type: "text", text: "b" }]), "a\n\nb");
  assert.equal(textOf(null), "");
  assert.deepEqual(imagesOf([{ type: "image", data: "AAA", mimeType: "image/png" }, { type: "image", data: 1, mimeType: "image/png" }]), [
    "data:image/png;base64,AAA",
  ]);
  assert.equal(imagesHtml(["data:image/png;base64,AAA"]), '<img class="msg-img" src="data:image/png;base64,AAA" alt="" loading="lazy">');
  assert.equal(imagesHtml([]), "");
});

test("output cleanup strips ANSI and truncation footer", () => {
  assert.equal(outText("\u001b[31mred\u001b[0m\r\n"), "red");
  const details = { truncation: { truncated: true }, fullOutputPath: "/tmp/full.txt" };
  const text = "body\n\n[Output truncated; full output saved to /tmp/full.txt]";
  assert.equal(stripTruncationFooter(text, details), "body");
  assert.equal(stripTruncationFooter(text, null), text);
  assert.equal(cleanOutput("foo\n\n", null), "foo");
  assert.equal(cleanOutput("", details), "");
  assert.equal(oneLine(" a\n  b\tc "), "a b c");
});

test("blocksFrom and fromPiMessages project pi messages deterministically", () => {
  const results = new Map([["call-1", { output: "ok", images: [], details: { d: 1 }, isError: false }]]);
  const blocks = blocksFrom(
    [
      { type: "text", text: "hello" },
      { type: "thinking", thinking: "hmm" },
      { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } },
    ],
    results,
  );
  assert.deepEqual(blocks[0], { kind: "text", text: "hello" });
  assert.deepEqual(blocks[1], { kind: "thinking", text: "hmm" });
  assert.equal(blocks[2].kind, "tool");
  assert.equal(blocks[2].output, "ok");
  assert.equal(blocks[2].name, "bash");

  const messages = [
    { role: "user", content: [{ type: "text", text: "do it" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: {} }] },
    { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "done" }], isError: true },
    { role: "assistant", content: [{ type: "text", text: "finished" }], stopReason: "end" },
    { role: "custom", customType: "note", display: true, content: "custom" },
    { role: "custom", customType: "hidden", display: false, content: "nope" },
  ];
  const out = fromPiMessages(messages);
  assert.deepEqual(
    out.map((m) => m.role),
    ["user", "assistant", "assistant", "custom"],
  );
  assert.equal(out[0].text, "do it");
  assert.equal(out[1].blocks[0].output, "done");
  assert.equal(out[1].blocks[0].isError, true);
  assert.equal(out[2].blocks[0].text, "finished");
  assert.equal(out[3].label, "note");
  const collected = collectResults([{ role: "assistant", blocks: out[1].blocks }]);
  assert.equal(collected.get("call-1").output, "done");
});

test("holds model four states and viewHold never collapses failure to empty", () => {
  assert.equal(isHold(hold.loading()), true);
  assert.equal(isHold({}), false);
  const views = {
    loading: () => "loading",
    unavailable: (h) => `unavailable:${h.why}`,
    failed: (h) => `failed:${h.error}`,
    ready: (h) => h.data,
  };
  assert.equal(viewHold(hold.loading(), views), "loading");
  assert.equal(viewHold(hold.unavailable("gone"), views), "unavailable:gone");
  assert.equal(viewHold(hold.failed("boom"), views), "failed:boom");
  assert.equal(viewHold(hold.ready("ok"), views), "ok");
  assert.equal(viewHold(hold.ready("ok"), {}), null);
});

test("store notifies subscribers and supports functional updates", () => {
  const store = createStore({ n: 1, connection: hold.loading() });
  const seen = [];
  const off = store.subscribe((s) => seen.push(s.n));
  store.set({ n: 2 });
  store.set((s) => ({ n: s.n + 1 }));
  off();
  store.set({ n: 9 });
  assert.equal(store.get().n, 9);
  assert.deepEqual(seen, [2, 3]);
});

test("session state reducer and notes preserve retry/dead semantics", () => {
  let state = reduceSessionState({}, { busy: true, retrying: null });
  assert.equal(state.busy, true);
  state = reduceSessionState(state, { retrying: { attempt: 1, maxAttempts: 3, delayMs: 2000, error: "x" } });
  assert.deepEqual(sessionNotes(state).map((n) => n.key), ["retry"]);
  assert.match(sessionNotes(state)[0].text, /retry 1\/3 in 2s — x/);
  state = reduceSessionState(state, { retrying: null, dead: { kind: "exited", code: 1 } });
  assert.equal(state.retrying, null);
  assert.deepEqual(sessionNotes(state).map((n) => n.key), ["dead"]);
  assert.match(sessionNotes(state)[0].text, /pi exited \(code 1\)/);
  assert.match(sessionNotes({ dead: { kind: "spawn_error", error: "no pi" } })[0].text, /could not start — no pi/);
  assert.equal(sessionNotes({})[0], undefined);
});

test("connectionNote maps hold states into a note or null", () => {
  assert.equal(connectionNote(hold.loading()), null);
  assert.equal(connectionNote(hold.ready({})), null);
  assert.deepEqual(connectionNote(hold.failed("offline")), { key: "connection", tone: "err", text: "offline" });
  assert.deepEqual(connectionNote(hold.unavailable("why")), { key: "connection", tone: "err", text: "why" });
});
