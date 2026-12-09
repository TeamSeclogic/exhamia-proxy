// USE_ORACLE_CDN: APEX's /i/<version>/ files are pointed at static.oracle.com, but only versions the CDN
// is confirmed to have, with limits so page content can't trigger endless CDN checks.
// Note: the worker remembers CDN results for the life of the process, so each test uses its own versions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, request, silenceLogs } from "./helpers.js";

silenceLogs();

const CDN = "https://static.oracle.com/cdn/apex/";

// Fake origin returning `page`, and a fake CDN that has only the versions in `available`.
function serve(page, available) {
  return fakeFetch((call) => {
    if (call.url.host === "static.oracle.com") {
      const version = call.url.pathname.split("/")[3];
      return new Response(null, { status: available.includes(version) ? 200 : 404 });
    }
    return new Response(page, { headers: { "content-type": "text/html" } });
  });
}
const cdnProbes = (calls) => calls.filter((c) => c.url.host === "static.oracle.com");

async function render(page, available, overrides = { USE_ORACLE_CDN: true }) {
  const calls = serve(page, available);
  const res = await worker.fetch(request("/ords/r/ws/app/home"), settings(overrides));
  return { html: await res.text(), probes: cdnProbes(calls) };
}

test("rewrites every encoding of /i/<version>/ when the CDN has that version", async () => {
  const page = [
    `<link href="/i/20.1.1/a.css">`,
    String.raw`{"p":"\/i\/20.1.1\/b.png"}`,
    String.raw`var d = "/i/20.1.1/";`,
    `<img src="&#x2F;i&#x2F;20.1.1&#x2F;c.png">`,
  ].join("\n");
  const { html } = await render(page, ["20.1.1"]);
  assert.equal(html, [
    `<link href="${CDN}20.1.1/a.css">`,
    String.raw`{"p":"https:\/\/static.oracle.com\/cdn\/apex\/20.1.1\/b.png"}`,
    String.raw`var d = "https://static.oracle.com/cdn/apex/20.1.1/";`,
    `<img src="https:&#x2F;&#x2F;static.oracle.com&#x2F;cdn&#x2F;apex&#x2F;20.1.1&#x2F;c.png">`,
  ].join("\n"));
});

test("leaves a version alone when the CDN doesn't have it (safety net)", async () => {
  const { html } = await render(`<script src="/i/20.2.2/x.js"></script>`, []);
  assert.equal(html, `<script src="/i/20.2.2/x.js"></script>`);
});

test("only the root /i/ folder is rewritten, not /ords/i/ or other sites", async () => {
  const page = `<a href="/ords/i/20.3.3/x"><img src="https://other.site/i/20.3.3/y.png">`;
  const { html } = await render(page, ["20.3.3"]);
  assert.equal(html, page);
});

test("checks the CDN once per version, then remembers", async () => {
  const first = await render(`<link href="/i/20.4.4/a.css">`, ["20.4.4"]);
  const second = await render(`<link href="/i/20.4.4/a.css">`, ["20.4.4"]);
  assert.equal(first.probes.length, 1);
  assert.equal(first.probes[0].url.href, `${CDN}20.4.4/apex_version.js`);
  assert.equal(second.probes.length, 0);
});

test("checks at most 3 new versions per page", async () => {
  const page = Array.from({ length: 10 }, (_, i) => `/i/21.${i}.0/x.js`).join("\n");
  const { probes } = await render(page, []);
  assert.equal(probes.length, 3);
});

test("ignores numbers that don't look like APEX versions", async () => {
  const { probes } = await render(`/i/123.4.5/x.js /i/1.2/x.js /i/1.2.3.4/x.js`, []);
  assert.equal(probes.length, 0);
});

test("USE_ORACLE_CDN false: page untouched and the CDN never contacted", async () => {
  const page = `<link href="/i/20.5.5/a.css">`;
  const { html, probes } = await render(page, ["20.5.5"], { USE_ORACLE_CDN: false });
  assert.equal(html, page);
  assert.equal(probes.length, 0);
});

test("USE_ORACLE_CDN defaults to on when the setting is missing", async () => {
  const { html } = await render(`<link href="/i/20.6.6/a.css">`, ["20.6.6"], { USE_ORACLE_CDN: undefined });
  assert.equal(html, `<link href="${CDN}20.6.6/a.css">`);
});
