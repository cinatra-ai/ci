#!/usr/bin/env node
/**
 * release-workflow-pin-drift-gate — fails CLOSED if any Cinatra extension /
 * connector repo's `.github/workflows/release.yml` calls the central
 * `reusable-extension-release.yml` at a ref that is NOT a gated ref (i.e. a ref
 * whose `release` job is NOT behind the `release-approval` Environment), or if
 * that Environment does not ask a person in that repo.
 *
 * WHY THIS EXISTS: the approval pause of a release depends on two things in each
 *   repo: the pinned commit of the reusable workflow (its release job names the
 *   `release-approval` Environment from 1e4448a, v0.1.1, on) and the settings of
 *   that Environment. A repo can keep or copy an old pin, and GitHub creates a
 *   missing Environment without any rule; either way a release would run without
 *   a person. So the scan reads every repo, not only those that opted in.
 *
 * WHAT IT CHECKS, for every public, not archived repo of the org whose
 * `.github/workflows/release.yml` (on the default branch) calls the workflow:
 *   - every call is a `uses:` line the scan can read,
 *   - every call is pinned to a 40-char SHA (not a mutable tag/branch),
 *   - each SHA is in the committed gated-ref allowlist (config/release-workflow-gated-refs.json),
 *   - the repo has the Environment `release-approval`, with at least one required
 *     reviewer, and administrators cannot bypass it.
 *   Any of these failing => the scan exits nonzero. A repo it could not read
 *   fails it too: it is never green about a repo it did not read.
 *
 * WHY AN ALLOWLIST OF GATED SHAS (not a "minimum ref"):
 *   Commit SHAs are not orderable, so "below the gated minimum" cannot be a SHA
 *   comparison. The gated set is a CURATED allowlist: every ref whose release job
 *   carries the `environment: release-approval` wall. Publishing a new gated
 *   reusable-workflow tag => add its SHA to the allowlist (and Renovate/pin bumps
 *   move repos onto it). A ref NOT in the allowlist is treated as ungated.
 *
 * AUTH / EXECUTION MODEL:
 *   The live scan reads public data only, with the workflow's own built-in token
 *   (GH_TOKEN, else GITHUB_TOKEN): no secret, read rights only. Without a token
 *   the scan is RED. Private repos are not visible to that token; they are counted
 *   when the repo list shows them and are never read. This is a SCHEDULED job,
 *   NOT a required PR status check (the drift lives in OTHER repos than the one a
 *   PR touches).
 *
 * REQUEST BUDGET: one request per page of the repo list, one per public repo and
 *   one more per caller or repo without a release.yml. The built-in token allows
 *   1,000 requests an hour. Four requests run at a time. A failed request or a server error is tried up to
 *   three times. The scan stops asking after four minutes, or at a limit answer
 *   of GitHub (no retry; it names the time), and everything not read by then
 *   fails it.
 *
 * The pin core (`auditPins`) is pure and offline-testable: it takes the
 * gated-ref allowlist and a map of { repo -> release.yml text | null }. The live
 * scan (`scanOrg`, over `fetch`) is used only with `--live`. A
 * `--repos-json <file>` hook feeds the map directly: it judges the pins alone.
 *
 * Zero runtime dependencies (node builtins).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GATE_VERSION = "0.2.0";

const REUSABLE_WORKFLOW_PATH =
  "cinatra-ai/.github/.github/workflows/reusable-extension-release.yml";
const APPROVAL_ENVIRONMENT = "release-approval";

const API = "https://api.github.com";
const RETRY_DELAYS_MS = [2_000, 5_000];
const REQUEST_TIMEOUT_MS = 15_000;
const SCAN_BUDGET_MS = 240_000;
const CONCURRENCY = 4;

/* ------------------------------- pin parsing ------------------------------- */

