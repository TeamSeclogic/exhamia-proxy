// The recommended BLOCK_PATHS list is written out in several places people copy from: the Worker's own list
// of admin tools (never tracked by analytics), wrangler.jsonc, the multi-Worker example, the Deploy button's
// description, the README and the tests. They must never drift apart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const quoted = (text) => [...text.matchAll(/"(\/[^"]*)"/g)].map((m) => m[1]);

const EXPECTED = quoted(/const ADMIN_PATHS = parseBlockPaths\(\[([^\]]*)\]\)/.exec(read("src/index.js"))[1]);

test("the Worker's own list is there to compare against", () => {
  assert.ok(EXPECTED.length >= 10);
  assert.equal(EXPECTED[0], "/ords/r/apex");
});

test("wrangler.jsonc offers the same entries, commented out", () => {
  const block = /"BLOCK_PATHS": \[([\s\S]*?)\]/.exec(read("wrangler.jsonc"))[1];
  assert.deepEqual([...block.matchAll(/^\s*\/\/ "(\/[^"]*)",/gm)].map((m) => m[1]), EXPECTED);
});

test("every environment in the multi-Worker example uses the same list", () => {
  const lists = [...read("wrangler.multi-example.jsonc").matchAll(/"BLOCK_PATHS": \[([^\]]*)\]/g)].map((m) => quoted(m[1]));
  assert.equal(lists.length, 3);
  for (const list of lists) assert.deepEqual(list, EXPECTED);
});

test("the Deploy button's description recommends the same list", () => {
  const description = JSON.parse(read("package.json")).cloudflare.bindings.BLOCK_PATHS.description;
  assert.deepEqual(/enter `([^`]*)`/.exec(description)[1].split(/,\s*/), EXPECTED);
});

test("the README's table explains every entry", () => {
  const table = read("README.md").split("### What each entry hides")[1].split("\n\n")[1];
  assert.deepEqual([...table.matchAll(/`(\/[^`]*)`/g)].map((m) => m[1]), EXPECTED);
});

test("the tests use the same list", () => {
  const list = /const RECOMMENDED = \[([^\]]*)\]/.exec(read("test/block-paths.test.js"))[1];
  assert.deepEqual(quoted(list), EXPECTED);
});
