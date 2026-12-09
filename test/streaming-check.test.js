// Form submits to APEX's shared endpoints (wwv_flow.accept, .ajax...) are checked as they stream through to
// the database, with no size limit: the fields naming an app are read on the way, however the body is split
// into chunks, with the same results as reading the whole form; the last chunk is held back until the check
// passes, so a refused submit never reaches the database whole.
import { test } from "node:test";
import assert from "node:assert/strict";
import { worker, settings, fakeFetch, respondWith, request, bytesOf, ORIGIN, silenceLogs } from "./helpers.js";

silenceLogs();

// ALLOW_PATHS with one app: a submit is let through only if every app it names is "my-app" or 113.
const ONE_APP = ["/ords/r/myws/my-app", "/ords/r/myws/113"];
const LISTED = ["my-app", "113"];
const BLOCK = ["/ords/r/apex"];
const URLENCODED = "application/x-www-form-urlencoded";
const ACCEPT = "/ords/wwv_flow.accept";

const encode = (piece) => (typeof piece === "string" ? new TextEncoder().encode(piece) : piece);
const concat = (...pieces) => {
  const parts = pieces.map(encode);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, (at += p.length) - p.length);
  return out;
};

// A body that arrives in these pieces.
function streamOf(pieces) {
  const queue = pieces.map(encode);
  return new ReadableStream({
    pull(controller) {
      if (queue.length) controller.enqueue(queue.shift());
      else controller.close();
    },
  });
}

// `bytes` cut into pieces: whole, at each of `cuts`, or byte by byte ("bytes").
function split(bytes, cuts) {
  if (cuts === "bytes") return Array.from(bytes, (b) => new Uint8Array([b]));
  const pieces = [];
  let from = 0;
  for (const cut of [...cuts, bytes.length]) {
    pieces.push(bytes.slice(from, cut));
    from = cut;
  }
  return pieces;
}

async function submit(env, path, bytes, { type = URLENCODED, cuts = [], headers = {} } = {}) {
  const calls = fakeFetch(respondWith());
  const init = { method: "POST", body: streamOf(split(bytes, cuts)), headers: { "content-type": type, ...headers } };
  const res = await worker.fetch(request(path, init), env);
  return { status: res.status, calls, served: calls.length === 1 };
}

// Every way of cutting a short body into two pieces, plus byte by byte and whole.
const cutsOf = (bytes) => [[], "bytes", ...Array.from({ length: bytes.length - 1 }, (_, i) => [i + 1])];

// --- The same results as reading the whole form (the old way: URLSearchParams / Response.formData())

function appFrom(key, value) {
  const name = key.toLowerCase();
  const app = name === "p_flow_id" || name === "p_app_id" ? value : name === "p_context" ? value.split("/")[0] : null;
  return app === null ? null : app.trim().toLowerCase();
}
function oldVerdict(fields) {
  const apps = fields.map(([k, v]) => appFrom(k, v)).filter((app) => app !== null);
  return apps.length > 0 && apps.every((app) => LISTED.includes(app));
}

const urlEncodedBodies = [
  "p_flow_id=113",
  "p_flow_id=114",
  "P_FLOW_ID=113&p_flow_step_id=1",
  "P_Flow_Id=114&p_flow_step_id=1",
  "p_flow_id=113&p_flow_id=114",
  "p_flow_id=113&p_context=my-app/home/1",
  "p_flow_id=113&p_context=other-app/home/1",
  "p_context=my-app%2Fhome",
  "p_context=other%2Dapp%2Fhome",
  "p%5Fflow%5Fid=114&p_flow_id=113",
  "%70%5F%66%6C%6F%77%5F%69%64=114&p_flow_id=113", // every character encoded: 27 bytes
  "%70%5F%66%6C%6F%77%5F%69%64=113",
  "p_flow_id=113&%EF%BB%BFp_flow_id=114", // an encoded byte order mark is part of the name
  "﻿p_flow_id=114", // a real one at the start is dropped
  "﻿p_flow_id=113",
  "p_flow_id=113&﻿p_flow_id=114", // but not later on
  "p_flow_id=+113+",
  "p_flow_id=11%33",
  "p_flow_id=MY-APP",
  "p_flow_id=113=114",
  "p_flow_id",
  "p_flow_id=",
  "p_flow_id=113&p_app_id",
  "=113&p_flow_id=113",
  "&&p_flow_id=113&&",
  "p_flow_id=113&x=%E2%82",
  "p_flow_id=%E2%82%AC",
  "p_flow_id_and_then_a_long_name=114&p_flow_id=113",
  "p_flow_idx=114&p_flow_id=113",
  "p=114&p_flow_id=113", // "p" only names an app on f?p
  "x=1&p_app_id=114",
  "p_flow_step_id=1",
  "",
];

