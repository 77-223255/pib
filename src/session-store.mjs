// Durable session files stay the source of truth; the SQLite index is a
// disposable cache of session heads for fast lists and lookups. It can be
// deleted at any time and is rebuilt from the JSONL files.

import { existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const INDEX_VERSION = 1;

export async function sessionFilesIn(sessionDir) {
  const out = [];
  let entries;
  try {
    entries = await readdir(sessionDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      out.push(path.join(sessionDir, entry.name));
      continue;
    }
    if (!entry.isDirectory()) continue;
    const dir = path.join(sessionDir, entry.name);
    let files;
    try {
      files = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of files) if (name.endsWith(".jsonl")) out.push(path.join(dir, name));
  }
  return out;
}

function sessionText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text")
    .map((b) => b.text || "")
    .join(" ");
}

export async function readSessionHead(file) {
  const fh = await open(file, "r");
  try {
    const size = Math.min((await fh.stat()).size, 64 * 1024);
    const buf = Buffer.alloc(size);
    const { bytesRead } = await fh.read(buf, 0, size, 0);
    let header = null;
    let title = "";
    for (const line of buf.subarray(0, bytesRead).toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        if (header) break;
        continue;
      }
      if (!header) {
        if (rec.type !== "session") return null;
        header = rec;
        continue;
      }
      if (rec.type === "message" && rec.message && rec.message.role === "user") {
        title = sessionText(rec.message.content);
        if (title.trim()) break;
      }
    }
    return header ? { header, title } : null;
  } finally {
    await fh.close();
  }
}

export function formatSessionTitle(title) {
  const clean = String(title || "").replace(/\s+/g, " ").trim();
  if (!clean) return "(empty)";
  return clean.length > 120 ? clean.slice(0, 120) + "…" : clean;
}

function unlinkQuiet(file) {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    try {
      unlinkSync(file + suffix);
    } catch {}
  }
}

function initSchema(db) {
  db.exec(`
    PRAGMA user_version = ${INDEX_VERSION};
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      cwd TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      modified REAL NOT NULL DEFAULT 0,
      size INTEGER NOT NULL DEFAULT 0,
      indexed_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_modified ON sessions(modified DESC, id);
  `);
}

function versionOf(db) {
  const row = db.prepare("PRAGMA user_version").get();
  return Number(row?.user_version ?? 0);
}

/**
 * @param {{sessionDir: string, dbPath: string, log?: (line: string) => void}} options
 */
