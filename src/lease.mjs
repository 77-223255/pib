// Server lease file shared by `pib`, the supervisor and the server.
// The server owns the lease; the CLI and supervisor read it.

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export function pathsFor(env = process.env) {
  const cacheDir = path.join(env.XDG_CACHE_HOME || path.join(env.HOME || homedir(), ".cache"), "pib");
  return {
    cacheDir,
    leaseFile: path.join(cacheDir, "server.json"),
    lockDir: path.join(cacheDir, "lock"),
    lockTouch: path.join(cacheDir, "lock", "touch"),
    logFile: path.join(cacheDir, "pib.log"),
    indexFile: path.join(cacheDir, "index.sqlite"),
  };
}

export function readLease(leaseFile) {
  try {
    return JSON.parse(readFileSync(leaseFile, "utf8"));
  } catch {
    return null;
  }
}

export function writeLease(leaseFile, lease) {
  try {
    mkdirSync(path.dirname(leaseFile), { recursive: true });
    const tmp = leaseFile + ".tmp";
    writeFileSync(tmp, JSON.stringify(lease));
    renameSync(tmp, leaseFile);
  } catch {}
}

export function clearLease(leaseFile, instance) {
  try {
    const lease = readLease(leaseFile);
    if (lease && lease.instance === instance) unlinkSync(leaseFile);
  } catch {}
}
