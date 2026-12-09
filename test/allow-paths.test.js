// ALLOW_PATHS: only the listed apps and APIs are served on the proxy's domain. APEX's shared endpoints
// (/ords/wwv_flow.accept, .ajax, .show...) serve every app, so they're only let through for the listed apps,
// whether the app is named in the address or in a submitted form.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, respondWith, request, silenceLogs } from "./helpers.js";

silenceLogs();

// One app, listed by its address (alias) and its number, the way the README describes.
const ONE_APP = ["/ords/r/myws/my-app", "/ords/r/myws/113"];

// No default for allowPaths: tests pass undefined on purpose to mean "setting missing".
async function outcome(path, allowPaths, init = {}) {
  const calls = fakeFetch(respondWith());
  const res = await worker.fetch(request(path, init), settings({ ALLOW_PATHS: allowPaths }));
  return { status: res.status, calls };
}

async function assertRefused(path, allowPaths, init) {
  const { status, calls } = await outcome(path, allowPaths, init);
  assert.equal(status, 404, `${path} should be refused`);
  assert.equal(calls.length, 0, `${path} must not reach the origin`);
}

async function assertServed(path, allowPaths, init) {
  const { calls } = await outcome(path, allowPaths, init);
  assert.equal(calls.length, 1, `${path} should be proxied`);
  return calls[0];
}

const form = (fields, contentType = "application/x-www-form-urlencoded; charset=UTF-8") => ({
  method: "POST",
  headers: { "content-type": contentType },
  body: new URLSearchParams(fields).toString(),
});

function multipart(fields) {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.append(key, value);
  return { method: "POST", body };
}

// What the listed app's pages actually request (taken from a real APEX 26.1 page).
const appPaths = [
  "/ords/r/myws/my-app/home",
  "/ords/r/myws/my-app/home?session=123",
  "/ords/r/myws/my-app/manifest.json?v=26.1.5-1&lang=en",
  "/ords/r/myws/113/files/static/v413/icons/app-icon-192.png",
  "/ords/r/myws/113/files/theme/42/v64/1360959280316855639.css",
  "/ORDS/R/MYWS/My-App/home",
  "/i/26.1.5/app_ui/css/Core.min.css?v=26.1.5",
  "/ords/wwv_flow.js_messages?p_app_id=113&p_lang=en&p_version=26.1.5-1",
  "/ords/wwv_flow.js_dialogs?p_app_id=113&p_version=26.1.5-1",
  "/ords/wwv_flow.show?p_flow_id=113&p_flow_step_id=1&p_instance=123",
  "/ords/apex_authentication.logout?p_app_id=113&p_session_id=123",
  "/ords/apex_authentication.callback?state=x&code=y", // social sign-in names no app; its state is tied to the session
  "/ords/f?p=113:1:123",
  "/ords/f?p=MY-APP:1",
];
for (const path of appPaths) test(`serves the listed app's ${path}`, () => assertServed(path, ONE_APP));

test("serves the listed app's page submit and AJAX calls, form-encoded and multipart", async () => {
  await assertServed("/ords/wwv_flow.accept?p_context=my-app/home/123", ONE_APP, form({ p_flow_id: "113", p_flow_step_id: "1", p_instance: "123" }));
  await assertServed("/ords/wwv_flow.ajax?p_context=my-app/home/123", ONE_APP, form({ p_flow_id: "113", p_request: "PLUGIN=x" }));
  await assertServed("/ords/wwv_flow.accept?p_context=my-app/home/123", ONE_APP, multipart({ p_flow_id: "113", p_json: "{}" }));
});

test("the submitted body still reaches the database intact after being checked", async () => {
  const body = new URLSearchParams({ p_flow_id: "113", p_json: '{"x":"é"}' }).toString();
  const call = await assertServed("/ords/wwv_flow.accept?p_context=my-app/home/1", ONE_APP, form({ p_flow_id: "113", p_json: '{"x":"é"}' }));
  assert.equal(new TextDecoder().decode(call.body), body);
});

const otherApps = [
  "/ords/r/myws/other-app/home",
  "/ords/r/otherws/my-app/home", // same alias in another workspace
  "/ords/r/myws/114/files/static/v1/x.png",
  "/ords/r/myws/my-app-old/home", // whole segments only
  "/ords/r/apex/workspace-sign-in/oracle-apex-sign-in",
  "/ords/sql-developer",
  "/ords/_/landing",
  "/ords/admin/_sdw/",
  "/ords/admin/sign-in/",
  "/ords/hr/employees/",
  "/graphstudio/",
  "/ords/",
  "/favicon.ico",
  "/ords/wwv_flow.show?p_flow_id=4000&p_flow_step_id=1",
  "/ords/wwv_flow.js_messages?p_app_id=4550",
  "/ords/f?p=4550:1",
  "/ords/f?p=114:1",
  "/ords/f?p=OTHER-APP",
  "/ords/f",
  "/ords/wwv_flow.show", // names no app
  "/ords/wwv_flow.js_messages?p_app_id=113&p_app_id=4550", // every app named must be listed
  "/ords/wwv_flow.js_messages?P_APP_ID=4550",
  "/ords/wwv_flow.js_messages?p_app_id=113,4550",
  "/ords/my_pkg.my_proc?p_flow_id=113", // only APEX's own shared endpoints, not any procedure
  "/ords/r/myws/my-app/..;/..;/..;/sql-developer", // escapes the app, as the database would read it
  "/ords/r/myws/my-app/..%2f..%2f..%2fsql-developer",
  "/i/..;/ords/r/apex/x",
  "/ords/wwv_flow.show;x/..;/..;/sql-developer",
];
for (const path of otherApps) test(`refuses ${path}`, () => assertRefused(path, ONE_APP));