export function createSessionStore({ sessionDir, dbPath, log = () => {} }) {
  const root = path.resolve(sessionDir);
  let fallback = false;
  let db;

  const openOpeningDb = () => {
    if (!dbPath || dbPath === ":memory:") {
      db = new DatabaseSync(":memory:");
      initSchema(db);
      return;
    }
    const memoryFallback = (reason) => {
      log(`pib: session index unavailable, using memory (${reason})`);
      fallback = true;
      try {
        db = new DatabaseSync(":memory:");
        initSchema(db);
      } catch (err) {
        // No SQLite at all: let construction fail; callers report it.
        throw err;
      }
    };
    const existedBefore = existsSync(dbPath);
    let openDb = null;
    try {
      mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
      openDb = new DatabaseSync(dbPath);
      openDb.exec("PRAGMA busy_timeout = 3000");
      const ver = versionOf(openDb);
      if (ver === INDEX_VERSION) {
        initSchema(openDb); // idempotent: ensures indexes exist
        db = openDb;
        return;
      }
      if (!existedBefore && ver === 0) {
        // A fresh cache database: initialize it in place.
        initSchema(openDb);
        db = openDb;
        return;
      }
      openDb.close();
      openDb = null;
      throw new Error(`index schema version ${ver} != ${INDEX_VERSION}`);
    } catch (err) {
      try {
        openDb?.close?.();
      } catch {}
      const msg = String(err.message || err);
      // Transient filesystem/lock errors must not delete another process's DB.
      if (/busy|locked|readonly|read-only|permission|EACCES|EROFS/i.test(msg)) {
        memoryFallback(msg);
        return;
      }
      log(`pib: rebuilding session index (${msg})`);
      unlinkQuiet(dbPath);
      try {
        const retry = new DatabaseSync(dbPath);
        retry.exec("PRAGMA busy_timeout = 3000");
        initSchema(retry);
        db = retry;
      } catch (err2) {
        memoryFallback(String(err2.message || err2));
      }
    }
  };
  openOpeningDb();

  let syncing = null;
  let closed = false;

  const stmt = {
    byPath: db.prepare("SELECT id, path, cwd, title, modified, size FROM sessions WHERE path = ?"),
    byId: db.prepare("SELECT id, path, cwd, title, modified, size FROM sessions WHERE id = ?"),
    deletePath: db.prepare("DELETE FROM sessions WHERE path = ?"),
    deleteId: db.prepare("DELETE FROM sessions WHERE id = ?"),
    upsert: db.prepare(
      `INSERT INTO sessions (id, path, cwd, title, modified, size, indexed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         path = excluded.path, cwd = excluded.cwd, title = excluded.title,
         modified = excluded.modified, size = excluded.size, indexed_at = excluded.indexed_at`,
    ),
    list: db.prepare("SELECT id, path, cwd, title, modified FROM sessions ORDER BY modified DESC, id ASC LIMIT ?"),
    count: db.prepare("SELECT count(*) AS n FROM sessions"),
    allPaths: db.prepare("SELECT path FROM sessions"),
    deleteAll: db.prepare("DELETE FROM sessions"),
  };

  function upsertRow(row) {
    // A path can change its id (a replaced file) and an id can move paths.
    // Clear the conflicting path/id rows first so UNIQUE constraints hold.
    stmt.deletePath.run(row.path);
    stmt.deleteId.run(row.id);
    stmt.upsert.run(row.id, row.path, row.cwd, row.title, row.modified, row.size, row.indexed_at);
  }

  async function syncNow() {
    const files = await sessionFilesIn(root);
    const seen = new Set(files);
    const changed = [];
    for (const file of files) {
      let st;
      try {
        st = await stat(file);
        if (!st.isFile()) continue;
      } catch {
        seen.delete(file);
        continue;
      }
      const modified = st.mtimeMs;
      const existing = stmt.byPath.get(file);
      if (existing && existing.modified === modified && existing.size === st.size) continue;
      let head = null;
      try {
        head = await readSessionHead(file);
      } catch {}
      const id = head && head.header ? String(head.header.id || "") : "";
      if (!id) {
        // A changed file that no longer parses or has no session id must leave
        // the index instead of lingering with stale metadata.
        if (existing) changed.push({ remove: file });
        continue;
      }
      changed.push({
        id,
        path: file,
        cwd: String(head.header.cwd || ""),
        title: String(head.title || "").replace(/\s+/g, " ").trim().slice(0, 500),
        modified,
        size: st.size,
        indexed_at: Date.now(),
      });
    }
    // A changed file that no longer parses should leave the index, not linger.
    for (const row of stmt.allPaths.all()) if (!seen.has(row.path)) changed.push({ remove: row.path });
    if (!changed.length) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of changed) {
        if (row.remove) stmt.deletePath.run(row.remove);
        else if (row.id) upsertRow(row);
      }
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  async function sync() {
    if (closed) return;
    if (syncing) return syncing;
    syncing = syncNow().finally(() => {
      syncing = null;
    });
    return syncing;
  }

  async function list({ limit = 200 } = {}) {
    await sync();
    const lim = Math.max(1, Math.min(1000, Number(limit) || 200));
    return stmt.list.all(lim).map((r) => ({
      id: r.id,
      path: r.path,
      cwd: r.cwd,
      modified: r.modified,
      title: formatSessionTitle(r.title),
    }));
  }

  async function findById(id) {
    const hit = async () => {
      const row = stmt.byId.get(id);
      if (!row || !existsSync(row.path)) return null;
      let head = null;
      try {
        head = await readSessionHead(row.path);
      } catch {}
      if (!head || String(head.header.id || "") !== id) {
        // The path now holds another session (or no longer parses): drop it so
        // getRuntime() never pairs this id with a different session file.
        stmt.deletePath.run(row.path);
        return null;
      }
      return row.path;
    };
    const first = await hit();
    if (first) return first;
    await sync();
    return await hit();
  }

  async function syncFile(file) {
    let st;
    try {
      st = await stat(file);
    } catch {
      stmt.deletePath.run(file);
      return;
    }
    let head = null;
    try {
      head = await readSessionHead(file);
    } catch {}
    const id = head && head.header ? String(head.header.id || "") : "";
    if (!id) {
      stmt.deletePath.run(file);
      return;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      upsertRow({
        id,
        path: file,
        cwd: String(head.header.cwd || ""),
        title: String(head.title || "").replace(/\s+/g, " ").trim().slice(0, 500),
        modified: st.mtimeMs,
        size: st.size,
        indexed_at: Date.now(),
      });
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  function removeByPath(file) {
    stmt.deletePath.run(file);
  }

  function removeById(id) {
    stmt.deleteId.run(id);
  }

  function isSessionPath(file) {
    try {
      const resolved = path.resolve(String(file || ""));
      return resolved.startsWith(root + path.sep) && resolved.endsWith(".jsonl");
    } catch {
      return false;
    }
  }

  async function rebuild() {
    stmt.deleteAll.run();
    await sync();
    return stats();
  }

  function stats() {
    let sizeBytes = 0;
    try {
      sizeBytes = statSync(dbPath).size;
    } catch {}
    return {
      path: fallback ? ":memory:" : dbPath,
      version: INDEX_VERSION,
      count: Number(stmt.count.get()?.n || 0),
      fallback,
      sizeBytes,
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    try {
      db.close();
    } catch {}
  }

  return { list, findById, sync, syncFile, removeByPath, removeById, isSessionPath, rebuild, stats, close };
}

/** Standalone rebuild used by `pib index rebuild`. Safe while a server runs:
 * it clears and repopulates rows through SQLite rather than unlinking the DB. */
export async function rebuildIndex({ sessionDir, dbPath }) {
  const store = createSessionStore({ sessionDir, dbPath, log: () => {} });
  try {
    return await store.rebuild();
  } finally {
    store.close();
  }
}

export function sessionDirOf(env = process.env) {
  return env.PI_CODING_AGENT_SESSION_DIR || path.join(env.HOME || homedir(), ".pi/agent/sessions");
}