// A `uses:` line (block style, optional list dash + quotes) whose value is the
// reusable-extension-release workflow. Captures the value after the colon.
const USES_LINE_RE = /^\s*(?:-\s+)?(["']?)uses\1\s*:[ \t]*(.*?)[ \t]*$/;

// A line without its comment. A `#` begins one at the line start or after white
// space, but not inside a quoted value. A quote opens only where a value can
// start, so the apostrophe of a word opens none.
function withoutComment(line) {
  let quote = null;
  let before = ""; // the last character before this one that is no white space
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) {
        if (quote === "'" && line[i + 1] === "'") i++;
        else quote = null;
      }
    } else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    } else if ((c === '"' || c === "'") && (before === "" || ":[{,-?".includes(before))) {
      quote = c;
    }
    if (!/\s/.test(c)) before = c;
  }
  return line;
}

/**
 * Every call of the reusable-extension-release workflow in a release.yml text,
 * in file order. Each is { raw, sha, pinnedToSha, unreadable }:
 *   raw        — the ref token after `@`, or the whole value / line.
 *   sha        — the 40-hex SHA if the ref is SHA-pinned, else null.
 *   pinnedToSha— whether the ref is an immutable 40-char SHA (vs a mutable tag/branch).
 *   unreadable — a ref of the workflow stands outside a `uses:` line (a flow
 *                mapping, a value on the next line): the scan cannot judge it.
 * Comments are no calls. GitHub reads owner and repo names in any case.
 */
