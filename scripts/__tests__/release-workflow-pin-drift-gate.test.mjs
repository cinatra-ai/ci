import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as gate from "../release-workflow-pin-drift-gate.mjs"; // source-leak-allow

const { extractReusablePin, auditPins, REUSABLE_WORKFLOW_PATH } = gate;

const GATE = path.join(import.meta.dirname, "..", "release-workflow-pin-drift-gate.mjs");

const GATED_SHA = "1e4448a75dc27b7be4d52ac3ce0734fa7c766957";
const UNGATED_SHA = "fea09b38e94c0a64f7fab3c02d34b0fe1ecf746d";

function tmpDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rwpdg-")));
}
function rm(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}
function runGate(extraArgs, opts = {}) {
  return spawnSync("node", [GATE, ...extraArgs], { encoding: "utf8", ...opts });
}

function releaseYml(ref, comment = "") {
  return [
    "name: release",
    "on:",
    "  push:",
    "    tags: ['v*']",
    "jobs:",
    "  release:",
    "    permissions:",
    "      contents: write",
    `    uses: ${REUSABLE_WORKFLOW_PATH}@${ref}${comment ? ` # ${comment}` : ""}`,
    "    secrets: inherit",
    "",
  ].join("\n");
}

/* ------------------------------ extractReusablePin ------------------------------ */

test("extractReusablePin: SHA-pinned gated ref with a version comment", () => {
  const pin = extractReusablePin(releaseYml(GATED_SHA, "v0.1.1"));
  assert.equal(pin.found, true);
  assert.equal(pin.pinnedToSha, true);
  assert.equal(pin.sha, GATED_SHA);
});

test("extractReusablePin: SHA-pinned ungated ref", () => {
  const pin = extractReusablePin(releaseYml(UNGATED_SHA, "v0.1.0"));
  assert.equal(pin.found, true);
  assert.equal(pin.pinnedToSha, true);
  assert.equal(pin.sha, UNGATED_SHA);
});

test("extractReusablePin: a mutable tag ref is found but not SHA-pinned", () => {
  const pin = extractReusablePin(releaseYml("v0.1.1"));
  assert.equal(pin.found, true);
  assert.equal(pin.pinnedToSha, false);
  assert.equal(pin.sha, null);
});

test("extractReusablePin: quoted uses key + list-dash step is parsed", () => {
  const text = `jobs:\n  release:\n    - "uses": ${REUSABLE_WORKFLOW_PATH}@${GATED_SHA} # v0.1.1\n`;
  const pin = extractReusablePin(text);
  assert.equal(pin.found, true);
  assert.equal(pin.sha, GATED_SHA);
});

test("extractReusablePin: a release.yml that does NOT call the reusable workflow => not found", () => {
  const text = "jobs:\n  release:\n    steps:\n      - run: npm publish --access public\n";
  const pin = extractReusablePin(text);
  assert.equal(pin.found, false);
});

test("extractReusablePin: non-string input => not found (defensive)", () => {
  assert.equal(extractReusablePin(null).found, false);
  assert.equal(extractReusablePin(undefined).found, false);
});

/* -------------------------------- auditPins -------------------------------- */

