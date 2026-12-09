// REWRITE_PAGE_LINKS, redirects and cookies: the origin's hostname must never reach the browser, in any
// of the encodings APEX uses (App Builder's "Run Application" button uses HTML entities, for example).
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, respondWith, request, ORIGIN, PROXY, LOCAL, silenceLogs } from "./helpers.js";

silenceLogs();

const H = ORIGIN;
// [label, origin writes, browser should get via https domain, browser should get via local http]
const cases = [
  ["plain", `https://${H}/ords/x`, "https://apex.yourdomain.com/ords/x", "http://localhost:8799/ords/x"],
  ["http scheme", `http://${H}/ords/x`, "https://apex.yourdomain.com/ords/x", "http://localhost:8799/ords/x"],
  ["JSON-escaped", String.raw`https:\/\/${H}\/ords`, String.raw`https:\/\/apex.yourdomain.com\/ords`, String.raw`http:\/\/localhost:8799\/ords`],
  ["JS-escaped", String.raw`https://${H}/ords`, String.raw`https://apex.yourdomain.com/ords`, String.raw`http://localhost:8799/ords`],
  ["URL-encoded", `https%3A%2F%2F${H}%2Fords`, "https%3A%2F%2Fapex.yourdomain.com%2Fords", "http%3A%2F%2Flocalhost:8799%2Fords"],
  ["HTML hex entities", `https&#x3A;&#x2F;&#x2F;${H}&#x2F;ords`, "https&#x3A;&#x2F;&#x2F;apex.yourdomain.com&#x2F;ords", "http&#x3A;&#x2F;&#x2F;localhost:8799&#x2F;ords"],
  ["HTML decimal entities", `https&#58;&#47;&#47;${H}&#47;ords`, "https&#58;&#47;&#47;apex.yourdomain.com&#47;ords", "http&#58;&#47;&#47;localhost:8799&#47;ords"],
  ["bare hostname", `var server = "${H}";`, `var server = "apex.yourdomain.com";`, `var server = "localhost:8799";`],
];

for (const [label, input, viaDomain, viaLocal] of cases) {
  for (const [base, expected] of [[PROXY, viaDomain], [LOCAL, viaLocal]]) {
    test(`${label} link rewritten for ${base}`, async () => {
      fakeFetch(respondWith(`<p>${input}</p>`, { "content-type": "text/html; charset=utf-8" }));
      const res = await worker.fetch(request("/ords/x", { base }), settings({ REWRITE_PAGE_LINKS: true }));
      assert.equal(await res.text(), `<p>${expected}</p>`);
    });
  }
}

for (const type of ["text/html", "application/json", "text/javascript", "application/javascript", "text/css", "text/xml", "text/plain"]) {
  test(`rewrites ${type}`, async () => {
    fakeFetch(respondWith(`https://${H}/x`, { "content-type": type }));
    const res = await worker.fetch(request("/ords/x"), settings({ REWRITE_PAGE_LINKS: true }));
    assert.equal(await res.text(), "https://apex.yourdomain.com/x");
  });
}

test("binary responses are passed through untouched", async () => {
  const bytes = new TextEncoder().encode(`https://${H}/x`);
  fakeFetch(respondWith(bytes, { "content-type": "application/pdf" }));
  const res = await worker.fetch(request("/ords/x"), settings({ REWRITE_PAGE_LINKS: true }));
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
});

test("REWRITE_PAGE_LINKS false leaves page content alone", async () => {
  fakeFetch(respondWith(`https://${H}/x`, { "content-type": "text/html" }));
  const res = await worker.fetch(request("/ords/x"), settings({ REWRITE_PAGE_LINKS: false }));
  assert.equal(await res.text(), `https://${H}/x`);
});

test('REWRITE_PAGE_LINKS defaults to on, and only false / "false" turns it off', async () => {
  for (const [value, rewritten] of [[undefined, true], [true, true], ["true", true], [false, false], ["false", false]]) {
    fakeFetch(respondWith(`https://${H}/x`, { "content-type": "text/html" }));
    const res = await worker.fetch(request("/ords/x"), { ...settings(), REWRITE_PAGE_LINKS: value });
    assert.equal((await res.text()).includes("apex.yourdomain.com"), rewritten, `value ${value}`);
  }
});

test("redirects to the origin are rewritten to the proxy", async () => {
  fakeFetch(() => new Response(null, { status: 302, headers: { location: `https://${H}/ords/_/landing?x=1` } }));
  const res = await worker.fetch(request("/ords/"), settings());
  assert.equal(res.headers.get("location"), `${PROXY}/ords/_/landing?x=1`);
});

test("local dev redirects use http and keep the port", async () => {
  fakeFetch(() => new Response(null, { status: 302, headers: { location: `https://${H}/ords/x` } }));
  const res = await worker.fetch(request("/ords/", { base: LOCAL }), settings());
  assert.equal(res.headers.get("location"), `${LOCAL}/ords/x`);
});

test("redirects to other sites and relative redirects are left alone", async () => {
  for (const location of ["https://login.example.com/auth?x=1", "/ords/r/ws/app/home"]) {
    fakeFetch(() => new Response(null, { status: 302, headers: { location } }));
    const res = await worker.fetch(request("/ords/"), settings());
    assert.equal(res.headers.get("location"), location);
  }
});

test("cookies lose their Domain so they belong to the proxy's domain; other attributes kept", async () => {
  fakeFetch(() => {
    const headers = new Headers();
    headers.append("set-cookie", `ORA_WWV_APP_1=abc; Domain=${H}; path=/ords/; samesite=lax; secure; HttpOnly`);
    headers.append("set-cookie", "ORA_WWV_RAC_INSTANCE=8; path=/ords/; secure; HttpOnly");
    return new Response("ok", { headers });
  });
  const res = await worker.fetch(request("/ords/"), settings());
  assert.deepEqual(res.headers.getSetCookie(), [
    "ORA_WWV_APP_1=abc; path=/ords/; samesite=lax; secure; HttpOnly",
    "ORA_WWV_RAC_INSTANCE=8; path=/ords/; secure; HttpOnly",
  ]);
});

test("every Domain attribute is removed, not just the first", async () => {
  fakeFetch(() => {
    const headers = new Headers();
    headers.append("set-cookie", `A=1; Domain=${H}; path=/; domain=.oraclecloudapps.com; secure`);
    return new Response("ok", { headers });
  });
  const res = await worker.fetch(request("/ords/"), settings());
  assert.deepEqual(res.headers.getSetCookie(), ["A=1; path=/; secure"]);
});
