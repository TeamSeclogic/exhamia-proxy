// BLOCK_PATHS: admin tools answer "Not found" on the proxy's domain, including common tricks for
// disguising a path, while customer apps, REST APIs and static files stay reachable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, respondWith, request, silenceLogs } from "./helpers.js";

silenceLogs();

// The recommended list from wrangler.jsonc.
const RECOMMENDED = ["/ords/r/apex", "/ords/apex", "/ords/apex_admin", "/ords/sql-developer", "/ords/*/_sdw", "/ords/_", "/ords/*/_", "/ords/*/sign-in", "/ords/*/soda", "/adb", "/graphstudio", "/oml", "/omlusers"];

// No default for blockPaths: tests pass undefined on purpose to mean "setting missing".
async function outcome(path, blockPaths) {
  const calls = fakeFetch(respondWith());
  const res = await worker.fetch(request(path), settings({ BLOCK_PATHS: blockPaths }));
  return { status: res.status, reachedOrigin: calls.length > 0 };
}

async function assertBlocked(path, blockPaths) {
  const { status, reachedOrigin } = await outcome(path, blockPaths);
  assert.equal(status, 404, `${path} should be blocked`);
  assert.equal(reachedOrigin, false, `${path} must not reach the origin`);
}

async function assertAllowed(path, blockPaths) {
  const { reachedOrigin } = await outcome(path, blockPaths);
  assert.equal(reachedOrigin, true, `${path} should be proxied`);
}

const adminPaths = [
  "/ords/apex",
  "/ords/apex_admin",
  "/ords/r/apex/workspace-sign-in/oracle-apex-sign-in",
  "/ords/r/apex/app-builder/apps",
  "/ords/r/apex/workspace-sign-in/wwv_flow.accept?p_context=x",
  "/ords/sql-developer",
  "/ords/admin/_sdw/",
  "/ords/_/landing",
  "/ords/_/db-api/stable/metadata-catalog/",
  "/ords/admin/_/sql",
  "/ords/admin/_/db-api/stable/",
  // Autonomous Database sign-in pages that accept database usernames and passwords
  "/ords/admin/sign-in/",
  "/ords/admin/soda/latest/",
  "/ords/hr/soda/latest/custom-actions/query/",
  "/adb/auth/v1/connect/authorize?client_id=x",
  "/graphstudio/",
  "/oml/",
  "/omlusers/",
];
for (const path of adminPaths) test(`blocks ${path}`, () => assertBlocked(path, RECOMMENDED));

// Classic URLs of APEX's own apps (IDs 3000-8999); f?p=4550 renders the workspace sign-in without redirecting.
const internalApps = ["/ords/f?p=4550:1", "/ords/f?p=4000:1:123", "/ords/f?P=4050", "/ords/f?x=1&p=4550%3A1", "/ords/f?p=3000", "/ords/f?p=8999:1"];
for (const path of internalApps) test(`blocks APEX internal app ${path}`, () => assertBlocked(path, RECOMMENDED));

const disguised = [
  "/ords/r/%61pex/app-builder",
  "/ORDS/R/APEX/app-builder",
  "/ords//r//apex/x",
  "/ords;jsessionid=1/r/apex/x",
  "/ords/r/apex;x=1/app-builder",
  "/ords/r%2Fapex/x",
  "/ords/r%3Bx/apex/x",
  "/ords/./r/apex/x",
  "/ords/Sql-Developer",
  "/ords/ADMIN/_SDW/",
];
for (const path of disguised) test(`blocks disguised ${path}`, () => assertBlocked(path, RECOMMENDED));

// "..;" and "..%2f" survive the URL parser, and some servers resolve them (Java servers drop ";..." from
// segments). Blocked whichever way the origin reads them: resolved ("x/../apex" = "apex") or literally.
const dotDot = [
  "/ords/r/x/..;/apex/app-builder",
  "/ords/r/x/..%2fapex/app-builder",
  "/ords/r/x/..%2Fapex/app-builder",
  "/ords/r/x/..%5capex/app-builder",
  "/ords/x/..;/sql-developer",
  "/i/..;/..;/ords/r/apex/x",
  "/ords/r/apex/..%2fmyapp/home", // read literally (no decoding), the origin still sees it under /ords/r/apex
];
for (const path of dotDot) test(`blocks dot-dot trick ${path}`, () => assertBlocked(path, RECOMMENDED));

