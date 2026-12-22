// Event-loop stall watch. A blocked server stops answering SSE and health
// checks; logging a stall when the loop recovers turns "the page froze" into a
// timestamped line beside whatever work blocked it.

import { monitorEventLoopDelay } from "node:perf_hooks";

export function createStallWatch({
  thresholdMs = 500,
  intervalMs = 5000,
  log = (line) => console.error(line),
  monitor = monitorEventLoopDelay({ resolution: 20 }),
  now = () => Date.now(),
} = {}) {
  let timer = null;
  let stalls = 0;
  let lastStallAt = null;
  let maxMs = 0;
  let lastCheckMs = 0;

  function check() {
    const delayMs = Math.max(0, Number(monitor.max) / 1e6);
    const p99Ms = Math.max(0, Number(monitor.percentile(99)) / 1e6);
    monitor.reset?.();
    if (Number.isFinite(delayMs)) maxMs = Math.max(maxMs, delayMs);
    lastCheckMs = delayMs;
    if (delayMs >= thresholdMs) {
      stalls += 1;
      lastStallAt = now();
      log(`pib: event loop stalled ${Math.round(delayMs)}ms (p99 ${Math.round(p99Ms)}ms)`);
    }
  }

  function start() {
    if (timer) return;
    monitor.enable?.();
    timer = setInterval(check, intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    monitor.disable?.();
  }

  function stats() {
    return {
      thresholdMs,
      stalls,
      lastStallAt,
      maxMs: Math.round(maxMs * 10) / 10,
      lastMs: Math.round(lastCheckMs * 10) / 10,
    };
  }

  return { start, stop, stats, check };
}
