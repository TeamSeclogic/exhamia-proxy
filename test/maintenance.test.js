// MAINTENANCE: while on, everyone except MAINTENANCE_ALLOW_IPS gets "Down for maintenance" and the database is
// never contacted. Off unless switched on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, respondWith, request, LOCAL, ORIGIN, silenceLogs } from "./helpers.js";

silenceLogs();

const visit = (ip) => ({ headers: { "sec-fetch-mode": "navigate", accept: "text/html", ...(ip ? { "cf-connecting-ip": ip } : {}) } });

async function run(path, init, overrides) {
  const calls = fakeFetch(respondWith("app page", { "content-type": "text/html" }));
  const res = await worker.fetch(request(path, init), settings(overrides));
  return { res, calls };
}

test("off by default, and when blank or false", async () => {
  for (const value of [undefined, "", false, "false", "off", "no", "0"]) {
    const { res, calls } = await run("/ords/r/ws/app/home", visit("203.0.113.7"), { MAINTENANCE: value });
    assert.equal(res.status, 200, String(value));
    assert.equal(calls.length, 1, String(value));
  }
});

test("on: a page visit gets the maintenance page, and the database isn't contacted", async () => {
  const { res, calls } = await run("/ords/r/ws/app/home", visit("203.0.113.7"), { MAINTENANCE: true });
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("retry-after"), "30");
  assert.equal(res.headers.get("cache-control"), "no-store");
  const html = await res.text();
  assert.match(html, /<title>Down for maintenance<\/title>/);
  assert.match(html, /<h1>Down for maintenance<\/h1>/);
  assert.match(html, /planned maintenance/);
  assert.match(html, /<meta http-equiv="refresh" content="30">/);
  assert.ok(!html.includes("Technical details"), "no technical details: nothing went wrong");
  assert.ok(!html.includes(ORIGIN));
  assert.equal(calls.length, 0);
});

test("your own message replaces the standard one, safely", async () => {
  const { res } = await run("/ords/", visit("203.0.113.7"), { MAINTENANCE: "Upgrading <b>APEX</b> until 3pm" });
  const html = await res.text();
  assert.ok(html.includes("Upgrading &lt;b&gt;APEX&lt;/b&gt; until 3pm"));
  for (const value of ["true", "yes", "on", "1", true]) {
    const r = await run("/ords/", visit("203.0.113.7"), { MAINTENANCE: value });
    assert.match(await r.res.text(), /planned maintenance/, String(value));
  }
});

test("AJAX calls, form submits and APIs get a plain 503", async () => {
  for (const init of [
    { method: "POST", body: "p_flow_id=100", headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.7" } },
    { headers: { "sec-fetch-mode": "cors", accept: "application/json", "cf-connecting-ip": "203.0.113.7" } },
  ]) {
    const { res, calls } = await run("/ords/wwv_flow.ajax", init, { MAINTENANCE: true });
    assert.equal(res.status, 503);
    assert.equal(await res.text(), "Down for maintenance");
    assert.equal(calls.length, 0);
  }
});

test("covers the bare address and admin tools too", async () => {
  for (const path of ["/", "/ords/r/apex/app-builder", "/ords/hr/employees/"]) {
    const { res, calls } = await run(path, visit("203.0.113.7"), { MAINTENANCE: true, ROOT_REDIRECT: "/ords/r/ws/app/home" });
    assert.equal(res.status, 503, path);
    assert.equal(calls.length, 0, path);
  }
});

test("allowed IPs and ranges use the site as normal", async () => {
  // Documentation addresses (203.0.113.0/24, 198.51.100.0/24, 2001:db8::/32), never real ones.
  const allow = ["203.0.113.7", "198.51.100.0/24", "2001:db8:aaaa:b300::/64", "2001:db8::1"];
  for (const ip of ["203.0.113.7", "198.51.100.200", "2001:db8:aaaa:b300:443:d549:8a3:a24", "2001:db8:0:0:0:0:0:1", "2001:DB8::1"]) {
    const { res, calls } = await run("/ords/r/ws/app/home", visit(ip), { MAINTENANCE: true, MAINTENANCE_ALLOW_IPS: allow });
    assert.equal(res.status, 200, ip);
    assert.equal(calls.length, 1, ip);
  }
  for (const ip of ["203.0.113.8", "198.51.101.1", "2001:db8:aaaa:b301::1", "2001:db8::2", "::ffff:203.0.113.7"]) {
    const { res } = await run("/ords/r/ws/app/home", visit(ip), { MAINTENANCE: true, MAINTENANCE_ALLOW_IPS: allow });
    assert.equal(res.status, 503, ip);
  }
});

test("a comma/space separated string works (setting made in the Cloudflare dashboard)", async () => {
  const { res } = await run("/ords/", visit("198.51.100.9"), { MAINTENANCE: true, MAINTENANCE_ALLOW_IPS: "203.0.113.7, 198.51.100.0/24" });
  assert.equal(res.status, 200);
});

test("bad entries never let anyone in, and don't break the others", async () => {
  const allow = ["not-an-ip", "203.0.113.0/33", "1.2.3.4/8/1", "999.1.1.1", "2001:db8:::1", "10.0.0.0/8"];
  for (const ip of ["203.0.113.7", "1.2.3.4"]) {
    const { res } = await run("/ords/", visit(ip), { MAINTENANCE: true, MAINTENANCE_ALLOW_IPS: allow });
    assert.equal(res.status, 503, ip);
  }
  const { res } = await run("/ords/", visit("10.9.8.7"), { MAINTENANCE: true, MAINTENANCE_ALLOW_IPS: allow });
  assert.equal(res.status, 200);
});

test("a request without a visitor IP (local testing) sees maintenance: there's no address to allow", async () => {
  let { res } = await run("/ords/", { base: LOCAL, ...visit() }, { MAINTENANCE: true, MAINTENANCE_ALLOW_IPS: ["127.0.0.1"] });
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("strict-transport-security"), null, "no HTTPS-only header locally");
  ({ res } = await run("/ords/", visit("203.0.113.7"), { MAINTENANCE: true }));
  assert.equal(res.headers.get("strict-transport-security"), "max-age=31536000");
});

test("maintenance sends no ALERT_NTFY alert", async () => {
  const calls = fakeFetch(respondWith());
  const pending = [];
  await worker.fetch(request("/ords/", visit("203.0.113.7")), settings({ MAINTENANCE: true, ALERT_NTFY: "test-maintenance" }), { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  assert.equal(calls.length, 0);
});
