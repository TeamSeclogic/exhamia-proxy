// REDIRECTS: short addresses like "/login" sending visitors to a longer one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, respondWith, request, PROXY, silenceLogs } from "./helpers.js";

silenceLogs();

const SHORTCUTS = {
  "/login": "/ords/r/myws/my-app/login",
  "/help": "/ords/r/myws/my-app/help?lang=en",
  "/docs": "https://docs.example.com/guide",
};
const go = (path, overrides = {}) => worker.fetch(request(path), settings({ REDIRECTS: SHORTCUTS, ...overrides }));

test("a shortcut redirects to its page without contacting the database", async () => {
  const calls = fakeFetch(respondWith());
  const res = await go("/login");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `${PROXY}/ords/r/myws/my-app/login`);
  assert.equal(calls.length, 0);
});

test("a shortcut can send visitors to another website", async () => {
  fakeFetch(respondWith());
  const res = await go("/docs");
  assert.equal(res.headers.get("location"), "https://docs.example.com/guide");
});

test("shortcuts ignore letter case and a trailing slash", async () => {
  fakeFetch(respondWith());
  for (const path of ["/LOGIN", "/Login/", "/login//"]) {
    const res = await go(path);
    assert.equal(res.headers.get("location"), `${PROXY}/ords/r/myws/my-app/login`, path);
  }
});

test("a shortcut key written without the leading slash still works", async () => {
  fakeFetch(respondWith());
  const res = await go("/contact", { REDIRECTS: { contact: "/ords/r/myws/my-app/contact-us" } });
  assert.equal(res.headers.get("location"), `${PROXY}/ords/r/myws/my-app/contact-us`);
});

test("the visitor's query string is passed on, after the target's own", async () => {
  fakeFetch(respondWith());
  let res = await go("/login?next=home");
  assert.equal(res.headers.get("location"), `${PROXY}/ords/r/myws/my-app/login?next=home`);
  res = await go("/help?topic=a");
  assert.equal(res.headers.get("location"), `${PROXY}/ords/r/myws/my-app/help?lang=en&topic=a`);
});

test("a target's own query string is kept exactly when the visitor adds none", async () => {
  fakeFetch(respondWith());
  const res = await go("/old", { REDIRECTS: { "/old": "/ords/f?p=100:1" } });
  assert.equal(res.headers.get("location"), `${PROXY}/ords/f?p=100:1`);
});

test("only whole paths match: longer or shorter paths go to the database as normal", async () => {
  for (const path of ["/login/extra", "/log", "/ords/r/myws/my-app/login"]) {
    const calls = fakeFetch(respondWith());
    const res = await go(path);
    assert.equal(res.status, 200, path);
    assert.equal(calls[0].url.pathname, path, path);
  }
});

test("REDIRECTS typed into the dashboard as JSON text works too", async () => {
  fakeFetch(respondWith());
  const res = await go("/login", { REDIRECTS: JSON.stringify(SHORTCUTS) });
  assert.equal(res.headers.get("location"), `${PROXY}/ords/r/myws/my-app/login`);
});

test("an unreadable or empty REDIRECTS is ignored instead of breaking the site", async () => {
  for (const value of ["{not json", "", "   ", "[]", [], {}, null, undefined, 42]) {
    const calls = fakeFetch(respondWith());
    const res = await go("/login", { REDIRECTS: value });
    assert.equal(res.status, 200, String(value));
    assert.equal(calls.length, 1, String(value));
  }
});

test("an unusable target is skipped and the path goes to the database", async () => {
  for (const to of ["", "   ", 42, null, "javascript:alert(1)", "http://[bad", "/login", "/LOGIN/"]) {
    const calls = fakeFetch(respondWith());
    const res = await go("/login", { REDIRECTS: { "/login": to } });
    assert.equal(res.status, 200, String(to));
    assert.equal(calls.length, 1, String(to));
  }
});

test('"/" in REDIRECTS is ignored: the bare address is ROOT_REDIRECT\'s job', async () => {
  let calls = fakeFetch(respondWith());
  let res = await go("/", { REDIRECTS: { "/": "/ords/r/myws/other/home" } });
  assert.equal(res.status, 200);
  assert.equal(calls[0].url.pathname, "/");

  calls = fakeFetch(respondWith());
  res = await go("/", { ROOT_REDIRECT: "/ords/r/myws/my-app/home", REDIRECTS: { "/": "/ords/r/myws/other/home" } });
  assert.equal(res.headers.get("location"), `${PROXY}/ords/r/myws/my-app/home`);
  assert.equal(calls.length, 0);
});

test("ROOT_REDIRECT still works alongside REDIRECTS", async () => {
  fakeFetch(respondWith());
  const res = await go("/", { ROOT_REDIRECT: "/ords/r/myws/my-app/home" });
  assert.equal(res.headers.get("location"), `${PROXY}/ords/r/myws/my-app/home`);
});

test("shortcuts work with ALLOW_PATHS set, without being listed in it", async () => {
  fakeFetch(respondWith());
  const res = await go("/login", { ALLOW_PATHS: ["/ords/r/myws/my-app"] });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `${PROXY}/ords/r/myws/my-app/login`);
});

test("during maintenance a shortcut shows the maintenance answer, not a redirect", async () => {
  const calls = fakeFetch(respondWith());
  const res = await go("/login", { MAINTENANCE: true });
  assert.equal(res.status, 503);
  assert.equal(calls.length, 0);
});

test("on localhost a shortcut stays on localhost", async () => {
  fakeFetch(respondWith());
  const req = request("/login", { base: "http://localhost:8799" });
  const res = await worker.fetch(req, settings({ REDIRECTS: SHORTCUTS }));
  assert.equal(res.headers.get("location"), "http://localhost:8799/ords/r/myws/my-app/login");
});
