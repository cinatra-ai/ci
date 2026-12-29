// Check reusable workflows with steps of their own using the bundled YAML parser.
// Skip other triggers and jobs that only call another workflow. This test does
// not evaluate expressions, inspect action internals or read writes to GITHUB_ENV.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { load } from "../lib/vendor/js-yaml/js-yaml.mjs";

// 1000 bytes per second, not 1: while a server prepares a pack it may send only
// 5-byte keep-alive packets, about 1 byte per second, which is not reliably
// below a limit of 1.
const directory = new URL("../../.github/workflows/", import.meta.url);
const limits = { GIT_HTTP_LOW_SPEED_LIMIT: "1000", GIT_HTTP_LOW_SPEED_TIME: "60" };

function callable(on) {
  if (typeof on === "string") return on === "workflow_call";
  if (Array.isArray(on)) return on.includes("workflow_call");
  return Object.hasOwn(on ?? {}, "workflow_call");
}

let checked = 0;
for (const file of readdirSync(directory)) {
  if (!/\.ya?ml$/.test(file)) continue;
  const workflow = load(readFileSync(new URL(file, directory), "utf8"));
  const jobs = Object.values(workflow.jobs ?? {});
  if (!callable(workflow.on) || !jobs.some(job => job.steps?.length)) continue;

  checked++;
  test(`${file} sets Git transfer limits for all jobs`, () => {
    for (const [key, value] of Object.entries(limits)) {
      assert.equal(String(workflow.env?.[key]), value, key);
      for (const job of jobs) {
        for (const scope of [job, ...(job.steps ?? [])]) {
          assert.ok(!Object.hasOwn(scope.env ?? {}, key), `A job or step overrides ${key}`);
        }
      }
    }
  });
}

test("at least one reusable workflow has steps", () => {
  assert.ok(checked > 0);
});
