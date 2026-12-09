// ANALYTICS: Cabin's script is added to app pages only when Cabin is switched on, never to admin tools,
// local testing, errors, fragments or non-HTML, never twice, and without the worker contacting Cabin.
// With { "cabin": { "customDomain": ... } } it loads from your own subdomain instead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, respondWith, request, LOCAL, silenceLogs } from "./helpers.js";

silenceLogs();

const TAG = '<script async defer src="https://scripts.withcabin.com/hello.js"></script>';
const PAGE = "<html><head></head><body><p>App</p></body></html>";
const html = { "content-type": "text/html; charset=utf-8" };

async function render(options = {}) {
  const { path = "/ords/r/ws/app/home", base, body = PAGE, headers = html, status = 200 } = options;
  // Not a destructuring default: tests pass analytics: undefined on purpose to mean "setting missing".
  const analytics = "analytics" in options ? options.analytics : ["cabin"];
  const calls = fakeFetch(respondWith(body, headers, status));
  const res = await worker.fetch(request(path, { base }), settings({ ANALYTICS: analytics }));
  return { text: await res.text(), calls };
}

test("off by default: no tag when the list is missing, empty or has no supported service", async () => {
  for (const analytics of [undefined, [], "", ["google"], "plausible, matomo", ["cabins"]]) {
    const { text } = await render({ analytics });
    assert.equal(text, PAGE, `ANALYTICS ${JSON.stringify(analytics)}`);
  }
});

test('adds the tag once, just before </body>, when "cabin" is listed', async () => {
  for (const analytics of [["cabin"], ["Cabin"], [" cabin "], ["google", "cabin"], "cabin", "google, cabin"]) {
    const { text } = await render({ analytics });
    assert.equal(text, `<html><head></head><body><p>App</p>${TAG}</body></html>`, `ANALYTICS ${JSON.stringify(analytics)}`);
  }
});

test('listing "cabin" twice still adds the tag once', async () => {
  const { text } = await render({ analytics: ["cabin", "cabin"] });
  assert.equal(text.split("withcabin").length - 1, 1);
});

test("uses the last </body> and matches it case-insensitively", async () => {
  const body = `<body><pre>&lt;/body&gt; </body> example</pre></BODY>`;
  const { text } = await render({ body });
  assert.equal(text, `<body><pre>&lt;/body&gt; </body> example</pre>${TAG}</BODY>`);
});

test("works with the other page features switched off", async () => {
  const calls = fakeFetch(respondWith(PAGE, html));
  const res = await worker.fetch(request("/ords/r/ws/app/home"), settings({ ANALYTICS: ["cabin"], REWRITE_PAGE_LINKS: false, USE_ORACLE_CDN: false }));
  assert.ok((await res.text()).includes(TAG));
  assert.equal(calls.length, 1);
});

test("the worker itself never contacts Cabin", async () => {
  const { calls } = await render();
  assert.deepEqual(calls.map((c) => c.url.host), ["origin.example.com"]);
});

test("not added to admin tools, even when they aren't hidden", async () => {
  for (const path of ["/ords/r/apex/app-builder/apps", "/ords/r/apex/workspace-sign-in/oracle-apex-sign-in", "/ords/f?p=4550:1", "/ords/sql-developer", "/ords/admin/_sdw/", "/ords/_/landing"]) {
    const { text } = await render({ path });
    assert.equal(text, PAGE, path);
  }
});

test("not added when testing locally", async () => {
  const { text } = await render({ base: LOCAL });
  assert.equal(text, PAGE);
});

test("not added under wrangler dev even when it presents your real domain (loopback client)", async () => {
  fakeFetch(respondWith(PAGE, html));
  const req = request("/ords/r/ws/app/home", { headers: { "cf-connecting-ip": "127.0.0.1" } });
  const res = await worker.fetch(req, settings({ ANALYTICS: ["cabin"] }));
  assert.equal(await res.text(), PAGE);
});

test("not added to error pages, fragments or non-HTML responses", async () => {
  assert.equal((await render({ status: 404 })).text, PAGE, "404 page");
  assert.equal((await render({ status: 500 })).text, PAGE, "500 page");
  assert.equal((await render({ body: "<div>partial</div>" })).text, "<div>partial</div>", "fragment without </body>");
  const json = '{"html":"<body></body>"}';
  assert.equal((await render({ body: json, headers: { "content-type": "application/json" } })).text, json, "JSON");
});

test("not added twice when the page already includes Cabin", async () => {
  const body = `<body><script async defer src="https://scripts.withcabin.com/hello.js"></script></body>`;
  const { text } = await render({ body });
  assert.equal(text, body);
});

// --- The object form: { "cabin": { "customDomain": "..." } }

const CUSTOM_TAG = '<script async defer src="https://cabin.example.com/hello.js"></script>';
const withTag = (tag) => `<html><head></head><body><p>App</p>${tag}</body></html>`;

test("the object form switches Cabin on, with the standard script unless a customDomain is given", async () => {
  for (const analytics of [{ cabin: {} }, { cabin: true }, { Cabin: {} }, { cabin: { customDomain: "" } }, { cabin: { customDomain: "  " } }]) {
    assert.equal((await render({ analytics })).text, withTag(TAG), JSON.stringify(analytics));
  }
});

test("customDomain loads Cabin's script from your own subdomain", async () => {
  for (const analytics of [{ cabin: { customDomain: "cabin.example.com" } }, { cabin: { customDomain: " CABIN.Example.com " } }]) {
    assert.equal((await render({ analytics })).text, withTag(CUSTOM_TAG), JSON.stringify(analytics));
  }
});

test("the same JSON typed as text (Cloudflare dashboard) works", async () => {
  assert.equal((await render({ analytics: '{"cabin":{"customDomain":"cabin.example.com"}}' })).text, withTag(CUSTOM_TAG));
  assert.equal((await render({ analytics: ' ["cabin"] ' })).text, withTag(TAG));
  assert.equal((await render({ analytics: "{not json" })).text, PAGE, "unreadable JSON: nothing added");
});

test("off in the object form: empty, false, or no cabin key", async () => {
  for (const analytics of [{}, { cabin: false }, { cabin: "false" }, { cabin: null }, { google: {} }]) {
    assert.equal((await render({ analytics })).text, PAGE, JSON.stringify(analytics));
  }
});

test("a customDomain that isn't a hostname falls back to the standard script", async () => {
  for (const customDomain of ["https://cabin.example.com/hello.js", "cabin example.com", "cabin", "cabin.example.com/x", "<script>"]) {
    assert.equal((await render({ analytics: { cabin: { customDomain } } })).text, withTag(TAG), customDomain);
  }
});

test("not added twice when the page already loads Cabin from the custom domain", async () => {
  const body = `<body>${CUSTOM_TAG}</body>`;
  assert.equal((await render({ body, analytics: { cabin: { customDomain: "cabin.example.com" } } })).text, body);
});

test("the custom domain still never makes the worker contact Cabin, and admin tools stay untracked", async () => {
  const analytics = { cabin: { customDomain: "cabin.example.com" } };
  const { calls } = await render({ analytics });
  assert.equal(calls.length, 1);
  assert.equal((await render({ analytics, path: "/ords/r/apex/app-builder/apps" })).text, PAGE);
});
