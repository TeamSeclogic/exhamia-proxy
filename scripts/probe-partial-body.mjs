// Does your database ignore a form submit that never arrives in full?
//
//   npm run probe:partial-upload -- <app id> [page id]
//
// With App Builder hidden (BLOCK_PATHS) or ALLOW_PATHS on, the Worker checks submits to APEX's shared addresses
// (/ords/wwv_flow.accept...) as they stream through, and holds back the last piece until the check passes. A
// refused submit is cut off there, so the database never gets it whole. That is only safe while ORDS waits for
// a whole request before acting on it: this checks that it still does. Run it after ORDS or APEX upgrades.
//
// It talks straight to your database's own address (ORIGIN_HOST from wrangler.local.jsonc, or wrangler.jsonc),
// not through the Worker, and sends ORIGIN_SECRET if you use one. It prints neither. The submits have no APEX
// session, so even the complete one is only answered with an error; nothing in your app changes.
//
// Five submits, each tagged with its own p_request value (PROBE_<run>_<name>):
//   COMPLETE      whole body                                 -> answered within a few seconds (the control)
//   HELD          all but the last 16 KB, connection kept    -> NO answer while waiting
//   CUT           all but the last 16 KB, then cut off       -> nothing to see; check the activity log
//   CHUNKED_HELD  sent in chunks, last one missing, kept     -> NO answer while waiting
//   MULTI_HELD    as a file-upload form, last 16 KB missing  -> NO answer while waiting
// It takes about 90 seconds. Afterwards, run the SQL it prints: only COMPLETE may appear in the activity log.
import tls from "node:tls";
import { existsSync, readFileSync } from "node:fs";

const [appId, pageId = "1"] = process.argv.slice(2);
if (!/^\d+$/.test(appId ?? "") || !/^\d+$/.test(pageId)) {
  console.error("Usage: npm run probe:partial-upload -- <app id> [page id]");
  console.error("The app id is the number App Builder shows next to your app's name.");
  process.exitCode = 2;
} else {
  await main();
}

