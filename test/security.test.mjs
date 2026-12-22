import test from "node:test";
import assert from "node:assert/strict";
import { createSecurity } from "../src/security.mjs";

const req = (headers) => ({ headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) });

test("host allowlist admits loopback, ts.net and configured hosts", () => {
  const sec = createSecurity({ allowedHosts: ["Dev.example.com", "box.test:8443"] });
  assert.equal(sec.hostAllowed(req({ host: "127.0.0.1:4780" })), true);
  assert.equal(sec.hostAllowed(req({ host: "localhost" })), true);
  assert.equal(sec.hostAllowed(req({ host: "omarchy.tailnet.ts.net" })), true);
  assert.equal(sec.hostAllowed(req({ host: "dev.example.com" })), true);
  assert.equal(sec.hostAllowed(req({ host: "box.test:8443" })), true);
  assert.equal(sec.hostAllowed(req({ host: "evil.example.com" })), false);
  assert.equal(sec.hostAllowed(req({})), false);
});

test("sameOrigin accepts same host and configured proxy host, rejects others", () => {
  const sec = createSecurity({ allowedHosts: ["proxy.test"] });
  assert.equal(sec.sameOrigin(req({})), true);
  assert.equal(sec.sameOrigin(req({ origin: "http://127.0.0.1:4780", host: "127.0.0.1:4780" })), true);
  assert.equal(sec.sameOrigin(req({ origin: "https://proxy.test", host: "127.0.0.1:4780" })), true);
  assert.equal(sec.sameOrigin(req({ origin: "https://proxy.test", "x-forwarded-host": "proxy.test", host: "127.0.0.1:4780" })), true);
  assert.equal(sec.sameOrigin(req({ origin: "https://evil.test", host: "127.0.0.1:4780" })), false);
  assert.equal(sec.sameOrigin(req({ origin: "not a url" })), false);
});

test("cross-site fetch metadata is detected", () => {
  const sec = createSecurity();
  assert.equal(sec.isCrossSite(req({ "sec-fetch-site": "cross-site" })), true);
  assert.equal(sec.isCrossSite(req({ "sec-fetch-site": "same-origin" })), false);
  assert.equal(sec.isCrossSite(req({})), false);
});
