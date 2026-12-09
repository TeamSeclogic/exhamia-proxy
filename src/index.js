/**
 * Reverse proxy for ORDS on Oracle Autonomous Database.
 *
 * Copyright 2026 Pretius Limited
 * Author: Matt Mulvaney (https://www.linkedin.com/in/matt-mulvaney-541a659)
 * Licensed under the Apache License, Version 2.0 (see LICENSE or http://www.apache.org/licenses/LICENSE-2.0).
 * Distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND.
 *
 * Paths are passed through unchanged (https://<worker>/ords/... -> https://<origin>/ords/...)
 * so APEX/ORDS relative links keep working. Anything the origin emits that names its own
 * host (redirects, ORDS REST "links", page content) is rewritten to point back at the worker, and cookies
 * are kept on the worker's domain.
 */

// Text responses that may contain absolute origin URLs (e.g. ORDS AutoREST "links" arrays).
const REWRITABLE_TYPES = [
  "text/html",
  "text/css",
  "text/plain",
  "text/xml",
  "application/json",
  "application/problem+json",
  "application/javascript",
  "text/javascript",
  "application/xml",
];

// Oracle's public CDN for APEX static files. Same files as the database's /i/<version>/ folder.
const ORACLE_CDN = "https://static.oracle.com/cdn/apex/";
// A file every APEX page loads; used to check the CDN has a version before pointing browsers at it.
const CDN_PROBE_FILE = "apex_version.js";
// How long to wait before re-checking a version the CDN didn't have yet.
const CDN_RECHECK_MS = 10 * 60 * 1000;