for (const body of urlEncodedBodies) {
  test(`URL-encoded ${JSON.stringify(body)}: same result as reading the whole form, however it's split`, async () => {
    const bytes = encode(body);
    const expected = oldVerdict([...new URLSearchParams(new TextDecoder().decode(bytes))]);
    for (const cuts of bytes.length ? cutsOf(bytes) : [[]]) {
      const { status, served, calls } = await submit(settings({ ALLOW_PATHS: ONE_APP }), ACCEPT, bytes, { cuts });
      assert.equal(served, expected, `cut at ${JSON.stringify(cuts)}`);
      assert.equal(status, expected ? 200 : 404);
      if (served) assert.deepEqual(calls[0].body, bytes, "forwarded byte for byte");
    }
  });
}

test("invalid UTF-8 between fields reads like the whole form decoded", async () => {
  for (const bytes of [concat("x=", new Uint8Array([0xff, 0xe2]), "&p_flow_id=113"), concat(new Uint8Array([0xe2]), "&p_flow_id=113")]) {
    const expected = oldVerdict([...new URLSearchParams(new TextDecoder().decode(bytes))]);
    for (const cuts of cutsOf(bytes)) {
      assert.equal((await submit(settings({ ALLOW_PATHS: ONE_APP }), ACCEPT, bytes, { cuts })).served, expected);
    }
  }
});

// Multipart, as Node's FormData sends it.
async function multipartBody(entries) {
  const form = new FormData();
  for (const [name, value, filename] of entries) {
    if (filename === undefined) form.append(name, value);
    else form.append(name, new Blob([value]), filename);
  }
  const res = new Response(form);
  return { bytes: await bytesOf(res), type: res.headers.get("content-type") };
}

const multipartForms = [
  [["p_flow_id", "113"]],
  [["p_flow_id", "114"]],
  [["P_FLOW_ID", "113"], ["p_json", "{}"]],
  [["p_flow_id", "113"], ["p_context", "other-app/home/1"]],
  [["p_flow_id", " my-app "]],
  [["p_flow_id", "﻿113"]],
  [["upload", "file contents\r\n--not-the-boundary\r\n", "a.txt"], ["p_flow_id", "113"]],
  [["upload", "file contents", "a.txt"], ["p_flow_id", "114"]],
  [["p_flow_id", "113"], ["upload", "file contents", "a.txt"], ["p_app_id", "114"]],
  [["x", "p_flow_id=114"], ["p_flow_id", "113"]],
  [["p_flow_step_id", "1"]],
];

for (const entries of multipartForms) {
  test(`multipart ${JSON.stringify(entries)}: same result as reading the whole form, however it's split`, async () => {
    const { bytes, type } = await multipartBody(entries);
    const form = await new Response(bytes, { headers: { "content-type": type } }).formData();
    const expected = oldVerdict([...form].filter(([, v]) => typeof v === "string"));
    for (const cuts of [[], "bytes", ...Array.from({ length: 40 }, (_, i) => [Math.floor(((i + 1) * bytes.length) / 41)])]) {
      const { served, calls } = await submit(settings({ ALLOW_PATHS: ONE_APP }), ACCEPT, bytes, { type, cuts });
      assert.equal(served, expected, `cut at ${JSON.stringify(cuts)}`);
      if (served) assert.deepEqual(calls[0].body, bytes);
    }
  });
}

// --- Large submits

