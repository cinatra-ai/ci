// Check reusable workflows and self-check using the bundled YAML parser.
// Skip jobs that only call another workflow. This test does
// not evaluate expressions, inspect action internals or read writes to GITHUB_ENV.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { load } from "../lib/vendor/js-yaml/js-yaml.mjs";

const directory = new URL("../../.github/workflows/", import.meta.url);
const limits = { GIT_HTTP_LOW_SPEED_LIMIT: "1", GIT_HTTP_LOW_SPEED_TIME: "60" };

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
  if (!callable(workflow.on) && file !== "self-check.yml") continue;

  test(`${file} bounds each checkout and requires its retry on failure`, () => {
    for (const { steps = [] } of jobs) {
      for (let i = 0; i < steps.length; i++) {
        const first = steps[i];
        if (!first.uses?.startsWith("actions/checkout@")) continue;
        assert.ok(first.id, first.name);
        assert.equal(first["timeout-minutes"], 2);
        assert.equal(first["continue-on-error"], true);
        const retry = steps[++i];
        assert.equal(retry?.uses, first.uses, first.name);
        assert.deepEqual(retry.with, first.with);
        const guard = first.if ? `(${first.if}) && ` : "";
        assert.equal(retry.if, `${guard}steps.${first.id}.outcome != 'success'`);
        assert.equal(retry["timeout-minutes"], 4);
        // Only the attribution check has a warn mode, in which no infrastructure failure turns it red.
        assert.equal(retry["continue-on-error"], file === "truthful-attribution-gate.yml" ? "${{ inputs.mode == 'warn' }}" : undefined);
      }
    }
  });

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