// "/i/26.1.5/" as it appears in pages: plain, JSON-escaped ("\/i\/26.1.5\/"), JS-escaped ("\u002Fi\u002F26.1.5\u002F")
// or HTML-entity-encoded ("&#x2F;i&#x2F;26.1.5&#x2F;").
// Must not follow a path character, so "/ords/i/..." or "https://other.site/i/..." are left alone.
// Versions look like APEX's own (e.g. 26.1.5), so arbitrary numbers in page content are ignored.
const APEX_FILES_PATTERN = /(?<![\w.\-\\/])(\/|\\\/|\\u002[fF]|&#[xX]2[fF];|&#47;)i\1(\d{1,2}\.\d{1,2}\.\d{1,2})\1/g;

// version -> { ok, expires }. Per isolate; only settled results are stored, never in-flight promises,
// because Workers can't share I/O between requests.
const cdnStatus = new Map();
// Limits so page content can't make the worker probe the CDN endlessly or grow cdnStatus without bound.
// A real page only ever has one APEX version.
const CDN_MAX_PROBES_PER_RESPONSE = 3;
const CDN_MAX_TRACKED_VERSIONS = 50;

// Hop-by-hop / Cloudflare-added headers that should not be forwarded to the origin.
// "forwarded" too: the ADB front door routes on its host= value, so a client-supplied one gets a 404.
// The x-forwarded-*/x-original-* family: visitors must not be able to tell the origin what host, port
// or URL it is serving; only this worker sets forwarding headers.
const STRIP_REQUEST_HEADERS = [
  "host", "forwarded", "cf-connecting-ip", "cf-ipcountry", "cf-ray", "cf-visitor", "x-real-ip",
  "x-forwarded-host", "x-forwarded-port", "x-forwarded-server", "x-original-host", "x-host",
  "x-original-url", "x-rewrite-url",
  // Client-IP headers other than X-Forwarded-For (which this worker sets from Cloudflare's own value):
  // visitors could otherwise claim any IP to anything on the origin that reads these.
  "true-client-ip", "x-client-ip", "client-ip", "x-cluster-client-ip", "cf-connecting-ipv6",
  // ORIGIN_SECRET's header: only this worker may send it, so a visitor's copy is always removed.
  "x-proxy-secret",
];

// ORIGIN_SECRET is sent to the origin in this header, so the database can tell requests that came through
// this worker from ones sent straight to its oraclecloudapps.com address. It never goes anywhere else.
const SECRET_HEADER = "X-Proxy-Secret";
// Shorter secrets are refused: they could be guessed.
const MIN_SECRET_LENGTH = 16;

// ERROR_PAGE: shown to people opening a page while the database can't be reached or answers with a gateway
// error (e.g. an Always Free database that has stopped itself), instead of a bare "Bad gateway".
const GATEWAY_ERRORS = [502, 503, 504];
const GATEWAY_ERRORS_TEXT = { 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout" };
const DEFAULT_ERROR_MESSAGE = "This service is temporarily unavailable. Please try again in a few minutes.";
// How often the page tries again by itself.
const ERROR_PAGE_RETRY_SECONDS = 30;

// ALERT_NTFY: push a notification to an ntfy topic (https://ntfy.sh) when the database stops answering.
// At most one per topic per interval from each isolate, so an outage sends a handful (one from each Cloudflare
// server that sees it), not one per failed request.
const ALERT_INTERVAL_MS = 10 * 60 * 1000;
// ntfy topic URL -> when this isolate last sent to it.
const lastAlerts = new Map();

// This Worker's own HTTPS-only policy (one year, this address only: no includeSubDomains).
const HSTS = "max-age=31536000";

// Hostnames where plain http is allowed (wrangler dev).
const LOCAL_HOSTNAMES = ["localhost", "127.0.0.1", "[::1]"];

// Text responses larger than this are passed through unmodified instead of being read into memory
// for rewriting. Workers share an isolate's 128 MB between concurrent requests, so unbounded buffering
// lets a few large responses exhaust it for everyone.
const MAX_REWRITE_BYTES = 5 * 1024 * 1024;

export default {
  async fetch(request, env, ctx) {
    const incoming = new URL(request.url);
    const proxyHost = incoming.host;

    // ORIGIN_HOST is typed in by people setting this up, so accept a pasted URL ("https://host/ords/") and
    // fail clearly, rather than strangely, when it's missing or would make the Worker call itself.
    const originHost = originHostFrom(env.ORIGIN_HOST);
    if (!originHost || originHost === proxyHost.toLowerCase()) {
      console.log(`Setup incomplete: ORIGIN_HOST is ${originHost ? "this Worker's own address" : "missing or invalid"}`);
      return new Response(
        "This site isn't set up yet: ORIGIN_HOST must be set to your Oracle database's ORDS hostname " +
          "(e.g. abc123-mydb.adb.eu-frankfurt-1.oraclecloudapps.com). See the README.",
        { status: 500, headers: { "content-type": "text/plain" } },
      );
    }

    // A mistyped secret must fail clearly, not be sent altered (or not at all) and lock everyone out mysteriously.
    const originSecret = originSecretFrom(env.ORIGIN_SECRET);
    if (originSecret === null) {
      console.log(`Setup incomplete: ORIGIN_SECRET must be at least ${MIN_SECRET_LENGTH} characters, with no spaces`);
      return new Response(
        `This site isn't set up yet: ORIGIN_SECRET must be at least ${MIN_SECRET_LENGTH} characters long, using ` +
          "letters, numbers and punctuation only (no spaces). See the README.",
        { status: 500, headers: { "content-type": "text/plain" } },
      );
    }

    // Never serve over plain HTTP (sign-in forms would send passwords unencrypted). Local dev is exempt.
    const local = isLocalDev(request, incoming);
    if (incoming.protocol === "http:" && !local) {
      incoming.protocol = "https:";
      return Response.redirect(incoming.toString(), 301);
    }

    // MAINTENANCE: everyone except MAINTENANCE_ALLOW_IPS gets a "Down for maintenance" answer, without the
    // database being contacted (so no alerts either). Allowed visitors use the site as normal, to check it.
    const maintenance = maintenanceMessage(env.MAINTENANCE);
    if (maintenance !== null && !ipInList(request.headers.get("cf-connecting-ip"), parseList(env.MAINTENANCE_ALLOW_IPS))) {
      if (isPageVisit(request)) return errorPage(maintenance, local, { title: "Down for maintenance" });
      const headers = { "content-type": "text/plain", "cache-control": "no-store", "retry-after": String(ERROR_PAGE_RETRY_SECONDS) };
      return new Response("Down for maintenance", { status: 503, headers });
    }

    if (incoming.pathname === "/" && env.ROOT_REDIRECT) {
      try {
        return Response.redirect(new URL(env.ROOT_REDIRECT, incoming).toString(), 302);
      } catch {
        // A mistyped setting must not break the site: pass "/" to the database as if it were empty.
        console.log("ROOT_REDIRECT isn't a usable address; ignoring it");
      }
    }

    // REDIRECTS: short addresses like "/login" or "/help" that send visitors to a longer one.
    const shortcut = shortcutTarget(env.REDIRECTS, incoming);
    if (shortcut) return Response.redirect(shortcut, 302);

    // Cloudflare's ID for this request: logged, and shown on the error page, so a visitor's report can be
    // matched to the log line. Absent when testing locally.
    const ray = request.headers.get("cf-ray") ?? "";
    const rayNote = ray ? ` [ray ${ray}]` : "";
    const notFound = () => new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });

    // BLOCK_PATHS: hide admin tools (App Builder, Database Actions...) on this domain. A plain 404 gives
    // nothing away. They stay reachable on the origin's own oraclecloudapps.com address.
    const blockList = parseBlockPaths(env.BLOCK_PATHS);
    if (isBlocked(incoming, blockList)) {
      console.log(`Blocked ${request.method} ${incoming.pathname}${rayNote}`);
      return notFound();
    }

    // ALLOW_PATHS: when set, only the listed apps and APIs are served here; everything else is a 404.
    const allowList = parseAllowPaths(env.ALLOW_PATHS);
    const allowed = allowList ? allowListAnswer(incoming, allowList) : true;
    if (!allowed) {
      console.log(`Not in ALLOW_PATHS: ${request.method} ${incoming.pathname}${rayNote}`);
      return notFound();
    }

    // APEX's shared endpoints (/ords/wwv_flow.show, .accept, .ajax, f?p=...) serve any app on the database,
    // named in the query string or form fields. With App Builder hidden, APEX's own apps (App Builder, workspace
    // sign-in...) must not be reachable through them, by number or by alias; with ALLOW_PATHS, only listed apps.
    const endpoint = sharedEndpoint(incoming);
    const appChecks = [];
    if (endpoint && hidesApexApps(blockList)) {
      appChecks.push(async (apps, options) => (await namesApexApp(apps, originHost, options)) && "for one of APEX's own apps");
    }
    if (allowed === "apps") appChecks.push((apps) => !appsAllowed(apps, endpoint, allowList) && NOT_ALLOWED);
    // Why these apps are refused, or null if they may pass. `options` go to namesApexApp.
    const refusalFor = async (apps, options) => {
      for (const check of appChecks) {
        const why = await check(apps, options);
        if (why) return why;
      }
      return null;
    };
    const refused = (why) => {
      if (why === NOT_ALLOWED) console.log(`Not in ALLOW_PATHS: ${request.method} ${incoming.pathname}${rayNote}`);
      else console.log(`Blocked ${request.method} ${incoming.pathname}${rayNote}: ${why}`);
      return notFound();
    };

    let requestBody = ["GET", "HEAD"].includes(request.method) ? undefined : request.body;
    // A form submit to a shared endpoint is checked as it streams through to the origin (see checkedBody).
    let checked = null;
    if (appChecks.length) {
      const queryApps = appsNamed(endpoint, incoming.searchParams);
      // Refused straight away when the address alone is enough to refuse: apps named in the form can only add
      // to the list, and every app on it must pass.
      if (queryApps.length || !requestBody) {
        const why = await refusalFor(queryApps);
        if (why) return refused(why);
      }
      if (requestBody) {
        // A compressed body can't be read as it passes, but the origin might unpack it.
        const encoding = (request.headers.get("content-encoding") ?? "").trim().toLowerCase();
        if (encoding && encoding !== "identity") {
          console.log(`Refused ${request.method} ${incoming.pathname}${rayNote}: compressed (${encoding}) form submit`);
          return new Response("Compressed form submits aren't supported", { status: 415, headers: { "content-type": "text/plain" } });
        }
        const scanner = formScanner(request.headers.get("content-type"), endpoint);
        const length = request.headers.get("content-length");
        if (!scanner.readable && Number(length) > 0) return refused("its body isn't a form this proxy can read");
        // No alias lookups once the form is streaming (see namesApexApp): only aliases already known can pass.
        checked = checkedBody(requestBody, scanner, (apps) => refusalFor([...queryApps, ...apps], { lookUp: false }), length);
        requestBody = checked.body;
      }
    }

    // Set path and query on a fixed origin URL. Never resolve the path against it: a path like "//evil.com/x"
    // (or "/\evil.com/x") would resolve to another host and turn the worker into an open proxy.
    const upstreamUrl = new URL(`https://${originHost}`);
    upstreamUrl.pathname = incoming.pathname;
    upstreamUrl.search = incoming.search;

    const headers = new Headers(request.headers);
    for (const h of STRIP_REQUEST_HEADERS) headers.delete(h);
    const visitorIp = request.headers.get("cf-connecting-ip");
    if (visitorIp) headers.set("X-Forwarded-For", visitorIp);
    else headers.delete("x-forwarded-for"); // local testing: no Cloudflare value, and a visitor's own can't be trusted
    headers.set("X-Forwarded-Proto", "https");
    if (originSecret) headers.set(SECRET_HEADER, originSecret);

    // ORDS rejects cross-origin POSTs (ORDS-13002) as CSRF protection. Translate Origin/Referer only when they
    // are this proxy's own address, so our own pages pass; any other site's are forwarded untouched and ORDS
    // still rejects them. Origin must be scheme://host with no trailing slash.
    if (headers.get("origin") === incoming.origin) headers.set("origin", `https://${originHost}`);
    const referer = headers.get("referer");
    if (referer) headers.set("referer", swapHost(referer, proxyHost, originHost, "https:"));

    // Only for someone opening a page: AJAX calls, form submits and REST clients get the plain error they
    // expect, so nothing that reads responses is handed an HTML page instead.
    const errorMessage = isPageVisit(request) ? errorPageMessage(env.ERROR_PAGE) : null;

    let upstream;
    try {
      upstream = await fetch(upstreamUrl, {
        method: request.method,
        headers,
        body: requestBody,
        redirect: "manual",
        // Cloudflare's cache ignores cookies and caches by file extension (.pdf, .csv, .js...), so a logged-in
        // user's private download could be served to the next visitor. Only APEX's public /i/ files may be cached.
        cache: isPublicFilePath(upstreamUrl.pathname) ? undefined : "no-store",
      });
    } catch (err) {
      // The form check failed part-way: the body was cut off on purpose, so the database isn't at fault.
      if (checked?.refusal) return refused(checked.refusal);
      // Log the detail for the owner; tell the visitor nothing about the origin.
      console.log(`Upstream fetch failed${rayNote}: ${err}`);
      const problem = "No answer from the database";
      sendAlert(env, ctx, { site: proxyHost, problem, path: incoming.pathname, ray });
      if (errorMessage !== null) return errorPage(errorMessage, local, { problem, ray });
      return new Response("Bad gateway", { status: 502, headers: { "content-type": "text/plain" } });
    }

    // The origin answered although the form check had failed (it never got the whole request).
    if (checked?.refusal) {
      await upstream.body?.cancel();
      return refused(checked.refusal);
    }

    if (GATEWAY_ERRORS.includes(upstream.status)) {
      const problem = `The database answered ${upstream.status} ${GATEWAY_ERRORS_TEXT[upstream.status]}`;
      sendAlert(env, ctx, { site: proxyHost, problem, path: incoming.pathname, ray });
      if (errorMessage !== null) {
        console.log(`Origin answered ${upstream.status} for ${upstreamUrl.pathname}${rayNote}; showing ERROR_PAGE`);
        await upstream.body?.cancel();
        return errorPage(errorMessage, local, { problem, ray });
      }
    }

    // A refused form post or sign-in (ORDS-13002 is a 403) is the usual sign of an Origin/Referer problem, so
    // log what was sent. Only then: logging every POST would flood the logs, as APEX makes several per page.
    // Referer is deliberately not logged: APEX page URLs carry session IDs.
    if (upstream.status === 403 && request.method !== "GET" && request.method !== "HEAD") {
      console.log(`${request.method} ${upstreamUrl.pathname} refused (403)${rayNote}: origin=${headers.get("origin")}`);
    }

    const responseHeaders = new Headers(upstream.headers);

    const location = responseHeaders.get("location");
    if (location) responseHeaders.set("location", swapHost(location, originHost, proxyHost, incoming.protocol));

    // Cookies: Oracle sends them without Domain (host-only), so they already belong to whichever address the
    // visitor uses. Safety net: if one ever arrives with a Domain (which the browser would reject, as it names
    // the Oracle host), remove it. Removing beats rewriting to our host: host-only never reaches subdomains.
    const cookies = upstream.headers.getSetCookie();
    if (cookies.length) {
      responseHeaders.delete("set-cookie");
      for (const cookie of cookies) {
        responseHeaders.append("set-cookie", cookie.replace(/;\s*domain=[^;]*/gi, ""));
      }
    }

    // Tell browsers to only ever use HTTPS here, so a later visit over plain http can't be intercepted before
    // the redirect above. Always this Worker's own policy, never Oracle's: Oracle's includes includeSubDomains,
    // which on a root domain (example.com) would force HTTPS on every other subdomain of it for a year.
    // None when testing locally.
    if (local) responseHeaders.delete("strict-transport-security");
    else responseHeaders.set("strict-transport-security", HSTS);

    const rewritePageLinks = isOn(env.REWRITE_PAGE_LINKS);
    const useCdn = isOn(env.USE_ORACLE_CDN);
    const cabin = parseAnalytics(env.ANALYTICS).cabin;
    const addCabin = Boolean(cabin) && upstream.status === 200 && !local && !isBlocked(incoming, ADMIN_PATHS);
    const contentType = (responseHeaders.get("content-type") ?? "").toLowerCase();
    // Only UTF-8 text is rewritten: decoding another charset as UTF-8 would corrupt it.
    const charset = /charset=["']?([^;"'\s]+)/.exec(contentType)?.[1];
    const rewritable =
      (rewritePageLinks || useCdn || (addCabin && contentType.startsWith("text/html"))) &&
      request.method !== "HEAD" &&
      upstream.status !== 206 && // partial content (Range requests): offsets would no longer match
      upstream.body &&
      REWRITABLE_TYPES.some((t) => contentType.startsWith(t)) &&
      (!charset || charset === "utf-8" || charset === "utf8");

    if (!rewritable) {
      return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
    }

    const passThrough = (stream) =>
      new Response(stream, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });

    if (Number(upstream.headers.get("content-length")) > MAX_REWRITE_BYTES) return passThrough(upstream.body);
    const read = await readUpTo(upstream.body, MAX_REWRITE_BYTES);
    if (read.stream) return passThrough(read.stream); // too big: sent unmodified

    let body;
    try {
      body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.bytes);
    } catch {
      return passThrough(read.bytes); // not valid UTF-8 despite its type: send the original bytes untouched
    }
    if (useCdn) body = await useOracleCdn(body);
    if (rewritePageLinks) body = rewriteOriginHost(body, originHost, proxyHost, incoming.protocol.slice(0, -1));
    if (addCabin && contentType.startsWith("text/html")) body = injectCabin(body, cabin.host);

    responseHeaders.delete("content-length");
    return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
  },
};