test("a 20 MB+ upload for a customer app passes through whole, with App Builder hidden", async () => {
  const file = new Uint8Array(21 * 1024 * 1024);
  for (let i = 0; i < file.length; i += 4096) file[i] = i % 251; // not all zeros
  const { bytes, type } = await multipartBody([["p_flow_id", "113"], ["p_flow_step_id", "1"], ["F1", file, "big.bin"], ["p_request", "UPLOAD"]]);
  const cuts = Array.from({ length: Math.floor(bytes.length / 65536) }, (_, i) => (i + 1) * 65536);
  const { status, calls } = await submit(settings({ BLOCK_PATHS: BLOCK }), ACCEPT, bytes, { type, cuts });
  assert.equal(status, 200);
  assert.equal(calls[0].body.length, bytes.length);
  assert.deepEqual(calls[0].body, bytes);
});

test("a 20 MB+ URL-encoded submit for a listed app passes through whole", async () => {
  const bytes = encode(`p_flow_id=113&p_json=${"a%2B".repeat(6 * 1024 * 1024)}&p_context=my-app/home/1`);
  const cuts = Array.from({ length: Math.floor(bytes.length / 65536) }, (_, i) => (i + 1) * 65536);
  const { served, calls } = await submit(settings({ ALLOW_PATHS: ONE_APP }), ACCEPT, bytes, { cuts });
  assert.ok(served);
  assert.equal(calls[0].body.length, bytes.length);
});

test("an app field after a large file part is still found", async () => {
  const { bytes, type } = await multipartBody([["F1", new Uint8Array(5 * 1024 * 1024).fill(0x0d), "crs.bin"], ["p_flow_id", "4550"]]);
  const cuts = Array.from({ length: 80 }, (_, i) => (i + 1) * 65536);
  const { status, served } = await submit(settings({ BLOCK_PATHS: BLOCK }), ACCEPT, bytes, { type, cuts });
  assert.equal(status, 404);
  assert.equal(served, false);
});

// --- Several app fields, aliases

test("every app field counts, by number or alias", async () => {
  const env = settings({ BLOCK_PATHS: BLOCK });
  for (const [body, ok] of [
    ["p_flow_id=113&p_context=app-builder/home/1", false],
    ["p_flow_id=113&p_app_id=4000", false],
    ["p_flow_id=113&p_flow_id=113", true],
    ["p_flow_id=113&p_context=unseen-app/home", false], // an alias not yet known can't be looked up mid-stream
    ["p_flow_id=workspace-sign-in", false],
    ["p_flow_id=a&p_app_id=b&p_context=c/1&p_flow_id=d", false], // too many aliases to look up
  ]) {
    assert.equal((await submit(env, ACCEPT, encode(body), { cuts: "bytes" })).served, ok, body);
  }
});

// A lookup from inside the stream hangs the Workers runtime (seen with wrangler dev), so aliases are only ever
// looked up before the form starts streaming: from the address, as real APEX submits name their alias there.
test("aliases are looked up from the address before streaming, never from inside the form", async () => {
  const env = settings({ BLOCK_PATHS: BLOCK });
  const calls = fakeFetch(respondWith());
  const res = await worker.fetch(
    request(`${ACCEPT}?p_context=known-app/home/1`, { method: "POST", body: "p_flow_id=113&p_context=known-app/home/1", headers: { "content-type": "application/x-www-form-urlencoded" } }),
    env,
  );
  assert.equal(res.status, 200, "the address's alias was looked up, so the same alias in the form passes");
  assert.equal(calls.aliasChecks.length, 1);
  assert.equal(calls.aliasChecks[0].url.pathname, "/ords/r/apex/known-app");

  const calls2 = fakeFetch(respondWith());
  const res2 = await worker.fetch(
    request(ACCEPT, { method: "POST", body: "p_flow_id=never-seen-app", headers: { "content-type": "application/x-www-form-urlencoded" } }),
    env,
  );
  assert.equal(res2.status, 404, "an unknown alias only in the form is refused");
  assert.equal(calls2.aliasChecks.length, 0, "and not looked up while the form streams");
  assert.equal(calls2.length, 0);
});

test("app fields named in the address and the form are checked together", async () => {
  const env = settings({ ALLOW_PATHS: ONE_APP });
  assert.equal((await submit(env, `${ACCEPT}?p_context=my-app/home/1`, encode("p_flow_id=114"))).served, false);
  assert.equal((await submit(env, `${ACCEPT}?p_context=my-app/home/1`, encode("p_flow_id=113"))).served, true);
});

