// HTTPS redirect, root redirect, header handling, cache bypass, upstream failures and safe body handling
// (size limit, charsets, partial content).
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, respondWith, request, ORIGIN, PROXY, silenceLogs } from "./helpers.js";

silenceLogs();

const html = { "content-type": "text/html" };
const rewriting = settings({ REWRITE_PAGE_LINKS: true });
const bytesOf = async (res) => new Uint8Array(await res.arrayBuffer());

// --- HTTPS and the bare address

test("plain HTTP on a real domain is redirected to HTTPS, keeping path and query", async () => {
  const calls = fakeFetch(respondWith());
  const res = await worker.fetch(request("/ords/r/ws/app?x=1", { base: "http://apex.yourdomain.com" }), settings());
  assert.equal(res.status, 301);
  assert.equal(res.headers.get("location"), "https://apex.yourdomain.com/ords/r/ws/app?x=1");
  assert.equal(calls.length, 0);
});

test("plain HTTP is allowed on localhost for testing", async () => {
  for (const base of ["http://localhost:8799", "http://127.0.0.1:8799"]) {
    const calls = fakeFetch(respondWith());
    const res = await worker.fetch(request("/ords/", { base }), settings());
    assert.equal(res.status, 200, base);
    assert.equal(calls.length, 1, base);
  }
});

test("wrangler dev presenting a real domain over http (loopback client) is not redirected", async () => {
  const calls = fakeFetch(respondWith());
  const req = request("/ords/", { base: "http://apex.yourdomain.com", headers: { "cf-connecting-ip": "127.0.0.1" } });
  const res = await worker.fetch(req, settings());
  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
});

test("a real visitor over plain http is still redirected, whatever else the request claims", async () => {
  fakeFetch(respondWith());
  const req = request("/ords/", { base: "http://apex.yourdomain.com", headers: { "cf-connecting-ip": "203.0.113.7" } });
  const res = await worker.fetch(req, settings());
  assert.equal(res.status, 301);
});

test("ROOT_REDIRECT sends the bare address to a path or another site", async () => {
  fakeFetch(respondWith());
  let res = await worker.fetch(request("/"), settings({ ROOT_REDIRECT: "/ords/r/ws/app/home" }));
  assert.equal(res.headers.get("location"), `${PROXY}/ords/r/ws/app/home`);
  res = await worker.fetch(request("/"), settings({ ROOT_REDIRECT: "https://www.example.com" }));
  assert.equal(res.headers.get("location"), "https://www.example.com/");
});

test('ROOT_REDIRECT "" passes the bare address to the origin', async () => {
  const calls = fakeFetch(respondWith());
  await worker.fetch(request("/"), settings({ ROOT_REDIRECT: "" }));
  assert.equal(calls[0].url.pathname, "/");
});

// --- Request headers

test("visitor-supplied forwarding and client-IP headers never reach the origin", async () => {
  const spoofed = ["x-forwarded-host", "x-forwarded-port", "x-forwarded-server", "x-original-host", "x-host", "x-original-url",
    "x-rewrite-url", "forwarded", "true-client-ip", "x-client-ip", "client-ip", "x-cluster-client-ip", "x-real-ip"];
  const calls = fakeFetch(respondWith());
  const headers = Object.fromEntries(spoofed.map((h) => [h, "spoofed"]));
  await worker.fetch(request("/ords/", { headers: { ...headers, "cf-connecting-ip": "9.9.9.9", "X-Forwarded-For": "6.6.6.6" } }), settings());
  const sent = calls[0].headers;
  assert.deepEqual(spoofed.filter((h) => sent.has(h)), []);
  assert.equal(sent.get("x-forwarded-for"), "9.9.9.9");
  assert.equal(sent.get("x-forwarded-proto"), "https");
});

// --- Cloudflare cache

test("private paths bypass Cloudflare's cache; APEX's public /i/ files may be cached", async () => {
  const calls = fakeFetch(respondWith());
  await worker.fetch(request("/ords/r/ws/app/files/report.pdf"), settings());
  await worker.fetch(request("/i/26.1.5/app_ui/css/Core.min.css"), settings());
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[1].init.cache, undefined);
});

test("paths that only look like /i/ (dot-dot, encoded or ;param tricks) are never cached", async () => {
  const tricks = ["/i/..;/..;/ords/r/ws/app/files/report.pdf", "/i/..%2f..%2fords/r/ws/app/files/report.pdf",
    "/i/..%5c..%5cords/x.pdf", "/i/x;y/a.js", "/i/%2e%2e%3b/ords/a.pdf"];
  for (const path of tricks) {
    const calls = fakeFetch(respondWith());
    await worker.fetch(request(path), settings());
    assert.equal(calls[0].init.cache, "no-store", path);
  }
});

// --- HTTPS (HSTS)