const customerPaths = [
  "/ords/r/myworkspace/myapp/home",
  "/ords/r/12345678901234567/my-app/home?session=1",
  "/ords/r/apex-reports/x", // whole segments only: "apex-reports" isn't "apex"
  "/ords/r/apexapps/x",
  "/ords/apex_authentication.callback", // social sign-in for customer apps
  "/ords/wwv_flow.accept",
  "/ords/f?p=100:1",
  "/ords/f?p=2999:1",
  "/ords/f?p=9000:1",
  "/ords/f?p=40001:1",
  "/ords/f?p=MYAPP:1",
  "/ords/hr/employees/",
  "/ords/admin/open-api-catalog/",
  "/ords/r/ws/app/sign-in", // an app's own sign-in page, not ORDS's
  "/ords/hr/orders/soda",
  "/adbx/x", // whole segments only
  "/omlx",
  "/i/26.1.5/app_ui/css/Core.min.css",
  "/ords/",
];
for (const path of customerPaths) test(`allows ${path}`, () => assertAllowed(path, RECOMMENDED));

test("an empty or missing list blocks nothing", async () => {
  await assertAllowed("/ords/r/apex/x", []);
  await assertAllowed("/ords/r/apex/x", undefined);
});

test("a comma/space separated string works (setting made in the Cloudflare dashboard)", async () => {
  await assertBlocked("/ords/r/apex/x", "/ords/r/apex, /ords/sql-developer");
  await assertBlocked("/ords/sql-developer", "/ords/r/apex /ords/sql-developer");
});

test("internal f?p apps are only blocked when App Builder (/ords/r/apex) is", async () => {
  await assertAllowed("/ords/f?p=4550:1", ["/ords/sql-developer"]);
});

// --- APEX's own apps through the shared endpoints (wwv_flow.show/.accept/.ajax, f?p=...)
// They serve any app on the database, by number or alias, so hiding App Builder must cover them too.

async function send(path, init, blockPaths = RECOMMENDED) {
  const calls = fakeFetch(respondWith());
  const res = await worker.fetch(request(path, init), settings({ BLOCK_PATHS: blockPaths }));
  return { status: res.status, reachedOrigin: calls.length > 0, calls };
}
const form = (body) => ({ method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } });
function multipart(fields) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.append(k, v);
  return { method: "POST", body };
}

const apexOwnAppRequests = [
  ["GET", "/ords/wwv_flow.show?p_flow_id=4550&p_flow_step_id=1"],
  ["GET", "/ords/wwv_flow.show?p_flow_id=4000&p_flow_step_id=1500"],
  ["GET", "/ords/wwv_flow.js_messages?p_app_id=4000"],
  ["GET", "/ords/wwv_flow.show?P_FLOW_ID=4550"],
  ["GET", "/ords/wwv_flow.show?p_flow_id=04550"],
  ["GET", "/ords/wwv_flow.show?p_flow_id=workspace-sign-in&p_flow_step_id=1"], // by alias
  ["GET", "/ords/wwv_flow.show?p_flow_id=WORKSPACE-SIGN-IN"],
  ["GET", "/ords/f?p=workspace-sign-in:1"],
  ["GET", "/ords/f?p=app-builder"],
  ["GET", "/ords/wwv_flow.accept?p_context=app-builder/apps/123"],
  ["GET", "/ords/wwv_flow.show?p_flow_id=100&p_flow_id=4550"], // one of several
  ["GET", "/ords/wwv_flow.show?p_flow_id=4550.0"], // not a plain number or alias: can't be checked
  ["GET", "/ords/wwv_flow.show?p_flow_id=a&p_app_id=b&p_context=c/1&p_flow_id=d"], // too many aliases to look up
  ["GET", "/ords/x/..;/wwv_flow.show?p_flow_id=4550"],
];
for (const [method, path] of apexOwnAppRequests) {
  test(`blocks APEX's own app via ${method} ${path}`, async () => {
    const { status, reachedOrigin } = await send(path, { method });
    assert.equal(status, 404);
    assert.equal(reachedOrigin, false);
  });
}