function extractReusablePins(text) {
  if (typeof text !== "string") return [];
  const wanted = REUSABLE_WORKFLOW_PATH.toLowerCase();
  const pins = [];
  for (const line of text.split(/\r?\n/)) {
    const code = withoutComment(line);
    const lower = code.toLowerCase();
    if (!lower.includes(wanted)) continue;
    const m = USES_LINE_RE.exec(code);
    const value = m ? m[2] : "";
    const at = value.toLowerCase().indexOf(`${wanted}@`);
    if (at !== -1) {
      const refToken = value.slice(at + wanted.length + 1).split(/[\s"']/, 1)[0];
      const sha = /^[0-9a-f]{40}$/.test(refToken) ? refToken : null;
      pins.push({ raw: refToken, sha, pinnedToSha: Boolean(sha), unreadable: false });
    } else if (value.toLowerCase().includes(wanted)) {
      // Referenced but with no `@ref` (e.g. a mutable default) — a call, unpinned.
      pins.push({ raw: value, sha: null, pinnedToSha: false, unreadable: false });
    } else if (lower.includes(`${wanted}@`)) {
      pins.push({ raw: code.trim(), sha: null, pinnedToSha: false, unreadable: true });
    }
  }
  return pins;
}

// The first call: { found, raw, sha, pinnedToSha }.
function extractReusablePin(text) {
  const [pin] = extractReusablePins(text);
  if (!pin) return { found: false, raw: null, sha: null, pinnedToSha: false };
  return { found: true, raw: pin.raw, sha: pin.sha, pinnedToSha: pin.pinnedToSha };
}

/* --------------------------------- audit --------------------------------- */

/**
 * Pure audit core. Inputs:
 *   gatedRefs: string[]  — 40-hex SHAs whose reusable-release job carries the wall.
 *   repos:     { [repo:string]: string | null }  — release.yml text, or null if absent.
 * A repo maps to `null` when it has NO release.yml (not an extension release repo)
 * — those are SKIPPED (not drift). A repo present here with release.yml text is
 * audited. A repo whose release.yml does NOT call the reusable workflow is also
 * skipped (its release path is elsewhere, e.g. direct npm publish).
 * Returns { ok, findings: [{repo, reason, ref}], audited: [{repo, ref, gated}] }.
 */
function auditPins({ gatedRefs, repos }) {
  const gated = new Set((gatedRefs || []).map((s) => String(s).toLowerCase()));
  const findings = [];
  const audited = [];
  for (const repo of Object.keys(repos).sort()) {
    const text = repos[repo];
    if (text == null) continue; // no release.yml — not a release repo
    const pins = extractReusablePins(text);
    if (!pins.length) continue; // release.yml exists but does not call the reusable workflow
    let allGated = true;
    for (const pin of pins) {
      const reason = pin.unreadable
        ? "unreadable-call"
        : !pin.pinnedToSha
          ? "not-sha-pinned"
          : !gated.has(pin.sha.toLowerCase())
            ? "ungated-ref"
            : null;
      if (!reason) continue;
      allGated = false;
      findings.push({ repo, reason, ref: pin.sha ?? pin.raw });
    }
    audited.push({ repo, ref: pins[0].sha ?? pins[0].raw, gated: allGated });
  }
  return { ok: findings.length === 0, findings, audited };
}

/** What is wrong with a repo's release-approval environment (null = it has none). */
function environmentFaults(environment) {
  if (environment === null) return ["no-environment"];
  const reviewers = environment.protection_rules
    .filter((rule) => rule?.type === "required_reviewers")
    .flatMap((rule) => (Array.isArray(rule.reviewers) ? rule.reviewers : []));
  const faults = [];
  if (!reviewers.length) faults.push("no-required-reviewer");
  if (environment.can_admins_bypass !== false) faults.push("admins-can-bypass");
  return faults;
}

const REASONS = {
  "ungated-ref":
    "pins reusable-extension-release at a ref NOT in the gated allowlist (release job would run with NO release-approval Environment pause — fails open)",
  "not-sha-pinned":
    "does not SHA-pin reusable-extension-release (a mutable tag/branch can silently drop the release-approval wall)",
  "unreadable-call":
    "names the reusable-extension-release ref outside a `uses:` line, where the scan cannot judge it (write it as `uses: <workflow>@<sha>` on one line)",
  "no-environment": "has no release-approval environment",
  "no-required-reviewer": "has a release-approval environment without a required reviewer",
  "admins-can-bypass": "has a release-approval environment that administrators can bypass (can_admins_bypass is not false)",
};

function reportFindings(findings) {
  return findings
    .map(
      (f) =>
        `  - ${f.repo}: ${REASONS[f.reason] || f.reason}` +
        (f.ref === undefined ? "" : `\n      ref: ${JSON.stringify(f.ref)}`),
    )
    .join("\n");
}

/* ------------------------------ live scan ------------------------------- */

// Reads of api.github.com. `get` answers { status: 200 | 404, body } and throws on
// everything else: a failed request, a server error and an answer that is not JSON
// are tried twice more; a limit answer and the end of the time budget stop all
// further reads.
function makeReader({ token, fetchImpl, sleep, now, budgetMs }) {
  const deadline = now() + budgetMs;
  const usage = { requests: 0, remaining: null };
  let limit = null;

  // Why GitHub gives no further read now, and from when it does. A limit answer
  // is not retried: it ends the scan, and the next run reads again.
  function limitReason(res, text) {
    const spent = res.headers.get("x-ratelimit-remaining") === "0";
    const wait = Number(res.headers.get("retry-after"));
    const limited =
      res.status === 429 ||
      (res.status === 403 && (spent || res.headers.has("retry-after") || /rate limit/i.test(text)));
    if (!limited) return null;
    const again = Math.max(
      wait > 0 ? now() + wait * 1000 : 0,
      spent ? Number(res.headers.get("x-ratelimit-reset")) * 1000 || 0 : 0,
    );
    const what = spent ? "the hourly limit of the token is spent" : "GitHub reached a limit of reads";
    const when = again ? `after ${new Date(again).toISOString().replace(/\.\d{3}Z$/, "Z")}` : "in a minute at the earliest";
    return `HTTP ${res.status}: ${what}; the next read is allowed ${when}`;
  }

  async function get(where) {
    for (let tries = 0; ; tries += 1) {
      if (limit) throw new Error(`not asked: ${limit}`);
      if (now() >= deadline) throw new Error("not asked: the time for the scan is up");
      let reason;
      let res;
      let text;
      try {
        usage.requests += 1;
        res = await fetchImpl(`${API}/${where}`, {
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${token}`,
            "user-agent": "cinatra-release-pin-scan",
            "x-github-api-version": "2022-11-28",
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        text = await res.text();
      } catch (e) {
        res = null;
        reason = `the request failed: ${e.message}` + (e.cause?.code ? ` (${e.cause.code})` : "");
      }
      if (res) {
        const remaining = res.headers.get("x-ratelimit-remaining");
        if (remaining !== null) usage.remaining = Number(remaining);
        if (res.status === 404) return { status: 404, body: null };
        if (res.status === 200) {
          try {
            return { status: 200, body: JSON.parse(text) };
          } catch {
            reason = "the answer is not JSON";
          }
        } else {
          const limited = limitReason(res, text);
          if (limited) {
            limit = limited;
            throw new Error(limited);
          }
          reason = `HTTP ${res.status}`;
          if (res.status < 500) throw new Error(reason);
        }
      }
      if (tries === RETRY_DELAYS_MS.length) throw new Error(reason);
      await sleep(RETRY_DELAYS_MS[tries]);
    }
  }

  return { get, usage };
}

// Every repo of the org that the token sees, page by page.
async function listRepos(get, org) {
  const repos = [];
  for (let page = 1; ; page += 1) {
    let answer;
    try {
      answer = await get(`orgs/${org}/repos?per_page=100&type=all&page=${page}`);
    } catch (e) {
      throw new Error(`the repository list of ${org} could not be read (${e.message})`);
    }
    if (!Array.isArray(answer.body)) {
      throw new Error(`the repository list of ${org} could not be read (HTTP ${answer.status})`);
    }
    repos.push(...answer.body);
    if (answer.body.length < 100) return repos;
  }
}

// One repo: its release.yml and, when that calls the shared workflow, its
// approval environment. `unread` says why a part of it could not be read.
async function readRepo(get, repo) {
  const read = { repo, releaseYml: null, caller: false, environment: undefined, unread: null };
  try {
    const answer = await get(`repos/${repo}/contents/.github/workflows/release.yml`);
    if (answer.status === 404) {
      // No release.yml, or no repository there: a name typed wrong, or one that
      // is gone since the list was read. Only the first of these is a read.
      if ((await get(`repos/${repo}`)).status === 404) throw new Error("the repository cannot be read (HTTP 404)");
      return read;
    }
    const file = answer.body;
    if (file?.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string") {
      throw new Error("release.yml cannot be read as a file");
    }
    read.releaseYml = Buffer.from(file.content, "base64").toString("utf8");
    read.caller = extractReusablePins(read.releaseYml).length > 0;
    if (!read.caller) return read;
    const environment = await get(`repos/${repo}/environments/${APPROVAL_ENVIRONMENT}`);
    if (environment.status === 200 && !Array.isArray(environment.body?.protection_rules)) {
      throw new Error("the release-approval environment cannot be read");
    }
    read.environment = environment.body;
  } catch (e) {
    read.unread = e.message;
  }
  return read;
}

/**
 * The live scan. Returns { ok, live, read, callers, privateVisible, findings,
 * unread, requests, remaining }; throws when the repo list cannot be read.
 * `only` names repos to read instead of the list.
 */
async function scanOrg({
  org,
  gatedRefs,
  token,
  only = null,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
  now = Date.now,
  budgetMs = SCAN_BUDGET_MS,
  concurrency = CONCURRENCY,
}) {
  const { get, usage } = makeReader({ token, fetchImpl, sleep, now, budgetMs });
  let names;
  let privateVisible = 0;
  if (only) {
    if (!only.length) throw new Error("--only names no repository: nothing was read");
    names = only.map((name) => (name.includes("/") ? name : `${org}/${name}`));
  } else {
    const listed = (await listRepos(get, org)).filter((repo) => !repo.archived);
    privateVisible = listed.filter((repo) => repo.private).length;
    names = listed.filter((repo) => !repo.private).map((repo) => `${org}/${repo.name}`);
  }

  const queue = [...names];
  const reads = [];
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (queue.length) reads.push(await readRepo(get, queue.shift()));
    }),
  );
  reads.sort((a, b) => (a.repo < b.repo ? -1 : 1));

  const repos = Object.fromEntries(reads.map((r) => [r.repo, r.releaseYml]));
  const findings = auditPins({ gatedRefs, repos }).findings;
  for (const r of reads) {
    if (r.environment === undefined) continue; // not a caller, or not read
    for (const reason of environmentFaults(r.environment)) findings.push({ repo: r.repo, reason });
  }
  const unread = reads.filter((r) => r.unread).map((r) => ({ repo: r.repo, reason: r.unread }));
  const callers = reads.filter((r) => r.caller && !r.unread).length;
  // A scan of the whole org that finds no caller at all has not read it right.
  const ok = !findings.length && !unread.length && (Boolean(only) || callers > 0);
  return {
    ok,
    live: names.length,
    read: names.length - unread.length,
    callers,
    privateVisible,
    findings,
    unread,
    requests: usage.requests,
    remaining: usage.remaining,
  };
}

function summarize(org, result) {
  const lines = [
    "## Release pins and approval environments",
    "",
    `- Repositories read: ${result.read} of ${result.live} public, not archived repositories of ${org}.`,
    `- Of those, ${result.callers} call the shared release workflow.`,
    "- Private repositories are not read (" +
      (result.privateVisible
        ? `${result.privateVisible} visible to this token).`
        : "none is visible to this token, so their number is not known)."),
    `- Requests made: ${result.requests}; left in this hour: ${result.remaining ?? "unknown"}.`,
  ];
  if (result.findings.length) {
    lines.push("", "### Can release without the approval of a person", "", "```", reportFindings(result.findings), "```");
  }
  if (result.unread.length) {
    lines.push("", "### Not read", "", "```", ...result.unread.map((u) => `  - ${u.repo}: ${u.reason}`), "```");
  }
  if (!result.callers) lines.push("", "No repository that calls the shared release workflow was read.");
  if (result.ok) lines.push("", "Every repository read is clean.");
  return lines.join("\n") + "\n";
}

/* --------------------------------- CLI --------------------------------- */

const VALUE_FLAGS = new Set(["root", "org", "gated-refs", "repos-json", "only"]);
const BOOLEAN_FLAGS = new Set(["live", "quiet"]);

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith("--")) return fail(`unexpected argument: ${tok}`);
    const eq = tok.indexOf("=");
    const key = eq !== -1 ? tok.slice(2, eq) : tok.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      if (eq !== -1) return fail(`--${key} takes no value`);
      args[key] = true;
    } else if (VALUE_FLAGS.has(key)) {
      const value = eq !== -1 ? tok.slice(eq + 1) : argv[++i];
      if (value === undefined || value.trim() === "" || (eq === -1 && value.startsWith("--"))) {
        return fail(`--${key} requires a value`);
      }
      args[key] = value;
    } else {
      return fail(`unknown flag --${key}`);
    }
  }
  return args;
}

function fail(msg) {
  console.error(`[release-workflow-pin-drift-gate] ${msg}`);
  process.exit(2);
}

function readJson(file, optional = false) {
  try {
    const obj = JSON.parse(fs.readFileSync(file, "utf8"));
    if (obj && typeof obj === "object") delete obj._comment;
    return obj;
  } catch (e) {
    if (optional && e.code === "ENOENT") return null;
    fail(`cannot read/parse ${file}: ${e.message}`);
  }
}

// Load the gated-ref allowlist: accepts { gatedRefs: [...] } or a bare [...] array.
function loadGatedRefs(file) {
  const obj = readJson(file);
  const arr = Array.isArray(obj) ? obj : obj && Array.isArray(obj.gatedRefs) ? obj.gatedRefs : null;
  if (!arr || arr.length === 0) {
    fail(`gated-ref allowlist ${file} must list at least one gated SHA (gatedRefs: [...])`);
  }
  for (const s of arr) {
    if (!/^[0-9a-f]{40}$/.test(String(s))) fail(`gated ref ${JSON.stringify(s)} is not a 40-hex SHA`);
  }
  return arr;
}

const FIX =
  `\n  FIX: bump each repo's .github/workflows/release.yml to pin ${REUSABLE_WORKFLOW_PATH}\n` +
  `  at a gated ref from config/release-workflow-gated-refs.json (e.g. the v0.1.1 SHA), and give its\n` +
  "  release-approval environment a required reviewer with can_admins_bypass false.\n" +
  "  A new gated reusable-workflow release => add its SHA to that allowlist.\n";

async function runLive({ args, gatedRefs, quiet }) {
  const org = args.org || "cinatra-ai";
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const stop = (message) => {
    if (process.env.GITHUB_ACTIONS) process.stdout.write(`::error::${message}\n`);
    process.stderr.write(`release pin scan: FAIL — ${message}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      const note = `## Release pins and approval environments\n\nNot scanned: ${message}\n`;
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, note);
    }
    process.exit(1);
  };
  if (!token) stop("no token in GH_TOKEN or GITHUB_TOKEN: nothing was read");
  const only = args.only ? args.only.split(",").map((s) => s.trim()).filter(Boolean) : null;
  let result;
  try {
    result = await scanOrg({ org, gatedRefs, token, only });
  } catch (e) {
    stop(e.message);
  }
  const summary = summarize(org, result);
  if (!quiet || !result.ok) process.stderr.write(summary);
  if (result.findings.length && !quiet) process.stderr.write(FIX);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  process.exitCode = result.ok ? 0 : 1;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const root = "root" in args ? path.resolve(args.root) : process.cwd();
  const quiet = Boolean(args.quiet);

  const gatedFile = path.resolve(
    root,
    args["gated-refs"] || path.join("config", "release-workflow-gated-refs.json")
  );
  const gatedRefs = loadGatedRefs(gatedFile);

  if (args.live && !args["repos-json"]) return runLive({ args, gatedRefs, quiet });
  if (!args["repos-json"]) fail("provide --live (org-wide scan) or --repos-json <file> (test/dry-run)");
  // Test / dry-run hook: read the { repo -> release.yml text|null } map from a file.
  const repos = readJson(path.resolve(root, args["repos-json"]));

  const { ok, findings, audited } = auditPins({ gatedRefs, repos });

  if (!quiet) {
    const gatedCount = audited.filter((a) => a.gated).length;
    process.stderr.write(
      `release-workflow-pin-drift-gate: audited ${audited.length} release repo(s); ` +
        `${gatedCount} gated, ${audited.length - gatedCount} NOT gated.\n`
    );
  }

  if (ok) {
    if (!quiet) {
      process.stderr.write(
        "release-workflow-pin-drift-gate: clean — every extension release.yml pins a gated reusable-release ref.\n"
      );
    }
    process.exit(0);
  }
  process.stderr.write(
    "release-workflow-pin-drift-gate: FAIL — repo(s) can release WITHOUT the release-approval Environment pause:\n" +
      reportFindings(findings) +
      FIX
  );
  process.exit(1);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}
if (isMainModule()) {
  main().catch((e) => {
    console.error("[release-workflow-pin-drift-gate] gate failed:", e.message);
    process.exit(2);
  });
}

export {
  extractReusablePin,
  extractReusablePins,
  auditPins,
  environmentFaults,
  reportFindings,
  scanOrg,
  REUSABLE_WORKFLOW_PATH,
  GATE_VERSION,
};
