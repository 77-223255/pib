// Durable session files stay the source of truth; the SQLite index is a
// disposable cache of session heads for fast lists and lookups. It can be
// deleted at any time and is rebuilt from the JSONL files.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { open, readFile, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const INDEX_VERSION = 2;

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
      indexed_bytes INTEGER NOT NULL DEFAULT 0,
      file_dev TEXT NOT NULL DEFAULT '',
      file_ino TEXT NOT NULL DEFAULT '',
      tail_hash TEXT NOT NULL DEFAULT '',
      indexed_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_modified ON sessions(modified DESC, id);
    CREATE VIRTUAL TABLE IF NOT EXISTS messages USING fts5(
      session_id UNINDEXED,
      path UNINDEXED,
      role UNINDEXED,
      text,
      tokenize='trigram'
    );
  `);
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && (b.type === "text" || b.type === "input_text" || b.type === "output_text"))
    .map((b) => b.text || "")
    .join("\n");
}

function indexableMessage(rec) {
  if (!rec || rec.type !== "message" || !rec.message) return null;
  const role = String(rec.message.role || "");
  if (role !== "user" && role !== "assistant" && role !== "custom") return null;
  if (role === "custom" && rec.message.display === false) return null;
  const text = contentText(rec.message.content).replace(/\s+/g, " ").trim();
  if (!text) return null;
  return { role, text: text.slice(0, 20000) };
}

function parseMessageLines(text, { tolerant = true } = {}) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      if (tolerant) continue;
      throw new Error("invalid JSONL line");
    }
    const msg = indexableMessage(rec);
    if (msg) rows.push(msg);
  }
  return rows;
}

function escapeLike(text) {
  return String(text).replace(/[\\%_]/g, (c) => "\\" + c);
}

function excerpt(text, query, radius = 70) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const q = String(query || "").trim();
  const at = q ? clean.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (at < 0) return clean.length > radius * 2 ? clean.slice(0, radius * 2) + "…" : clean;
  const start = Math.max(0, at - radius);
  const end = Math.min(clean.length, at + q.length + radius);
  return (start > 0 ? "…" : "") + clean.slice(start, end) + (end < clean.length ? "…" : "");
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
    byPath: db.prepare("SELECT id, path, cwd, title, modified, size, indexed_bytes, file_dev, file_ino, tail_hash FROM sessions WHERE path = ?"),
    byId: db.prepare("SELECT id, path, cwd, title, modified, size, indexed_bytes, file_dev, file_ino, tail_hash FROM sessions WHERE id = ?"),
    deletePath: db.prepare("DELETE FROM sessions WHERE path = ?"),
    deleteId: db.prepare("DELETE FROM sessions WHERE id = ?"),
    deleteMessagesPath: db.prepare("DELETE FROM messages WHERE path = ?"),
    deleteMessagesId: db.prepare("DELETE FROM messages WHERE session_id = ?"),
    insertMessage: db.prepare("INSERT INTO messages (session_id, path, role, text) VALUES (?, ?, ?, ?)"),
    upsert: db.prepare(
      `INSERT INTO sessions (id, path, cwd, title, modified, size, indexed_bytes, file_dev, file_ino, tail_hash, indexed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         path = excluded.path, cwd = excluded.cwd, title = excluded.title,
         modified = excluded.modified, size = excluded.size,
         indexed_bytes = excluded.indexed_bytes, file_dev = excluded.file_dev,
         file_ino = excluded.file_ino, tail_hash = excluded.tail_hash,
         indexed_at = excluded.indexed_at`,
    ),
    list: db.prepare("SELECT id, path, cwd, title, modified FROM sessions ORDER BY modified DESC, id ASC LIMIT ?"),
    count: db.prepare("SELECT count(*) AS n FROM sessions"),
    countMessages: db.prepare("SELECT count(*) AS n FROM messages"),
    allPaths: db.prepare("SELECT path FROM sessions"),
    deleteAll: db.prepare("DELETE FROM sessions"),
    deleteAllMessages: db.prepare("DELETE FROM messages"),
  };

  // Read only the new complete JSONL lines since `indexed_bytes`, or all of
  // the file when it was truncated/replaced or the previous indexed tail no
  // longer matches (same-inode rewrites). Returns the message rows, the new
  // indexed byte offset and the hash of the last <=4 KiB of indexed bytes.
  async function collectMessages(file, st, existing, id, dev, ino) {
    const tailLimit = 4096;
    const hashTail = (buf, end) => {
      const start = Math.max(0, end - tailLimit);
      return end > 0 ? createHash("sha1").update(buf.subarray(start, end)).digest("base64url") : "";
    };
    const fullCollect = async () => {
      const buf = await readFile(file);
      const lastNl = buf.lastIndexOf(0x0a);
      const completeLen = lastNl >= 0 ? lastNl + 1 : 0;
      const complete = completeLen > 0 ? buf.subarray(0, completeLen).toString("utf8") : "";
      const rows = parseMessageLines(complete, { tolerant: true });
      return {
        rows,
        indexedBytes: completeLen,
        reset: true,
        tailHash: completeLen > 0 ? hashTail(buf, completeLen) : "",
      };
    };
    const full =
      !existing ||
      existing.id !== id ||
      existing.file_dev !== dev ||
      existing.file_ino !== ino ||
      st.size < existing.indexed_bytes ||
      (st.size === existing.indexed_bytes && existing.modified !== st.mtimeMs) ||
      existing.indexed_bytes === 0;
    if (full) return await fullCollect();

    const fh = await open(file, "r");
    try {
      const prevLen = Math.min(tailLimit, existing.indexed_bytes);
      const prevTail = Buffer.alloc(prevLen);
      if (prevLen > 0) {
        const { bytesRead } = await fh.read(prevTail, 0, prevLen, existing.indexed_bytes - prevLen);
        if (bytesRead !== prevLen) return await fullCollect();
      }
      // A same-inode rewrite can grow the file and still leave stale bytes
      // before the old offset: compare the tail fingerprint before appending.
      const prevHash = prevLen > 0 ? createHash("sha1").update(prevTail).digest("base64url") : "";
      if (prevHash !== (existing.tail_hash || "")) return await fullCollect();
      const len = st.size - existing.indexed_bytes;
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, existing.indexed_bytes);
      const chunk = buf.subarray(0, bytesRead);
      const lastNl = chunk.lastIndexOf(0x0a);
      if (lastNl < 0) {
        // A partial line arrived: leave indexed_bytes alone; next sync reads
        // it once complete.
        return { rows: [], indexedBytes: existing.indexed_bytes, reset: false, tailHash: existing.tail_hash || "" };
      }
      const complete = chunk.subarray(0, lastNl + 1).toString("utf8");
      let rows;
      try {
        rows = parseMessageLines(complete, { tolerant: false });
      } catch {
        return await fullCollect();
      }
      const combined = Buffer.concat([prevTail, chunk.subarray(0, lastNl + 1)]);
      return {
        rows,
        indexedBytes: existing.indexed_bytes + lastNl + 1,
        reset: false,
        tailHash: hashTail(combined, combined.length),
      };
    } finally {
      await fh.close();
    }
  }

  function staleError() {
    const err = new Error("session index changed concurrently");
    err.stale = true;
    return err;
  }

  function applyChanged(changed, rebuildAll) {
    const entries = changed.filter((entry) => !entry.remove);
    const newIds = new Set(entries.map((entry) => entry.row.id));
    if (rebuildAll) {
      stmt.deleteAllMessages.run();
      stmt.deleteAll.run();
    } else {
      // Removal pass first: vanished or unparseable paths leave both tables.
      for (const entry of changed) {
        if (!entry.remove) continue;
        stmt.deleteMessagesPath.run(entry.remove);
        stmt.deletePath.run(entry.remove);
      }
      // Clear message rows for entries that start from scratch, and stale ids
      // that no entry in this batch reuses (id/path swaps must not wipe the
      // rows another entry is about to insert).
      for (const entry of entries) {
        if (entry.resetMessages) stmt.deleteMessagesPath.run(entry.row.path);
        if (entry.oldId && entry.oldId !== entry.row.id && !newIds.has(entry.oldId)) {
          stmt.deleteMessagesId.run(entry.oldId);
        }
      }
      // Clear session rows for every target path/id before inserting, so
      // UNIQUE constraints hold across swaps in either order.
      for (const entry of entries) {
        stmt.deletePath.run(entry.row.path);
        stmt.deleteId.run(entry.row.id);
      }
    }
    for (const entry of entries) {
      const { row, messages = [] } = entry;
      stmt.upsert.run(
        row.id,
        row.path,
        row.cwd,
        row.title,
        row.modified,
        row.size,
        row.indexed_bytes ?? 0,
        row.file_dev ?? "",
        row.file_ino ?? "",
        row.tail_hash ?? "",
        row.indexed_at,
      );
      for (const msg of messages) stmt.insertMessage.run(row.id, row.path, msg.role, msg.text);
    }
  }

  async function syncNow(forceRebuild = false) {
    const files = await sessionFilesIn(root);
    const seen = new Set(files);
    const changed = [];
    for (const file of files) {
      let stBig;
      try {
        stBig = await stat(file, { bigint: true });
        if (!stBig.isFile()) continue;
      } catch {
        seen.delete(file);
        continue;
      }
      const modified = Number(stBig.mtimeNs) / 1e6;
      const size = Number(stBig.size);
      const dev = String(stBig.dev);
      const ino = String(stBig.ino);
      const existing = forceRebuild ? null : stmt.byPath.get(file);
      // If the tail isn't flushed yet (size equal, mtime equal), skip. A size
      // increase with no complete newline is handled by collectMessages.
      if (
        existing &&
        existing.modified === modified &&
        existing.size === size &&
        existing.file_dev === dev &&
        existing.file_ino === ino
      ) {
        continue;
      }
      let head = null;
      try {
        head = await readSessionHead(file);
      } catch {}
      const id = head && head.header ? String(head.header.id || "") : "";
      if (!id) {
        // A changed file that no longer parses or has no session id must leave
        // the index instead of lingering with stale metadata.
        if (existing) {
          changed.push({
            remove: file,
            basedOn: {
              id: existing.id,
              indexed_bytes: existing.indexed_bytes,
              size: existing.size,
              modified: existing.modified,
              file_dev: existing.file_dev,
              file_ino: existing.file_ino,
            },
          });
        }
        continue;
      }
      let idx;
      try {
        idx = await collectMessages(file, { size, mtimeMs: modified }, existing, id, dev, ino);
      } catch {
        // A transient read error must not wipe existing rows or advance the
        // index offset; skip this file and retry on the next sync.
        continue;
      }
      changed.push({
        row: {
          id,
          path: file,
          cwd: String(head.header.cwd || ""),
          title: String(head.title || "").replace(/\s+/g, " ").trim().slice(0, 500),
          modified,
          size,
          indexed_bytes: idx.indexedBytes,
          file_dev: dev,
          file_ino: ino,
          tail_hash: idx.tailHash || "",
          indexed_at: Date.now(),
        },
        messages: idx.rows,
        resetMessages: idx.reset,
        oldId: existing && existing.id !== id ? existing.id : null,
        basedOn: existing
          ? {
              id: existing.id,
              indexed_bytes: existing.indexed_bytes,
              size: existing.size,
              modified: existing.modified,
              file_dev: existing.file_dev,
              file_ino: existing.file_ino,
              tail_hash: existing.tail_hash || "",
            }
          : null,
      });
    }
    if (!forceRebuild) {
      // A changed file that no longer parses should leave the index, not linger.
      for (const row of stmt.allPaths.all()) {
        if (seen.has(row.path)) continue;
        const cur = stmt.byPath.get(row.path);
        changed.push({
          remove: row.path,
          basedOn: cur
            ? {
                id: cur.id,
                indexed_bytes: cur.indexed_bytes,
                size: cur.size,
                modified: cur.modified,
                file_dev: cur.file_dev,
                file_ino: cur.file_ino,
              }
            : null,
        });
      }
    }
    if (!changed.length && !forceRebuild) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!forceRebuild) {
        // Re-validate assumptions inside the write lock: another store/process
        // may have indexed the same tail between our read and this transaction.
        for (const entry of changed) {
          const pathKey = entry.remove || entry.row.path;
          const cur = stmt.byPath.get(pathKey);
          const b = entry.basedOn;
          if (entry.remove) {
            if (!cur) continue; // already gone; deletion is idempotent
            if (!b) continue;
            if (
              cur.id !== b.id ||
              cur.indexed_bytes !== b.indexed_bytes ||
              cur.size !== b.size ||
              cur.modified !== b.modified ||
              cur.file_dev !== b.file_dev ||
              cur.file_ino !== b.file_ino
            ) {
              throw staleError();
            }
            continue;
          }
          if (!b) {
            if (cur) throw staleError();
          } else if (
            !cur ||
            cur.id !== b.id ||
            cur.indexed_bytes !== b.indexed_bytes ||
            cur.size !== b.size ||
            cur.modified !== b.modified ||
            cur.file_dev !== b.file_dev ||
            cur.file_ino !== b.file_ino ||
            (cur.tail_hash || "") !== (b.tail_hash || "")
          ) {
            throw staleError();
          }
        }
      }
      applyChanged(changed, forceRebuild);
      db.exec("COMMIT");
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw err;
    }
  }

  // Serialize syncs (including forced rebuilds) on one queue so a rebuild
  // cannot resolve with an older in-flight normal sync's result.
  let syncChain = Promise.resolve();
  function sync(forceRebuild = false) {
    if (closed) return Promise.resolve();
    const run = syncChain.catch(() => {}).then(async () => {
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          await syncNow(forceRebuild);
          return;
        } catch (err) {
          if (!err.stale || attempt === 3) throw err;
        }
      }
    });
    syncChain = run.catch(() => {});
    return run;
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
        stmt.deleteMessagesPath.run(row.path);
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

  async function syncFile() {
    // Serialized with the full sync pass; a single-file shortcut would race
    // other stores on the derived index.
    await sync();
  }

  function removeByPath(file) {
    stmt.deleteMessagesPath.run(file);
    stmt.deletePath.run(file);
  }

  function removeById(id) {
    stmt.deleteMessagesId.run(id);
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
    await sync(true);
    return stats();
  }

  async function search(query, { limit = 30 } = {}) {
    await sync();
    const q = String(query || "").trim().replace(/\s+/g, " ");
    if (!q) return [];
    const lim = Math.max(1, Math.min(100, Number(limit) || 30));
    const like = `%${escapeLike(q)}%`;
    const useFts = [...q].length >= 3;
    let sessionIds = [];
    let ftsPhrase = "";
    if (useFts) {
      ftsPhrase = '"' + q.replaceAll('"', '""') + '"';
      try {
        sessionIds = db
          .prepare(
            "SELECT m.session_id AS id, MIN(m.rank) AS best FROM messages m WHERE messages MATCH ? GROUP BY m.session_id ORDER BY best LIMIT ?",
          )
          .all(ftsPhrase, lim)
          .map((r) => r.id);
      } catch {
        sessionIds = [];
      }
    }
    if (!sessionIds.length) {
      sessionIds = db
        .prepare(
          `SELECT m.session_id AS id, MAX(s.modified) AS modified
           FROM messages m JOIN sessions s ON s.id = m.session_id
           WHERE m.text LIKE ? ESCAPE '\\' GROUP BY m.session_id
           ORDER BY modified DESC LIMIT ?`,
        )
        .all(like, lim)
        .map((r) => r.id);
    }
    const results = [];
    const matchesStmtFts = useFts
      ? db.prepare("SELECT role, text FROM messages WHERE session_id = ? AND messages MATCH ? LIMIT 3")
      : null;
    const matchesStmtLike = db.prepare("SELECT role, text FROM messages WHERE session_id = ? AND text LIKE ? ESCAPE '\\' LIMIT 3");
    for (const id of sessionIds) {
      const session = stmt.byId.get(id);
      if (!session) continue;
      let rows = [];
      if (matchesStmtFts) {
        try {
          rows = matchesStmtFts.all(id, ftsPhrase);
        } catch {
          rows = [];
        }
      }
      if (!rows.length) rows = matchesStmtLike.all(id, like);
      if (!rows.length) continue;
      results.push({
        id: session.id,
        path: session.path,
        cwd: session.cwd,
        title: formatSessionTitle(session.title),
        modified: session.modified,
        matches: rows.slice(0, 3).map((row) => ({ role: row.role, snippet: excerpt(row.text, q) })),
      });
    }
    return results;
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
      messages: Number(stmt.countMessages.get()?.n || 0),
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

  return { list, findById, sync, syncFile, removeByPath, removeById, isSessionPath, rebuild, search, stats, close };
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
