// pib wire protocol v1.
//
// The browser and the server ship together, but a cached PWA page can outlive
// a server update. Every SSE payload carries a protocol version and the HTTP
// routes live under /api/v1. Legacy /api/* routes stay as aliases for one
// release so an old cached page keeps working during an upgrade.

export const PROTOCOL_VERSION = 1;
export const API_ROOT = "/api/v1";
export const LEGACY_API_ROOT = "/api";

/** Normalize `/api/v1/...` (and exact `/api/v1`) to the legacy route space. */
export function normalizeApiPath(pathname) {
  if (pathname === API_ROOT) return LEGACY_API_ROOT;
  if (pathname.startsWith(API_ROOT + "/")) return LEGACY_API_ROOT + pathname.slice(API_ROOT.length);
  return pathname;
}

/** Return a copy of `payload` carrying the protocol version (if not already set). */
export function stampEvent(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  if (payload.type === "replay" && Array.isArray(payload.events)) {
    return {
      ...payload,
      events: payload.events.map((event) => stampEvent(event)),
      v: PROTOCOL_VERSION,
    };
  }
  if (payload.v === PROTOCOL_VERSION) return payload;
  // Put the protocol version last: a pi record or payload that happens to
  // carry its own `v` field must not override the envelope's version.
  return { ...payload, v: PROTOCOL_VERSION };
}

/**
 * Validate a server SSE event envelope. Accepts legacy events without `v`
 * only when `allowLegacy` is true (the client uses that for cached servers).
 */
export function validateServerEvent(event, { allowLegacy = false } = {}) {
  if (!event || typeof event !== "object" || Array.isArray(event)) {
    return { ok: false, error: "event must be an object" };
  }
  if (event.v !== PROTOCOL_VERSION && !(allowLegacy && event.v === undefined)) {
    return { ok: false, error: `unsupported protocol version: ${String(event.v)}` };
  }
  if (typeof event.type !== "string" || event.type.length === 0) {
    return { ok: false, error: "event.type must be a non-empty string" };
  }
  const exempt = event.type === "hello" || event.type === "replay";
  const legacy = allowLegacy && event.v === undefined;
  if (!exempt && !legacy && (!Number.isInteger(event.seq) || event.seq < 1)) {
    return { ok: false, error: `${event.type} requires a positive integer seq` };
  }
  if (event.type === "replay") {
    const events = event.events;
    if (!Array.isArray(events)) return { ok: false, error: "replay.events must be an array" };
    for (const inner of events) {
      const check = validateServerEvent(inner, { allowLegacy });
      if (!check.ok) return { ok: false, error: `replay: ${check.error}` };
    }
  }
  if (event.type === "hello") {
    if (event.messages !== undefined && !Array.isArray(event.messages)) {
      return { ok: false, error: "hello.messages must be an array" };
    }
  }
  return { ok: true };
}

/** Normalize a list of allowed host names from config/env (strings are comma-separated). */
export function normalizeHostList(value) {
  const list = Array.isArray(value) ? value : String(value || "").split(",");
  return [...new Set(list.map((h) => String(h || "").trim().toLowerCase()).filter(Boolean))];
}