async function main() {
  const file = existsSync("wrangler.local.jsonc") ? "wrangler.local.jsonc" : "wrangler.jsonc";
  // Whole-line // comments only: values (URLs) can contain "//".
  const config = readFileSync(file, "utf8").split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
  const setting = (name) => new RegExp(`"${name}"\\s*:\\s*"([^"]*)"`).exec(config)?.[1] ?? "";
  const host = setting("ORIGIN_HOST").trim().replace(/^https?:\/\//i, "").split("/")[0].toLowerCase();
  const secret = setting("ORIGIN_SECRET").trim();
  if (!host) {
    console.error(`No ORIGIN_HOST in ${file}`);
    process.exitCode = 2;
    return;
  }
  const redact = (text) => text.replaceAll(host, "<origin>").replaceAll(secret || "\u0000", "<secret>");

  const run = Date.now().toString(36).toUpperCase();
  const WAIT_MS = 25_000;
  const HOLD_BACK = 16 * 1024;
  // In p_json (a parameter wwv_flow.accept takes), big enough to arrive in several pieces, like an upload.
  const json = JSON.stringify({ pageItems: null, salt: "probe", pad: "x".repeat(256 * 1024) });

  const fields = (name) =>
    `p_flow_id=${appId}&p_flow_step_id=${pageId}&p_instance=0&p_request=PROBE_${run}_${name}&p_json=${encodeURIComponent(json)}`;
  const multipart = (name) => {
    const b = "----probeBoundary7MA4YWxkTrZu0gW";
    const parts = [["p_flow_id", appId], ["p_flow_step_id", pageId], ["p_instance", "0"], ["p_request", `PROBE_${run}_${name}`], ["p_json", json]];
    const body = parts.map(([k, v]) => `--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join("") + `--${b}--\r\n`;
    return { body: Buffer.from(body), type: `multipart/form-data; boundary=${b}` };
  };

  const head = (type, framing) =>
    [
      "POST /ords/wwv_flow.accept HTTP/1.1",
      `Host: ${host}`,
      `Content-Type: ${type}`,
      framing,
      `Origin: https://${host}`,
      ...(secret ? [`X-Proxy-Secret: ${secret}`] : []),
      "User-Agent: partial-body-probe",
      "Connection: close",
      "", "",
    ].join("\r\n");

  // Send `parts` in order, then wait for an answer for up to WAIT_MS, or cut the connection after a second.
  const probe = (name, parts, { cut = false } = {}) =>
    new Promise((resolve) => {
      const started = Date.now();
      let answer = "";
      let finished = false;
      const socket = tls.connect({ host, port: 443, servername: host, ALPNProtocols: ["http/1.1"] }, () => {
        for (const part of parts) socket.write(part);
        if (cut) setTimeout(() => socket.destroy(), 1000);
      });
      const done = (how) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        socket.destroy();
        const secs = ((Date.now() - started) / 1000).toFixed(1);
        const status = answer.split("\r\n")[0] || "(no answer)";
        resolve({ name, answered: Boolean(answer), line: `${name.padEnd(13)} ${how.padEnd(26)} after ${secs.padStart(5)} s: ${redact(status)}` });
      };
      const timer = setTimeout(() => done("waited, then gave up"), cut ? 3000 : WAIT_MS);
      socket.on("data", (d) => (answer += d.toString("latin1")));
      socket.on("end", () => done("origin closed"));
      socket.on("close", () => done(answer ? "answered" : "connection closed"));
      socket.on("error", (e) => done(`error ${e.code ?? e.message}`));
    });

  console.log("Sending five test submits to your database; this takes about 90 seconds...\n");
  const urlencoded = "application/x-www-form-urlencoded";
  const whole = (name) => Buffer.from(fields(name));
  const results = [];

  let body = whole("COMPLETE");
  results.push(await probe("COMPLETE", [head(urlencoded, `Content-Length: ${body.length}`), body]));
  body = whole("HELD");
  results.push(await probe("HELD", [head(urlencoded, `Content-Length: ${body.length}`), body.subarray(0, -HOLD_BACK)]));
  body = whole("CUT");
  results.push(await probe("CUT", [head(urlencoded, `Content-Length: ${body.length}`), body.subarray(0, -HOLD_BACK)], { cut: true }));
  body = whole("CHUNKED_HELD");
  const sent = body.subarray(0, -HOLD_BACK);
  results.push(await probe("CHUNKED_HELD", [head(urlencoded, "Transfer-Encoding: chunked"), `${sent.length.toString(16)}\r\n`, sent, "\r\n"]));
  const mp = multipart("MULTI_HELD");
  results.push(await probe("MULTI_HELD", [head(mp.type, `Content-Length: ${mp.body.length}`), mp.body.subarray(0, -HOLD_BACK)]));

  console.log(results.map((r) => r.line).join("\n"));

  const control = results.find((r) => r.name === "COMPLETE");
  const answeredHeld = results.filter((r) => r.name.endsWith("HELD") && r.answered && !/ 40[08] /.test(r.line));
  if (!control.answered) {
    console.log("\nINCONCLUSIVE: the complete submit got no answer either, so the database may be down or unreachable.");
    process.exitCode = 1;
  } else if (answeredHeld.length) {
    console.log(`\nWARNING: the database answered incomplete submits (${answeredHeld.map((r) => r.name).join(", ")}).`);
    console.log("Don't rely on BLOCK_PATHS or ALLOW_PATHS for form submits until this is understood; please report it");
    console.log("(see SECURITY.md).");
    process.exitCode = 1;
  } else {
    console.log("\nOK so far: the database answered the complete submit and waited on the incomplete ones.");
  }

  console.log(`
To finish the check, run this in your database (as your app's schema or ADMIN). Only COMPLETE may appear;
no rows at all is fine too (APEX may not log a submit without a session):

  select view_date, application_id, page_id, page_view_type, request_value, error_message
    from apex_workspace_activity_log
   where request_value like 'PROBE\\_${run}\\_%' escape '\\'
   order by view_date;

Any HELD, CUT or MULTI_HELD row means the database acted on an incomplete submit: report it (see SECURITY.md).`);
}
