// Shared helpers for the worker tests. No test touches the network: fetch() is replaced by a fake that
// plays both the Oracle origin and Oracle's CDN, and records every request the worker makes.

export { default as worker } from "../src/index.js";

export const ORIGIN = "origin.example.com";
export const PROXY = "https://apex.yourdomain.com";
export const LOCAL = "http://localhost:8799";

// Worker settings as wrangler.jsonc would pass them. Features are off unless a test turns them on,
// so each test only exercises what it's about.
export function settings(overrides = {}) {
  return { ORIGIN_HOST: ORIGIN, ROOT_REDIRECT: "", REWRITE_PAGE_LINKS: false, USE_ORACLE_CDN: false, BLOCK_PATHS: [], ...overrides };
}

// Aliases of APEX's own apps on the fake origin. With App Builder hidden, the worker asks the origin whether an
// alias is one of these (GET /ords/r/apex/<alias>, sent with no headers of its own); the fake answers like a
// real database does: a redirect for APEX's own apps, 404 for anything else.
export const APEX_OWN_ALIASES = ["app-builder", "workspace-sign-in", "sql-workshop"];
const isAliasCheck = (call) =>
  call.url.host === ORIGIN && call.init.headers === undefined && /^\/ords\/r\/apex\/[^/]+$/.test(call.url.pathname);

// Replace fetch. `handler(call)` returns the fake Response; `call` has url, init, headers and body (the bytes
// sent, or null). Like a real server, the fake reads a streamed body to the end before answering; if the stream
// fails part-way, the request never arrived whole, so fetch fails and the call isn't listed.
// Returns the list of calls so tests can inspect what the worker sent upstream. Alias checks are answered
// by the fake origin itself and listed separately, in calls.aliasChecks.
export function fakeFetch(handler) {
  const calls = [];
  calls.aliasChecks = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: new URL(String(url)), init, headers: new Headers(init.headers), body: null };
    if (isAliasCheck(call)) {
      calls.aliasChecks.push(call);
      const alias = call.url.pathname.split("/").pop();
      return APEX_OWN_ALIASES.includes(alias)
        ? new Response(null, { status: 302, headers: { location: `https://${ORIGIN}/ords/r/apex/${alias}/home` } })
        : new Response(null, { status: 404 });
    }
    if (init.body instanceof ReadableStream) call.body = await bytesOf(new Response(init.body));
    calls.push(call);
    return handler(call);
  };
  return calls;
}

// All of a body's bytes.
export async function bytesOf(body) {
  return new Uint8Array(await body.arrayBuffer());
}

// A fake origin that answers every request with the same body and headers.
export function respondWith(body = "ok", headers = { "content-type": "text/plain" }, status = 200) {
  return () => new Response(body, { status, headers });
}

// Build a request to the worker. The URL is set exactly as given, without the URL parser's clean-up,
// so tests can send raw paths like "//evil.example/" the way a hand-crafted HTTP request could.
// A ReadableStream body arrives in its chunks, as an upload does.
export function request(path, { base = PROXY, ...init } = {}) {
  if (init.body instanceof ReadableStream) init.duplex = "half";
  const req = new Request(`${base}/`, init);
  Object.defineProperty(req, "url", { value: base + path });
  return req;
}

// The worker logs blocked requests, CDN fallbacks and upstream failures; keep test output readable.
export function silenceLogs() {
  console.log = () => {};
}
