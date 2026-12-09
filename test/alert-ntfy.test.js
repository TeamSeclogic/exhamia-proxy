// ALERT_NTFY: a push notification to an ntfy topic when the database stops answering, at most once per
// interval, sent in the background and never naming the database.
// Note: the worker remembers when it last alerted each topic for the life of the process, so each test uses
// its own topic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, respondWith, request, ORIGIN, silenceLogs } from "./helpers.js";

silenceLogs();

const visit = { headers: { "sec-fetch-mode": "navigate", accept: "text/html", "cf-ray": "8f1e2d3c4b5a6978-LHR" } };

// A database that fails as `failure` says ("unreachable" or a status), and an ntfy server that accepts posts.
function serve(failure) {
  return fakeFetch((call) => {
    if (call.url.host !== ORIGIN) return new Response("{}", { status: 200 });
    if (failure === "unreachable") throw new Error(`connect ECONNREFUSED ${ORIGIN} 10.0.0.1:443`);
    return new Response("Oracle page", { status: failure, headers: { "content-type": "text/html" } });
  });
}
const alerts = (calls) => calls.filter((c) => c.url.host !== ORIGIN);

// Run the worker with a ctx that collects waitUntil promises, and wait for them like Cloudflare does.
async function run(req, env) {
  const pending = [];
  const res = await worker.fetch(req, env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  return { res, pending };
}

test("off by default: nothing is sent", async () => {
  const calls = serve("unreachable");
  await run(request("/ords/", visit), settings());
  assert.equal(alerts(calls).length, 0);
});

test("an unreachable database sends one alert to the topic, in the background", async () => {
  const calls = serve("unreachable");
  const { res, pending } = await run(request("/ords/r/ws/app/home?session=123", visit), settings({ ALERT_NTFY: "https://ntfy.sh/test-unreachable" }));
  assert.equal(res.status, 503, "the visitor still gets the error page");
  assert.equal(pending.length, 1, "sent with waitUntil");
  const [alert] = alerts(calls);
  assert.equal(alert.url.href, "https://ntfy.sh/test-unreachable");
  assert.equal(alert.init.method, "POST");
  assert.equal(alert.headers.get("title"), "apex.yourdomain.com: database not answering");
  assert.equal(alert.headers.get("priority"), "high");
  const body = alert.init.body;
  assert.match(body, /^No answer from the database\n/);
  assert.match(body, /Site: apex\.yourdomain\.com/);
  assert.match(body, /Page: \/ords\/r\/ws\/app\/home\n/);
  assert.match(body, /Time \(UTC\): \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
  assert.match(body, /Ray ID: 8f1e2d3c4b5a6978-LHR/);
  assert.ok(!body.includes(ORIGIN) && !body.includes("ECONNREFUSED"), "never the database's address or the raw error");
  assert.ok(!body.includes("session=123"), "no query string (APEX session IDs)");
});

test("502, 503 and 504 from the database alert too, for any kind of request", async () => {
  for (const status of [502, 503, 504]) {
    const calls = serve(status);
    const ajax = request("/ords/wwv_flow.ajax", { method: "POST", body: "x=1", headers: { "sec-fetch-mode": "cors" } });
    const { res } = await run(ajax, settings({ ALERT_NTFY: `test-status-${status}` }));
    assert.equal(res.status, status, "AJAX still gets the database's own answer");
    const [alert] = alerts(calls);
    assert.equal(alert.url.href, `https://ntfy.sh/test-status-${status}`, "a topic name alone goes to ntfy.sh");
    assert.match(alert.init.body, new RegExp(`^The database answered ${status} `));
  }
});

test("at most one alert per topic every 10 minutes", async () => {
  const env = settings({ ALERT_NTFY: "test-throttle" });
  let calls = serve("unreachable");
  await run(request("/ords/", visit), env);
  assert.equal(alerts(calls).length, 1);
  for (let i = 0; i < 5; i++) {
    calls = serve(503);
    await run(request("/ords/", visit), env);
    assert.equal(alerts(calls).length, 0, `request ${i + 2}`);
  }
});

test("no alert when the database answers normally or with the app's own errors", async () => {
  for (const status of [200, 302, 404, 500]) {
    const calls = fakeFetch(respondWith("ok", { "content-type": "text/plain" }, status));
    await run(request("/ords/", visit), settings({ ALERT_NTFY: `test-no-alert-${status}` }));
    assert.equal(calls.length, 1, String(status));
  }
});

test("own ntfy servers work; unusable values send nothing and never break the site", async () => {
  let calls = serve("unreachable");
  await run(request("/ords/", visit), settings({ ALERT_NTFY: " https://ntfy.example.org/test-own-server " }));
  assert.equal(alerts(calls)[0].url.href, "https://ntfy.example.org/test-own-server");

  for (const bad of ["http://ntfy.sh/test-plain-http", "https://ntfy.sh/a/b", "https://ntfy.sh/x?auth=1", "has spaces", "https://user:pw@ntfy.sh/t"]) {
    calls = serve("unreachable");
    const { res } = await run(request("/ords/", visit), settings({ ALERT_NTFY: bad }));
    assert.equal(res.status, 503, bad);
    assert.equal(alerts(calls).length, 0, bad);
  }
});

test("ntfy being down doesn't affect the visitor", async () => {
  fakeFetch((call) => {
    if (call.url.host === "ntfy.sh") throw new Error("ntfy down");
    throw new Error("database down");
  });
  const { res } = await run(request("/ords/", visit), settings({ ALERT_NTFY: "test-ntfy-down" }));
  assert.equal(res.status, 503);
});

test("ORIGIN_SECRET is never sent to ntfy", async () => {
  const calls = serve("unreachable");
  await run(request("/ords/", visit), settings({ ALERT_NTFY: "test-no-secret", ORIGIN_SECRET: "s3cret-Value_0123456789" }));
  const [alert] = alerts(calls);
  assert.equal(alert.headers.get("x-proxy-secret"), null);
  assert.ok(!alert.init.body.includes("s3cret"));
});
