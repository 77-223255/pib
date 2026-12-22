import test from "node:test";
import assert from "node:assert/strict";
import { createStallWatch } from "../src/observability.mjs";

function fakeMonitor(values) {
  let i = 0;
  return {
    enable() {},
    disable() {},
    reset() {},
    get max() {
      return (values[i++] ?? 0) * 1e6;
    },
    percentile() {
      return 10 * 1e6;
    },
  };
}

test("stall watch logs only when lag reaches the threshold", () => {
  const logs = [];
  let t = 1000;
  let tick;
  const watch = createStallWatch({
    thresholdMs: 500,
    log: (line) => logs.push(line),
    monitor: fakeMonitor([100, 600, 200]),
    now: () => (t += 10),
  });
  watch.start();
  // Drive check directly through returned handle; timers are unref'd.
  watch.check();
  watch.check();
  watch.check();
  watch.stop();
  assert.equal(logs.length, 1);
  assert.match(logs[0], /event loop stalled 600ms/);
  const stats = watch.stats();
  assert.equal(stats.stalls, 1);
  assert.equal(stats.maxMs, 600);
  assert.equal(stats.thresholdMs, 500);
  assert.equal(typeof stats.lastStallAt, "number");
});