// Read a body into memory, but give up once it passes `limit` bytes. Returns { bytes } if it fit,
// or { stream } that replays what was read followed by the rest, so an oversized body still reaches
// the visitor intact, just without rewriting.
async function readUpTo(body, limit) {
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size > limit) {
      const stream = new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          chunks.length = 0;
        },
        async pull(controller) {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      });
      return { stream };
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes };
}

// APEX's public static files (/i/...), which Cloudflare may cache. Plain characters only: anything encoded,
// with ";params", backslashes or ".." could be resolved by the origin to a private page outside /i/.
function isPublicFilePath(path) {
  return /^\/i\/[\w\-.\/@+~]*$/.test(path) && !path.split("/").includes("..");
}

// Local testing ("wrangler dev"): a localhost address, or a loopback client IP. The latter matters because
// with routes configured (and no dev.host), wrangler dev presents requests as http://<your real domain>/.
// In production cf-connecting-ip is always the visitor's real address, never loopback.
const LOOPBACK_IPS = ["127.0.0.1", "::1"];
function isLocalDev(request, url) {
  return LOCAL_HOSTNAMES.includes(url.hostname) || LOOPBACK_IPS.includes(request.headers.get("cf-connecting-ip"));
}

// A browser opening a page (typing the address, following a link, reloading), as opposed to scripts, form
// submits and API clients. Browsers say so in Sec-Fetch-Mode; for older ones, fall back to asking for HTML.
function isPageVisit(request) {
  if (request.method !== "GET") return false;
  const mode = request.headers.get("sec-fetch-mode");
  if (mode) return mode === "navigate";
  return (request.headers.get("accept") ?? "").includes("text/html");
}

// ERROR_PAGE: null when switched off, otherwise the message to show. On (true, blank or missing) uses the
// standard message; any other text replaces it.
function errorPageMessage(value) {
  if (!isOn(value)) return null;
  const text = String(value ?? "").trim();
  return !text || ["true", "1", "yes", "on"].includes(text.toLowerCase()) ? DEFAULT_ERROR_MESSAGE : text;
}

const escapeHtml = (text) =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// The "apex" icon from Font APEX (https://github.com/oracle/font-apex, svgs/large/apex.svg), MIT License: see NOTICE.
// Inlined so the error page loads nothing from anywhere else.
const APEX_ICON = `<svg class="icon" xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 32 32" fill="currentColor" aria-hidden="true" focusable="false">
<path d="M11.124 15.626l0.75-0.75-6.813-6.813 3.003-3.003 1.593 1.593-1.507 1.508 0.562 0.563 1.507-1.507 1.156 1.156-1.506 1.507 0.563 0.563 1.507-1.507 1.156 1.157-1.507 1.508 0.563 0.561 1.506-1.507 1.219 1.219 0.75-0.75-6.813-6.813c-0.207-0.207-0.478-0.311-0.75-0.311-0.271 0-0.543 0.104-0.75 0.311l-3.002 3.002c-0.414 0.414-0.414 1.086 0 1.5l6.813 6.813z"/>
<path d="M20.876 16.373l-0.75 0.75 1.218 1.218-1.507 1.507 0.563 0.563 1.507-1.507 1.156 1.157-1.507 1.508 0.563 0.561 1.506-1.507 1.157 1.157-1.507 1.507 0.563 0.563 1.507-1.507 1.593 1.593-3.003 3.003-6.813-6.813-0.75 0.75 6.813 6.813c0.209 0.207 0.48 0.311 0.752 0.311s0.543-0.104 0.75-0.311l3.003-3.003c0.414-0.414 0.414-1.086 0-1.5l-6.814-6.813z"/>
<path d="M27.030 4.965c-0.489-0.488-1.148-0.72-1.816-0.72-0.742 0-1.496 0.287-2.038 0.83l-15.191 15.191c-0.428 0.428-0.779 0.926-1.039 1.472l-2.207 4.64c-0.222 0.467 0.143 0.95 0.595 0.95 0.094 0 0.191-0.021 0.288-0.067l4.64-2.207c0.546-0.26 1.044-0.611 1.472-1.039l15.362-15.361c1.036-1.036 0.971-2.653-0.066-3.689zM22.821 6.929l2.25 2.25-1.177 1.177-2.25-2.25 1.177-1.177zM6.177 25.823l1.726-3.629c0.029-0.061 0.070-0.115 0.102-0.175l1.976 1.976c-0.060 0.032-0.113 0.073-0.175 0.102l-3.629 1.726zM10.984 23.266c-0.039 0.039-0.086 0.069-0.126 0.106l-2.23-2.23c0.037-0.041 0.067-0.087 0.106-0.126l12.347-12.347 2.25 2.25-12.347 12.347zM26.346 7.904l-0.712 0.712-2.25-2.25 0.541-0.541c0.325-0.325 0.807-0.519 1.289-0.519 0.423 0 0.801 0.146 1.067 0.41 0.322 0.321 0.5 0.731 0.5 1.155 0 0.273-0.075 0.673-0.435 1.033z"/>
</svg>`;

