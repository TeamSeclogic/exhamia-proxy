// ORIGIN_SECRET: sent to the database in X-Proxy-Secret so it can tell proxied requests from direct ones.
// Visitors can never send or see it, and it never goes anywhere but the origin.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, respondWith, request, ORIGIN, silenceLogs } from "./helpers.js";

silenceLogs();

const SECRET = "s3cret-Value_0123456789";

test("off by default: no X-Proxy-Secret is sent", async () => {
  const calls = fakeFetch(respondWith());
  await worker.fetch(request("/ords/r/ws/app/home"), settings());
  assert.equal(calls[0].headers.get("x-proxy-secret"), null);
});

test("when set, every request to the origin carries it", async () => {
  for (const method of ["GET", "POST"]) {
    const calls = fakeFetch(respondWith());
    const body = method === "POST" ? "p_flow_id=100" : undefined;
    await worker.fetch(request("/ords/wwv_flow.accept", { method, body }), settings({ ORIGIN_SECRET: SECRET }));
    assert.equal(calls[0].url.host, ORIGIN, method);
    assert.equal(calls[0].headers.get("x-proxy-secret"), SECRET, method);
  }
});

test("surrounding spaces are ignored", async () => {
  const calls = fakeFetch(respondWith());
  await worker.fetch(request("/ords/"), settings({ ORIGIN_SECRET: `  ${SECRET}\n` }));
  assert.equal(calls[0].headers.get("x-proxy-secret"), SECRET);
});

test("a visitor's own X-Proxy-Secret is removed when off, and replaced when on", async () => {
  const forged = { headers: { "X-Proxy-Secret": "guessed-by-a-visitor-123" } };
  let calls = fakeFetch(respondWith());
  await worker.fetch(request("/ords/", forged), settings());
  assert.equal(calls[0].headers.get("x-proxy-secret"), null);
  calls = fakeFetch(respondWith());
  await worker.fetch(request("/ords/", forged), settings({ ORIGIN_SECRET: SECRET }));
  assert.equal(calls[0].headers.get("x-proxy-secret"), SECRET);
});

test("a short or malformed secret stops the site with a setup message, without contacting the origin", async () => {
  for (const bad of ["too-short", "has a space in it 12345", "line\nbreak-0123456789", "non-ascii-£-0123456789"]) {
    const calls = fakeFetch(respondWith());
    const res = await worker.fetch(request("/ords/"), settings({ ORIGIN_SECRET: bad }));
    assert.equal(res.status, 500, JSON.stringify(bad));
    assert.match(await res.text(), /ORIGIN_SECRET/);
    assert.equal(calls.length, 0, JSON.stringify(bad));
  }
});

test("never sent to Oracle's CDN or back to the visitor", async () => {
  const calls = fakeFetch((call) => {
    if (call.url.host === "static.oracle.com") return new Response(null, { status: 200 });
    return new Response(`<link href="/i/21.2.9/a.css">`, { headers: { "content-type": "text/html" } });
  });
  const res = await worker.fetch(request("/ords/r/ws/app/home"), settings({ ORIGIN_SECRET: SECRET, USE_ORACLE_CDN: true }));
  const cdnCalls = calls.filter((c) => c.url.host === "static.oracle.com");
  assert.ok(cdnCalls.length > 0);
  for (const c of cdnCalls) assert.equal(c.headers.get("x-proxy-secret"), null);
  assert.equal(res.headers.get("x-proxy-secret"), null);
  assert.ok(!(await res.text()).includes(SECRET));
});

test("redirects are passed back, not followed, so the secret can't be sent to another site", async () => {
  const calls = fakeFetch(() => new Response(null, { status: 302, headers: { location: "https://other.example/x" } }));
  const res = await worker.fetch(request("/ords/"), settings({ ORIGIN_SECRET: SECRET }));
  assert.equal(res.status, 302);
  assert.equal(calls.length, 1);
});
