// ORIGIN_HOST is entered by people setting up the Worker (e.g. on the Deploy to Cloudflare page), so it's
// accepted in forgiving forms, and a missing or self-referencing value gives a clear setup message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, respondWith, request, ORIGIN, silenceLogs } from "./helpers.js";

silenceLogs();

async function forwardedHost(originHost) {
  const calls = fakeFetch(respondWith());
  const res = await worker.fetch(request("/ords/x"), settings({ ORIGIN_HOST: originHost }));
  return { status: res.status, body: await res.text(), host: calls[0]?.url.host };
}

test("accepts the hostname as pasted in several common forms", async () => {
  for (const value of [ORIGIN, ` ${ORIGIN} `, ORIGIN.toUpperCase(), `https://${ORIGIN}`, `https://${ORIGIN}/`, `https://${ORIGIN}/ords/`, `https://${ORIGIN}/ords/r/ws/app?x=1`, `http://${ORIGIN}/ords`]) {
    const { host } = await forwardedHost(value);
    assert.equal(host, ORIGIN, JSON.stringify(value));
  }
});

test("missing or unusable ORIGIN_HOST gives a clear setup message and contacts nothing", async () => {
  for (const value of [undefined, "", "   ", "not a host!", "https://"]) {
    const { status, body, host } = await forwardedHost(value);
    assert.equal(status, 500, JSON.stringify(value));
    assert.match(body, /isn't set up yet: ORIGIN_HOST/);
    assert.equal(host, undefined, `${JSON.stringify(value)} must not be fetched`);
  }
});

// On/off settings typed on the Deploy to Cloudflare page or in the dashboard arrive as text, in whatever case.
test("on/off settings understand the usual ways of typing 'off'", async () => {
  const page = `<a href="https://${ORIGIN}/x">`;
  for (const value of [false, "false", "False", "FALSE", " false ", "0", "no", "off", "Off"]) {
    fakeFetch(respondWith(page, { "content-type": "text/html" }));
    const res = await worker.fetch(request("/ords/x"), settings({ REWRITE_PAGE_LINKS: value }));
    assert.equal(await res.text(), page, `REWRITE_PAGE_LINKS ${JSON.stringify(value)} should be off`);
  }
  for (const value of [true, "true", "True", "1", "yes", "on", "", undefined]) {
    fakeFetch(respondWith(page, { "content-type": "text/html" }));
    const res = await worker.fetch(request("/ords/x"), settings({ REWRITE_PAGE_LINKS: value }));
    assert.notEqual(await res.text(), page, `REWRITE_PAGE_LINKS ${JSON.stringify(value)} should be on`);
  }
});

test("an unusable ROOT_REDIRECT is ignored instead of crashing the bare address", async () => {
  for (const value of ["http://", "https:// example.com"]) {
    const calls = fakeFetch(respondWith());
    const res = await worker.fetch(request("/"), settings({ ROOT_REDIRECT: value }));
    assert.equal(res.status, 200, JSON.stringify(value));
    assert.equal(calls[0].url.pathname, "/", JSON.stringify(value));
  }
});

test("ORIGIN_HOST set to the Worker's own address is refused instead of looping", async () => {
  for (const value of ["apex.yourdomain.com", "https://APEX.yourdomain.com/ords/"]) {
    const { status, host } = await forwardedHost(value);
    assert.equal(status, 500, value);
    assert.equal(host, undefined, value);
  }
});
