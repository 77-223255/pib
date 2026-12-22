// Tiny HTTP response/body helpers shared by the routes and session pool.

export const BODY_LIMIT = 48 * 1024 * 1024;

export function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(data),
  });
  res.end(data);
}

export function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on("data", (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > BODY_LIMIT) {
        // Stop reading but keep the socket alive so the route can answer 400.
        tooLarge = true;
        chunks.length = 0;
        req.pause();
        reject(new Error("body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) return;
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

// Reads a JSON object body, or answers 400 itself and returns null.
export async function readJson(req, res) {
  try {
    const body = await readBody(req);
    return body && typeof body === "object" && !Array.isArray(body) ? body : {};
  } catch (e) {
    json(res, 400, { ok: false, error: String(e.message || e) });
    // Discard the rest of an oversized body instead of leaving the socket
    // half-read with bytes still queued.
    try {
      req.resume();
    } catch {}
    return null;
  }
}

export function parseUrl(raw, host = "127.0.0.1") {
  try {
    return new URL(raw || "/", `http://${host}`);
  } catch {
    return null;
  }
}
