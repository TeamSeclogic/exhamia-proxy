// Every request must go to ORIGIN_HOST, whatever the path looks like. A path such as "//evil.site/x"
// once resolved to another host, which let anyone serve their own pages on the proxy's domain.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, respondWith, request, ORIGIN, silenceLogs } from "./helpers.js";

silenceLogs();

const trickyPaths = [
  "//evil.example/x",
  "///evil.example/x",
  "/\\evil.example/x",
  "/%2F%2Fevil.example/x",
  "/ords/r/app?next=//evil.example",
  "/ords/..//evil.example/x",
];

for (const path of trickyPaths) {
  test(`stays on the origin: ${path}`, async () => {
    const calls = fakeFetch(respondWith());
    await worker.fetch(request(path), settings());
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.host, ORIGIN);
  });
}

test("path and query are passed through unchanged", async () => {
  const calls = fakeFetch(respondWith());
  await worker.fetch(request("/ords/r/ws/app/home?session=1&x=a%20b"), settings());
  assert.equal(calls[0].url.href, `https://${ORIGIN}/ords/r/ws/app/home?session=1&x=a%20b`);
});