// A self-contained page: no scripts, no outside files. 503 + Retry-After tells search engines it's temporary;
// the page reloads itself so visitors get back in once the database answers.
// "Technical details" say what kind of failure it was, when, and Cloudflare's request ID. Never the database's
// hostname or the raw error: either would tell anyone where to reach the database directly, past this Worker.
// Without a `problem` (MAINTENANCE) there are no technical details.
function errorPage(message, local, { problem, ray, title = "Temporarily unavailable" }) {
  const details = [
    ["Problem", problem],
    ["Time (UTC)", utcNow()],
    ...(ray ? [["Cloudflare Ray ID", ray]] : []),
  ];
  const detailsHtml = problem
    ? `<details>
<summary>Technical details</summary>
<dl>
${details.map(([name, value]) => `<dt>${name}</dt><dd>${escapeHtml(value)}</dd>`).join("\n")}
</dl>
<p class="muted">If you report this problem, please include these details.</p>
</details>`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="${ERROR_PAGE_RETRY_SECONDS}">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: light dark; --bg: #f4f5f7; --card: #ffffff; --text: #1f2328; --muted: #59636e; }
@media (prefers-color-scheme: dark) { :root { --bg: #0f1216; --card: #181c22; --text: #e6edf3; --muted: #9aa3ad; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; background: var(--bg);
  color: var(--text); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { width: 100%; max-width: 32rem; padding: 2rem; border-radius: 12px; background: var(--card);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.15); }
.icon { display: block; margin: 0 auto 1rem; color: var(--muted); }
h1 { margin: 0 0 0.5rem; font-size: 1.4rem; }
p { margin: 0.5rem 0 0; }
.muted { color: var(--muted); font-size: 0.9rem; }
details { margin-top: 1.25rem; padding-top: 1rem; border-top: 1px solid color-mix(in srgb, var(--muted) 30%, transparent); }
summary { cursor: pointer; color: var(--muted); font-size: 0.9rem; }
dl { display: grid; grid-template-columns: auto 1fr; gap: 0.25rem 1rem; margin: 0.75rem 0 0; font-size: 0.85rem; }
dt { color: var(--muted); }
dd { margin: 0; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; overflow-wrap: anywhere; }
</style>
</head>
<body>
<main>
${APEX_ICON}
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
<p class="muted">This page will try again by itself every ${ERROR_PAGE_RETRY_SECONDS} seconds.</p>
${detailsHtml}
</main>
</body>
</html>
`;
  const headers = {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "retry-after": String(ERROR_PAGE_RETRY_SECONDS),
  };
  if (!local) headers["strict-transport-security"] = HSTS;
  return new Response(html, { status: 503, headers });
}

// --- Maintenance (MAINTENANCE, MAINTENANCE_ALLOW_IPS) ---
const DEFAULT_MAINTENANCE_MESSAGE = "We're carrying out planned maintenance. Please try again shortly.";

// MAINTENANCE: null when off (missing, blank, false...), otherwise the message to show. On (true, yes...) uses
// the standard message; any other text replaces it. Unlike the other on/off settings it defaults to off.
function maintenanceMessage(value) {
  const text = String(value ?? "").trim();
  if (!text || ["false", "0", "no", "off"].includes(text.toLowerCase())) return null;
  return ["true", "1", "yes", "on"].includes(text.toLowerCase()) ? DEFAULT_MAINTENANCE_MESSAGE : text;
}

// Whether `ip` (Cloudflare's visitor address) matches an entry: a single IPv4/IPv6 address, or a range such as
// "203.0.113.0/24" or "2001:db8:1234:5678::/64" (home IPv6 addresses often change within their range).
// Unusable entries are logged and never match.
function ipInList(ip, list) {
  const visitor = parseIp(ip);
  if (!visitor) return false;
  return list.some((entry) => {
    const [address, bitsText, extra] = entry.split("/");
    const range = parseIp(address);
    const width = range?.v6 ? 128 : 32;
    const bits = bitsText === undefined ? width : Number(bitsText);
    if (!range || extra !== undefined || !/^\d{1,3}$/.test(bitsText ?? String(width)) || bits > width) {
      console.log(`MAINTENANCE_ALLOW_IPS: "${entry}" isn't an IP address or range; ignored`);
      return false;
    }
    if (range.v6 !== visitor.v6) return false;
    const shift = BigInt(width - bits);
    return visitor.value >> shift === range.value >> shift;
  });
}

// An IPv4 or IPv6 address as { v6, value } (value a BigInt), or null. Brackets around IPv6 are allowed.
function parseIp(text) {
  const ip = String(text ?? "").trim().replace(/^\[(.*)\]$/, "$1");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    const parts = ip.split(".").map(Number);
    if (parts.some((p) => p > 255)) return null;
    return { v6: false, value: parts.reduce((sum, p) => (sum << 8n) + BigInt(p), 0n) };
  }
  if (!/^[0-9a-f:]+$/i.test(ip) || (ip.match(/::/g) ?? []).length > 1) return null;
  const [head, tail] = ip.includes("::") ? ip.split("::") : [ip, null];
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const missing = 8 - left.length - right.length;
  if (tail === null ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array(tail === null ? 0 : missing).fill("0"), ...right];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return { v6: true, value: groups.reduce((sum, g) => (sum << 16n) + BigInt(parseInt(g, 16)), 0n) };
}

// "2026-10-16 14:32:07"
const utcNow = () => new Date().toISOString().replace("T", " ").slice(0, 19);

// ALERT_NTFY as an ntfy topic URL: "" when unset (off), null when unusable. Accepts a topic name (sent to
// ntfy.sh) or a full https address of a topic on ntfy.sh or your own ntfy server.
function ntfyUrlFrom(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return "";
  if (/^[\w-]{1,64}$/.test(text)) return `https://ntfy.sh/${text}`;
  try {
    const url = new URL(text);
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && /^\/[\w-]{1,64}$/.test(url.pathname)) {
      return url.origin + url.pathname;
    }
  } catch {
    // not an address
  }
  return null;
}

// Tell the owner the database isn't answering. Runs after the response is sent (waitUntil), never delays or
// breaks a visitor's request, and leaves out the database's hostname and the raw error: anyone who learns the
// topic name can read its messages. The Ray ID finds the full error in the logs.
function sendAlert(env, ctx, { site, problem, path, ray }) {
  const url = ntfyUrlFrom(env.ALERT_NTFY);
  if (url === null) {
    console.log("ALERT_NTFY isn't an ntfy topic name or https://<server>/<topic> address; no alert sent");
    return;
  }
  if (!url) return;
  const now = Date.now();
  if (now - (lastAlerts.get(url) ?? -Infinity) < ALERT_INTERVAL_MS) return;
  lastAlerts.set(url, now);

  const body = [problem, `Site: ${site}`, `Page: ${path}`, `Time (UTC): ${utcNow()}`, ...(ray ? [`Ray ID: ${ray}`] : [])].join("\n");
  const sending = fetch(url, {
    method: "POST",
    body,
    headers: { Title: `${site}: database not answering`, Priority: "high", Tags: "warning" },
  })
    .then((res) => {
      if (!res.ok) console.log(`ALERT_NTFY: ntfy answered ${res.status}`);
    })
    .catch((err) => console.log(`ALERT_NTFY: couldn't reach ntfy: ${err}`));
  ctx?.waitUntil?.(sending);
}

// ORIGIN_SECRET: "" when unset or blank (off), null when it can't be used. Only printable ASCII without spaces
// is accepted, so it reaches the origin exactly as typed (header values can't carry line breaks or non-ASCII).
function originSecretFrom(value) {
  const secret = typeof value === "string" ? value.trim() : "";
  if (!secret) return "";
  return secret.length >= MIN_SECRET_LENGTH && /^[\x21-\x7e]+$/.test(secret) ? secret : null;
}

