// How much of the free plan's daily Worker request allowance you've used today, from Cloudflare's analytics.
//
//   npm run usage
//
// Needs a Cloudflare API token with read-only analytics access and your account ID (see README, "Checking your
// usage"), as CF_ANALYTICS_TOKEN and CF_ANALYTICS_ACCOUNT_ID environment variables or lines in a .env file (gitignored).
// Deliberately not CLOUDFLARE_API_TOKEN: Wrangler uses that name, and a read-only token there breaks deploys.
// Without CF_ANALYTICS_ACCOUNT_ID the account is looked up, which only works if the token may also read account settings.
//
// Read-only: it only reads analytics. The token is never printed or stored by this script.

const FREE_DAILY_REQUESTS = 100_000;
const API = "https://api.cloudflare.com/client/v4";

try {
  process.loadEnvFile(".env");
} catch {
  // no .env file: use the environment as it is
}

const token = (process.env.CF_ANALYTICS_TOKEN ?? "").trim();
if (!token) {
  console.error("CF_ANALYTICS_TOKEN isn't set. Create a read-only token (README: \"Checking your usage\"), then put");
  console.error("these two lines in a file called .env in this folder (your account ID is shown by npx wrangler whoami):");
  console.error("  CF_ANALYTICS_ACCOUNT_ID=<account id>");
  console.error("  CF_ANALYTICS_TOKEN=<token>");
  process.exit(2);
}

async function cloudflare(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.success === false || body.errors?.length) {
    const messages = (body.errors ?? []).map((e) => e.message).join("; ") || `HTTP ${res.status}`;
    throw new Error(messages);
  }
  return body;
}

async function accountId() {
  const fromEnv = (process.env.CF_ANALYTICS_ACCOUNT_ID ?? "").trim();
  if (fromEnv) return { id: fromEnv, name: "" };
  const { result } = await cloudflare("/accounts?per_page=50");
  if (result.length === 1) return { id: result[0].id, name: result[0].name };
  if (!result.length) throw new Error('set CF_ANALYTICS_ACCOUNT_ID to your account ID (shown by "npx wrangler whoami"); this token can\'t look it up');
  throw new Error(`this token can see ${result.length} accounts; set CF_ANALYTICS_ACCOUNT_ID (shown by "npx wrangler whoami")`);
}

// Requests per Worker between two times. Cloudflare's analytics are sampled at high volumes and lag a few
// minutes, so treat the numbers as close estimates.
const QUERY = `
  query ($account: string!, $todayFrom: Time!, $now: Time!, $yesterdayFrom: Time!) {
    viewer {
      accounts(filter: { accountTag: $account }) {
        today: workersInvocationsAdaptive(limit: 1000, filter: { datetime_geq: $todayFrom, datetime_leq: $now }) {
          sum { requests errors }
          dimensions { scriptName }
        }
        yesterday: workersInvocationsAdaptive(limit: 1000, filter: { datetime_geq: $yesterdayFrom, datetime_lt: $todayFrom }) {
          sum { requests errors }
          dimensions { scriptName }
        }
      }
    }
  }`;

function perWorker(rows) {
  const workers = new Map();
  let requests = 0;
  let errors = 0;
  for (const row of rows ?? []) {
    const name = row.dimensions.scriptName;
    workers.set(name, (workers.get(name) ?? 0) + row.sum.requests);
    requests += row.sum.requests;
    errors += row.sum.errors;
  }
  return { workers: [...workers].sort((a, b) => b[1] - a[1]), requests, errors };
}

const n = (value) => value.toLocaleString("en-GB");
const percent = (value) => `${((value / FREE_DAILY_REQUESTS) * 100).toFixed(1)}%`;

try {
  const account = await accountId();
  const now = new Date();
  const todayFrom = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const yesterdayFrom = new Date(todayFrom.getTime() - 24 * 60 * 60 * 1000);

  const { data } = await cloudflare("/graphql", {
    method: "POST",
    body: JSON.stringify({
      query: QUERY,
      variables: { account: account.id, todayFrom: todayFrom.toISOString(), now: now.toISOString(), yesterdayFrom: yesterdayFrom.toISOString() },
    }),
  });
  const result = data?.viewer?.accounts?.[0];
  if (!result) throw new Error("no analytics returned for this account; check CF_ANALYTICS_ACCOUNT_ID and the token's access");

  const today = perWorker(result.today);
  const yesterday = perWorker(result.yesterday);
  const resetIn = todayFrom.getTime() + 24 * 60 * 60 * 1000 - now.getTime();

  console.log(account.name ? `Account: ${account.name}` : `Account: ${account.id}`);
  console.log(`Today (since 00:00 UTC): ${n(today.requests)} of ${n(FREE_DAILY_REQUESTS)} requests (${percent(today.requests)}), ${n(today.errors)} errors`);
  for (const [name, requests] of today.workers) console.log(`  ${name.padEnd(40)} ${n(requests).padStart(9)}`);
  console.log(`Resets in ${Math.floor(resetIn / 3_600_000)}h ${Math.floor((resetIn % 3_600_000) / 60_000)}m`);
  console.log(`Yesterday: ${n(yesterday.requests)} requests (${percent(yesterday.requests)}), ${n(yesterday.errors)} errors`);
  if (today.requests > FREE_DAILY_REQUESTS * 0.8) {
    console.log("Over 80% of the free allowance: consider Cloudflare's $5/month plan (see README, Known issues: Free plan limits).");
  }
  console.log("(Figures can lag a few minutes. The 100,000 limit is the free plan's; paid plans have no daily cap.)");
} catch (err) {
  console.error(`Couldn't read usage: ${err.message}`);
  if (/auth|header|token|permission/i.test(err.message)) {
    console.error("Check CF_ANALYTICS_TOKEN is the whole token and has Account > Account Analytics > Read for your account.");
  }
  // exitCode, not process.exit(): exiting straight after fetch() can crash Node on Windows.
  process.exitCode = 1;
}