test("auditPins: all repos gated => clean", () => {
  const r = auditPins({
    gatedRefs: [GATED_SHA],
    repos: {
      "cinatra-ai/openai-connector": releaseYml(GATED_SHA, "v0.1.1"),
      "cinatra-ai/assistant-skills": releaseYml(GATED_SHA, "v0.1.1"),
    },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.findings, []);
  assert.equal(r.audited.length, 2);
});

test("auditPins: an ungated pin fails closed with an ungated-ref finding", () => {
  const r = auditPins({
    gatedRefs: [GATED_SHA],
    repos: {
      "cinatra-ai/openai-connector": releaseYml(GATED_SHA, "v0.1.1"),
      "cinatra-ai/nango-connector": releaseYml(UNGATED_SHA, "v0.1.0"),
    },
  });
  assert.equal(r.ok, false);
  const f = r.findings.find((x) => x.repo === "cinatra-ai/nango-connector");
  assert.ok(f, "the ungated repo must be flagged");
  assert.equal(f.reason, "ungated-ref");
  assert.equal(f.ref, UNGATED_SHA);
});

test("auditPins: a mutable-tag pin fails closed (not-sha-pinned)", () => {
  const r = auditPins({
    gatedRefs: [GATED_SHA],
    repos: { "cinatra-ai/some-connector": releaseYml("v0.1.1") },
  });
  assert.equal(r.ok, false);
  assert.equal(r.findings[0].reason, "not-sha-pinned");
});

test("auditPins: a repo with no release.yml (null) is skipped, not drift", () => {
  const r = auditPins({
    gatedRefs: [GATED_SHA],
    repos: {
      "cinatra-ai/some-agent": null,
      "cinatra-ai/openai-connector": releaseYml(GATED_SHA, "v0.1.1"),
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.audited.length, 1, "only the release repo is audited");
});

test("auditPins: a release.yml that publishes elsewhere (no reusable call) is skipped", () => {
  const r = auditPins({
    gatedRefs: [GATED_SHA],
    repos: {
      "cinatra-ai/cinatra-cli": "jobs:\n  release:\n    steps:\n      - run: npm publish\n",
    },
  });
  assert.equal(r.ok, true);
  assert.equal(r.audited.length, 0);
});

test("auditPins: gated-ref match is case-insensitive on the SHA", () => {
  const r = auditPins({
    gatedRefs: [GATED_SHA.toUpperCase()],
    repos: { "cinatra-ai/openai-connector": releaseYml(GATED_SHA, "v0.1.1") },
  });
  assert.equal(r.ok, true);
});

/* ------------------------------ the committed list ------------------------------ */

test("the committed list accepts the ref the extensions pin, the one that packs every package and the one with the approval check", () => {
  const { gatedRefs } = JSON.parse(
    fs.readFileSync(path.join(import.meta.dirname, "..", "..", "config", "release-workflow-gated-refs.json"), "utf8"),
  );
  const repos = {
    "cinatra-ai/openai-connector": releaseYml(GATED_SHA),
    "cinatra-ai/nango-connector": releaseYml("59ee18609cc83895c99a9d6c44b9006c41a770dc"),
    "example-org/approval-check": releaseYml("581f6fd6ea31ddac61df750e135da03464283914"),
  };
  assert.deepEqual(auditPins({ gatedRefs, repos }).findings, []);
});

/* ------------------------------ CLI via --repos-json ------------------------------ */

function scaffold({ repos, gatedRefs = [GATED_SHA] }) {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, "config"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "config", "release-workflow-gated-refs.json"),
    JSON.stringify({ gatedRefs })
  );
  fs.writeFileSync(path.join(root, "repos.json"), JSON.stringify(repos));
  return root;
}

test("CLI --repos-json: clean when all repos gated (exit 0)", () => {
  const root = scaffold({ repos: { "cinatra-ai/openai-connector": releaseYml(GATED_SHA, "v0.1.1") } });
  try {
    const res = runGate(["--root", root, "--repos-json", "repos.json", "--quiet"]);
    assert.equal(res.status, 0);
  } finally {
    rm(root);
  }
});

test("CLI --repos-json: an ungated pin fails closed (exit 1) and names the repo", () => {
  const root = scaffold({
    repos: {
      "cinatra-ai/openai-connector": releaseYml(GATED_SHA, "v0.1.1"),
      "cinatra-ai/nango-connector": releaseYml(UNGATED_SHA, "v0.1.0"),
    },
  });
  try {
    const res = runGate(["--root", root, "--repos-json", "repos.json"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /nango-connector/);
    assert.match(res.stderr, /release-approval/);
  } finally {
    rm(root);
  }
});

test("CLI --live: no token => red, and nothing is read", () => {
  const root = scaffold({ repos: {} });
  try {
    const env = { ...process.env };
    delete env.RELEASE_PIN_DRIFT_READ_TOKEN;
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    const res = runGate(["--root", root, "--live", "--org", "cinatra-ai"], { env });
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /no token in GH_TOKEN or GITHUB_TOKEN: nothing was read/);
  } finally {
    rm(root);
  }
});

test("CLI: an empty gated-ref allowlist fails loud (exit 2)", () => {
  const root = scaffold({ repos: {}, gatedRefs: [] });
  try {
    const res = runGate(["--root", root, "--repos-json", "repos.json"]);
    assert.equal(res.status, 2);
  } finally {
    rm(root);
  }
});

test("CLI: a non-hex gated ref fails loud (exit 2)", () => {
  const root = tmpDir();
  try {
    fs.mkdirSync(path.join(root, "config"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "config", "release-workflow-gated-refs.json"),
      JSON.stringify({ gatedRefs: ["v0.1.1"] })
    );
    fs.writeFileSync(path.join(root, "repos.json"), JSON.stringify({}));
    assert.equal(runGate(["--root", root, "--repos-json", "repos.json"]).status, 2);
  } finally {
    rm(root);
  }
});

test("CLI: neither --live nor --repos-json fails loud (exit 2)", () => {
  const root = scaffold({ repos: {} });
  try {
    assert.equal(runGate(["--root", root]).status, 2);
  } finally {
    rm(root);
  }
});

test("CLI: unknown flag fails loud (exit 2)", () => {
  assert.equal(runGate(["--bogus"]).status, 2);
});

/* ------------------------------ every call of it ------------------------------ */

const FILE = REUSABLE_WORKFLOW_PATH;
const callsOf = (text) => gate.extractReusablePins(text);

test("extractReusablePins: every call is read, not only the first", () => {
  const text = `jobs:\n  a:\n    uses: ${FILE}@${GATED_SHA}\n  b:\n    uses: ${FILE}@${UNGATED_SHA}\n`;
  assert.deepEqual(callsOf(text).map((pin) => pin.sha), [GATED_SHA, UNGATED_SHA]);
  const r = auditPins({ gatedRefs: [GATED_SHA], repos: { "example-org/two-jobs": text } });
  assert.deepEqual(r.findings, [{ repo: "example-org/two-jobs", reason: "ungated-ref", ref: UNGATED_SHA }]);
});

for (const [what, value] of [
  ["double quotes", `"${FILE}@${GATED_SHA}"`],
  ["single quotes", `'${FILE}@${GATED_SHA}' # a tag name in a comment`],
  ["another case of the owner", `Cinatra-AI/.github/.github/workflows/reusable-extension-release.yml@${GATED_SHA}`],
]) {
  test(`extractReusablePins: a pinned call written with ${what} is read`, () => {
    assert.deepEqual(callsOf(`jobs:\n  release:\n    uses: ${value}\n`).map((pin) => pin.sha), [GATED_SHA]);
  });
}

for (const [what, text] of [
  ["a flow mapping", `jobs:\n  release: { uses: ${FILE}@${GATED_SHA} }\n`],
  ["a value on the next line", `jobs:\n  release:\n    uses: >-\n      ${FILE}@${GATED_SHA}\n`],
]) {
  test(`auditPins: a call written as ${what} is not passed over`, () => {
    const r = auditPins({ gatedRefs: [GATED_SHA], repos: { "example-org/odd": text } });
    assert.deepEqual(r.findings.map((f) => f.reason), ["unreadable-call"]);
  });
}

test("extractReusablePins: a comment that names the workflow is no call", () => {
  const text = `# uses: ${FILE}@${UNGATED_SHA}\njobs:\n  release:\n    steps:\n      - run: npm publish # see ${FILE}@main\n`;
  assert.deepEqual(callsOf(text), []);
});

test("a # inside quotes is no comment, so the call behind it is judged", () => {
  const flow = `jobs:\n  release: { name: "Release #1", uses: ${REUSABLE_WORKFLOW_PATH}@main }\n`;
  const { findings } = auditPins({ gatedRefs: [GATED_SHA], repos: { "example-org/flow": flow } });
  assert.deepEqual(findings.map((f) => f.reason), ["unreadable-call"]);
  // The apostrophe of a word opens no quote: what follows the # stays a comment.
  assert.deepEqual(callsOf(`name: don't # ${REUSABLE_WORKFLOW_PATH}@main\n`), []);
});

/* -------------------------- the approval environment -------------------------- */

const REVIEWERS = { type: "required_reviewers", reviewers: [{ type: "User", reviewer: { login: "reviewer" } }] };
const GOOD = { name: "release-approval", can_admins_bypass: false, protection_rules: [REVIEWERS] };

test("environmentFaults: a required reviewer and no bypass for administrators is clean", () => {
  assert.deepEqual(gate.environmentFaults(GOOD), []);
});

for (const [what, environment, faults] of [
  ["is missing", null, ["no-environment"]],
  ["has no rule", { ...GOOD, protection_rules: [] }, ["no-required-reviewer"]],
  ["has a wait timer only", { ...GOOD, protection_rules: [{ type: "wait_timer", wait_timer: 5 }] }, ["no-required-reviewer"]],
  ["names no reviewer", { ...GOOD, protection_rules: [{ type: "required_reviewers", reviewers: [] }] }, ["no-required-reviewer"]],
  ["lets administrators bypass", { ...GOOD, can_admins_bypass: true }, ["admins-can-bypass"]],
  ["does not say whether administrators bypass", { name: "release-approval", protection_rules: [REVIEWERS] }, ["admins-can-bypass"]],
  ["has neither", { name: "release-approval", can_admins_bypass: true, protection_rules: [] }, ["no-required-reviewer", "admins-can-bypass"]],
]) {
  test(`environmentFaults: an environment that ${what}`, () => {
    assert.deepEqual(gate.environmentFaults(environment), faults);
  });
}

/* -------------------------------- the live scan -------------------------------- */

const repository = (name, extra = {}) => ({ name, full_name: `example-org/${name}`, private: false, archived: false, ...extra });
const asFile = (text) => ({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") });

// A stand-in for api.github.com. `answers` maps a path (without the host) to
// [status, body, headers] or to a list of such answers, one per request.
function github(answers) {
  const requests = [];
  const seen = new Map();
  const fetchImpl = async (url, init) => {
    const where = url.replace("https://api.github.com/", "");
    requests.push({ where, headers: init.headers });
    let answer = answers[where] ?? [404, { message: "Not Found" }];
    if (Array.isArray(answer[0])) {
      const n = seen.get(where) ?? 0;
      seen.set(where, n + 1);
      answer = answer[Math.min(n, answer.length - 1)];
    }
    if (answer instanceof Error) throw answer;
    const [status, body, headers] = answer;
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
  };
  return { fetchImpl, requests };
}

const LIST = "orgs/example-org/repos?per_page=100&type=all&page=1";
const ymlOf = (name) => `repos/example-org/${name}/contents/.github/workflows/release.yml`;
const envOf = (name) => `repos/example-org/${name}/environments/release-approval`;
const repoOf = (name) => `repos/example-org/${name}`;
const GONE = "the repository cannot be read (HTTP 404)";

// An organisation with one good caller and one repository without a release.yml.
function org(overrides = {}) {
  return {
    [LIST]: [200, [repository("good"), repository("plain")]],
    [ymlOf("good")]: [200, asFile(releaseYml(GATED_SHA))],
    [envOf("good")]: [200, GOOD],
    [repoOf("plain")]: [200, repository("plain")],
    ...overrides,
  };
}

async function scan(answers, options = {}) {
  const api = github(answers);
  const waits = [];
  const result = await gate.scanOrg({
    org: "example-org",
    gatedRefs: [GATED_SHA],
    token: "built-in",
    fetchImpl: api.fetchImpl,
    sleep: async (ms) => waits.push(ms),
    ...options,
  });
  return { result, requests: api.requests, waits };
}

test("scanOrg: a clean organisation is green and counts what it read", async () => {
  const { result, requests } = await scan(org());
  assert.equal(result.ok, true);
  assert.deepEqual([result.live, result.read, result.callers, result.requests], [2, 2, 1, 5]);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(result.unread, []);
  assert.deepEqual(
    requests.map((r) => r.where).sort(),
    [LIST, envOf("good"), ymlOf("good"), ymlOf("plain"), repoOf("plain")].sort(),
  );
  assert.ok(requests.every((r) => r.headers.authorization === "Bearer built-in"));
});

test("scanOrg: archived repositories are left out, private ones are counted and not read", async () => {
  const { result, requests } = await scan(
    org({ [LIST]: [200, [repository("good"), repository("old", { archived: true }), repository("secret", { private: true })]] }),
  );
  assert.equal(result.ok, true);
  assert.deepEqual([result.live, result.read, result.privateVisible], [1, 1, 1]);
  assert.ok(requests.every((r) => !/\/(old|secret)\//.test(r.where)));
});

test("scanOrg: the repository list is read to its last page", async () => {
  const first = Array.from({ length: 100 }, (_, n) => repository(`r${n}`));
  const there = Object.fromEntries(first.map((repo) => [repoOf(repo.name), [200, repo]]));
  const { result } = await scan(
    org({ [LIST]: [200, first], "orgs/example-org/repos?per_page=100&type=all&page=2": [200, [repository("good")]], ...there }),
  );
  assert.deepEqual([result.live, result.read, result.callers, result.ok], [101, 101, 1, true]);
});

for (const [what, overrides, reason] of [
  ["the environment is missing", { [envOf("good")]: [404, {}] }, "no-environment"],
  ["the environment has no reviewer", { [envOf("good")]: [200, { ...GOOD, protection_rules: [] }] }, "no-required-reviewer"],
  ["administrators can bypass", { [envOf("good")]: [200, { ...GOOD, can_admins_bypass: true }] }, "admins-can-bypass"],
  ["the pin is not on the list", { [ymlOf("good")]: [200, asFile(releaseYml(UNGATED_SHA))] }, "ungated-ref"],
  ["the pin is a tag", { [ymlOf("good")]: [200, asFile(releaseYml("v0.1.1"))] }, "not-sha-pinned"],
]) {
  test(`scanOrg: red when ${what}`, async () => {
    const { result } = await scan(org(overrides));
    assert.equal(result.ok, false);
    assert.deepEqual(result.findings.map((f) => [f.repo, f.reason]), [["example-org/good", reason]]);
  });
}

for (const [what, overrides, reason, tries] of [
  ["release.yml answers with a server error", { [ymlOf("plain")]: [500, {}] }, "HTTP 500", 3],
  ["the request fails", { [ymlOf("plain")]: new Error("socket hang up") }, "the request failed: socket hang up", 3],
  [
    "the connection is reset",
    { [ymlOf("plain")]: new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }) },
    "the request failed: fetch failed (ECONNRESET)",
    3,
  ],
  ["access is refused", { [ymlOf("plain")]: [403, {}, { "x-ratelimit-remaining": "99" }] }, "HTTP 403", 1],
  ["the token is not accepted", { [ymlOf("plain")]: [401, {}] }, "HTTP 401", 1],
  ["the answer is no JSON", { [ymlOf("plain")]: [200, "<html>"] }, "the answer is not JSON", 3],
  ["release.yml is a directory", { [ymlOf("plain")]: [200, [{ type: "file" }]] }, "release.yml cannot be read as a file", 1],
  ["release.yml is too large for its content", { [ymlOf("plain")]: [200, { type: "file", encoding: "none", content: "" }] }, "release.yml cannot be read as a file", 1],
]) {
  test(`scanOrg: red when a repository cannot be read because ${what}`, async () => {
    const { result, requests } = await scan(org(overrides));
    assert.equal(result.ok, false);
    assert.deepEqual(result.unread, [{ repo: "example-org/plain", reason }]);
    assert.deepEqual([result.live, result.read], [2, 1]);
    assert.equal(requests.filter((r) => r.where === ymlOf("plain")).length, tries);
  });
}

for (const [what, answer] of [
  ["is refused", [403, {}, { "x-ratelimit-remaining": "5" }]],
  ["has no list of rules", [200, { name: "release-approval" }]],
]) {
  test(`scanOrg: red when the environment ${what}; the pin is still judged`, async () => {
    const { result } = await scan(org({ [ymlOf("good")]: [200, asFile(releaseYml(UNGATED_SHA))], [envOf("good")]: answer }));
    assert.equal(result.ok, false);
    assert.deepEqual(result.unread.map((u) => u.repo), ["example-org/good"]);
    assert.deepEqual(result.findings.map((f) => f.reason), ["ungated-ref"]);
    assert.deepEqual([result.read, result.callers], [1, 0]);
  });
}

test("scanOrg: a read that fails once is tried again", async () => {
  const { result, waits } = await scan(org({ [envOf("good")]: [[502, {}], [200, GOOD]] }));
  assert.equal(result.ok, true);
  assert.deepEqual(waits, [2000]);
});

const MORNING = Date.parse("2027-01-02T06:23:00Z");
const ALL_SPENT = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Date.parse("2027-01-02T07:00:00Z") / 1000) };
const SPENT_REASON = "HTTP 403: the hourly limit of the token is spent; the next read is allowed after 2027-01-02T07:00:00Z";
const SLOW = "GitHub reached a limit of reads; the next read is allowed";

for (const [what, answer, reason] of [
  ["the hourly limit is spent", [403, {}, ALL_SPENT], SPENT_REASON],
  ["403 asks for a wait", [403, {}, { "retry-after": "120", "x-ratelimit-remaining": "9" }], `HTTP 403: ${SLOW} after 2027-01-02T06:25:00Z`],
  ["429 asks for a wait", [429, {}, { "retry-after": "5" }], `HTTP 429: ${SLOW} after 2027-01-02T06:23:05Z`],
  ["429 names no time", [429, {}], `HTTP 429: ${SLOW} in a minute at the earliest`],
  [
    "403 names a secondary rate limit without headers",
    [403, { message: "You have exceeded a secondary rate limit." }],
    `HTTP 403: ${SLOW} in a minute at the earliest`,
  ],
]) {
  test(`scanOrg: a limit answer (${what}) is not retried, and nothing more is asked`, async () => {
    const { result, requests, waits } = await scan(org({ [ymlOf("good")]: answer }), {
      concurrency: 1,
      now: () => MORNING,
    });
    assert.equal(result.ok, false);
    assert.deepEqual(requests.map((r) => r.where), [LIST, ymlOf("good")]);
    assert.deepEqual(waits, []);
    assert.deepEqual(result.unread, [
      { repo: "example-org/good", reason },
      { repo: "example-org/plain", reason: `not asked: ${reason}` },
    ]);
  });
}

test("scanOrg: what is not read when the time is up counts as unread", async () => {
  let clock = 0;
  const { result } = await scan(org(), { concurrency: 1, now: () => (clock += 100_000) });
  assert.equal(result.ok, false);
  assert.ok(result.unread.length > 0);
  assert.match(result.unread.at(-1).reason, /the time for the scan is up/);
});

test("scanOrg: a list that cannot be read is an error, not an empty organisation", async () => {
  await assert.rejects(scan(org({ [LIST]: [404, {}] })), /the repository list of example-org could not be read \(HTTP 404\)/);
  await assert.rejects(scan(org({ [LIST]: [200, { message: "no list" }] })), /the repository list of example-org could not be read/);
});

test("scanOrg: red when no repository calls the shared workflow", async () => {
  const { result } = await scan(org({ [ymlOf("good")]: [404, {}], [repoOf("good")]: [200, repository("good")] }));
  assert.deepEqual([result.unread, result.findings], [[], []]);
  assert.equal(result.callers, 0);
  assert.equal(result.ok, false);
});

test("scanOrg --only: reads the named repositories without the list", async () => {
  const { result, requests } = await scan(org(), { only: ["plain"] });
  assert.equal(result.ok, true);
  assert.deepEqual(requests.map((r) => r.where), [ymlOf("plain"), repoOf("plain")]);
});

test("scanOrg --only: a name typed wrong is unread and red, not a repository without a release.yml", async () => {
  const { result } = await scan(org(), { only: ["plian"] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.unread, [{ repo: "example-org/plian", reason: GONE }]);
  assert.deepEqual([result.live, result.read], [1, 0]);
});

test("scanOrg: a listed repository that is gone when it is read is unread, and the scan is red", async () => {
  const { result } = await scan(org({ [repoOf("plain")]: [404, {}] }));
  assert.equal(result.ok, false);
  assert.deepEqual(result.unread, [{ repo: "example-org/plain", reason: GONE }]);
});

/* ------------------------------ the live run as a CLI ------------------------------ */

// The process reads the same stand-in, loaded in front of the gate.
function runLive(answers, args = []) {
  const root = scaffold({ repos: {} });
  const stub = path.join(root, "github-stub.mjs");
  fs.writeFileSync(
    stub,
    `const answers = ${JSON.stringify(answers)};
globalThis.fetch = async (url) => {
  const [status, body] = answers[url.replace("https://api.github.com/", "")] ?? [404, {}];
  return new Response(JSON.stringify(body), { status });
};
`,
  );
  const summary = path.join(root, "summary.md");
  const env = { ...process.env, GH_TOKEN: "built-in", GITHUB_STEP_SUMMARY: summary };
  const res = spawnSync(
    "node",
    ["--import", pathToFileURL(stub).href, GATE, "--root", root, "--live", "--org", "example-org", ...args],
    { encoding: "utf8", env },
  );
  const text = fs.existsSync(summary) ? fs.readFileSync(summary, "utf8") : "";
  rm(root);
  return { ...res, summary: text };
}

test("CLI --live: green, with the number of repositories read in the step summary", () => {
  const res = runLive(org());
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.summary, /Repositories read: 2 of 2 public, not archived repositories of example-org\./);
  assert.match(res.summary, /Of those, 1 call the shared release workflow\./);
  assert.match(res.summary, /Private repositories are not read \(none is visible to this token, so their number is not known\)\./);
});

test("CLI --live: red, naming a repository without the environment and one not read", () => {
  const res = runLive(org({ [envOf("good")]: [404, {}], [ymlOf("plain")]: [401, {}] }));
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.summary, /Repositories read: 1 of 2 /);
  assert.match(res.summary, /example-org\/good: has no release-approval environment/);
  assert.match(res.summary, /example-org\/plain: HTTP 401/);
});

test("CLI --live: red when the list cannot be read", () => {
  const res = runLive(org({ [LIST]: [401, {}] }));
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /the repository list of example-org could not be read \(HTTP 401\)/);
  assert.match(res.summary, /Not scanned.*the repository list of example-org could not be read \(HTTP 401\)/);
});

test("CLI --live: --only that names no repository is refused", () => {
  const res = runLive(org(), ["--only", ","]);
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /--only names no repository: nothing was read/);
});

/* -------------------------------- the workflow -------------------------------- */

test("the reusable workflow reads with the built-in token, takes no secret and asks no write right", () => {
  const yml = fs.readFileSync(
    path.join(import.meta.dirname, "..", "..", ".github", "workflows", "release-workflow-pin-drift-gate.yml"), // source-leak-allow
    "utf8",
  );
  const code = yml.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
  assert.match(code, /GH_TOKEN: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(code, /secrets/);
  assert.doesNotMatch(code, /:\s*write\b/);
});
