// Deletes a deployed Worker: the one a wrangler config file deploys. Wrangler asks you to confirm first.
//   npm run undeploy                                  -> wrangler.jsonc's Worker
//   npm run undeploy:local                            -> wrangler.local.jsonc's Worker
//   npm run undeploy:multi:local -- --env lufc        -> one environment's Worker
//   npm run undeploy -- -c <file> [--env <name>]      -> any other config file
// In a file with environments, --env is required; to delete that file's main (top-level) Worker, add --main.
// Add --dry-run to check without deleting. Nothing on your database changes either way.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

// JSONC -> object: drops comments (but not "//" inside strings, e.g. URLs) and trailing commas.
function readJsonc(file) {
  const text = readFileSync(file, "utf8");
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i];
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else {
      out += c;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

// Every Worker a config file deploys: its main Worker plus one per environment.
function workerNames(config) {
  return [config.name, ...Object.entries(config.env ?? {}).map(([n, e]) => e.name ?? `${config.name}-${n}`)];
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

let file = "wrangler.jsonc";
let env = "";
let main = false;
const rest = [];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "-c" || a === "--config") file = args[++i] ?? "";
  else if (a.startsWith("--config=")) file = a.slice(9);
  else if (a === "-e" || a === "--env") env = args[++i] ?? "";
  else if (a.startsWith("--env=")) env = a.slice(6);
  else if (a === "--main") main = true;
  else if (a === "--name" || a.startsWith("--name=")) fail("--name isn't supported: the Worker comes from the config file (and --env).");
  else rest.push(a);
}

if (!file || !existsSync(file)) fail(`No such file: ${file}`);
let config;
try {
  config = readJsonc(file);
} catch (e) {
  fail(`Couldn't read ${file}: ${e.message}`);
}
if (!config.name) fail(`No "name" in ${file}.`);

const envs = Object.keys(config.env ?? {});
const list = envs.map((n) => `  ${n}`).join("\n");
if (env) {
  if (!envs.includes(env)) {
    fail(envs.length ? `${file} has no environment "${env}". Its environments:\n${list}` : `${file} has no environments: leave off --env.`);
  }
} else if (envs.length && !main) {
  fail(
    `${file} deploys several Workers. Say which with --env, e.g.\n  npm run undeploy -- -c ${file} --env ${envs[0]}\n` +
      `Its environments:\n${list}\nTo delete its main (top-level) Worker instead, add --main.`,
  );
}

const target = env ? (config.env[env].name ?? `${config.name}-${env}`) : config.name;
const routes = (env ? (config.env[env].routes ?? config.routes) : config.routes) ?? [];
const sharedWith = readdirSync(".").filter((f) => {
  if (!f.endsWith(".jsonc") || resolve(f) === resolve(file)) return false;
  try {
    return workerNames(readJsonc(f)).includes(target);
  } catch {
    return false;
  }
});

console.log(`Worker to delete: ${target}`);
if (routes.length) console.log(`Its domain(s): ${routes.map((r) => r.pattern ?? r).join(", ")}`);
if (sharedWith.length) {
  console.log(`WARNING: ${sharedWith.join(", ")} also deploy(s) this same Worker, so whichever file you deployed last, this deletes it.`);
}

const wranglerArgs = ["wrangler", "delete", "-c", file, ...(env ? ["--env", env] : []), ...rest];
const result = spawnSync("npx", wranglerArgs, { stdio: "inherit", shell: true });
process.exit(result.status ?? 1);