// The origin's hostname from ORIGIN_HOST, which may have been pasted as a whole URL. "" if unusable.
function originHostFrom(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  try {
    return new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`).host.toLowerCase();
  } catch {
    return "";
  }
}

// List settings (BLOCK_PATHS, ANALYTICS) come from wrangler.jsonc as an array, or from the dashboard as a
// comma/space separated string.
function parseList(value) {
  const list = Array.isArray(value) ? value : String(value ?? "").split(/[,\s]+/);
  return list.map((item) => String(item).trim()).filter(Boolean);
}

// REDIRECTS: { "/login": "/ords/r/ws/app/login", ... }, as an object or (from the dashboard) JSON text.
// Where this request's address should send the visitor, or null to carry on as normal. Shortcuts match the
// whole path, ignoring letter case and a trailing slash; the visitor's query string is passed on. "/" is
// ROOT_REDIRECT's job, so it's ignored here. A mistyped setting must not break the site: it's skipped.
function shortcutTarget(value, incoming) {
  const shortcuts = parseRedirects(value);
  if (!shortcuts) return null;
  const path = shortcutPath(incoming.pathname);
  if (!path) {
    if (shortcuts.some(([from]) => !shortcutPath(from))) warnOnce('REDIRECTS can\'t include "/": use ROOT_REDIRECT for the bare address');
    return null;
  }
  const match = shortcuts.find(([from]) => shortcutPath(from) === path);
  if (!match) return null;
  const [from, to] = match;
  try {
    const text = typeof to === "string" ? to.trim() : "";
    const target = new URL(text, incoming);
    const toItself = target.host === incoming.host && shortcutPath(target.pathname) === path;
    if (!text || !["http:", "https:"].includes(target.protocol) || toItself) throw new Error();
    for (const [name, val] of incoming.searchParams) target.searchParams.append(name, val);
    return target.toString();
  } catch {
    warnOnce(`REDIRECTS entry for "${from}" isn't a usable address; ignoring it`);
    return null;
  }
}

// The shortcuts as [from, to] pairs, or null when there are none (or the setting can't be read).
function parseRedirects(value) {
  if (typeof value === "string") {
    if (!value.trim()) return null;
    try {
      value = JSON.parse(value);
    } catch {
      warnOnce('REDIRECTS isn\'t readable; write it like {"/login": "/ords/r/myworkspace/myapp/login"}. Ignoring it');
      return null;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  return entries.length ? entries : null;
}

// "/Login/" and "login" both become "/login"; "/" becomes "".
function shortcutPath(path) {
  const key = String(path).trim().toLowerCase().replace(/\/+$/, "");
  return key && !key.startsWith("/") ? `/${key}` : key;
}

// A setting mistake is logged once per isolate, not on every request (each page loads many files).
const warned = new Set();
function warnOnce(message) {
  if (warned.has(message)) return;
  warned.add(message);
  console.log(message);
}

// BLOCK_PATHS entries are path prefixes matched whole segment by segment; "*" matches any one segment.
function parseBlockPaths(value) {
  return parseList(value).map((path) => pathSegments(path)).filter((segments) => segments.length);
}

// Split a path into the segments the origin will actually act on, so encoding tricks can't slip past the
// block list: percent-decoded (/ords/r/%61pex), Java ";params" removed (/ords;x/r/apex), empty and "."
// segments dropped (/ords//r/apex), and lower-cased (/ORDS/R/APEX). Over-blocking is the safe direction.
// With resolveDots, ".." removes the previous segment, as a server does with "x/..;/apex" or "x/..%2fapex"
// (the URL parser only resolves plain ".." and "%2e%2e").
function pathSegments(path, resolveDots = false) {
  const segments = [];
  for (const raw of path.split("/")) {
    let segment = raw.split(";")[0];
    try {
      segment = decodeURIComponent(segment);
    } catch {
      // malformed escape: match on it as written
    }
    for (const part of segment.split(/[/\\]/)) {
      const clean = part.split(";")[0].toLowerCase();
      if (resolveDots && clean === "..") segments.pop();
      else if (clean && clean !== ".") segments.push(clean);
    }
  }
  return segments;
}

// APEX reserves application IDs 3000-8999 for its own apps (App Builder 4000, workspace sign-in 4550,
// instance admin 4050...). Their classic "f?p=<id>" URLs don't all redirect to /ords/r/apex/..., so when
// App Builder is blocked, these are blocked too. Customer apps can't use IDs in this range.
const APEX_INTERNAL_APP_IDS = { from: 3000, to: 8999 };

// A path is blocked if it matches either read: ".." taken literally, or resolved. Which one the origin
// uses depends on the server, so both must be covered.
function isBlocked(url, blockList) {
  if (!blockList.length) return false;
  return [pathSegments(url.pathname), pathSegments(url.pathname, true)].some((segments) => isBlockedPath(segments, url, blockList));
}

// A path entry matches whole leading segments; "*" matches any one segment.
function startsWithPath(segments, pattern) {
  return pattern.length <= segments.length && pattern.every((p, i) => p === "*" || p === segments[i]);
}

function isBlockedPath(segments, url, blockList) {
  if (blockList.some((pattern) => startsWithPath(segments, pattern))) return true;

  // Quick check on f?p=<number>; the full check (aliases, other endpoints, form fields) is namesApexApp.
  if (hidesApexApps(blockList) && segments.length === 2 && segments[0] === "ords" && segments[1] === "f") {
    for (const [key, value] of url.searchParams) {
      if (key.toLowerCase() !== "p") continue;
      const appId = Number(value.split(":")[0]);
      if (appId >= APEX_INTERNAL_APP_IDS.from && appId <= APEX_INTERNAL_APP_IDS.to) return true;
    }
  }
  return false;
}

// Blocking App Builder ("/ords/r/apex", where all of APEX's own apps live) also blocks APEX's own apps
// wherever else they can be reached.
function hidesApexApps(blockList) {
  return blockList.some((p) => p.join("/") === "ords/r/apex");
}

// --- APEX's shared endpoints ---
// APEX pages also use addresses outside their own /ords/r/<workspace>/<app>/ path: shared endpoints
// (/ords/wwv_flow.accept, .ajax, .show, .js_messages, apex_authentication.logout, f?p=) that serve every
// app on the database, including APEX's own (App Builder, workspace sign-in), by number or by alias.
const APEX_SHARED_ENDPOINT = /^(wwv_flow|apex_)[\w$#]*\.[\w$#]+$/;
// Shared endpoints that name no app: social sign-in returns here, and its state is tied to the session.
const NO_APP_ENDPOINTS = ["apex_authentication.callback", "apex_authentication.saml_callback"];

const isSharedEndpoint = (segments) =>
  segments.length === 2 && segments[0] === "ords" && (segments[1] === "f" || APEX_SHARED_ENDPOINT.test(segments[1]));

// The shared endpoint a request is for ("wwv_flow.accept", "f"...), under either reading of "..", or null.
function sharedEndpoint(url) {
  return [pathSegments(url.pathname, true), pathSegments(url.pathname)].find(isSharedEndpoint)?.[1] ?? null;
}

// Whether any of these app numbers/aliases is one of APEX's own apps. Numbers 3000-8999 are reserved for them.
// Aliases are looked up on the origin (see isApexAlias), as they change between APEX versions. Anything that
// can't be checked counts as APEX's own: refusing is the safe direction.
// lookUp: false answers from aliases already known only, and treats any other alias as APEX's own. Used while a
// form streams to the origin: a lookup from inside that stream hangs the Workers runtime. Real APEX submits name
// their app's alias in the address (p_context), which is looked up before the form starts streaming.
const MAX_ALIAS_LOOKUPS_PER_REQUEST = 3;
async function namesApexApp(apps, originHost, { lookUp = true } = {}) {
  const aliases = new Set();
  for (const app of apps) {
    if (!app) continue;
    if (/^\d+$/.test(app)) {
      const id = Number(app);
      if (id >= APEX_INTERNAL_APP_IDS.from && id <= APEX_INTERNAL_APP_IDS.to) return true;
    } else if (/^[\w-]{1,255}$/.test(app)) {
      aliases.add(app);
    } else {
      return true;
    }
  }
  if (aliases.size > MAX_ALIAS_LOOKUPS_PER_REQUEST) return true;
  if (!lookUp) return [...aliases].some((alias) => apexAliases.get(alias) !== false);
  const results = await Promise.all([...aliases].map((alias) => isApexAlias(alias, originHost)));
  return results.includes(true);
}

// alias -> whether it's one of APEX's own apps. Per isolate, settled answers only, with a size limit so
// made-up aliases can't grow it without bound.
const apexAliases = new Map();
const MAX_TRACKED_ALIASES = 200;

// APEX's own apps all live under /ords/r/apex/<alias>: the origin answers a redirect (or the page) for theirs,
// and 404 for any other alias. Asked without the visitor's cookies or anything else from their request.
async function isApexAlias(alias, originHost) {
  const known = apexAliases.get(alias);
  if (known !== undefined) return known;
  let res;
  try {
    res = await fetch(`https://${originHost}/ords/r/apex/${alias}`, {
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    });
    await res.body?.cancel();
  } catch {
    return true; // no answer: can't tell, so treat as APEX's own (and ask again next time)
  }
  if (res.status !== 404 && !(res.status >= 200 && res.status < 400)) return true; // e.g. 503: ask again later
  const own = res.status !== 404;
  if (apexAliases.size >= MAX_TRACKED_ALIASES) apexAliases.clear();
  apexAliases.set(alias, own);
  return own;
}

// --- Only some apps (ALLOW_PATHS) ---
// APEX's /i/ files and the shared endpoints are let through only when every app they name is listed.

// null when not set (everything allowed). `apps` holds the app names and numbers in /ords/r/<ws>/<app>
// entries; `anyApp` when an entry covers a whole workspace (or "*" in the app's place).
function parseAllowPaths(value) {
  const paths = parseBlockPaths(value);
  if (!paths.length) return null;
  const apps = new Set();
  let anyApp = false;
  for (const p of paths) {
    const coversApps = ["ords", "r"].every((name, i) => i >= p.length || p[i] === name || p[i] === "*");
    if (!coversApps) continue;
    if (p.length < 4 || p[3] === "*") anyApp = true;
    else apps.add(p[3]);
  }
  return { paths, apps, anyApp };
}

// "path" (listed, or APEX's /i/ files), "shared" (an APEX endpoint that must name a listed app), or false.
function allowedAs(segments, allowList) {
  if (allowList.paths.some((pattern) => startsWithPath(segments, pattern))) return "path";
  if (segments[0] === "i") return "path";
  if (isSharedEndpoint(segments)) return "shared";
  return false;
}

// Both readings of the path (".." literal or resolved) must be allowed: false if not, true if so, or "apps"
// when it's a shared endpoint and so also needs every app the request names to be listed (see appsAllowed).
function allowListAnswer(url, allowList) {
  const views = [pathSegments(url.pathname), pathSegments(url.pathname, true)];
  const kinds = views.map((segments) => allowedAs(segments, allowList));
  if (kinds.includes(false)) return false;
  if (!kinds.includes("shared") || allowList.anyApp) return true;
  return "apps";
}

// The refusal reason logged as "Not in ALLOW_PATHS".
const NOT_ALLOWED = "not in ALLOW_PATHS";

function appsAllowed(apps, endpoint, allowList) {
  if (!apps.length) return NO_APP_ENDPOINTS.includes(endpoint);
  return apps.every((app) => allowList.apps.has(app));
}

// The app a query string or form field names, or null if it isn't one of the fields that name an app. Names
// are matched case-insensitively, like the database does; values are compared exactly, so anything unusual
// ("4.55e3", "113,4550") is simply not a listed app.
function appFrom(endpoint, key, value) {
  const name = key.toLowerCase();
  const app =
    name === "p_flow_id" || name === "p_app_id" ? value
    : name === "p_context" ? value.split("/")[0]
    : name === "p" && endpoint === "f" ? value.split(":")[0]
    : null;
  return app === null ? null : app.trim().toLowerCase();
}

// The apps a request to a shared endpoint names in these [name, value] pairs (e.g. its query string).
function appsNamed(endpoint, params) {
  const apps = [];
  for (const [key, value] of params) {
    const app = appFrom(endpoint, key, value);
    if (app !== null) apps.push(app);
  }
  return apps;
}

// --- Checking form submits as they stream through ---
// A submit to a shared endpoint is passed on to the origin as it arrives, never held in memory. On the way
// the Worker reads just the fields that name an app (p_flow_id, p_app_id, p_context, and p for f?p), as
// URLSearchParams or formData() would read them from the whole form. Everything else, such as an uploaded file,
// only passes by. Its last piece is held back
// until the check has passed; if it doesn't, the body is cut off there, so the database never gets a whole
// request (it waits for the rest, then drops it). Anything the check can't read is refused, as the database
// might read it differently.

// An app field's value is read up to this size. A longer p_context or p is fine if the app's name ends
// within it; a longer p_flow_id or p_app_id (which no real page sends) can't be checked.
const MAX_APP_VALUE_BYTES = 4096;
// Real submits name one app; more than this many different ones can't be checked.
const MAX_APPS_PER_FORM = 50;
// The longest a URL-encoded field name can be and still be an app field: "p_flow_id" with every character
// percent-encoded is 27 bytes, plus 3 for a byte order mark before the first field.
const MAX_APP_FIELD_NAME_BYTES = 30;
// The headers of one multipart part (field name, file name, type) must fit in this.
const MAX_PART_HEADER_BYTES = 16 * 1024;

const AMP = 0x26, EQUALS = 0x3d, CR = 0x0d, LF = 0x0a, DASH = 0x2d;
const NO_BYTES = new Uint8Array(0);
const CRLF_CRLF = new Uint8Array([CR, LF, CR, LF]);

// Forward `body` while `scanner` reads it. The last chunk is held back until `refusalFor(apps)` has passed;
// otherwise the stream fails there and `refusal` says why. With a known length (Content-Length), Cloudflare's
// FixedLengthStream sends it on to the origin; without one, or outside Workers (tests), the body is
// sent chunked.
function checkedBody(body, scanner, refusalFor, contentLength) {
  const checked = { refusal: null };
  const refuse = (why) => {
    checked.refusal ??= why;
    return new Error(`Form submit refused: ${why}`);
  };
  let held = null;
  let stream = body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        try {
          scanner.feed(chunk);
        } catch (err) {
          throw refuse(`its form can't be checked: ${err.message}`);
        }
        if (held) controller.enqueue(held);
        held = chunk;
      },
      async flush(controller) {
        let why;
        try {
          scanner.end();
        } catch (err) {
          why = `its form can't be checked: ${err.message}`;
        }
        why ??= await refusalFor([...scanner.apps]);
        if (why) throw refuse(why);
        if (held) controller.enqueue(held);
      },
    }),
  );
  if (typeof FixedLengthStream === "function" && /^\d+$/.test(contentLength ?? "")) {
    stream = stream.pipeThrough(new FixedLengthStream(Number(contentLength)));
  }
  checked.body = stream;
  return checked;
}