test("an app the address names is refused before anything is sent to the database", async () => {
  let fetched = 0;
  globalThis.fetch = async () => (fetched++, new Response("ok"));
  const init = { method: "POST", body: streamOf(["p_flow_id=113"]), headers: { "content-type": URLENCODED } };
  const res = await worker.fetch(request(`${ACCEPT}?p_context=other-app/home/1`, init), settings({ ALLOW_PATHS: ONE_APP }));
  assert.equal(res.status, 404);
  assert.equal(fetched, 0);
});

// --- Malformed bodies: refused, as the database might read them differently

test("forms that can't be read are refused", async () => {
  const env = settings({ BLOCK_PATHS: BLOCK });
  const { bytes, type } = await multipartBody([["p_flow_id", "113"]]);
  const boundary = type.split("boundary=")[1];
  const part = (headers, value = "113") => `--${boundary}\r\n${headers}\r\n\r\n${value}\r\n`;
  const end = `--${boundary}--\r\n`;
  const cases = [
    ["no closing boundary", bytes.slice(0, -10), type],
    ["something before the first boundary", concat("preamble\r\n", bytes), type],
    ["data after the closing boundary", concat(bytes, "p_flow_id=4550"), type],
    ["no boundary in its type", bytes, "multipart/form-data"],
    ["two boundaries in its type", bytes, `${type}; boundary=x`],
    ["a part with no Content-Disposition", encode(part("Content-Type: text/plain") + end), type],
    ["a part with no name", encode(part('Content-Disposition: form-data; filename="a"') + end), type],
    ["a name with a backslash", encode(part('Content-Disposition: form-data; name="p_flow\\_id"') + end), type],
    ["name*=", encode(part("Content-Disposition: form-data; name=x; name*=UTF-8''p_flow_id") + end), type],
    ["a repeated name", encode(part('Content-Disposition: form-data; name="x"; name="p_flow_id"') + end), type],
    ["a folded header", encode(part('Content-Disposition: form-data;\r\n name="p_flow_id"') + end), type],
    ["a lone LF hiding a second header", encode(part('X-Note: a\nContent-Disposition: form-data; name="p_flow_id"\r\nContent-Disposition: form-data; name="x"') + end), type],
    ["a space in a header name", encode(part('Content-Disposition : form-data; name="p_flow_id"') + end), type],
    ["an app field sent as a file", encode(part('Content-Disposition: form-data; name="p_flow_id"; filename="a.txt"') + end), type],
    ["headers too long", encode(part(`Content-Disposition: form-data; name="x"\r\nX-Pad: ${"a".repeat(20000)}`) + end), type],
    ["a 5,000-digit p_flow_id", encode(`p_flow_id=${"1".repeat(5000)}`), URLENCODED],
    ["51 different apps", encode(Array.from({ length: 51 }, (_, i) => `p_flow_id=${100 + i}`).join("&")), URLENCODED],
    ["text/plain", encode("p_flow_id=113"), "text/plain"],
    ["no content type", encode("p_flow_id=113"), ""],
  ];
  for (const [name, body, contentType] of cases) {
    const { status, served } = await submit(env, ACCEPT, body, { type: contentType, cuts: [Math.floor(body.length / 2)] });
    assert.equal(status, 404, name);
    assert.equal(served, false, name);
  }
});

test("the same shapes are fine when they're well-formed", async () => {
  const env = settings({ BLOCK_PATHS: BLOCK });
  const b = "XyZ-boundary";
  const type = `multipart/form-data; boundary="${b}"`;
  for (const body of [
    `--${b}\r\ncontent-disposition: FORM-DATA; NAME=p_flow_id\r\n\r\n113\r\n--${b}--\r\n`,
    `--${b}\r\nContent-Disposition: form-data; name="F1"; filename="p_flow_id"\r\nContent-Type: text/plain\r\n\r\n4550\r\n--${b}--`,
    `--${b}\r\nContent-Disposition: form-data; name="x"\r\n\r\n\r\n--${b}\r\nContent-Disposition: form-data; name="p_flow_id"\r\n\r\n113\r\n--${b}--\r\n`,
  ]) {
    assert.equal((await submit(env, ACCEPT, encode(body), { type, cuts: "bytes" })).served, true, body);
  }
});

