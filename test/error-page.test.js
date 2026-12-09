// ERROR_PAGE: a friendly page for people opening a page while the database is down, instead of "Bad gateway".
// Scripts, form submits and API clients still get the plain error they expect.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, respondWith, request, ORIGIN, LOCAL, silenceLogs } from "./helpers.js";

silenceLogs();

const visit = { headers: { "sec-fetch-mode": "navigate", accept: "text/html,application/xhtml+xml" } };
const unreachable = () => fakeFetch(() => { throw new Error(`connect ECONNREFUSED ${ORIGIN}`); });

test("on by default: an unreachable database shows the page to someone opening a page", async () => {
  unreachable();
  const res = await worker.fetch(request("/ords/r/ws/app/home", visit), settings());
  assert.equal(res.status, 503);
  assert.match(res.headers.get("content-type"), /^text\/html/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("retry-after"), "30");
  const html = await res.text();
  assert.match(html, /Temporarily unavailable/);
  assert.match(html, /temporarily unavailable\. Please try again in a few minutes\./);
  assert.match(html, /<meta http-equiv="refresh" content="30">/);
  assert.ok(!html.includes(ORIGIN), "never names the database");
  assert.ok(!/<script/i.test(html), "no scripts");
});

test("shown when the database answers 502, 503 or 504", async () => {
  for (const status of [502, 503, 504]) {
    fakeFetch(respondWith(`Oracle error page from ${ORIGIN}`, { "content-type": "text/html" }, status));
    const res = await worker.fetch(request("/ords/r/ws/app/home", visit), settings());
    assert.equal(res.status, 503, String(status));
    assert.ok(!(await res.text()).includes(ORIGIN), String(status));
  }
});

test("technical details: what failed, when and Cloudflare's Ray ID, but never the database's address", async () => {
  fakeFetch(() => { throw new Error(`connect ECONNREFUSED ${ORIGIN} 10.0.0.1:443`); });
  const withRay = { headers: { ...visit.headers, "cf-ray": "8f1e2d3c4b5a6978-LHR" } };
  let html = await (await worker.fetch(request("/ords/", withRay), settings())).text();
  assert.match(html, /<details>\s*<summary>Technical details<\/summary>/);
  assert.match(html, /<dd>No answer from the database<\/dd>/);
  assert.match(html, /<dd>\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}<\/dd>/);
  assert.match(html, /<dd>8f1e2d3c4b5a6978-LHR<\/dd>/);
  assert.ok(!html.includes(ORIGIN), "no hostname");
  assert.ok(!html.includes("ECONNREFUSED") && !html.includes("10.0.0.1"), "no raw error");

  fakeFetch(respondWith(`Oracle page from ${ORIGIN}`, { "content-type": "text/html" }, 504));
  html = await (await worker.fetch(request("/ords/", visit), settings())).text();
  assert.match(html, /<dd>The database answered 504 Gateway Timeout<\/dd>/);
  assert.ok(!html.includes("Cloudflare Ray ID"), "no Ray ID row when there is none (local testing)");
});

test("other errors are the app's own and pass through unchanged", async () => {
  for (const status of [400, 404, 500]) {
    fakeFetch(respondWith(`APEX error ${status}`, { "content-type": "text/html" }, status));
    const res = await worker.fetch(request("/ords/r/ws/app/home", visit), settings());
    assert.equal(res.status, status);
    assert.equal(await res.text(), `APEX error ${status}`);
  }
});

test("scripts, form submits and API clients still get the plain error", async () => {
  const cases = [
    ["AJAX", request("/ords/wwv_flow.ajax", { headers: { "sec-fetch-mode": "cors", accept: "application/json" } })],
    ["image", request("/ords/r/ws/100/files/static/v1/a.png", { headers: { "sec-fetch-mode": "no-cors", accept: "text/html,image/*" } })],
    ["form submit", request("/ords/wwv_flow.accept", { method: "POST", body: "p_flow_id=100", ...visit })],
    ["REST client", request("/ords/hr/employees/", { headers: { accept: "application/json" } })],
    ["no headers", request("/ords/")],
  ];
  for (const [name, req] of cases) {
    unreachable();
    const res = await worker.fetch(req.clone(), settings());
    assert.equal(res.status, 502, name);
    assert.equal(await res.text(), "Bad gateway", name);
  }
  fakeFetch(respondWith('{"error":"busy"}', { "content-type": "application/json" }, 503));
  const res = await worker.fetch(cases[0][1], settings());
  assert.equal(res.status, 503);
  assert.equal(await res.text(), '{"error":"busy"}');
});

test("older browsers without Sec-Fetch-Mode are recognised by asking for HTML", async () => {
  unreachable();
  const res = await worker.fetch(request("/ords/", { headers: { accept: "text/html,*/*" } }), settings());
  assert.equal(res.status, 503);
  assert.match(await res.text(), /Temporarily unavailable/);
});

test("your own message replaces the standard one, safely", async () => {
  unreachable();
  const message = "We're upgrading <b>Payroll</b> until 9am & will be back soon.";
  const res = await worker.fetch(request("/ords/", visit), settings({ ERROR_PAGE: message }));
  const html = await res.text();
  assert.ok(html.includes("We&#39;re upgrading &lt;b&gt;Payroll&lt;/b&gt; until 9am &amp; will be back soon."));
  assert.ok(!html.includes("<b>Payroll"));
});

test("true, blank or missing use the standard message; false switches it off", async () => {
  for (const value of [true, "true", "", undefined]) {
    unreachable();
    const res = await worker.fetch(request("/ords/", visit), settings({ ERROR_PAGE: value }));
    assert.match(await res.text(), /Please try again in a few minutes/, String(value));
  }
  for (const value of [false, "false", "off"]) {
    unreachable();
    const res = await worker.fetch(request("/ords/", visit), settings({ ERROR_PAGE: value }));
    assert.equal(res.status, 502, String(value));
    assert.equal(await res.text(), "Bad gateway", String(value));
  }
});

test("HTTPS-only header on your domain, none when testing locally", async () => {
  unreachable();
  let res = await worker.fetch(request("/ords/", visit), settings());
  assert.equal(res.headers.get("strict-transport-security"), "max-age=31536000");
  unreachable();
  res = await worker.fetch(request("/ords/", { base: LOCAL, ...visit }), settings());
  assert.equal(res.headers.get("strict-transport-security"), null);
});