// Reads the app fields of a form submit chunk by chunk: { readable, apps, feed(chunk), end() }. feed and end
// throw when the body can't be checked. `readable` is false when the body isn't a form the check can read (an
// empty one is still fine: it names no app).
function formScanner(contentType, endpoint) {
  const apps = new Set();
  // `value` was cut at MAX_APP_VALUE_BYTES when `cut`: only usable if the app's name ended before that.
  const found = (key, value, cut) => {
    const separator = { p_context: "/", p: ":" }[key.toLowerCase()];
    if (cut && !(separator && value.includes(separator))) throw new Error("an app field is too long");
    apps.add(appFrom(endpoint, key, value));
    if (apps.size > MAX_APPS_PER_FORM) throw new Error("it names too many apps");
  };
  const isAppField = (name) => appFrom(endpoint, name, "") !== null;

  const type = (contentType ?? "").toLowerCase();
  let parser = null;
  if (type.startsWith("application/x-www-form-urlencoded")) parser = urlEncodedParser(isAppField, found);
  else if (type.startsWith("multipart/form-data")) {
    const boundary = multipartBoundary(contentType);
    if (boundary) parser = multipartParser(boundary, isAppField, found);
  }
  let empty = true;
  return {
    readable: parser !== null,
    apps,
    feed(chunk) {
      if (!chunk.byteLength) return;
      empty = false;
      if (!parser) throw new Error("it isn't a form");
      parser.feed(chunk);
    },
    end() {
      if (!empty) parser.end();
    },
  };
}

