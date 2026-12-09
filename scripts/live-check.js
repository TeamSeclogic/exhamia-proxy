// Check a running proxy end to end against your real database.
//
//   npm run test:live -- https://apex.yourdomain.com
//   npm run test:live -- http://localhost:8799        (while "npx wrangler dev" or "npm run dev:local" is running)
//
// Read-only: it never signs in, sends a password or changes anything. The address is only ever typed on the
// command line, never stored, so nothing about your setup ends up in the repository.
// Exits with code 1 if any check FAILs; INFO lines are for your information only.

const base = (process.argv[2] ?? "").replace(/\/+$/, "");
if (!/^https?:\/\/[^/]+$/.test(base)) {
  console.error("Usage: npm run test:live -- https://apex.yourdomain.com");
  process.exit(2);
}

const host = new URL(base).host;
const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(base).hostname);

// One example page per recommended BLOCK_PATHS entry ("admin" is a schema every Autonomous Database has).
// Database sign-ins are the ones that matter most: anyone who can reach them can try your database passwords.
const ADMIN_PAGES = [
  ["/ords/r/apex/workspace-sign-in/oracle-apex-sign-in", "APEX workspace sign-in"],
  ["/ords/f?p=4550:1", "APEX workspace sign-in (old-style address)"],
  // The database itself may refuse this trick (400); the Worker should hide it either way.
  ["/ords/r/x/..;/apex/workspace-sign-in/oracle-apex-sign-in", "APEX workspace sign-in (disguised address)", 400],
  ["/ords/apex_admin", "APEX instance administration"],
  ["/ords/sql-developer", "Database Actions"],
  ["/ords/admin/_sdw/", "Database Actions (per schema)"],
  ["/ords/_/landing", "ORDS landing page"],
  ["/ords/admin/_/sql", "REST-enabled SQL (database sign-in)"],
  ["/ords/admin/sign-in/", "ORDS database sign-in"],
  ["/ords/admin/soda/latest/", "SODA API (database sign-in)"],
  ["/adb/auth/v1/connect/authorize", "Autonomous Database sign-in"],
  ["/graphstudio/", "Graph Studio"],
  ["/oml/", "Oracle Machine Learning"],
  ["/omlusers/", "Oracle Machine Learning user administration"],
];

let failures = 0;
const pass = (msg) => console.log(`PASS  ${msg}`);
const fail = (msg) => { failures++; console.log(`FAIL  ${msg}`); };
const info = (msg) => console.log(`INFO  ${msg}`);

function get(url, redirect = "manual", timeout = 30_000) {
  return fetch(url, { redirect, signal: AbortSignal.timeout(timeout), headers: { "user-agent": "pretius-ords-cf-proxy live-check" } });
}

async function check(name, fn) {
  try {
    await fn();
  } catch (err) {
    fail(`${name}: ${err.message}`);
  }
}

console.log(`Checking ${base}\n`);

await check("bare address", async () => {
  const res = await get(`${base}/`);
  if (res.status >= 400) return fail(`bare address answers ${res.status}`);
  const location = res.headers.get("location");
  pass(`bare address answers ${res.status}${location ? ` -> ${location}` : ""}`);
});

await check("first page", async () => {
  const res = await get(`${base}/`, "follow");
  const html = await res.text();
  const finalHost = new URL(res.url).host;
  if (finalHost !== host) fail(`following the bare address ends on ${finalHost}, not ${host}`);
  else if (res.status !== 200) fail(`first page answers ${res.status}`);
  else pass(`first page loads on ${host} (${res.status})`);

  if (html.includes("oraclecloudapps.com")) fail("first page mentions oraclecloudapps.com (a link escaped the rewrite)");
  else pass("first page contains no oraclecloudapps.com address");

  const cdnRefs = (html.match(/static\.oracle\.com/g) ?? []).length;
  const localRefs = (html.match(/(?<![\w.\-\\/])(\/|\\\/|\\u002[fF]|&#[xX]2[fF];)i\1\d{1,2}\.\d{1,2}\.\d{1,2}\1/g) ?? []).length;
  if (cdnRefs || localRefs) info(`APEX static files: ${cdnRefs} via Oracle's CDN, ${localRefs} via the proxy`);
});

await check("open proxy", async () => {
  const res = await get(`${base}//example.com/`);
  const body = await res.text();
  if (body.includes("Example Domain")) fail("//example.com/ returned example.com's page: the proxy can be used to fetch other sites");
  else pass(`//example.com/ stays on your database (${res.status})`);
});

await check("ORDS redirect", async () => {
  const res = await get(`${base}/ords/`);
  const location = res.headers.get("location");
  if (!location) return info(`/ords/ answers ${res.status} without a redirect`);
  const target = new URL(location, base).host;
  if (target !== host) fail(`/ords/ redirects to ${target}, not ${host}`);
  else pass(`/ords/ redirects within ${host}`);
});

if (!isLocal && base.startsWith("https://")) {
  await check("HTTPS redirect", async () => {
    const res = await get(`http://${host}/ords/`);
    const location = res.headers.get("location") ?? "";
    if (res.status >= 300 && res.status < 400 && location.startsWith(`https://${host}`)) pass("plain http:// is redirected to https://");
    else fail(`plain http:// answers ${res.status} instead of redirecting to https://`);
  });

  await check("HSTS", async () => {
    const res = await get(`${base}/ords/`);
    const hsts = res.headers.get("strict-transport-security");
    if (hsts) pass(`browsers are told to always use HTTPS (${hsts})`);
    else fail("no Strict-Transport-Security header: browsers may still try plain http:// first");
  });
}

// Admin tools: INFO only, because hiding them is optional (BLOCK_PATHS in wrangler.jsonc).
console.log("");
let reachable = 0;
for (const [path, name, refusedStatus] of ADMIN_PAGES) {
  try {
    const res = await get(base + path, "manual", 15_000);
    if (res.status === 404) info(`hidden     ${name}  (${path})`);
    else if (res.status === refusedStatus) info(`refused    ${name}  (${path}: the database rejects it, ${res.status})`);
    else {
      reachable++;
      info(`REACHABLE  ${name}  (${path}, ${res.status})`);
    }
  } catch (err) {
    info(`no answer  ${name}  (${path}: ${err.name === "TimeoutError" ? "timed out" : err.message})`);
  }
}
if (reachable) info(`${reachable} admin page(s) reachable on ${host}. To hide them, see "Hiding admin tools" in the README.`);
else info(`All admin pages hidden on ${host}.`);

console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
