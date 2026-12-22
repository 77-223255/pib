// Small front-end store + hold helpers. Holds make the four page states
// explicit (loading | unavailable | failed | ready) instead of a handful of
// booleans; the store is the single place the connection/hello envelopes live.

export const PROTOCOL_VERSION = 1;

export const hold = {
  loading: () => ({ kind: "loading" }),
  unavailable: (why = "not available") => ({ kind: "unavailable", why: String(why) }),
  failed: (error) => ({ kind: "failed", error: String(error ?? "failed") }),
  ready: (data, can = undefined) => ({ kind: "ready", data, can }),
};

export function isHold(value) {
  return Boolean(value) && typeof value === "object" && typeof value.kind === "string" &&
    ["loading", "unavailable", "failed", "ready"].includes(value.kind);
}

/** Render one of the four hold states without collapsing failure into "empty". */
export function viewHold(value, views = {}) {
  const h = isHold(value) ? value : hold.ready(value);
  const fn = views[h.kind];
  return typeof fn === "function" ? fn(h) : null;
}

export function createStore(initial = {}) {
  let state = { ...initial };
  const listeners = new Set();
  return {
    get: () => state,
    set(patch) {
      const next = typeof patch === "function" ? patch(state) : patch;
      if (!next) return state;
      state = { ...state, ...next };
      for (const fn of [...listeners]) fn(state);
      return state;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

// Pure session state merge: the authoritative status fields the server sends
// (busy/dead/retrying/model/thinking...) merged over the previous snapshot.
export function reduceSessionState(state, patch) {
  if (!patch || typeof patch !== "object") return state || {};
  const next = { ...(state || {}), ...patch };
  if (patch.retrying === null) next.retrying = null;
  if (patch.dead === null) next.dead = null;
  return next;
}

// State-derived notes (dead child / auto retry), shared with tests.
export function sessionNotes(state) {
  const notes = [];
  const s = state || {};
  if (s.dead) {
    const d = s.dead;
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
  } else if (s.retrying) {
    const r = s.retrying;
    notes.push({
      key: "retry",
      text: `retry ${r.attempt ?? "?"}/${r.maxAttempts ?? "?"} in ${Math.round((r.delayMs || 0) / 1000)}s${r.error ? ` — ${r.error}` : ""}`,
    });
  }
  return notes;
}

export function connectionNote(connection) {
  return viewHold(connection || hold.loading(), {
    loading: () => null,
    ready: () => null,
    failed: (h) => ({ key: "connection", tone: "err", text: h.error }),
    unavailable: (h) => ({ key: "connection", tone: "err", text: h.why }),
  });
}