// application/x-www-form-urlencoded, read exactly as URLSearchParams reads the whole body (once decoded as
// UTF-8): fields split at "&", names at the first "=", "+" and %XX decoded. Only "&" is searched for in values,
// natively, so a large one passes quickly; names are a few bytes at most before they're known not to matter.
function urlEncodedParser(isAppField, found) {
  let state = "name"; // "name", "value" (of an app field) or "skip" (the rest of any other field)
  let name = NO_BYTES; // a name so far, when it spans chunks
  let first = true; // the body's first field, where TextDecoder drops a byte order mark
  let field = null;
  let value = valueReader();

  // A name of letters, digits, "_", "-" and "." reads as itself; anything else is decoded in full.
  const nameText = (bytes) => {
    let text = "";
    for (const b of bytes) {
      if (!PLAIN_NAME_BYTE[b]) {
        text = formDecode((first ? UTF8 : UTF8_KEEP_BOM).decode(bytes));
        break;
      }
      text += String.fromCharCode(b);
    }
    first = false;
    return text;
  };
  const fieldDone = () => {
    found(field, formDecode(UTF8_KEEP_BOM.decode(value.bytes())), value.cut);
    value = valueReader();
  };

  return {
    feed(chunk) {
      let i = 0;
      while (i < chunk.length) {
        if (state === "skip") {
          const amp = chunk.indexOf(AMP, i);
          if (amp === -1) return;
          i = amp + 1;
          state = "name";
        } else if (state === "value") {
          const amp = chunk.indexOf(AMP, i);
          value.add(chunk.subarray(i, amp === -1 ? chunk.length : amp));
          if (amp === -1) return;
          fieldDone();
          i = amp + 1;
          state = "name";
        } else {
          // Look a few bytes ahead, at most, for the "=" or "&" that ends this name.
          const stop = Math.min(chunk.length, i + MAX_APP_FIELD_NAME_BYTES - name.length + 1);
          let end = i;
          while (end < stop && chunk[end] !== EQUALS && chunk[end] !== AMP) end++;
          if (end === stop) {
            if (stop === chunk.length && name.length + (end - i) <= MAX_APP_FIELD_NAME_BYTES) {
              name = concatBytes(name, chunk.subarray(i));
              return;
            }
            name = NO_BYTES;
            first = false;
            state = "skip"; // too long to be an app field
            continue;
          }
          const key = nameText(concatBytes(name, chunk.subarray(i, end)));
          name = NO_BYTES;
          i = end + 1;
          if (chunk[end] === AMP) {
            if (isAppField(key)) found(key, "", false); // a name with no "=" has an empty value
          } else if (isAppField(key)) {
            field = key;
            state = "value";
          } else {
            state = "skip";
          }
        }
      }
    },
    end() {
      if (state === "value") fieldDone();
      else if (state === "name" && name.length) {
        const key = nameText(name);
        if (isAppField(key)) found(key, "", false);
      }
    },
  };
}

// "+" and %XX decoded, as URLSearchParams does for a name or value.
const formDecode = (text) => new URLSearchParams(`v=${text}`).get("v");
const PLAIN_NAME_BYTE = new Uint8Array(256);
for (const c of "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-.") PLAIN_NAME_BYTE[c.charCodeAt(0)] = 1;
// TextDecoder's default drops a byte order mark at the start of what it decodes: right only at the start of a
// whole body or multipart value, so names and values after the first keep theirs.
const UTF8 = new TextDecoder();
const UTF8_KEEP_BOM = new TextDecoder("utf-8", { ignoreBOM: true });

// multipart/form-data's boundary, as sent (it's case-sensitive), or null if missing, repeated or invalid.
function multipartBoundary(contentType) {
  const params = [...contentType.matchAll(/;\s*boundary\s*=\s*(?:"([^"]*)"|([^\s;"]*))/gi)];
  if (params.length !== 1) return null;
  const boundary = params[0][1] ?? params[0][2];
  return /^[\x20-\x7e]{1,70}$/.test(boundary) ? boundary : null;
}

// multipart/form-data, strictly in the shape browsers send: "--boundary", then parts that each have their
// headers, a blank line and their content, each ending at "\r\n--boundary", the last with "--" after it.
// Only parts named as app fields are read, and only as plain text fields: anything unusual is refused.
// The search for the next boundary skips through files without looking at every byte (see byteSearch).
function multipartParser(boundary, isAppField, found) {
  const delimiter = new TextEncoder().encode(`\r\n--${boundary}`);
  const findDelimiter = byteSearch(delimiter);
  const opening = delimiter.subarray(2);
  let state = "start"; // "start", "afterBoundary", "headers", "content", "end"
  let pending = NO_BYTES; // bytes that can't be judged until the next chunk
  let field = null; // the app field whose content is being read, if any
  let value = valueReader();
  let after = 0; // bytes after the closing boundary

  const content = (bytes) => {
    if (field) value.add(bytes);
  };
  const partDone = () => {
    if (field) found(field, UTF8.decode(value.bytes()), value.cut);
    value = valueReader();
    state = "afterBoundary";
  };

  return {
    feed(chunk) {
      let data = chunk;
      let i = 0;
      if (pending.length && state === "content" && chunk.length >= delimiter.length - 1) {
        // A boundary that starts in the bytes kept from the last chunk ends within this one's first few
        // bytes: look across the join, rather than copying the whole chunk onto them.
        const join = concatBytes(pending, chunk.subarray(0, delimiter.length - 1));
        const end = findDelimiter(join, 0);
        if (end === -1) {
          content(pending);
        } else {
          content(join.subarray(0, end));
          partDone();
          i = end + delimiter.length - pending.length;
        }
      } else if (pending.length) {
        data = concatBytes(pending, chunk);
      }
      pending = NO_BYTES;
      while (i < data.length) {
        if (state === "start") {
          if (data.length - i < opening.length) break;
          if (!startsWithBytes(data, opening, i)) throw new Error("it doesn't start with its boundary");
          i += opening.length;
          state = "afterBoundary";
        } else if (state === "afterBoundary") {
          if (data.length - i < 2) break;
          if (data[i] === DASH && data[i + 1] === DASH) state = "end";
          else if (data[i] === CR && data[i + 1] === LF) state = "headers";
          else throw new Error("a boundary is followed by something unexpected");
          i += 2;
        } else if (state === "headers") {
          if (data.length - i < 2) break;
          let headers = "";
          if (data[i] === CR && data[i + 1] === LF) {
            i += 2; // no headers
          } else {
            const end = findCrlfCrlf(data, i);
            if ((end === -1 ? data.length : end) - i > MAX_PART_HEADER_BYTES) throw new Error("a part's headers are too long");
            if (end === -1) break;
            headers = new TextDecoder().decode(data.subarray(i, end));
            i = end + 4;
          }
          const part = partName(headers);
          field = isAppField(part.name) ? part.name : null;
          if (field && part.file) throw new Error("an app field is sent as a file");
          state = "content";
        } else if (state === "content") {
          const end = findDelimiter(data, i);
          if (end === -1) {
            // Keep the tail that might be the start of the next boundary.
            const keep = Math.max(i, data.length - (delimiter.length - 1));
            content(data.subarray(i, keep));
            i = keep;
            break;
          }
          content(data.subarray(i, end));
          partDone();
          i = end + delimiter.length;
        } else {
          // Browsers end the body with a line break after the closing boundary; anything more isn't read.
          after += data.length - i;
          for (; i < data.length; i++) {
            if (after > 2 || (data[i] !== CR && data[i] !== LF)) throw new Error("it has data after its closing boundary");
          }
        }
      }
      if (i < data.length) pending = data.slice(i);
    },
    end() {
      if (state !== "end") throw new Error("it ends before its closing boundary");
    },
  };
}