test("responses tell browsers to always use HTTPS for this domain", async () => {
  fakeFetch(respondWith());
  const res = await worker.fetch(request("/ords/"), settings());
  assert.equal(res.headers.get("strict-transport-security"), "max-age=31536000");
});

test("Oracle's HSTS header is replaced, so its includeSubDomains never reaches your domain", async () => {
  fakeFetch(respondWith("ok", { "strict-transport-security": "max-age=31536000; includeSubDomains" }));
  const res = await worker.fetch(request("/ords/"), settings());
  assert.equal(res.headers.get("strict-transport-security"), "max-age=31536000");
});

test("no HSTS header at all when testing locally, even if Oracle sends one", async () => {
  fakeFetch(respondWith("ok", { "strict-transport-security": "max-age=31536000; includeSubDomains" }));
  const res = await worker.fetch(request("/ords/", { base: "http://localhost:8799" }), settings());
  assert.equal(res.headers.get("strict-transport-security"), null);
});

// --- Origin failures

test("an unreachable origin gives a plain 502 that reveals nothing", async () => {
  fakeFetch(() => { throw new Error(`connect ECONNREFUSED ${ORIGIN} 10.0.0.1:443`); });
  const res = await worker.fetch(request("/ords/"), settings());
  assert.equal(res.status, 502);
  const body = await res.text();
  assert.equal(body, "Bad gateway");
});

// --- Response bodies

function chunked(text, chunkSize = 64 * 1024) {
  const bytes = new TextEncoder().encode(text);
  let i = 0;
  return new ReadableStream({ pull(c) { if (i >= bytes.length) return c.close(); c.enqueue(bytes.slice(i, (i += chunkSize))); } });
}
const big = `<a href="https://${ORIGIN}/x">` + "a".repeat(6 * 1024 * 1024);

test("text over 5 MB is passed through intact instead of being read into memory (no length given)", async () => {
  fakeFetch(() => new Response(chunked(big), { headers: html }));
  const res = await worker.fetch(request("/ords/x"), rewriting);
  assert.equal(await res.text(), big);
});

test("text over 5 MB is passed through intact (length given)", async () => {
  fakeFetch(() => new Response(big, { headers: { ...html, "content-length": String(big.length) } }));
  const res = await worker.fetch(request("/ords/x"), rewriting);
  assert.equal(await res.text(), big);
});

test("non-UTF-8 text is passed through byte for byte", async () => {
  const latin1 = new Uint8Array([...new TextEncoder().encode(`<a href="https://${ORIGIN}/x">caf`), 0xe9]);
  fakeFetch(respondWith(latin1, { "content-type": "text/html; charset=ISO-8859-1" }));
  assert.deepEqual(await bytesOf(await worker.fetch(request("/ords/x"), rewriting)), latin1);
});

test("invalid UTF-8 labelled as text is passed through byte for byte", async () => {
  const bad = new Uint8Array([...new TextEncoder().encode(`https://${ORIGIN}/x `), 0xe9, 0xff]);
  fakeFetch(respondWith(bad, { "content-type": "text/plain" }));
  assert.deepEqual(await bytesOf(await worker.fetch(request("/ords/x"), rewriting)), bad);
});

test("a UTF-8 byte-order mark is kept and the body still rewritten", async () => {
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(`{"u":"https://${ORIGIN}/x"}`)]);
  fakeFetch(respondWith(withBom, { "content-type": "application/json; charset=utf-8" }));
  const out = await bytesOf(await worker.fetch(request("/ords/x"), rewriting));
  assert.deepEqual([...out.slice(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.equal(new TextDecoder().decode(out.slice(3)), `{"u":"https://apex.yourdomain.com/x"}`);
});

test("accented UTF-8 text survives rewriting", async () => {
  fakeFetch(respondWith(`<a href="https://${ORIGIN}/x">café ünïcödé ✓</a>`, { "content-type": "text/html; charset=UTF-8" }));
  const res = await worker.fetch(request("/ords/x"), rewriting);
  assert.equal(await res.text(), `<a href="https://apex.yourdomain.com/x">café ünïcödé ✓</a>`);
});

test("partial content (206, from Range requests) is not rewritten", async () => {
  const part = `<a href="https://${ORIGIN}/x">`;
  fakeFetch(respondWith(part, { ...html, "content-range": "bytes 0-30/500" }, 206));
  const res = await worker.fetch(request("/ords/x", { headers: { Range: "bytes=0-30" } }), rewriting);
  assert.equal(res.status, 206);
  assert.equal(await res.text(), part);
});

test("HEAD requests return headers without a body", async () => {
  fakeFetch(() => new Response(null, { headers: html }));
  const res = await worker.fetch(request("/ords/x", { method: "HEAD" }), rewriting);
  assert.equal(res.status, 200);
  assert.equal(res.body, null);
});
