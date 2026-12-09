// ORDS rejects cross-site form posts by checking Origin (ORDS-13002). The worker must translate Origin and
// Referer for its OWN pages only; anything another site sends must reach ORDS unchanged so it's rejected.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, respondWith, request, ORIGIN, PROXY, LOCAL, silenceLogs } from "./helpers.js";

silenceLogs();

async function send(headers, base = PROXY) {
  const calls = fakeFetch(respondWith());
  await worker.fetch(request("/ords/r/ws/app/wwv_flow.accept", { base, method: "POST", body: "a=1", headers }), settings());
  return calls[0].headers;
}

test("own site's Origin and Referer are translated to the origin", async () => {
  const sent = await send({ Origin: PROXY, Referer: `${PROXY}/ords/r/ws/app/home?session=1` });
  assert.equal(sent.get("origin"), `https://${ORIGIN}`); // no trailing slash
  assert.equal(sent.get("referer"), `https://${ORIGIN}/ords/r/ws/app/home?session=1`);
});

test("local dev Origin is translated too, without keeping the port", async () => {
  const sent = await send({ Origin: LOCAL, Referer: `${LOCAL}/ords/x` }, LOCAL);
  assert.equal(sent.get("origin"), `https://${ORIGIN}`);
  assert.equal(sent.get("referer"), `https://${ORIGIN}/ords/x`);
});

test("another site's Origin and Referer pass through unchanged", async () => {
  const sent = await send({ Origin: "https://evil.example", Referer: "https://evil.example/attack" });
  assert.equal(sent.get("origin"), "https://evil.example");
  assert.equal(sent.get("referer"), "https://evil.example/attack");
});

test("a sibling subdomain is treated as another site", async () => {
  const sent = await send({ Origin: "https://blog.yourdomain.com" });
  assert.equal(sent.get("origin"), "https://blog.yourdomain.com");
});

test('Origin "null" (sandboxed frames, privacy redirects) passes through unchanged', async () => {
  const sent = await send({ Origin: "null" });
  assert.equal(sent.get("origin"), "null");
});

test("no Origin header is invented when the browser sent none", async () => {
  const sent = await send({});
  assert.equal(sent.has("origin"), false);
});