// A multipart part's field name and whether it's a file, from its headers. Content-Disposition must be there
// once, as `form-data; name="..."` (other parameters such as filename are fine); anything another parser
// might read differently (folded lines, lone CR or LF, backslashes, name*=, repeated parameters) can't be checked.
function partName(headers) {
  let disposition = null;
  for (const line of headers ? headers.split("\r\n") : []) {
    const colon = line.indexOf(":");
    if (colon < 1 || /[\r\n]/.test(line) || /\s/.test(line.slice(0, colon))) throw new Error("a part has a malformed header");
    if (line.slice(0, colon).toLowerCase() !== "content-disposition") continue;
    if (disposition !== null) throw new Error("a part has two Content-Disposition headers");
    disposition = line.slice(colon + 1);
  }
  const match = /^\s*form-data\s*((?:;\s*[^\s=;"\\]+\s*=\s*(?:"[^"\\]*"|[^\s;"\\]+)\s*)*);?\s*$/i.exec(disposition ?? "");
  if (!match) throw new Error("a part's Content-Disposition can't be read");
  const params = new Map();
  for (const [, key, quoted, token] of match[1].matchAll(/;\s*([^\s=;"\\]+)\s*=\s*(?:"([^"\\]*)"|([^\s;"\\]+))/g)) {
    const name = key.toLowerCase();
    if (params.has(name) || name === "name*") throw new Error("a part's name can't be read");
    params.set(name, quoted ?? token);
  }
  if (!params.has("name")) throw new Error("a part has no name");
  return { name: params.get("name"), file: params.has("filename") || params.has("filename*") };
}

// Collects up to MAX_APP_VALUE_BYTES of a value, as copies (chunks go on to the origin).
function valueReader() {
  const parts = [];
  let size = 0;
  const reader = {
    cut: false,
    add(bytes) {
      const room = MAX_APP_VALUE_BYTES - size;
      if (bytes.length > room) reader.cut = true;
      if (room > 0 && bytes.length) {
        parts.push(bytes.slice(0, room));
        size += Math.min(room, bytes.length);
      }
    },
    bytes: () => parts.reduce(concatBytes, NO_BYTES),
  };
  return reader;
}

function concatBytes(a, b) {
  if (!a.length) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function startsWithBytes(data, prefix, at) {
  for (let k = 0; k < prefix.length; k++) if (data[at + k] !== prefix[k]) return false;
  return true;
}

// A search for `pattern`: (data, from) => where it next occurs, or -1. Boyer-Moore-Horspool: each step looks at
// one byte and usually jumps the whole pattern's length (~40 bytes for a multipart boundary). Measured on 20 MB,
// that's 3-7 ms where native indexOf on the pattern's first byte takes 8 ms, or 35 ms on CRLF-heavy text.
function byteSearch(pattern) {
  const m = pattern.length;
  const jump = new Uint8Array(256).fill(m);
  for (let k = 0; k < m - 1; k++) jump[pattern[k]] = m - 1 - k;
  const lastByte = pattern[m - 1];
  return (data, from) => {
    for (let at = from; at <= data.length - m; at += jump[data[at + m - 1]]) {
      if (data[at + m - 1] === lastByte && startsWithBytes(data, pattern, at)) return at;
    }
    return -1;
  };
}
const findCrlfCrlf = byteSearch(CRLF_CRLF);

// --- Analytics (ANALYTICS) ---
// Cabin (withcabin.com) is the only analytics service supported; other names are ignored. Its script loads
// from Cabin and reports straight to Cabin, so tracking never costs Worker requests.
const CABIN_HOST = "scripts.withcabin.com";

// Admin tools are never tracked, whether or not BLOCK_PATHS hides them: only visitors' use of your apps counts.
const ADMIN_PATHS = parseBlockPaths(["/ords/r/apex", "/ords/apex", "/ords/apex_admin", "/ords/sql-developer", "/ords/*/_sdw", "/ords/_", "/ords/*/_", "/ords/*/sign-in", "/ords/*/soda", "/adb", "/graphstudio", "/oml", "/omlusers"]);

// The analytics to add, from ANALYTICS: { cabin: { host } } when Cabin is on, {} when not. Accepted forms:
//   { "cabin": { "customDomain": "cabin.example.com" } }   Cabin, its script from your own subdomain
//   { "cabin": {} }, { "cabin": true }                     Cabin, standard script ("cabin": false = off)
//   ["cabin"], or "cabin" as text (dashboard)              Cabin, standard script (the older list form)
// The same JSON typed in the dashboard as text works too. A customDomain that isn't a plain hostname is logged
// and the standard script used, so analytics never silently stop.
function parseAnalytics(value) {
  let setting = value;
  if (typeof setting === "string" && /^\s*[[{]/.test(setting)) {
    try {
      setting = JSON.parse(setting);
    } catch {
      console.log("ANALYTICS looks like JSON but can't be read; no analytics added");
      return {};
    }
  }
  let cabin;
  if (setting && typeof setting === "object" && !Array.isArray(setting)) {
    const key = Object.keys(setting).find((name) => name.trim().toLowerCase() === "cabin");
    cabin = key === undefined ? undefined : setting[key];
  } else if (parseList(setting).some((name) => name.toLowerCase() === "cabin")) {
    cabin = {};
  }
  if (cabin === undefined || cabin === null || cabin === false || !isOn(cabin)) return {};
  const domain = typeof cabin === "object" ? String(cabin.customDomain ?? "").trim() : "";
  if (!domain) return { cabin: { host: CABIN_HOST } };
  const host = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(domain) ? domain.toLowerCase() : "";
  if (!host) console.log(`ANALYTICS: Cabin's customDomain "${domain}" isn't a hostname (like cabin.example.com); using ${CABIN_HOST}`);
  return { cabin: { host: host || CABIN_HOST } };
}

// Add Cabin's tag before the last </body>. Pages without one (fragments, partial responses) are left alone,
// as are pages that already include Cabin themselves (from Cabin or your custom domain), so visits are never
// counted twice.
function injectCabin(html, host) {
  if (html.includes(CABIN_HOST) || html.includes(`//${host}/hello.js`)) return html;
  const at = html.toLowerCase().lastIndexOf("</body>");
  if (at === -1) return html;
  return html.slice(0, at) + `<script async defer src="https://${host}/hello.js"></script>` + html.slice(at);
}

// On/off settings default to on. Values typed in the dashboard or on the setup page arrive as text, so
// "false", "False", "0", "no" and "off" all turn them off.
function isOn(value) {
  return !["false", "0", "no", "off"].includes(String(value ?? "true").trim().toLowerCase());
}

// REWRITE_PAGE_LINKS: replace the origin host with the proxy host in every form APEX/ORDS writes URLs:
// plain (https://), JSON-escaped (https:\/\/), JS-escaped (https:\u002F\u002F), URL-encoded (https%3A%2F%2F)
// and HTML-entity-encoded (https&#x3A;&#x2F;&#x2F;, used by App Builder's "Run Application" button).
// The scheme is swapped too, so local http dev works. Any remaining bare hostname (e.g. JS that builds
// URLs from parts) is replaced last.
function rewriteOriginHost(text, originHost, proxyHost, proxyScheme) {
  const host = originHost.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const colon = String.raw`(:|%3[aA]|&#[xX]3[aA];|&#58;)`;
  const slashes = String.raw`(//|\\/\\/|\\u002[fF]\\u002[fF]|%2[fF]%2[fF]|&#[xX]2[fF];&#[xX]2[fF];|&#47;&#47;)`;
  const withScheme = new RegExp(`https?${colon}${slashes}${host}`, "g");
  return text
    .replace(withScheme, (_, colon, slashes) => `${proxyScheme}${colon}${slashes}${proxyHost}`)
    .replaceAll(originHost, proxyHost);
}

// Point APEX static file references (/i/<version>/...) at Oracle's CDN so browsers fetch them directly,
// keeping those requests off the Worker. A version is only rewritten once the CDN is confirmed to have it;
// otherwise the files keep coming through the proxy as before.
async function useOracleCdn(text) {
  const versions = new Set(Array.from(text.matchAll(APEX_FILES_PATTERN), (m) => m[2]));
  if (!versions.size) return text;

  const available = new Set();
  const toCheck = [...versions].slice(0, CDN_MAX_PROBES_PER_RESPONSE);
  await Promise.all(toCheck.map(async (v) => { if (await cdnHasVersion(v)) available.add(v); }));
  if (!available.size) return text;

  return text.replace(APEX_FILES_PATTERN, (match, sep, version) =>
    available.has(version) ? ORACLE_CDN.replaceAll("/", sep) + version + sep : match,
  );
}

async function cdnHasVersion(version) {
  const cached = cdnStatus.get(version);
  if (cached && cached.expires > Date.now()) return cached.ok;

  let ok = false;
  try {
    const res = await fetch(`${ORACLE_CDN}${version}/${CDN_PROBE_FILE}`, { method: "HEAD", signal: AbortSignal.timeout(3000) });
    ok = res.ok;
  } catch {
    // network error or timeout: treat as unavailable and try again later
  }
  if (cdnStatus.size >= CDN_MAX_TRACKED_VERSIONS) cdnStatus.clear();
  cdnStatus.set(version, { ok, expires: ok ? Infinity : Date.now() + CDN_RECHECK_MS });
  if (!ok) console.log(`Oracle CDN has no APEX ${version} yet; serving /i/${version}/ through the proxy`);
  return ok;
}

function swapHost(value, fromHost, toHost, toProtocol) {
  try {
    const url = new URL(value);
    if (url.host !== fromHost) return value;
    // Rebuild rather than assign url.host: the host setter keeps the old port when the new host has none.
    return `${toProtocol}//${toHost}${url.pathname}${url.search}${url.hash}`;
  } catch {
    return value; // relative URL or unparseable: leave as-is
  }
}