test("a long p_context is fine when the app's name ends early in it", async () => {
  const env = settings({ ALLOW_PATHS: ONE_APP });
  assert.equal((await submit(env, ACCEPT, encode(`p_context=my-app/${"x".repeat(10000)}`))).served, true);
  assert.equal((await submit(env, ACCEPT, encode(`p_context=my-app${"x".repeat(10000)}/1`))).served, false);
});

test("an empty body names no app, whatever its type", async () => {
  const env = settings({ BLOCK_PATHS: BLOCK });
  for (const type of ["text/plain", "multipart/form-data", URLENCODED]) {
    assert.equal((await submit(env, ACCEPT, new Uint8Array(0), { type })).served, true, type);
  }
});

// --- What the database receives when a submit is refused

test("a refused submit never reaches the database whole: its last chunk is held back", async () => {
  const pieces = ["p_flow_step_id=1&", "x=", "a".repeat(1000), "&p_flow_id=4550"];
  const total = pieces.join("").length;
  let received = 0;
  let failed = false;
  globalThis.fetch = async (url, init) => {
    const reader = init.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
      }
    } catch {
      failed = true;
      throw new TypeError("network connection lost");
    }
    return new Response("the database ran it");
  };
  const init = { method: "POST", body: streamOf(pieces), headers: { "content-type": URLENCODED } };
  const res = await worker.fetch(request(ACCEPT, init), settings({ BLOCK_PATHS: BLOCK }));
  assert.equal(res.status, 404);
  assert.ok(failed, "the stream to the database failed");
  assert.equal(received, total - pieces.at(-1).length, "everything but the last chunk");
});

test("a refusal sends no ALERT_NTFY alert and shows no ERROR_PAGE", async () => {
  const calls = fakeFetch(respondWith());
  const pending = [];
  const init = { method: "POST", body: streamOf(["p_flow_id=4550"]), headers: { "content-type": URLENCODED, "sec-fetch-mode": "navigate" } };
  const env = settings({ BLOCK_PATHS: BLOCK, ALERT_NTFY: "https://ntfy.sh/test-streaming-refusal", ERROR_PAGE: true });
  const res = await worker.fetch(request(ACCEPT, init), env, { waitUntil: (p) => pending.push(p) });
  await Promise.all(pending);
  assert.equal(res.status, 404);
  assert.equal(await res.text(), "Not found");
  assert.equal(calls.length, 0, "nothing sent to the database or to ntfy");
});

test("compressed submits are refused", async () => {
  for (const encoding of ["gzip", "br", "deflate, gzip"]) {
    const { status, served } = await submit(settings({ BLOCK_PATHS: BLOCK }), ACCEPT, encode("x"), { headers: { "content-encoding": encoding } });
    assert.equal(status, 415, encoding);
    assert.equal(served, false);
  }
  const { served } = await submit(settings({ BLOCK_PATHS: BLOCK }), ACCEPT, encode("p_flow_id=113"), { headers: { "content-encoding": "identity" } });
  assert.equal(served, true);
});

test("on Cloudflare the checked body keeps its Content-Length (FixedLengthStream)", async () => {
  const lengths = [];
  globalThis.FixedLengthStream = class extends TransformStream {
    constructor(length) {
      super();
      lengths.push(length);
    }
  };
  try {
    const body = encode("p_flow_id=113&p_flow_step_id=1");
    const { served, calls } = await submit(settings({ BLOCK_PATHS: BLOCK }), ACCEPT, body, { headers: { "content-length": String(body.length) } });
    assert.equal(served, true);
    assert.deepEqual(lengths, [body.length]);
    assert.deepEqual(calls[0].body, body);
    await submit(settings({ BLOCK_PATHS: BLOCK }), ACCEPT, body); // no length given: sent chunked
    assert.equal(lengths.length, 1);
  } finally {
    delete globalThis.FixedLengthStream;
  }
});

test("submits to a customer app's own pages aren't checked or touched", async () => {
  const { calls } = await submit(settings({ BLOCK_PATHS: BLOCK, ALLOW_PATHS: ONE_APP }), "/ords/r/myws/my-app/upload", encode("p_flow_id=4550"), { cuts: "bytes" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.host, ORIGIN);
});
