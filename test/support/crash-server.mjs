// Test fixture: append one line per start to CRASH_LOG, then exit with
// CRASH_CODE (default 1). Used to verify supervisor restart backoff.
import { appendFileSync } from "node:fs";

const log = process.env.CRASH_LOG;
if (log) appendFileSync(log, `${process.pid}\n`);
const code = Number(process.env.CRASH_CODE ?? 1);
setTimeout(() => process.exit(code), Number(process.env.CRASH_DELAY_MS ?? 10));