test("blocks APEX's own apps named in form posts, URL-encoded or multipart", async () => {
  for (const init of [
    form("p_flow_id=4550&p_flow_step_id=1&p_request=LOGIN"),
    form("p_flow_id=sql-workshop&p_flow_step_id=1"),
    form("x=1&p_flow_id=4000"),
    multipart({ p_flow_id: "4000", p_flow_step_id: "1500" }),
    multipart({ p_flow_id: "workspace-sign-in" }),
  ]) {
    for (const path of ["/ords/wwv_flow.accept", "/ords/wwv_flow.ajax", "/ords/wwv_flow.accept?p_context=my-app/home/1"]) {
      const { status, reachedOrigin } = await send(path, init.body instanceof FormData ? multipart(Object.fromEntries(init.body)) : { ...init });
      assert.equal(status, 404, `${path} ${init.body}`);
      assert.equal(reachedOrigin, false, `${path} ${init.body}`);
    }
  }
});

test("customer apps keep working through the shared endpoints, by number or alias, with their form intact", async () => {
  for (const path of ["/ords/wwv_flow.show?p_flow_id=100&p_flow_step_id=1", "/ords/f?p=my-app:1", "/ords/wwv_flow.js_messages?p_app_id=113"]) {
    const { reachedOrigin } = await send(path, { method: "GET" });
    assert.equal(reachedOrigin, true, path);
  }
  const body = "p_flow_id=113&p_flow_step_id=1&p_instance=123&p_json=%7B%7D";
  const { reachedOrigin, calls } = await send("/ords/wwv_flow.accept?p_context=my-app/home/123", form(body));
  assert.equal(reachedOrigin, true);
  assert.equal(new TextDecoder().decode(calls[0].body), body);
});

test("alias answers are remembered, and asked without the visitor's cookies", async () => {
  let { calls } = await send("/ords/f?p=remembered-app:1", { method: "GET", headers: { cookie: "ORA_WWV_APP_100=secret" } });
  assert.equal(calls.aliasChecks.length, 1);
  assert.equal(calls.aliasChecks[0].url.pathname, "/ords/r/apex/remembered-app");
  assert.equal(calls.aliasChecks[0].headers.get("cookie"), null);
  ({ calls } = await send("/ords/f?p=remembered-app:2", { method: "GET" }));
  assert.equal(calls.aliasChecks.length, 0, "not asked again");
  assert.equal(calls.length, 1);
});

test("when the origin can't answer an alias check, the request is refused, and asked again next time", async () => {
  globalThis.fetch = async () => { throw new Error("origin down"); };
  const res = await worker.fetch(request("/ords/f?p=flaky-app:1"), settings({ BLOCK_PATHS: RECOMMENDED }));
  assert.equal(res.status, 404);
  const { reachedOrigin, calls } = await send("/ords/f?p=flaky-app:1", { method: "GET" });
  assert.equal(calls.aliasChecks.length, 1);
  assert.equal(reachedOrigin, true);
});

test("form posts that can't be checked are refused", async () => {
  const r = await send("/ords/wwv_flow.accept", { method: "POST", body: "p_flow_id=4550", headers: { "content-type": "text/plain" } });
  assert.equal(r.status, 404);
  assert.equal(r.reachedOrigin, false);
});

test("large submits are checked as they pass: a customer app's go through whole, APEX's own are refused", async () => {
  const big = "x".repeat(11 * 1024 * 1024);
  let r = await send("/ords/wwv_flow.accept", form(`p_flow_id=100&big=${big}`));
  assert.equal(r.status, 200);
  assert.equal(r.calls[0].body.length, 11 * 1024 * 1024 + 18);
  r = await send("/ords/wwv_flow.accept", form(`p_flow_id=100&big=${big}&p_flow_id=4550`));
  assert.equal(r.status, 404);
  assert.equal(r.reachedOrigin, false);
});

test("large uploads to a customer app's own pages aren't held up", async () => {
  const { reachedOrigin } = await send("/ords/r/ws/my-app/upload", form("file=" + "x".repeat(11 * 1024 * 1024)));
  assert.equal(reachedOrigin, true);
});

test("APEX's own apps through the shared endpoints are only blocked when App Builder (/ords/r/apex) is", async () => {
  for (const path of ["/ords/wwv_flow.show?p_flow_id=4550", "/ords/f?p=workspace-sign-in:1"]) {
    const { reachedOrigin, calls } = await send(path, { method: "GET" }, ["/ords/sql-developer"]);
    assert.equal(reachedOrigin, true, path);
    assert.equal(calls.aliasChecks.length, 0, `${path}: no alias checks needed`);
  }
});

test("custom entries with * match exactly one segment", async () => {
  await assertBlocked("/ords/hr/partner-api/orders", ["/ords/*/partner-api"]);
  await assertAllowed("/ords/hr/orders/partner-api", ["/ords/*/partner-api"]);
});