test("refuses page submits and AJAX calls for any other app, however they're sent", async () => {
  // App Builder's workspace sign-in (4550) submitted through the listed app's address
  await assertRefused("/ords/wwv_flow.accept?p_context=my-app/home/1", ONE_APP, form({ p_flow_id: "4550", p_flow_step_id: "1" }));
  await assertRefused("/ords/wwv_flow.accept?p_context=my-app/home/1", ONE_APP, form({ p_flow_id: "113", P_FLOW_ID: "4550" }));
  await assertRefused("/ords/wwv_flow.accept?p_context=my-app/home/1", ONE_APP, multipart({ p_flow_id: "4550" }));
  await assertRefused("/ords/wwv_flow.accept?p_context=other-app/home/1", ONE_APP, form({ p_flow_id: "113" }));
  await assertRefused("/ords/wwv_flow.accept", ONE_APP, form({ p_flow_step_id: "1" })); // names no app
  await assertRefused("/ords/wwv_flow.ajax?p_context=my-app/home/1", ONE_APP, form({ p_flow_id: "4.55e3" }));
  // A body the database might read as a form but that isn't sent as one can't be checked
  await assertRefused("/ords/wwv_flow.accept?p_context=my-app/home/1", ONE_APP, form({ p_flow_id: "4550" }, "text/plain"));
  await assertRefused("/ords/wwv_flow.accept?p_context=my-app/home/1", ONE_APP, { method: "POST", body: "p_flow_id=4550" });
});

test("a large submit is checked as it passes, with no size limit of its own", async () => {
  const big = (app) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `p_flow_id=${app}&x=` + "a".repeat(11 * 1024 * 1024) });
  const call = await assertServed("/ords/wwv_flow.accept?p_context=my-app/home/1", ONE_APP, big("113"));
  assert.equal(call.body.length, 11 * 1024 * 1024 + 16);
  await assertRefused("/ords/wwv_flow.accept?p_context=my-app/home/1", ONE_APP, big("114"));
});

test("large uploads to the listed app's own pages aren't held up by the check", async () => {
  const big = { method: "POST", headers: { "content-type": "application/octet-stream" }, body: "a".repeat(11 * 1024 * 1024) };
  const call = await assertServed("/ords/r/myws/my-app/upload", ONE_APP, big);
  assert.ok(call.init.body instanceof ReadableStream, "streamed, not buffered");
});

test("REST APIs are served only when listed", async () => {
  await assertRefused("/ords/hr/employees/", ONE_APP);
  await assertServed("/ords/hr/employees/7369", [...ONE_APP, "/ords/hr/employees"]);
  await assertRefused("/ords/hr/departments/", [...ONE_APP, "/ords/hr/employees"]);
});

test("a whole workspace, or a * in the app's place, lets every app in it use the shared endpoints", async () => {
  await assertServed("/ords/r/myws/any-app/home", ["/ords/r/myws"]);
  await assertServed("/ords/wwv_flow.accept?p_context=any-app/home/1", ["/ords/r/myws"], form({ p_flow_id: "999" }));
  await assertServed("/ords/wwv_flow.show?p_flow_id=999", ["/ords/r/myws/*"]);
  await assertRefused("/ords/r/otherws/any-app/home", ["/ords/r/myws"]);
});

test("only the listed REST API: APEX's shared endpoints are closed too", async () => {
  await assertRefused("/ords/wwv_flow.show?p_flow_id=113", ["/ords/hr/employees"]);
  await assertRefused("/ords/f?p=113", ["/ords/hr/employees"]);
});

test("an empty or missing list changes nothing", async () => {
  for (const allowPaths of [[], undefined, ""]) {
    await assertServed("/ords/r/otherws/x/home", allowPaths);
    await assertServed("/ords/wwv_flow.accept", allowPaths, form({ p_flow_id: "4550" }));
  }
});

test("a comma/space separated string works (setting made in the Cloudflare dashboard)", async () => {
  await assertServed("/ords/r/myws/113/files/x.png", "/ords/r/myws/my-app, /ords/r/myws/113");
  await assertRefused("/ords/r/myws/other-app/home", "/ords/r/myws/my-app /ords/r/myws/113");
});

test("BLOCK_PATHS still wins over ALLOW_PATHS", async () => {
  const calls = fakeFetch(respondWith());
  const res = await worker.fetch(request("/ords/r/myws/my-app/admin"), settings({ ALLOW_PATHS: ONE_APP, BLOCK_PATHS: ["/ords/r/myws/my-app/admin"] }));
  assert.equal(res.status, 404);
  assert.equal(calls.length, 0);
});

test("the bare address still redirects to ROOT_REDIRECT", async () => {
  fakeFetch(respondWith());
  const res = await worker.fetch(request("/"), settings({ ALLOW_PATHS: ONE_APP, ROOT_REDIRECT: "/ords/r/myws/my-app/home" }));
  assert.equal(res.status, 302);
});
