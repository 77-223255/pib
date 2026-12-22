import test from "node:test";
import assert from "node:assert/strict";
import { API_ROOT, PROTOCOL_VERSION, normalizeApiPath, normalizeHostList, stampEvent, validateServerEvent } from "../src/protocol.mjs";

test("API prefix normalization keeps v1 and legacy routes working", () => {
  assert.equal(normalizeApiPath("/api/v1/health"), "/api/health");
  assert.equal(normalizeApiPath("/api/v1/s/abc/events"), "/api/s/abc/events");
  assert.equal(normalizeApiPath("/api/v1"), "/api");
  assert.equal(normalizeApiPath("/api/health"), "/api/health");
  assert.equal(normalizeApiPath("/s/abc"), "/s/abc");
  assert.equal(API_ROOT, "/api/v1");
});

test("stampEvent adds the version without mutating the input", () => {
  const input = { type: "hello", messages: [] };
  const out = stampEvent(input);
  assert.equal(out.v, PROTOCOL_VERSION);
  assert.equal(input.v, undefined);
  assert.deepEqual(out.messages, []);
  assert.equal(stampEvent(out), out);
});

test("validateServerEvent enforces v1 envelopes and seq rules", () => {
  assert.equal(validateServerEvent({ v: 1, type: "hello", messages: [] }).ok, true);
  assert.equal(validateServerEvent({ v: 1, type: "state", state: {} }).ok, false, "missing seq");
  assert.equal(validateServerEvent({ v: 1, type: "state", state: {}, seq: 1 }).ok, true);
  assert.equal(validateServerEvent({ v: 2, type: "hello" }).ok, false);
  assert.equal(validateServerEvent({ type: "hello" }).ok, false);
  assert.equal(validateServerEvent({ type: "hello" }, { allowLegacy: true }).ok, true);
  assert.equal(
    validateServerEvent({
      v: 1,
      type: "replay",
      events: [{ v: 1, type: "message_start", seq: 2, message: { role: "assistant" } }],
    }).ok,
    true,
  );
  assert.equal(validateServerEvent({ v: 1, type: "replay", events: [{ type: "x" }] }).ok, false);
  assert.equal(validateServerEvent({ v: 1, type: "hello", messages: "nope" }).ok, false);
});

test("normalizeHostList trims, lowercases and dedupes", () => {
  assert.deepEqual(normalizeHostList(" A.test, b.test ,A.TEST,, "), ["a.test", "b.test"]);
  assert.deepEqual(normalizeHostList(["X.test", " x.test "]), ["x.test"]);
  assert.deepEqual(normalizeHostList(undefined), []);
});
