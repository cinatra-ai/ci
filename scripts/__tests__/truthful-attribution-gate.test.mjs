import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseTrailers,
  classifyArm,
  aggregateAssisted,
  globToRegExp,
  loadJsonSafe,
  classifyHighRisk,
  permissionMeetsTier,
  verifyReviewedLine,
  verifyGateArm,
  looksLikeAgent,
  analyzePreMerge,
  analyzePostMerge,
  resolveTreeMatch,
  contentFingerprint,
  resolveContentMatch,
  makeContentBinds,
  firstParentOf,
  mergeBaseOf,
  binaryPathsOf,
  parseNameStatusZ,
  rangeCommitIdentities,
  rangeCommitMessages,
  DEFAULT_AGENT_NAME_TOKENS,
  GATE_VERSION,
  checkAuditStaleness,
  checkSuiteVersionBump,
  AUDIT_STALE_WARN_DAYS,
  AUDIT_STALE_FAIL_DAYS,
  makeRunWorkflowResolver,
  combinePaginatedSlurp,
  makeSettlingGateArmVerifier,
  resolveApprovedHeads,
  resolveReviewedHead,
  resolveApprovedTreeMatch,
  resolveMergedPr,
  NEVER_CONCLUDED_PHRASE,
  CONCLUDED_NON_SUCCESS_PHRASE,
  GATE_ARM_SETTLE_MAX_MS,
  treeOf,
  selectGoverningCorrection,
  collectCorrectionCandidates,
  resolveDefaultBranchRef,
  CORRECTION_SCAN_MAX_COMMITS,
  classifyLandedShape,
  collectLandedChain,
  PR_COMMITS_API_CAP,
  parentsOf,
  mergedTreeOf,
  resolveQueuedPr,
  verifyQueuedApprovedHead,
  resolveQueueCandidate,
  analyzeMergeGroup,
} from "../truthful-attribution-gate.mjs";
// §5b (engineering#679) reads its new exports through the namespace so the file
// still LINKS against a build that does not have them (the five bump tests then
// fail on their own, which is what red-first needs).
import * as gateExports from "../truthful-attribution-gate.mjs";
// The maintained hosted job names this test file explicitly; importing the
// receipt fixture also runs its strict protocol cases in that existing job.
import { fixture as delegatedFixture } from "./delegated-merge-receipt.test.mjs";
// The maintained self-check explicitly selects this entrypoint.
import "./verification-boundary.test.mjs";
import { pointer as authorizationPointer, digest as authorizationDigest, normalizeFiles as authorizationFiles } from "../delegated-merge-receipt.mjs";

const GATE = path.join(import.meta.dirname, "..", "truthful-attribution-gate.mjs");

test("scoped delegation is a strict distinct trailer arm", () => {
  const f = delegatedFixture(), ref = authorizationPointer(f.pr.body);
  const trailer = `Merge-authorization: delegated-v1 ${ref.url} sha256:${ref.digest}`;
  const parsed = parseTrailers("change\n\nAssisted-by: Codex (gpt-6)\n" + trailer);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.hasDelegatedArm, true);
  assert.equal(parsed.hasHumanArm, false);
  assert.deepEqual(classifyArm(parsed).errors, []);
  for (const bad of [trailer.replace("delegated-v1", "delegated-v2"), trailer + " ", trailer + "\n" + trailer]) {
    assert.ok(parseTrailers("change\n\nAssisted-by: none\n" + bad).errors.length);
  }
});
test("actual verified receipt permits scoped high-risk premerge while preserving other findings", () => {
  const f = delegatedFixture(), verified = f.check();
  assert.equal(verified.ok, true);
  const ctx = { changedFiles: [".github/workflows/check.yml"], defaults: DEFAULTS_OK, repoSuite: null,
    apiBound: true, reviews: [], declaredAuthorization: verified.reference, delegation: verified };
  assert.deepEqual(analyzePreMerge(ctx).findings, []);
  assert.ok(analyzePreMerge({ ...ctx, delegation: undefined }).findings.some(row => row.code === "merge-authorization-unverifiable"));
  assert.ok(analyzePreMerge({ ...ctx, delegationRequested: false, declaredAuthorization: null }).findings.some(row => row.code === "high-risk-without-maintainer"));
  assert.ok(analyzePreMerge({ ...ctx, declaredReviewedBy: [{ login: "invented-review", tier: "maintainer" }] }).findings.some(row => row.code === "reviewed-by-fabricated"));
  assert.ok(analyzePreMerge({ ...ctx, declaredGateArm: gateParsed() }).findings.some(row => row.code === "gate-suite-unverifiable"));
});
test("postmerge requires exact authenticated receipt and preserves landed content checks", () => {
  const f = delegatedFixture(); f.post();
  const verified = f.check({ arm: "post-merge", mergedSha: f.pr.merge_commit_sha });
  assert.equal(verified.ok, true);
  const ref = verified.reference;
  const message = `change\n\nAssisted-by: Codex (gpt-6)\nMerge-authorization: delegated-v1 ${ref.url} sha256:${ref.digest}`;
  const ctx = { message, changedFiles: [".github/workflows/check.yml"], defaults: DEFAULTS_OK, repoSuite: null,
    apiBound: true, reviews: [], delegation: verified, treeMatch: true };
  assert.deepEqual(analyzePostMerge(ctx).findings, []);
  for (const delegation of [undefined, { ok: false, reasons: ["revoked"] }, { ...verified, reference: { ...ref, commentId: 100 } }]) {
    assert.ok(analyzePostMerge({ ...ctx, delegation }).findings.some(row => row.code === "merge-authorization-unverifiable"));
  }
  assert.ok(analyzePostMerge({ ...ctx, apiBound: false }).findings.some(row => row.code === "merge-authorization-unverifiable"));
  assert.ok(analyzePostMerge({ ...ctx, treeMatch: false, contentMatch: false }).findings.some(row => row.code === "content-mismatch"));
  assert.ok(analyzePostMerge({ ...ctx, treeMatch: undefined }).findings.some(row => row.code === "tree-unverifiable"));
  assert.ok(analyzePostMerge({ ...ctx, message: message + "\nReviewed-by: Invented Person <review@example.invalid> (@invented-review, tier=maintainer)" }).findings.some(row => row.code === "reviewed-by-fabricated"));
});

// =========================================================================
// §1 — Trailer grammar: parseTrailers
// =========================================================================

test("§1 valid human-arm record (assisted + maintainer reviewed)", () => {
  const msg = [
    "feat: add the thing",
    "",
    "Body text.",
    "",
    "Assisted-by: Claude Code (claude-fable-5)",
    "Assisted-by: Codex CLI (gpt-5.5-codex)",
    "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)",
  ].join("\n");
  const p = parseTrailers(msg);
  assert.deepEqual(p.errors, []);
  assert.equal(p.assisted.length, 2);
  assert.equal(p.assisted[0].name, "Claude Code");
  assert.equal(p.assisted[0].model, "claude-fable-5");
  assert.equal(p.reviewed.length, 1);
  assert.equal(p.reviewed[0].login, "groganz");
  assert.equal(p.reviewed[0].tier, "maintainer");
  assert.ok(p.hasHumanArm);
  assert.ok(!p.hasGateArm);
});

test("§1 valid gate-arm record (assisted + Gate-suite + Accountable)", () => {
  const msg = [
    "chore: tidy",
    "",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "Gate-suite: cinatra-core@2026.06",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
  ].join("\n");
  const p = parseTrailers(msg);
  assert.deepEqual(p.errors, []);
  assert.ok(p.hasGateArm);
  assert.equal(p.gateSuite.suite, "cinatra-core");
  assert.equal(p.gateSuite.version, "2026.06");
  assert.equal(p.accountable.login, "groganz");
});

test("§1 Assisted-by: none — human-only change is valid", () => {
  const p = parseTrailers("docs: fix typo\n\nAssisted-by: none\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)");
  assert.deepEqual(p.errors, []);
  assert.equal(p.assisted.length, 1);
  assert.ok(p.assisted[0].isNone);
});

test("§1 missing Assisted-by is an error (mandatory on every merge)", () => {
  const p = parseTrailers("fix: thing\n\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)");
  assert.ok(p.errors.some((e) => /missing Assisted-by/.test(e)));
});

test("§1 'none' mixed with a named assistant is invalid", () => {
  const p = parseTrailers("x\n\nAssisted-by: none\nAssisted-by: Claude Code (claude-opus-4-8)\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)");
  assert.ok(p.errors.some((e) => /none.*ONLY Assisted-by/.test(e)));
});

test("§1 'None' (wrong case) is rejected — exact lowercase reserved word", () => {
  const p = parseTrailers("x\n\nAssisted-by: None");
  assert.ok(p.errors.some((e) => /lowercase exactly/.test(e)));
});

test("§1 Assisted-by without a model id is valid (model optional)", () => {
  const p = parseTrailers("x\n\nAssisted-by: Claude Code\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)");
  assert.deepEqual(p.errors, []);
  assert.equal(p.assisted[0].name, "Claude Code");
  assert.equal(p.assisted[0].model, null);
});

test("§1 duplicate Gate-suite is invalid", () => {
  const p = parseTrailers([
    "x", "",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "Gate-suite: cinatra-core@2026.06",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
    "Gate-suite: cinatra-core@2026.07",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
  ].join("\n"));
  assert.ok(p.errors.some((e) => /duplicate Gate-suite/.test(e)));
});

test("§1 Accountable must immediately follow Gate-suite", () => {
  const p = parseTrailers([
    "x", "",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "Gate-suite: cinatra-core@2026.06",
    "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
  ].join("\n"));
  assert.ok(p.errors.some((e) => /immediately follow Gate-suite/.test(e)));
});

test("§1 Gate-suite without Accountable is invalid", () => {
  const p = parseTrailers("x\n\nAssisted-by: Claude Code (claude-opus-4-8)\nGate-suite: cinatra-core@2026.06");
  assert.ok(p.errors.some((e) => /Gate-suite present without Accountable/.test(e)));
});

test("§1 unknown trailer keys are ignored, not errors (ticket refs)", () => {
  const p = parseTrailers("x\n\nAssisted-by: none\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)\nCloses: #42\nRefs: JIRA-7");
  assert.deepEqual(p.errors, []);
});

test("§1 a malformed OWNED key (bad Reviewed-by) is an error, not ignored", () => {
  const p = parseTrailers("x\n\nAssisted-by: none\nReviewed-by: Sandro Groganz (no-angle-email) tier=maintainer");
  assert.ok(p.errors.some((e) => /malformed Reviewed-by/.test(e)));
});

test("§1 Reviewed-by requires the @login (anti-fabrication binds to login)", () => {
  const p = parseTrailers("x\n\nAssisted-by: none\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (tier=maintainer)");
  assert.ok(p.errors.some((e) => /malformed Reviewed-by/.test(e)));
});

test("§1 tier must be maintainer or peer", () => {
  const p = parseTrailers("x\n\nAssisted-by: none\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=security-audit)");
  assert.ok(p.errors.some((e) => /malformed Reviewed-by/.test(e)));
});

test("§1 version must be CalVer YYYY.MM[.N], not semver", () => {
  const p = parseTrailers("x\n\nAssisted-by: none\nGate-suite: cinatra-core@1.2.3\nAccountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)");
  assert.ok(p.errors.some((e) => /malformed Gate-suite/.test(e)));
});

test("§1 CalVer intra-month .N is accepted", () => {
  const p = parseTrailers("x\n\nAssisted-by: none\nGate-suite: cinatra-core@2026.06.1\nAccountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)");
  assert.deepEqual(p.errors, []);
  assert.equal(p.gateSuite.version, "2026.06.1");
});

test("§1 a continuation/folded line inside the block is invalid", () => {
  const p = parseTrailers("x\n\nAssisted-by: Claude Code (claude-opus-4-8)\n\tfolded continuation\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)");
  assert.ok(p.errors.some((e) => /continuation\/folded/.test(e)));
});

test("§1 strict LF: a CRLF record is a grammar error (non-LF line endings)", () => {
  const p = parseTrailers("x\r\n\r\nAssisted-by: none\r\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)\r\n\r\n");
  assert.ok(p.errors.some((e) => /non-LF line endings/.test(e)));
  // the content is still parsed (so the rest of the structure is reported), but
  // the record is invalid because of the CR.
  assert.ok(p.hasHumanArm);
});

test("§1 trailing blank lines after an LF block are tolerated", () => {
  const p = parseTrailers("x\n\nAssisted-by: none\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)\n\n\n");
  assert.deepEqual(p.errors, []);
  assert.ok(p.hasHumanArm);
});

test("§1 a non-trailer line in the final paragraph invalidates the block (no hiding behind prose)", () => {
  const p = parseTrailers("x\n\nAssisted-by: none\nthis is just prose, not a trailer\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)");
  assert.ok(p.errors.some((e) => /non-trailer line/.test(e)));
});

// -------------------------------------------------------------------------
// eng#213 — terminal auto-appended IDENTITY paragraph (Co-authored-by /
// Signed-off-by) must NOT defeat a truthful record. On `gh pr merge --squash`
// GitHub appends a `Co-authored-by:` line as its OWN paragraph (blank-separated)
// after the real record block; reading only the final paragraph wrongly missed
// the record and red main on `76b1f55` (cinatra#356/PR#375).
// -------------------------------------------------------------------------

test("§1 eng#213 POSITIVE: gate-arm record + appended Co-authored-by paragraph parses clean", () => {
  const p = parseTrailers([
    "fix(thing): a real change", "",
    "Body text describing the change.", "",
    "Gate-suite: cinatra-core@2026.06.2",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "Assisted-by: Codex CLI (gpt-5.5)",
    "",
    "Co-authored-by: groganz <sandro@cinatra.ai>",
  ].join("\n"));
  assert.deepEqual(p.errors, []);
  assert.equal(p.assisted.length, 2);
  assert.ok(p.hasGateArm);
  const a = classifyArm(p);
  assert.deepEqual(a.errors, []);
});

test("§1 eng#213 POSITIVE: Signed-off-by then Co-authored-by as two terminal identity paragraphs parses clean", () => {
  const p = parseTrailers([
    "fix: x", "",
    "Gate-suite: cinatra-core@2026.06.2",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "",
    "Signed-off-by: Sandro Groganz <sandro@cinatra.ai>",
    "",
    "Co-authored-by: groganz <sandro@cinatra.ai>",
  ].join("\n"));
  assert.deepEqual(p.errors, []);
  assert.equal(p.assisted.length, 1);
  assert.ok(p.hasGateArm);
});

test("§1 eng#213 POSITIVE: human-arm (Reviewed-by) record + appended Co-authored-by parses clean", () => {
  const p = parseTrailers([
    "fix: x", "",
    "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "",
    "Co-authored-by: groganz <sandro@cinatra.ai>",
  ].join("\n"));
  assert.deepEqual(p.errors, []);
  assert.ok(p.hasHumanArm);
  assert.equal(p.assisted.length, 1);
});

test("§1 eng#213 NEGATIVE: a final paragraph that is Co-authored-by + PROSE is NOT folded (no hiding behind prose preserved)", () => {
  const p = parseTrailers([
    "fix: x", "",
    "Gate-suite: cinatra-core@2026.06.2",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "",
    "Co-authored-by: groganz <sandro@cinatra.ai>",
    "this is prose, not a trailer",
  ].join("\n"));
  // The final paragraph is NOT pure-identity → fold does not engage → the real
  // record paragraph is never reached → record-less, exactly as before.
  assert.ok(p.errors.some((e) => /non-trailer line/.test(e)));
  assert.equal(p.assisted.length, 0);
  assert.ok(classifyArm(p).errors.some((e) => /no verification arm/.test(e)));
});

test("§1 eng#213 NEGATIVE: a record-less commit with ONLY a Co-authored-by paragraph is not rescued", () => {
  const p = parseTrailers([
    "fix: x", "",
    "Co-authored-by: groganz <sandro@cinatra.ai>",
  ].join("\n"));
  // Nothing precedes the identity paragraph → no record to fold in.
  assert.ok(p.errors.some((e) => /missing Assisted-by/.test(e)));
  assert.equal(p.assisted.length, 0);
});

test("§1 eng#213 ADJACENCY: a broken Gate-suite/Accountable order still flags after an appended Co-authored-by", () => {
  const p = parseTrailers([
    "fix: x", "",
    "Gate-suite: cinatra-core@2026.06.2",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
    "",
    "Co-authored-by: groganz <sandro@cinatra.ai>",
  ].join("\n"));
  // Folding only prepends the record paragraph before the identity lines, so the
  // intra-record adjacency check (Accountable must immediately follow Gate-suite)
  // is unaffected and still fires.
  assert.ok(p.errors.some((e) => /Accountable must immediately follow Gate-suite/.test(e)));
});

test("§1 duplicate Assisted-by: none is rejected", () => {
  const p = parseTrailers("x\n\nAssisted-by: none\nAssisted-by: none\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)");
  assert.ok(p.errors.some((e) => /none must appear at most once/.test(e)));
});

test("§1 multiple Reviewed-by lines (multiple human reviewers) parse", () => {
  const p = parseTrailers([
    "x", "",
    "Assisted-by: none",
    "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)",
    "Reviewed-by: Pat Peer <pat@cinatra.ai> (@patpeer, tier=peer)",
  ].join("\n"));
  assert.deepEqual(p.errors, []);
  assert.equal(p.reviewed.length, 2);
});

test("§1 a display-name with a forbidden paren is not a valid Assisted-by name", () => {
  // "Weird (Name) Tool" — the first paren opens the model group; the residue is malformed.
  const p = parseTrailers("x\n\nAssisted-by: Weird (Name extra) Tool");
  assert.ok(p.errors.some((e) => /malformed Assisted-by/.test(e)) || p.assisted.length === 0);
});

// =========================================================================
// classifyArm
// =========================================================================

test("classifyArm: no arm present is an error", () => {
  const p = parseTrailers("x\n\nAssisted-by: none");
  const a = classifyArm(p);
  assert.ok(a.errors.some((e) => /no verification arm/.test(e)));
});

test("classifyArm: both arms present is allowed (human is of record)", () => {
  const p = parseTrailers([
    "x", "",
    "Assisted-by: none",
    "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)",
    "Gate-suite: cinatra-core@2026.06",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
  ].join("\n"));
  const a = classifyArm(p);
  assert.deepEqual(a.errors, []);
  assert.ok(a.hasHumanArm && a.hasGateArm);
});

// =========================================================================
// §1 squash aggregation
// =========================================================================

test("aggregateAssisted: union, deduped on (name, model), first-appearance order", () => {
  const out = aggregateAssisted([
    "c1\n\nAssisted-by: Claude Code (claude-opus-4-8)",
    "c2\n\nAssisted-by: Claude Code (claude-opus-4-8)\nAssisted-by: Codex CLI (gpt-5.5-codex)",
    "c3\n\nAssisted-by: Claude Code (claude-opus-4-8)",
  ]);
  assert.deepEqual(out, [
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "Assisted-by: Codex CLI (gpt-5.5-codex)",
  ]);
});

test("aggregateAssisted: same agent different model = two lines", () => {
  const out = aggregateAssisted([
    "c1\n\nAssisted-by: Claude Code (claude-opus-4-8)",
    "c2\n\nAssisted-by: Claude Code (claude-fable-5)",
  ]);
  assert.equal(out.length, 2);
});

test("aggregateAssisted: any named assistant drops 'none' (agent-assisted overall)", () => {
  const out = aggregateAssisted([
    "c1\n\nAssisted-by: none",
    "c2\n\nAssisted-by: Claude Code (claude-opus-4-8)",
  ]);
  assert.deepEqual(out, ["Assisted-by: Claude Code (claude-opus-4-8)"]);
});

test("aggregateAssisted: all-human squash collapses to a single none", () => {
  const out = aggregateAssisted(["c1\n\nAssisted-by: none", "c2\n\nAssisted-by: none"]);
  assert.deepEqual(out, ["Assisted-by: none"]);
});

// =========================================================================
// §3 — high-risk classification
// =========================================================================

test("globToRegExp: ** spans path segments; * does not cross /", () => {
  assert.ok(globToRegExp("**/auth/**").test("src/lib/auth/session.ts"));
  assert.ok(globToRegExp("**/auth/**").test("auth/x.ts"));
  assert.ok(globToRegExp("src/lib/auth*").test("src/lib/authz.ts"));
  assert.ok(!globToRegExp("src/lib/auth*").test("src/lib/auth/deep.ts")); // * stops at /
  assert.ok(globToRegExp(".github/**").test(".github/workflows/ci.yml"));
});

const DEFAULTS_OK = { ok: true, value: { highRiskGlobs: ["**/auth/**", ".github/**", "**/migrations/**", "config/high-risk-defaults.json"] } };

test("§3 a .github change is high-risk and requires the human arm", () => {
  const r = classifyHighRisk([".github/workflows/deploy.yml"], DEFAULTS_OK, null);
  assert.ok(r.highRisk);
  assert.equal(r.matched[0].glob, ".github/**");
});

test("§3 an ordinary source file is not high-risk", () => {
  const r = classifyHighRisk(["src/components/Button.tsx"], DEFAULTS_OK, null);
  assert.ok(!r.highRisk);
  assert.equal(r.errors.length, 0);
});

test("§3 defaults parse failure => fail closed (treated high-risk)", () => {
  const r = classifyHighRisk(["src/x.ts"], { ok: false, reason: "invalid JSON" }, null);
  assert.ok(r.highRisk);
  assert.ok(r.failClosed);
  assert.ok(r.errors.some((e) => /failing CLOSED/.test(e)));
});

test("§3 repo gate-suite may EXTEND defaults (superset ok)", () => {
  const suite = { ok: true, value: { highRiskPaths: ["**/auth/**", ".github/**", "**/migrations/**", "config/high-risk-defaults.json", "infra/**"] } };
  const r = classifyHighRisk(["infra/terraform/main.tf"], DEFAULTS_OK, suite);
  assert.ok(r.highRisk);
  assert.equal(r.errors.length, 0);
  assert.equal(r.matched[0].glob, "infra/**");
});

test("§3 repo gate-suite that REMOVES a default => fail closed", () => {
  const suite = { ok: true, value: { highRiskPaths: ["**/auth/**"] } }; // drops .github/**, migrations, config
  const r = classifyHighRisk(["src/x.ts"], DEFAULTS_OK, suite);
  assert.ok(r.highRisk);
  assert.ok(r.failClosed);
  assert.ok(r.errors.some((e) => /SUPERSET/.test(e)));
});

test("§3 repo gate-suite unparseable => fail closed", () => {
  const r = classifyHighRisk(["src/x.ts"], DEFAULTS_OK, { ok: false, reason: "bad json" });
  assert.ok(r.highRisk && r.failClosed);
});

test("§3 renamed file matches on BOTH old and new path", () => {
  // a file renamed OUT of auth/ still matches via its old path.
  const r = classifyHighRisk(["auth/old-session.ts", "lib/new-session.ts"], DEFAULTS_OK, null);
  assert.ok(r.highRisk);
});

// =========================================================================
// §2 / §5 — tier ↔ permission, Reviewed-by anti-fabrication
// =========================================================================

test("permissionMeetsTier: maintainer needs maintain/admin; peer needs write", () => {
  assert.ok(permissionMeetsTier("admin", "maintainer"));
  assert.ok(permissionMeetsTier("maintain", "maintainer"));
  assert.ok(!permissionMeetsTier("write", "maintainer"));
  assert.ok(permissionMeetsTier("write", "peer"));
  assert.ok(!permissionMeetsTier("read", "peer"));
  for (const permission of ["none", "", "unknown", "constructor", null, undefined]) {
    for (const tier of ["peer", "maintainer"]) assert.equal(permissionMeetsTier(permission, tier), false, `${permission} met ${tier}`);
  }
});

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);

test("§5 check2: a real, non-stale, non-self maintainer approval verifies", () => {
  const line = { login: "groganz", tier: "maintainer" };
  const reviews = [{ id: 7000001, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "2026-06-12T10:00:00Z" }];
  const v = verifyReviewedLine(line, { reviews, permission: "admin", prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD });
  assert.ok(v.ok, v.reasons.join("; "));
});

test("§5 check2: self-approval is rejected (author == reviewer)", () => {
  const line = { login: "groganz", tier: "maintainer" };
  const reviews = [{ id: 7000002, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "2026-06-12T10:00:00Z" }];
  const v = verifyReviewedLine(line, { reviews, permission: "admin", prAuthorLogin: "groganz", reviewedHeadSha: HEAD });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /self-approval/.test(r)));
});

test("§5 check2: a stale approval (older commit) is rejected", () => {
  const line = { login: "groganz", tier: "maintainer" };
  const reviews = [{ id: 7000003, user: { login: "groganz" }, state: "APPROVED", commit_id: OLD, submitted_at: "2026-06-12T10:00:00Z" }];
  const v = verifyReviewedLine(line, { reviews, permission: "admin", prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /STALE/.test(r)));
});

test("§5 check2: latest review wins — a later CHANGES_REQUESTED kills an earlier APPROVED", () => {
  const line = { login: "groganz", tier: "maintainer" };
  const reviews = [
    { id: 7000004, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "2026-06-12T10:00:00Z" },
    { id: 7000005, user: { login: "groganz" }, state: "CHANGES_REQUESTED", commit_id: HEAD, submitted_at: "2026-06-12T11:00:00Z" },
  ];
  const v = verifyReviewedLine(line, { reviews, permission: "admin", prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /not APPROVED/.test(r)));
});

test("§5 check2: a DISMISSED approval does not count", () => {
  const line = { login: "groganz", tier: "maintainer" };
  const reviews = [{ id: 7000006, user: { login: "groganz" }, state: "DISMISSED", commit_id: HEAD, submitted_at: "2026-06-12T10:00:00Z" }];
  const v = verifyReviewedLine(line, { reviews, permission: "admin", prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /no non-dismissed review/.test(r)));
});

test("§5 check2: claimed tier exceeding actual permission is rejected", () => {
  const line = { login: "patpeer", tier: "maintainer" };
  const reviews = [{ id: 7000007, user: { login: "patpeer" }, state: "APPROVED", commit_id: HEAD, submitted_at: "2026-06-12T10:00:00Z" }];
  const v = verifyReviewedLine(line, { reviews, permission: "write", prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /does not meet claimed tier/.test(r)));
});

test("§5 check2: a login that never reviewed is rejected", () => {
  const line = { login: "ghost", tier: "maintainer" };
  const v = verifyReviewedLine(line, { reviews: [], permission: "admin", prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /no non-dismissed review/.test(r)));
});

// =========================================================================
// §5 check3 — gate arm anti-fabrication
// =========================================================================

// A FRESH audit date so the §4 staleness check (added with the registry work)
// does not make this canonical "valid suite" fixture fail in the existing
// gate-arm tests that don't inject `now`. "Today" keeps it < 35 days old under
// the real clock; the dedicated staleness tests below inject explicit `now`.
const TODAY_ISO = new Date().toISOString().slice(0, 10);
const SUITE_FILE = {
  ok: true,
  value: {
    suiteId: "cinatra-core",
    version: "2026.06",
    accountable: { name: "Sandro Groganz", email: "sandro@cinatra.ai", github: "groganz" },
    requiredContexts: [
      { context: "source-leak-gate / source-leak-gate" },
      { context: "ci / build-test" },
    ],
    lastAuditedAt: TODAY_ISO,
    auditEvidence: "https://github.com/cinatra-ai/cinatra-engineering/issues/200#issuecomment-1",
  },
};

function gateParsed(suite = "cinatra-core", version = "2026.06", login = "groganz") {
  return parseTrailers([
    "x", "",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    `Gate-suite: ${suite}@${version}`,
    `Accountable: Sandro Groganz <sandro@cinatra.ai> (@${login})`,
  ].join("\n"));
}

test("§5 check3: matching suite + all contexts green verifies", () => {
  const checkRuns = [
    { name: "source-leak-gate / source-leak-gate", status: "completed", conclusion: "success", completed_at: "2026-06-12T10:00:00Z" },
    { name: "ci / build-test", status: "completed", conclusion: "success", completed_at: "2026-06-12T10:00:00Z" },
  ];
  const v = verifyGateArm(gateParsed(), { suiteFile: SUITE_FILE, checkRuns });
  assert.ok(v.ok, v.reasons.join("; "));
});

test("§5 check3: a cited version != committed suite is fabrication", () => {
  const checkRuns = SUITE_FILE.value.requiredContexts.map((c) => ({ name: c.context, status: "completed", conclusion: "success" }));
  const v = verifyGateArm(gateParsed("cinatra-core", "2026.07"), { suiteFile: SUITE_FILE, checkRuns });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /!= committed suite/.test(r)));
});

test("§5 check3: a required context not green is fabrication (skipped counts as failure)", () => {
  const checkRuns = [
    { name: "source-leak-gate / source-leak-gate", status: "completed", conclusion: "success" },
    { name: "ci / build-test", status: "completed", conclusion: "skipped" },
  ];
  const v = verifyGateArm(gateParsed(), { suiteFile: SUITE_FILE, checkRuns });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /did not conclude success/.test(r)));
});

test("§5 check3: a missing required context is fabrication", () => {
  const checkRuns = [{ name: "source-leak-gate / source-leak-gate", status: "completed", conclusion: "success" }];
  const v = verifyGateArm(gateParsed(), { suiteFile: SUITE_FILE, checkRuns });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /no matching check-run/.test(r)));
});

test("§5 check3: Accountable trailer != file's accountable is fabrication", () => {
  const checkRuns = SUITE_FILE.value.requiredContexts.map((c) => ({ name: c.context, status: "completed", conclusion: "success" }));
  const v = verifyGateArm(gateParsed("cinatra-core", "2026.06", "someoneelse"), { suiteFile: SUITE_FILE, checkRuns });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /Accountable/.test(r)));
});

// =========================================================================
// §5 check5 — known-agent identity
// =========================================================================

test("§5 check5: agent vendor tokens are detected by name/email", () => {
  assert.ok(looksLikeAgent({ name: "Claude Code", email: "noreply@anthropic.com" }));
  assert.ok(looksLikeAgent({ name: "Codex", email: "x@y.z" }));
  assert.ok(looksLikeAgent({ name: "x", email: "agent@openai.com" }));
});

test("§5 check5: non-AI bots are allowlisted (renovate/dependabot/github-actions)", () => {
  assert.ok(!looksLikeAgent({ name: "dependabot[bot]", email: "x@y.z" }));
  assert.ok(!looksLikeAgent({ name: "renovate[bot]", email: "bot@renovate.com" }));
  assert.ok(!looksLikeAgent({ name: "github-actions[bot]", email: "x@y.z" }));
});

test("§5 check5: a plain human identity is not an agent", () => {
  assert.ok(!looksLikeAgent({ name: "Sandro Groganz", email: "sandro@cinatra.ai" }));
});

test("§5 check5: the dedicated agent identity (cinatra-agent-bot[bot]) is detected", () => {
  // eng#119 §5/§8.5, eng#137: the bot that authors every agent-opened PR must
  // be recognized as an agent so an Assisted-by omission on its commits is
  // caught. Its identity carries no vendor token, so the public "cinatra-agent"
  // default is what keys check 5 on it.
  assert.ok(looksLikeAgent({
    name: "cinatra-agent-bot[bot]",
    email: "293224031+cinatra-agent-bot[bot]@users.noreply.github.com",
  }), "the dedicated agent identity must be flagged as an agent");
  // A future cinatra-agent-* identity is also covered by the substring token.
  assert.ok(looksLikeAgent({ name: "cinatra-agent-ci[bot]", email: "x@y.z" }));
});

test("§5 check5: internal codename tokens are NOT in the public default", () => {
  // Sanity: the default list is the public AI-vendor tokens + the public bot
  // login token only — never internal codenames.
  for (const t of DEFAULT_AGENT_NAME_TOKENS) assert.equal(typeof t, "string");
  assert.ok(DEFAULT_AGENT_NAME_TOKENS.includes("claude"));
  assert.ok(DEFAULT_AGENT_NAME_TOKENS.includes("cinatra-agent")); // the public dedicated-agent login token
  assert.ok(!DEFAULT_AGENT_NAME_TOKENS.includes("fable")); // a codename would live in private config
});

test("§5 check5: extra (internal codename) tokens flag via opts", () => {
  assert.ok(looksLikeAgent({ name: "InternalCodename", email: "x@y.z" }, { tokens: ["internalcodename"] }));
});

// =========================================================================
// parseNameStatusZ
// =========================================================================

test("parseNameStatusZ: renames yield both old and new path", () => {
  const out = "R100\0old/a.ts\0new/b.ts\0M\0src/c.ts\0";
  const paths = parseNameStatusZ(out);
  assert.ok(paths.includes("old/a.ts"));
  assert.ok(paths.includes("new/b.ts"));
  assert.ok(paths.includes("src/c.ts"));
});

// =========================================================================
// Orchestration — analyzePreMerge / analyzePostMerge (pure, stubbed inputs)


// =========================================================================
// Round-2 (codex-converge) regression tests
// =========================================================================

test("R2 §1: a whitespace-only Assisted-by name is rejected (no blank assistant)", () => {
  const p1 = parseTrailers("x\n\nAssisted-by:    \nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)");
  assert.ok(p1.errors.some((e) => /malformed Assisted-by|missing Assisted-by/.test(e)) || p1.assisted.every((a) => a.isNone === false ? a.name : true) === false || !p1.assisted.some((a) => !a.isNone && a.name && a.name.trim()));
  // Concretely: there must be NO named assistant with a blank name.
  assert.ok(!p1.assisted.some((a) => !a.isNone && (!a.name || !a.name.trim())));
});

test("R2 §1: 'Assisted-by:   (model)' with a blank name is not a valid named assistant", () => {
  const p1 = parseTrailers("x\n\nAssisted-by:   (gpt-5)\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)");
  assert.ok(!p1.assisted.some((a) => !a.isNone && (!a.name || !a.name.trim())));
});

test("R2 §1: an unknown trailer with underscore/dot tokens is still accepted (not false-rejected)", () => {
  const p1 = parseTrailers("x\n\nAssisted-by: none\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)\nX.Ref: ABC-1\nco_author_note: see thread");
  assert.deepEqual(p1.errors, []);
});

test("R2 check3: a queued rerun with NO started_at is not masked by an older success", () => {
  const checkRuns = [
    { name: "source-leak-gate / source-leak-gate", status: "completed", conclusion: "success", started_at: "2026-06-12T09:00:00Z", completed_at: "2026-06-12T09:05:00Z" },
    { name: "source-leak-gate / source-leak-gate", status: "queued", conclusion: null, created_at: "2026-06-12T10:00:00Z", updated_at: "2026-06-12T10:00:00Z" },
    { name: "ci / build-test", status: "completed", conclusion: "success", started_at: "2026-06-12T09:00:00Z" },
  ];
  const v = verifyGateArm(gateParsed(), { suiteFile: SUITE_FILE, checkRuns });
  assert.ok(!v.ok, "a newer queued rerun (created_at only) must override the older success");
});

test("R2 check3: a suite whose accountable omits name/email fails closed", () => {
  const partialSuite = { ok: true, value: { suiteId: "cinatra-core", version: "2026.06", accountable: { github: "groganz" }, requiredContexts: [{ context: "ci / build-test" }] } };
  const checkRuns = [{ name: "ci / build-test", status: "completed", conclusion: "success" }];
  const v = verifyGateArm(gateParsed(), { suiteFile: partialSuite, checkRuns });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /accountable is incomplete/.test(r)));
});

test("R2 check3: app/workflow identity pin — a same-named run from the wrong app does not satisfy", () => {
  const pinnedSuite = { ok: true, value: { suiteId: "cinatra-core", version: "2026.06", accountable: SUITE_FILE.value.accountable, requiredContexts: [{ context: "ci / build-test", appSlug: "github-actions" }] } };
  const checkRuns = [{ name: "ci / build-test", status: "completed", conclusion: "success", app: { slug: "some-other-app" } }];
  const v = verifyGateArm(gateParsed(), { suiteFile: pinnedSuite, checkRuns });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /no matching check-run/.test(r)));
});

test("R2 postMerge: a PR-merge correction (reviewed head present) still enforces the tree bridge", () => {
  const message = [
    "fix the record", "",
    "Assisted-by: none",
    "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)",
    "Correction-for: " + "c".repeat(40),
  ].join("\n");
  const r = analyzePostMerge({
    message, changedFiles: ["src/x.ts"], defaults: DEFAULTS_OK, repoSuite: null,
    apiBound: true, treeMatch: false,
    reviews: [{ id: 7000008, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "t" }],
    prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD, permissionByLogin: { groganz: "admin" },
  });
  assert.ok(r.findings.some((f) => f.code === "tree-mismatch"), "a PR-merge correction must not bypass the tree bridge");
});

test("R2 postMerge: a non-PR correction (no reviewed head) legitimately skips the tree bridge", () => {
  const message = [
    "retroactive attestation", "",
    "Assisted-by: none",
    "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)",
    "Correction-for: " + "d".repeat(40),
  ].join("\n");
  const r = analyzePostMerge({
    message, changedFiles: ["docs/x.md"], defaults: DEFAULTS_OK, repoSuite: null,
    apiBound: false, // no PR / no reviewed head
  });
  assert.ok(!r.findings.some((f) => f.code === "tree-mismatch" || f.code === "tree-unverifiable"), JSON.stringify(r.findings));
});

// =========================================================================
// §5 — resolveTreeMatch: the tree-identity bridge resolution layer (eng#221).
// Local git first; GitHub commits-API fallback ONLY when local can't resolve
// the object (a fork head whose commit lives only on the contributor's fork).
// =========================================================================

const TREE_MERGED = "63817b73ed8c3b23bb128d28fbd73f96e75fe3a0";
const TREE_OTHER = "0000000000000000000000000000000000000001";
const SHA_MERGED = "5".repeat(40);
const SHA_REVIEWED = "f".repeat(40);

test("resolveTreeMatch: local hit for BOTH — no API call, identical trees => true", () => {
  let called = 0;
  const client = { commitTree: () => { called++; return null; } };
  const local = (sha) => (sha === SHA_MERGED || sha === SHA_REVIEWED ? TREE_MERGED : null);
  const out = resolveTreeMatch({ client, commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, treeOf: local });
  assert.equal(out, true);
  assert.equal(called, 0, "API fallback must NOT be called when local git resolves both");
});

test("resolveTreeMatch: local hit for BOTH, DIFFERENT trees => false (no API call)", () => {
  let called = 0;
  const client = { commitTree: () => { called++; return null; } };
  const local = (sha) => (sha === SHA_MERGED ? TREE_MERGED : TREE_OTHER);
  const out = resolveTreeMatch({ client, commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, treeOf: local });
  assert.equal(out, false);
  assert.equal(called, 0);
});

test("resolveTreeMatch: FORK reviewed head — local miss for reviewed sha, API resolves SAME tree => true (THE eng#221 case)", () => {
  // local git resolves the merged squash (on main) but NOT the fork head (only on the fork).
  const local = (sha) => (sha === SHA_MERGED ? TREE_MERGED : null);
  const seen = [];
  const client = { commitTree: (sha) => { seen.push(sha); return sha === SHA_REVIEWED ? TREE_MERGED : null; } };
  const out = resolveTreeMatch({ client, commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, treeOf: local });
  assert.equal(out, true, "fork-head false negative must be resolved via the commits API (trees byte-identical)");
  assert.deepEqual(seen, [SHA_REVIEWED], "API fallback called ONLY for the locally-unresolvable fork head");
});

test("resolveTreeMatch: API resolves a DIFFERENT tree => false (tree-mismatch preserved)", () => {
  const local = (sha) => (sha === SHA_MERGED ? TREE_MERGED : null);
  const client = { commitTree: (sha) => (sha === SHA_REVIEWED ? TREE_OTHER : null) };
  const out = resolveTreeMatch({ client, commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, treeOf: local });
  assert.equal(out, false, "a genuinely divergent landed tree must NOT be masked by the API fallback");
});

test("resolveTreeMatch: local miss AND API miss => undefined (fail-closed; analyzePostMerge emits tree-unverifiable)", () => {
  const local = (sha) => (sha === SHA_MERGED ? TREE_MERGED : null);
  const client = { commitTree: () => null }; // API can't resolve it either (404/403 -> null)
  const out = resolveTreeMatch({ client, commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, treeOf: local });
  assert.equal(out, undefined, "an unresolvable reviewed head must stay undefined so the gate fails closed");
});

test("resolveTreeMatch: no reviewedHeadSha => undefined, API never consulted for it", () => {
  let calledFor = [];
  const client = { commitTree: (sha) => { calledFor.push(sha); return TREE_MERGED; } };
  const local = (sha) => (sha === SHA_MERGED ? TREE_MERGED : null);
  const out = resolveTreeMatch({ client, commit: SHA_MERGED, reviewedHeadSha: null, treeOf: local });
  assert.equal(out, undefined);
  assert.ok(!calledFor.includes(null), "must not call the API with a null reviewed head");
});

test("resolveTreeMatch: no client (offline) and local miss => undefined (no throw)", () => {
  const local = (sha) => (sha === SHA_MERGED ? TREE_MERGED : null);
  const out = resolveTreeMatch({ client: null, commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, treeOf: local });
  assert.equal(out, undefined);
});

// Both arms green for the committed suite, so the ONLY post-merge finding in
// these cases is the tree code under test (no incidental check3 noise).
const FORK_GATE_MSG = [
  "feat: fork contribution", "",
  "Assisted-by: Claude Opus 4.8 (claude-opus-4-8)",
  "Gate-suite: cinatra-core@2026.06",
  "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
].join("\n");
const FORK_CHECKRUNS_OK = SUITE_FILE.value.requiredContexts.map((c) => ({ name: c.context, status: "completed", conclusion: "success" }));

test("resolveTreeMatch -> analyzePostMerge: fork head with API-resolved treeMatch=true is finding-free", () => {
  // local resolves merged squash, fork head only via API -> same tree -> true
  const local = (sha) => (sha === SHA_MERGED ? TREE_MERGED : null);
  const client = { commitTree: (sha) => (sha === SHA_REVIEWED ? TREE_MERGED : null) };
  const treeMatch = resolveTreeMatch({ client, commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, treeOf: local });
  assert.equal(treeMatch, true);
  const r = analyzePostMerge({
    message: FORK_GATE_MSG, changedFiles: ["src/x.ts"], defaults: DEFAULTS_OK, repoSuite: SUITE_FILE,
    apiBound: true, treeMatch,
    checkRuns: FORK_CHECKRUNS_OK, suiteFile: SUITE_FILE,
    reviewedHeadSha: SHA_REVIEWED, prAuthorLogin: "marcushorndt",
  });
  assert.ok(!r.findings.some((f) => f.code === "tree-unverifiable" || f.code === "tree-mismatch"),
    "a fork-head record whose API-resolved tree matches must NOT red main: " + JSON.stringify(r.findings));
});

test("resolveTreeMatch -> analyzePostMerge: fork head unresolvable (treeMatch=undefined) STILL yields tree-unverifiable (fail-closed preserved)", () => {
  const local = (sha) => (sha === SHA_MERGED ? TREE_MERGED : null);
  const client = { commitTree: () => null }; // API also can't resolve
  const treeMatch = resolveTreeMatch({ client, commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, treeOf: local });
  assert.equal(treeMatch, undefined);
  const r = analyzePostMerge({
    message: FORK_GATE_MSG, changedFiles: ["src/x.ts"], defaults: DEFAULTS_OK, repoSuite: SUITE_FILE,
    apiBound: true, treeMatch,
    checkRuns: FORK_CHECKRUNS_OK, suiteFile: SUITE_FILE,
    reviewedHeadSha: SHA_REVIEWED, prAuthorLogin: "marcushorndt",
  });
  assert.ok(r.findings.some((f) => f.code === "tree-unverifiable"),
    "an unresolvable reviewed head must still fail closed: " + JSON.stringify(r.findings));
});

test("R2 preMerge: a DECLARED Reviewed-by with API unbound is unverifiable (fail closed)", () => {
  const r = analyzePreMerge({
    changedFiles: ["src/x.ts"], rangeIdentities: [], messageBySha: {},
    defaults: DEFAULTS_OK, repoSuite: null, apiBound: false,
    declaredReviewedBy: [{ login: "groganz", tier: "maintainer" }],
  });
  assert.ok(r.findings.some((f) => f.code === "reviewed-by-unverifiable"), JSON.stringify(r.findings));
});

test("R2 preMerge: a DECLARED Gate-suite with API unbound is unverifiable (fail closed)", () => {
  const r = analyzePreMerge({
    changedFiles: ["src/x.ts"], rangeIdentities: [], messageBySha: {},
    defaults: DEFAULTS_OK, repoSuite: null, apiBound: false,
    declaredGateArm: gateParsed(),
  });
  assert.ok(r.findings.some((f) => f.code === "gate-suite-unverifiable"), JSON.stringify(r.findings));
});

test("R2 preMerge check5: a later commit mentioning an agent SHA does not satisfy that commit's own missing Assisted-by", () => {
  const agentSha = "e".repeat(40);
  const r = analyzePreMerge({
    changedFiles: ["src/x.ts"],
    rangeIdentities: [{ sha: agentSha, authorName: "Claude Code", authorEmail: "noreply@anthropic.com", committerName: "Claude Code", committerEmail: "noreply@anthropic.com" }],
    // The agent commit's OWN message has no Assisted-by; a *different* later
    // commit body references the agent SHA and carries a valid Assisted-by.
    messageBySha: { [agentSha]: "fix: thing (no trailer)" },
    rangeMessages: ["chore: follow-up to " + agentSha + "\n\nAssisted-by: Claude Code (claude-opus-4-8)"],
    defaults: DEFAULTS_OK, repoSuite: null,
  });
  assert.ok(r.findings.some((f) => f.code === "agent-commit-no-assisted"), JSON.stringify(r.findings));
});
test("R3 preMerge: a fabricated Reviewed-by DECLARED in the PR body is caught (reachable path)", () => {
  // Mirror what main() does: parse the PR body's §1 block into declaredReviewedBy.
  const prBody = "Some description.\n\nAssisted-by: Claude Code (claude-opus-4-8)\nReviewed-by: Mallory Forge <mallory@x.io> (@mallory, tier=maintainer)";
  const declared = parseTrailers(prBody);
  assert.equal(declared.reviewed.length, 1, "the body trailer block must parse a Reviewed-by");
  const r = analyzePreMerge({
    changedFiles: ["src/x.ts"], rangeIdentities: [], messageBySha: {},
    defaults: DEFAULTS_OK, repoSuite: null, apiBound: true,
    reviews: [], // @mallory never actually approved
    approverLogins: [], prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD, permissionByLogin: {},
    declaredReviewedBy: declared.reviewed,
  });
  assert.ok(r.findings.some((f) => f.code === "reviewed-by-fabricated"), JSON.stringify(r.findings));
});

test("R3 preMerge: a truthful Reviewed-by DECLARED in the PR body and actually approved passes", () => {
  const prBody = "Assisted-by: none\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)";
  const declared = parseTrailers(prBody);
  const r = analyzePreMerge({
    changedFiles: ["src/x.ts"], rangeIdentities: [], messageBySha: {},
    defaults: DEFAULTS_OK, repoSuite: null, apiBound: true,
    reviews: [{ id: 7000009, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "t" }],
    approverLogins: ["groganz"], prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD,
    permissionByLogin: { groganz: "admin" },
    declaredReviewedBy: declared.reviewed,
  });
  assert.ok(!r.findings.some((f) => f.code === "reviewed-by-fabricated" || f.code === "reviewed-by-unverifiable"), JSON.stringify(r.findings));
});

// =========================================================================

test("analyzePostMerge: a clean human-arm record on an ordinary change is finding-free", () => {
  const message = [
    "feat: button", "",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)",
  ].join("\n");
  const reviews = [{ id: 7000010, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "2026-06-12T10:00:00Z" }];
  const r = analyzePostMerge({
    message, changedFiles: ["src/Button.tsx"], defaults: DEFAULTS_OK, repoSuite: null,
    reviews, prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD, permissionByLogin: { groganz: "admin" },
    treeMatch: true, apiBound: true,
  });
  assert.deepEqual(r.findings, [], JSON.stringify(r.findings));
});

test("analyzePostMerge: no record at all => no-record finding", () => {
  const r = analyzePostMerge({ message: "feat: x\n\njust a body, no trailers", changedFiles: ["src/x.ts"], defaults: DEFAULTS_OK, repoSuite: null });
  assert.ok(r.findings.some((f) => f.code === "no-record"));
});

test("analyzePostMerge: high-risk change with only a gate arm => high-risk-without-maintainer", () => {
  const message = [
    "ci: change workflow", "",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "Gate-suite: cinatra-core@2026.06",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
  ].join("\n");
  const checkRuns = SUITE_FILE.value.requiredContexts.map((c) => ({ name: c.context, status: "completed", conclusion: "success" }));
  const r = analyzePostMerge({
    message, changedFiles: [".github/workflows/ci.yml"], defaults: DEFAULTS_OK, repoSuite: SUITE_FILE,
    reviews: [], prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD, permissionByLogin: {},
    suiteFile: SUITE_FILE, checkRuns, treeMatch: true, apiBound: true,
  });
  assert.ok(r.findings.some((f) => f.code === "high-risk-without-maintainer"), JSON.stringify(r.findings));
});

test("analyzePostMerge: tree mismatch is flagged", () => {
  const message = "x\n\nAssisted-by: none\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)";
  const r = analyzePostMerge({
    message, changedFiles: ["docs/readme.md"], defaults: DEFAULTS_OK, repoSuite: null,
    reviews: [{ id: 7000011, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "t" }],
    prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD, permissionByLogin: { groganz: "admin" }, treeMatch: false, apiBound: true,
  });
  assert.ok(r.findings.some((f) => f.code === "tree-mismatch"));
});

test("analyzePreMerge: an agent-authored commit without Assisted-by => error finding (check5)", () => {
  const r = analyzePreMerge({
    changedFiles: ["src/x.ts"],
    rangeIdentities: [{ sha: "deadbeef".repeat(5), authorName: "Claude Code", authorEmail: "noreply@anthropic.com", committerName: "Claude Code", committerEmail: "noreply@anthropic.com" }],
    messageBySha: { ["deadbeef".repeat(5)]: "fix: thing\n\n(no trailers)" },
    defaults: DEFAULTS_OK, repoSuite: null,
  });
  const f = r.findings.find((x) => x.code === "agent-commit-no-assisted");
  assert.ok(f, JSON.stringify(r.findings));
  assert.equal(f.severity, "error", "check5 must be error so enforce mode gates it");
});

// --- Anti-fabrication fail-closed: a claimed arm we cannot verify is a finding,
//     never a silent pass (codex-converge round 1 findings 1, 2, 7). ----------

test("analyzePostMerge: a human-arm record with NO API binding is unverifiable (fail closed)", () => {
  const message = "x\n\nAssisted-by: none\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)";
  const r = analyzePostMerge({ message, changedFiles: ["docs/x.md"], defaults: DEFAULTS_OK, repoSuite: null, apiBound: false });
  assert.ok(r.findings.some((f) => f.code === "reviewed-by-unverifiable"), JSON.stringify(r.findings));
});

test("analyzePostMerge: a gate-arm record with NO committed suite is fabricated (fail closed)", () => {
  const message = [
    "x", "",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "Gate-suite: cinatra-core@2026.06",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
  ].join("\n");
  const r = analyzePostMerge({
    message, changedFiles: ["src/x.ts"], defaults: DEFAULTS_OK, repoSuite: null,
    apiBound: true, reviews: [], checkRuns: [], suiteFile: null,
  });
  assert.ok(r.findings.some((f) => f.code === "gate-suite-fabricated"), JSON.stringify(r.findings));
});

test("analyzePostMerge: a gate-arm record with API unbound is unverifiable (fail closed)", () => {
  const message = [
    "x", "",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "Gate-suite: cinatra-core@2026.06",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
  ].join("\n");
  const r = analyzePostMerge({ message, changedFiles: ["src/x.ts"], defaults: DEFAULTS_OK, repoSuite: null, apiBound: false });
  assert.ok(r.findings.some((f) => f.code === "gate-suite-unverifiable"), JSON.stringify(r.findings));
});

test("analyzePostMerge: a squash of agent work carrying Assisted-by: none is flagged (check5, post-merge)", () => {
  const message = "feat: x\n\nAssisted-by: none\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)";
  const r = analyzePostMerge({
    message, changedFiles: ["src/x.ts"], defaults: DEFAULTS_OK, repoSuite: null,
    apiBound: true, treeMatch: true,
    reviews: [{ id: 7000012, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "t" }],
    prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD, permissionByLogin: { groganz: "admin" },
    agentTokens: DEFAULT_AGENT_NAME_TOKENS,
    rangeIdentities: [{ sha: "a".repeat(40), authorName: "Claude Code", authorEmail: "noreply@anthropic.com", committerName: "Claude Code", committerEmail: "noreply@anthropic.com" }],
  });
  assert.ok(r.findings.some((f) => f.code === "agent-commit-no-assisted"), JSON.stringify(r.findings));
});

test("analyzePreMerge: high-risk change with API unbound is unverifiable (fail closed)", () => {
  const r = analyzePreMerge({
    changedFiles: [".github/workflows/ci.yml"], rangeIdentities: [], messageBySha: {},
    defaults: DEFAULTS_OK, repoSuite: null, apiBound: false,
  });
  assert.ok(r.findings.some((f) => f.code === "high-risk-unverifiable"), JSON.stringify(r.findings));
});

test("§5 check3: a newer in-progress rerun is NOT masked by an older success", () => {
  const parsed = gateParsed();
  const checkRuns = [
    { name: "source-leak-gate / source-leak-gate", status: "completed", conclusion: "success", started_at: "2026-06-12T09:00:00Z", completed_at: "2026-06-12T09:05:00Z" },
    { name: "source-leak-gate / source-leak-gate", status: "in_progress", conclusion: null, started_at: "2026-06-12T10:00:00Z", completed_at: null },
    { name: "ci / build-test", status: "completed", conclusion: "success", started_at: "2026-06-12T09:00:00Z" },
  ];
  const v = verifyGateArm(parsed, { suiteFile: SUITE_FILE, checkRuns });
  assert.ok(!v.ok, "a pending rerun must override the older success");
  // Still fail-closed, but reported as UNCONCLUDED (the answer is not in yet),
  // never as a reported failure — the two must stay distinguishable.
  assert.ok(v.reasons.some((r) => new RegExp(NEVER_CONCLUDED_PHRASE).test(r)), v.reasons.join("; "));
  assert.ok(!v.reasons.some((r) => new RegExp(CONCLUDED_NON_SUCCESS_PHRASE).test(r)), v.reasons.join("; "));
  assert.deepEqual(v.pending.map((p) => p.context), ["source-leak-gate / source-leak-gate"]);
  assert.equal(v.pendingOnly, true);
});

test("§5 check3: a suite file with NO requiredContexts fails closed", () => {
  const emptySuite = { ok: true, value: { suiteId: "cinatra-core", version: "2026.06", accountable: SUITE_FILE.value.accountable, requiredContexts: [] } };
  const v = verifyGateArm(gateParsed(), { suiteFile: emptySuite, checkRuns: [] });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /no requiredContexts/.test(r)));
});

test("§5 check3: Accountable with matching login but forged name is fabrication", () => {
  const checkRuns = SUITE_FILE.value.requiredContexts.map((c) => ({ name: c.context, status: "completed", conclusion: "success" }));
  const parsed = parseTrailers([
    "x", "",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "Gate-suite: cinatra-core@2026.06",
    "Accountable: Mallory Forge <sandro@cinatra.ai> (@groganz)",
  ].join("\n"));
  const v = verifyGateArm(parsed, { suiteFile: SUITE_FILE, checkRuns });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /Accountable name/.test(r)));
});

test("analyzePreMerge: high-risk PR with a verified maintainer approval passes", () => {
  const reviews = [{ id: 7000013, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "t" }];
  const r = analyzePreMerge({
    changedFiles: [".github/workflows/ci.yml"], rangeIdentities: [], messageBySha: {},
    defaults: DEFAULTS_OK, repoSuite: null,
    reviews, approverLogins: ["groganz"], prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD,
    permissionByLogin: { groganz: "admin" }, apiBound: true,
  });
  assert.ok(!r.findings.some((f) => f.code === "high-risk-without-maintainer"), JSON.stringify(r.findings));
});

test("analyzePreMerge: high-risk PR with only a self-approval fails check4", () => {
  const reviews = [{ id: 7000014, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "t" }];
  const r = analyzePreMerge({
    changedFiles: [".github/workflows/ci.yml"], rangeIdentities: [], messageBySha: {},
    defaults: DEFAULTS_OK, repoSuite: null,
    reviews, approverLogins: ["groganz"], prAuthorLogin: "groganz", reviewedHeadSha: HEAD,
    permissionByLogin: { groganz: "admin" }, apiBound: true,
  });
  assert.ok(r.findings.some((f) => f.code === "high-risk-without-maintainer"), JSON.stringify(r.findings));
});

// =========================================================================
// CLI smoke — WARN mode always exits 0 even with findings
// =========================================================================

function tmpRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tag-")));
  const g = (...a) => spawnSync("git", a, { cwd: dir, encoding: "utf8" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "sandro@cinatra.ai");
  g("config", "user.name", "Sandro Groganz");
  // Disable any global/local hooks for test isolation: the operator machine's
  // Stage-1 commit-msg hook legitimately STRIPS verification trailers from
  // working commits (Reviewed-by/Gate-suite/Accountable belong only to merge
  // records), which would otherwise mutate the fixture commit messages here.
  g("config", "core.hooksPath", "/dev/null");
  return { dir, g };
}

test("CLI post-merge WARN: a record-less commit produces findings but exits 0", () => {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "a.txt"), "hello");
  g("add", "-A");
  g("commit", "-q", "-m", "feat: no record here at all");
  const res = spawnSync("node", [GATE, "--arm", "post-merge", "--mode", "warn", "--format", "json", "--high-risk-defaults", path.join(import.meta.dirname, "..", "..", "config", "high-risk-defaults.json")], {
    cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "", GITHUB_REPOSITORY: "" },
  });
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.mode, "warn");
  assert.equal(report.gateVersion, GATE_VERSION);
  assert.ok(report.findings.some((f) => f.code === "no-record"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("CLI post-merge ENFORCE: the same record-less commit exits 1 (flag-only upgrade)", () => {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "a.txt"), "hello");
  g("add", "-A");
  g("commit", "-q", "-m", "feat: still no record");
  const res = spawnSync("node", [GATE, "--arm", "post-merge", "--mode", "enforce", "--format", "json", "--high-risk-defaults", path.join(import.meta.dirname, "..", "..", "config", "high-risk-defaults.json")], {
    cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "", GITHUB_REPOSITORY: "" },
  });
  assert.equal(res.status, 1, `expected enforce to fail; stderr=${res.stderr}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("CLI post-merge WARN: a clean human-arm record on an ordinary change is finding-free (offline grammar)", () => {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "a.txt"), "hello");
  g("add", "-A");
  const msg = [
    "feat: ok", "",
    "Assisted-by: none",
    "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)",
  ].join("\n");
  g("commit", "-q", "-m", msg);
  const res = spawnSync("node", [GATE, "--arm", "post-merge", "--mode", "warn", "--format", "json", "--high-risk-defaults", path.join(import.meta.dirname, "..", "..", "config", "high-risk-defaults.json")], {
    cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "", GITHUB_REPOSITORY: "" },
  });
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  // No API context => anti-fabrication skipped; grammar/structure is clean.
  assert.ok(report.apiSkippedReason);
  assert.equal(report.findings.filter((f) => f.code === "no-record").length, 0, JSON.stringify(report.findings));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("CLI rejects an unknown --arm", () => {
  const res = spawnSync("node", [GATE, "--arm", "sideways"], { encoding: "utf8" });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /unknown --arm/);
});

// =========================================================================
// §4 — continuous-audit staleness (gate-arm only) + version-bump rule
// =========================================================================

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-06-12T00:00:00Z");
function daysAgo(n) { return new Date(NOW - n * DAY).toISOString().slice(0, 10); }

test("§4 staleness: a fresh audit (< 35d) is clean", () => {
  const r = checkAuditStaleness(daysAgo(10), NOW);
  assert.ok(!r.fail && !r.warn);
});

test("§4 staleness: missing lastAuditedAt fails closed (no audit record)", () => {
  for (const v of [undefined, null, ""]) {
    const r = checkAuditStaleness(v, NOW);
    assert.ok(r.fail, `expected fail for ${JSON.stringify(v)}`);
    assert.match(r.message, /no lastAuditedAt|audit obligation/);
  }
});

test("§4 staleness: an unparseable lastAuditedAt fails closed", () => {
  const r = checkAuditStaleness("not-a-date", NOW);
  assert.ok(r.fail);
  assert.match(r.message, /not a valid date/);
});

test(`§4 staleness: > ${AUDIT_STALE_WARN_DAYS}d warns (not fail)`, () => {
  const r = checkAuditStaleness(daysAgo(AUDIT_STALE_WARN_DAYS + 1), NOW);
  assert.ok(r.warn && !r.fail);
  assert.match(r.message, /going stale/);
});

test(`§4 staleness: > ${AUDIT_STALE_FAIL_DAYS}d fails (gate-arm blocked)`, () => {
  const r = checkAuditStaleness(daysAgo(AUDIT_STALE_FAIL_DAYS + 1), NOW);
  assert.ok(r.fail && !r.warn);
  assert.match(r.message, /lapsed|blocked/);
});

test("§4 staleness: boundary at exactly 35d/65d does not trip (strict >)", () => {
  assert.ok(!checkAuditStaleness(daysAgo(AUDIT_STALE_WARN_DAYS), NOW).warn);
  assert.ok(!checkAuditStaleness(daysAgo(AUDIT_STALE_FAIL_DAYS), NOW).fail);
});


test("§4 verifyGateArm: a stale (> 65d) suite fails the gate arm via reasons", () => {
  const checkRuns = SUITE_FILE.value.requiredContexts.map((c) => ({ name: c.context, status: "completed", conclusion: "success" }));
  const staleSuite = { ok: true, value: { ...SUITE_FILE.value, lastAuditedAt: daysAgo(AUDIT_STALE_FAIL_DAYS + 5) } };
  const v = verifyGateArm(gateParsed(), { suiteFile: staleSuite, checkRuns, now: NOW });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /lapsed|blocked/.test(r)));
});

test("§4 verifyGateArm: a going-stale (35–65d) suite still verifies but warns", () => {
  const checkRuns = SUITE_FILE.value.requiredContexts.map((c) => ({ name: c.context, status: "completed", conclusion: "success" }));
  const agingSuite = { ok: true, value: { ...SUITE_FILE.value, lastAuditedAt: daysAgo(AUDIT_STALE_WARN_DAYS + 5) } };
  const v = verifyGateArm(gateParsed(), { suiteFile: agingSuite, checkRuns, now: NOW });
  assert.ok(v.ok, v.reasons.join("; "));
  assert.ok((v.warnings || []).some((w) => /going stale/.test(w)));
});

test("§4 verifyGateArm: a suite with NO lastAuditedAt fails closed on the gate arm", () => {
  const checkRuns = SUITE_FILE.value.requiredContexts.map((c) => ({ name: c.context, status: "completed", conclusion: "success" }));
  // include auditEvidence so the failure isolates the missing lastAuditedAt
  const noAudit = { ok: true, value: { suiteId: "cinatra-core", version: "2026.06", accountable: SUITE_FILE.value.accountable, requiredContexts: SUITE_FILE.value.requiredContexts, auditEvidence: "https://e/x#1" } };
  const v = verifyGateArm(gateParsed(), { suiteFile: noAudit, checkRuns, now: NOW });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /no lastAuditedAt|audit obligation/.test(r)));
});

test("§4 verifyGateArm: a suite with a fresh lastAuditedAt but NO auditEvidence fails closed (coupling floor)", () => {
  const checkRuns = SUITE_FILE.value.requiredContexts.map((c) => ({ name: c.context, status: "completed", conclusion: "success" }));
  const noEvidence = { ok: true, value: { ...SUITE_FILE.value, lastAuditedAt: daysAgo(2), auditEvidence: undefined } };
  const v = verifyGateArm(gateParsed(), { suiteFile: noEvidence, checkRuns, now: NOW });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /auditEvidence must be a non-empty string/.test(r)));
});

test("§4 verifyGateArm: a NON-STRING auditEvidence (object) fails closed (no String() bypass)", () => {
  const checkRuns = SUITE_FILE.value.requiredContexts.map((c) => ({ name: c.context, status: "completed", conclusion: "success" }));
  const objEvidence = { ok: true, value: { ...SUITE_FILE.value, lastAuditedAt: daysAgo(2), auditEvidence: {} } };
  const v = verifyGateArm(gateParsed(), { suiteFile: objEvidence, checkRuns, now: NOW });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /auditEvidence must be a non-empty string/.test(r)));
});

test("§4 version-bump: changed date with unchanged STRUCTURED evidence fails (value compare, not ===)", () => {
  const parent = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "a" }], highRiskPaths: [], lastAuditedAt: "2026-05-01", auditEvidence: ["u1"] } };
  const head = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "a" }], highRiskPaths: [], lastAuditedAt: "2026-06-01", auditEvidence: ["u1"] } };
  const r = checkSuiteVersionBump(parent, head);
  assert.ok(!r.ok);
  assert.match(r.reason, /auditEvidence did not/);
});

test("§4 verifyGateArm: a FUTURE lastAuditedAt fails closed (cannot suppress staleness)", () => {
  const checkRuns = SUITE_FILE.value.requiredContexts.map((c) => ({ name: c.context, status: "completed", conclusion: "success" }));
  const future = { ok: true, value: { ...SUITE_FILE.value, lastAuditedAt: new Date(NOW + 30 * DAY).toISOString().slice(0, 10) } };
  const v = verifyGateArm(gateParsed(), { suiteFile: future, checkRuns, now: NOW });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /FUTURE/.test(r)));
});

test("§4 staleness: a far-future date fails closed (not treated as fresh)", () => {
  const r = checkAuditStaleness(new Date(NOW + 30 * DAY).toISOString().slice(0, 10), NOW);
  assert.ok(r.fail);
  assert.match(r.message, /FUTURE/);
});

test("§4 staleness: a within-skew future date (< 1d) is tolerated as fresh", () => {
  const r = checkAuditStaleness(new Date(NOW + 6 * 60 * 60 * 1000).toISOString(), NOW);
  assert.ok(!r.fail && !r.warn);
});

test("§4 version-bump: a GENUINELY NEW suite (absent parent) is vacuously OK", () => {
  const head = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "x" }], highRiskPaths: [] } };
  const r = checkSuiteVersionBump({ ok: false, reason: "absent-at-ref", absent: true }, head);
  assert.ok(r.ok);
});

test("§4 version-bump: an OPERATIONAL parent failure FAILS CLOSED (no fail-open)", () => {
  const head = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "x" }], highRiskPaths: [] } };
  for (const parent of [
    { ok: false, reason: "base ref 'origin/main' does not resolve", operational: true },
    { ok: false, reason: "invalid JSON at origin/main: boom", operational: true },
    null,
  ]) {
    const r = checkSuiteVersionBump(parent, head);
    assert.ok(!r.ok, `expected fail-closed for ${JSON.stringify(parent)}`);
    assert.match(r.reason, /failing closed|cannot read the parent/);
  }
});

test("§4 version-bump: changed lastAuditedAt with unchanged auditEvidence fails (coupling)", () => {
  const parent = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "a" }], highRiskPaths: [], lastAuditedAt: "2026-05-01", auditEvidence: "https://e/x#1" } };
  const head = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "a" }], highRiskPaths: [], lastAuditedAt: "2026-06-01", auditEvidence: "https://e/x#1" } };
  const r = checkSuiteVersionBump(parent, head);
  assert.ok(!r.ok);
  assert.match(r.reason, /auditEvidence did not/);
});

test("§4 version-bump: a coupled audit bump (both lastAuditedAt + auditEvidence) is OK", () => {
  const parent = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "a" }], highRiskPaths: [], lastAuditedAt: "2026-05-01", auditEvidence: "https://e/x#1" } };
  const head = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "a" }], highRiskPaths: [], lastAuditedAt: "2026-06-01", auditEvidence: "https://e/x#2" } };
  const r = checkSuiteVersionBump(parent, head);
  assert.ok(r.ok);
});

test("§4 version-bump: changing requiredContexts without a version bump fails", () => {
  const parent = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "a" }], highRiskPaths: [] } };
  const head = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "a" }, { context: "b" }], highRiskPaths: [] } };
  const r = checkSuiteVersionBump(parent, head);
  assert.ok(!r.ok);
  assert.match(r.reason, /did not bump/);
});

test("§4 version-bump: changing a pinned SHA without a version bump fails", () => {
  const parent = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "a", pinned: "aaa" }], highRiskPaths: [] } };
  const head = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "a", pinned: "bbb" }], highRiskPaths: [] } };
  const r = checkSuiteVersionBump(parent, head);
  assert.ok(!r.ok);
});

test("§4 version-bump: changing highRiskPaths without a version bump fails", () => {
  const parent = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "a" }], highRiskPaths: ["**/x/**"] } };
  const head = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "a" }], highRiskPaths: ["**/x/**", "**/y/**"] } };
  const r = checkSuiteVersionBump(parent, head);
  assert.ok(!r.ok);
});

test("§4 version-bump: a material change WITH a version bump is OK", () => {
  const parent = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "a" }], highRiskPaths: [] } };
  const head = { ok: true, value: { version: "2026.07", requiredContexts: [{ context: "a" }, { context: "b" }], highRiskPaths: [] } };
  const r = checkSuiteVersionBump(parent, head);
  assert.ok(r.ok);
});

test("§4 version-bump: a pure reorder (no material change) needs no bump", () => {
  const parent = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "a" }, { context: "b" }], highRiskPaths: ["**/x/**", "**/y/**"] } };
  const head = { ok: true, value: { version: "2026.06", requiredContexts: [{ context: "b" }, { context: "a" }], highRiskPaths: ["**/y/**", "**/x/**"] } };
  const r = checkSuiteVersionBump(parent, head);
  assert.ok(r.ok);
});

test("§4 version-bump: an unparseable head suite is left to classifyHighRisk (vacuous here)", () => {
  const r = checkSuiteVersionBump({ ok: true, value: {} }, { ok: false, reason: "invalid JSON" });
  assert.ok(r.ok);
});

// =========================================================================
// check 5 / pre-merge: the synthetic GitHub PR merge commit (refs/pull/N/merge)
// is authored by the acting App identity (a known agent) yet carries no
// Assisted-by. The pre-merge range walk must EXCLUDE merge commits (--no-merges)
// so an enforce PR from the dedicated agent identity does not self-trip check 5
// on its own integration merge ref (eng#119 enforce-bootstrap; cinatra#206).
// =========================================================================

function tmpGitRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tag-merge-")));
  const g = (...a) => spawnSync("git", a, { cwd: dir, encoding: "utf8" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "sandro@cinatra.ai");
  g("config", "user.name", "Sandro Groganz");
  g("config", "core.hooksPath", "/dev/null");
  return { dir, g };
}

test("rangeCommitIdentities/Messages exclude the synthetic PR merge commit (check 5 must not see refs/pull/N/merge)", () => {
  const { dir, g } = tmpGitRepo();
  // base on main
  fs.writeFileSync(path.join(dir, "base.txt"), "base");
  g("add", "-A");
  g("commit", "-q", "-m", "base commit");
  const base = g("rev-parse", "HEAD").stdout.trim();
  // a real branch commit by the agent identity, WITH an Assisted-by (legitimate)
  g("checkout", "-q", "-b", "feature");
  fs.writeFileSync(path.join(dir, "feat.txt"), "feat");
  g("add", "-A");
  g(
    "-c", "user.name=cinatra-agent-bot[bot]",
    "-c", "user.email=293224031+cinatra-agent-bot[bot]@users.noreply.github.com",
    "commit", "-q", "-m", "feat: real branch work\n\nAssisted-by: Claude Code (claude-opus-4-8), implementation",
  );
  // simulate GitHub's refs/pull/N/merge: a 2-parent merge commit authored by the
  // acting App identity (cinatra-agent-bot[bot]) with NO trailers.
  g("checkout", "-q", "main");
  const mergeRes = g(
    "-c", "user.name=cinatra-agent-bot[bot]",
    "-c", "user.email=293224031+cinatra-agent-bot[bot]@users.noreply.github.com",
    "merge", "-q", "--no-ff", "feature", "-m", "Merge feature into main",
  );
  assert.equal(mergeRes.status, 0, mergeRes.stderr);

  const ids = rangeCommitIdentities(base, dir);
  const shas = ids.map((i) => i.sha);
  // the real branch commit is present; the synthetic merge commit is excluded.
  const headSha = g("rev-parse", "HEAD").stdout.trim();
  assert.ok(!shas.includes(headSha), `merge commit ${headSha} must be excluded; got ${JSON.stringify(shas)}`);
  assert.equal(ids.length, 1, `only the real branch commit should remain; got ${JSON.stringify(ids)}`);
  assert.ok(ids[0].authorName.includes("cinatra-agent"), "the surviving commit is the agent's real branch commit");

  // and the messages walk likewise excludes the merge commit's message.
  const msgs = rangeCommitMessages(base, dir);
  assert.equal(msgs.length, 1);
  assert.ok(msgs[0].includes("Assisted-by:"), "the surviving commit carries its Assisted-by");
  assert.ok(!msgs.some((m) => m.startsWith("Merge feature into main")), "the synthetic merge message is excluded");

  fs.rmSync(dir, { recursive: true, force: true });
});

// =========================================================================
// §5 check3 — REUSABLE-WORKFLOW identity resolution (the machine-arm repair).
//
// A reusable-workflow check-run's html_url/details_url is
// .../actions/runs/<RUN_ID>/job/<JOB_ID> and NEVER contains the reusable
// workflow path, so the old html_url-substring match could never satisfy a
// workflow-pinned context — forcing a human approval on every loop merge. The
// fix resolves the check-run to its Actions RUN and verifies, fail-closed, that
// the run referenced the pinned reusable workflow at the pinned SHA, binding the
// (App-controllable) check-run url to the real Actions run via head_sha +
// check_suite_id. This is STRICTLY STRONGER than the old check (it verifies the
// pinned commit, which the old code never did) and must never fail OPEN.
// =========================================================================

// A gate suite whose two required contexts are workflow-pinned exactly like the
// real cinatra .github/gate-suite.json (workflow path + 40-hex pinned SHA).
const SLG = "4c903fe9ca71ad47752a2bc92b72893e5f7c9814";
const TAG = "31570d9c772d24ae3f629d7e84483f53d4e10214";
const REVIEWED = "fc579a2a41a53d9e9891dee20872d0ef87f33613";
const WF_SUITE = {
  ok: true,
  value: {
    suiteId: "cinatra-core",
    version: "2026.06",
    accountable: { name: "Sandro Groganz", email: "sandro@cinatra.ai", github: "groganz" },
    requiredContexts: [
      { context: "source-leak-gate / source-leak-gate", workflow: "cinatra-ai/ci/.github/workflows/source-leak-gate.yml", pinned: SLG },
      { context: "truthful-attribution-gate / truthful-attribution-gate", workflow: "cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml", pinned: TAG },
    ],
    lastAuditedAt: new Date().toISOString().slice(0, 10),
    auditEvidence: "https://github.com/cinatra-ai/cinatra-engineering/issues/119#issuecomment-1",
  },
};

// Real-shaped github-actions check-runs for the two contexts on REVIEWED. The
// check-run `id` EQUALS the job id in the url (.../job/<id>); the resolver's
// latestAttemptJobIds carries those ids so the latest-attempt restriction keeps
// them (these fixtures model the single, latest attempt).
const SLG_JOB = "81164436609";
const TAG_JOB = "81164436636";
function wfCheckRuns({ slgRunId = "27457420463", tagRunId = "27457420458", slgSuite = 73878390034, tagSuite = 73878390023, conclusion = "success" } = {}) {
  return [
    { id: Number(SLG_JOB), name: "source-leak-gate / source-leak-gate", status: "completed", conclusion, app: { slug: "github-actions" }, check_suite: { id: slgSuite }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${slgRunId}/job/${SLG_JOB}`, completed_at: "2026-06-13T05:09:00Z" },
    { id: Number(TAG_JOB), name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion, app: { slug: "github-actions" }, check_suite: { id: tagSuite }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${tagRunId}/job/${TAG_JOB}`, completed_at: "2026-06-13T05:09:00Z" },
  ];
}
// A resolver that returns the correct, fully-referencing run for each run id,
// with the latest-attempt job set covering that context's check-run id.
function wfResolverOk({ slgRunId = "27457420463", tagRunId = "27457420458", slgSuite = 73878390034, tagSuite = 73878390023, head = REVIEWED, slgSha = SLG, tagSha = TAG } = {}) {
  const map = {
    [slgRunId]: { headSha: head, checkSuiteId: slgSuite, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/source-leak-gate.yml@${slgSha}`, sha: slgSha }], runAttempt: 1, path: ".github/workflows/cinatra-gates.yml", event: "pull_request", workflowId: 1001, status: "completed", conclusion: "success", latestAttemptJobIds: new Set([SLG_JOB]) },
    [tagRunId]: { headSha: head, checkSuiteId: tagSuite, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${tagSha}`, sha: tagSha }], runAttempt: 1, path: ".github/workflows/cinatra-gates.yml", event: "pull_request", workflowId: 1001, status: "completed", conclusion: "success", latestAttemptJobIds: new Set([TAG_JOB]) },
  };
  return (runId) => map[String(runId)] || null;
}
// Helper to build a resolver from a runId->partial map, defaulting the new
// resolver fields. The run-level status/conclusion default to a green run
// (status=completed, conclusion=success); a test that exercises the run-level
// all-jobs-passed gate overrides them in `partial`.
function wrWith(partial, jobIds) {
  return { runAttempt: 1, path: ".github/workflows/cinatra-gates.yml", event: "pull_request", workflowId: 1001, status: "completed", conclusion: "success", latestAttemptJobIds: new Set(jobIds.map(String)), ...partial };
}

test("WF-id: a reusable-workflow check-run that correctly resolves to the pinned SHA PASSES (machine arm restored)", () => {
  const v = verifyGateArm(gateParsed(), { suiteFile: WF_SUITE, checkRuns: wfCheckRuns(), reviewedHeadSha: REVIEWED, runWorkflow: wfResolverOk() });
  assert.ok(v.ok, v.reasons.join("; "));
});

test("WF-id: the OLD html_url-substring match would have failed here (regression witness — html_url has no workflow path)", () => {
  // The check-run url is .../actions/runs/<id>/job/<id>; it never contains the
  // workflow path, so without the run resolution this context cannot be matched.
  const runs = wfCheckRuns();
  assert.ok(!runs[0].html_url.includes("cinatra-ai/ci/.github/workflows/source-leak-gate.yml"));
  // And with NO resolver the workflow-pinned context fails CLOSED (not open).
  const v = verifyGateArm(gateParsed(), { suiteFile: WF_SUITE, checkRuns: runs, reviewedHeadSha: REVIEWED, runWorkflow: null });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /no workflow-run resolver is available/.test(r)));
});

test("WF-id: a WRONG-SHA referenced workflow FAILS (the run referenced a different commit than pinned)", () => {
  const wrongSha = "deadbeef".repeat(5); // 40 hex, != pinned
  const resolver = wfResolverOk({ tagSha: wrongSha });
  const v = verifyGateArm(gateParsed(), { suiteFile: WF_SUITE, checkRuns: wfCheckRuns(), reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /did not reference the pinned reusable workflow/.test(r)), v.reasons.join("; "));
});

test("WF-id: a SPOOFED check-run with the right name but NO/!matching referenced workflow FAILS", () => {
  // The resolved run exists and binds (head + check_suite ok) but references a
  // DIFFERENT reusable workflow — a forged claim of the pinned identity.
  const resolver = (runId) => wrWith({
    headSha: REVIEWED,
    checkSuiteId: String(runId) === "27457420458" ? 73878390023 : 73878390034,
    referencedWorkflows: [{ path: "evil-org/evil/.github/workflows/totally-different.yml@" + TAG, sha: TAG }],
  }, [SLG_JOB, TAG_JOB]);
  const v = verifyGateArm(gateParsed(), { suiteFile: WF_SUITE, checkRuns: wfCheckRuns(), reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /did not reference the pinned reusable workflow/.test(r)), v.reasons.join("; "));
});

test("WF-id: the RUN FETCH FAILURE case FAILS CLOSED (resolver returns null)", () => {
  const resolver = () => null; // every run fetch fails
  const v = verifyGateArm(gateParsed(), { suiteFile: WF_SUITE, checkRuns: wfCheckRuns(), reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /could not resolve Actions run/.test(r)), v.reasons.join("; "));
});

test("WF-id: a resolver that THROWS fails closed (never propagates / never passes)", () => {
  const resolver = () => { throw new Error("403 actions read not granted"); };
  const v = verifyGateArm(gateParsed(), { suiteFile: WF_SUITE, checkRuns: wfCheckRuns(), reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /could not resolve Actions run/.test(r)));
});

test("WF-id: a non-github-actions check-run (third-party App) with the right name is NOT this context (fail closed)", () => {
  // codex-converge finding 1/A: details_url is App-controllable; a forged
  // check-run from another App must not be a candidate for a workflow context.
  const runs = wfCheckRuns();
  runs[1].app = { slug: "malicious-app" };
  const v = verifyGateArm(gateParsed(), { suiteFile: WF_SUITE, checkRuns: runs, reviewedHeadSha: REVIEWED, runWorkflow: wfResolverOk() });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /has no matching check-run/.test(r)), v.reasons.join("; "));
});

test("WF-id: check_suite mismatch FAILS — the check-run does not belong to the resolved run (anti-spoof bind)", () => {
  // codex-converge finding 1/2: a forged check-run pointing its url at a real
  // run cannot make its own check_suite.id equal that run's check_suite_id.
  const resolver = (runId) => wrWith({
    headSha: REVIEWED,
    checkSuiteId: 999999999, // != the check-run's check_suite.id
    referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }],
  }, [SLG_JOB, TAG_JOB]);
  const runs = wfCheckRuns();
  const v = verifyGateArm(gateParsed(), { suiteFile: { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } }, checkRuns: [runs[1]], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /check_suite mismatch/.test(r)), v.reasons.join("; "));
});

test("WF-id: head_sha mismatch FAILS — the resolved run is for a different head (cross-run confusion)", () => {
  const otherHead = "a".repeat(40);
  const resolver = (runId) => wrWith({
    headSha: otherHead, // run is for a different commit than the reviewed head
    checkSuiteId: 73878390023,
    referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }],
  }, [SLG_JOB, TAG_JOB]);
  const runs = wfCheckRuns();
  const v = verifyGateArm(gateParsed(), { suiteFile: { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } }, checkRuns: [runs[1]], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /not the reviewed head/.test(r)), v.reasons.join("; "));
});

test("WF-id: a check-run with NO resolvable run id in its url FAILS CLOSED", () => {
  const runs = wfCheckRuns();
  runs[1].html_url = "https://example.com/no-run-here";
  runs[1].details_url = "";
  const v = verifyGateArm(gateParsed(), { suiteFile: { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } }, checkRuns: [runs[1]], reviewedHeadSha: REVIEWED, runWorkflow: wfResolverOk() });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /no resolvable Actions run id/.test(r)), v.reasons.join("; "));
});

test("WF-id: details_url is used when html_url is absent (run id fallback)", () => {
  const runs = wfCheckRuns();
  runs[0].details_url = runs[0].html_url; runs[0].html_url = undefined;
  runs[1].details_url = runs[1].html_url; runs[1].html_url = undefined;
  const v = verifyGateArm(gateParsed(), { suiteFile: WF_SUITE, checkRuns: runs, reviewedHeadSha: REVIEWED, runWorkflow: wfResolverOk() });
  assert.ok(v.ok, v.reasons.join("; "));
});

test("WF-id: a workflow-pinned context with NO valid 'pinned' SHA in the suite FAILS CLOSED (no path-only fallback)", () => {
  const noPinSuite = { ok: true, value: { ...WF_SUITE.value, requiredContexts: [{ context: "truthful-attribution-gate / truthful-attribution-gate", workflow: "cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml" }] } };
  const runs = wfCheckRuns();
  const v = verifyGateArm(gateParsed(), { suiteFile: noPinSuite, checkRuns: [runs[1]], reviewedHeadSha: REVIEWED, runWorkflow: wfResolverOk() });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /no valid 40-hex 'pinned' SHA/.test(r)), v.reasons.join("; "));
});

test("WF-id: a path-PREFIX collision does not match (anchored at the @ separator)", () => {
  // ctx.workflow = ".../truthful-attribution-gate.yml"; an evil run referencing
  // ".../truthful-attribution-gate.yml.evil@<pinned>" must NOT satisfy it.
  const resolver = (runId) => wrWith({
    headSha: REVIEWED,
    checkSuiteId: 73878390023,
    referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml.evil@${TAG}`, sha: TAG }],
  }, [SLG_JOB, TAG_JOB]);
  const runs = wfCheckRuns();
  const v = verifyGateArm(gateParsed(), { suiteFile: { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } }, checkRuns: [runs[1]], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /did not reference the pinned reusable workflow/.test(r)), v.reasons.join("; "));
});

test("WF-id: a FRESHER unverifiable run is NOT masked by an older verified success (candidate-ordering fail-open closed)", () => {
  // codex-converge finding 5/G: an older real success for the context plus a
  // NEWER run that fails workflow-identity verification must FAIL the context —
  // the freshest run is selected first, then verified.
  const old = { id: 1, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: "https://github.com/cinatra-ai/cinatra/actions/runs/27457420458/job/1", completed_at: "2026-06-13T05:00:00Z" };
  const newer = { id: 2, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: "https://github.com/cinatra-ai/cinatra/actions/runs/99999999999/job/2", completed_at: "2026-06-13T06:00:00Z" };
  const resolver = (runId) => {
    if (String(runId) === "27457420458") return wrWith({ headSha: REVIEWED, checkSuiteId: 73878390023, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }] }, ["1"]);
    return null; // the NEWER run cannot be resolved -> must fail the context
  };
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  const v = verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: [old, newer], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok, "a newer unverifiable run must not be masked by an older verified success");
  assert.ok(v.reasons.some((r) => /could not resolve Actions run 99999999999/.test(r)), v.reasons.join("; "));
});

test("WF-id: a fresher FAILING run still beats an older success (status check unchanged)", () => {
  // attempt-1 (job 11) succeeded; the run was re-run and attempt-2 (job 22) is
  // in_progress. The run's LATEST-attempt job set is {22}, so the in-flight job
  // is selected (NOT hidden behind the older success) and fails the context.
  const old = { id: 11, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: "https://github.com/cinatra-ai/cinatra/actions/runs/27457420458/job/11", completed_at: "2026-06-13T05:00:00Z" };
  const newer = { id: 22, name: "truthful-attribution-gate / truthful-attribution-gate", status: "in_progress", conclusion: null, app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: "https://github.com/cinatra-ai/cinatra/actions/runs/27457420458/job/22", started_at: "2026-06-13T06:00:00Z" };
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  const resolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390023, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }] }, ["22"]);
  const v = verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: [old, newer], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok);
  // Fail-closed as before; classified as unconcluded (re-pollable), not as a
  // reported failure.
  assert.ok(v.reasons.some((r) => new RegExp(NEVER_CONCLUDED_PHRASE).test(r)), v.reasons.join("; "));
  assert.equal(v.pendingOnly, true);
});

test("WF-id: a NULL/invalid reviewedHeadSha FAILS CLOSED for a workflow-pinned context (cannot bind to a commit)", () => {
  // codex-converge round 2 HIGH: a workflow-pinned context cannot be verified
  // without a valid reviewed head to bind the Actions run to — fail closed, even
  // though every other identity field (app/check_suite/referenced) is perfect.
  for (const bad of [null, undefined, "", "not-a-sha", "abc123" /* short */]) {
    const v = verifyGateArm(gateParsed(), { suiteFile: WF_SUITE, checkRuns: wfCheckRuns(), reviewedHeadSha: bad, runWorkflow: wfResolverOk() });
    assert.ok(!v.ok, `expected fail-closed for reviewedHeadSha=${JSON.stringify(bad)}`);
    assert.ok(v.reasons.some((r) => /no valid reviewed head SHA/.test(r)), v.reasons.join("; "));
  }
});

test("WF-id: pinned SHA compare is case-insensitive on the 40-hex but exact (no short/substring)", () => {
  // referenced sha in upper-case still matches a lower-case pinned (git hex).
  const resolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390023, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG.toUpperCase()}`, sha: TAG.toUpperCase() }] }, [TAG_JOB]);
  const v = verifyGateArm(gateParsed(), { suiteFile: { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } }, checkRuns: [wfCheckRuns()[1]], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(v.ok, v.reasons.join("; "));
  // a short-sha prefix must NOT match (exact full-40-hex only)
  const shortResolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390023, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG.slice(0, 8)}`, sha: TAG.slice(0, 8) }] }, [TAG_JOB]);
  const v2 = verifyGateArm(gateParsed(), { suiteFile: { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } }, checkRuns: [wfCheckRuns()[1]], reviewedHeadSha: REVIEWED, runWorkflow: shortResolver });
  assert.ok(!v2.ok);
});

test("WF-id: a run with referencedWorkflows == null (missing) FAILS CLOSED", () => {
  const resolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390023, referencedWorkflows: null }, [TAG_JOB]);
  const v = verifyGateArm(gateParsed(), { suiteFile: { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } }, checkRuns: [wfCheckRuns()[1]], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /no referenced_workflows/.test(r)), v.reasons.join("; "));
});

test("WF-id: the workflow PATH match is case-SENSITIVE (a same-pinned-commit file at a different case does NOT satisfy)", () => {
  // codex-converge round 2 MEDIUM: GitHub paths are case-sensitive. A run that
  // referenced ".../Truthful-Attribution-Gate.yml@<pinned>" must NOT satisfy a
  // ctx.workflow of ".../truthful-attribution-gate.yml" even at the SAME pinned
  // commit — they are different files.
  const resolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390023, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/TRUTHFUL-attribution-gate.yml@${TAG}`, sha: TAG }] }, [TAG_JOB]);
  const v = verifyGateArm(gateParsed(), { suiteFile: { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } }, checkRuns: [wfCheckRuns()[1]], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /did not reference the pinned reusable workflow/.test(r)), v.reasons.join("; "));
});

test("WF-id: a referenced path with no '@' separator does not match (malformed entry, fail closed)", () => {
  const resolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390023, referencedWorkflows: [{ path: "cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml", sha: TAG }] }, [TAG_JOB]);
  const v = verifyGateArm(gateParsed(), { suiteFile: { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } }, checkRuns: [wfCheckRuns()[1]], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok);
});

test("WF-id: a @branch / @tag ref (not the 40-hex pinned) does NOT match even if the resolved sha agrees (SHA-pin is the security property)", () => {
  // codex-converge round 1 finding 3/E: the caller must SHA-pin. A run that
  // referenced ".../truthful-attribution-gate.yml@main" must not satisfy a
  // pinned-SHA context, even if main currently resolves to the pinned sha —
  // because the ref in the path is the literal @-ref the caller used, and only a
  // 40-hex pin is immutable. (Our exact path match requires the @<40-hex-pinned>.)
  const resolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390023, referencedWorkflows: [{ path: "cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@main", sha: TAG }] }, [TAG_JOB]);
  const v = verifyGateArm(gateParsed(), { suiteFile: { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } }, checkRuns: [wfCheckRuns()[1]], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /did not reference the pinned reusable workflow/.test(r)), v.reasons.join("; "));
});

test("WF-id: a same-name DECOY check-run alongside the genuine one does not help an attacker (both verify against the same real run)", () => {
  // codex-converge round 2 (job-collision concern): a malicious caller could add
  // a LOCAL job named exactly like the reusable context. But to get the run's
  // referenced_workflows to carry the pinned reusable workflow, the run MUST have
  // actually INVOKED that reusable workflow (which itself produces a genuine green
  // check-run). A decoy adds nothing it cannot already obtain by really running
  // the pin, AND the caller workflow (.github/**) is a high-risk path requiring
  // the maintainer human arm to change. Concretely: two same-named, same-run
  // (same check_suite) success check-runs both verify -> the context passes
  // BECAUSE the pin really ran; a decoy in a run that did NOT reference the pin
  // has no referenced_workflows entry and fails.
  // Two same-named jobs in the SAME (latest) attempt — both are in the run's
  // latest-attempt job set {1,2}, so both are evaluated (all-must-pass).
  const runs = [
    { id: 1, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: "https://github.com/cinatra-ai/cinatra/actions/runs/27457420458/job/1", completed_at: "2026-06-13T05:00:00Z" },
    { id: 2, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: "https://github.com/cinatra-ai/cinatra/actions/runs/27457420458/job/2", completed_at: "2026-06-13T05:00:00Z" },
  ];
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  // The run genuinely referenced the pin -> both check-runs verify -> pass.
  const okResolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390023, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }] }, ["1", "2"]);
  assert.ok(verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: runs, reviewedHeadSha: REVIEWED, runWorkflow: okResolver }).ok);
  // A run that did NOT reference the pin (decoy-only) -> fails closed.
  const noRefResolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390023, referencedWorkflows: [] }, ["1", "2"]);
  assert.ok(!verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: runs, reviewedHeadSha: REVIEWED, runWorkflow: noRefResolver }).ok);
});

test("WF-id: a SAME-RUN decoy success must NOT mask the genuine reusable job's FAILURE (codex-converge round 3 HIGH)", () => {
  // The sharp F2 attack: the run DID invoke the pinned reusable workflow but that
  // genuine job FAILED; a local same-name decoy job in the SAME run succeeds
  // LATER (fresher). A per-check-run freshest pick would bless the decoy. We
  // group by RUN id: a same-run context with ANY non-passing member fails.
  const sameRun = "27457420458";
  const runs = [
    // genuine reusable job: FAILED, earlier — in the SAME (latest) attempt as the
    // decoy (both job ids in the run's latest-attempt set), so it is NOT dropped
    // as a stale prior attempt and the failure poisons the all-must-pass group.
    { id: 1, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${sameRun}/job/1`, completed_at: "2026-06-13T05:00:00Z" },
    // local decoy job: SUCCESS, later (fresher) — must NOT rescue the context
    { id: 2, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${sameRun}/job/2`, completed_at: "2026-06-13T06:00:00Z" },
  ];
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  // The run genuinely referenced the pin (via the failed real job), so identity
  // verification of the decoy would pass — but the FAILED sibling in the same run
  // (same latest attempt) must fail the context.
  const okResolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390023, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }] }, ["1", "2"]);
  const v = verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: runs, reviewedHeadSha: REVIEWED, runWorkflow: okResolver });
  assert.ok(!v.ok, "a same-run decoy success must not mask the genuine reusable job's failure");
  assert.ok(v.reasons.some((r) => /did not conclude success/.test(r)), v.reasons.join("; "));
});

test("WF-id: a legitimate cross-run RE-RUN supersedes an older FAILED run (new run all-green passes)", () => {
  // The legitimate counterpart: an OLDER Actions run failed, a NEWER run (new run
  // id + check_suite) re-ran the reusable workflow all-green. The freshest RUN
  // group wins; the older failed run does not block the merge.
  const oldRun = "27457420400"; const newRun = "27457420458";
  const runs = [
    { id: 1, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, check_suite: { id: 11111 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${oldRun}/job/1`, completed_at: "2026-06-13T04:00:00Z" },
    { id: 2, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 22222 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${newRun}/job/2`, completed_at: "2026-06-13T06:00:00Z" },
  ];
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  const resolver = (runId) => {
    if (String(runId) === newRun) return wrWith({ headSha: REVIEWED, checkSuiteId: 22222, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }] }, ["2"]);
    return wrWith({ headSha: REVIEWED, checkSuiteId: 11111, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }] }, ["1"]);
  };
  const v = verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: runs, reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(v.ok, "the freshest all-green run must supersede an older failed run: " + v.reasons.join("; "));
});

// =========================================================================
// F2 (HIGH regression): "Re-run failed jobs" keeps the SAME run_id and only
// increments run_attempt. filter=all then returns BOTH the stale attempt-1
// (conclusion=failure) AND attempt-2 (success) check-runs under one run_id. The
// old run-id grouping + all-must-succeed wrongly REJECTED this (false negative
// → human approval on every rerun-to-green). The fix restricts a run group to
// its LATEST-attempt job set (check-run id ∈ run.latestAttemptJobIds), so the
// stale failure is superseded while the genuine current success passes; an
// in-flight latest attempt stays in the set and so is never hidden.
// =========================================================================

test("WF-id F2: attempt-1 FAILURE + attempt-2 SUCCESS under ONE run_id PASSES (Re-run failed jobs → green; regression fixed)", () => {
  const sameRun = "27457420458";
  // attempt-1 job (id 100) FAILED, earlier; attempt-2 job (id 200) SUCCESS, later.
  // Both check-runs are returned by filter=all under the SAME run id.
  const a1 = { id: 100, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${sameRun}/job/100`, completed_at: "2026-06-13T05:00:00Z" };
  const a2 = { id: 200, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390099 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${sameRun}/job/200`, completed_at: "2026-06-13T06:00:00Z" };
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  // The run's LATEST attempt's job set is {200} — the stale attempt-1 failure
  // (job 100) is NOT in it and is superseded. The resolved run's check_suite_id
  // is the latest attempt's (73878390099), binding the surviving check-run.
  const resolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390099, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }] }, ["200"]);
  const v = verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: [a1, a2], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(v.ok, "a re-run-to-green (attempt-1 failure superseded by attempt-2 success) must PASS: " + v.reasons.join("; "));
});

test("WF-id F2: attempt-1 SUCCESS + attempt-2 IN_PROGRESS under ONE run_id FAILS (a newer in-flight rerun must NOT be hidden by an older success)", () => {
  const sameRun = "27457420458";
  // attempt-1 job (id 100) SUCCEEDED, earlier; the run was re-run and attempt-2
  // job (id 200) is still in_progress. The latest-attempt job set is {200}, so
  // the in-flight job is the one evaluated and the context FAILS (not hidden).
  const a1 = { id: 100, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${sameRun}/job/100`, completed_at: "2026-06-13T05:00:00Z" };
  const a2 = { id: 200, name: "truthful-attribution-gate / truthful-attribution-gate", status: "in_progress", conclusion: null, app: { slug: "github-actions" }, check_suite: { id: 73878390099 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${sameRun}/job/200`, started_at: "2026-06-13T06:00:00Z" };
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  const resolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390099, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }] }, ["200"]);
  const v = verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: [a1, a2], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok, "a newer in-flight rerun must override the older success");
  assert.ok(v.reasons.some((r) => new RegExp(NEVER_CONCLUDED_PHRASE).test(r)), v.reasons.join("; "));
  assert.equal(v.pendingOnly, true, "an in-flight rerun is re-pollable, not a reported failure");
});

test("WF-id F2: a stale attempt-1 SUCCESS is NOT a hiding place — attempt-2 FAILURE (latest) FAILS the context", () => {
  // The dual of the regression: an attacker must not be able to keep an old
  // attempt's success to mask the latest attempt's failure. Latest job set = {200}.
  const sameRun = "27457420458";
  const a1 = { id: 100, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${sameRun}/job/100`, completed_at: "2026-06-13T05:00:00Z" };
  const a2 = { id: 200, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, check_suite: { id: 73878390099 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${sameRun}/job/200`, completed_at: "2026-06-13T06:00:00Z" };
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  const resolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390099, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }] }, ["200"]);
  const v = verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: [a1, a2], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok, "the latest attempt's failure must fail the context");
  assert.ok(v.reasons.some((r) => /did not conclude success/.test(r)), v.reasons.join("; "));
});

test("WF-id F2: if the run's latest attempt no longer carries this context, FAIL CLOSED (no current pass)", () => {
  // The freshest run group's only check-run for the context is a STALE prior
  // attempt (not in the latest-attempt job set) — we cannot confirm a CURRENT
  // pass, so fail closed rather than bless the stale success.
  const sameRun = "27457420458";
  const stale = { id: 100, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${sameRun}/job/100`, completed_at: "2026-06-13T05:00:00Z" };
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  const resolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390099, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }] }, ["999" /* not job 100 */]);
  const v = verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: [stale], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /no check-run for this context in its LATEST attempt/.test(r)), v.reasons.join("; "));
});

test("WF-id F2: a PARTIAL rerun of ONLY a same-name DECOY job (genuine reusable job still FAILED) FAILS CLOSED via the run conclusion", () => {
  // codex-converge HIGH (the sharpest F2 false-positive): attempt-1 ran the
  // genuine reusable job (FAILED) AND a local same-name decoy. The attacker
  // re-runs ONLY the decoy job (run a specific JOB_ID), so the latest attempt's
  // job set is {decoy}; the genuine failure (a stale prior job id) is dropped, and
  // the decoy success would inherit the RUN-level referenced_workflows pin. The
  // run's OVERALL conclusion is NOT success (the genuine job is still failed), so
  // the run-level all-jobs-passed gate fails the context CLOSED.
  const sameRun = "1";
  const realFail = { id: 1, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, check_suite: { id: 111 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${sameRun}/job/1`, completed_at: "2026-06-13T05:00:00Z" };
  const decoyLatest = { id: 2, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 111 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${sameRun}/job/2`, completed_at: "2026-06-13T06:00:00Z" };
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  // latest attempt job set = {2} (only the decoy re-ran); but the RUN conclusion
  // reflects the still-failed genuine job -> conclusion="failure".
  const resolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 111, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }], status: "completed", conclusion: "failure" }, ["2"]);
  const v = verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: [realFail, decoyLatest], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!v.ok, "a decoy-only partial rerun must not bless the context while the genuine job is failed");
  assert.ok(v.reasons.some((r) => /did not conclude success overall/.test(r)), v.reasons.join("; "));
});

test("WF-id F2: the legitimate full re-run (run conclusion=success) still PASSES — the run-level gate does not block real green reruns", () => {
  // The legitimate counterpart of the decoy guard: attempt-2 re-ran the genuine
  // failed job to green; the run's overall conclusion is success. PASS.
  const sameRun = "1";
  const a1 = { id: 1, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, check_suite: { id: 111 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${sameRun}/job/1`, completed_at: "2026-06-13T05:00:00Z" };
  const a2 = { id: 2, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 222 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${sameRun}/job/2`, completed_at: "2026-06-13T06:00:00Z" };
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  const resolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 222, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }], status: "completed", conclusion: "success" }, ["2"]);
  const v = verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: [a1, a2], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(v.ok, "a genuine re-run-to-green run (conclusion=success) must PASS: " + v.reasons.join("; "));
});

// =========================================================================
// F4 (LOW): runTs must NOT return NaN. A candidate with a non-finite timestamp
// is an ordering ambiguity that must fail the context closed, never be silently
// dropped so an OLDER success wins (fail-open shape).
// =========================================================================

test("WF-id F4: a NEWER candidate with GARBAGE timestamps does not let an OLDER success win (fail closed)", () => {
  // old success (finite ts) + a NEWER unverifiable candidate with garbage-string
  // timestamps (-> NaN). The old code (NaN > maxTs === false) would drop the newer
  // and let the older success win — fail open. Now the context fails closed.
  const old = { id: 1, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: "https://github.com/cinatra-ai/cinatra/actions/runs/27457420458/job/1", completed_at: "2026-06-13T05:00:00Z" };
  const bad = { id: 2, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: "https://github.com/cinatra-ai/cinatra/actions/runs/99999999999/job/2", started_at: "not-a-date", completed_at: "garbage", updated_at: null, created_at: undefined };
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  const v = verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: [old, bad], reviewedHeadSha: REVIEWED, runWorkflow: wfResolverOk() });
  assert.ok(!v.ok, "a newer unorderable candidate must not be silently dropped");
  assert.ok(v.reasons.some((r) => /no usable timestamp/.test(r)), v.reasons.join("; "));
});

test("WF-id F4: a NEWER candidate with ALL timestamp fields ABSENT does not coerce to epoch-0 and let an older success win (fail closed)", () => {
  // codex-converge HIGH: `new Date(field || 0)` coerced an absent/null/empty field
  // to epoch 0 (FINITE, year 1970), so a candidate with NO timestamps would order
  // OLDER than any real run and be dropped in favour of an older success. runTs now
  // skips absent fields entirely and returns -Infinity (unorderable) -> fail closed.
  const old = { id: 1, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: "https://github.com/cinatra-ai/cinatra/actions/runs/27457420458/job/1", completed_at: "2026-06-13T05:00:00Z" };
  // a same-name candidate with NO started/completed/updated/created_at at all
  const noTs = { id: 2, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: "https://github.com/cinatra-ai/cinatra/actions/runs/99999999999/job/2" };
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  const v = verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: [old, noTs], reviewedHeadSha: REVIEWED, runWorkflow: wfResolverOk() });
  assert.ok(!v.ok, "a no-timestamp candidate must not be coerced to 1970 and dropped");
  assert.ok(v.reasons.some((r) => /no usable timestamp/.test(r)), v.reasons.join("; "));
});

test("WF-id F4: a SINGLE candidate with no timestamp is evaluated directly (no spurious fail — order is irrelevant)", () => {
  // A single candidate has nothing to order against, so a missing timestamp is
  // harmless: it is evaluated on its merits. (Real check-runs carry timestamps;
  // this guards the harmless single-candidate path so the F4 gate is not over-broad.)
  const only = { id: Number(TAG_JOB), name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 73878390023 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/27457420458/job/${TAG_JOB}` };
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  const v = verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: [only], reviewedHeadSha: REVIEWED, runWorkflow: wfResolverOk() });
  assert.ok(v.ok, v.reasons.join("; "));
});

// =========================================================================
// F1 (MEDIUM, OPTIONAL/backward-compatible): the resolver proves the CALLEE
// (pinned reusable workflow ran at the pinned commit) but not the CALLER. When a
// required context DECLARES callerPath and/or allowedEvents, verify them; when
// it declares neither, skip (must not break repos that have not adopted it).
// =========================================================================

function callerSuite(extra) {
  return { ok: true, value: { ...WF_SUITE.value, requiredContexts: [{ ...WF_SUITE.value.requiredContexts[1], ...extra }] } };
}

test("WF-id F1: a declared callerPath that MATCHES the run's caller workflow PASSES", () => {
  const suite = callerSuite({ callerPath: ".github/workflows/cinatra-gates.yml" });
  const v = verifyGateArm(gateParsed(), { suiteFile: suite, checkRuns: [wfCheckRuns()[1]], reviewedHeadSha: REVIEWED, runWorkflow: wfResolverOk() });
  assert.ok(v.ok, v.reasons.join("; "));
});

test("WF-id F1: a declared callerPath that does NOT match the run's caller workflow FAILS CLOSED", () => {
  const suite = callerSuite({ callerPath: ".github/workflows/some-other-caller.yml" });
  const v = verifyGateArm(gateParsed(), { suiteFile: suite, checkRuns: [wfCheckRuns()[1]], reviewedHeadSha: REVIEWED, runWorkflow: wfResolverOk() });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /caller workflow .* != the declared callerPath/.test(r)), v.reasons.join("; "));
});

test("WF-id F1: callerPath comparison ignores a trailing @ref on the run path (path portion matched case-sensitively)", () => {
  // GitHub may return path as "<file>@<ref>"; only the path portion is the caller
  // identity here (the CALLEE pin already binds the executed reusable commit).
  const resolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390023, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }], path: ".github/workflows/cinatra-gates.yml@refs/heads/main" }, [TAG_JOB]);
  const suite = callerSuite({ callerPath: ".github/workflows/cinatra-gates.yml" });
  const v = verifyGateArm(gateParsed(), { suiteFile: suite, checkRuns: [wfCheckRuns()[1]], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(v.ok, v.reasons.join("; "));
});

test("WF-id F1: a declared allowedEvents that INCLUDES the run event PASSES; one that EXCLUDES it FAILS CLOSED", () => {
  const okS = callerSuite({ allowedEvents: ["pull_request", "push"] });
  assert.ok(verifyGateArm(gateParsed(), { suiteFile: okS, checkRuns: [wfCheckRuns()[1]], reviewedHeadSha: REVIEWED, runWorkflow: wfResolverOk() }).ok);
  const badS = callerSuite({ allowedEvents: ["workflow_dispatch"] }); // wfResolverOk event is "pull_request"
  const v = verifyGateArm(gateParsed(), { suiteFile: badS, checkRuns: [wfCheckRuns()[1]], reviewedHeadSha: REVIEWED, runWorkflow: wfResolverOk() });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => /is not in the declared allowedEvents/.test(r)), v.reasons.join("; "));
});

test("WF-id F1: a context that declares NEITHER callerPath NOR allowedEvents is unchanged (backward compatible — caller not checked)", () => {
  // The real WF_SUITE declares no caller fields. An ARBITRARY caller path/event on
  // the resolved run must still PASS (the optional check is opt-in only).
  const resolver = (runId) => wrWith({ headSha: REVIEWED, checkSuiteId: 73878390023, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }], path: ".github/workflows/whatever-caller.yml", event: "schedule" }, [TAG_JOB]);
  const oneCtx = { ...WF_SUITE, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[1]] } };
  const v = verifyGateArm(gateParsed(), { suiteFile: oneCtx, checkRuns: [wfCheckRuns()[1]], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(v.ok, "an undeclared caller must not be checked (backward compatible): " + v.reasons.join("; "));
});

test("WF-id F1: a PRESENT-but-MALFORMED callerPath FAILS CLOSED (does not silently behave like undeclared)", () => {
  // codex-converge MEDIUM: callerPath: [] (or 0, or "") is present but not a
  // non-empty string. The engineer meant to add the check; silently skipping it
  // would disable the protection. Fail closed.
  for (const bad of [[], "", 0, {}, true]) {
    const suite = callerSuite({ callerPath: bad });
    const v = verifyGateArm(gateParsed(), { suiteFile: suite, checkRuns: [wfCheckRuns()[1]], reviewedHeadSha: REVIEWED, runWorkflow: wfResolverOk() });
    assert.ok(!v.ok, `expected fail-closed for callerPath=${JSON.stringify(bad)}`);
    assert.ok(v.reasons.some((r) => /malformed 'callerPath'/.test(r)), v.reasons.join("; "));
  }
});

test("WF-id F1: a PRESENT-but-MALFORMED allowedEvents FAILS CLOSED (string/empty/non-string-members do not disable the check)", () => {
  // codex-converge MEDIUM: allowedEvents: "pull_request" (a string, not an array)
  // would otherwise behave like undeclared and let ANY event pass. Fail closed.
  for (const bad of ["pull_request", [], [123], ["push", ""], {}]) {
    const suite = callerSuite({ allowedEvents: bad });
    const v = verifyGateArm(gateParsed(), { suiteFile: suite, checkRuns: [wfCheckRuns()[1]], reviewedHeadSha: REVIEWED, runWorkflow: wfResolverOk() });
    assert.ok(!v.ok, `expected fail-closed for allowedEvents=${JSON.stringify(bad)}`);
    assert.ok(v.reasons.some((r) => /malformed 'allowedEvents'/.test(r)), v.reasons.join("; "));
  }
});

test("makeRunWorkflowResolver: surfaces the expanded resolver shape (latestAttemptJobIds + caller fields) and memoizes", () => {
  let calls = 0;
  const client = { workflowRun: (runId) => { calls++; return { headSha: REVIEWED, checkSuiteId: 7, referencedWorkflows: [], runAttempt: 2, path: ".github/workflows/cinatra-gates.yml", event: "pull_request", workflowId: 42, latestAttemptJobIds: new Set(["55"]) }; } };
  const resolve = makeRunWorkflowResolver(client);
  const wr = resolve("123");
  assert.ok(wr.latestAttemptJobIds instanceof Set && wr.latestAttemptJobIds.has("55"));
  assert.equal(wr.runAttempt, 2);
  assert.equal(wr.path, ".github/workflows/cinatra-gates.yml");
  assert.equal(wr.event, "pull_request");
  resolve("123");
  assert.equal(calls, 1, "memoized by runId");
});

test("makeGhClient.checkRunsFor uses filter=all (server must not pre-filter to latest, codex-converge round 2 HIGH)", () => {
  // A stub gh that records the endpoint it was asked for. The client must request
  // `?filter=all` so a newer queued/in-progress rerun is not hidden by the API's
  // default `filter=latest` before the gate's own freshness logic runs.
  const seen = [];
  // Re-bind the module's execFileSync is not possible here, so assert via the
  // public client by intercepting through a fake `gh` is overkill; instead verify
  // the endpoint string the client builds is exercised by checking the README of
  // behavior: we reconstruct the expectation by string match on the source.
  const src = fs.readFileSync(GATE, "utf8");
  assert.match(src, /commits\/\$\{sha\}\/check-runs\?filter=all/, "checkRunsFor must request ?filter=all");
  void seen;
});

test("combinePaginatedSlurp: concatenates multi-page ARRAY endpoints (gh --paginate --slurp)", () => {
  // --slurp emits ONE JSON doc: a top-level array of per-page bodies. For an
  // array endpoint (e.g. /reviews, /pulls/{n}/commits) each page is itself an
  // array; the pages concatenate in order.
  const out = JSON.stringify([[{ id: 1 }, { id: 2 }], [{ id: 3 }]]);
  assert.deepEqual(combinePaginatedSlurp(out, { shape: "array" }), [{ id: 1 }, { id: 2 }, { id: 3 }]);
  // Single page (slurp still wraps): [[...]] -> [...].
  assert.deepEqual(combinePaginatedSlurp(JSON.stringify([[{ id: 9 }]]), { shape: "array" }), [{ id: 9 }]);
  // Empty first/only page -> [].
  assert.deepEqual(combinePaginatedSlurp(JSON.stringify([[]]), { shape: "array" }), []);
  // A non-array page is a MALFORMED response -> FAIL CLOSED (throw), never a
  // silent empty result (codex-converge: silent-skip would fail OPEN).
  assert.throws(
    () => combinePaginatedSlurp(JSON.stringify([{ not: "an array" }]), { shape: "array" }),
    /not an array/,
  );
});

test("combinePaginatedSlurp: merges the arrayField across pages (object endpoints like /check-runs)", () => {
  const out = JSON.stringify([
    { total_count: 3, check_runs: [{ name: "a" }, { name: "b" }] },
    { total_count: 3, check_runs: [{ name: "c" }] },
  ]);
  assert.deepEqual(
    combinePaginatedSlurp(out, { arrayField: "check_runs" }),
    [{ name: "a" }, { name: "b" }, { name: "c" }],
  );
  // A page missing/!array on the field is a MALFORMED response -> FAIL CLOSED
  // (throw), never silently treated as "no items" (codex-converge: fail-open).
  assert.throws(
    () => combinePaginatedSlurp(JSON.stringify([{ check_runs: [{ name: "x" }] }, {}]), { arrayField: "check_runs" }),
    /missing array field/,
  );
});

test("combinePaginatedSlurp: the >1-page shape that BROKE the old newline-split now parses (anti-fabrication fetch regression)", () => {
  // Reproduce the OLD failure input: gh's raw --paginate output concatenates page
  // bodies with NO separator ("}{"), which split(/\n(?=\{)/) could not divide, so
  // JSON.parse of the whole blob threw "Unexpected non-whitespace character after
  // JSON at position N" — caught upstream as "GitHub API unavailable" and failed
  // the high-risk approval check CLOSED (blocking owner-approved merges).
  const rawConcatNoSeparator =
    JSON.stringify({ check_runs: [{ n: 1 }] }) + JSON.stringify({ check_runs: [{ n: 2 }] });
  assert.throws(
    () => JSON.parse(rawConcatNoSeparator),
    /after JSON/,
    "old approach: JSON.parse of gh's separator-less page concatenation throws",
  );
  // The NEW path consumes gh's --slurp document (a single valid array of pages).
  const slurped = JSON.stringify([{ check_runs: [{ n: 1 }] }, { check_runs: [{ n: 2 }] }]);
  assert.deepEqual(combinePaginatedSlurp(slurped, { arrayField: "check_runs" }), [{ n: 1 }, { n: 2 }]);
});

test("makeGhClient.workflowRun fetches the run AND its latest-attempt jobs (PAGINATED), fail-closed shape", () => {
  // The resolver must read the run object AND the run's latest-attempt jobs
  // (GET /actions/runs/{id}/jobs, default filter=latest), paginated so a failed
  // current job on a later page can never be silently omitted (codex HIGH). Verify
  // via source string match (the client's network goes through execFileSync gh).
  const src = fs.readFileSync(GATE, "utf8");
  assert.match(src, /actions\/runs\/\$\{encodeURIComponent\(runId\)\}\/jobs`, \{ arrayField: "jobs" \}/, "workflowRun must paginate /jobs via arrayField");
  assert.match(src, /latestAttemptJobIds/, "workflowRun must expose latestAttemptJobIds");
  // a jobs-fetch failure (or non-array) returns null so the caller fails closed
  assert.match(src, /if \(!Array\.isArray\(jobs\)\) return null;/, "non-array jobs -> null (fail closed)");
});

test("makeRunWorkflowResolver: memoizes by runId and caches a null (fetch failure) without retrying", () => {
  let calls = 0;
  const client = { workflowRun: (runId) => { calls++; return String(runId) === "1" ? { headSha: REVIEWED, checkSuiteId: 5, referencedWorkflows: [] } : null; } };
  const resolve = makeRunWorkflowResolver(client);
  assert.equal(resolve("1").checkSuiteId, 5);
  assert.equal(resolve("1").checkSuiteId, 5); // cached, no second call
  assert.equal(resolve("2"), null);
  assert.equal(resolve("2"), null); // cached null, no retry
  assert.equal(calls, 2, "each distinct runId fetched exactly once");
});

test("makeRunWorkflowResolver: a throwing client is swallowed to null (fail closed) and cached", () => {
  let calls = 0;
  const client = { workflowRun: () => { calls++; throw new Error("boom"); } };
  const resolve = makeRunWorkflowResolver(client);
  assert.equal(resolve("9"), null);
  assert.equal(resolve("9"), null);
  assert.equal(calls, 1);
});

test("makeRunWorkflowResolver: returns null when no client / no workflowRun method (API unbound)", () => {
  assert.equal(makeRunWorkflowResolver(null), null);
  assert.equal(makeRunWorkflowResolver({}), null);
});

test("WF-id end-to-end: analyzePostMerge with a gate-arm record + resolving workflow contexts is finding-free", () => {
  const message = [
    "chore: loop change", "",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "Gate-suite: cinatra-core@2026.06",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
  ].join("\n");
  const r = analyzePostMerge({
    message, changedFiles: ["src/x.ts"], defaults: DEFAULTS_OK, repoSuite: WF_SUITE,
    apiBound: true, treeMatch: true,
    reviews: [], prAuthorLogin: "cinatra-agent-bot", reviewedHeadSha: REVIEWED, permissionByLogin: {},
    suiteFile: WF_SUITE, checkRuns: wfCheckRuns(), runWorkflow: wfResolverOk(),
  });
  assert.ok(!r.findings.some((f) => f.code === "gate-suite-fabricated"), JSON.stringify(r.findings));
});

test("WF-id end-to-end: analyzePostMerge gate-arm record where a context references a wrong SHA is fabricated", () => {
  const message = [
    "chore: loop change", "",
    "Assisted-by: Claude Code (claude-opus-4-8)",
    "Gate-suite: cinatra-core@2026.06",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
  ].join("\n");
  const r = analyzePostMerge({
    message, changedFiles: ["src/x.ts"], defaults: DEFAULTS_OK, repoSuite: WF_SUITE,
    apiBound: true, treeMatch: true,
    reviews: [], prAuthorLogin: "cinatra-agent-bot", reviewedHeadSha: REVIEWED, permissionByLogin: {},
    suiteFile: WF_SUITE, checkRuns: wfCheckRuns(), runWorkflow: wfResolverOk({ tagSha: "0".repeat(40) }),
  });
  assert.ok(r.findings.some((f) => f.code === "gate-suite-fabricated"), JSON.stringify(r.findings));
});

// =========================================================================
// §5 — content/diff binding (engineering#483 keystone). Rebinds approval
// staleness from tree-exact to the reviewed CHANGE's content fingerprint.
// Injected/pure tests for the wiring; real-git tests for the fingerprint
// contract (incl. the #919 batch-history case, the git patch-id whitespace
// hole, and binary / rename / filemode coverage). The mandatory post-merge
// verify on the real merged SHA remains the backstop (asserted at the epic
// level, not here) — content binding is intentionally weaker than tree binding.
// =========================================================================

// ---- verifyReviewedLine: the injected staleness resolver -----------------

test("§5 content-bind: approved sha != head but contentBinds=>true is NOT stale (rebase/update-branch survives)", () => {
  const reviews = [{ id: 7000015, user: { login: "groganz" }, state: "APPROVED", commit_id: OLD, submitted_at: "2026-06-12T10:00:00Z" }];
  const v = verifyReviewedLine({ login: "groganz", tier: "maintainer" }, { reviews, permission: "admin", prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD, contentBinds: () => true });
  assert.equal(v.ok, true, JSON.stringify(v.reasons));
  assert.ok(!v.reasons.some((r) => /STALE/.test(r)));
});

test("§5 content-bind: contentBinds=>false is STALE (materially changed diff)", () => {
  const reviews = [{ id: 7000016, user: { login: "groganz" }, state: "APPROVED", commit_id: OLD, submitted_at: "2026-06-12T10:00:00Z" }];
  const v = verifyReviewedLine({ login: "groganz", tier: "maintainer" }, { reviews, permission: "admin", prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD, contentBinds: () => false });
  assert.equal(v.ok, false);
  assert.ok(v.reasons.some((r) => /STALE/.test(r) && !/content unverifiable/.test(r)));
});

test("§5 content-bind: contentBinds=>undefined is STALE + flagged content unverifiable (fail closed)", () => {
  const reviews = [{ id: 7000017, user: { login: "groganz" }, state: "APPROVED", commit_id: OLD, submitted_at: "2026-06-12T10:00:00Z" }];
  const v = verifyReviewedLine({ login: "groganz", tier: "maintainer" }, { reviews, permission: "admin", prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD, contentBinds: () => undefined });
  assert.equal(v.ok, false);
  assert.ok(v.reasons.some((r) => /STALE/.test(r) && /content unverifiable/.test(r)));
});

test("§5 content-bind: NO resolver + differing sha => STALE (exact-sha back-compat preserved)", () => {
  const reviews = [{ id: 7000018, user: { login: "groganz" }, state: "APPROVED", commit_id: OLD, submitted_at: "2026-06-12T10:00:00Z" }];
  const v = verifyReviewedLine({ login: "groganz", tier: "maintainer" }, { reviews, permission: "admin", prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD });
  assert.equal(v.ok, false);
  assert.ok(v.reasons.some((r) => /STALE/.test(r)));
});

test("§5 content-bind: exact sha match => not stale, resolver NEVER consulted (fast path)", () => {
  const reviews = [{ id: 7000019, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "2026-06-12T10:00:00Z" }];
  const v = verifyReviewedLine({ login: "groganz", tier: "maintainer" }, { reviews, permission: "admin", prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD, contentBinds: () => { throw new Error("resolver must not be called on the exact-sha fast path"); } });
  assert.equal(v.ok, true, JSON.stringify(v.reasons));
});

// ---- resolveContentMatch: the post-merge content bridge ------------------

test("§5 resolveContentMatch: equal fingerprints => true", () => {
  assert.equal(resolveContentMatch({ commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, firstParent: () => "base-m", mergeBase: () => "base-h", fingerprint: () => "FP" }), true);
});

test("§5 resolveContentMatch: differing fingerprints => false", () => {
  assert.equal(resolveContentMatch({ commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, firstParent: () => "base-m", mergeBase: () => "base-h", fingerprint: (b) => (b === "base-m" ? "FP-M" : "FP-H") }), false);
});

test("§5 resolveContentMatch: either fingerprint null => undefined (fail closed)", () => {
  assert.equal(resolveContentMatch({ commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, firstParent: () => "base-m", mergeBase: () => "base-h", fingerprint: (b) => (b === "base-m" ? "FP" : null) }), undefined);
});

test("§5 resolveContentMatch: firstParent unresolvable (fork/shallow) => undefined", () => {
  assert.equal(resolveContentMatch({ commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, firstParent: () => null, mergeBase: () => "base-h", fingerprint: () => "FP" }), undefined);
});

test("§5 resolveContentMatch: merge-base unresolvable => undefined", () => {
  assert.equal(resolveContentMatch({ commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, firstParent: () => "base-m", mergeBase: () => null, fingerprint: () => "FP" }), undefined);
});

test("§5 resolveContentMatch: no reviewed head => undefined", () => {
  assert.equal(resolveContentMatch({ commit: SHA_MERGED, reviewedHeadSha: null }), undefined);
});

// ---- makeContentBinds: the staleness resolver factory --------------------

test("§5 makeContentBinds: no anchor => null (caller falls back to exact-sha)", () => {
  assert.equal(makeContentBinds({ anchor: null }), null);
});

test("§5 makeContentBinds: exact approved==reviewed => true without touching git", () => {
  const binds = makeContentBinds({ anchor: "origin/main", mergeBase: () => { throw new Error("no git on exact match"); }, fingerprint: () => { throw new Error("no git"); } });
  assert.equal(binds("s".repeat(40), "s".repeat(40)), true);
});

test("§5 makeContentBinds: equal fingerprints => true; per-side differ => false; null => undefined", () => {
  assert.equal(makeContentBinds({ anchor: "origin/main", mergeBase: (a, b) => `mb-${b}`, fingerprint: () => "SAME" })(OLD, HEAD), true);
  assert.equal(makeContentBinds({ anchor: "origin/main", mergeBase: (a, b) => `mb-${b}`, fingerprint: (base) => base })(OLD, HEAD), false);
  assert.equal(makeContentBinds({ anchor: "origin/main", mergeBase: () => null, fingerprint: () => "X" })(OLD, HEAD), undefined);
});

// ---- analyzePostMerge: tree fast-path + content fallback -----------------

function cbPostCtx(extra) {
  return {
    message: ["feat: button", "", "Assisted-by: Claude Code (claude-opus-4-8)", "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)"].join("\n"),
    changedFiles: ["src/Button.tsx"], defaults: DEFAULTS_OK, repoSuite: null,
    reviews: [{ id: 7000020, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "2026-06-12T10:00:00Z" }],
    prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD, permissionByLogin: { groganz: "admin" }, apiBound: true,
    ...extra,
  };
}

test("§5 analyzePostMerge: treeMatch=true wins even if contentMatch=false (byte-identical tree is the strongest proof)", () => {
  assert.deepEqual(analyzePostMerge(cbPostCtx({ treeMatch: true, contentMatch: false })).findings, []);
});

test("§5 analyzePostMerge: treeMatch=false but contentMatch=true => PASS (mechanical rebase; the keystone relaxation)", () => {
  assert.deepEqual(analyzePostMerge(cbPostCtx({ treeMatch: false, contentMatch: true })).findings, []);
});

test("§5 analyzePostMerge: tree UNVERIFIABLE (fork head) but contentMatch=true => PASS (fixes the ci#55/#844 fork case)", () => {
  assert.deepEqual(analyzePostMerge(cbPostCtx({ treeMatch: undefined, contentMatch: true })).findings, []);
});

test("§5 analyzePostMerge: contentMatch=false => content-mismatch, not tree-mismatch", () => {
  const r = analyzePostMerge(cbPostCtx({ treeMatch: false, contentMatch: false }));
  assert.ok(r.findings.some((f) => f.code === "content-mismatch"), JSON.stringify(r.findings));
  assert.ok(!r.findings.some((f) => f.code === "tree-mismatch"));
});

test("§5 analyzePostMerge: contentMatch=false with tree UNVERIFIABLE => content-mismatch (affirmative, stronger than unverifiable)", () => {
  assert.ok(analyzePostMerge(cbPostCtx({ treeMatch: undefined, contentMatch: false })).findings.some((f) => f.code === "content-mismatch"));
});

test("§5 analyzePostMerge: tree-mismatch PRESERVED when content is undefined (no weaker than today)", () => {
  assert.ok(analyzePostMerge(cbPostCtx({ treeMatch: false, contentMatch: undefined })).findings.some((f) => f.code === "tree-mismatch"));
});

test("§5 analyzePostMerge: tree-unverifiable PRESERVED when BOTH tree and content undefined + arm (fail closed)", () => {
  assert.ok(analyzePostMerge(cbPostCtx({ treeMatch: undefined, contentMatch: undefined })).findings.some((f) => f.code === "tree-unverifiable"));
});

test("§5 analyzePostMerge: content binding does NOT bypass the high-risk maintainer arm", () => {
  const message = ["ci: change workflow", "", "Assisted-by: Claude Code (claude-opus-4-8)", "Gate-suite: cinatra-core@2026.06", "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)"].join("\n");
  const checkRuns = SUITE_FILE.value.requiredContexts.map((c) => ({ name: c.context, status: "completed", conclusion: "success" }));
  const r = analyzePostMerge({
    message, changedFiles: [".github/workflows/ci.yml"], defaults: DEFAULTS_OK, repoSuite: SUITE_FILE,
    reviews: [], prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD, permissionByLogin: {},
    suiteFile: SUITE_FILE, checkRuns, treeMatch: false, contentMatch: true, apiBound: true,
  });
  assert.ok(r.findings.some((f) => f.code === "high-risk-without-maintainer"), JSON.stringify(r.findings));
});

// ---- contentFingerprint: real git (the fingerprint contract) -------------

function cbCommit(g, msg) { g("add", "-A"); g("commit", "-q", "-m", msg); return g("rev-parse", "HEAD").stdout.trim(); }
const cbLines = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

test("§5 contentFingerprint: #919 — the same change replayed on a moved base (main edits the SAME file OUTSIDE the hunk) is STABLE", () => {
  const { dir, g } = tmpRepo();
  const base = cbLines(20);
  fs.writeFileSync(path.join(dir, "f.txt"), base);
  const baseX = cbCommit(g, "base");
  fs.writeFileSync(path.join(dir, "f.txt"), base.replace("line 10\n", "line 10 CHANGED\n"));
  const reviewedHead = cbCommit(g, "pr on X");
  const fpReviewed = contentFingerprint(baseX, reviewedHead, dir);
  g("checkout", "-q", baseX);
  fs.writeFileSync(path.join(dir, "f.txt"), base.replace("line 2\n", "line 2 mainmoved\n"));
  fs.writeFileSync(path.join(dir, "h.txt"), "unrelated\n");
  const baseY = cbCommit(g, "main move");
  fs.writeFileSync(path.join(dir, "f.txt"), base.replace("line 2\n", "line 2 mainmoved\n").replace("line 10\n", "line 10 CHANGED\n"));
  const landed = cbCommit(g, "landed");
  const fpLanded = contentFingerprint(baseY, landed, dir);
  assert.ok(fpReviewed && fpLanded);
  assert.equal(fpLanded, fpReviewed, "approval must survive a benign same-file outside-hunk base move (#919)");
  assert.notEqual(g("rev-parse", `${reviewedHead}:f.txt`).stdout.trim(), g("rev-parse", `${landed}:f.txt`).stdout.trim(),
    "post-image text blob differs — a newsha-in-S design (v1) would have false-invalidated");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 contentFingerprint: a materially changed +/- line yields a DIFFERENT fingerprint (fabrication-resistant)", () => {
  const { dir, g } = tmpRepo();
  const base = cbLines(20);
  fs.writeFileSync(path.join(dir, "f.txt"), base);
  const b = cbCommit(g, "base");
  fs.writeFileSync(path.join(dir, "f.txt"), base.replace("line 10\n", "line 10 CHANGED\n"));
  const a1 = cbCommit(g, "reviewed");
  const fpA = contentFingerprint(b, a1, dir);
  g("checkout", "-q", b);
  fs.writeFileSync(path.join(dir, "f.txt"), base.replace("line 10\n", "line 10 DIFFERENT\n"));
  const a2 = cbCommit(g, "changed");
  assert.notEqual(fpA, contentFingerprint(b, a2, dir));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 contentFingerprint: whitespace-only-different removed line => DIFFERENT fingerprint (closes the git patch-id whitespace hole)", () => {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "w.txt"), "a\n  spacey\nb\n");
  const b1 = cbCommit(g, "sp base");
  fs.writeFileSync(path.join(dir, "w.txt"), "a\nx\nb\n");
  const fpSpace = contentFingerprint(b1, cbCommit(g, "sp head"), dir);
  g("checkout", "-q", "-b", "tabbr", b1);
  fs.writeFileSync(path.join(dir, "w.txt"), "a\n\tspacey\nb\n");
  const b2 = cbCommit(g, "tab base");
  fs.writeFileSync(path.join(dir, "w.txt"), "a\nx\nb\n");
  const fpTab = contentFingerprint(b2, cbCommit(g, "tab head"), dir);
  assert.ok(fpSpace && fpTab);
  assert.notEqual(fpSpace, fpTab, "a 2-space vs a tab removed line must not collide (git patch-id --stable does)");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 contentFingerprint: a filemode-only change (exec bit) is bound and non-empty", () => {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "s.sh"), "#!/bin/sh\necho hi\n");
  const b = cbCommit(g, "base");
  fs.chmodSync(path.join(dir, "s.sh"), 0o755);
  const h = cbCommit(g, "chmod");
  const fp = contentFingerprint(b, h, dir);
  assert.ok(fp && fp !== "empty", `a pure mode change must be a non-empty bound fingerprint (got ${fp})`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 contentFingerprint: a pure rename is bound (status R + dest path) and non-empty", () => {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "r.txt"), "long enough content to be detected as a rename\nsecond line also present\n");
  const b = cbCommit(g, "base");
  g("mv", "r.txt", "r2.txt");
  const fp = contentFingerprint(b, cbCommit(g, "rename"), dir);
  assert.ok(fp && fp !== "empty");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 contentFingerprint: different BINARY post-images at the same path do NOT collide (newsha in S binds what T is blind to)", () => {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "b.bin"), Buffer.from([0, 1, 2, 255, 254, 3, 4]));
  const b = cbCommit(g, "base");
  fs.writeFileSync(path.join(dir, "b.bin"), Buffer.from([0, 1, 2, 255, 254, 3, 4, 42, 43]));
  const h1 = cbCommit(g, "bin change 1");
  const fp1 = contentFingerprint(b, h1, dir);
  g("checkout", "-q", b);
  fs.writeFileSync(path.join(dir, "b.bin"), Buffer.from([0, 1, 2, 255, 254, 3, 4, 99]));
  const fp2 = contentFingerprint(b, cbCommit(g, "bin change 2"), dir);
  assert.ok(fp1 && fp2);
  assert.notEqual(fp1, fp2, "T shows only 'Binary files differ' for both — only the S newsha distinguishes them");
  assert.ok(binaryPathsOf(b, h1, dir).has("b.bin"), "binaryPathsOf must detect the binary destination path");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 contentFingerprint: empty diff => 'empty' sentinel; unresolvable ref => null (fail closed)", () => {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "a.txt"), "x\n");
  const c = cbCommit(g, "base");
  assert.equal(contentFingerprint(c, c, dir), "empty");
  assert.equal(contentFingerprint("dead".repeat(10), c, dir), null);
  assert.equal(contentFingerprint(c, "dead".repeat(10), dir), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 contentFingerprint: two DIFFERENT deleted binary blobs at one path do NOT collide (delete binds pre-image oldsha)", () => {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "keep.txt"), "x\n");
  fs.writeFileSync(path.join(dir, "b.bin"), Buffer.from([0, 1, 2, 255, 7]));
  const baseV1 = cbCommit(g, "base v1");
  fs.rmSync(path.join(dir, "b.bin"));
  const fpDelV1 = contentFingerprint(baseV1, cbCommit(g, "delete v1"), dir);
  // a base where the same path holds a DIFFERENT binary blob, then deleted
  g("checkout", "-q", "-b", "alt", baseV1);
  fs.writeFileSync(path.join(dir, "b.bin"), Buffer.from([9, 9, 9, 254, 8, 8]));
  const baseV2 = cbCommit(g, "base v2");
  fs.rmSync(path.join(dir, "b.bin"));
  const fpDelV2 = contentFingerprint(baseV2, cbCommit(g, "delete v2"), dir);
  assert.ok(fpDelV1 && fpDelV2);
  assert.notEqual(fpDelV1, fpDelV2, "deleting different binary blobs at one path must not bind to the same approval");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 binaryPathsOf: normal detection returns a Set; a git error returns null (fail closed)", () => {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "b.bin"), Buffer.from([0, 1, 2, 255]));
  const b = cbCommit(g, "base");
  fs.writeFileSync(path.join(dir, "b.bin"), Buffer.from([0, 1, 2, 255, 3]));
  const h = cbCommit(g, "change");
  assert.ok(binaryPathsOf(b, h, dir) instanceof Set);
  assert.equal(binaryPathsOf("dead".repeat(10), h, dir), null, "a git error must fail closed to null, never an empty Set");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 firstParentOf / mergeBaseOf: resolve real refs; return null on bad input", () => {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "a.txt"), "1\n");
  const c1 = cbCommit(g, "c1");
  fs.writeFileSync(path.join(dir, "a.txt"), "2\n");
  const c2 = cbCommit(g, "c2");
  assert.equal(firstParentOf(c2, dir), c1);
  assert.equal(firstParentOf(c1, dir), null, "root commit has no first parent");
  assert.equal(mergeBaseOf(c1, c2, dir), c1);
  assert.equal(mergeBaseOf("dead".repeat(10), c2, dir), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 resolveContentMatch + makeContentBinds (real git): reviewed head vs squash landed on a moved base binds; a materially different landing does not", () => {
  const { dir, g } = tmpRepo();
  const base = cbLines(12);
  fs.writeFileSync(path.join(dir, "f.txt"), base);
  const main0 = cbCommit(g, "main0");
  g("checkout", "-q", "-b", "pr", main0);
  fs.writeFileSync(path.join(dir, "f.txt"), base.replace("line 6\n", "line 6 EDIT\n"));
  const reviewedHead = cbCommit(g, "pr edit");
  g("checkout", "-q", "main");
  fs.writeFileSync(path.join(dir, "f.txt"), base.replace("line 1\n", "line 1 MAIN\n"));
  const main1 = cbCommit(g, "main1");
  fs.writeFileSync(path.join(dir, "f.txt"), base.replace("line 1\n", "line 1 MAIN\n").replace("line 6\n", "line 6 EDIT\n"));
  const landed = cbCommit(g, "squash land");
  assert.equal(resolveContentMatch({ commit: landed, reviewedHeadSha: reviewedHead, cwd: dir }), true,
    "the content bridge must bind the reviewed change to the landed squash across the base move");
  assert.equal(makeContentBinds({ anchor: firstParentOf(landed, dir), cwd: dir })(reviewedHead, landed), true);
  g("checkout", "-q", main1);
  fs.writeFileSync(path.join(dir, "f.txt"), base.replace("line 1\n", "line 1 MAIN\n").replace("line 6\n", "line 6 TOTALLY DIFFERENT\n"));
  const landedBad = cbCommit(g, "bad land");
  assert.equal(resolveContentMatch({ commit: landedBad, reviewedHeadSha: reviewedHead, cwd: dir }), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- the content bridge reads a change above 1 MiB ---------------------------
// A child-process read without its own output limit stops at 1 MiB, so a
// larger change used to leave the fingerprint uncomputed and the post-merge arm
// fell to `tree-mismatch` for a change it never compared. The fixtures are
// generated here: one text file whose added lines make the -U0 diff larger than
// 1 MiB, reviewed on a branch and landed on a main that is one disjoint commit
// ahead of the branch's base.

const LC_MIB = 1024 * 1024;
const lcText = () => Array.from({ length: 30000 }, (_, i) => `added line ${i + 1} of a change above one mebibyte`).join("\n") + "\n";
const lcDiffBytes = (dir, a, b) => spawnSync("git", ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--diff-algorithm=histogram", "--find-renames", "-U0", a, b, "--"],
  { cwd: dir, maxBuffer: 64 * LC_MIB }).stdout.length;

function lcRepo({ files }) {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "README.txt"), "base\n");
  const main0 = cbCommit(g, "main0");
  g("checkout", "-q", "-b", "pr", main0);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  const reviewedHead = cbCommit(g, "pr: the change");
  g("checkout", "-q", "main");
  fs.writeFileSync(path.join(dir, "other.test.txt"), "one disjoint commit on main\n");
  const main1 = cbCommit(g, "main1: one disjoint commit");
  // GitHub's squash of the reviewed change onto main1, with a given content.
  const land = (landedFiles, message = "squash land") => {
    g("checkout", "-q", "-B", "landing", main1);
    for (const [name, content] of Object.entries(landedFiles)) fs.writeFileSync(path.join(dir, name), content);
    return cbCommit(g, message);
  };
  return { dir, g, main0, reviewedHead, main1, land };
}

test("§5 large change: a diff above 1 MiB that landed one disjoint commit behind its reviewed head binds; no finding", () => {
  const { dir, main0, reviewedHead, main1, land } = lcRepo({ files: { "large.txt": lcText() } });
  const landed = land({ "large.txt": lcText() });
  const treeMatch = treeOf(landed, dir) === treeOf(reviewedHead, dir);
  const contentMatch = resolveContentMatch({ commit: landed, reviewedHeadSha: reviewedHead, cwd: dir });
  assert.deepEqual(analyzePostMerge(cbPostCtx({ treeMatch, contentMatch })).findings, [],
    "the landed change IS the reviewed change; the trees differ only by main's disjoint commit");
  assert.equal(contentMatch, true, "the content bridge must read a diff above 1 MiB and bind");
  assert.equal(treeMatch, false, "the landing is behind its head, so the trees differ");
  assert.ok(lcDiffBytes(dir, main0, reviewedHead) > LC_MIB, "the reviewed diff must be above 1 MiB");
  assert.ok(lcDiffBytes(dir, main1, landed) > LC_MIB, "the landed diff must be above 1 MiB");
  assert.equal(makeContentBinds({ anchor: firstParentOf(landed, dir), cwd: dir })(reviewedHead, landed), true,
    "the staleness resolver reads the same large change");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 large change: the same landing with ONE line of the landed change different => content-mismatch", () => {
  const { dir, reviewedHead, land } = lcRepo({ files: { "large.txt": lcText() } });
  const landedBad = land({ "large.txt": lcText().replace("added line 15000 of", "added line 15000 CHANGED of") });
  const treeMatch = treeOf(landedBad, dir) === treeOf(reviewedHead, dir);
  const contentMatch = resolveContentMatch({ commit: landedBad, reviewedHeadSha: reviewedHead, cwd: dir });
  const r = analyzePostMerge(cbPostCtx({ treeMatch, contentMatch }));
  assert.ok(r.findings.some((f) => f.code === "content-mismatch" && f.severity === "error"), JSON.stringify(r.findings));
  assert.ok(!r.findings.some((f) => f.code === "tree-mismatch"), JSON.stringify(r.findings));
  assert.equal(contentMatch, false, "one line nobody reviewed changes the fingerprint of a large change too");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 large change: a read above the limit => content-unverifiable naming the limit (an error), NOT tree-mismatch", () => {
  // A small change and a small injected limit stand in for a change above the
  // real limit; the answer of the bridge itself stays undefined, as before.
  const { dir, reviewedHead, land } = lcRepo({ files: { "f.txt": cbLines(1000) } });
  const landed = land({ "f.txt": cbLines(1000) });
  let reported = null;
  const contentMatch = resolveContentMatch({ commit: landed, reviewedHeadSha: reviewedHead, cwd: dir, maxBuffer: 4096, onReadLimit: (n) => { reported = n; } });
  const r = analyzePostMerge(cbPostCtx({ treeMatch: false, contentMatch, contentReadLimit: reported }));
  const f = r.findings.find((x) => x.code === "content-unverifiable");
  assert.ok(f, JSON.stringify(r.findings));
  assert.equal(f.severity, "error");
  assert.match(f.message, /read limit of 4096 bytes/);
  assert.ok(!r.findings.some((x) => x.code === "tree-mismatch"), JSON.stringify(r.findings));
  assert.equal(contentMatch, undefined, "the bridge's own answer is unchanged: undecided");
  assert.equal(reported, 4096);
  // The same change under the default limit binds; the limit alone decided above.
  assert.equal(resolveContentMatch({ commit: landed, reviewedHeadSha: reviewedHead, cwd: dir }), true);
  // The real limit is named in MiB as well.
  const real = analyzePostMerge(cbPostCtx({ treeMatch: false, contentMatch: undefined, contentReadLimit: 64 * LC_MIB }));
  assert.ok(real.findings.some((x) => x.code === "content-unverifiable" && /67108864 bytes \(64 MiB\)/.test(x.message)), JSON.stringify(real.findings));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 large change: a binary file above 1 MiB binds when it landed behind its head; a different binary of that size does not", () => {
  const blob = (seed) => { const b = Buffer.alloc(LC_MIB + LC_MIB / 2); for (let i = 0; i < b.length; i += 1) b[i] = (i * 31 + seed) & 0xff; return b; };
  const { dir, reviewedHead, land } = lcRepo({ files: { "large.bin": blob(7), "notes.txt": "a small text change\n" } });
  const landed = land({ "large.bin": blob(7), "notes.txt": "a small text change\n" });
  assert.ok(binaryPathsOf(firstParentOf(landed, dir), landed, dir).has("large.bin"), "the numstat read must see the binary path");
  assert.equal(resolveContentMatch({ commit: landed, reviewedHeadSha: reviewedHead, cwd: dir }), true);
  const landedBad = land({ "large.bin": blob(8), "notes.txt": "a small text change\n" });
  assert.equal(resolveContentMatch({ commit: landedBad, reviewedHeadSha: reviewedHead, cwd: dir }), false,
    "a different binary post-image is bound through its blob sha, whatever its size");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 contentFingerprint / binaryPathsOf: a read above an injected limit returns null and reports the limit; any other failure reports nothing", () => {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "f.txt"), cbLines(10));
  const b = cbCommit(g, "base");
  fs.writeFileSync(path.join(dir, "f.txt"), cbLines(200));
  const h = cbCommit(g, "change");
  const calls = [];
  assert.equal(contentFingerprint(b, h, dir, { maxBuffer: 64, onReadLimit: (n) => calls.push(n) }), null);
  assert.deepEqual(calls, [64], "the -U0 read passed the limit");
  const numstatCalls = [];
  assert.equal(binaryPathsOf(b, h, dir, { maxBuffer: 4, onReadLimit: (n) => numstatCalls.push(n) }), null,
    "a numstat read above the limit fails closed to null, never an empty Set");
  assert.deepEqual(numstatCalls, [4]);
  const none = [];
  assert.equal(contentFingerprint("dead".repeat(10), h, dir, { maxBuffer: 64, onReadLimit: (n) => none.push(n) }), null);
  assert.equal(contentFingerprint(b, "dead".repeat(10), dir, { onReadLimit: (n) => none.push(n) }), null);
  assert.equal(binaryPathsOf("dead".repeat(10), h, dir, { onReadLimit: (n) => none.push(n) }), null);
  assert.deepEqual(none, [], "an unresolvable ref is not a size failure");
  assert.ok(contentFingerprint(b, h, dir), "under the default limit the same change has a fingerprint");
  assert.ok(binaryPathsOf(b, h, dir) instanceof Set);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 resolveContentMatch: the limit is reported only when every side that failed failed on it alone", () => {
  const sized = (sides) => (base, head, cwd, opts = {}) => {
    const side = base === "base-m" ? "M" : "H";
    if (sides[side] === "size") { if (opts.onReadLimit) opts.onReadLimit(4096); return null; }
    return sides[side] === "other" ? null : "FP";
  };
  const run = (sides, mergeBase = () => "base-h") => {
    const calls = [];
    const v = resolveContentMatch({ commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, firstParent: () => "base-m", mergeBase,
      fingerprint: sized(sides), onReadLimit: (n) => calls.push(n) });
    return { v, calls };
  };
  assert.deepEqual(run({ M: "size", H: "size" }), { v: undefined, calls: [4096] });
  assert.deepEqual(run({ M: "size", H: "ok" }), { v: undefined, calls: [4096] });
  assert.deepEqual(run({ M: "ok", H: "size" }), { v: undefined, calls: [4096] });
  assert.deepEqual(run({ M: "size", H: "other" }), { v: undefined, calls: [] }, "a size failure beside any other failure keeps today's undefined");
  assert.deepEqual(run({ M: "other", H: "size" }), { v: undefined, calls: [] });
  assert.deepEqual(run({ M: "size", H: "ok" }, () => null), { v: undefined, calls: [] }, "an unresolvable merge-base is not a size failure");
  assert.deepEqual(run({ M: "ok", H: "ok" }), { v: true, calls: [] });
  // A fingerprint that knows no options (the injected form of before) reports nothing.
  const calls = [];
  assert.equal(resolveContentMatch({ commit: SHA_MERGED, reviewedHeadSha: SHA_REVIEWED, firstParent: () => "base-m", mergeBase: () => "base-h",
    fingerprint: () => null, onReadLimit: (n) => calls.push(n) }), undefined);
  assert.deepEqual(calls, []);
});

test("§5 analyzePostMerge: a read-limit failure changes only the tree-mismatch slot; every other outcome is today's", () => {
  const codes = (extra) => analyzePostMerge(cbPostCtx({ contentReadLimit: 4096, ...extra })).findings.map((f) => f.code);
  assert.deepEqual(codes({ treeMatch: true, contentMatch: undefined }), [], "a byte-identical tree still passes first");
  assert.deepEqual(codes({ treeMatch: false, contentMatch: true }), []);
  assert.deepEqual(codes({ treeMatch: false, contentMatch: false }), ["content-mismatch"], "a proven divergence is never softened");
  assert.deepEqual(codes({ treeMatch: false, contentMatch: undefined, approvedTreeMatch: true }), [], "the approved-tree rule is unchanged");
  assert.deepEqual(codes({ treeMatch: undefined, contentMatch: undefined }), ["tree-unverifiable"], "an unresolvable tree keeps its finding");
  assert.deepEqual(codes({ treeMatch: false, contentMatch: undefined }), ["content-unverifiable"]);
  // Without a numeric limit the result is exactly today's.
  for (const contentReadLimit of [undefined, null, 0, "4096", Number.NaN]) {
    assert.deepEqual(analyzePostMerge(cbPostCtx({ treeMatch: false, contentMatch: undefined, contentReadLimit })).findings.map((f) => f.code), ["tree-mismatch"]);
  }
});

// =========================================================================
// FALSE-RED CLASSES — evaluation timing, self-reference, reviewed-head
// resolution. Every case here is a record that was TRUTHFUL and was red-flagged
// anyway; each assertion also re-asserts the fail-closed property it must not
// weaken. Fixtures mirror the real shapes observed on the two arms:
//   - pre-merge: "Actions run <this run id> did not conclude success overall
//     (run status=in_progress, conclusion=n/a)" — the gate reading ITSELF, plus
//     a sibling required gate still in flight;
//   - post-merge: "tree(merged) != tree(reviewed head)" on a squash whose tree
//     is byte-identical to the head a maintainer approved.
// =========================================================================

// A single workflow-pinned required context + a green run for it on REVIEWED.
const FR_CTX = { context: "source-leak-gate / source-leak-gate", workflow: "cinatra-ai/ci/.github/workflows/source-leak-gate.yml", pinned: SLG };
const FR_SUITE = { ok: true, value: { ...WF_SUITE.value, requiredContexts: [FR_CTX] } };
const FR_RUN = "30337103906";
const FR_JOB = 81164436609;
const FR_SUITE_ID = 73878390034;
function frCheckRun({ status = "completed", conclusion = "success", runId = FR_RUN, jobId = FR_JOB } = {}) {
  return {
    id: jobId, name: FR_CTX.context, status, conclusion,
    app: { slug: "github-actions" }, check_suite: { id: FR_SUITE_ID },
    html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${runId}/job/${jobId}`,
    started_at: "2026-07-28T07:05:34Z", updated_at: "2026-07-28T07:05:40Z",
  };
}
function frResolver({ status = "completed", conclusion = "success", runId = FR_RUN, jobId = FR_JOB } = {}) {
  return (id) => (String(id) === String(runId)
    ? {
      headSha: REVIEWED, checkSuiteId: FR_SUITE_ID,
      referencedWorkflows: [{ path: `${FR_CTX.workflow}@${SLG}`, sha: SLG }],
      runAttempt: 1, path: ".github/workflows/source-leak-gate.yml", event: "pull_request",
      workflowId: 1001, status, conclusion, latestAttemptJobIds: new Set([String(jobId)]),
    }
    : null);
}

test("EVAL-TIMING: a required context that is in_progress and THEN concludes green PASSES (re-poll, no false red)", () => {
  // The exact race: the sibling required gate is still running when this gate
  // reads it, and goes green a few seconds later.
  const waits = [];
  const states = [
    { checkRuns: [frCheckRun({ status: "in_progress", conclusion: null })], runWorkflow: frResolver({ status: "in_progress", conclusion: null }) },
    { checkRuns: [frCheckRun({ status: "in_progress", conclusion: null })], runWorkflow: frResolver({ status: "in_progress", conclusion: null }) },
    { checkRuns: [frCheckRun()], runWorkflow: frResolver() },
  ];
  let i = 0;
  const settle = makeSettlingGateArmVerifier({
    refresh: () => states[Math.min(++i, states.length - 1)],
    sleep: (ms) => waits.push(ms),
  });
  const v = settle(gateParsed(), { suiteFile: FR_SUITE, checkRuns: states[0].checkRuns, reviewedHeadSha: REVIEWED, runWorkflow: states[0].runWorkflow });
  assert.ok(v.ok, "a context that concludes green during the wait must PASS: " + v.reasons.join("; "));
  assert.deepEqual(waits, [15_000, 30_000], "bounded backoff, one sleep per re-poll");
});

test("EVAL-TIMING: a context that NEVER concludes fails on TIMEOUT with the distinct 'never concluded' message", () => {
  const waits = [];
  const stuck = { checkRuns: [frCheckRun({ status: "in_progress", conclusion: null })], runWorkflow: frResolver({ status: "in_progress", conclusion: null }) };
  const settle = makeSettlingGateArmVerifier({
    refresh: () => stuck,
    sleep: (ms) => waits.push(ms),
    maxWaitMs: 120_000,
  });
  const v = settle(gateParsed(), { suiteFile: FR_SUITE, checkRuns: stuck.checkRuns, reviewedHeadSha: REVIEWED, runWorkflow: stuck.runWorkflow });
  assert.ok(!v.ok, "an unconcluded context still fails closed after the window");
  const reason = v.reasons.join("; ");
  assert.ok(new RegExp(NEVER_CONCLUDED_PHRASE).test(reason), reason);
  assert.ok(!new RegExp(CONCLUDED_NON_SUCCESS_PHRASE).test(reason),
    "a timeout must NOT be reported as a concluded non-success");
  assert.ok(/re-polling for 120s/.test(reason), reason);
  assert.equal(waits.reduce((a, b) => a + b, 0), 120_000, "the wait budget is respected exactly");
});

test("EVAL-TIMING: a CONCLUDED non-success short-circuits the wait (no re-poll, distinct message)", () => {
  let refreshed = 0;
  const settle = makeSettlingGateArmVerifier({
    refresh: () => { refreshed += 1; return { checkRuns: [frCheckRun()], runWorkflow: frResolver() }; },
    sleep: () => { throw new Error("must not sleep on a concluded failure"); },
  });
  const failed = { checkRuns: [frCheckRun({ conclusion: "failure" })], runWorkflow: frResolver({ conclusion: "failure" }) };
  const v = settle(gateParsed(), { suiteFile: FR_SUITE, checkRuns: failed.checkRuns, reviewedHeadSha: REVIEWED, runWorkflow: failed.runWorkflow });
  assert.ok(!v.ok);
  assert.ok(v.reasons.some((r) => new RegExp(CONCLUDED_NON_SUCCESS_PHRASE).test(r)), v.reasons.join("; "));
  assert.equal(v.pendingOnly, false);
  assert.equal(refreshed, 0, "a reported failure is never re-polled into a pass");
});

test("EVAL-TIMING: a non-pending failure alongside a pending one is NOT waited out", () => {
  const twoCtx = { ok: true, value: { ...FR_SUITE.value, requiredContexts: [FR_CTX, { context: "ci / build-test" }] } };
  const runs = [frCheckRun({ status: "in_progress", conclusion: null }), { name: "ci / build-test", status: "completed", conclusion: "failure", completed_at: "2026-07-28T07:05:00Z" }];
  const v = verifyGateArm(gateParsed(), { suiteFile: twoCtx, checkRuns: runs, reviewedHeadSha: REVIEWED, runWorkflow: frResolver({ status: "in_progress", conclusion: null }) });
  assert.ok(!v.ok);
  assert.equal(v.pendingOnly, false, "waiting cannot fix the concluded failure, so the wait must not start");
});

test("EVAL-TIMING: a refresh that fails keeps the last (failing) verdict — never a pass", () => {
  const stuck = { checkRuns: [frCheckRun({ status: "in_progress", conclusion: null })], runWorkflow: frResolver({ status: "in_progress", conclusion: null }) };
  const settle = makeSettlingGateArmVerifier({
    refresh: () => { throw new Error("API unavailable"); },
    sleep: () => {},
    maxWaitMs: 60_000,
  });
  const v = settle(gateParsed(), { suiteFile: FR_SUITE, checkRuns: stuck.checkRuns, reviewedHeadSha: REVIEWED, runWorkflow: stuck.runWorkflow });
  assert.ok(!v.ok, "an unreadable refresh must not turn an unconcluded context green");
});

test("SELF-REFERENCE: the gate's OWN run is excluded — a context carried only by this run does not red-flag it", () => {
  // The observed pre-merge false red: run <N> reporting that run <N> "did not
  // conclude success (in_progress)" — it is the run doing the evaluating.
  const selfRun = "30335735831";
  const selfCtx = { context: "truthful-attribution-gate / truthful-attribution-gate", workflow: "cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml", pinned: TAG };
  const suite = { ok: true, value: { ...WF_SUITE.value, requiredContexts: [selfCtx] } };
  const own = {
    id: 999, name: selfCtx.context, status: "in_progress", conclusion: null,
    app: { slug: "github-actions" }, check_suite: { id: 7777 },
    html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${selfRun}/job/999`,
    started_at: "2026-07-28T06:42:54Z",
  };
  const resolver = () => wrWith({ headSha: REVIEWED, checkSuiteId: 7777, referencedWorkflows: [{ path: `${selfCtx.workflow}@${TAG}`, sha: TAG }], status: "in_progress", conclusion: null }, ["999"]);
  // WITHOUT the self id this is the false red we are fixing.
  const before = verifyGateArm(gateParsed(), { suiteFile: suite, checkRuns: [own], reviewedHeadSha: REVIEWED, runWorkflow: resolver });
  assert.ok(!before.ok, "regression witness: the un-excluded own run fails the record");
  // WITH it, the context is recognized as self-referential and not re-verified.
  const after = verifyGateArm(gateParsed(), { suiteFile: suite, checkRuns: [own], reviewedHeadSha: REVIEWED, runWorkflow: resolver, selfRunId: selfRun });
  assert.ok(after.ok, after.reasons.join("; "));
  assert.ok(after.notes.some((n) => /self-reference/.test(n)), "the exclusion is stated in the run log, never silent");
});

test("SELF-REFERENCE: exclusion is by RUN ID only — a same-NAME check-run from ANOTHER run is still fully verified", () => {
  // The fail-closed property that must survive: a surviving same-name success
  // from a different run cannot bless a run whose genuine job is non-passing.
  const selfRun = "30335735831";
  const otherRun = "30335999999";
  const selfCtx = { context: "truthful-attribution-gate / truthful-attribution-gate", workflow: "cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml", pinned: TAG };
  const suite = { ok: true, value: { ...WF_SUITE.value, requiredContexts: [selfCtx] } };
  const decoy = {
    id: 555, name: selfCtx.context, status: "completed", conclusion: "success",
    app: { slug: "github-actions" }, check_suite: { id: 8888 },
    html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${otherRun}/job/555`,
    completed_at: "2026-07-28T06:50:00Z",
  };
  // That other run's OVERALL conclusion is a failure (its genuine job failed).
  const resolver = (id) => (String(id) === otherRun
    ? wrWith({ headSha: REVIEWED, checkSuiteId: 8888, referencedWorkflows: [{ path: `${selfCtx.workflow}@${TAG}`, sha: TAG }], status: "completed", conclusion: "failure" }, ["555"])
    : null);
  const v = verifyGateArm(gateParsed(), { suiteFile: suite, checkRuns: [decoy], reviewedHeadSha: REVIEWED, runWorkflow: resolver, selfRunId: selfRun });
  assert.ok(!v.ok, "a same-name success from a DIFFERENT run must still not bless a non-passing run");
  assert.ok(v.reasons.some((r) => new RegExp(CONCLUDED_NON_SUCCESS_PHRASE).test(r)), v.reasons.join("; "));
  assert.equal(v.notes.length, 0, "nothing was treated as self-referential here");
});

test("SELF-REFERENCE: a genuine OTHER run for the same context still decides it (self-exclusion is not a blanket skip)", () => {
  const selfRun = "30335735831";
  const selfCtx = { context: "truthful-attribution-gate / truthful-attribution-gate", workflow: "cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml", pinned: TAG };
  const suite = { ok: true, value: { ...WF_SUITE.value, requiredContexts: [selfCtx] } };
  const own = { id: 999, name: selfCtx.context, status: "in_progress", conclusion: null, app: { slug: "github-actions" }, check_suite: { id: 7777 }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${selfRun}/job/999`, started_at: "2026-07-28T06:42:54Z" };
  const other = { id: 555, name: selfCtx.context, status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 8888 }, html_url: "https://github.com/cinatra-ai/cinatra/actions/runs/30335999999/job/555", completed_at: "2026-07-28T06:50:00Z" };
  const resolver = (id) => (String(id) === "30335999999"
    ? wrWith({ headSha: REVIEWED, checkSuiteId: 8888, referencedWorkflows: [{ path: `${selfCtx.workflow}@${TAG}`, sha: TAG }] }, ["555"])
    : null);
  const v = verifyGateArm(gateParsed(), { suiteFile: suite, checkRuns: [own, other], reviewedHeadSha: REVIEWED, runWorkflow: resolver, selfRunId: selfRun });
  assert.ok(v.ok, v.reasons.join("; "));
  assert.equal(v.notes.length, 0, "a real candidate existed, so nothing was self-satisfied");
});

test("SELF-REFERENCE: with no self run id supplied, behavior is exactly as before (no silent widening)", () => {
  const runs = SUITE_FILE.value.requiredContexts.map((c) => ({ name: c.context, status: "completed", conclusion: "success" }));
  const v = verifyGateArm(gateParsed(), { suiteFile: SUITE_FILE, checkRuns: runs });
  assert.ok(v.ok);
  assert.equal(v.notes.length, 0);
});

test("REVIEWED HEAD: live approvals are resolved from APPROVED reviews, never from DISMISSED ones", () => {
  // The real shape: two approvals dismissed by later pushes, then a live one.
  const reviews = [
    { state: "DISMISSED", commit_id: "dab2c1a41".padEnd(40, "0"), submitted_at: "2026-07-27T15:26:22Z", user: { login: "groganz" } },
    { state: "DISMISSED", commit_id: "8c3979cd3".padEnd(40, "0"), submitted_at: "2026-07-27T15:47:44Z", user: { login: "groganz" } },
    { state: "APPROVED", commit_id: "ef2350ae3".padEnd(40, "0"), submitted_at: "2026-07-27T22:27:17Z", user: { login: "groganz" } },
    { state: "COMMENTED", commit_id: "ef2350ae3".padEnd(40, "0"), submitted_at: "2026-07-27T22:27:31Z", user: { login: "coderabbitai[bot]" } },
  ];
  assert.deepEqual(resolveApprovedHeads(reviews), ["ef2350ae3".padEnd(40, "0")]);
  // The PR head stays the reviewed head (an older approval must never bless
  // commits pushed after it), and the live approval rides alongside it.
  const rh = resolveReviewedHead({ prHeadSha: "ef2350ae3".padEnd(40, "0"), reviews });
  assert.equal(rh.headSha, "ef2350ae3".padEnd(40, "0"));
  assert.equal(rh.source, "pr-head");
  assert.deepEqual(rh.approvedHeads, ["ef2350ae3".padEnd(40, "0")]);
  // Newest live approval first when several REVIEWERS have one.
  const many = [
    { id: 7000034, state: "APPROVED", commit_id: "a".repeat(40), submitted_at: "2026-07-27T10:00:00Z", user: { login: "peerdev" } },
    { id: 7000035, state: "APPROVED", commit_id: "b".repeat(40), submitted_at: "2026-07-27T12:00:00Z", user: { login: "groganz" } },
  ];
  assert.deepEqual(resolveApprovedHeads(many), ["b".repeat(40), "a".repeat(40)]);
  // Per LOGIN only the LATEST review counts: an approval the same reviewer later
  // superseded with CHANGES_REQUESTED is NOT a live approval.
  const superseded = [
    { id: 7000036, state: "APPROVED", commit_id: "a".repeat(40), submitted_at: "2026-07-27T10:00:00Z", user: { login: "groganz" } },
    { id: 7000037, state: "CHANGES_REQUESTED", commit_id: "b".repeat(40), submitted_at: "2026-07-27T12:00:00Z", user: { login: "groganz" } },
  ];
  assert.deepEqual(resolveApprovedHeads(superseded), [], "a withdrawn approval must not bind anything");
  // A later COMMENTED review does NOT withdraw an approval (GitHub keeps it live).
  const commentedAfter = [
    { id: 7000038, state: "APPROVED", commit_id: "a".repeat(40), submitted_at: "2026-07-27T10:00:00Z", user: { login: "groganz" } },
    { id: 7000039, state: "COMMENTED", commit_id: "a".repeat(40), submitted_at: "2026-07-27T12:00:00Z", user: { login: "groganz" } },
  ];
  assert.deepEqual(resolveApprovedHeads(commentedAfter), ["a".repeat(40)]);
  // A SELF-approval never qualifies, and an unknown/insufficient permission never
  // qualifies when permission data is being applied (fail closed).
  const selfApproved = [{ id: 7000040, state: "APPROVED", commit_id: "a".repeat(40), submitted_at: "2026-07-27T10:00:00Z", user: { login: "author" } }];
  assert.deepEqual(resolveApprovedHeads(selfApproved, { prAuthorLogin: "author" }), []);
  assert.deepEqual(resolveApprovedHeads(selfApproved, { permissionByLogin: {} }), [], "unknown permission does not qualify");
  assert.deepEqual(resolveApprovedHeads(selfApproved, { permissionByLogin: { author: "read" } }), []);
  assert.deepEqual(resolveApprovedHeads(selfApproved, { permissionByLogin: { author: "write" } }), ["a".repeat(40)]);
  // With no PR head at all, the LIVE approval is used — never a dismissed one.
  const noHead = resolveReviewedHead({ prHeadSha: null, reviews });
  assert.equal(noHead.headSha, "ef2350ae3".padEnd(40, "0"));
  assert.equal(noHead.source, "latest-live-approval");
  // A history with ONLY dismissed reviews yields no head to bind to (fail closed).
  assert.equal(resolveReviewedHead({ prHeadSha: null, reviews: reviews.slice(0, 2) }).headSha, null);
});

test("TREE-EQUALITY: a squash whose tree equals the APPROVED head's tree binds (identical trees pass)", () => {
  const approved = "ef2350ae3".padEnd(40, "0");
  const trees = { squash: "090a21d97", [approved]: "090a21d97" };
  const treeOfFn = (sha) => trees[sha] || null;
  assert.equal(resolveApprovedTreeMatch({ commit: "squash", approvedHeads: [approved], treeOf: treeOfFn }), true);
});

test("TREE-EQUALITY: a DIFFERING tree still fails (the fallback is not a bypass)", () => {
  const approved = "ef2350ae3".padEnd(40, "0");
  const trees = { squash: "090a21d97", [approved]: "ffffffff0" };
  const treeOfFn = (sha) => trees[sha] || null;
  assert.equal(resolveApprovedTreeMatch({ commit: "squash", approvedHeads: [approved], treeOf: treeOfFn }), false);
  // …and a DISMISSED review's head is not in approvedHeads at all, so a squash
  // matching only a dismissed head cannot bind.
  assert.equal(resolveApprovedTreeMatch({ commit: "squash", approvedHeads: [], treeOf: treeOfFn }), undefined);
  // An unresolvable approved head is "cannot tell", never "matches".
  assert.equal(resolveApprovedTreeMatch({ commit: "squash", approvedHeads: ["c".repeat(40)], treeOf: () => null }), undefined);
});

test("TREE-EQUALITY: the API fallback resolves an approved head this checkout cannot (deleted branch)", () => {
  const approved = "ef2350ae3".padEnd(40, "0");
  const client = { commitTree: (sha) => (sha === approved ? "090a21d97" : null) };
  assert.equal(resolveApprovedTreeMatch({ client, commit: "squash", approvedHeads: [approved], treeOf: (s) => (s === "squash" ? "090a21d97" : null) }), true);
});

test("POST-MERGE: a truthful squash matching the APPROVED head passes even when tree(reviewed head) resolution says otherwise", () => {
  // End-to-end shape of the observed post-merge false red: the record is
  // truthful, the landed tree IS the approved tree, and the old bridge reported
  // tree-mismatch. approvedTreeMatch must rescue it.
  const message = [
    "feat(x): a real change (#2136)", "",
    "Gate-suite: cinatra-core@2026.06",
    "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)",
    "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)",
    "Assisted-by: Claude Code (claude-opus-5)",
  ].join("\n");
  const head = "61e7f1ba9".padEnd(40, "0");
  const ctx = {
    message, changedFiles: ["src/app.ts"], defaults: DEFAULTS_OK, repoSuite: SUITE_FILE,
    apiBound: true, reviewedHeadSha: head, prAuthorLogin: "cinatra-agent-bot[bot]",
    reviews: [
      { state: "DISMISSED", commit_id: "86e52e721".padEnd(40, "0"), submitted_at: "2026-07-27T17:00:23Z", user: { login: "groganz" } },
      { id: 7000041, state: "APPROVED", commit_id: head, submitted_at: "2026-07-27T17:28:03Z", user: { login: "groganz" } },
    ],
    permissionByLogin: { groganz: "admin" },
    checkRuns: SUITE_FILE.value.requiredContexts.map((c) => ({ name: c.context, status: "completed", conclusion: "success" })),
    suiteFile: SUITE_FILE,
    treeMatch: false,          // what the old bridge reported
    contentMatch: undefined,   // fork/deleted branch — not locally re-derivable
    approvedTreeMatch: true,   // …but the landed tree IS the approved tree
  };
  const r = analyzePostMerge(ctx);
  assert.deepEqual(r.findings.filter((f) => f.severity === "error").map((f) => f.code), [],
    "a truthful record must not be red-flagged: " + JSON.stringify(r.findings));
  // Dual: with a genuinely different landed tree the finding is preserved.
  const bad = analyzePostMerge({ ...ctx, approvedTreeMatch: false });
  assert.ok(bad.findings.some((f) => f.code === "tree-mismatch"), "a real tree divergence must still red");
});

test("POST-MERGE PR RESOLUTION: only a PR whose merge_commit_sha IS this commit may bind", () => {
  const sha = "57ba6ad9f".padEnd(40, "0");
  const right = { number: 2136, merge_commit_sha: sha, merged_at: "2026-07-27T21:34:33Z", head: { sha: "61e7f1ba9".padEnd(40, "0") } };
  const wrong = { number: 2147, merge_commit_sha: "d".repeat(40), merged_at: "2026-07-27T23:00:00Z", head: { sha: "e".repeat(40) } };
  // 1. the association API wins, and a merely-associated PR that did NOT produce
  //    this commit is rejected even when it is listed FIRST.
  const viaAssoc = resolveMergedPr({
    commitSha: sha, message: "feat: x (#2136)", declaredPr: null,
    listPullsForCommit: () => [wrong, right], getPr: () => null,
  });
  assert.equal(viaAssoc.number, 2136);
  assert.equal(viaAssoc.source, "commit-association");
  // 2. no association => the squash subject's (#N), validated the same way.
  const viaSubject = resolveMergedPr({
    commitSha: sha, message: "feat: x (#2136)", declaredPr: null,
    listPullsForCommit: () => [], getPr: (n) => (n === 2136 ? right : wrong),
  });
  assert.equal(viaSubject.number, 2136);
  assert.equal(viaSubject.source, "squash-subject");
  // 3. a WRONG hint (the fuzzy-search failure mode) never binds.
  const viaBadHint = resolveMergedPr({
    commitSha: sha, message: "feat: x", declaredPr: 2147,
    listPullsForCommit: () => [], getPr: () => wrong,
  });
  assert.equal(viaBadHint.number, null);
  assert.equal(viaBadHint.source, "none");
  // 4. a throwing association API degrades to the subject, never to a guess.
  const viaThrow = resolveMergedPr({
    commitSha: sha, message: "feat: x (#2136)", declaredPr: null,
    listPullsForCommit: () => { throw new Error("boom"); }, getPr: (n) => (n === 2136 ? right : null),
  });
  assert.equal(viaThrow.number, 2136);
});

test("EVAL-TIMING: the default re-poll budget is bounded and non-zero", () => {
  assert.ok(GATE_ARM_SETTLE_MAX_MS > 0 && GATE_ARM_SETTLE_MAX_MS <= 15 * 60 * 1000,
    "the wait window must fit inside the job budget");
});

test("TREE BRIDGE: treeOf returns a BARE 40-hex tree id (git rev-parse echoes --end-of-options without --verify)", () => {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "f.txt"), "x\n");
  const c = cbCommit(g, "c1");
  const t = treeOf(c, dir);
  assert.match(t, /^[0-9a-f]{40}$/, `treeOf must be a bare tree sha, got: ${JSON.stringify(t)}`);
  assert.ok(!String(t).includes("--end-of-options"), "the rev-parse echo must never leak into the id");
  assert.equal(treeOf("dead".repeat(10), dir), null, "an unresolvable object is null, never a decorated string");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("TREE BRIDGE: a FORK head resolved via the commits API compares EQUAL to the local merge tree (post-merge false red)", () => {
  // The observed shape: both false-red records were FORK PRs, so the reviewed
  // head exists only on the contributor's fork and the runner's checkout cannot
  // resolve it — one side of the comparison comes from local git, the other from
  // the commits API. Those two must be the same kind of value.
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "f.txt"), "x\n");
  const landed = cbCommit(g, "squash");
  const localTree = treeOf(landed, dir);
  const forkHead = "f".repeat(40); // not in this checkout
  const client = { commitTree: (sha) => (sha === forkHead ? localTree : null) };
  assert.equal(
    resolveTreeMatch({ client, commit: landed, reviewedHeadSha: forkHead, treeOf: (s) => treeOf(s, dir) }),
    true,
    "a byte-identical fork head must bind, not report tree-mismatch",
  );
  // Dual: a genuinely different fork tree still reports a mismatch.
  const other = { commitTree: () => "0".repeat(40) };
  assert.equal(
    resolveTreeMatch({ client: other, commit: landed, reviewedHeadSha: forkHead, treeOf: (s) => treeOf(s, dir) }),
    false,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("POST-MERGE PR RESOLUTION: an UNMERGED PR never binds (merge_commit_sha is a synthetic test-merge)", () => {
  // An open PR reports a synthetic test-merge commit in merge_commit_sha; that is
  // not evidence it merged anything.
  const sha = "57ba6ad9f".padEnd(40, "0");
  const openPr = { number: 2200, merge_commit_sha: sha, merged_at: null, head: { sha: "a".repeat(40) } };
  assert.equal(resolveMergedPr({
    commitSha: sha, message: "feat: x (#2200)", declaredPr: 2200,
    listPullsForCommit: () => [openPr], getPr: () => openPr,
  }).number, null);
  // The same PR, once actually merged, binds.
  assert.equal(resolveMergedPr({
    commitSha: sha, message: "feat: x (#2200)", declaredPr: null,
    listPullsForCommit: () => [{ ...openPr, merged_at: "2026-07-27T21:00:00Z" }], getPr: () => null,
  }).number, 2200);
});

test("SELF-REFERENCE: a FORGED check-run that merely POINTS its url at this gate's run is NOT excluded (fail closed)", () => {
  // codex-converge HIGH: the check-run url is App-controllable. Excluding on url
  // agreement alone let any App with checks:write get a required context skipped.
  const selfRun = "30335735831";
  const ctx = { context: "source-leak-gate / source-leak-gate", workflow: "cinatra-ai/ci/.github/workflows/source-leak-gate.yml", pinned: SLG };
  const suite = { ok: true, value: { ...WF_SUITE.value, requiredContexts: [ctx] } };
  const forged = {
    id: 4242, name: ctx.context, status: "completed", conclusion: "failure",
    app: { slug: "github-actions" }, check_suite: { id: 111111 }, // NOT this run's suite
    details_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${selfRun}/job/4242`,
  };
  // The real run for selfRun: different check_suite, job set does not contain 4242.
  const resolver = (id) => (String(id) === selfRun
    ? wrWith({ headSha: REVIEWED, checkSuiteId: 999, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }], status: "in_progress", conclusion: null }, ["999"])
    : null);
  const v = verifyGateArm(gateParsed(), { suiteFile: suite, checkRuns: [forged], reviewedHeadSha: REVIEWED, runWorkflow: resolver, selfRunId: selfRun });
  assert.ok(!v.ok, "a forged check-run must never be excluded as 'ours' and self-satisfied");
  assert.equal(v.notes.length, 0, "nothing may be treated as self-referential here");
});

test("SELF-REFERENCE: the exclusion needs the FULL identity proof (head + check_suite + latest-attempt job + pinned workflow)", () => {
  const selfRun = "30335735831";
  const ctx = { context: "truthful-attribution-gate / truthful-attribution-gate", workflow: "cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml", pinned: TAG };
  const suite = { ok: true, value: { ...WF_SUITE.value, requiredContexts: [ctx] } };
  const own = {
    id: 999, name: ctx.context, status: "in_progress", conclusion: null,
    app: { slug: "github-actions" }, check_suite: { id: 7777 },
    html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${selfRun}/job/999`,
    started_at: "2026-07-28T06:42:54Z",
  };
  const good = { headSha: REVIEWED, checkSuiteId: 7777, referencedWorkflows: [{ path: `${ctx.workflow}@${TAG}`, sha: TAG }], status: "in_progress", conclusion: null };
  const run = (partial) => () => wrWith({ ...good, ...partial }, ["999"]);
  const check = (partial, jobIds = ["999"]) => verifyGateArm(gateParsed(), {
    suiteFile: suite, checkRuns: [own], reviewedHeadSha: REVIEWED,
    runWorkflow: () => wrWith({ ...good, ...partial }, jobIds), selfRunId: selfRun,
  });
  assert.ok(check({}).ok, "the fully-proven own check-run is excluded");
  assert.ok(!check({ headSha: "a".repeat(40) }).ok, "a run for a different head is not ours");
  assert.ok(!check({ checkSuiteId: 8888 }).ok, "a check_suite mismatch is not ours");
  assert.ok(!check({}, ["123"]).ok, "a check-run outside the latest-attempt job set is not ours");
  assert.ok(!check({ referencedWorkflows: [{ path: `evil/evil/.github/workflows/x.yml@${TAG}`, sha: TAG }] }).ok, "a run that did not reference the pinned workflow is not ours");
  assert.ok(!verifyGateArm(gateParsed(), { suiteFile: suite, checkRuns: [own], reviewedHeadSha: REVIEWED, runWorkflow: run({}), selfRunId: null }).ok, "no self id => no exclusion");
  assert.ok(!verifyGateArm(gateParsed(), { suiteFile: suite, checkRuns: [{ ...own, app: { slug: "other-app" } }], reviewedHeadSha: REVIEWED, runWorkflow: run({}), selfRunId: selfRun }).ok, "a non-github-actions App is never ours");
});

test("TREE-EQUALITY: the approved-tree fallback NEVER overrides a proven content mismatch", () => {
  // codex-converge HIGH: blessing a tree approved at head A while the approvals
  // and contexts bound to head B is a fail-open. The fallback only applies where
  // the content bridge could not decide.
  const message = [
    "feat(x): a change (#2136)", "",
    "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)",
    "Assisted-by: Claude Code (claude-opus-5)",
  ].join("\n");
  const head = "61e7f1ba9".padEnd(40, "0");
  const base = {
    message, changedFiles: ["src/app.ts"], defaults: DEFAULTS_OK, repoSuite: SUITE_FILE,
    apiBound: true, reviewedHeadSha: head, prAuthorLogin: "cinatra-agent-bot[bot]",
    reviews: [{ id: 7000042, state: "APPROVED", commit_id: head, submitted_at: "2026-07-27T17:28:03Z", user: { login: "groganz" } }],
    permissionByLogin: { groganz: "admin" },
    treeMatch: false, approvedTreeMatch: true,
  };
  const proven = analyzePostMerge({ ...base, contentMatch: false });
  assert.ok(proven.findings.some((f) => f.code === "content-mismatch"),
    "a proven content divergence must still red: " + JSON.stringify(proven.findings.map((f) => f.code)));
  const undecidable = analyzePostMerge({ ...base, contentMatch: undefined });
  assert.ok(!undecidable.findings.some((f) => ["content-mismatch", "tree-mismatch", "tree-unverifiable"].includes(f.code)),
    "where the content bridge cannot decide, an approved-tree match binds: " + JSON.stringify(undecidable.findings.map((f) => f.code)));
});

test("SELF-REFERENCE: the suite's callerPath/allowedEvents constraints are enforced in the self proof too", () => {
  // codex-converge round 2 HIGH: the self exclusion skips a context's OUTCOME,
  // never its IDENTITY. A run from an alternate caller workflow or an alternate
  // trigger event is NOT the run the suite pinned, so it must not be excluded —
  // otherwise an existing alternate caller bypasses the constraint with no
  // .github/** edit at all.
  const selfRun = "30335735831";
  const ctx = {
    context: "truthful-attribution-gate / truthful-attribution-gate",
    workflow: "cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml",
    pinned: TAG,
    callerPath: ".github/workflows/truthful-attribution-gate.yml",
    allowedEvents: ["pull_request", "push", "merge_group"],
  };
  const suite = { ok: true, value: { ...WF_SUITE.value, requiredContexts: [ctx] } };
  const own = {
    id: 999, name: ctx.context, status: "in_progress", conclusion: null,
    app: { slug: "github-actions" }, check_suite: { id: 7777 },
    html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${selfRun}/job/999`,
    started_at: "2026-07-28T06:42:54Z",
  };
  const good = {
    headSha: REVIEWED, checkSuiteId: 7777,
    referencedWorkflows: [{ path: `${ctx.workflow}@${TAG}`, sha: TAG }],
    status: "in_progress", conclusion: null,
    path: ".github/workflows/truthful-attribution-gate.yml", event: "pull_request",
  };
  const run = (partial, suiteCtx = ctx) => verifyGateArm(gateParsed(), {
    suiteFile: { ok: true, value: { ...WF_SUITE.value, requiredContexts: [suiteCtx] } },
    checkRuns: [own], reviewedHeadSha: REVIEWED,
    runWorkflow: () => wrWith({ ...good, ...partial }, ["999"]), selfRunId: selfRun,
  });
  assert.ok(run({}).ok, "the declared caller + event is ours");
  assert.ok(!run({ path: ".github/workflows/untrusted.yml" }).ok, "an alternate CALLER workflow is not ours");
  assert.ok(!run({ event: "workflow_dispatch" }).ok, "an alternate trigger EVENT is not ours");
  // A malformed declaration fails closed here exactly as it does on the normal path.
  assert.ok(!run({}, { ...ctx, allowedEvents: "pull_request" }).ok, "a malformed allowedEvents fails closed");
  assert.ok(!run({}, { ...ctx, callerPath: [] }).ok, "a malformed callerPath fails closed");
  assert.equal(suite.value.requiredContexts.length, 1);
});

// =========================================================================
// §6 — CORRECTION DISCOVERY (the re-verify path).
//
// A `Correction-for: X` record that later lands on the default branch governs
// X's verdict IN X's STEAD, validated in X's OWN verification context. These
// cover the seven failure modes: duplicate, chained, conflicting, malformed,
// missing target, self-reference, and the untouched push-HEAD path.
// =========================================================================

const CD_X = "1".repeat(40);
const CD_OTHER = "9".repeat(40);
const cdSha = (prefix) => prefix.padEnd(40, "0");
const CD_C1 = cdSha("c1");
const CD_C2 = cdSha("c2");
const CD_C3 = cdSha("c3");

const CD_MAINTAINER = "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)";

/** A well-formed correction record aimed at `target`. */
function cdMsg(target, { subject = "record: restate the record", arm = CD_MAINTAINER, extra = [] } = {}) {
  return [subject, "", "Assisted-by: Claude Code (claude-opus-5)", arm, ...extra, `Correction-for: ${target}`].join("\n");
}
/** Candidates are supplied first-parent OLDEST-FIRST, as the collector emits them. */
function cdCand(sha, message) { return { sha, message }; }

test("§6 selectGoverningCorrection: DUPLICATE corrections for X => latest-wins, deterministically", () => {
  const candidates = [
    cdCand(CD_C1, cdMsg(CD_X)),
    cdCand(CD_C2, cdMsg(CD_X)), // byte-identical restatement, nearer the tip
  ];
  const runs = [1, 2, 3, 4, 5].map(() => selectGoverningCorrection({ targetSha: CD_X, candidates }));
  for (const r of runs) {
    assert.equal(r.governing.sha, CD_C2, "the correction nearest the branch tip governs");
    assert.deepEqual(r.superseded, [CD_C1]);
  }
  assert.equal(new Set(runs.map((r) => r.governing.sha)).size, 1, "selection must be stable across invocations");
});

test("§6 selectGoverningCorrection: a CHAINED correction (correcting the CORRECTION) is not followed — direct-only", () => {
  const candidates = [
    cdCand(CD_C1, cdMsg(CD_X)),  // corrects X
    cdCand(CD_C2, cdMsg(CD_C1)), // corrects the CORRECTION, not X
  ];
  const forX = selectGoverningCorrection({ targetSha: CD_X, candidates });
  assert.equal(forX.governing.sha, CD_C1, "X's discovery follows only direct Correction-for:X entries");
  assert.deepEqual(forX.superseded, [], "a chained correction is not even a candidate for X, so it cannot supersede");
  // The chain is only ever one hop, resolved from the target that is being verified.
  const forC1 = selectGoverningCorrection({ targetSha: CD_C1, candidates });
  assert.equal(forC1.governing.sha, CD_C2, "verifying the CORRECTION itself finds the record that corrects IT");
});

test("§6 selectGoverningCorrection: a corrected correction loses latest-wins NATURALLY (name X directly to supersede)", () => {
  const candidates = [
    cdCand(CD_C1, cdMsg(CD_X, { subject: "record: first attempt" })),
    cdCand(CD_C2, cdMsg(CD_C1, { subject: "record: correct the correction" })),
    cdCand(CD_C3, cdMsg(CD_X, { subject: "record: restate X properly" })),
  ];
  const r = selectGoverningCorrection({ targetSha: CD_X, candidates });
  assert.equal(r.governing.sha, CD_C3, "to supersede C1 as X's record a commit must name X itself — then recency decides");
  assert.deepEqual(r.superseded, [CD_C1]);
});

test("§6 selectGoverningCorrection: a Correction-for CYCLE governs nothing for X (no traversal, no loop)", () => {
  const candidates = [cdCand(CD_C1, cdMsg(CD_C2)), cdCand(CD_C2, cdMsg(CD_C1))];
  const r = selectGoverningCorrection({ targetSha: CD_X, candidates });
  assert.equal(r.governing, null);
  assert.deepEqual(r.superseded, []);
});

test("§6 selectGoverningCorrection: CONFLICTING corrections => latest-wins and the superseded one is REPORTED", () => {
  const candidates = [
    cdCand(CD_C1, cdMsg(CD_X, { subject: "record: names groganz" })),
    cdCand(CD_C2, cdMsg(CD_X, { subject: "record: different content entirely", arm: "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=peer)" })),
  ];
  const r = selectGoverningCorrection({ targetSha: CD_X, candidates });
  assert.equal(r.governing.sha, CD_C2);
  assert.equal(r.governing.parsed.reviewed[0].tier, "peer", "the governing record is the LATEST one's content, not a merge of both");
  assert.deepEqual(r.superseded, [CD_C1], "the loser is reported, never silently dropped");
});

test("§6 selectGoverningCorrection: a MALFORMED correction does not govern — falls back to the next-latest VALID one", () => {
  const malformed = [
    "record: broken restatement", "",
    "Assisted-by: Claude Code (claude-opus-5)",
    "Reviewed-by: not-an-identity-line",           // owned key, invalid grammar
    `Correction-for: ${CD_X}`,
  ].join("\n");
  const r = selectGoverningCorrection({
    targetSha: CD_X,
    candidates: [cdCand(CD_C1, cdMsg(CD_X)), cdCand(CD_C2, malformed)],
  });
  assert.equal(r.governing.sha, CD_C1, "the latest VALID correction governs; a malformed one is skipped");
  assert.ok(r.findings.some((f) => f.code === "correction-malformed" && /c2/.test(f.message)), JSON.stringify(r.findings));
});

test("§6 selectGoverningCorrection: a malformed correction with no valid predecessor governs NOTHING (X's own verdict stands)", () => {
  const noArm = ["record: no verification arm", "", "Assisted-by: none", `Correction-for: ${CD_X}`].join("\n");
  const r = selectGoverningCorrection({ targetSha: CD_X, candidates: [cdCand(CD_C1, noArm)] });
  assert.equal(r.governing, null, "a record with no verification arm is not a record of truth");
  assert.ok(r.findings.some((f) => f.code === "correction-malformed" && f.severity === "warning"));
});

test("§6 selectGoverningCorrection: a correction naming an UNKNOWN sha has no effect on any other commit's verdict", () => {
  const candidates = [cdCand(CD_C1, cdMsg(CD_OTHER))];
  assert.equal(selectGoverningCorrection({ targetSha: CD_X, candidates }).governing, null);
  assert.deepEqual(selectGoverningCorrection({ targetSha: CD_X, candidates }).findings, [],
    "a repair aimed elsewhere is silent here — it is simply not this commit's business");
  // ...and it still governs the commit it actually names, if that one is verified.
  assert.equal(selectGoverningCorrection({ targetSha: CD_OTHER, candidates }).governing.sha, CD_C1);
});

test("§6 selectGoverningCorrection: a SELF-REFERENTIAL Correction-for is ignored with a warning (candidate side)", () => {
  const r = selectGoverningCorrection({ targetSha: CD_X, candidates: [cdCand(CD_C1, cdMsg(CD_C1))] });
  assert.equal(r.governing, null);
  assert.ok(r.findings.some((f) => f.code === "correction-self-reference"), JSON.stringify(r.findings));
});

test("§6 selectGoverningCorrection: a SELF-REFERENTIAL Correction-for is ignored with a warning (target side)", () => {
  const r = selectGoverningCorrection({ targetSha: CD_X, targetParsed: parseTrailers(cdMsg(CD_X)), candidates: [] });
  assert.equal(r.governing, null);
  assert.ok(r.findings.some((f) => f.code === "correction-self-reference" && /ITSELF/.test(f.message)));
});

// ---- analyzePostMerge integration: the correction is validated in X's context ----

function cdCtx(extra = {}) {
  return {
    message: ["feat: the change", "", "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)"].join("\n"), // no Assisted-by => invalid
    changedFiles: ["src/x.ts"], defaults: DEFAULTS_OK, repoSuite: null,
    reviews: [{ id: 7000021, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "2026-06-12T10:00:00Z" }],
    prAuthorLogin: "claude-bot", reviewedHeadSha: HEAD, permissionByLogin: { groganz: "admin" },
    apiBound: true, treeMatch: true,
    correctionDiscovery: true, targetSha: CD_X,
    ...extra,
  };
}

test("§6 analyzePostMerge: a landed correction REPAIRS an invalid record, validated in X's own PR context", () => {
  const own = analyzePostMerge({ ...cdCtx(), correctionDiscovery: false });
  assert.ok(own.findings.some((f) => f.code === "no-record"), "precondition: X's own record is invalid");

  const r = analyzePostMerge(cdCtx({ correctionCandidates: [cdCand(CD_C1, cdMsg(CD_X))] }));
  assert.equal(r.governedBy, CD_C1);
  assert.ok(!r.findings.some((f) => f.severity === "error"), JSON.stringify(r.findings));
  assert.ok(r.findings.some((f) => f.code === "correction-governs" && f.severity === "notice"));
  assert.ok(r.ownFindings.some((f) => f.code === "no-record"), "X's own findings are preserved for transparency, not returned as the verdict");
});

test("§6 analyzePostMerge: the notice NAMES the governing correction and the superseded ones", () => {
  const r = analyzePostMerge(cdCtx({
    correctionCandidates: [cdCand(CD_C1, cdMsg(CD_X)), cdCand(CD_C2, cdMsg(CD_X))],
  }));
  const notice = r.findings.find((f) => f.code === "correction-governs");
  assert.ok(notice.message.includes(CD_C2.slice(0, 8)), notice.message);
  assert.ok(notice.message.includes(CD_C1.slice(0, 8)), "the superseded correction is named: " + notice.message);
  assert.deepEqual(r.supersededCorrections, [CD_C1]);
});

test("§6 analyzePostMerge: FAIL-CLOSED — a correction whose Reviewed-by is FABRICATED governs but does NOT pass", () => {
  const fabricated = cdMsg(CD_X, { arm: "Reviewed-by: I. Mposter <impostor@example.com> (@impostor, tier=maintainer)" });
  const r = analyzePostMerge(cdCtx({ correctionCandidates: [cdCand(CD_C1, fabricated)] }));
  assert.equal(r.governedBy, CD_C1, "it is the record of truth...");
  assert.ok(r.findings.some((f) => f.code === "reviewed-by-fabricated"), "...and its claims are verified against X's PR: " + JSON.stringify(r.findings));
});

test("§6 analyzePostMerge: FAIL-CLOSED — the physical facts stay X's (a tree-mismatch is not rescued by a correction)", () => {
  const r = analyzePostMerge(cdCtx({
    treeMatch: false, contentMatch: undefined,
    correctionCandidates: [cdCand(CD_C1, cdMsg(CD_X))],
  }));
  assert.equal(r.governedBy, CD_C1);
  assert.ok(r.findings.some((f) => f.code === "tree-mismatch"),
    "a correction restates the RECORD; it cannot restate what landed: " + JSON.stringify(r.findings));
});

test("§6 analyzePostMerge: FAIL-CLOSED — high-risk still demands a maintainer arm in the GOVERNING record", () => {
  const peerOnly = cdMsg(CD_X, { arm: "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=peer)" });
  const r = analyzePostMerge(cdCtx({
    changedFiles: [".github/workflows/ci.yml"],
    correctionCandidates: [cdCand(CD_C1, peerOnly)],
  }));
  assert.equal(r.governedBy, CD_C1);
  assert.ok(r.findings.some((f) => f.code === "high-risk-without-maintainer"), JSON.stringify(r.findings));
});

test("§6 analyzePostMerge: a MALFORMED correction leaves X's own verdict standing, plus the warning", () => {
  const broken = ["record: broken", "", "Assisted-by: Claude Code (claude-opus-5)", "Gate-suite: nope", `Correction-for: ${CD_X}`].join("\n");
  const r = analyzePostMerge(cdCtx({ correctionCandidates: [cdCand(CD_C1, broken)] }));
  assert.equal(r.governedBy, null);
  assert.ok(r.findings.some((f) => f.code === "no-record"), "X's own invalid record still fails");
  assert.ok(r.findings.some((f) => f.code === "correction-malformed"));
});

test("§6 analyzePostMerge: a bounded scan DISCLOSES its window (latest-wins is latest-within-the-window)", () => {
  const r = analyzePostMerge(cdCtx({
    correctionCandidates: [cdCand(CD_C1, cdMsg(CD_X))],
    correctionScan: { truncated: true, scanned: CORRECTION_SCAN_MAX_COMMITS, reason: null },
  }));
  assert.equal(r.governedBy, CD_C1);
  assert.ok(r.findings.some((f) => f.code === "correction-scan-truncated"), JSON.stringify(r.findings));
});

test("§6 analyzePostMerge: a scan that could not run is DISCLOSED (notice) and leaves X's own verdict standing", () => {
  const r = analyzePostMerge(cdCtx({
    correctionCandidates: [],
    correctionScan: { truncated: false, scanned: 0, reason: "no default-branch ref resolved — correction discovery skipped" },
  }));
  assert.equal(r.governedBy, null);
  const skipped = r.findings.find((f) => f.code === "correction-scan-skipped");
  assert.equal(skipped.severity, "notice", "an un-runnable scan is a detection-limit disclosure, not a record defect");
  assert.ok(r.findings.some((f) => f.code === "no-record"), "the commit's own verdict is unchanged");
});

test("§6 MODE 7: the push-HEAD path is UNCHANGED — a bad record is not rescued by any correction", () => {
  // Same ctx, same candidates — only the scope flag differs. Nothing is discovered,
  // no correction finding is emitted, and the invalid record still fails.
  const candidates = [cdCand(CD_C1, cdMsg(CD_X)), cdCand(CD_C2, cdMsg(CD_X))];
  const pushHead = analyzePostMerge({ ...cdCtx({ correctionCandidates: candidates }), correctionDiscovery: false });
  assert.ok(pushHead.findings.some((f) => f.code === "no-record"), "the pushed commit's own record is the whole verdict");
  assert.ok(!pushHead.findings.some((f) => String(f.code).startsWith("correction-")), JSON.stringify(pushHead.findings));
  assert.equal(pushHead.governedBy, undefined, "the push-HEAD result shape is untouched");
  // ...and byte-for-byte identical to the same analysis with no candidates at all.
  const noCandidates = analyzePostMerge({ ...cdCtx(), correctionDiscovery: false, correctionCandidates: undefined });
  assert.deepEqual(pushHead.findings, noCandidates.findings);
});

// ---- collectCorrectionCandidates: the git walk (real repos) ----

function cdRepo() {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "seed.txt"), "seed");
  g("add", "-A"); g("commit", "-q", "-m", "chore: seed");
  return { dir, g };
}
function cdCommit(dir, g, file, body, msg) {
  fs.writeFileSync(path.join(dir, file), body);
  g("add", "-A"); g("commit", "-q", "-m", msg);
  return g("rev-parse", "HEAD").stdout.trim();
}

test("§6 collectCorrectionCandidates: first-parent commits AFTER X, oldest-first; X itself is never a candidate", () => {
  const { dir, g } = cdRepo();
  const x = cdCommit(dir, g, "x.txt", "x", "feat: x");
  const after1 = cdCommit(dir, g, "a.txt", "a", "chore: unrelated");
  const after2 = cdCommit(dir, g, "b.txt", "b", cdMsg(x, { subject: "record: correct x" }));
  const scan = collectCorrectionCandidates({ targetSha: x, defaultRef: resolveDefaultBranchRef({}, dir), cwd: dir });
  assert.deepEqual(scan.candidates.map((c) => c.sha), [after1, after2], "oldest-first, and X is excluded");
  assert.equal(scan.truncated, false);
  assert.equal(scan.reason, null);
  const sel = selectGoverningCorrection({ targetSha: x, candidates: scan.candidates });
  assert.equal(sel.governing.sha, after2, "the walk feeds the selector end-to-end");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§6 collectCorrectionCandidates: a commit NOT on the default branch yields no candidates, with a reason", () => {
  const { dir, g } = cdRepo();
  g("checkout", "-q", "-b", "side");
  const off = cdCommit(dir, g, "s.txt", "s", "feat: never merged");
  g("checkout", "-q", "main");
  const scan = collectCorrectionCandidates({ targetSha: off, defaultRef: "main", cwd: dir });
  assert.deepEqual(scan.candidates, []);
  assert.match(scan.reason, /not an ancestor of main/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§6 collectCorrectionCandidates: the bounded window is taken from the X END (a repair right after X survives the bound)", () => {
  const { dir, g } = cdRepo();
  const x = cdCommit(dir, g, "x.txt", "x", "feat: x");
  const fix = cdCommit(dir, g, "f.txt", "f", cdMsg(x, { subject: "record: correct x immediately" }));
  for (let i = 0; i < 6; i++) cdCommit(dir, g, `n${i}.txt`, String(i), `chore: later work ${i}`);
  const scan = collectCorrectionCandidates({ targetSha: x, defaultRef: "main", maxCommits: 2, cwd: dir });
  assert.equal(scan.truncated, true, "the range exceeded the bound, and that is disclosed");
  assert.equal(scan.scanned, 2);
  assert.ok(scan.candidates.some((c) => c.sha === fix),
    "git --max-count truncates from the TIP, which would have dropped exactly this commit");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§6 collectCorrectionCandidates: never throws — a bad target/ref returns an empty scan with a reason", () => {
  assert.deepEqual(collectCorrectionCandidates({ targetSha: "HEAD", defaultRef: "main" }).candidates, []);
  assert.match(collectCorrectionCandidates({ targetSha: "HEAD", defaultRef: "main" }).reason, /full sha/);
  assert.match(collectCorrectionCandidates({ targetSha: CD_X }).reason, /no default-branch ref/);
});

// ---- CLI: the scope guard end-to-end ----

const CD_HRD = path.join(import.meta.dirname, "..", "..", "config", "high-risk-defaults.json");
function cdRunGate(dir, extraArgs) {
  const res = spawnSync("node", [GATE, "--arm", "post-merge", "--mode", "warn", "--format", "json", "--high-risk-defaults", CD_HRD, ...extraArgs], {
    cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "", GITHUB_REPOSITORY: "" },
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

test("§6 CLI: --commit <X> discovers the landed correction and it governs X's verdict", () => {
  const { dir, g } = cdRepo();
  const x = cdCommit(dir, g, "x.txt", "x", ["feat: x", "", CD_MAINTAINER].join("\n")); // no Assisted-by => no-record
  const fix = cdCommit(dir, g, "f.txt", "f", cdMsg(x, { subject: "record: restate the record for x" }));
  const report = cdRunGate(dir, ["--commit", x]);
  assert.equal(report.governedBy, fix);
  assert.equal(report.findings.filter((f) => f.code === "no-record").length, 0, JSON.stringify(report.findings));
  assert.ok(report.findings.some((f) => f.code === "correction-governs"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§6 CLI MODE 7: the push-HEAD default does NOT discover corrections (the bad record stands)", () => {
  const { dir, g } = cdRepo();
  const x = cdCommit(dir, g, "x.txt", "x", ["feat: x", "", CD_MAINTAINER].join("\n"));
  cdCommit(dir, g, "f.txt", "f", cdMsg(x, { subject: "record: restate the record for x" }));
  g("checkout", "-q", x); // HEAD is the broken commit; no --commit is passed
  const report = cdRunGate(dir, []);
  assert.equal(report.governedBy, null);
  assert.ok(report.findings.some((f) => f.code === "no-record"), JSON.stringify(report.findings));
  assert.ok(!report.findings.some((f) => String(f.code).startsWith("correction-")));
  fs.rmSync(dir, { recursive: true, force: true });
});

// =========================================================================
// §7 — MULTI-COMMIT REBASE LANDING (the push arm's range binding, ci#94).
//
// A rebase merge lands the PR's commits INDIVIDUALLY and names the LAST of them
// as merge_commit_sha, so binding that one commit's own diff against the PR's
// whole reviewed change is a content-mismatch BY CONSTRUCTION. These cover the
// positive shape test, the range binding, the per-commit record judgement, the
// fail-closed keystones, and the untouched squash / single-commit paths. The
// anchor fixture is the live cinatra#2709 landing: six repair commits, rebased.
// =========================================================================

const RL_TIP = "e".repeat(40);
const rlSha = (prefix) => prefix.padEnd(40, "0");
const RL_BASE = rlSha("ba5e");
const RL_MAINTAINER = "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)";
const RL_AGENT = {
  authorName: "cinatra-agent-bot[bot]",
  authorEmail: "293224031+cinatra-agent-bot[bot]@users.noreply.github.com",
  committerName: "cinatra-agent-bot[bot]",
  committerEmail: "293224031+cinatra-agent-bot[bot]@users.noreply.github.com",
};
const RL_HUMAN = {
  authorName: "Sandro Groganz", authorEmail: "sandro@cinatra.ai",
  committerName: "Sandro Groganz", committerEmail: "sandro@cinatra.ai",
};

/** One repair commit's record, the cinatra#2709 shape (agent work, human arm). */
function rlRepairMsg(i, { assisted = "Assisted-by: Claude Code (claude-opus-5)", arm = RL_MAINTAINER } = {}) {
  return [`record: restate the record (${i}/6)`, "", assisted, arm, `Correction-for: ${rlSha(`7ad${i}`)}`].join("\n");
}

/** The six landed commits, NEWEST-FIRST as collectLandedChain emits them. */
function rlChain({ messages = null, identities = null, parentCounts = null } = {}) {
  const msgs = messages || [1, 2, 3, 4, 5, 6].map((i) => rlRepairMsg(i));
  const oldestFirst = msgs.map((message, idx) => ({
    sha: idx === msgs.length - 1 ? RL_TIP : rlSha(`c${idx + 1}`),
    parentCount: parentCounts ? parentCounts[idx] : 1,
    message,
    ...((identities && identities[idx]) || RL_AGENT),
  }));
  return [...oldestFirst].reverse().concat([{ sha: RL_BASE, parentCount: 1, message: "chore: the commit the range landed on", ...RL_HUMAN }]);
}

/** The reviewed commits as GitHub returns them: OLDEST-FIRST messages. */
function rlReviewed(messages = null) {
  return messages || [1, 2, 3, 4, 5, 6].map((i) => rlRepairMsg(i));
}

test("§7 classifyLandedShape: the cinatra#2709 SHAPE — six rebased commits bind as a rebase landing over base..tip", () => {
  const r = classifyLandedShape({
    mergedSha: RL_TIP, prMergeCommitSha: RL_TIP, prCommitMessages: rlReviewed(), landedChain: rlChain(),
  });
  assert.equal(r.shape, "rebase", r.reason);
  assert.equal(r.head, RL_TIP);
  assert.equal(r.base, RL_BASE, "the base is the commit the rebased set landed on, not the tip's own parent");
  assert.equal(r.commits.length, 6);
  assert.equal(r.commits[0].sha, rlSha("c1"), "commits are returned OLDEST-FIRST");
  assert.equal(r.commits[5].sha, RL_TIP);
  assert.equal(r.reason, null);
});

test("§7 classifyLandedShape: a SQUASH landing is NOT a rebase — the synthesized message is what separates them", () => {
  const chain = rlChain();
  // GitHub's squash: ONE landed commit whose message is synthesized from the PR.
  const squashChain = [
    { sha: RL_TIP, parentCount: 1, message: "feat: the whole change (#2709)\n\n* record: restate the record (1/6)\n* record: restate the record (2/6)", ...RL_AGENT },
    ...chain.slice(1),
  ];
  const r = classifyLandedShape({
    mergedSha: RL_TIP, prMergeCommitSha: RL_TIP, prCommitMessages: rlReviewed(), landedChain: squashChain,
  });
  assert.equal(r.shape, "single");
  assert.match(r.reason, /does not carry reviewed commit 6\/6's message verbatim/);
});

test("§7 classifyLandedShape: a single-commit PR is never a rebase landing (that binding already compares like with like)", () => {
  const r = classifyLandedShape({
    mergedSha: RL_TIP, prMergeCommitSha: RL_TIP,
    prCommitMessages: [rlRepairMsg(1)],
    landedChain: [{ sha: RL_TIP, parentCount: 1, message: rlRepairMsg(1), ...RL_AGENT }, { sha: RL_BASE, parentCount: 1, message: "base", ...RL_HUMAN }],
  });
  assert.equal(r.shape, "single");
  assert.match(r.reason, /fewer than two commits/);
});

test("§7 classifyLandedShape: a merge_commit_sha that is not this commit => single (the PR did not merge HERE)", () => {
  const r = classifyLandedShape({
    mergedSha: RL_TIP, prMergeCommitSha: rlSha("dead"), prCommitMessages: rlReviewed(), landedChain: rlChain(),
  });
  assert.equal(r.shape, "single");
  assert.match(r.reason, /not a rebase tip/);
  // ...and a PR that reports no merge commit at all is likewise refused.
  assert.equal(classifyLandedShape({ mergedSha: RL_TIP, prMergeCommitSha: null, prCommitMessages: rlReviewed(), landedChain: rlChain() }).shape, "single");
});

test("§7 classifyLandedShape: a MERGE commit inside the candidate set disproves the rebase (single-parent only)", () => {
  const r = classifyLandedShape({
    mergedSha: RL_TIP, prMergeCommitSha: RL_TIP, prCommitMessages: rlReviewed(),
    landedChain: rlChain({ parentCounts: [1, 1, 2, 1, 1, 1] }),
  });
  assert.equal(r.shape, "single");
  assert.match(r.reason, /has 2 parent\(s\) — a rebase lands only single-parent commits/);
});

test("§7 classifyLandedShape: a short first-parent walk (shallow checkout) => single, naming what was needed", () => {
  const r = classifyLandedShape({
    mergedSha: RL_TIP, prMergeCommitSha: RL_TIP, prCommitMessages: rlReviewed(),
    landedChain: rlChain().slice(0, 6),   // the six landed commits but NOT the base they landed on
  });
  assert.equal(r.shape, "single");
  assert.match(r.reason, /only 6 first-parent commit\(s\) resolved locally; 7 are needed/);
});

test("§7 classifyLandedShape: FAIL-CLOSED — a landed message that is not the reviewed one verbatim => the old binding stands", () => {
  const tampered = [1, 2, 3, 4, 5, 6].map((i) => rlRepairMsg(i));
  tampered[2] = ["record: a message nobody reviewed", "", "Assisted-by: none", RL_MAINTAINER].join("\n");
  const r = classifyLandedShape({
    mergedSha: RL_TIP, prMergeCommitSha: RL_TIP, prCommitMessages: rlReviewed(), landedChain: rlChain({ messages: tampered }),
  });
  assert.equal(r.shape, "single");
  assert.match(r.reason, /reviewed commit 3\/6's message verbatim/);
});

test("§7 classifyLandedShape: message identity ignores CRLF and trailing spaces, never content", () => {
  const reviewed = rlReviewed();
  const landedMsgs = reviewed.map((m) => m.replace(/$/gm, "  ").replace(/\n/g, "\r\n") + "\r\n\r\n");
  assert.equal(classifyLandedShape({
    mergedSha: RL_TIP, prMergeCommitSha: RL_TIP, prCommitMessages: reviewed, landedChain: rlChain({ messages: landedMsgs }),
  }).shape, "rebase", "line endings and trailing whitespace are not content");
  const oneCharOff = reviewed.map((m, i) => (i === 4 ? m.replace("tier=maintainer", "tier=peer") : m));
  assert.equal(classifyLandedShape({
    mergedSha: RL_TIP, prMergeCommitSha: RL_TIP, prCommitMessages: reviewed, landedChain: rlChain({ messages: oneCharOff }),
  }).shape, "single", "a single differing character in a RECORD is content, and disproves the shape");
});

test("§7 classifyLandedShape: a PR at GitHub's 250-commit list cap is refused (the reviewed set cannot be enumerated)", () => {
  const many = Array.from({ length: PR_COMMITS_API_CAP }, (_, i) => `chore: commit ${i}`);
  const r = classifyLandedShape({ mergedSha: RL_TIP, prMergeCommitSha: RL_TIP, prCommitMessages: many, landedChain: rlChain() });
  assert.equal(r.shape, "single");
  assert.match(r.reason, /250-commit list cap/);
});

// ---- analyzePostMerge: the range binding + each landed commit's own record ----

/**
 * A six-commit rebase landing in the shape main() assembles it: the PR's real
 * verification context (approvals at the reviewed head, permissions), the
 * RANGE-level physical binding, and each landed commit's own record, identity
 * and changed files.
 */
function rlCtx({ commits = null, contentMatch = true, changedFiles = ["src/repair.ts"], message = null } = {}) {
  const landed = commits || [1, 2, 3, 4, 5, 6].map((i) => ({
    sha: i === 6 ? RL_TIP : rlSha(`c${i}`),
    message: rlRepairMsg(i),
    changedFiles: ["src/repair.ts"],
    ...RL_AGENT,
  }));
  return {
    message: message || landed[landed.length - 1].message,
    changedFiles, defaults: DEFAULTS_OK, repoSuite: null,
    reviews: [{ id: 7000022, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "2026-08-13T10:00:00Z" }],
    prAuthorLogin: "cinatra-agent-bot", reviewedHeadSha: HEAD, permissionByLogin: { groganz: "admin" },
    apiBound: true,
    // The tree moved (the base moved under the rebase) — the RANGE content bridge
    // is what binds, exactly as main() computes it with rangeBase.
    treeMatch: false, contentMatch,
    agentTokens: DEFAULT_AGENT_NAME_TOKENS,
    landedRange: { shape: "rebase", base: RL_BASE, head: RL_TIP, commits: landed },
  };
}

test("§7 AC1: a six-commit rebase landing with a real approval and per-commit valid records concludes GREEN", () => {
  const r = analyzePostMerge(rlCtx());
  assert.deepEqual(r.findings.filter((f) => f.severity === "error"), [], JSON.stringify(r.findings));
  const notice = r.findings.find((f) => f.code === "rebase-landing");
  assert.ok(notice && notice.severity === "notice", JSON.stringify(r.findings));
  assert.match(notice.message, /6-commit rebase landing/);
  assert.deepEqual(r.landing, { shape: "rebase", base: RL_BASE, head: RL_TIP, commits: 6 });
});

test("§7 AC1 (the bug): the same landing WITHOUT the range binding is a content-mismatch by construction", () => {
  // What the push arm saw before ci#94: the tip's own one-commit diff compared
  // against the PR's six-commit reviewed change => contentMatch false.
  const r = analyzePostMerge({ ...rlCtx({ contentMatch: false }), landedRange: null });
  assert.ok(r.findings.some((f) => f.code === "content-mismatch"), JSON.stringify(r.findings));
  assert.equal(r.landing ?? null, null, "no landing was classified, so nothing about the old path changed");
});

test("§7 AC1 FAIL-CLOSED: a TAMPERED rebased range still reds — the range must re-derive the reviewed change", () => {
  const r = analyzePostMerge(rlCtx({ contentMatch: false }));
  assert.ok(r.findings.some((f) => f.code === "content-mismatch"), JSON.stringify(r.findings));
  assert.equal(r.findings.filter((f) => f.code === "content-mismatch").length, 1,
    "the range's physical binding is ONE fact, reported once — not once per landed commit");
});

test("§7 each landed commit's OWN record is judged: a sibling with no verification arm reds, attributed to it", () => {
  const commits = [1, 2, 3, 4, 5, 6].map((i) => ({
    sha: i === 6 ? RL_TIP : rlSha(`c${i}`),
    message: i === 3 ? ["record: no arm at all", "", "Assisted-by: Claude Code (claude-opus-5)"].join("\n") : rlRepairMsg(i),
    changedFiles: ["src/repair.ts"], ...RL_AGENT,
  }));
  const r = analyzePostMerge(rlCtx({ commits }));
  const bad = r.findings.filter((f) => f.code === "no-record");
  assert.equal(bad.length, 1, JSON.stringify(r.findings));
  assert.match(bad[0].message, new RegExp(`^landed commit ${rlSha("c3").slice(0, 8)}: `), bad[0].message);
});

test("§7 check 5 per-commit: an AGENT-authored landed commit carrying 'Assisted-by: none' reds, naming that commit", () => {
  const commits = [1, 2, 3, 4, 5, 6].map((i) => ({
    sha: i === 6 ? RL_TIP : rlSha(`c${i}`),
    message: i === 2 ? rlRepairMsg(i, { assisted: "Assisted-by: none" }) : rlRepairMsg(i),
    changedFiles: ["src/repair.ts"], ...RL_AGENT,
  }));
  const r = analyzePostMerge(rlCtx({ commits }));
  const f = r.findings.filter((x) => x.code === "agent-commit-no-assisted");
  assert.equal(f.length, 1, JSON.stringify(r.findings));
  assert.match(f[0].message, new RegExp(`^landed commit ${rlSha("c2").slice(0, 8)}: this landed commit is authored/committed by a known agent`), f[0].message);
});

test("§7 check 5 is NOT the squash aggregate rule here: a HUMAN tip carrying a truthful 'none' stays green", () => {
  const commits = [1, 2, 3, 4, 5, 6].map((i) => ({
    sha: i === 6 ? RL_TIP : rlSha(`c${i}`),
    message: i === 6 ? rlRepairMsg(i, { assisted: "Assisted-by: none" }) : rlRepairMsg(i),
    changedFiles: ["src/repair.ts"],
    ...(i === 6 ? RL_HUMAN : RL_AGENT),
  }));
  const r = analyzePostMerge(rlCtx({ commits }));
  assert.deepEqual(r.findings.filter((f) => f.severity === "error"), [],
    "the tip's own record answers for the tip's own authorship; the agent siblings carry their own records");
  // The squash rule (one record answering for the whole source range) still reds
  // exactly this record when the landing IS a squash.
  const asSquash = analyzePostMerge({
    ...rlCtx({ commits }), landedRange: null, contentMatch: true,
    message: rlRepairMsg(6, { assisted: "Assisted-by: none" }),
    rangeIdentities: [{ sha: rlSha("c1"), ...RL_AGENT }],
  });
  assert.ok(asSquash.findings.some((f) => f.code === "agent-commit-no-assisted" && /squash range/.test(f.message)),
    JSON.stringify(asSquash.findings));
});

test("§7 FAIL-CLOSED: a sibling's FABRICATED Reviewed-by reds — the landing shares the PR's real approvals", () => {
  const commits = [1, 2, 3, 4, 5, 6].map((i) => ({
    sha: i === 6 ? RL_TIP : rlSha(`c${i}`),
    message: i === 4
      ? rlRepairMsg(i, { arm: "Reviewed-by: Someone Else <nobody@cinatra.ai> (@nobody, tier=maintainer)" })
      : rlRepairMsg(i),
    changedFiles: ["src/repair.ts"], ...RL_AGENT,
  }));
  const r = analyzePostMerge(rlCtx({ commits }));
  const f = r.findings.filter((x) => x.code === "reviewed-by-fabricated");
  assert.equal(f.length, 1, JSON.stringify(r.findings));
  assert.match(f[0].message, new RegExp(`^landed commit ${rlSha("c4").slice(0, 8)}: Reviewed-by @nobody`), f[0].message);
});

test("§7 high-risk is judged per landed commit, on that commit's OWN surface (what the re-verify path will judge it on)", () => {
  const commits = [1, 2, 3, 4, 5, 6].map((i) => ({
    sha: i === 6 ? RL_TIP : rlSha(`c${i}`),
    // commit 5 touches a high-risk path and carries the GATE arm only.
    message: i === 5
      ? ["record: wire the workflow", "", "Assisted-by: Claude Code (claude-opus-5)", "Gate-suite: cinatra-core@2026.08", "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)"].join("\n")
      : rlRepairMsg(i),
    changedFiles: i === 5 ? [".github/workflows/ci.yml"] : ["src/repair.ts"],
    ...RL_AGENT,
  }));
  const r = analyzePostMerge(rlCtx({ commits }));
  const hr = r.findings.filter((f) => f.code === "high-risk-without-maintainer");
  assert.equal(hr.length, 1, JSON.stringify(r.findings.map((f) => f.code)));
  assert.match(hr[0].message, new RegExp(`^landed commit ${rlSha("c5").slice(0, 8)}: high-risk change`), hr[0].message);
  // ...and the SAME commit with a maintainer arm on its own record is accepted.
  const fixed = commits.map((c, idx) => (idx === 4 ? { ...c, message: rlRepairMsg(5) } : c));
  assert.deepEqual(analyzePostMerge(rlCtx({ commits: fixed })).findings.filter((f) => f.severity === "error"), []);
});

test("§7 the landing is disclosed ONCE, and the per-commit passes never recurse", () => {
  const r = analyzePostMerge(rlCtx());
  assert.equal(r.findings.filter((f) => f.code === "rebase-landing").length, 1, JSON.stringify(r.findings));
});

test("§7 SQUASH / SINGLE-COMMIT byte-identity: a landing that classified as 'single' changes nothing", () => {
  const base = { ...rlCtx(), landedRange: null, rangeIdentities: [{ sha: rlSha("c1"), ...RL_AGENT }] };
  const withSingle = analyzePostMerge({ ...base, landedRange: classifyLandedShape({ mergedSha: RL_TIP, prMergeCommitSha: rlSha("dead"), prCommitMessages: rlReviewed(), landedChain: rlChain() }) });
  const without = analyzePostMerge(base);
  assert.deepEqual(withSingle.findings, without.findings, "a 'single' classification is inert — no §7 line runs");
  assert.equal(withSingle.landing ?? null, null);
  assert.ok(!without.findings.some((f) => String(f.code).startsWith("rebase-")));
});

test("§7 the §6 re-verify path still governs a rebase tip's record, and the siblings are judged in that verdict", () => {
  const commits = [1, 2, 3, 4, 5, 6].map((i) => ({
    sha: i === 6 ? RL_TIP : rlSha(`c${i}`),
    message: i === 3 ? ["record: no arm at all", "", "Assisted-by: Claude Code (claude-opus-5)"].join("\n") : rlRepairMsg(i),
    changedFiles: ["src/repair.ts"], ...RL_AGENT,
  }));
  const ctx = {
    ...rlCtx({ commits, message: ["feat: the tip", "", "Assisted-by: Claude Code (claude-opus-5)"].join("\n") }),  // tip: no arm => invalid
    treeMatch: true, correctionDiscovery: true, targetSha: RL_TIP,
    correctionCandidates: [{ sha: rlSha("f1"), message: [`record: restate the record for the tip`, "", "Assisted-by: Claude Code (claude-opus-5)", RL_MAINTAINER, `Correction-for: ${RL_TIP}`].join("\n") }],
  };
  const r = analyzePostMerge(ctx);
  assert.equal(r.governedBy, rlSha("f1"), JSON.stringify(r.findings));
  // the correction repairs the TIP's record; the broken SIBLING is still reported.
  assert.ok(r.findings.some((f) => f.code === "no-record" && f.message.startsWith(`landed commit ${rlSha("c3").slice(0, 8)}:`)),
    JSON.stringify(r.findings.map((f) => `${f.code}:${f.message.slice(0, 40)}`)));
  assert.deepEqual(r.landing, { shape: "rebase", base: RL_BASE, head: RL_TIP, commits: 6 });
});

// ---- the collector + the range binding against REAL git (the ci#94 fixture) ----

/**
 * The live cinatra#2709 landing, reproduced: six repair commits reviewed on a
 * branch, main moves on underneath them, and the PR is REBASE-merged so all six
 * land as first-parent commits with the last one reported as merge_commit_sha.
 */
function rlRealLanding({ tamperAt = 0 } = {}) {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
  g("add", "-A"); g("commit", "-q", "-m", "chore: base");
  const forkPoint = g("rev-parse", "HEAD").stdout.trim();

  // the reviewed branch: six repair commits, each with its own record
  g("checkout", "-q", "-b", "repair");
  for (let i = 1; i <= 6; i += 1) {
    fs.writeFileSync(path.join(dir, `repair-${i}.txt`), `repair ${i}\n`);
    g("add", "-A"); g("commit", "-q", "-m", rlRepairMsg(i));
  }
  const prHead = g("rev-parse", "HEAD").stdout.trim();
  const reviewedMessages = g("log", "--reverse", "--format=%B%x00", `${forkPoint}..HEAD`)
    .stdout.split("\0").map((s) => s.replace(/^\n+|\n+$/g, "")).filter(Boolean);

  // main moves on underneath the branch — this is what makes tree(tip) differ
  // from tree(reviewed head) and forces the CONTENT bridge to decide.
  g("checkout", "-q", "main");
  fs.writeFileSync(path.join(dir, "moved.txt"), "main moved on\n");
  g("add", "-A"); g("commit", "-q", "-m", "chore: main moves on");
  const movedBase = g("rev-parse", "HEAD").stdout.trim();

  // GitHub's "Rebase and merge": the six commits are replayed onto the moved
  // base, messages verbatim, and main fast-forwards to the last of them.
  g("checkout", "-q", "-b", "landed", movedBase);
  for (let i = 1; i <= 6; i += 1) {
    const extra = i === tamperAt ? "and one line nobody reviewed\n" : "";
    fs.writeFileSync(path.join(dir, `repair-${i}.txt`), `repair ${i}\n${extra}`);
    g("add", "-A"); g("commit", "-q", "-m", rlRepairMsg(i));
  }
  g("checkout", "-q", "main");
  g("merge", "-q", "--ff-only", "landed");
  const tip = g("rev-parse", "HEAD").stdout.trim();
  return { dir, g, forkPoint, prHead, reviewedMessages, movedBase, tip };
}

test("§7 REGRESSION (cinatra#2709): six rebased commits bind over the RANGE — the single-commit comparison cannot", () => {
  const { dir, prHead, reviewedMessages, movedBase, tip } = rlRealLanding();
  // What the push arm did before ci#94: the tip's OWN diff vs the reviewed change.
  assert.equal(resolveContentMatch({ commit: tip, reviewedHeadSha: prHead, cwd: dir }), false,
    "one landed commit's change can never equal a six-commit reviewed change — the mismatch was by construction");
  // What it does now: the whole landed range vs the whole reviewed change.
  assert.equal(resolveContentMatch({ commit: tip, reviewedHeadSha: prHead, rangeBase: movedBase, cwd: dir }), true,
    "the six landed commits carry exactly the reviewed change, replayed on a moved base");

  // ...and the shape is classified from real first-parent facts, not assumed.
  const { chain } = collectLandedChain({ commit: tip, depth: reviewedMessages.length + 1, cwd: dir });
  const landing = classifyLandedShape({ mergedSha: tip, prMergeCommitSha: tip, prCommitMessages: reviewedMessages, landedChain: chain });
  assert.equal(landing.shape, "rebase", landing.reason);
  assert.equal(landing.base, movedBase);
  assert.equal(landing.head, tip);
  assert.equal(landing.commits.length, 6);
  assert.equal(landing.commits[5].sha, tip, "oldest-first: the pushed commit is last");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§7 REGRESSION FAIL-CLOSED: a TAMPERED rebased range (one commit's content altered) does NOT bind", () => {
  const { dir, prHead, reviewedMessages, movedBase, tip } = rlRealLanding({ tamperAt: 3 });
  const { chain } = collectLandedChain({ commit: tip, depth: reviewedMessages.length + 1, cwd: dir });
  // The messages are verbatim, so the SHAPE still classifies — the shape test
  // decides WHICH change is compared, never whether it matches.
  assert.equal(classifyLandedShape({ mergedSha: tip, prMergeCommitSha: tip, prCommitMessages: reviewedMessages, landedChain: chain }).shape, "rebase");
  assert.equal(resolveContentMatch({ commit: tip, reviewedHeadSha: prHead, rangeBase: movedBase, cwd: dir }), false,
    "a line nobody reviewed changes the range's fingerprint — the landing does not bind");
  // ...and that is what the arm reports.
  const r = analyzePostMerge({
    ...rlCtx({ contentMatch: false }),
    landedRange: { shape: "rebase", base: movedBase, head: tip, commits: chain.slice(0, 6).reverse().map((c) => ({ ...c, changedFiles: ["src/repair.ts"] })) },
  });
  assert.ok(r.findings.some((f) => f.code === "content-mismatch"), JSON.stringify(r.findings));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§7 collectLandedChain: first-parent, newest-first, with parent counts, identities and verbatim messages", () => {
  const { dir, g, movedBase, tip } = rlRealLanding();
  const { chain, reason } = collectLandedChain({ commit: tip, depth: 7, cwd: dir });
  assert.equal(reason, null);
  assert.equal(chain.length, 7, "six landed commits plus the commit they landed on");
  assert.equal(chain[0].sha, tip);
  assert.equal(chain[6].sha, movedBase);
  assert.ok(chain.every((c) => c.parentCount === 1));
  assert.equal(chain[0].message, rlRepairMsg(6), "the message is carried verbatim (it is the record)");
  assert.equal(chain[0].authorEmail, "sandro@cinatra.ai");
  // the walk is bounded from the TIP (the landed set is the NEWEST commits)
  assert.equal(collectLandedChain({ commit: tip, depth: 3, cwd: dir }).chain.length, 3);
  // a merge commit's parent count REACHES the caller (it is what disproves a rebase)
  g("checkout", "-q", "-b", "side", movedBase);
  fs.writeFileSync(path.join(dir, "side.txt"), "side\n");
  g("add", "-A"); g("commit", "-q", "-m", "chore: side");
  g("checkout", "-q", "main");
  g("merge", "-q", "--no-ff", "side", "-m", "Merge side into main");
  const merged = collectLandedChain({ commit: g("rev-parse", "HEAD").stdout.trim(), depth: 2, cwd: dir });
  assert.equal(merged.chain[0].parentCount, 2, "merge commits are NOT filtered away here");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§7 collectLandedChain: never throws — a bad commit/depth returns an empty chain with a reason", () => {
  const { dir } = tmpRepo();
  assert.equal(collectLandedChain({ commit: "f".repeat(40), depth: 5, cwd: dir }).chain.length, 0);
  assert.match(collectLandedChain({ commit: "f".repeat(40), depth: 5, cwd: dir }).reason, /git log --first-parent/);
  assert.match(collectLandedChain({ commit: "HEAD", depth: 0, cwd: dir }).reason, /non-positive walk depth/);
  assert.match(collectLandedChain({ cwd: dir }).reason, /no commit given/);
  // and the walk is bounded by the API cap even when a caller asks for more
  assert.ok(PR_COMMITS_API_CAP >= 250);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- the push arm END-TO-END: the CLI, a real rebase landing, a stub `gh` ----

/**
 * A `gh` stand-in on PATH so the CLI's own client (which shells out to `gh api`)
 * can be driven offline. It answers exactly the endpoints the post-merge arm
 * calls, in the `--paginate --slurp` shape the real client parses (a top-level
 * array of per-page bodies for the paginated ones).
 */
function rlStubGh(dir, { pr, reviews, prCommits }) {
  const bin = path.join(dir, "stub-bin");
  fs.mkdirSync(bin, { recursive: true });
  const script = `#!/usr/bin/env node
const endpoint = process.argv[process.argv.length - 1];
const pr = ${JSON.stringify(pr)};
const reviews = ${JSON.stringify(reviews)};
const prCommits = ${JSON.stringify(prCommits)};
// \`gh api -i\` (the paged reads) answers the status line and headers first; no Link header = the last page.
const send = (v) => { process.stdout.write((process.argv.includes("-i") ? "HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n" : "") + JSON.stringify(v)); process.exit(0); };
// §5d: the head-arrival reading of the approval. The pull request names its head branch and
// head repository, and the head was pushed (its only reading) before every fixture review.
const pushed = "2026-07-01T00:00:00Z", headRef = "feature/repair";
const withHead = { merged_at: null, ...pr, head: { ref: headRef, repo: { full_name: "cinatra-ai/cinatra" }, ...pr.head },
  base: { ref: "main", repo: { full_name: "cinatra-ai/cinatra" } } };
if (/\\/git\\/commits\\/[0-9a-f]{40}$/.test(endpoint)) send({ sha: endpoint.split("/").pop(), committer: { date: pushed } });
if (/\\/commits\\/[0-9a-f]{40}\\/check-suites\\?/.test(endpoint)) send({ total_count: 0, check_suites: [] });
if (/\\/issues\\/\\d+\\/timeline\\?per_page=100$/.test(endpoint)) send([]);
if (/\\/activity\\?ref=refs\\/heads\\/feature\\/repair&direction=desc&per_page=100$/.test(endpoint)) send([{ activity_type: "push", ref: "refs/heads/" + headRef, timestamp: pushed, before: "1".repeat(40), after: pr.head.sha }]);
if (/\\/commits\\/[0-9a-f]+\\/pulls$/.test(endpoint)) send([[withHead]]);
if (/\\/pulls\\/\\d+$/.test(endpoint)) send(withHead);
if (/\\/pulls\\/\\d+\\/reviews$/.test(endpoint)) send([reviews]);
if (/\\/pulls\\/\\d+\\/commits$/.test(endpoint)) send([prCommits]);
if (/\\/collaborators\\/[^/]+\\/permission$/.test(endpoint)) send({ permission: "admin" });
if (/\\/check-runs/.test(endpoint)) send([{ total_count: 0, check_runs: [] }]);
process.stderr.write("stub gh: unexpected endpoint " + endpoint + "\\n");
process.exit(1);
`;
  fs.writeFileSync(path.join(bin, "gh"), script, { mode: 0o755 });
  return bin;
}

function rlRunPushArm(dir, bin, sha) {
  const res = spawnSync("node", [
    GATE, "--arm", "post-merge", "--mode", "enforce", "--format", "json",
    "--repo", "cinatra-ai/cinatra", "--commit", sha, "--gate-arm-wait-ms", "0",
    "--high-risk-defaults", path.join(import.meta.dirname, "..", "..", "config", "high-risk-defaults.json"),
  ], {
    cwd: dir, encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_ACTIONS: "", GITHUB_REPOSITORY: "cinatra-ai/cinatra", GH_TOKEN: "stub" },
  });
  return { res, report: res.stdout ? JSON.parse(res.stdout) : null };
}

test("§7 PUSH ARM (ci#94 AC1): a six-commit rebase merge concludes GREEN end-to-end, in ENFORCE", () => {
  const { dir, g, prHead, movedBase, tip } = rlRealLanding();
  const prCommits = g("log", "--reverse", "--format=%H%x1f%B%x00", `${movedBase}..${tip}`).stdout
    .split("\0").map((r) => r.replace(/^\n+/, "")).filter(Boolean)
    .map((r) => {
      const [, message] = [r.slice(0, r.indexOf("\x1f")), r.slice(r.indexOf("\x1f") + 1).replace(/\n+$/, "")];
      // the PR's SOURCE commits: same messages, pre-rebase shas + identities
      return { sha: "0".repeat(40), commit: { message, author: { name: "cinatra-agent-bot[bot]", email: "293224031+cinatra-agent-bot[bot]@users.noreply.github.com" }, committer: { name: "cinatra-agent-bot[bot]", email: "293224031+cinatra-agent-bot[bot]@users.noreply.github.com" } } };
    });
  const bin = rlStubGh(dir, {
    pr: { number: 2709, merged: true, merge_commit_sha: tip, head: { sha: prHead }, user: { login: "cinatra-agent-bot" }, body: "" },
    reviews: [{ id: 7000023, user: { login: "groganz" }, state: "APPROVED", commit_id: prHead, submitted_at: "2026-08-13T10:00:00Z" }],
    prCommits,
  });

  const { res, report } = rlRunPushArm(dir, bin, tip);
  assert.equal(res.status, 0, `expected GREEN; stderr=${res.stderr}\n${res.stdout}`);
  assert.equal(report.apiSkippedReason, null, res.stderr);
  assert.deepEqual(report.findings.filter((f) => f.severity === "error"), [], JSON.stringify(report.findings, null, 1));
  assert.deepEqual(report.landing, { shape: "rebase", base: movedBase, head: tip, commits: 6 });
  assert.ok(report.findings.some((f) => f.code === "rebase-landing"), JSON.stringify(report.findings));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§7 PUSH ARM FAIL-CLOSED: the same landing with one commit's content tampered still reds", () => {
  const { dir, g, prHead, movedBase, tip } = rlRealLanding({ tamperAt: 4 });
  // The REVIEWED set is the untampered branch; the landed set carries the extra
  // line. Messages are verbatim either way, so only the content can tell.
  const prCommits = g("log", "--reverse", "--format=%B%x00", `${movedBase}..${tip}`).stdout
    .split("\0").map((s) => s.replace(/^\n+|\n+$/g, "")).filter(Boolean)
    .map((message) => ({ sha: "0".repeat(40), commit: { message, author: { name: "Sandro Groganz", email: "sandro@cinatra.ai" }, committer: { name: "Sandro Groganz", email: "sandro@cinatra.ai" } } }));
  const bin = rlStubGh(dir, {
    pr: { number: 2709, merged: true, merge_commit_sha: tip, head: { sha: prHead }, user: { login: "cinatra-agent-bot" }, body: "" },
    reviews: [{ id: 7000024, user: { login: "groganz" }, state: "APPROVED", commit_id: prHead, submitted_at: "2026-08-13T10:00:00Z" }],
    prCommits,
  });

  const { res, report } = rlRunPushArm(dir, bin, tip);
  assert.equal(res.status, 1, `expected a RED enforce verdict; stdout=${res.stdout}`);
  assert.ok(report.findings.some((f) => f.code === "content-mismatch"), JSON.stringify(report.findings));
  assert.equal(report.landing.shape, "rebase", "the shape still classifies — it decides WHICH change is compared, not whether it matches");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§7 PUSH ARM: a SQUASH landing of the same PR is bound exactly as before (report.landing stays null)", () => {
  const { dir, g, forkPoint, prHead, reviewedMessages, movedBase } = rlRealLanding();
  // GitHub's squash: ONE commit on the moved base carrying the whole change and a
  // synthesized message.
  g("checkout", "-q", "-b", "squashed", movedBase);
  g("checkout", "-q", prHead, "--", ".");
  for (let i = 1; i <= 6; i += 1) fs.writeFileSync(path.join(dir, `repair-${i}.txt`), `repair ${i}\n`);
  g("add", "-A");
  g("commit", "-q", "-m", ["feat: the whole repair (#2709)", "", "Assisted-by: Claude Code (claude-opus-5)", RL_MAINTAINER].join("\n"));
  const squash = g("rev-parse", "HEAD").stdout.trim();
  const prCommits = reviewedMessages.map((message) => ({ sha: "0".repeat(40), commit: { message, author: { name: "Sandro Groganz", email: "sandro@cinatra.ai" }, committer: { name: "Sandro Groganz", email: "sandro@cinatra.ai" } } }));
  const bin = rlStubGh(dir, {
    pr: { number: 2709, merged: true, merge_commit_sha: squash, head: { sha: prHead }, user: { login: "cinatra-agent-bot" }, body: "" },
    reviews: [{ id: 7000025, user: { login: "groganz" }, state: "APPROVED", commit_id: prHead, submitted_at: "2026-08-13T10:00:00Z" }],
    prCommits,
  });

  const { res, report } = rlRunPushArm(dir, bin, squash);
  assert.equal(res.status, 0, `expected GREEN; stderr=${res.stderr}\n${res.stdout}`);
  assert.equal(report.landing, null, "a squash is not a rebase landing — §7 never engages");
  assert.ok(!report.findings.some((f) => f.code === "rebase-landing"));
  assert.deepEqual(report.findings.filter((f) => f.severity === "error"), [], JSON.stringify(report.findings));
  assert.ok(forkPoint);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- the push arm END-TO-END on a squash of a change above 1 MiB ----------------

function lcRunSquash(landedText) {
  const { dir, reviewedHead, land } = lcRepo({ files: { "large.txt": lcText() } });
  const squash = land({ "large.txt": landedText }, ["feat: a large change (#1)", "", "Assisted-by: none", RL_MAINTAINER].join("\n"));
  const author = { name: "Sandro Groganz", email: "sandro@cinatra.ai" };
  const bin = rlStubGh(dir, {
    pr: { number: 1, merged: true, merge_commit_sha: squash, head: { sha: reviewedHead }, user: { login: "cinatra-agent-bot" }, body: "" },
    reviews: [{ id: 7000026, user: { login: "groganz" }, state: "APPROVED", commit_id: reviewedHead, submitted_at: "2026-10-01T10:00:00Z" }],
    prCommits: [{ sha: "0".repeat(40), commit: { message: "pr: the change", author, committer: author } }],
  });
  return { dir, ...rlRunPushArm(dir, bin, squash) };
}

test("§5 PUSH ARM: a squash of a change above 1 MiB, landed one disjoint commit behind its reviewed head, concludes GREEN in ENFORCE", () => {
  const { dir, res, report } = lcRunSquash(lcText());
  assert.deepEqual(report.findings.filter((f) => f.severity === "error"), [], JSON.stringify(report.findings));
  assert.equal(res.status, 0, `expected GREEN; stderr=${res.stderr}\n${res.stdout}`);
  assert.equal(report.apiSkippedReason, null, res.stderr);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§5 PUSH ARM FAIL-CLOSED: the same squash with one line of the large change different reds with content-mismatch", () => {
  const { dir, res, report } = lcRunSquash(lcText().replace("added line 15000 of", "added line 15000 CHANGED of"));
  assert.ok(report.findings.some((f) => f.code === "content-mismatch"), JSON.stringify(report.findings));
  assert.ok(!report.findings.some((f) => f.code === "tree-mismatch"), JSON.stringify(report.findings));
  assert.equal(res.status, 1, `expected a RED enforce verdict; stdout=${res.stdout}`);
  fs.rmSync(dir, { recursive: true, force: true });
});


// =========================================================================
// QUEUE ARM (merge_group) — engineering#658 item 2.
//
// The group's pull request is resolved from data that BINDS it to this group:
// the merge-group head's PARENTS and the queue's pull-request list. Everything
// the arm then judges — the approved head at enqueue, the approval's standing,
// the verification-boundary record (parsed by the SAME parser the pre-merge arm
// uses) and the queue candidate (the group head's tree equals the queued head
// merged onto the group's base) — hangs off that binding, so missing or
// ambiguous membership FAILS CLOSED rather than picking a pull request.
// =========================================================================

const Q_BASE = "1".repeat(40);   // the merge group's base
const Q_HEAD = "2".repeat(40);   // the queued pull request's head at enqueue
const Q_HEAD2 = "3".repeat(40);  // a second queued pull request's head
const Q_GROUP = "4".repeat(40);  // the merge-group head commit
const Q_OLD = "5".repeat(40);    // the head an approval was cast on, since moved

const Q_REVIEWED_LINE = "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)";

function qDeclared(body) { return parseTrailers(body); }

function qBaseCtx(over = {}) {
  return {
    changedFiles: ["src/x.ts"], rangeIdentities: [], messageBySha: {},
    defaults: DEFAULTS_OK, repoSuite: null, apiBound: true,
    prAuthorLogin: "cinatra-agent-bot", permissionByLogin: { groganz: "admin" },
    queueCandidate: { ok: true },
    ...over,
  };
}

function qDelegatedCtx() {
  const f = delegatedFixture(), delegation = f.check(), t = f.receipt.target;
  assert.equal(delegation.ok, true);
  return qBaseCtx({
    changedFiles: [".github/workflows/check.yml"], reviews: [], approverLogins: [],
    reviewedHeadSha: t.headSha, delegationRequested: true, delegation,
    membership: resolveQueuedPr({ groupHeadSha: Q_GROUP, parents: [t.base.sha, t.headSha], queuePulls: [f.pr] }),
    queueCandidate: { ok: true, groupTree: t.mergeTree, expectedTree: t.mergeTree },
    queueBinding: { repository: t.repository, baseSha: t.base.sha, parents: [t.base.sha, t.headSha],
      headIsCheckout: true, pulls: [structuredClone(f.pr)], pr: structuredClone(f.pr), finalPr: structuredClone(f.pr) },
  });
}
test("QUEUE delegated authority accepts the authenticated exact frozen candidate without inventing a review", () => {
  const ctx = qDelegatedCtx();
  assert.deepEqual(analyzeMergeGroup(ctx).findings, []);
  assert.deepEqual(ctx.reviews, []);
  assert.equal(ctx.approvedHeadCheck, undefined);
});
test("QUEUE delegated authority refuses unrelated or incomplete group binding even with a real review", () => {
  const changes = {
    unauthenticated: c => { c.delegation = { ok: false, reasons: ["untrusted"] }; },
    offline: c => { c.apiBound = false; },
    missing: c => { delete c.queueBinding; },
    repository: c => { c.queueBinding.repository = "other/repository"; },
    number: c => { c.queueBinding.pr.number++; },
    head: c => { c.queueBinding.pr.head.sha = Q_OLD; },
    branch: c => { c.queueBinding.pr.head.ref = "other"; },
    baseRef: c => { c.queueBinding.pr.base.ref = "release/other"; },
    baseSha: c => { c.queueBinding.baseSha = Q_OLD; },
    oldParents: c => { c.queueBinding.parents[0] = Q_OLD; },
    extraParent: c => { c.queueBinding.parents.push(Q_OLD); },
    otherCheckout: c => { c.queueBinding.headIsCheckout = false; },
    hiddenPull: c => { c.queueBinding.pulls.push({ number: 8, head: { sha: Q_OLD } }); },
    multipleCandidates: c => { c.membership.candidates.push({ number: 8 }); },
    groupTree: c => { c.queueCandidate.groupTree = Q_OLD; },
    expectedTree: c => { c.queueCandidate.expectedTree = Q_OLD; },
    headRace: c => { c.queueBinding.finalPr.head.sha = Q_OLD; },
    bodyRace: c => { c.queueBinding.finalPr.body += " changed"; },
    commentsRace: c => { c.queueBinding.finalPr.comments++; },
  };
  for (const [name, change] of Object.entries(changes)) {
    const ctx = qDelegatedCtx(); change(ctx); ctx.approvedHeadCheck = { ok: true };
    const result = analyzeMergeGroup(ctx);
    assert.ok(result.findings.some(f => f.code === "queue-approved-head"), name);
    assert.ok(result.findings.some(f => f.code === "merge-authorization-unverifiable"), name);
  }
});
test("QUEUE delegated authority binds positive numeric repository IDs on initial and final PR reads", () => {
  for (const read of ["pr", "finalPr"]) {
    for (const side of ["head", "base"]) {
      for (const id of [124, "123", 0, -1, null, undefined, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        const ctx = qDelegatedCtx(); ctx.queueBinding[read][side].repo.id = id;
        assert.ok(analyzeMergeGroup(ctx).findings.some(f => f.code === "queue-approved-head"), `${read}.${side}: ${id}`);
      }
    }
  }
});
test("QUEUE delegated authority preserves claimed gate failures and fabricated-review refusals", () => {
  const ctx = qDelegatedCtx();
  assert.ok(analyzeMergeGroup({ ...ctx, declaredGateArm: gateParsed(), suiteFile: SUITE_FILE,
    checkRuns: [{ name: "ci / build-test", status: "completed", conclusion: "failure" }] }).findings.some(f => f.code === "gate-suite-fabricated"));
  assert.ok(analyzeMergeGroup({ ...ctx, declaredReviewedBy: [{ login: "invented", tier: "maintainer" }] })
    .findings.some(f => f.code === "reviewed-by-fabricated"));
});

test("QUEUE ARM: a group with exactly ONE queued pull request whose approved head, approval and record hold is CLEAN", () => {
  const membership = resolveQueuedPr({
    groupHeadSha: Q_GROUP,
    parents: [Q_BASE, Q_HEAD],
    queuePulls: [{ number: 42, head: { sha: Q_HEAD } }],
  });
  assert.equal(membership.status, "resolved");
  assert.equal(membership.number, 42);
  assert.equal(membership.headAtEnqueue, Q_HEAD, "the head at enqueue is the group head's parent, never the live PR head");

  const reviews = [{ id: 7000027, user: { login: "groganz" }, state: "APPROVED", commit_id: Q_HEAD, submitted_at: "2026-09-09T10:00:00Z" }];
  const approvedHeadCheck = verifyQueuedApprovedHead({
    headAtEnqueue: membership.headAtEnqueue, reviews,
    prAuthorLogin: "cinatra-agent-bot", permissionByLogin: { groganz: "admin" },
  });
  assert.ok(approvedHeadCheck.ok, JSON.stringify(approvedHeadCheck));

  const declared = qDeclared(["Assisted-by: none", Q_REVIEWED_LINE].join("\n"));
  const r = analyzeMergeGroup(qBaseCtx({
    membership, approvedHeadCheck, reviews, approverLogins: ["groganz"],
    reviewedHeadSha: membership.headAtEnqueue, declaredReviewedBy: declared.reviewed,
  }));
  assert.deepEqual(r.findings.filter((f) => f.severity === "error"), [], JSON.stringify(r.findings));
});

test("QUEUE ARM: a group whose pull request head MOVED AFTER the approval FAILS", () => {
  const membership = resolveQueuedPr({
    groupHeadSha: Q_GROUP,
    parents: [Q_BASE, Q_HEAD],
    queuePulls: [{ number: 42, head: { sha: Q_HEAD } }],
  });
  assert.equal(membership.status, "resolved");
  // the approval was cast on Q_OLD; the enqueued head is Q_HEAD.
  const reviews = [{ id: 7000028, user: { login: "groganz" }, state: "APPROVED", commit_id: Q_OLD, submitted_at: "2026-09-09T10:00:00Z" }];
  const approvedHeadCheck = verifyQueuedApprovedHead({
    headAtEnqueue: membership.headAtEnqueue, reviews,
    prAuthorLogin: "cinatra-agent-bot", permissionByLogin: { groganz: "admin" },
  });
  assert.equal(approvedHeadCheck.ok, false);
  const r = analyzeMergeGroup(qBaseCtx({
    membership, approvedHeadCheck, reviews, approverLogins: ["groganz"],
    reviewedHeadSha: membership.headAtEnqueue,
  }));
  const f = r.findings.find((x) => x.code === "queue-approved-head");
  assert.ok(f, JSON.stringify(r.findings));
  assert.equal(f.severity, "error");
  assert.match(f.message, /moved after the approval/);
});

test("QUEUE ARM: a group with TWO candidate pull requests FAILS CLOSED (never picks one)", () => {
  const membership = resolveQueuedPr({
    groupHeadSha: Q_GROUP,
    parents: [Q_BASE, Q_HEAD, Q_HEAD2],
    queuePulls: [{ number: 42, head: { sha: Q_HEAD } }, { number: 43, head: { sha: Q_HEAD2 } }],
  });
  assert.equal(membership.status, "ambiguous");
  assert.equal(membership.number, null, "an ambiguous group must not resolve to a pull request");
  const r = analyzeMergeGroup(qBaseCtx({ membership }));
  const f = r.findings.find((x) => x.code === "queue-membership-ambiguous");
  assert.ok(f, JSON.stringify(r.findings));
  assert.equal(f.severity, "error");
  assert.match(f.message, /#42/);
  assert.match(f.message, /#43/);
});

test("QUEUE ARM: a group whose pull request cannot be bound at all FAILS CLOSED", () => {
  // the queue list carries a pull request whose head is NOT a parent of the
  // group head — no binding, so nothing is assumed.
  const membership = resolveQueuedPr({
    groupHeadSha: Q_GROUP,
    parents: [Q_BASE, Q_HEAD],
    queuePulls: [{ number: 99, head: { sha: Q_HEAD2 } }],
  });
  assert.equal(membership.status, "unresolved");
  assert.equal(membership.number, null);
  const r = analyzeMergeGroup(qBaseCtx({ membership }));
  assert.ok(r.findings.some((x) => x.code === "queue-membership-unresolved"), JSON.stringify(r.findings));
  // an empty parent list or an empty queue list is likewise unresolved.
  assert.equal(resolveQueuedPr({ groupHeadSha: Q_GROUP, parents: [], queuePulls: [{ number: 42, head: { sha: Q_HEAD } }] }).status, "unresolved");
  assert.equal(resolveQueuedPr({ groupHeadSha: Q_GROUP, parents: [Q_BASE, Q_HEAD], queuePulls: [] }).status, "unresolved");
});

test("QUEUE ARM: a record that is PROOF-FAILED (a required context concluded non-success) FAILS with the pre-merge arm's own finding code", () => {
  const membership = resolveQueuedPr({
    groupHeadSha: Q_GROUP, parents: [Q_BASE, Q_HEAD],
    queuePulls: [{ number: 42, head: { sha: Q_HEAD } }],
  });
  const reviews = [{ id: 7000029, user: { login: "groganz" }, state: "APPROVED", commit_id: Q_HEAD, submitted_at: "2026-09-09T10:00:00Z" }];
  const approvedHeadCheck = verifyQueuedApprovedHead({
    headAtEnqueue: membership.headAtEnqueue, reviews,
    prAuthorLogin: "cinatra-agent-bot", permissionByLogin: { groganz: "admin" },
  });
  // the record declares the gate arm; one required context concluded failure.
  const checkRuns = [
    { name: "source-leak-gate / source-leak-gate", status: "completed", conclusion: "success", completed_at: "2026-06-12T10:00:00Z" },
    { name: "ci / build-test", status: "completed", conclusion: "failure", completed_at: "2026-06-12T10:00:00Z" },
  ];
  const r = analyzeMergeGroup(qBaseCtx({
    membership, approvedHeadCheck, reviews, approverLogins: ["groganz"],
    reviewedHeadSha: membership.headAtEnqueue,
    declaredGateArm: gateParsed(), suiteFile: SUITE_FILE, checkRuns,
  }));
  assert.ok(r.findings.some((f) => f.code === "gate-suite-fabricated"), JSON.stringify(r.findings));
});

test("QUEUE ARM: a PRESERVED-FAILING record (a Reviewed-by claim nobody cast) FAILS with the pre-merge arm's own finding code", () => {
  const membership = resolveQueuedPr({
    groupHeadSha: Q_GROUP, parents: [Q_BASE, Q_HEAD],
    queuePulls: [{ number: 42, head: { sha: Q_HEAD } }],
  });
  const reviews = [{ id: 7000030, user: { login: "groganz" }, state: "APPROVED", commit_id: Q_HEAD, submitted_at: "2026-09-09T10:00:00Z" }];
  const approvedHeadCheck = verifyQueuedApprovedHead({
    headAtEnqueue: membership.headAtEnqueue, reviews,
    prAuthorLogin: "cinatra-agent-bot", permissionByLogin: { groganz: "admin" },
  });
  // The SAME parser the pre-merge arm uses reads the record off the pull
  // request body; the claim is about a review that was never cast.
  const declared = qDeclared("Assisted-by: none\nReviewed-by: Mallory Forge <mallory@x.io> (@mallory, tier=maintainer)");
  assert.equal(declared.reviewed.length, 1);
  const r = analyzeMergeGroup(qBaseCtx({
    membership, approvedHeadCheck, reviews, approverLogins: ["groganz"],
    reviewedHeadSha: membership.headAtEnqueue, declaredReviewedBy: declared.reviewed,
  }));
  assert.ok(r.findings.some((f) => f.code === "reviewed-by-fabricated"), JSON.stringify(r.findings));
});

test("QUEUE ARM: the queue candidate — the group head's TREE equals the queued head merged onto the group's base", () => {
  const { dir, g } = tmpGitRepo();
  fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
  g("add", "-A"); g("commit", "-q", "-m", "base commit");
  const base = g("rev-parse", "HEAD").stdout.trim();
  g("checkout", "-q", "-b", "feature");
  fs.writeFileSync(path.join(dir, "feat.txt"), "feat\n");
  g("add", "-A"); g("commit", "-q", "-m", "feat: queued work");
  const prHead = g("rev-parse", "HEAD").stdout.trim();
  // the base moves on main, exactly as a queue builds against the current base
  g("checkout", "-q", "main");
  fs.writeFileSync(path.join(dir, "base.txt"), "base moved\n");
  g("add", "-A"); g("commit", "-q", "-m", "chore: base moves");
  const movedBase = g("rev-parse", "HEAD").stdout.trim();
  // the merge-group candidate: the queued head merged onto that base
  const mergeRes = g("merge", "-q", "--no-ff", prHead, "-m", "merge group candidate");
  assert.equal(mergeRes.status, 0, mergeRes.stderr);
  const groupHead = g("rev-parse", "HEAD").stdout.trim();

  // the parents of the group head carry the binding the membership resolves on
  const parents = parentsOf(groupHead, dir);
  assert.deepEqual(parents, [movedBase, prHead]);

  // the expected tree is computable without checking anything out
  assert.equal(mergedTreeOf(movedBase, prHead, dir), treeOf(groupHead, dir));

  const ok = resolveQueueCandidate({ groupHeadSha: groupHead, baseSha: movedBase, prHeadSha: prHead, cwd: dir });
  assert.equal(ok.ok, true, JSON.stringify(ok));

  // a group head carrying anything BEYOND the queued head merged onto the base
  // is not the queue candidate.
  fs.writeFileSync(path.join(dir, "smuggled.txt"), "not reviewed\n");
  g("add", "-A"); g("commit", "-q", "-m", "chore: smuggled");
  const tampered = g("rev-parse", "HEAD").stdout.trim();
  const bad = resolveQueueCandidate({ groupHeadSha: tampered, baseSha: movedBase, prHeadSha: prHead, cwd: dir });
  assert.equal(bad.ok, false, JSON.stringify(bad));
  const r = analyzeMergeGroup(qBaseCtx({
    membership: { status: "resolved", number: 42, headAtEnqueue: prHead, candidates: [] },
    approvedHeadCheck: { ok: true },
    queueCandidate: bad,
  }));
  assert.ok(r.findings.some((f) => f.code === "queue-candidate-mismatch"), JSON.stringify(r.findings));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("QUEUE ARM: an UNRESOLVABLE queue candidate fails closed, never passes", () => {
  const { dir } = tmpGitRepo();
  const unresolvable = resolveQueueCandidate({ groupHeadSha: Q_GROUP, baseSha: Q_BASE, prHeadSha: Q_HEAD, cwd: dir });
  assert.equal(unresolvable.ok, undefined, JSON.stringify(unresolvable));
  const r = analyzeMergeGroup(qBaseCtx({
    membership: { status: "resolved", number: 42, headAtEnqueue: Q_HEAD, candidates: [] },
    approvedHeadCheck: { ok: true },
    queueCandidate: unresolvable,
  }));
  assert.ok(r.findings.some((f) => f.code === "queue-candidate-unverifiable"), JSON.stringify(r.findings));
  // a missing base or head is likewise unverifiable, never true.
  assert.equal(resolveQueueCandidate({ groupHeadSha: Q_GROUP, baseSha: null, prHeadSha: Q_HEAD, cwd: dir }).ok, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("QUEUE ARM squash: the queue branch name is parsed as a hint only", () => {
  assert.deepEqual(gateExports.parseQueueRef(`refs/heads/gh-readonly-queue/main/pr-6661-${Q_BASE}`), { baseRef: "main", number: 6661, baseSha: Q_BASE });
  assert.deepEqual(gateExports.parseQueueRef(`gh-readonly-queue/release/v2/pr-7-${Q_BASE}`), { baseRef: "release/v2", number: 7, baseSha: Q_BASE });
  for (const bad of [undefined, null, "", "refs/heads/main", `refs/heads/gh-readonly-queue/main/pr-0-${Q_BASE}`,
    `refs/heads/gh-readonly-queue/main/pr-7-${Q_BASE.slice(1)}`, `refs/heads/gh-readonly-queue/main/pr-x-${Q_BASE}`,
    `refs/heads/gh-readonly-queue/main/pr-7-${Q_BASE}/x`, `refs/heads/gh-readonly-queue/main/pr-7-${"A".repeat(40)}`]) {
    assert.equal(gateExports.parseQueueRef(bad), null, String(bad));
  }
});

test("QUEUE ARM squash: a single-parent group binds the hinted pull request, and refuses every other shape", () => {
  const pr = { number: 42, head: { sha: Q_HEAD }, base: { ref: "main" } };
  const refHint = { baseRef: "main", number: 42, baseSha: Q_BASE };
  const ok = { groupHeadSha: Q_GROUP, baseSha: Q_BASE, parents: [Q_BASE], queuePulls: [], refHint, pr };
  const m = gateExports.resolveSquashQueuedPr(ok);
  assert.equal(m.status, "resolved", JSON.stringify(m));
  assert.equal(m.number, 42); assert.equal(m.headAtEnqueue, Q_HEAD); assert.equal(m.shape, "squash"); assert.equal(m.candidates.length, 1);
  assert.equal(gateExports.resolveSquashQueuedPr({ ...ok, queuePulls: [{ number: 42, head: { sha: Q_HEAD } }] }).status, "resolved");
  const refused = {
    "two parents": { parents: [Q_BASE, Q_HEAD] },
    "parent is not the base": { parents: [Q_OLD] },
    "no parent": { parents: [] },
    "no base": { baseSha: null },
    "no hint": { refHint: null },
    "hint names another base": { refHint: { ...refHint, baseSha: Q_OLD } },
    "hint names another base branch": { refHint: { ...refHint, baseRef: "release" } },
    "hinted PR unreadable": { pr: null },
    "hinted PR is another number": { pr: { ...pr, number: 43 } },
    "hinted PR has no head": { pr: { ...pr, head: {} } },
    "queue list names another PR": { queuePulls: [{ number: 43, head: { sha: Q_HEAD2 } }] },
    "queue list names another head": { queuePulls: [{ number: 42, head: { sha: Q_OLD } }] },
    "queue list unreadable": { queuePulls: null },
  };
  for (const [name, over] of Object.entries(refused)) {
    const r = gateExports.resolveSquashQueuedPr({ ...ok, ...over });
    assert.equal(r.status, "unresolved", name); assert.equal(r.number, null, name); assert.ok(r.reason, name);
    const a = analyzeMergeGroup(qBaseCtx({ membership: r }));
    assert.ok(a.findings.some((f) => f.code === "queue-membership-unresolved" && f.message.includes(r.reason)), name);
  }
});

test("QUEUE ARM squash: this gate's own run on the queued head is identified by its pinned workflow, never by its name", () => {
  const v = (checkRuns, { suiteFile = WF_SUITE, runWorkflow = wfResolverOk() } = {}) =>
    gateExports.verifySquashHeadGate({ checkRuns, headSha: REVIEWED, suiteFile, runWorkflow });
  assert.equal(v(wfCheckRuns()).ok, true, v(wfCheckRuns()).reason);
  // the audit of the suite is not judged: no record is verified here
  const staleSuite = { ok: true, value: { ...WF_SUITE.value, lastAuditedAt: "2020-01-01", auditEvidence: "" } };
  assert.equal(v(wfCheckRuns(), { suiteFile: staleSuite }).ok, true);
  const tag = wfCheckRuns()[1];
  const sibling = { ...tag, id: 777, name: "truthful-attribution-gate / diagnostics", html_url: tag.html_url.replace(/job\/[0-9]+$/, "job/777"), completed_at: "2026-06-13T06:00:00Z" };
  const failed = { ...tag, conclusion: "failure" };
  const decoy = { ...tag, id: 778, html_url: "https://github.com/cinatra-ai/cinatra/actions/runs/31337/job/778", completed_at: "2026-06-13T06:00:00Z" };
  const decoyResolver = (runId) => String(runId) === "31337"
    ? wrWith({ headSha: REVIEWED, checkSuiteId: 73878390023, referencedWorkflows: [{ path: "evil-org/evil/.github/workflows/x.yml@" + TAG, sha: TAG }] }, ["778"])
    : wfResolverOk()(runId);
  for (const [name, runs, opts] of [
    ["only a sibling job carrying the gate's name", [sibling], {}],
    ["a sibling job passes while the gate failed", [failed, sibling], { runWorkflow: (id) => ({ ...wfResolverOk()(id), conclusion: "failure" }) }],
    ["a newer same-name job of another workflow", [tag, decoy], { runWorkflow: decoyResolver }],
    ["the gate failed", [failed], { runWorkflow: (id) => ({ ...wfResolverOk()(id), conclusion: "failure" }) }],
    ["no resolver", [tag], { runWorkflow: null }],
    ["no suite", [tag], { suiteFile: null }],
    ["a suite without this gate's context", [tag], { suiteFile: { ok: true, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[0]] } } }],
    ["unreadable check-runs", null, {}],
  ]) assert.equal(v(runs, opts).ok, false, name);
  const membership = { status: "resolved", number: 42, headAtEnqueue: Q_HEAD, candidates: [{ number: 42 }], shape: "squash" };
  const base = { membership, approvedHeadCheck: { ok: true }, reviewedHeadSha: Q_HEAD, squashEnqueuedHead: { ok: true } };
  assert.ok(analyzeMergeGroup(qBaseCtx(base)).findings.some((f) => f.code === "queue-squash-head-gate"), "absent verdict fails closed");
  assert.ok(!analyzeMergeGroup(qBaseCtx({ ...base, squashHeadGate: { ok: true } })).findings.some((f) => f.code === "queue-squash-head-gate"));
  assert.ok(!analyzeMergeGroup(qBaseCtx({ ...base, membership: { ...membership, shape: undefined } })).findings.some((f) => /queue-squash/.test(f.code)),
    "a merge-shaped group is not asked for it");
});

test("QUEUE ARM squash: the emitted binding rechecks the hinted base branch on every pull request read", () => {
  const m = { status: "resolved", number: 42, headAtEnqueue: Q_HEAD, candidates: [{ number: 42 }], shape: "squash",
    refHint: { number: 42, baseRef: "main", baseSha: Q_BASE } };
  const q = (initial, final) => ({ pulls: [], parents: [Q_BASE], pr: { base: { ref: initial } }, finalPr: { base: { ref: final } } });
  assert.equal(gateExports.queueShapeBound(q("main", "main"), m, Q_BASE), true);
  assert.equal(gateExports.queueShapeBound(q("release", "release"), m, Q_BASE), false, "retargeted before the second read");
  assert.equal(gateExports.queueShapeBound(q("main", "release"), m, Q_BASE), false, "retargeted before the final read");
  assert.equal(gateExports.queueShapeBound({ ...q("main", "main"), parents: [Q_BASE, Q_HEAD] }, m, Q_BASE), false);
  assert.equal(gateExports.queueShapeBound(q("main", "main"), { ...m, refHint: { ...m.refHint, baseSha: Q_OLD } }, Q_BASE), false);
});

test("QUEUE ARM CLI: --arm merge-group runs and fails closed with no API context", () => {
  const { dir, g } = tmpGitRepo();
  fs.writeFileSync(path.join(dir, "base.txt"), "base\n");
  g("add", "-A"); g("commit", "-q", "-m", "base commit");
  const res = spawnSync("node", [GATE, "--arm", "merge-group", "--mode", "warn", "--format", "json", "--high-risk-defaults", path.join(import.meta.dirname, "..", "..", "config", "high-risk-defaults.json")], {
    cwd: dir, encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "", GITHUB_REPOSITORY: "", GITHUB_SHA: "" },
  });
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.arm, "merge-group");
  assert.ok(report.apiSkippedReason, "no API context must be reported, not silently passed");
  assert.ok(report.findings.some((f) => f.code === "queue-membership-unresolved"), JSON.stringify(report.findings));
  fs.rmSync(dir, { recursive: true, force: true });
});


// =========================================================================
// §5b — the TOOL-MADE DEPENDENCY BUMP class (engineering#679)
//
// The class is DATA: these tests read the SHIPPED config the gate reads, so a
// change to the class definition is exercised here too. Diff evidence is given
// the way the collectors produce it: per FILE, grouped BY HUNK.
// =========================================================================

const BUMP_CLASS = loadJsonSafe(path.join(import.meta.dirname, "..", "..", "config", "tool-made-bump-class.json"));
// The org's agent bot as GitHub writes it for an API-made commit: the bot
// authors, `GitHub <noreply@github.com>` commits.
const BUMP_BOT = {
  authorName: "groganz-bot[bot]",
  authorEmail: "293224031+groganz-bot[bot]@users.noreply.github.com",
  committerName: "GitHub",
  committerEmail: "noreply@github.com",
};
// A repo whose private config names the loop's bot as an agent identity — the
// exact situation the exemption is for (without the token check 5 never reads
// these commits at all, and there would be nothing to exempt).
const BUMP_TOKENS = [...DEFAULT_AGENT_NAME_TOKENS, "groganz-bot"];
const BUMP_SHA = "b".repeat(40);
const BUMP_MSG = "chore(deps): bump eslint from 9.12.0 to 9.13.0";
const BUMP_PKG_FILE = {
  path: "package.json",
  hunks: [{ added: ['    "eslint": "^9.13.0",'], removed: ['    "eslint": "^9.12.0",'] }],
};
const BUMP_LOCK_FILE = {
  path: "package-lock.json",
  hunks: [{
    added: ['      "version": "9.13.0",', '      "resolved": "https://registry.npmjs.org/eslint/-/eslint-9.13.0.tgz",'],
    removed: ['      "version": "9.12.0",', '      "resolved": "https://registry.npmjs.org/eslint/-/eslint-9.12.0.tgz",'],
  }],
};
const DIGEST_OLD = "sha256:" + "a".repeat(64);
const DIGEST_NEW = "sha256:" + "c".repeat(64);
const bumpIdentity = { sha: BUMP_SHA, ...BUMP_BOT };

function bumpCtx({ changedFiles, commitFiles, fileLines, identities, messageBySha, rangeMessages } = {}) {
  const files = changedFiles || ["package.json", "package-lock.json"];
  // The BUMP COMMIT's own changed set (the range's set can be wider — other
  // commits in the range touch other files).
  const own = commitFiles || files;
  return {
    changedFiles: files,
    rangeIdentities: identities || [bumpIdentity],
    messageBySha: messageBySha || { [BUMP_SHA]: BUMP_MSG },
    rangeMessages: rangeMessages || [BUMP_MSG],
    agentTokens: BUMP_TOKENS,
    defaults: DEFAULTS_OK,
    repoSuite: null,
    bumpClass: BUMP_CLASS,
    commitDiffBySha: {
      [BUMP_SHA]: { changedFiles: own, fileLines: fileLines || [BUMP_PKG_FILE, BUMP_LOCK_FILE] },
    },
  };
}
const isBump = (changedFiles, fileLines, identity = bumpIdentity) =>
  gateExports.isToolMadeBump({ identity, changedFiles, fileLines }, BUMP_CLASS);

test("§5b a bot-identity version bump (package.json + its lockfile, no trailer) is ACCEPTED, record 'Assisted-by: none'", () => {
  assert.ok(BUMP_CLASS.ok, `config/tool-made-bump-class.json must parse: ${BUMP_CLASS.reason || ""}`);
  assert.ok(Array.isArray(BUMP_CLASS.value.identities), "the class declares its identities in the config file");
  assert.ok(Array.isArray(BUMP_CLASS.value.fileGlobs), "the class declares its fileGlobs in the config file");
  assert.ok(Array.isArray(BUMP_CLASS.value.linePatterns), "the class declares its linePatterns in the config file");

  const r = analyzePreMerge(bumpCtx());
  assert.deepEqual(r.findings.filter((f) => f.code === "agent-commit-no-assisted"), [],
    "a tool-made dependency bump carries no agent — it must not demand a named Assisted-by: " + JSON.stringify(r.findings));
  // ...and the record such a commit aggregates to is the truthful "none".
  assert.deepEqual(aggregateAssisted([BUMP_MSG], { bumps: [true] }), ["Assisted-by: none"]);
});

test("§5b the SAME identity with a diff that also touches a source file is refused exactly as today", () => {
  const files = ["package.json", "src/index.ts"];
  const fileLines = [BUMP_PKG_FILE, { path: "src/index.ts", hunks: [{ added: ["  return 2;"], removed: ["  return 1;"] }] }];
  const r = analyzePreMerge(bumpCtx({ changedFiles: files, fileLines }));
  assert.ok(r.findings.some((f) => f.code === "agent-commit-no-assisted"),
    "anything outside the class still needs a named agent: " + JSON.stringify(r.findings));
  assert.equal(isBump(files, fileLines), false, "a source file is not a dependency file — not a bump");
});

test("§5b a bot-identity commit changing an image DIGEST line in a compose file is ACCEPTED", () => {
  const files = ["docker-compose.yml"];
  const fileLines = [{
    path: "docker-compose.yml",
    hunks: [{
      added: [`    image: ghcr.io/cinatra/app@${DIGEST_NEW}`],
      removed: [`    image: ghcr.io/cinatra/app@${DIGEST_OLD}`],
    }],
  }];
  const r = analyzePreMerge(bumpCtx({ changedFiles: files, fileLines }));
  assert.deepEqual(r.findings.filter((f) => f.code === "agent-commit-no-assisted"), [],
    "an image digest is a version — the tool wrote it: " + JSON.stringify(r.findings));
  assert.equal(isBump(files, fileLines), true);
});

test("§5b a bot-identity commit that ADDS a dependency name is refused (a new dependency is a decision, not a bump)", () => {
  const files = ["package.json", "package-lock.json"];
  const fileLines = [
    { path: "package.json", hunks: [{ added: ['    "left-pad": "^1.3.0",'], removed: [] }] },
    BUMP_LOCK_FILE,
  ];
  const r = analyzePreMerge(bumpCtx({ changedFiles: files, fileLines }));
  assert.ok(r.findings.some((f) => f.code === "agent-commit-no-assisted"),
    "an added dependency name is not a version change: " + JSON.stringify(r.findings));
  assert.equal(isBump(files, fileLines), false);
  // ...and the same holds for a REMOVED dependency name.
  assert.equal(isBump(files, [{ path: "package.json", hunks: [{ added: [], removed: ['    "left-pad": "^1.3.0",'] }] }, BUMP_LOCK_FILE]), false);
});

test("§5b a bump commit and a named-agent commit in ONE squash range: the union names the agent and stays valid", () => {
  const agentSha = "f".repeat(40);
  const agentMsg = "feat: the thing\n\nAssisted-by: Claude Code (claude-opus-5)";
  const r = analyzePreMerge(bumpCtx({
    changedFiles: ["package.json", "package-lock.json", "src/thing.ts"],
    commitFiles: ["package.json", "package-lock.json"],
    identities: [
      bumpIdentity,
      { sha: agentSha, authorName: "Claude Code", authorEmail: "noreply@anthropic.com", committerName: "Claude Code", committerEmail: "noreply@anthropic.com" },
    ],
    messageBySha: { [BUMP_SHA]: BUMP_MSG, [agentSha]: agentMsg },
    rangeMessages: [BUMP_MSG, agentMsg],
  }));
  assert.deepEqual(r.findings.filter((f) => f.code === "agent-commit-no-assisted"), [],
    "the bump is exempt and the agent commit names its agent: " + JSON.stringify(r.findings));
  const union = aggregateAssisted([BUMP_MSG, agentMsg], { bumps: [true, false] });
  assert.deepEqual(union, ["Assisted-by: Claude Code (claude-opus-5)"]);
  assert.deepEqual(parseTrailers(["chore: release", "", ...union, "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)"].join("\n")).errors, [],
    "the aggregated record is a valid §1 record");
});

// ---- convergence round (codex, 2026-09-15): the class must not be a door ----

test("§5b a NUMERIC SETTING that merely looks version-shaped is not a version (compose `user: 1000` -> `0`)", () => {
  const files = ["docker-compose.yml"];
  const fileLines = [{ path: "docker-compose.yml", hunks: [{ added: ['    user: "0"'], removed: ['    user: "1000"'] }] }];
  assert.equal(isBump(files, fileLines), false, "running the container as root is not a dependency bump");
  const r = analyzePreMerge(bumpCtx({ changedFiles: files, fileLines }));
  assert.ok(r.findings.some((f) => f.code === "agent-commit-no-assisted"), JSON.stringify(r.findings));
  // a replica count and a port are equally not versions
  assert.equal(isBump(files, [{ path: "docker-compose.yml", hunks: [{ added: ["    replicas: 9"], removed: ["    replicas: 2"] }] }]), false);
});

test("§5b a dependency line MOVED between sections is not a bump (the pairing is PER HUNK)", () => {
  const line = '    "eslint": "^9.12.0",';
  const files = ["package.json"];
  // removed from `dependencies` in one hunk, added to `devDependencies` in another
  const moved = [{ path: "package.json", hunks: [{ added: [], removed: [line] }, { added: [line], removed: [] }] }];
  assert.equal(isBump(files, moved), false, "moving a dependency between sections changes membership, not a version");
  const r = analyzePreMerge(bumpCtx({ changedFiles: files, fileLines: moved }));
  assert.ok(r.findings.some((f) => f.code === "agent-commit-no-assisted"), JSON.stringify(r.findings));
  // ...while the same two lines inside ONE hunk with a changed token still bump
  assert.equal(isBump(files, [BUMP_PKG_FILE]), true);
});

test("§5b a changed path the read diff does not cover is not a bump (a mode change, a partial payload)", () => {
  // `Dockerfile` is a class file, but nothing was read about what changed in it
  assert.equal(isBump(["package.json", "Dockerfile"], [BUMP_PKG_FILE]), false);
  // an empty hunk proves nothing either
  assert.equal(isBump(["package.json"], [{ path: "package.json", hunks: [{ added: [], removed: [] }] }]), false);
  // and a file the diff reports that the commit's changed set does not
  assert.equal(isBump(["package.json"], [BUMP_PKG_FILE, BUMP_LOCK_FILE]), false);
  // the git collector refuses a mode change, an added file, a deleted file and a rename outright
  const modeOnly = "diff --git a/Dockerfile b/Dockerfile\nold mode 100644\nnew mode 100755\n";
  assert.equal(gateExports.parseUnifiedDiffLines(modeOnly), null);
  assert.equal(gateExports.parseUnifiedDiffLines("diff --git a/x.lock b/x.lock\nnew file mode 100644\n--- /dev/null\n+++ b/x.lock\n@@ -0,0 +1 @@\n+anything\n"), null);
  assert.equal(gateExports.parseUnifiedDiffLines("diff --git a/x.lock b/x.lock\n--- a/x.lock\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n"), null);
  assert.equal(gateExports.parseUnifiedDiffLines("diff --git a/a.lock b/b.lock\nrename from a.lock\nrename to b.lock\n"), null);
  // a real one-hunk modification parses into hunks
  const ok = gateExports.parseUnifiedDiffLines('diff --git a/package.json b/package.json\n--- a/package.json\n+++ b/package.json\n@@ -3 +3 @@\n-    "eslint": "^9.12.0",\n+    "eslint": "^9.13.0",\n');
  assert.deepEqual(ok, [{ path: "package.json", hunks: [{ added: ['    "eslint": "^9.13.0",'], removed: ['    "eslint": "^9.12.0",'] }] }]);
});

test("§5b the REST reading refuses evidence it did not fully read (no patch, an added file, a capped file list)", () => {
  const patch = '@@ -3 +3 @@\n-    "eslint": "^9.12.0",\n+    "eslint": "^9.13.0",';
  assert.deepEqual(gateExports.bumpLinesFromApiFiles([{ filename: "package.json", status: "modified", patch }]),
    [{ path: "package.json", hunks: [{ added: ['    "eslint": "^9.13.0",'], removed: ['    "eslint": "^9.12.0",'] }] }]);
  // a lockfile whose patch GitHub omitted: "the whole diff is accepted" means the whole diff was READ
  assert.equal(gateExports.bumpLinesFromApiFiles([{ filename: "yarn.lock", status: "modified" }]), null);
  assert.equal(gateExports.bumpLinesFromApiFiles([{ filename: "yarn.lock", status: "added", patch: "@@ -0,0 +1 @@\n+whatever" }]), null);
  assert.equal(gateExports.bumpLinesFromApiFiles([{ filename: "package.json", status: "modified", patch: "not a diff at all" }]), null);
  // a file list at GitHub's cap may be truncated — it cannot be shown to hold only class files
  const capped = Array.from({ length: gateExports.API_COMMIT_FILES_CAP }, (_, i) => ({ filename: `p${i}/package.json`, status: "modified", patch }));
  assert.equal(gateExports.bumpLinesFromApiFiles(capped), null);
});

test("§5b the exemption never ERASES a named agent a bump commit declares", () => {
  const declared = `${BUMP_MSG}\n\nAssisted-by: Codex (gpt-5.6-sol)`;
  // the union keeps the declared name even when the commit is flagged as a bump
  assert.deepEqual(aggregateAssisted([declared], { bumps: [true] }), ["Assisted-by: Codex (gpt-5.6-sol)"]);
  // ...and post-merge, a squash record claiming `none` over such a commit still reds
  const r = analyzePostMerge({
    message: "chore: deps\n\nAssisted-by: none\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)",
    changedFiles: ["package.json"], defaults: DEFAULTS_OK, repoSuite: null,
    apiBound: true, treeMatch: true,
    reviews: [{ id: 7000031, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "t" }],
    prAuthorLogin: "groganz-bot[bot]", reviewedHeadSha: HEAD, permissionByLogin: { groganz: "admin" },
    agentTokens: BUMP_TOKENS,
    rangeIdentities: [bumpIdentity],
    messageBySha: { [BUMP_SHA]: declared },
    bumpClass: BUMP_CLASS,
    commitDiffBySha: { [BUMP_SHA]: { changedFiles: ["package.json"], fileLines: [BUMP_PKG_FILE] } },
  });
  assert.ok(r.findings.some((f) => f.code === "agent-commit-no-assisted"),
    "a commit that names an agent is not exempt — the record may not say none: " + JSON.stringify(r.findings));
});

test("§5b a class definition the gate cannot read IN FULL exempts nothing, and the token is located by its capture", () => {
  const broken = { ok: true, value: { ...BUMP_CLASS.value, linePatterns: [...BUMP_CLASS.value.linePatterns, "["] } };
  assert.equal(gateExports.isToolMadeBump({ identity: bumpIdentity, changedFiles: ["package.json"], fileLines: [BUMP_PKG_FILE] }, broken), false,
    "one unusable pattern disables the whole class");
  const noCapture = { ok: true, value: { ...BUMP_CLASS.value, linePatterns: ["^\\s*\"[^\"]+\": \"\\d+\\.\\d+\\.\\d+\",?$"] } };
  assert.equal(gateExports.isToolMadeBump({ identity: bumpIdentity, changedFiles: ["package.json"], fileLines: [BUMP_PKG_FILE] }, noCapture), false,
    "a pattern that does not capture its token cannot prove a bump");
  assert.equal(gateExports.compileBumpPatterns([]), null);
  // the capture's own indices are blanked, never an earlier identical run of characters
  const pats = gateExports.compileBumpPatterns(BUMP_CLASS.value.linePatterns);
  const a = gateExports.normalizeBumpLine('    "pkg-1.2": "1.2.3",', pats);
  const b = gateExports.normalizeBumpLine('    "pkg-1.2": "1.2.4",', pats);
  assert.ok(a && b && a === b, `the dependency name must survive normalization: ${JSON.stringify([a, b])}`);
  assert.ok(a.includes("pkg-1.2"), a);
});

test("§5b .github/** is kept OUT of the class by the config, not by hope", () => {
  assert.ok(Array.isArray(BUMP_CLASS.value.excludeGlobs), "the class declares its excludeGlobs in the config file");
  const files = [".github/package.json"];
  const fileLines = [{ path: ".github/package.json", hunks: BUMP_PKG_FILE.hunks }];
  assert.equal(isBump(files, fileLines), false, "a manifest beside the workflows is never a bump");
});

// =========================================================================
// engineering#680 — the loop bot login, CONTENT-FREE CLEAN MERGES (§5c), and
// the app upgrade matrix in the tool-made bump class (§5b).
//
// Fixture style as above: the class is read from the SHIPPED config, the diff
// evidence is given the way the collectors produce it (per file, grouped by
// hunk), and the merge facts come from a REAL git fixture through the same git
// road the gate reads commits with.
// =========================================================================

const LOOP_BOT_NAME = "groganz-bot[bot]";
const LOOP_BOT_EMAIL = "293224031+groganz-bot[bot]@users.noreply.github.com";
// The loop bot as GitHub writes it for an API-made commit (the bot authors,
// `GitHub <noreply@github.com>` commits).
const LOOP_BOT_ID = {
  authorName: LOOP_BOT_NAME, authorEmail: LOOP_BOT_EMAIL,
  committerName: "GitHub", committerEmail: "noreply@github.com",
};
// The tokens a repo has today PLUS the login — so the merge cases below are
// read as agent work whether or not the public default already carries it:
// what they prove is the CONTENT-FREE reading, not the login.
const LOOP_TOKENS = [...DEFAULT_AGENT_NAME_TOKENS, "groganz-bot"];

test("§5 check5: the loop's bot login is a PUBLIC default token, by name and by its noreply e-mail", () => {
  assert.ok(DEFAULT_AGENT_NAME_TOKENS.includes("groganz-bot"),
    "the login is public on every pull request the bot opens — the same category as the cinatra-agent token");
  assert.ok(looksLikeAgent({ name: LOOP_BOT_NAME, email: "x@y.z" }), "the login matches by name");
  assert.ok(looksLikeAgent({ name: "GitHub", email: LOOP_BOT_EMAIL }),
    "the noreply e-mail form matches through the SAME token (looksLikeAgent reads name and email alike)");
  assert.ok(!looksLikeAgent({ name: "Sandro Groganz", email: "sandro@cinatra.ai" }), "a human is still not an agent");
});

test("§5 check5: a groganz-bot[bot] commit with NO trailer touching a source file is REFUSED", () => {
  const sha = "1".repeat(40);
  const r = analyzePreMerge({
    changedFiles: ["src/index.ts"],
    rangeIdentities: [{ sha, ...LOOP_BOT_ID }],
    messageBySha: { [sha]: "feat: the thing" },
    rangeMessages: ["feat: the thing"],
    defaults: DEFAULTS_OK, repoSuite: null,
  });
  assert.ok(r.findings.some((f) => f.code === "agent-commit-no-assisted"),
    "the loop's own bot commits must be read as agent work by the PUBLIC default: " + JSON.stringify(r.findings));
});

// ---- §5c: the bring-up-to-date merge, on a real two-branch git fixture ----

/**
 * main and feature both move, then the bot merges main into feature.
 * `shape`: "clean" (an automatic merge — nobody wrote a line),
 *          "conflict" (both sides touched the same line; resolved by hand),
 *          "extra" (a clean automatic merge the bot then edited before committing).
 * Returns { dir, mergeSha, identity }.
 */
function loopMergeFixture(shape) {
  const { dir, g } = tmpGitRepo();
  const write = (f, s) => fs.writeFileSync(path.join(dir, f), s);
  write("app.txt", "one\ntwo\nthree\n");
  write("main.txt", "m1\n");
  g("add", "-A");
  g("commit", "-q", "-m", "base commit");
  g("checkout", "-q", "-b", "feature");
  write("feat.txt", "f1\n");
  if (shape === "conflict") write("app.txt", "one\nFEATURE\nthree\n");
  g("add", "-A");
  g("commit", "-q", "-m", "feat: branch work\n\nAssisted-by: Claude Code (claude-opus-5)");
  g("checkout", "-q", "main");
  write("main.txt", "m2\n");
  if (shape === "conflict") write("app.txt", "one\nMAIN\nthree\n");
  g("add", "-A");
  g("commit", "-q", "-m", "chore: main moves on");
  g("checkout", "-q", "feature");
  const asBot = ["-c", `user.name=${LOOP_BOT_NAME}`, "-c", `user.email=${LOOP_BOT_EMAIL}`];
  const msg = "Merge branch 'main' into feature";
  if (shape === "clean") {
    const res = g(...asBot, "merge", "-q", "--no-ff", "main", "-m", msg);
    assert.equal(res.status, 0, `the fixture merge must be automatic: ${res.stdout}${res.stderr}`);
  } else {
    g(...asBot, "merge", "--no-commit", "--no-ff", "main");
    // the hand at work: a conflict resolved, or an extra edit made in the merge
    write("app.txt", shape === "conflict" ? "one\nRESOLVED BY HAND\nthree\n" : "one\ntwo\nthree\nAND ONE MORE\n");
    g("add", "-A");
    const res = g(...asBot, "commit", "-q", "-m", msg);
    assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
  }
  const mergeSha = g("rev-parse", "HEAD").stdout.trim();
  assert.equal(parentsOf(mergeSha, dir).length, 2, "the fixture head is a two-parent merge");
  return { dir, mergeSha, identity: { sha: mergeSha, ...LOOP_BOT_ID } };
}

/**
 * The merge facts by the primitive git road the gate already exports, so the
 * ctx below is built the same way on either side of this change — what the
 * cases prove is the READING, not the collector.
 */
function rawMergeInfo(dir, sha) {
  const ps = parentsOf(sha, dir);
  return { parents: ps, tree: treeOf(sha, dir), cleanTree: ps.length === 2 ? mergedTreeOf(ps[0], ps[1], dir) : null };
}

/** A pre-merge ctx whose check-5 reading is ONLY this merge commit. */
function mergeCtx({ dir, mergeSha, identity }) {
  return {
    changedFiles: ["app.txt", "main.txt"],
    rangeIdentities: [identity],
    messageBySha: { [mergeSha]: "Merge branch 'main' into feature" },
    rangeMessages: ["Merge branch 'main' into feature"],
    agentTokens: LOOP_TOKENS,
    defaults: DEFAULTS_OK, repoSuite: null,
    mergeInfoBySha: { [mergeSha]: rawMergeInfo(dir, mergeSha) },
  };
}

test("§5c a CLEAN bring-up-to-date merge by the bot is CONTENT-FREE: accepted, no record demanded", () => {
  const fx = loopMergeFixture("clean");
  const info = rawMergeInfo(fx.dir, fx.mergeSha);
  assert.equal(info.tree, mergedTreeOf(info.parents[0], info.parents[1], fx.dir),
    "the fixture merge's tree IS the clean merge of its parents");
  const r = analyzePreMerge(mergeCtx(fx));
  assert.deepEqual(r.findings.filter((f) => f.code === "agent-commit-no-assisted"), [],
    "nobody wrote a line in a clean merge — it demands no record: " + JSON.stringify(r.findings));
  // ...and post-merge, a squash record over such a range is not made untrue by it
  const post = analyzePostMerge({
    message: "chore: forward\n\nAssisted-by: none\nReviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)",
    changedFiles: ["app.txt"], defaults: DEFAULTS_OK, repoSuite: null,
    apiBound: true, treeMatch: true,
    reviews: [{ id: 7000032, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "t" }],
    prAuthorLogin: LOOP_BOT_NAME, reviewedHeadSha: HEAD, permissionByLogin: { groganz: "admin" },
    agentTokens: LOOP_TOKENS,
    rangeIdentities: [fx.identity],
    messageBySha: { [fx.mergeSha]: "Merge branch 'main' into feature" },
    mergeInfoBySha: { [fx.mergeSha]: info },
  });
  assert.deepEqual(post.findings.filter((f) => f.code === "agent-commit-no-assisted"), [],
    "the landed record is not made untrue by a content-free merge: " + JSON.stringify(post.findings));
  // the collector reads the same facts from the same git road, and the rule
  // answers on them directly
  assert.deepEqual(gateExports.mergeInfoOf(fx.mergeSha, { cwd: fx.dir }), info);
  assert.equal(gateExports.isContentFreeMerge(info), true);
  fs.rmSync(fx.dir, { recursive: true, force: true });
});

test("§5c a merge whose tree is NOT the clean merge keeps today's rule (a hand resolved it) — REFUSED", () => {
  // (1) a conflict resolved by hand: `git merge-tree` cannot produce a tree at
  // all, and an unreadable merge-tree is never read as clean (fail closed).
  const conflict = loopMergeFixture("conflict");
  const cInfo = rawMergeInfo(conflict.dir, conflict.mergeSha);
  assert.equal(cInfo.cleanTree, null, "the fixture's parents do not merge cleanly");
  assert.equal(gateExports.isContentFreeMerge(cInfo), false);
  const r = analyzePreMerge(mergeCtx(conflict));
  assert.ok(r.findings.some((f) => f.code === "agent-commit-no-assisted"),
    "a hand-resolved merge is authored content and still needs a record: " + JSON.stringify(r.findings));
  fs.rmSync(conflict.dir, { recursive: true, force: true });

  // (2) an automatic merge the bot then EDITED: the merge-tree is readable and
  // the trees DIFFER — those bytes were chosen, so today's rule applies.
  const extra = loopMergeFixture("extra");
  const eInfo = rawMergeInfo(extra.dir, extra.mergeSha);
  assert.ok(eInfo.cleanTree, "this one merges cleanly");
  assert.notEqual(eInfo.tree, eInfo.cleanTree, "but the commit's tree is not the clean merge's");
  assert.equal(gateExports.isContentFreeMerge(eInfo), false);
  const r2 = analyzePreMerge(mergeCtx(extra));
  assert.ok(r2.findings.some((f) => f.code === "agent-commit-no-assisted"), JSON.stringify(r2.findings));
  fs.rmSync(extra.dir, { recursive: true, force: true });

  // (3) fail closed on every unread reading: no info, one parent, an unreadable
  // tree or an unreadable merge-tree is NOT content-free.
  assert.equal(gateExports.isContentFreeMerge(null), false);
  assert.equal(gateExports.isContentFreeMerge({ parents: ["b".repeat(40)], tree: HEAD, cleanTree: HEAD }), false);
  assert.equal(gateExports.isContentFreeMerge({ parents: [HEAD, "b".repeat(40)], tree: null, cleanTree: HEAD }), false);
  assert.equal(gateExports.isContentFreeMerge({ parents: [HEAD, "b".repeat(40)], tree: HEAD, cleanTree: null }), false);
  assert.equal(gateExports.mergeInfoOf(null), null, "a single-parent commit carries no merge facts");
});

test("§5c the union of a squash range carrying a clean bot merge and a named-agent commit names THE AGENT ONLY", () => {
  const mergeMsg = "Merge branch 'main' into feature";
  const agentMsg = "feat: the thing\n\nAssisted-by: Claude Code (claude-opus-5)";
  assert.deepEqual(aggregateAssisted([mergeMsg, agentMsg], { contentFree: [true, false] }),
    ["Assisted-by: Claude Code (claude-opus-5)"], "a content-free merge contributes nothing to the union");
  // an all-clean-merge forward aggregates to the single truthful `none`
  assert.deepEqual(aggregateAssisted([mergeMsg], { contentFree: [true] }), ["Assisted-by: none"]);
  // the flag only ever REMOVES an invented agent, never a declared one
  assert.deepEqual(aggregateAssisted([`${mergeMsg}\n\nAssisted-by: Codex (gpt-5.6-sol)`], { contentFree: [true] }),
    ["Assisted-by: Codex (gpt-5.6-sol)"]);
  // ...and the same range post-merge: the agent's own name is the record, and
  // the clean merge demands nothing of its own.
  const mergeSha = "2".repeat(40);
  const agentSha = "3".repeat(40);
  const treeSha = "d".repeat(40);
  const r = analyzePostMerge({
    message: ["chore: the thing", "", "Assisted-by: Claude Code (claude-opus-5)",
      "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)"].join("\n"),
    changedFiles: ["src/thing.ts"], defaults: DEFAULTS_OK, repoSuite: null,
    apiBound: true, treeMatch: true,
    reviews: [{ id: 7000033, user: { login: "groganz" }, state: "APPROVED", commit_id: HEAD, submitted_at: "t" }],
    prAuthorLogin: LOOP_BOT_NAME, reviewedHeadSha: HEAD, permissionByLogin: { groganz: "admin" },
    agentTokens: LOOP_TOKENS,
    rangeIdentities: [
      { sha: mergeSha, ...LOOP_BOT_ID },
      { sha: agentSha, authorName: "Claude Code", authorEmail: "noreply@anthropic.com", committerName: "Claude Code", committerEmail: "noreply@anthropic.com" },
    ],
    messageBySha: { [mergeSha]: mergeMsg, [agentSha]: agentMsg },
    mergeInfoBySha: { [mergeSha]: { parents: [HEAD, "b".repeat(40)], tree: treeSha, cleanTree: treeSha } },
  });
  assert.deepEqual(r.findings.filter((f) => f.code === "agent-commit-no-assisted"), [], JSON.stringify(r.findings));
});

// ---- §5b: the app's upgrade matrix (container image digests) ----

const MATRIX_PATH = "config/upgrade/upgrade-matrix.json";
// The REAL line shape of the three digest bumps in cinatra-ai/cinatra (#2341,
// #2622, #2832): one compound object per line, where the sha256 token appears
// TWICE (the pinned image reference and the `digest` field beside it).
const matrixPin = (d) => `      "baselinePin": { "image": "postgres:18-alpine@${d}", "major": "18", "digest": "${d}" },`;
const matrixCoupled = (d) => `        { "image": "nangohq/nango-server:hosted@${d}", "major": "hosted", "digest": "${d}" }`;
const composeImage = (d) => `    image: postgres:18-alpine@${d}`;

test("§5b a digest bump touching the UPGRADE MATRIX and the compose file is a bump", () => {
  const files = [MATRIX_PATH, "docker-compose.yml"];
  const fileLines = [
    { path: MATRIX_PATH, hunks: [{ added: [matrixPin(DIGEST_NEW)], removed: [matrixPin(DIGEST_OLD)] }] },
    { path: "docker-compose.yml", hunks: [{ added: [composeImage(DIGEST_NEW)], removed: [composeImage(DIGEST_OLD)] }] },
  ];
  assert.equal(isBump(files, fileLines), true, "the tool rewrites the matrix in the SAME commit as the compose file");
  const r = analyzePreMerge(bumpCtx({ changedFiles: files, fileLines }));
  assert.deepEqual(r.findings.filter((f) => f.code === "agent-commit-no-assisted"), [], JSON.stringify(r.findings));
  // the nested coupledAppImages element (cinatra#2341) has the same shape
  assert.equal(isBump([MATRIX_PATH],
    [{ path: MATRIX_PATH, hunks: [{ added: [matrixCoupled(DIGEST_NEW)], removed: [matrixCoupled(DIGEST_OLD)] }] }]), true);
  // WHICH pattern the real lines needed: the compose `image:` line was already
  // covered by the shipped digest pattern; the matrix's compound line is
  // covered ONLY by the pattern this change adds.
  const withoutNew = BUMP_CLASS.value.linePatterns.filter((p) => !p.includes('"digest"'));
  const pats = gateExports.compileBumpPatterns(withoutNew);
  assert.ok(gateExports.normalizeBumpLine(composeImage(DIGEST_OLD), pats), "the compose image: line needed no new pattern");
  assert.equal(gateExports.normalizeBumpLine(matrixPin(DIGEST_OLD), pats), null,
    "the matrix's compound line matched none of the shipped patterns — that is the one added");
  // and the class stays narrow: a MAJOR move rewrites the image TAG, which sits
  // outside the blanked token, so it never pairs as a bump.
  const majorMove = [{ path: MATRIX_PATH, hunks: [{
    added: [matrixPin(DIGEST_NEW).replace("18-alpine", "19-alpine")], removed: [matrixPin(DIGEST_OLD)] }] }];
  assert.equal(isBump([MATRIX_PATH], majorMove), false, "moving the pinned major is a decision, not a bump");
  // a note line the tool did not write is not a bump either
  assert.equal(isBump([MATRIX_PATH], [{ path: MATRIX_PATH, hunks: [{
    added: ['      "notes": "held at 18",'], removed: ['      "notes": "held at 17",'] }] }]), false);
});

// ---- convergence round (engineering#680): the two findings, pinned ----

test("§5b the matrix line's NON-digest content survives normalization: a `major` move alone is not a bump", () => {
  // Both digests on the line are blanked at their OWN indices, so everything
  // between them — the `major` policy field — still has to match for two lines
  // to pair. (A single capture spanning both would have blanked `major` with
  // them, and a hand-made major move would have read as a tool-made bump.)
  const pats = gateExports.compileBumpPatterns(BUMP_CLASS.value.linePatterns);
  const at18 = (d) => `      "baselinePin": { "image": "postgres:alpine@${d}", "major": "18", "digest": "${d}" },`;
  const at19 = (d) => `      "baselinePin": { "image": "postgres:alpine@${d}", "major": "19", "digest": "${d}" },`;
  const nOld = gateExports.normalizeBumpLine(at18(DIGEST_OLD), pats);
  const nNew = gateExports.normalizeBumpLine(at18(DIGEST_NEW), pats);
  assert.ok(nOld && nNew, "the matrix's compound line is in the class");
  assert.equal(nOld, nNew, "only the digest pair may differ for a bump to pair");
  assert.ok(nOld.includes('"major": "18"'), `the major field must survive normalization: ${JSON.stringify(nOld)}`);
  assert.notEqual(gateExports.normalizeBumpLine(at19(DIGEST_OLD), pats), nOld,
    "a major move on an unchanged digest must NOT normalize equal");
  // ...and end to end: the same tag, the same digests, a moved major is no bump
  const majorOnly = [{ path: MATRIX_PATH, hunks: [{ added: [at19(DIGEST_OLD)], removed: [at18(DIGEST_OLD)] }] }];
  assert.equal(isBump([MATRIX_PATH], majorOnly), false, "moving the pinned major is a decision, not a bump");
});

test("§5c the post-merge arm can READ a squashed PR's merge: refs/pull/N/head brings the parents back", () => {
  // After a squash landing the source commits are not on the default branch and
  // the branch is deleted — `git merge-tree` has nothing to read, so without the
  // pull request's own head ref the clean-merge exemption could never fire where
  // the bot's bring-up-to-date merges actually surface.
  const origin = loopMergeFixture("clean");
  const g = (...a) => spawnSync("git", a, { cwd: origin.dir, encoding: "utf8" });
  g("update-ref", `refs/pull/7/head`, origin.mergeSha);
  g("checkout", "-q", "main");
  g("branch", "-D", "feature");                                  // the branch is gone with the merge
  const landed = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tag-landed-")));
  const clone = spawnSync("git", ["clone", "-q", "--no-local", origin.dir, landed], { encoding: "utf8" });
  assert.equal(clone.status, 0, `${clone.stdout}${clone.stderr}`);

  assert.equal(gateExports.hasCommitLocally(origin.mergeSha, landed), false,
    "the squashed PR's merge is NOT in the landed checkout");
  assert.equal(gateExports.isContentFreeMerge(rawMergeInfo(landed, origin.mergeSha)), false,
    "unread => not content-free (fail closed) — this is the state the fetch repairs");

  assert.equal(gateExports.fetchPrHeadRef(7, { cwd: landed }), true, "the pull request's head ref is fetchable");
  assert.equal(gateExports.hasCommitLocally(origin.mergeSha, landed), true);
  const info = gateExports.mergeInfoOf(origin.mergeSha, { cwd: landed });
  assert.equal(gateExports.isContentFreeMerge(info), true,
    `the merge reads content-free in the landed checkout: ${JSON.stringify(info)}`);
  // a pull request number that does not resolve changes nothing (fail closed)
  assert.equal(gateExports.fetchPrHeadRef(4242, { cwd: landed }), false);
  assert.equal(gateExports.fetchPrHeadRef(null, { cwd: landed }), false);
  fs.rmSync(origin.dir, { recursive: true, force: true });
  fs.rmSync(landed, { recursive: true, force: true });
});

test("delegated actual CLI uses immutable engine authority and real pre/queue/post trees", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "delegated-git-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr); return r.stdout.trim();
  };
  git("init", "-b", "main"); git("config", "user.name", "Fixture Contributor"); git("config", "user.email", "fixture@example.invalid");
  fs.mkdirSync(path.join(directory, ".github/workflows"), { recursive: true });
  fs.writeFileSync(path.join(directory, ".github/workflows/check.yml"), "name: original\n");
  git("add", "."); git("commit", "-m", "initial\n\nAssisted-by: none");
  const oldBase = git("rev-parse", "HEAD");
  git("switch", "-c", "feature/work");
  fs.writeFileSync(path.join(directory, ".github/workflows/check.yml"), "name: changed\n");
  git("commit", "-am", "change workflow\n\nAssisted-by: Codex (gpt-6)");
  const head = git("rev-parse", "HEAD"), headTree = git("rev-parse", "HEAD^{tree}");
  git("switch", "main"); fs.writeFileSync(path.join(directory, "unrelated.txt"), "independent base advance\n");
  git("add", "."); git("commit", "-m", "base advance\n\nAssisted-by: none");
  const base = git("rev-parse", "HEAD"), mergeTree = git("merge-tree", "--write-tree", base, head).split("\n")[0];
  git("switch", "feature/work");
  const f = delegatedFixture({ trustedPolicy: true }), repo = f.receipt.target.repository;
  Object.assign(f.receipt.target, { headSha: head, headTree, mergeTree, base: { ref: "main", sha: base }, policy: { ref: "main", sha: base } });
  const now = Math.floor(Date.now() / 1000) * 1000;
  const stamp = ms => new Date(ms).toISOString().replace(".000Z", "Z");
  f.receipt.issuedAt = stamp(now - 60000); f.receipt.validUntil = stamp(now + 3600000);
  f.comment.created_at = f.comment.updated_at = stamp(now - 59000);
  f.files[0] = { filename: ".github/workflows/check.yml", status: "modified", sha: git("rev-parse", head + ":.github/workflows/check.yml"), additions: 1, deletions: 1, changes: 2 };
  f.receipt.scope.fileInventoryDigest = authorizationDigest(authorizationFiles(f.files));
  f.pr.head.sha = head; f.pr.base.sha = oldBase;
  f.pr.user = { login: "fixture-contributor" };
  f.pr.merged_at = null;   // GitHub's pull request always carries merged_at (null while open); the arrival reader reads it
  f.seal();
  const oldRoot = f.root, api = f.api;
  for (const key of Object.keys(api)) if (key.includes("/git/")) delete api[key];
  const commit = sha => ({ sha, commit: { tree: { sha: git("rev-parse", sha + "^{tree}") }, message: git("show", "-s", "--format=%B", sha),
    author: { name: "Fixture Contributor", email: "fixture@example.invalid" }, committer: { name: "Fixture Contributor", email: "fixture@example.invalid" } },
    parents: git("show", "-s", "--format=%P", sha).split(" ").filter(Boolean).map(sha => ({ sha })) });
  for (const sha of [head, base]) {
    const c = commit(sha); api[oldRoot + "/commits/" + sha] = c;
    api[oldRoot + "/git/commits/" + sha] = { sha, tree: c.commit.tree, parents: c.parents };
  }
  api[oldRoot + "/git/ref/heads/main"] = { ref: "refs/heads/main", object: { type: "commit", sha: base } };
  api[oldRoot + "/pulls/7/reviews"] = [];
  api[oldRoot + "/pulls/7/commits"] = [commit(head)];
  api[oldRoot + "/commits/" + head + "/check-runs?filter=all"] = { total_count: 0, check_runs: [] };
  const fixtureFile = path.join(directory, "transport.json"), bindir = path.join(directory, "fixture-bin"); fs.mkdirSync(bindir);
  const gh = path.join(bindir, "gh");
  fs.writeFileSync(gh, "#!/usr/bin/env node\n" + `
const fs=require('node:fs'),args=process.argv.slice(2),endpoint=args.at(-1);
if(args[0]!=='api')throw Error('only read-only API fixture');
if(args.includes('--method') && args[args.indexOf('--method')+1]!=='GET')throw Error('mutation forbidden');
const api=JSON.parse(fs.readFileSync(process.env.DELEGATION_FIXTURE));
if(!(endpoint in api))throw Error('unexpected endpoint '+endpoint);
// API2026 deliberately omits merge_commit_sha on both direct and associated PR objects.
// Emulate that response unless the real read transport explicitly requests the supported contract.
let value=api[endpoint];
if(endpoint.endsWith('/git/ref/heads/main') && api.baseReads) {
 value.object.sha=api.baseReads.shift();
 if(api.testMerges) for(const row of Object.values(api)) if(row?.head?.sha && row?.base?.ref) row.merge_commit_sha=api.testMerges.shift();
 fs.writeFileSync(process.env.DELEGATION_FIXTURE,JSON.stringify(api));
}
if(endpoint.endsWith('/rules/branches/main') && args.includes('--paginate') && args.includes('--slurp')) {
 process.stdout.write(JSON.stringify(value));
 process.exit(0);
}
if(endpoint.endsWith('/pulls/7') && endpoint+'#queue-readback' in api) {
 const counter=process.env.DELEGATION_FIXTURE+'.pr-reads';
 const n=fs.existsSync(counter)?Number(fs.readFileSync(counter,'utf8')):0;
 fs.writeFileSync(counter,String(n+1));
 if(n===(api[endpoint+'#queue-read-index']??3))value=api[endpoint+'#queue-readback'];
}
if(endpoint.startsWith('/users/')) {
 const counter=process.env.DELEGATION_FIXTURE+'.profile-reads';
 const n=fs.existsSync(counter)?Number(fs.readFileSync(counter,'utf8')):0;
 fs.writeFileSync(counter,String(n+1));
 if(n>0 && endpoint+'#readback' in api)value=api[endpoint+'#readback'];
}
const version=args.includes('X-GitHub-Api-Version: 2022-11-28');
// \`gh api -i\` (the paged reads) answers the status line and headers first; no Link header = the last page.
if(args.includes('-i'))process.stdout.write('HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n');
process.stdout.write(JSON.stringify(args.includes('--slurp')?[value]:value,
  (key,value)=>key==='merge_commit_sha'&&!version?undefined:value));
`); fs.chmodSync(gh, 0o700);
  // Keep the real hosted annotation path active, including negative verdicts.
  const env = { ...process.env, GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: path.join(directory, "step-summary.md"),
    PATH: bindir + path.delimiter + process.env.PATH, DELEGATION_FIXTURE: fixtureFile };
  const run = (...args) => { fs.writeFileSync(fixtureFile, JSON.stringify(api)); fs.rmSync(fixtureFile + ".profile-reads", { force: true }); fs.rmSync(fixtureFile + ".pr-reads", { force: true }); return spawnSync(process.execPath,
    [GATE, "--mode", "enforce", "--format", "json", "--repo", repo, "--gate-arm-wait-ms", "0", ...args],
    { cwd: directory, env, encoding: "utf8", timeout: 20000 }); };
  const pre = () => run("--arm", "pre-merge", "--pr", "7", "--head-sha", head, "--diff-base", "main");
  let r = pre(); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).highRisk, true);
  assert.equal(JSON.parse(r.stdout).queueBinding, null);
  // The actual child transport must support private-App redaction without accepting
  // conflicting App metadata or a forged/missing/finally-changed GitHub Bot profile.
  const originalApp = f.comment.performed_via_github_app, profile = structuredClone(api[f.profileEndpoint]);
  for (const value of [null, undefined]) {
    if (value === undefined) delete f.comment.performed_via_github_app; else f.comment.performed_via_github_app = value;
    r = pre(); assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  for (const app of [{ id: 1 }, {}, false]) {
    f.comment.performed_via_github_app = app; r = pre(); assert.notEqual(r.status, 0); assert.match(r.stdout, /merge-authorization-unverifiable/);
  }
  f.comment.performed_via_github_app = null;
  for (const field of ["id", "login", "type", "html_url"]) {
    api[f.profileEndpoint] = { ...profile, [field]: field === "id" ? profile.id + 1 : "forged" };
    r = pre(); assert.notEqual(r.status, 0); assert.match(r.stdout, /profile linkage/);
  }
  delete api[f.profileEndpoint]; r = pre(); assert.notEqual(r.status, 0);
  api[f.profileEndpoint] = null; r = pre(); assert.notEqual(r.status, 0);
  api[f.profileEndpoint] = profile; api[f.profileEndpoint + "#readback"] = { ...profile, html_url: "https://github.com/apps/other" };
  r = pre(); assert.notEqual(r.status, 0); assert.match(r.stdout, /profile linkage/);
  delete api[f.profileEndpoint + "#readback"];
  for (const field of ["id", "login", "type"]) {
    const saved = f.comment.user[field]; f.comment.user[field] = field === "id" ? saved + 1 : "forged";
    r = pre(); assert.notEqual(r.status, 0); f.comment.user[field] = saved;
  }
  f.comment.performed_via_github_app = originalApp;
  const pointerBody = f.pr.body;
  f.pr.body += "\n\nAssisted-by: Codex (gpt-6)\nReviewed-by: Invented Person <review@example.invalid> (@invented-review, tier=maintainer)";
  api[oldRoot + "/collaborators/invented-review/permission"] = { permission: "admin" };
  r = pre(); assert.notEqual(r.status, 0); assert.match(r.stdout, /reviewed-by-fabricated/);
  f.pr.body = pointerBody;
  // Candidate-owned config cannot widen the pinned engine's authority.
  fs.mkdirSync(path.join(directory, "config")); fs.writeFileSync(path.join(directory, "config/delegated-merge-authorities.json"), JSON.stringify({ allowAll: true }));
  const digestBefore = f.receipt.authority.digest; f.receipt.authority.digest = "0".repeat(64); f.seal();
  r = pre(); assert.notEqual(r.status, 0); assert.match(r.stdout, /merge-authorization-unverifiable/);
  f.receipt.authority.digest = digestBefore; f.seal();
  // Exercise the actual merge-group CLI with the same authenticated v1 bytes,
  // real Git trees and no APPROVED review; only the GitHub transport is mocked.
  const group = git("commit-tree", mergeTree, "-p", base, "-p", head, "-m", "queue candidate");
  git("checkout", "--detach", group);
  const associated = oldRoot + "/commits/" + group + "/pulls";
  api[associated] = [f.pr];
  const queue = (candidate = group, candidateBase = base) => run("--arm", "merge-group", "--merge-group-head", candidate, "--merge-group-base", candidateBase);
  r = queue(); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /::(?:notice|warning)::/);
  assert.equal(JSON.parse(r.stdout).highRisk, true);
  const binding = { schema: "cinatra.queue-binding/v1", repository: repo, repositoryId: f.receipt.target.repositoryId,
    pullRequest: 7, headSha: head, headRepositoryId: f.receipt.target.repositoryId, baseRef: "main", baseSha: base,
    groupHeadSha: group, parents: [base, head], groupTree: mergeTree, authority: "delegated-v1" };
  assert.deepEqual(JSON.parse(r.stdout).queueBinding, binding);
  assert.deepEqual(api[oldRoot + "/pulls/7/reviews"], []);
  // SEVERAL PULL REQUESTS IN LINE (maintainer decision of 2026-12-23): the group
  // is built on the group ahead of it, a later base than the receipt's. It binds
  // when the receipt's change applies unchanged on that base.
  git("checkout", "--detach", base);
  fs.writeFileSync(path.join(directory, "ahead.txt"), "the pull request ahead in line\n");
  git("add", "ahead.txt"); git("commit", "-m", "ahead in line (#6)\n\nAssisted-by: none");
  const ahead = git("rev-parse", "HEAD");
  const inLineTree = git("merge-tree", "--write-tree", ahead, head).split("\n")[0];
  const inLine = git("commit-tree", inLineTree, "-p", ahead, "-p", head, "-m", "queue candidate behind #6");
  api[oldRoot + "/commits/" + inLine + "/pulls"] = [f.pr];
  git("checkout", "--detach", inLine);
  r = queue(inLine, ahead); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).queueBinding, { ...binding, baseSha: ahead, groupHeadSha: inLine, parents: [ahead, head], groupTree: inLineTree });
  // the queue arm writes its pass record for exactly this verdict, and only in enforce mode
  const passRecord = `::notice::truthful-attribution-gate QUEUE-PASS v1 repository=${repo} pr=7 head=${head} group=${inLine} base=${ahead}`;
  assert.ok(r.stderr.split("\n").includes(passRecord), r.stderr);
  r = run("--arm", "merge-group", "--merge-group-head", inLine, "--merge-group-base", ahead, "--mode", "warn");
  assert.equal(r.status, 0); assert.doesNotMatch(r.stdout + r.stderr, /QUEUE-PASS/);
  // the pull request ahead landed while this group waited: the live base moved
  // to the group's own base, and the receipt still binds
  api[oldRoot + "/git/ref/heads/main"].object.sha = ahead;
  r = queue(inLine, ahead); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stderr.split("\n").includes(passRecord), r.stderr);
  // ...but not when the live base moved anywhere else
  const elsewhere = git("commit-tree", git("rev-parse", ahead + "^{tree}"), "-p", base, "-m", "another landing");
  api[oldRoot + "/git/ref/heads/main"].object.sha = elsewhere;
  r = queue(inLine, ahead); assert.notEqual(r.status, 0); assert.match(r.stdout, /merge-authorization-unverifiable/);
  assert.doesNotMatch(r.stderr, /QUEUE-PASS/);
  api[oldRoot + "/git/ref/heads/main"].object.sha = base;
  // a later base that does not descend from the receipt's base is refused
  git("checkout", "--detach", oldBase);
  fs.writeFileSync(path.join(directory, "sibling.txt"), "a base beside the receipt's\n");
  git("add", "sibling.txt"); git("commit", "-m", "sibling\n\nAssisted-by: none");
  const sibling = git("rev-parse", "HEAD");
  const siblingGroup = git("commit-tree", git("merge-tree", "--write-tree", sibling, head).split("\n")[0], "-p", sibling, "-p", head, "-m", "beside the receipt");
  api[oldRoot + "/commits/" + siblingGroup + "/pulls"] = [f.pr];
  git("checkout", "--detach", siblingGroup);
  r = queue(siblingGroup, sibling); assert.notEqual(r.status, 0); assert.match(r.stdout, /merge-authorization-unverifiable/);
  assert.match(r.stdout, /does not descend from the receipt's base/); assert.equal(JSON.parse(r.stdout).queueBinding, null);
  git("checkout", "--detach", ahead);
  git("clone", "--bare", ".", "remote.git");
  git("remote", "add", "origin", path.join(directory, "remote.git"));
  const later = git("-C", "remote.git", "-c", "user.name=" + git("config", "user.name"),
    "-c", "user.email=" + git("config", "user.email"), "commit-tree", "HEAD^{tree}", "-p", ahead, "-m", "later");
  git("-C", "remote.git", "update-ref", "refs/heads/main", later);
  fs.appendFileSync(path.join(directory, ".github/workflows/check.yml"), "on: push\n");
  git("commit", "-am", "adjacent change");
  const adjacent = git("rev-parse", "HEAD");
  git("checkout", "--detach", head);
  const rules = oldRoot + "/rules/branches/main";
  const moved = (first, last = first) => {
    api.baseReads = [first, first, last, last];
    const result = pre();
    delete api.baseReads;
    return result;
  };
  const refused = (result, reason = /actual target or governance ref moved/) => {
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, reason);
  };
  refused(moved(ahead));
  api[rules] = [[{ type: "pull_request" }]];
  refused(moved(ahead));
  api[rules].push([{ type: "merge_queue" }]);
  r = moved(ahead); assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const sha of [adjacent, group, sibling, oldBase, "e".repeat(40)]) refused(moved(sha));
  assert.equal(gateExports.hasCommitLocally(later, directory), false);
  r = moved(ahead, later); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(gateExports.hasCommitLocally(later, directory), true);
  api.testMerges = ["1", "2", "3", "4"].map(digit => digit.repeat(40));
  r = moved(ahead, later); assert.equal(r.status, 0, r.stdout + r.stderr);
  delete api.testMerges;
  refused(moved(ahead, adjacent), /actual target or governance ref changed during verification/);
  git("remote", "remove", "origin");
  delete api[rules];
  git("checkout", "--detach", group);
  // Advisory/offline reports never expose a consumable authorization binding.
  r = run("--arm", "merge-group", "--merge-group-head", group, "--merge-group-base", base, "--mode", "warn");
  assert.equal(r.status, 0); assert.equal(JSON.parse(r.stdout).queueBinding, null);
  delete api[associated]; r = queue(); assert.notEqual(r.status, 0);
  assert.match(JSON.parse(r.stdout).apiSkippedReason, /API unavailable/); assert.equal(JSON.parse(r.stdout).queueBinding, null);
  assert.doesNotMatch(r.stdout, /::(?:notice|warning)::/);
  assert.match(r.stderr, /::notice::truthful-attribution: GitHub API unavailable/);
  assert.match(r.stderr, /::warning::truthful-attribution/);
  api[associated] = [f.pr];
  // Same authorized tree with different parents is still not the frozen group.
  const olderGroup = git("commit-tree", mergeTree, "-p", oldBase, "-p", head, "-m", "older group");
  api[oldRoot + "/commits/" + olderGroup + "/pulls"] = [f.pr];
  git("checkout", "--detach", olderGroup);
  r = queue(olderGroup); assert.notEqual(r.status, 0); assert.match(r.stdout, /queue-approved-head/);
  git("checkout", "--detach", group);
  r = queue(group, oldBase); assert.notEqual(r.status, 0); assert.match(r.stdout, /queue-approved-head/);
  const altered = git("commit-tree", headTree, "-p", base, "-p", head, "-m", "different tree");
  api[oldRoot + "/commits/" + altered + "/pulls"] = [f.pr]; git("checkout", "--detach", altered);
  r = queue(altered); assert.notEqual(r.status, 0); assert.match(r.stdout, /queue-candidate-mismatch/);
  git("checkout", "--detach", group);
  api[associated] = [f.pr, { ...f.pr, number: 8 }];
  r = queue(); assert.notEqual(r.status, 0); assert.match(r.stdout, /queue-membership-ambiguous/);
  api[associated] = [f.pr];
  const queueBody = f.pr.body;
  for (const mutate of [
    () => { f.comment.updated_at = stamp(now - 58000); },
    () => { f.pr.body += "\n" + queueBody; },
    () => { api[oldRoot + "/git/ref/heads/main"].object.sha = oldBase; },
    () => { f.pr.head.sha = base; },
  ]) {
    mutate(); r = queue(); assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /merge-authorization-unverifiable/);
    f.comment.updated_at = f.comment.created_at; f.pr.body = queueBody;
    api[oldRoot + "/git/ref/heads/main"].object.sha = base; f.pr.head.sha = head;
  }
  for (const change of [pr => { pr.head.sha = base; }, pr => { pr.body += " changed during final read"; }, pr => { pr.comments++; }]) {
    const finalPr = structuredClone(f.pr); change(finalPr); api[oldRoot + "/pulls/7#queue-readback"] = finalPr;
    r = queue(); assert.notEqual(r.status, 0); assert.match(r.stdout, /queue-approved-head/);
  }
  for (const side of ["head", "base"]) {
    for (const id of [f.receipt.target.repositoryId + 1, String(f.receipt.target.repositoryId), null]) {
      const finalPr = structuredClone(f.pr); finalPr[side].repo.id = id;
      api[oldRoot + "/pulls/7#queue-readback"] = finalPr;
      r = queue(); assert.notEqual(r.status, 0); assert.match(r.stdout, /queue-approved-head/);
    }
  }
  delete api[oldRoot + "/pulls/7#queue-readback"];
  f.pr.body += "\n\nAssisted-by: Codex (gpt-6)\nReviewed-by: Invented Person <review@example.invalid> (@invented-review, tier=maintainer)";
  r = queue(); assert.notEqual(r.status, 0); assert.match(r.stdout, /reviewed-by-fabricated/); f.pr.body = queueBody;
  r = queue(); assert.equal(r.status, 0, r.stdout + r.stderr);
  // SQUASH-shaped group: the queue built ONE commit on the base, so the queued
  // head is not a parent; the queue branch's name is the hint, the tree the proof.
  const squash = git("commit-tree", mergeTree, "-p", base, "-m", "change workflow (#7)");
  const runsEndpoint = oldRoot + "/commits/" + head + "/check-runs?filter=all";
  // This gate's own run on the head is identified as a Gate-suite context is: the
  // repository's suite pins the reusable workflow, and the run must reference it.
  const suitePath = path.join(directory, "..", path.basename(directory) + "-gate-suite.json");
  t.after(() => fs.rmSync(suitePath, { force: true }));
  fs.writeFileSync(suitePath, JSON.stringify({ suiteId: "fixture", version: "1", accountable: { name: "A", email: "a@example.invalid", github: "a" },
    requiredContexts: [{ context: "truthful-attribution-gate / truthful-attribution-gate", workflow: "cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml", pinned: TAG }] }));
  let gateJob = 9100;
  const gateRun = (conclusion, extra = {}, { runId = "5100", referenced = TAG, runConclusion = conclusion } = {}) => {
    const id = gateJob++;
    api[oldRoot + "/actions/runs/" + runId] = { head_sha: extra.head_sha || head, check_suite_id: 4100, run_attempt: 1, path: ".github/workflows/truthful-attribution-gate.yml",
      event: "pull_request", workflow_id: 1, status: extra.status || "completed", conclusion: runConclusion,
      referenced_workflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${referenced}`, sha: referenced }] };
    const jobs = api[oldRoot + "/actions/runs/" + runId + "/jobs"]?.jobs || [];
    api[oldRoot + "/actions/runs/" + runId + "/jobs"] = { total_count: jobs.length + 1, jobs: [...jobs, { id }] };
    return { id, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion, completed_at: stamp(now - 30000),
      head_sha: head, app: { slug: "github-actions" }, check_suite: { id: 4100 }, html_url: `https://github.com/${repo}/actions/runs/${runId}/job/${id}`, ...extra };
  };
  const clearRuns = () => { for (const key of Object.keys(api)) if (key.includes("/actions/runs/")) delete api[key]; };
  // The queue's own record: the pull request entered the queue after its head arrived.
  const timelineEndpoint = oldRoot + "/issues/7/timeline?per_page=100";
  const activityEndpoint = "/repos/" + f.pr.head.repo.full_name + "/activity?ref=refs/heads/" + f.pr.head.ref + "&direction=desc&per_page=100";
  const enqueue = (at = now - 10000, headAt = now - 120000, pushed = head) => {
    api[timelineEndpoint] = [{ event: "committed", sha: head }, { event: "added_to_merge_queue", created_at: stamp(at) }];
    api["/repos/" + f.pr.head.repo.full_name + "/commits/" + pushed + "/check-suites?per_page=100&page=1"] = { total_count: 0, check_suites: [] };
    api[activityEndpoint] = [{ activity_type: "push", ref: "refs/heads/" + f.pr.head.ref, timestamp: stamp(headAt), before: base, after: pushed }];
  };
  enqueue();
  const squashQueue = (candidate = squash, ref = `refs/heads/gh-readonly-queue/main/pr-7-${base}`) => {
    env.GITHUB_REF = ref; git("checkout", "--detach", candidate);
    try { return run("--arm", "merge-group", "--merge-group-head", candidate, "--merge-group-base", base, "--gate-suite", suitePath); }
    finally { delete env.GITHUB_REF; }
  };
  api[oldRoot + "/commits/" + squash + "/pulls"] = [];
  const gateOk = () => { clearRuns(); api[runsEndpoint] = { total_count: 1, check_runs: [gateRun("success")] }; };
  gateOk();
  const squashBinding = { ...binding, groupHeadSha: squash, parents: [base] };
  r = squashQueue(); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).queueBinding, squashBinding);
  api[oldRoot + "/commits/" + squash + "/pulls"] = [f.pr];          // GitHub may also list the PR itself
  r = squashQueue(); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).queueBinding, squashBinding);
  // the merge shape still binds by its parents, also with a queue branch ref present
  r = squashQueue(group); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).queueBinding, binding);
  const refusals = [
    ["no queue ref", () => squashQueue(squash, "refs/heads/main"), /queue-membership-unresolved/],
    ["ref names another base", () => squashQueue(squash, `refs/heads/gh-readonly-queue/main/pr-7-${oldBase}`), /queue-membership-unresolved/],
    ["ref names another base branch", () => squashQueue(squash, `refs/heads/gh-readonly-queue/release/pr-7-${base}`), /queue-membership-unresolved/],
    ["queue list names another PR", () => { api[oldRoot + "/commits/" + squash + "/pulls"] = [{ ...f.pr, number: 8 }]; return squashQueue(); }, /queue-membership-unresolved/],
    ["ref hint points at another PR", () => {
      api[oldRoot + "/commits/" + squash + "/pulls"] = [];
      // PR 8 is complete and readable; only its head differs (it is not this group's change)
      for (const key of Object.keys(api)) {
        const other = key.replace(/\/(pulls|issues)\/7(?=$|\/|\?|#)/, "/$1/8");
        if (other !== key && !key.includes("#")) api[other] = structuredClone(api[key]);
      }
      api[oldRoot + "/pulls/8"] = { ...structuredClone(f.pr), number: 8, head: { ...structuredClone(f.pr.head), sha: oldBase } };
      api[oldRoot + "/commits/" + oldBase + "/check-runs?filter=all"] = { total_count: 0, check_runs: [] };
      return squashQueue(squash, `refs/heads/gh-readonly-queue/main/pr-8-${base}`);
    }, /queue-candidate-mismatch/],
    ["tree mismatch", () => {
      const altered = git("commit-tree", headTree, "-p", base, "-m", "different tree");
      api[oldRoot + "/commits/" + altered + "/pulls"] = [];
      return squashQueue(altered);
    }, /queue-candidate-mismatch/],
    ["head moved", () => {
      const moved = git("commit-tree", git("rev-parse", oldBase + "^{tree}"), "-p", head, "-m", "moved");
      api[oldRoot + "/commits/" + moved + "/check-runs?filter=all"] = { total_count: 0, check_runs: [] };
      f.pr.head.sha = moved; return squashQueue();
    }, /queue-candidate-mismatch/],
    ["no gate run on the head", () => { clearRuns(); api[runsEndpoint] = { total_count: 0, check_runs: [] }; return squashQueue(); }, /queue-squash-head-gate/],
    ["gate failed on the head", () => { clearRuns(); api[runsEndpoint] = { total_count: 1, check_runs: [gateRun("failure")] }; return squashQueue(); }, /queue-squash-head-gate/],
    ["gate still running on the head", () => { clearRuns(); api[runsEndpoint] = { total_count: 1, check_runs: [
      gateRun(null, { status: "in_progress", completed_at: null, started_at: stamp(now - 20000) }, { runConclusion: null })] }; return squashQueue(); }, /queue-squash-head-gate/],
    ["a sibling job carrying the gate's name passes while the gate failed", () => { clearRuns(); api[runsEndpoint] = { total_count: 2, check_runs: [
      gateRun("failure"), gateRun("success", { name: "truthful-attribution-gate / diagnostics", completed_at: stamp(now - 20000) }, { runId: "5200", runConclusion: "success" })] };
      return squashQueue(); }, /queue-squash-head-gate/],
    ["a newer same-name job of another workflow passes while the gate failed", () => { clearRuns(); api[runsEndpoint] = { total_count: 2, check_runs: [
      gateRun("failure"), gateRun("success", { completed_at: stamp(now - 20000) }, { runId: "5300", referenced: "0".repeat(40) })] };
      return squashQueue(); }, /queue-squash-head-gate/],
    ["a message-only amend after the enqueue keeps the tree", () => {
      const amended = git("commit-tree", headTree, "-p", oldBase, "-m", "change workflow, amended");
      api[oldRoot + "/commits/" + amended + "/check-runs?filter=all"] = { total_count: 0, check_runs: [] };
      f.pr.head.sha = amended; enqueue(now - 10000, now - 5000, amended);
      assert.equal(git("rev-parse", amended + "^{tree}"), headTree);
      return squashQueue();
    }, /queue-squash-enqueued-head/],
    ["the head arrived after the enqueue", () => { enqueue(now - 130000); return squashQueue(); }, /queue-squash-enqueued-head/],
    ["the newest queue entry is a removal", () => {
      api[timelineEndpoint] = [{ event: "added_to_merge_queue", created_at: stamp(now - 10000) }, { event: "removed_from_merge_queue", created_at: stamp(now - 9000) }];
      return squashQueue(); }, /queue-squash-enqueued-head/],
    ["no queue entry in the timeline", () => { api[timelineEndpoint] = [{ event: "committed", sha: head }]; return squashQueue(); }, /queue-squash-enqueued-head/],
  ];
  for (const [name, attempt, code] of refusals) {
    r = attempt();
    assert.notEqual(r.status, 0, name + ": " + r.stdout + r.stderr);
    assert.match(r.stdout, code, name);
    assert.equal(JSON.parse(r.stdout).queueBinding, null, name);
    f.pr.head.sha = head; api[oldRoot + "/commits/" + squash + "/pulls"] = [];
    gateOk(); enqueue();
  }
  for (const key of Object.keys(api)) if (/\/(pulls|issues)\/8(?=$|\/|\?)/.test(key)) delete api[key];
  git("checkout", "--detach", group);
  // A real qualified review still authorizes unrelated work; it receives the
  // same exact current identity projection, without a fabricated delegation.
  const reviewEndpoint = oldRoot + "/pulls/7/reviews";
  f.pr.body = "Assisted-by: Codex (gpt-6)\nReviewed-by: Fixture Reviewer <review@example.invalid> (@fixture-reviewer, tier=maintainer)";
  api[reviewEndpoint] = [{ id: 7100001, state: "APPROVED", user: { login: "fixture-reviewer" }, commit_id: head, submitted_at: stamp(now - 1000) }];
  api[oldRoot + "/collaborators/fixture-reviewer/permission"] = { permission: "maintain" };
  // §5d: the review must count at the enqueued head — the head arrived (was pushed) two minutes before it.
  api[oldRoot + "/git/commits/" + head].committer = { date: stamp(now - 120000) };
  api[oldRoot + "/commits/" + head + "/check-suites?per_page=100&page=1"] = { total_count: 0, check_suites: [] };
  api[oldRoot + "/issues/7/timeline?per_page=100"] = [];
  api["/repos/" + f.pr.head.repo.full_name + "/activity?ref=refs/heads/" + f.pr.head.ref + "&direction=desc&per_page=100"] =
    [{ activity_type: "push", ref: "refs/heads/" + f.pr.head.ref, timestamp: stamp(now - 120000), before: base, after: head }];
  r = queue(); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).queueBinding, { ...binding, authority: "review" });
  // the review authority binds a squash-shaped group the same way
  gateOk(); enqueue();
  r = squashQueue(); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).queueBinding, { ...squashBinding, authority: "review" });
  clearRuns(); api[runsEndpoint] = { total_count: 0, check_runs: [] };
  r = squashQueue(); assert.notEqual(r.status, 0); assert.match(r.stdout, /queue-squash-head-gate/);
  api[timelineEndpoint] = [];
  git("checkout", "--detach", group);
  for (const change of [pr => { pr.head.sha = base; }, pr => { pr.base.ref = "release"; },
    pr => { pr.head.repo.id++; }, pr => { pr.base.repo.id++; }, pr => { pr.draft = true; }]) {
    const finalPr = structuredClone(f.pr); change(finalPr);
    // The final read of the pull request: read 0 is the queue arm's own, reads 1 and 2 are the
    // head-arrival reading of the review (§5d reads the head twice), read 3 the final one.
    api[oldRoot + "/pulls/7#queue-read-index"] = 3;
    api[oldRoot + "/pulls/7#queue-readback"] = finalPr;
    r = queue(); assert.notEqual(r.status, 0); assert.equal(JSON.parse(r.stdout).queueBinding, null);
    assert.match(r.stdout, /queue-binding-unverifiable/);
  }
  delete api[oldRoot + "/pulls/7#queue-read-index"]; delete api[oldRoot + "/pulls/7#queue-readback"];
  for (const side of ["head", "base"]) {
    const id = f.pr[side].repo.id; f.pr[side].repo.id = String(id);
    r = queue(); assert.notEqual(r.status, 0); assert.equal(JSON.parse(r.stdout).queueBinding, null); f.pr[side].repo.id = id;
  }
  // Declaring bad delegated authority cannot use this otherwise valid review.
  f.pr.body += "\nMerge authorization: invalid";
  r = queue(); assert.notEqual(r.status, 0); assert.equal(JSON.parse(r.stdout).queueBinding, null);
  // The MACHINE arm: no approval, a Gate-suite record in the body, and a change
  // this fixture's high-risk list does not hold. The suite's audit is 40 days old,
  // so the verdict carries a warning; the binding is issued beside it.
  api[reviewEndpoint] = [];
  const machineDefaults = path.join(directory, "..", path.basename(directory) + "-defaults.json"), machineSuite = path.join(directory, "..", path.basename(directory) + "-machine-suite.json");
  t.after(() => { for (const file of [machineDefaults, machineSuite]) fs.rmSync(file, { force: true }); });
  fs.writeFileSync(machineDefaults, JSON.stringify({ highRiskGlobs: ["**/auth/**"] }));
  const machineSuiteOf = (days) => fs.writeFileSync(machineSuite, JSON.stringify({ suiteId: "fixture", version: "2026.12", accountable: { name: "A Person", email: "a@example.invalid", github: "a-person" },
    requiredContexts: JSON.parse(fs.readFileSync(suitePath, "utf8")).requiredContexts, lastAuditedAt: new Date(now - days * 86400000).toISOString().slice(0, 10), auditEvidence: "https://example.invalid/audit" }));
  machineSuiteOf(40);
  const machineRecord = "Gate-suite: fixture@2026.12\nAccountable: A Person <a@example.invalid> (@a-person)\nAssisted-by: Claude Code (claude-opus-5-6)";
  // the message GitHub's queue writes for a pull request with several commits
  const machineMessage = `change workflow (#7)\n\n${machineRecord}\n\n---------\n\nCo-authored-by: groganz-bot[bot] <293224031+groganz-bot[bot]@users.noreply.github.com>`;
  const asBot = (tree, parent, message = machineMessage) => {
    const r = spawnSync("git", ["commit-tree", tree, "-p", parent, "-m", message], { cwd: directory, encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "groganz-bot[bot]", GIT_AUTHOR_EMAIL: "293224031+groganz-bot[bot]@users.noreply.github.com" } });
    assert.equal(r.status, 0, r.stderr); return r.stdout.trim();
  };
  const machineGroup = asBot(inLineTree, ahead);
  api[oldRoot + "/commits/" + machineGroup + "/pulls"] = [];
  f.pr.body = `What changes.\n\n${machineRecord}`;
  const machineArgs = ["--gate-suite", machineSuite, "--high-risk-defaults", machineDefaults];
  const machineQueueOf = (group, ...more) => {
    env.GITHUB_REF = `refs/heads/gh-readonly-queue/main/pr-7-${ahead}`; git("checkout", "--detach", group);
    try { return run("--arm", "merge-group", "--merge-group-head", group, "--merge-group-base", ahead, ...machineArgs, ...more); }
    finally { delete env.GITHUB_REF; }
  };
  const machineQueue = (...more) => machineQueueOf(machineGroup, ...more);
  gateOk(); enqueue();
  // the body stands corrected, but the group was built from another text: what would land is not what was judged
  for (const other of [machineMessage.replace("2026.12", "2026.11"), machineMessage.replace(/Gate-suite:.*\nAccountable:.*\n/, ""),
    machineMessage.replace("Claude Code (claude-opus-5-6)", "none"), machineMessage.replace("claude-opus-5-6", "claude-opus-5-5"),
    machineMessage.replace("Assisted-by:", "Reviewed-by: A Person <a@example.invalid> (@a-person, tier=maintainer)\nAssisted-by:")]) {
    const group = asBot(inLineTree, ahead, other);
    api[oldRoot + "/commits/" + group + "/pulls"] = [];
    const refused = machineQueueOf(group);
    assert.notEqual(refused.status, 0, other); assert.equal(JSON.parse(refused.stdout).queueBinding, null);
    assert.ok(JSON.parse(refused.stdout).findings.some((x) => x.code === "queue-approved-head" && /group commit's/.test(x.message)), refused.stdout);
  }
  const machinePass = `::notice::truthful-attribution-gate QUEUE-PASS v1 repository=${repo} pr=7 head=${head} group=${machineGroup} base=${ahead}`;
  r = machineQueue(); assert.equal(r.status, 0, r.stdout + r.stderr);
  const machineReport = JSON.parse(r.stdout);
  assert.deepEqual(machineReport.queueBinding, { ...squashBinding, baseSha: ahead, groupHeadSha: machineGroup, parents: [ahead], groupTree: inLineTree, authority: "gate-suite" });
  assert.deepEqual([machineReport.findingCount, machineReport.findings.map((x) => [x.code, x.severity])], [1, [["gate-suite-audit-stale", "warning"]]], "the warning stays in the report");
  assert.ok(r.stderr.split("\n").includes(machinePass), r.stderr);
  const machineBody = f.pr.body;
  for (const [name, arrange, more, code] of [
    ["an audit past its limit is an error", () => machineSuiteOf(80), [], /gate-suite-fabricated/],
    ["the change is high-risk", () => {}, ["--high-risk-defaults", path.join(import.meta.dirname, "..", "..", "config", "high-risk-defaults.json")], /high-risk-without-maintainer/],
    ["the required run failed at the enqueued head", () => { clearRuns(); api[runsEndpoint] = { total_count: 1, check_runs: [gateRun("failure")] }; }, [], /gate-suite-fabricated/],
    ["a Reviewed-by outside the record", () => { f.pr.body = `Reviewed-by: someone\n\n${machineBody}`; }, [], /declares a Reviewed-by/],
    ["a second Gate-suite line", () => { f.pr.body = machineBody.replace("Gate-suite:", "Gate-suite: fixture@2026.11\nGate-suite:"); }, [], /record is malformed/],
    ["a delegation that does not verify", () => { f.pr.body = `Merge authorization: invalid\n\n${machineBody}`; }, [], /merge-authorization-unverifiable/],
    ["an approver whose permission cannot be read", () => { api[reviewEndpoint] = [{ id: 7100002, state: "APPROVED", user: { login: "unread-reviewer" }, commit_id: head, submitted_at: stamp(now - 1000) }]; }, [], /not read as absent/],
    ["no Gate-suite record", () => { f.pr.body = "What changes."; }, [], /queue-approved-head/],
  ]) {
    arrange(); r = machineQueue(...more);
    assert.notEqual(r.status, 0, name + ": " + r.stdout + r.stderr); assert.match(r.stdout, code, name);
    assert.equal(JSON.parse(r.stdout).queueBinding, null, name); assert.doesNotMatch(r.stderr, /QUEUE-PASS/, name);
    machineSuiteOf(40); gateOk(); f.pr.body = machineBody; api[reviewEndpoint] = [];
  }
  r = machineQueue("--mode", "warn"); assert.equal(r.status, 0); assert.equal(JSON.parse(r.stdout).queueBinding, null); assert.doesNotMatch(r.stderr, /QUEUE-PASS/);
  // ...and that same commit, landed, is read by the post-merge arm the same way.
  const openPr = structuredClone(f.pr), landedRow = commit(machineGroup), machineRuns = oldRoot + "/commits/" + machineGroup + "/check-runs?filter=all";
  Object.assign(f.pr, { state: "closed", merged: true, merge_commit_sha: machineGroup, merged_at: stamp(now - 5000) });
  api[oldRoot + "/commits/" + machineGroup + "/pulls"] = [f.pr]; api[oldRoot + "/commits/" + machineGroup] = landedRow;
  api[oldRoot + "/git/commits/" + machineGroup] = { sha: machineGroup, tree: landedRow.commit.tree, parents: landedRow.parents };
  api[machineRuns] = { total_count: 0, check_runs: [] };
  r = run("--arm", "post-merge", "--commit", machineGroup, ...machineArgs);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).findings.filter((x) => x.severity !== "notice").map((x) => x.code), ["gate-suite-audit-stale"], r.stdout);
  for (const key of Object.keys(openPr)) f.pr[key] = openPr[key];
  if (!("merge_commit_sha" in openPr)) delete f.pr.merge_commit_sha;
  clearRuns(); api[runsEndpoint] = { total_count: 0, check_runs: [] }; api[timelineEndpoint] = [];
  git("checkout", "--detach", group);
  f.pr.body = queueBody; api[reviewEndpoint] = [];
  const ref = authorizationPointer(f.pr.body);
  git("switch", "main"); git("merge", "--squash", "feature/work");
  git("commit", "-m", `change workflow (#7)\n\nAssisted-by: Codex (gpt-6)\nMerge-authorization: delegated-v1 ${ref.url} sha256:${ref.digest}`);
  const landed = git("rev-parse", "HEAD"), landedCommit = commit(landed);
  f.pr.state = "closed"; f.pr.merged = true; f.pr.merge_commit_sha = landed; f.pr.merged_at = stamp(now - 58000);
  api[oldRoot + "/commits/" + landed + "/pulls"] = [f.pr];
  api[oldRoot + "/git/commits/" + landed] = { sha: landed, tree: landedCommit.commit.tree, parents: landedCommit.parents };
  api[oldRoot + "/commits/" + landed] = landedCommit;
  const post = () => run("--arm", "post-merge", "--commit", landed);
  r = post(); assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout).queueBinding, null);
  f.comment.performed_via_github_app = null;
  r = post(); assert.equal(r.status, 0, r.stdout + r.stderr);
  f.comment.performed_via_github_app = originalApp;
  api[oldRoot + "/git/commits/" + landed].parents = [{ sha: oldBase }];
  r = post(); assert.notEqual(r.status, 0); assert.match(r.stdout, /merge-authorization-unverifiable/);
  api[oldRoot + "/git/commits/" + landed].parents = landedCommit.parents;
  // A MERGE-QUEUE landing behind another pull request (maintainer decision of
  // 2026-12-23): the landed commit IS the group head, on the group ahead of it.
  // The proof is this gate's passed merge_group run on that commit.
  const queueLanded = git("commit-tree", git("merge-tree", "--write-tree", ahead, head).split("\n")[0], "-p", ahead,
    "-m", `change workflow (#7)\n\nAssisted-by: Codex (gpt-6)\nMerge-authorization: delegated-v1 ${ref.url} sha256:${ref.digest}`);
  const queueLandedCommit = commit(queueLanded);
  f.pr.merge_commit_sha = queueLanded;
  api[oldRoot + "/commits/" + queueLanded + "/pulls"] = [f.pr];
  api[oldRoot + "/git/commits/" + queueLanded] = { sha: queueLanded, tree: queueLandedCommit.commit.tree, parents: queueLandedCommit.parents };
  api[oldRoot + "/commits/" + queueLanded] = queueLandedCommit;
  const landedRuns = oldRoot + "/commits/" + queueLanded + "/check-runs?filter=all";
  const actionsRun = (runId, jobId, runExtra = {}, checkExtra = {}) => {
    api[oldRoot + "/actions/runs/" + runId] = { head_sha: queueLanded, check_suite_id: Number(runId) + 1, run_attempt: 1, path: ".github/workflows/truthful-attribution-gate.yml",
      event: "merge_group", head_branch: `gh-readonly-queue/main/pr-7-${ahead}`, workflow_id: 1, status: "completed", conclusion: "success",
      referenced_workflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }], ...runExtra };
    api[oldRoot + "/actions/runs/" + runId + "/jobs"] = { total_count: 1, jobs: [{ id: jobId }] };
    return { id: jobId, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success", completed_at: stamp(now - 20000),
      head_sha: queueLanded, app: { slug: "github-actions" }, check_suite: { id: Number(runId) + 1 }, html_url: `https://github.com/${repo}/actions/runs/${runId}/job/${jobId}`, ...checkExtra };
  };
  const selfRun = () => actionsRun("6200", 9700, { event: "push", head_branch: "main", status: "in_progress", conclusion: null },
    { status: "in_progress", conclusion: null, completed_at: null });
  const queueRuns = (runExtra = {}, checkExtra = {}, record = `truthful-attribution-gate QUEUE-PASS v1 repository=${repo} pr=7 head=${head} group=${queueLanded} base=${ahead}`) => {
    api[landedRuns] = { total_count: 2, check_runs: [actionsRun("6100", 9600, runExtra, checkExtra), selfRun()] };
    api["/repos/" + repo + "/check-runs/9600/annotations"] = record === null ? [] : [{ annotation_level: "notice", message: record }];
  };
  const hostRunId = env.GITHUB_RUN_ID;
  const postQueued = () => { env.GITHUB_RUN_ID = "6200"; try { return run("--arm", "post-merge", "--commit", queueLanded, "--gate-suite", suitePath); } finally { env.GITHUB_RUN_ID = hostRunId; if (hostRunId === undefined) delete env.GITHUB_RUN_ID; } };
  queueRuns();
  r = postQueued(); assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const [name, arrange] of [
    ["no merge_group run on the landed commit", () => { api[landedRuns] = { total_count: 1, check_runs: [selfRun()] }; }],
    ["the merge_group run was for another pull request", () => queueRuns({ head_branch: `gh-readonly-queue/main/pr-8-${ahead}` })],
    ["the merge_group run was on another base", () => queueRuns({ head_branch: `gh-readonly-queue/main/pr-7-${base}` })],
    ["the merge_group run failed", () => queueRuns({ conclusion: "failure" }, { conclusion: "failure" })],
    ["the merge_group run came from another caller workflow", () => queueRuns({ path: ".github/workflows/other.yml" })],
    ["a green merge_group run without the queue pass record (warn mode)", () => queueRuns({}, {}, null)],
    ["the pass record of another group", () => queueRuns({}, {}, `truthful-attribution-gate QUEUE-PASS v1 repository=${repo} pr=7 head=${head} group=${inLine} base=${ahead}`)],
  ]) {
    arrange(); r = postQueued();
    assert.notEqual(r.status, 0, name + ": " + r.stdout + r.stderr); assert.match(r.stdout, /merge-authorization-unverifiable/, name);
  }
  queueRuns();
  delete env.GITHUB_RUN_ID;
  r = run("--arm", "post-merge", "--commit", queueLanded, "--gate-suite", suitePath);
  if (hostRunId !== undefined) env.GITHUB_RUN_ID = hostRunId;
  assert.notEqual(r.status, 0, "without this run's own identity the caller workflow cannot be compared"); assert.match(r.stdout, /merge-authorization-unverifiable/);
});

// =========================================================================
// §6b — the IN-BRANCH CORRECTION COVER (pre-merge check 5).
//
// A historical bot-identity commit that landed with no named `Assisted-by`
// cannot be given one: its message is fixed. Check 5 read each range commit's
// OWN message only, so such a commit could never go green without rewriting the
// branch's history — on a long-lived PR that discards every review and every
// green check (cinatra#3079 sat blocked on exactly two such commits).
//
// The coordinator's merge road has accepted an IN-BRANCH correction record
// since 2026-09-14 (its check `4-assisted-union`): a later commit
// in the same PR range naming the commit's FULL sha and carrying its own named
// Assisted-by covers it. These tests hold the engine to the SAME rule — and to
// every refusal that rule does not relax.
//
// The new export is reached through the namespace so this file still LINKS
// against a build without it (the §6b tests then fail on their own — red-first).
// =========================================================================

const CC_ASSISTED = "Assisted-by: Claude Code (claude-opus-5)";
const CC_BOT = {
  authorName: "groganz-bot[bot]",
  authorEmail: "293224031+groganz-bot[bot]@users.noreply.github.com",
  committerName: "groganz-bot[bot]",
  committerEmail: "293224031+groganz-bot[bot]@users.noreply.github.com",
};
const CC_HUMAN = {
  authorName: "Sandro Groganz", authorEmail: "sandro@cinatra.ai",
  committerName: "Sandro Groganz", committerEmail: "sandro@cinatra.ai",
};
// The real records (cinatra#3079): the two historical commits and the two
// empty correction commits that name them.
const CC_T1 = "37191425e50161fb1ed4e691f06c677f6a612b7d";
const CC_T2 = "b66f514dadd79ac9bf99c2139f209747bc623c30";
const CC_C1 = "9cee349b1c88f0cc95a00f483a816026ef69e51a";
const CC_C2 = "9d1b85746454466f43ed0c03dd78e11ee9ffc076";

/**
 * A pre-merge ctx from commits given NEWEST FIRST — the order the arm itself
 * sees, because it builds rangeIdentities with `git log <base>..HEAD`
 * (rangeCommitIdentities), which is newest-first. A LATER commit therefore sits
 * at a LOWER index, and the order contract is pinned by its own test below.
 */
function ccCtx(commits, extra = {}) {
  return {
    changedFiles: ["src/x.ts"],
    rangeIdentities: commits.map((c) => ({ sha: c.sha, ...(c.identity || CC_BOT) })),
    messageBySha: Object.fromEntries(commits.map((c) => [c.sha, c.message])),
    rangeMessages: commits.map((c) => c.message),
    defaults: DEFAULTS_OK, repoSuite: null,
    ...extra,
  };
}
const ccNoAssisted = (what) => `fix(agents): ${what}\n\nA real change with no record of its own.`;
const ccNoneAssisted = (what) => `fix(agents): ${what}\n\nA real change.\n\nAssisted-by: none`;
// The REAL correction shape: the pointer is the SUBJECT line, the record's own
// named Assisted-by sits in the trailer block.
const ccSubjectCorrection = (target, assisted = CC_ASSISTED) =>
  [`Correction-for: ${target}`, "", "An empty correction record for the commit above. The branch content is unchanged.", "", assisted].join("\n");
// The earlier example's shape: the pointer sits IN the trailer block.
const ccTrailerCorrection = (target, assisted = CC_ASSISTED) =>
  ["record: restate the record for the commit above", "", assisted, `Correction-for: ${target}`].join("\n");
const ccFlagged = (r) => r.findings.filter((f) => f.code === "agent-commit-no-assisted");

test("§6b an in-branch Correction-for record naming the commit IN FULL covers check 5 for it", () => {
  const r = analyzePreMerge(ccCtx([
    { sha: CC_C1, message: ccSubjectCorrection(CC_T1) },   // later (newest-first => index 0)
    { sha: CC_T1, message: ccNoAssisted("the historical commit") },
  ]));
  assert.deepEqual(ccFlagged(r), [],
    "a later in-range correction naming the full sha and naming its agent IS the record: " + JSON.stringify(r.findings));
  const disclosed = r.findings.find((f) => f.code === "agent-commit-corrected");
  assert.ok(disclosed, "the cover is DISCLOSED, never silent: " + JSON.stringify(r.findings));
  assert.equal(disclosed.severity, "notice", "a disclosure never fails the gate");
  assert.match(disclosed.message, /9cee349b/, "the notice names the correction that covers it");
  // The same holds when the corrected commit's own record is the untrue
  // `Assisted-by: none` (cinatra#3079's first commit), not merely absent.
  const none = analyzePreMerge(ccCtx([
    { sha: CC_C1, message: ccSubjectCorrection(CC_T1) },
    { sha: CC_T1, message: ccNoneAssisted("the historical commit") },
  ]));
  assert.deepEqual(ccFlagged(none), [], JSON.stringify(none.findings));
});

test("§6b the pointer may sit in the TRAILER BLOCK as well as in the subject line", () => {
  const r = analyzePreMerge(ccCtx([
    { sha: CC_C1, message: ccTrailerCorrection(CC_T1) },
    { sha: CC_T1, message: ccNoAssisted("the historical commit") },
  ]));
  assert.deepEqual(ccFlagged(r), [], JSON.stringify(r.findings));
});

test("§6b the correction commit is itself a bot-identity commit and passes check 5 on its OWN named Assisted-by", () => {
  const r = analyzePreMerge(ccCtx([
    { sha: CC_C1, message: ccSubjectCorrection(CC_T1) },
    { sha: CC_T1, message: ccNoAssisted("the historical commit") },
  ]));
  assert.ok(looksLikeAgent({ name: CC_BOT.authorName, email: CC_BOT.authorEmail }, {}),
    "the fixture identity must really be a known agent, or this proves nothing");
  assert.deepEqual(r.findings.filter((f) => /9cee349b/.test(f.message) && f.code === "agent-commit-no-assisted"), [],
    "the correction names its agent, so check 5 is satisfied on the correction itself");
  // ...and a correction that names NO agent trips check 5 on its own account.
  const bare = analyzePreMerge(ccCtx([
    { sha: CC_C1, message: [`Correction-for: ${CC_T1}`, "", "An empty correction record with no record of its own."].join("\n") },
    { sha: CC_T1, message: ccNoAssisted("the historical commit") },
  ]));
  assert.equal(ccFlagged(bare).length, 2, "neither the correction nor its target has a record: " + JSON.stringify(bare.findings));
});

test("§6b a later commit that only MENTIONS the sha in prose covers nothing", () => {
  const prose = [
    "chore: follow-up work",
    "",
    `Re-does what ${CC_T1} did (Correction-for that commit, morally), and`,
    `mentions Correction-for: ${CC_T1} inside a sentence rather than on its own line.`,
    "",
    CC_ASSISTED,
  ].join("\n");
  const r = analyzePreMerge(ccCtx([
    { sha: CC_C1, message: prose },
    { sha: CC_T1, message: ccNoAssisted("the historical commit") },
  ]));
  assert.equal(ccFlagged(r).length, 1, "a body mention is not a record — only the structured line counts: " + JSON.stringify(r.findings));
  assert.match(ccFlagged(r)[0].message, /37191425/);
});

test("§6b an ABBREVIATED sha — or a pointer that breaks the grammar — covers nothing", () => {
  for (const pointer of [
    `Correction-for: ${CC_T1.slice(0, 12)}`,          // abbreviated
    `Correction-for: ${CC_T1.slice(0, 39)}`,          // one hex short of full
    `Correction-for:${CC_T1}`,                        // no separating space
    `Correction-for: ${CC_T1} (the test-tier fix)`,   // trailing prose on the line
    `correction-for: ${CC_T1}`,                       // wrong case on the key
    `# Correction-for: ${CC_T1}`,                     // not line-anchored
  ]) {
    const r = analyzePreMerge(ccCtx([
      { sha: CC_C1, message: [pointer, "", "An empty correction record.", "", CC_ASSISTED].join("\n") },
      { sha: CC_T1, message: ccNoAssisted("the historical commit") },
    ]));
    assert.equal(ccFlagged(r).length, 1, `"${pointer}" must not cover anything: ` + JSON.stringify(r.findings));
  }
});

test("§6b a correction whose own Assisted-by is `none` — or absent — covers nothing", () => {
  const none = analyzePreMerge(ccCtx([
    { sha: CC_C1, message: ccSubjectCorrection(CC_T1, "Assisted-by: none") },
    { sha: CC_T1, message: ccNoAssisted("the historical commit") },
  ]));
  assert.ok(ccFlagged(none).some((f) => /37191425/.test(f.message)),
    "a correction that names no agent replaces one missing record with another: " + JSON.stringify(none.findings));
  const absent = analyzePreMerge(ccCtx([
    { sha: CC_C1, message: [`Correction-for: ${CC_T1}`, "", "An empty correction record with no Assisted-by at all."].join("\n") },
    { sha: CC_T1, message: ccNoAssisted("the historical commit") },
  ]));
  assert.ok(ccFlagged(absent).some((f) => /37191425/.test(f.message)), JSON.stringify(absent.findings));
});

test("§6b a correction EARLIER in the range than the commit it names covers nothing", () => {
  // NEWEST FIRST: the target at index 0 is LATER than the correction at index 1.
  const r = analyzePreMerge(ccCtx([
    { sha: CC_T1, message: ccNoAssisted("the historical commit") },
    { sha: CC_C1, message: ccSubjectCorrection(CC_T1) },
  ]));
  assert.equal(ccFlagged(r).length, 1,
    "only a LATER commit can supply the record (the merge road's rule sentence): " + JSON.stringify(r.findings));
  assert.match(ccFlagged(r)[0].message, /37191425/);
});

test("§6b a correction naming a DIFFERENT commit covers only that commit", () => {
  const r = analyzePreMerge(ccCtx([
    { sha: CC_C1, message: ccSubjectCorrection(CC_T2) },   // names T2, not T1
    { sha: CC_T2, message: ccNoAssisted("the second historical commit") },
    { sha: CC_T1, message: ccNoAssisted("the first historical commit") },
  ]));
  const flagged = ccFlagged(r);
  assert.equal(flagged.length, 1, JSON.stringify(r.findings));
  assert.match(flagged[0].message, /37191425/, "T1 is still uncovered; only T2 was named");
});

test("§6b a correction OUTSIDE the PR range covers nothing", () => {
  // The correction exists (its message is even in the range's message list) but
  // it is not a commit of this range — exactly as the merge road reads only the
  // pull request's own commits.
  const r = analyzePreMerge({
    ...ccCtx([{ sha: CC_T1, message: ccNoAssisted("the historical commit") }]),
    rangeMessages: [ccNoAssisted("the historical commit"), ccSubjectCorrection(CC_T1)],
  });
  assert.equal(ccFlagged(r).length, 1, "the cover is IN-BRANCH: " + JSON.stringify(r.findings));
});

test("§6b a commit cannot correct ITSELF", () => {
  const selfCorrecting = [`Correction-for: ${CC_T1}`, "", "A commit pointing at its own sha.", "", "Assisted-by: none"].join("\n");
  const r = analyzePreMerge(ccCtx([{ sha: CC_T1, message: selfCorrecting }]));
  assert.equal(ccFlagged(r).length, 1, "a record cannot correct itself (§6): " + JSON.stringify(r.findings));
});

test("§6b cinatra#3079's real shape — two historical bot commits, two later correction records — goes green", () => {
  const r = analyzePreMerge(ccCtx([
    { sha: CC_C2, message: ccSubjectCorrection(CC_T2) },                       // PR head
    { sha: CC_C1, message: ccSubjectCorrection(CC_T1) },
    { sha: "c".repeat(40), message: `feat: ordinary work\n\n${CC_ASSISTED}`, identity: CC_BOT },
    { sha: CC_T2, message: ccNoAssisted("fix leg 8, which reached the branch without a record") },
    { sha: CC_T1, message: ccNoneAssisted("the settled-skills-step integration tier") },
    { sha: "d".repeat(40), message: "docs: a human note\n\nAssisted-by: none", identity: CC_HUMAN },
  ]));
  assert.deepEqual(ccFlagged(r), [],
    "the branch carries the record for both historical commits: " + JSON.stringify(r.findings));
  assert.equal(r.findings.filter((f) => f.code === "agent-commit-corrected").length, 2,
    "both covers are disclosed: " + JSON.stringify(r.findings));
});

test("§6b inBranchCorrectionCover: pure, case-insensitive on the named sha, empty on nothing to read", () => {
  const cover = gateExports.inBranchCorrectionCover({
    rangeIdentities: [{ sha: CC_C1, ...CC_BOT }, { sha: CC_T1, ...CC_BOT }],
    messageBySha: { [CC_C1]: ccSubjectCorrection(CC_T1.toUpperCase()), [CC_T1]: ccNoAssisted("x") },
  });
  assert.equal(cover.get(CC_T1), CC_C1, "an upper-case hex pointer names the same commit");
  assert.equal(gateExports.inBranchCorrectionCover({}).size, 0, "no range, no cover");
  // The TARGET must be in the range too: a pointer at a commit this range does
  // not contain covers nothing and leaves no entry behind.
  assert.equal(gateExports.inBranchCorrectionCover({
    rangeIdentities: [{ sha: CC_C1, ...CC_BOT }],
    messageBySha: { [CC_C1]: ccSubjectCorrection(CC_T2) },
  }).size, 0, "a correction naming a commit outside this range covers nothing");
  assert.equal(gateExports.inBranchCorrectionCover({ rangeIdentities: [{ sha: CC_C1, ...CC_BOT }] }).size, 0,
    "a range with no messages reads no correction (fail closed)");
});

test("§6b the order contract: rangeCommitIdentities emits NEWEST FIRST, so a LATER commit sits at a LOWER index", () => {
  const { dir, g } = tmpGitRepo();
  fs.writeFileSync(path.join(dir, "base.txt"), "base");
  g("add", "-A"); g("commit", "-q", "-m", "base commit");
  const base = g("rev-parse", "HEAD").stdout.trim();
  fs.writeFileSync(path.join(dir, "older.txt"), "older");
  g("add", "-A"); g("commit", "-q", "-m", "the OLDER branch commit");
  const older = g("rev-parse", "HEAD").stdout.trim();
  fs.writeFileSync(path.join(dir, "newer.txt"), "newer");
  g("add", "-A"); g("commit", "-q", "-m", `Correction-for: ${older}\n\nAn empty correction record.\n\n${CC_ASSISTED}`);
  const newer = g("rev-parse", "HEAD").stdout.trim();

  const ids = rangeCommitIdentities(base, dir);
  assert.deepEqual(ids.map((i) => i.sha), [newer, older],
    "the pre-merge range array is git-log order — newest first; §6b's 'later' reading depends on it");
  assert.equal(rangeCommitMessages(base, dir)[0].split("\n")[0], `Correction-for: ${older}`);

  // ...and the cover computed over that REAL array covers the older commit.
  const cover = gateExports.inBranchCorrectionCover({
    rangeIdentities: ids,
    messageBySha: Object.fromEntries(ids.map((i) => [i.sha, rangeCommitMessages(base, dir)[ids.indexOf(i)]])),
  });
  assert.equal(cover.get(older), newer, "the later commit covers the older one");
  fs.rmSync(dir, { recursive: true, force: true });
});

// =========================================================================
// §3b — MANIFEST CONTENT RULES (devops#271). A suite may name a JSON manifest
// whose changes are high-risk only for the CONTENT changes it lists (the
// owner's decision of 2026-09-24): an entry ADDED under a named subtree (a
// display, a renderer, an export) or a CHANGED value at a named key (the
// dependency sets). Every other change to that file — a removed entry, a
// changed representation claim, a version bump, a reorder — is not high-risk,
// and the report says so. The rule path leaves the repository's own
// highRiskPaths globs; the central defaults still apply everywhere. A malformed
// rule, and a rule file that is not valid JSON at either end, are refused by
// name (fail closed = high-risk).
// =========================================================================

const MR_DEFAULTS_PATH = path.join(import.meta.dirname, "..", "..", "config", "high-risk-defaults.json");
const MR_DEFAULTS = loadJsonSafe(MR_DEFAULTS_PATH);
const MR_RULE = {
  path: "package.json",
  addedUnder: ["cinatra.displays", "cinatra.renderers", "exports"],
  changedKeys: ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"],
};

/** A pack suite shaped like the live ones: the central defaults, the pack's own paths, and the rule (null = no key). */
function mrSuite({ rules = [MR_RULE], extraPaths = ["package.json", "extension-kind-gate.mjs"] } = {}) {
  const value = {
    suiteId: "example-artifact-core",
    version: "2026.09.2",
    highRiskPaths: [...MR_DEFAULTS.value.highRiskGlobs, ...extraPaths],
  };
  if (rules !== null) value.highRiskManifestRules = rules;
  return { ok: true, value };
}

/** The pack manifest at the base of every case. */
function mrManifest() {
  return {
    name: "@cinatra-ai/example-artifact",
    version: "0.1.0",
    type: "module",
    peerDependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
    devDependencies: { typescript: "^5.6.3", vitest: "^2.1.8" },
    cinatra: {
      kind: "artifact",
      displays: { detail: { entry: "./src/displays/detail.tsx", representations: ["text/plain"] } },
      renderers: { detail: { entry: "./src/renderers/detail.tsx", representations: ["text/plain"] } },
    },
    exports: { ".": "./src/index.ts", "./src/renderers/detail": "./src/renderers/detail.tsx" },
  };
}

/** The file's JSON at both ends, in the jsonFileAtRef shape main() collects (undefined = absent). */
function mrFiles(base, head, file = "package.json") {
  const side = (v) => (v === undefined ? { ok: false, reason: "absent-at-ref", absent: true } : { ok: true, value: v });
  return { [file]: { base: side(base), head: side(head) } };
}

function mrClassify(head, { base = mrManifest(), files = ["package.json"], suite = mrSuite() } = {}) {
  return classifyHighRisk(files, MR_DEFAULTS, suite, { manifestFiles: mrFiles(base, head) });
}

test("§3b an ADDED display is high-risk, and the report names the subtree", () => {
  const head = mrManifest();
  head.cinatra.displays.summary = { entry: "./src/displays/summary.tsx", representations: ["text/plain"] };
  const r = mrClassify(head);
  assert.equal(r.highRisk, true);
  assert.deepEqual(r.errors, []);
  assert.equal(r.matched.length, 1, JSON.stringify(r.matched));
  assert.match(String(r.matched[0].rule), /^package\.json: added entry under cinatra\.displays \("summary"\)$/);
  assert.equal(r.manifest[0].verdict, "rule-fired");
  // an added renderer export fires on its own subtree
  const exp = mrManifest();
  exp.exports["./src/renderers/preview"] = "./src/renderers/preview.tsx";
  const e = mrClassify(exp);
  assert.equal(e.highRisk, true);
  assert.match(String(e.matched[0].rule), /^package\.json: added entry under exports \("\.\/src\/renderers\/preview"\)$/);
  // a manifest the change creates (absent at the base): everything under a named subtree is added
  const created = classifyHighRisk(["package.json"], MR_DEFAULTS, mrSuite(), { manifestFiles: mrFiles(undefined, mrManifest()) });
  assert.equal(created.highRisk, true);
  assert.match(String(created.matched[0].rule), /added entry under cinatra\.displays/);
});

test("§3b a REMOVED display is not high-risk — classed so by the rule, and the report says it", () => {
  const head = mrManifest();
  delete head.cinatra.displays.detail;
  const r = mrClassify(head);
  assert.equal(r.highRisk, false, JSON.stringify(r.matched));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.matched, []);
  assert.equal(r.manifest[0].verdict, "not-high-risk");
  assert.match(r.manifest[0].detail, /^package\.json: changed, classed not high-risk by the suite's highRiskManifestRules/);
});

test("§3b a VERSION BUMP is not high-risk", () => {
  const head = mrManifest();
  head.version = "0.2.0";
  const r = mrClassify(head);
  assert.equal(r.highRisk, false, JSON.stringify(r.matched));
  assert.deepEqual(r.errors, []);
  assert.equal(r.manifest[0].verdict, "not-high-risk");
});

test("§3b a changed REPRESENTATION claim and a REORDER are not high-risk", () => {
  const claim = mrManifest();
  claim.cinatra.renderers.detail.representations.push("text/csv");
  claim.cinatra.displays.detail.representations = ["text/markdown"];
  const c = mrClassify(claim);
  assert.equal(c.highRisk, false, JSON.stringify(c.matched));
  assert.equal(c.manifest[0].verdict, "not-high-risk");
  // the same content with every object's keys, the dependency maps and the
  // exports in another order
  const base = mrManifest();
  const reordered = {
    exports: { "./src/renderers/detail": base.exports["./src/renderers/detail"], ".": base.exports["."] },
    cinatra: { renderers: base.cinatra.renderers, displays: base.cinatra.displays, kind: base.cinatra.kind },
    devDependencies: { vitest: "^2.1.8", typescript: "^5.6.3" },
    peerDependencies: { "react-dom": "^19.0.0", react: "^19.0.0" },
    type: base.type, version: base.version, name: base.name,
  };
  const r = mrClassify(reordered);
  assert.equal(r.highRisk, false, JSON.stringify(r.matched));
  assert.equal(r.manifest[0].verdict, "not-high-risk");
});

test("§3b a DEPENDENCY change is high-risk, and the report names the key", () => {
  const dev = mrManifest();
  dev.devDependencies.jsdom = "^25.0.1";
  const r = mrClassify(dev);
  assert.equal(r.highRisk, true);
  assert.match(String(r.matched[0].rule), /^package\.json: changed devDependencies$/);
  // a moved version range is a change too, and every changed key is named
  const both = mrManifest();
  both.peerDependencies.react = "^20.0.0";
  both.dependencies = { "left-pad": "^1.3.0" };
  const b = mrClassify(both);
  assert.equal(b.highRisk, true);
  assert.match(String(b.matched[0].rule), /package\.json: changed dependencies/);
  assert.match(String(b.matched[0].rule), /package\.json: changed peerDependencies/);
  assert.equal(b.manifest[0].verdict, "rule-fired");
});

test("§3b a manifest that is NOT JSON at the base or the head is refused by name (fail closed = high-risk)", () => {
  const cases = [
    { base: { ok: true, value: mrManifest() }, head: { ok: false, reason: "invalid JSON at HEAD: Unexpected token", operational: true }, want: /package\.json is not valid JSON at the head/ },
    { base: { ok: false, reason: "invalid JSON at base: Unexpected end of JSON input", operational: true }, head: { ok: true, value: mrManifest() }, want: /package\.json is not valid JSON at the base/ },
    { base: { ok: true, value: mrManifest() }, head: { ok: true, value: ["not", "an", "object"] }, want: /package\.json is not a JSON object at the head/ },
  ];
  for (const c of cases) {
    const r = classifyHighRisk(["package.json"], MR_DEFAULTS, mrSuite(), { manifestFiles: { "package.json": { base: c.base, head: c.head } } });
    assert.equal(r.highRisk, true);
    assert.equal(r.failClosed, true, JSON.stringify(r));
    assert.ok(r.errors.some((e) => c.want.test(e) && /failing CLOSED/.test(e)), JSON.stringify(r.errors));
    assert.equal(r.manifest[0].verdict, "refused");
  }
  // content that was never read is refused the same way — never judged "unchanged"
  const unread = classifyHighRisk(["package.json"], MR_DEFAULTS, mrSuite(), { manifestFiles: {} });
  assert.equal(unread.highRisk, true);
  assert.ok(unread.errors.some((e) => /^package\.json: the file's content at the base and the head was not read/.test(e)), JSON.stringify(unread.errors));
});

test("§3b a MALFORMED rule is refused by name, and the whole change is high-risk (fail closed)", () => {
  const malformed = [
    [{ path: "package.json" }, /highRiskManifestRules is not an array/],
    [["package.json"], /highRiskManifestRules\[0\] is not an object/],
    [[{ ...MR_RULE, addedUndr: ["x"] }], /highRiskManifestRules\[0\] \(package\.json\) carries unknown key\(s\) addedUndr/],
    [[{ ...MR_RULE, path: "**/package.json" }], /highRiskManifestRules\[0\] \(\*\*\/package\.json\): path must name one file, not a glob/],
    [[{ ...MR_RULE, path: "../package.json" }], /path must not contain empty, '\.' or '\.\.' segments/],
    [[{ path: "package.json", changedKeys: ["dependencies"] }], /addedUnder must be an array of dotted JSON paths/],
    [[{ ...MR_RULE, addedUnder: "cinatra.displays" }], /addedUnder must be an array of dotted JSON paths/],
    [[{ ...MR_RULE, changedKeys: ["dependencies", "cinatra..deps"] }], /changedKeys entry "cinatra\.\.deps"/],
    [[{ ...MR_RULE, addedUnder: [], changedKeys: [] }], /names no high-risk change/],
    [[MR_RULE, { ...MR_RULE }], /highRiskManifestRules\[1\] \(package\.json\) names a path another rule already names/],
  ];
  for (const [rules, want] of malformed) {
    // the change does not even touch the manifest: a malformed list fails the whole change closed
    const r = classifyHighRisk(["src/index.ts"], MR_DEFAULTS, mrSuite({ rules }), { manifestFiles: {} });
    assert.equal(r.highRisk, true, `expected fail-closed for ${JSON.stringify(rules)}`);
    assert.equal(r.failClosed, true);
    assert.ok(r.errors.some((e) => want.test(e) && /failing CLOSED/.test(e)), `${want} not in ${JSON.stringify(r.errors)}`);
  }
});

test("§3b a suite WITHOUT the key classifies exactly as before (package.json stays a plain glob)", () => {
  const suite = mrSuite({ rules: null });
  const bumped = mrManifest();
  bumped.version = "0.2.0";
  const pick = (r) => ({ highRisk: r.highRisk, errors: r.errors, matched: r.matched, effectiveGlobs: r.effectiveGlobs, failClosed: r.failClosed });
  for (const files of [["package.json"], ["src/index.ts"], ["package.json", "src/index.ts"], [".github/workflows/ci.yml"]]) {
    const plain = classifyHighRisk(files, MR_DEFAULTS, suite);
    const withContent = classifyHighRisk(files, MR_DEFAULTS, suite, { manifestFiles: mrFiles(mrManifest(), bumped) });
    assert.deepEqual(pick(withContent), pick(plain), "file content changes nothing without a rule");
  }
  const r = classifyHighRisk(["package.json"], MR_DEFAULTS, suite, { manifestFiles: mrFiles(mrManifest(), bumped) });
  assert.equal(r.highRisk, true, "without a rule, package.json is high-risk through its glob, whatever changed in it");
  assert.deepEqual(r.matched, [{ file: "package.json", glob: "package.json" }]);
  assert.equal(classifyHighRisk(["package.json"], MR_DEFAULTS, null).highRisk, false, "and with no suite it is not high-risk at all");
  assert.deepEqual(r.manifest, [], "the report carries no manifest verdict");
});

test("§3b the 35 central defaults still apply — to every other path, and to the rule path itself", () => {
  assert.equal(MR_DEFAULTS.value.highRiskGlobs.length, 35, "the committed central defaults");
  const bumped = mrManifest();
  bumped.version = "0.2.0";
  // a not-high-risk manifest change beside a workflow and an auth change: those still decide
  const r = classifyHighRisk(["package.json", ".github/workflows/ci.yml", "src/auth/session.ts"], MR_DEFAULTS, mrSuite(), { manifestFiles: mrFiles(mrManifest(), bumped) });
  assert.equal(r.highRisk, true);
  assert.deepEqual(r.matched, [{ file: ".github/workflows/ci.yml", glob: ".github/**" }, { file: "src/auth/session.ts", glob: "**/auth/**" }]);
  assert.equal(r.manifest[0].verdict, "not-high-risk");
  // a rule can never remove a default: a manifest under a default glob stays high-risk
  const sdk = "packages/sdk-extensions/package.json";
  const s = classifyHighRisk([sdk], MR_DEFAULTS, mrSuite({ rules: [{ ...MR_RULE, path: sdk }] }), { manifestFiles: mrFiles(mrManifest(), bumped, sdk) });
  assert.equal(s.highRisk, true);
  assert.deepEqual(s.matched, [{ file: sdk, glob: "packages/sdk-extensions/**" }]);
  assert.equal(s.manifest[0].verdict, "central-default");
  assert.match(s.manifest[0].detail, /a manifest rule never removes a central default/);
});

test("§3b pre-merge: a rule that fires is named in the high-risk finding; a change classed not high-risk raises none", () => {
  const added = mrManifest();
  added.cinatra.displays.summary = { entry: "./src/displays/summary.tsx" };
  const ctx = { changedFiles: ["package.json"], defaults: MR_DEFAULTS, repoSuite: mrSuite(), manifestFiles: mrFiles(mrManifest(), added), apiBound: false };
  const r = analyzePreMerge(ctx);
  const f = r.findings.find((x) => x.code === "high-risk-unverifiable");
  assert.ok(f, JSON.stringify(r.findings));
  assert.match(f.message, /package\.json: added entry under cinatra\.displays \("summary"\)/);
  assert.equal(r.highRiskManifest[0].verdict, "rule-fired");
  const bumped = mrManifest();
  bumped.version = "0.2.0";
  const q = analyzePreMerge({ ...ctx, manifestFiles: mrFiles(mrManifest(), bumped) });
  assert.deepEqual(q.findings, [], JSON.stringify(q.findings));
  assert.equal(q.highRisk, false);
  assert.equal(q.highRiskManifest[0].verdict, "not-high-risk");
  const broken = analyzePreMerge({ ...ctx, manifestFiles: { "package.json": { base: { ok: true, value: mrManifest() }, head: { ok: false, reason: "invalid JSON at HEAD: Unexpected token", operational: true } } } });
  assert.ok(broken.findings.some((x) => x.code === "high-risk-config" && /package\.json is not valid JSON at the head/.test(x.message)), JSON.stringify(broken.findings));
});

test("§3b post-merge: the gate arm alone may carry a change the rule classes not high-risk, never one it fires on", () => {
  const message = ["chore: bump the pack version", "", "Assisted-by: none", "Gate-suite: example-artifact-core@2026.09.2", "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)"].join("\n");
  const ctx = { message, changedFiles: ["package.json"], defaults: MR_DEFAULTS, repoSuite: mrSuite(), apiBound: false };
  const bumped = mrManifest();
  bumped.version = "0.2.0";
  const ok = analyzePostMerge({ ...ctx, manifestFiles: mrFiles(mrManifest(), bumped) });
  assert.ok(!ok.findings.some((f) => f.code === "high-risk-without-maintainer"), JSON.stringify(ok.findings));
  assert.equal(ok.highRisk, false);
  assert.equal(ok.highRiskManifest[0].verdict, "not-high-risk");
  const dep = mrManifest();
  dep.dependencies = { "left-pad": "^1.3.0" };
  const bad = analyzePostMerge({ ...ctx, manifestFiles: mrFiles(mrManifest(), dep) });
  const f = bad.findings.find((x) => x.code === "high-risk-without-maintainer");
  assert.ok(f, JSON.stringify(bad.findings));
  assert.match(f.message, /^high-risk change \(package\.json: changed dependencies\) but no passing tier=maintainer Reviewed-by/);
});

test("§3b a rebase landing reads each landed commit's OWN manifest content, and refuses one whose content was not read", () => {
  const gateOnly = (subject) => [subject, "", "Assisted-by: Claude Code (claude-opus-5)", "Gate-suite: example-artifact-core@2026.09.2", "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)"].join("\n");
  const bumped = mrManifest();
  bumped.version = "0.2.0";
  const added = mrManifest();
  added.cinatra.renderers.preview = { entry: "./src/renderers/preview.tsx" };
  const landed = (c5Files) => [1, 2, 3, 4, 5, 6].map((i) => ({
    sha: i === 6 ? RL_TIP : rlSha(`c${i}`),
    message: i === 5 ? gateOnly("chore: bump the pack version") : rlRepairMsg(i),
    changedFiles: i === 5 ? ["package.json"] : ["src/repair.ts"],
    ...(i === 5 && c5Files !== undefined ? { manifestFiles: c5Files } : {}),
    ...RL_AGENT,
  }));
  const run = (c5Files) => analyzePostMerge({ ...rlCtx({ commits: landed(c5Files) }), defaults: MR_DEFAULTS, repoSuite: mrSuite() })
    .findings.filter((f) => f.code === "high-risk-without-maintainer" || f.code === "high-risk-config");
  const c5 = rlSha("c5").slice(0, 8);
  assert.deepEqual(run(mrFiles(mrManifest(), bumped)), [], "commit 5's own change is a version bump — not high-risk");
  const fired = run(mrFiles(mrManifest(), added));
  assert.equal(fired.length, 1, JSON.stringify(fired));
  assert.match(fired[0].message, new RegExp(`^landed commit ${c5}: high-risk change \\(package\\.json: added entry under cinatra\\.renderers \\("preview"\\)\\)`));
  const unread = run(undefined);
  assert.ok(unread.some((f) => f.code === "high-risk-config" && new RegExp(`^landed commit ${c5}: package\\.json: the file's content`).test(f.message)), JSON.stringify(unread));
  assert.ok(unread.some((f) => f.code === "high-risk-without-maintainer"), JSON.stringify(unread));
});

test("§3b §4: a changed highRiskManifestRules is a material suite change — it must bump the version", () => {
  const suite = (rules, version = "2026.09.1") => ({ ok: true, value: { version, requiredContexts: [{ context: "a" }], highRiskPaths: ["package.json"], ...(rules ? { highRiskManifestRules: rules } : {}) } });
  const r = checkSuiteVersionBump(suite(null), suite([MR_RULE]));
  assert.equal(r.ok, false);
  assert.match(String(r.reason), /highRiskManifestRules/);
  assert.match(String(r.reason), /did not bump/);
  assert.ok(checkSuiteVersionBump(suite(null), suite([MR_RULE], "2026.09.2")).ok, "the same change WITH a bump is fine");
  const reordered = { ...MR_RULE, addedUnder: [...MR_RULE.addedUnder].reverse(), changedKeys: [...MR_RULE.changedKeys].reverse() };
  assert.ok(checkSuiteVersionBump(suite([MR_RULE]), suite([reordered])).ok, "a pure reorder is not material");
});

test("§3b parseManifestRules: absent or empty is no rule; the owner's rule parses; a repeated entry collapses", () => {
  assert.deepEqual(gateExports.parseManifestRules(undefined), { ok: true, rules: [], errors: [] });
  assert.deepEqual(gateExports.parseManifestRules([]), { ok: true, rules: [], errors: [] });
  const p = gateExports.parseManifestRules([{ ...MR_RULE, changedKeys: [...MR_RULE.changedKeys, "dependencies"] }]);
  assert.equal(p.ok, true, JSON.stringify(p.errors));
  assert.deepEqual(p.rules, [MR_RULE]);
});

test("§3b collectManifestFiles reads a changed rule file at both ends from git — absent and invalid kept apart", () => {
  const { dir, g } = tmpRepo();
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(mrManifest()));
  fs.writeFileSync(path.join(dir, "other.json"), "{}");
  g("add", "-A"); g("commit", "-q", "-m", "base");
  const base = g("rev-parse", "HEAD").stdout.trim();
  fs.writeFileSync(path.join(dir, "package.json"), "{ not json");
  g("add", "-A"); g("commit", "-q", "-m", "break it");
  const suite = mrSuite({ rules: [MR_RULE, { ...MR_RULE, path: "sub/package.json" }] });
  const got = gateExports.collectManifestFiles({ suite, changedFiles: ["package.json", "sub/package.json", "other.json"], baseRef: base, headRef: "HEAD", cwd: dir });
  assert.deepEqual(Object.keys(got).sort(), ["package.json", "sub/package.json"], "only the changed rule paths are read");
  assert.equal(got["package.json"].base.ok, true);
  assert.equal(got["package.json"].base.value.version, "0.1.0");
  assert.equal(got["package.json"].head.ok, false);
  assert.match(got["package.json"].head.reason, /invalid JSON/);
  assert.equal(got["sub/package.json"].base.absent, true, "a file absent at a ref reads as absent, not as unreadable");
  assert.deepEqual(gateExports.collectManifestFiles({ suite: mrSuite({ rules: null }), changedFiles: ["package.json"], baseRef: base, headRef: "HEAD", cwd: dir }), {}, "no rule, nothing read");
  const noBase = gateExports.collectManifestFiles({ suite, changedFiles: ["package.json"], baseRef: null, headRef: "HEAD", cwd: dir });
  assert.equal(noBase["package.json"].base.ok, false);
  assert.equal(noBase["package.json"].base.operational, true, "no base commit is an operational gap (refused), never an absent file");
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A pack repository on disk: the suite and the manifest at a base commit. */
function mrRepo({ rules = [MR_RULE] } = {}) {
  const { dir, g } = tmpRepo();
  fs.mkdirSync(path.join(dir, ".github"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".github", "gate-suite.json"), JSON.stringify(mrSuite({ rules }).value, null, 2) + "\n");
  fs.writeFileSync(path.join(dir, "package.json"), mrText(mrManifest()));
  g("add", "-A"); g("commit", "-q", "-m", "chore: the pack at its base\n\nAssisted-by: none");
  return { dir, g, base: g("rev-parse", "HEAD").stdout.trim() };
}
function mrText(manifest) { return JSON.stringify(manifest, null, 2) + "\n"; }
function mrCommit(dir, g, text, subject) {
  fs.writeFileSync(path.join(dir, "package.json"), text);
  g("add", "-A"); g("commit", "-q", "-m", `${subject}\n\nAssisted-by: none`);
  return g("rev-parse", "HEAD").stdout.trim();
}
function mrGate(dir, args, { format = "json" } = {}) {
  const env = { ...process.env, GITHUB_ACTIONS: "", GITHUB_REPOSITORY: "" };
  delete env.TRUTHFUL_ATTR_DIFF_BASE;
  const res = spawnSync("node", [GATE, ...args, "--mode", "warn", "--format", format, "--high-risk-defaults", MR_DEFAULTS_PATH], { cwd: dir, encoding: "utf8", env });
  assert.equal(res.status, 0, res.stderr);
  return format === "json" ? JSON.parse(res.stdout) : res;
}

test("§3b CLI post-merge: a version bump is classed not high-risk by the rule; an added display is high-risk, named in the report", () => {
  const { dir, g } = mrRepo();
  const bumped = mrManifest();
  bumped.version = "0.2.0";
  mrCommit(dir, g, mrText(bumped), "chore: bump the pack version");
  const quiet = mrGate(dir, ["--arm", "post-merge"]);
  assert.equal(quiet.highRisk, false, JSON.stringify(quiet));
  assert.deepEqual(quiet.manifestRules.map((m) => m.verdict), ["not-high-risk"]);
  assert.ok(!quiet.findings.some((f) => f.code === "high-risk-without-maintainer"), JSON.stringify(quiet.findings));
  const text = mrGate(dir, ["--arm", "post-merge"], { format: "text" });
  assert.match(text.stderr, /manifest rule — package\.json: changed, classed not high-risk by the suite's highRiskManifestRules/);
  const added = mrManifest();
  added.version = "0.2.0";
  added.cinatra.displays.summary = { entry: "./src/displays/summary.tsx" };
  const sha = mrCommit(dir, g, mrText(added), "feat: add the summary display");
  const loud = mrGate(dir, ["--arm", "post-merge", "--commit", sha]);
  assert.equal(loud.highRisk, true);
  assert.match(loud.manifestRules[0].detail, /^package\.json: added entry under cinatra\.displays \("summary"\)$/);
  assert.ok(loud.findings.some((f) => f.code === "high-risk-without-maintainer" && /package\.json: added entry under cinatra\.displays/.test(f.message)), JSON.stringify(loud.findings));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§3b CLI pre-merge: the rule judges the pull request's own change — merge base to head — never main's later edits", () => {
  const { dir, g } = mrRepo();
  g("checkout", "-q", "-b", "feature");
  const bumped = mrManifest();
  bumped.version = "0.2.0";
  mrCommit(dir, g, mrText(bumped), "chore: bump the pack version");
  // main moves on and drops the detail display: measured from main's tip, the
  // branch would seem to ADD it — measured from the merge base, it changed nothing there
  g("checkout", "-q", "main");
  const dropped = mrManifest();
  delete dropped.cinatra.displays.detail;
  mrCommit(dir, g, mrText(dropped), "chore: main drops the detail display");
  g("checkout", "-q", "feature");
  const quiet = mrGate(dir, ["--arm", "pre-merge", "--diff-base", "main"]);
  assert.equal(quiet.highRisk, false, JSON.stringify(quiet.manifestRules));
  assert.deepEqual(quiet.manifestRules.map((m) => m.verdict), ["not-high-risk"]);
  const dep = mrManifest();
  dep.version = "0.2.0";
  dep.devDependencies.jsdom = "^25.0.1";
  mrCommit(dir, g, mrText(dep), "chore: add a test dependency");
  const loud = mrGate(dir, ["--arm", "pre-merge", "--diff-base", "main"]);
  assert.equal(loud.highRisk, true);
  assert.ok(loud.findings.some((f) => f.code === "high-risk-unverifiable" && /package\.json: changed devDependencies/.test(f.message)), JSON.stringify(loud.findings));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("§3b CLI merge-group: the queue candidate's manifest change is classed by the same rule, and a broken manifest is refused", () => {
  const { dir, g, base } = mrRepo();
  const bumped = mrManifest();
  bumped.version = "0.2.0";
  const head = mrCommit(dir, g, mrText(bumped), "chore: bump the pack version");
  const quiet = mrGate(dir, ["--arm", "merge-group", "--merge-group-head", head, "--merge-group-base", base]);
  assert.equal(quiet.highRisk, false, JSON.stringify(quiet));
  assert.deepEqual(quiet.manifestRules.map((m) => m.verdict), ["not-high-risk"]);
  const brokenHead = mrCommit(dir, g, "{ not json\n", "chore: break the manifest");
  const broken = mrGate(dir, ["--arm", "merge-group", "--merge-group-head", brokenHead, "--merge-group-base", base]);
  assert.equal(broken.highRisk, true);
  assert.ok(broken.findings.some((f) => f.code === "high-risk-config" && /package\.json is not valid JSON at the head/.test(f.message)), JSON.stringify(broken.findings));
  fs.rmSync(dir, { recursive: true, force: true });
});

// =========================================================================
// §5d — an approval counts at head H only when it was given after H arrived,
// or when H is a plain forward of the head it was given at with the same own
// change (the pull request's own diff has the same `git patch-id --stable`).
//
// The hole: GitHub re-points an earlier APPROVED review's commit_id to a
// forwarded head, so a review submitted BEFORE H existed read as an approval
// at H. The shape is a real one: a pull request approved at A (633c7174),
// forwarded from main to H (790aef0b) 19 minutes later, its review then naming
// H. The tests read the new exports through the namespace, so the file still
// links against a build without them and the refusal tests fail on their
// assertion (the re-pointed approval reads as an approval), not on an import.
// =========================================================================

const D5_SLUG = "cinatra-ai/cinatra";
const D5_PR = 4166;
const D5_REF = "fix/3238-blocked-refresh-inline-recut2";
const D5_APPROVED_AT = "2026-10-14T14:03:43Z";   // the review's submitted_at
const D5_A_AT = "2026-10-14T12:50:31Z";          // the branch was created at A
const D5_H_AT = "2026-10-14T14:22:39Z";          // the forward pushed H

function d5Lines(n) { return Array.from({ length: n }, (_, i) => `line ${i + 1}\n`).join(""); }

/**
 * A real git history: main `base`, the pull request's own change `A` (f.txt
 * line 6), main moving on to `main1`. `mainEdit` picks what main1 changes:
 * another file (the own change stays byte-identical), a line near the own
 * change (a clean merge whose own diff has another patch-id), or the own line
 * itself (an overlap that has to be settled by hand).
 */
function d5Repo({ mainEdit = "other-file" } = {}) {
  const { dir, g } = tmpRepo();
  const sha = (ref) => g("rev-parse", ref).stdout.trim();
  const commit = (msg, ...extra) => { g("add", "-A"); const r = g("commit", "-q", ...extra, "-m", msg); assert.equal(r.status, 0, r.stderr); return sha("HEAD"); };
  fs.writeFileSync(path.join(dir, "f.txt"), d5Lines(12));
  fs.writeFileSync(path.join(dir, "g.txt"), "main\n");
  const base = commit("base");
  g("checkout", "-q", "-b", "feature");
  fs.writeFileSync(path.join(dir, "f.txt"), d5Lines(12).replace("line 6\n", "line 6 EDIT\n"));
  const A = commit("the pull request's own change");
  g("checkout", "-q", "main");
  if (mainEdit === "other-file") fs.writeFileSync(path.join(dir, "g.txt"), "main moved\n");
  else if (mainEdit === "near") fs.writeFileSync(path.join(dir, "f.txt"), d5Lines(12).replace("line 9\n", "line 9 MAIN\n"));
  else if (mainEdit === "overlap") fs.writeFileSync(path.join(dir, "f.txt"), d5Lines(12).replace("line 6\n", "line 6 MAIN\n"));
  const main1 = commit("main moves on");
  g("checkout", "-q", "feature");
  return { dir, g, sha, commit, base, A, main1 };
}

/** The plain forward: merge main into the pull request, clean (a conflict fails the test setup). */
function d5Forward(r) {
  const m = r.g("merge", "-q", "--no-ff", "-m", "Merge branch 'main' into feature", "main");
  assert.equal(m.status, 0, m.stderr);
  return r.sha("HEAD");
}

/**
 * The platform readings of H in the pull request, routed by endpoint. `fail`
 * names one reading that answers with a failure; `malformed` one that answers
 * a wrong shape. `history` replaces the head branch's activity (newest first,
 * one page); `activityPages` / `timelinePages` give the linked pages instead. An
 * activity row without a `ref` key gets the head branch's ref (a row that sets
 * `ref: undefined` keeps it missing). The returned `read` answers one REST read;
 * `read.page` answers one page of a link-paged list as { body, next }.
 */
function d5Read({ A, H, committed = D5_H_AT, suiteAt = "2026-10-14T14:22:41Z", history = null, baseHistory = null, events = [], fail = null,
  malformed = null, reads = null, suites = null, activityPages = null, timelinePages = null, headSlug = D5_SLUG,
  baseSuites = { total_count: 0, check_suites: [] } } = {}) {
  // headSlug: the pull request's head repository (a fork when it is not D5_SLUG). The head branch's check suites are
  // answered there; the base repository answers `baseSuites` (by default none of the head branch).
  const pull = { number: D5_PR, merged_at: null, head: { sha: H, ref: D5_REF, repo: { full_name: headSlug } },
    base: { ref: "main", repo: { full_name: D5_SLUG } } };
  const withRef = (rows) => rows.map((row) => ("ref" in row ? row : { ...row, ref: `refs/heads/${D5_REF}` }));
  const activity = activityPages || [history || [
    { activity_type: "push", timestamp: D5_H_AT, before: A, after: H },
    { activity_type: "branch_creation", timestamp: D5_A_AT, before: "0".repeat(40), after: A },
  ]];
  const timeline = timelinePages || [[{ event: "committed", sha: A }, { event: "reviewed", commit_id: H, state: "approved" }, { event: "committed", sha: H }, ...events]];
  let defaultBaseTip = null;
  const baseActivity = () => baseHistory || [{ activity_type: "push", ref: "refs/heads/main", timestamp: "2026-10-14T14:00:00Z",
    before: "e".repeat(40), after: defaultBaseTip }];
  const answers = {
    pull: () => pull,
    commit: () => ({ sha: H, committer: { date: committed } }),
    suites: () => suites || ({ total_count: 3, check_suites: [
      { head_sha: H, head_branch: D5_REF, repository: { full_name: headSlug }, created_at: suiteAt },
      { head_sha: H, head_branch: D5_REF, repository: { full_name: headSlug }, created_at: "2026-10-14T14:23:30Z" },
      // a suite of the same commit on the pull request's merge ref is no reading of the head branch
      { head_sha: H, head_branch: `refs/pull/${D5_PR}/head`, repository: { full_name: D5_SLUG }, created_at: "2026-10-14T14:22:43Z" },
    ] }),
    timeline: (i) => timeline[i],
    activity: (i, endpoint) => String(endpoint).includes("ref=refs/heads/main") ? baseActivity() : withRef(activity[i]),
  };
  const pagesOf = { timeline: timeline.length, activity: activity.length };
  const kindOf = (endpoint) => {
    const p = String(endpoint).split("?")[0];
    if (/\/pulls\/\d+$/.test(p)) return "pull";
    if (/\/git\/commits\//.test(p)) return "commit";
    if (/\/check-suites$/.test(p)) return "suites";
    if (/\/timeline$/.test(p)) return "timeline";
    if (/\/activity$/.test(p)) return "activity";
    return null;
  };
  const answer = (endpoint, paged) => {
    const kind = kindOf(endpoint);
    if (reads) reads.push(kind);
    if (!kind) throw new Error(`no fixture for ${endpoint}`);
    if (kind === fail) throw new Error("HTTP 502 from the platform");
    if (kind === malformed) return { message: "an error page" };
    if (kind === "suites" && headSlug !== D5_SLUG && !String(endpoint).startsWith(`/repos/${headSlug}/`)) return JSON.parse(JSON.stringify(baseSuites));
    if (!paged) {
      const value = kind === "timeline" || kind === "activity" ? answers[kind](0, endpoint) : answers[kind]();
      if (typeof value === "function") return value();
      return JSON.parse(JSON.stringify(value));
    }
    const at = /[?&]pageno=([0-9]+)/.exec(endpoint);
    const i = at ? Number(at[1]) : 0;
    const page = answers[kind](i, endpoint);
    if (typeof page === "function") return page();
    const next = i + 1 < pagesOf[kind] ? `${String(endpoint).replace(/&pageno=[0-9]+$/, "")}&pageno=${i + 1}` : null;
    return { body: JSON.parse(JSON.stringify(page)), next };
  };
  const read = (endpoint) => answer(endpoint, false);
  read.page = (endpoint) => answer(endpoint, true);
  read.setDefaultBaseTip = (sha) => { defaultBaseTip = sha; };
  return read;
}

test("QUEUE ARM squash: the head is the head the queue took only when it arrived before the latest enqueue and has not moved", () => {
  const A = "a".repeat(40), H = "b".repeat(40);
  const added = (at) => ({ event: "added_to_merge_queue", created_at: at });
  const verdict = (over) => { const read = d5Read({ A, H, ...over });
    return gateExports.verifySquashEnqueuedHead({ read, readPage: read.page, slug: D5_SLUG, pr: D5_PR, head: H }); };
  const ok = verdict({ events: [added("2026-10-14T14:30:00Z")] });
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.enqueuedAt, "2026-10-14T14:30:00Z");
  for (const [name, over] of Object.entries({
    "the head arrived after the enqueue (a message-only amend included)": { events: [added("2026-10-14T14:10:00Z")] },
    "the head arrived in the enqueue's second": { events: [added("2026-10-14T14:22:41Z")] },
    "no queue entry": { events: [] },
    "the newest queue entry is a removal": { events: [added("2026-10-14T14:30:00Z"), { event: "removed_from_merge_queue", created_at: "2026-10-14T14:31:00Z" }] },
    "the head branch moved after the head": { events: [added("2026-10-14T14:30:00Z")],
      history: [{ activity_type: "push", timestamp: "2026-10-14T14:25:00Z", before: H, after: "c".repeat(40) },
        { activity_type: "push", timestamp: "2026-10-14T14:22:39Z", before: A, after: H }] },
    "the timeline cannot be read": { events: [added("2026-10-14T14:30:00Z")], fail: "timeline" },
  })) {
    const r = verdict(over);
    assert.equal(r.ok, false, name); assert.ok(r.reason, name);
  }
  // re-entering the queue after a removal counts from the newest entry
  assert.equal(verdict({ events: [added("2026-10-14T14:10:00Z"), { event: "removed_from_merge_queue", created_at: "2026-10-14T14:11:00Z" },
    added("2026-10-14T14:30:00Z")] }).ok, true);
  const membership = { status: "resolved", number: 42, headAtEnqueue: Q_HEAD, candidates: [{ number: 42 }], shape: "squash" };
  const a = analyzeMergeGroup(qBaseCtx({ membership, approvedHeadCheck: { ok: true }, reviewedHeadSha: Q_HEAD, squashHeadGate: { ok: true },
    squashEnqueuedHead: { ok: false, reason: "moved" } }));
  assert.ok(a.findings.some((f) => f.code === "queue-squash-enqueued-head"), JSON.stringify(a.findings));
});

let d5ReviewIds = 5519191066;   // GitHub's review ids: unique (a review listed twice refuses the read)
function d5Review(commitId, submittedAt = D5_APPROVED_AT, id = d5ReviewIds++) {
  return { id, user: { login: "groganz" }, state: "APPROVED", commit_id: commitId, submitted_at: submittedAt };
}

/** The resolver the gate hands verifyReviewedLine, or undefined on a build that has none. */
function d5ApprovalAt({ read, anchor, cwd }) {
  if (typeof read?.setDefaultBaseTip === "function") read.setDefaultBaseTip(anchor);
  return typeof gateExports.makeApprovalAt === "function"
    ? gateExports.makeApprovalAt({ read, readPage: read.page, slug: D5_SLUG, pr: D5_PR, anchor, cwd })
    : undefined;
}

function d5Verify({ review, head, approvalAt }) {
  return verifyReviewedLine({ login: "groganz", tier: "maintainer" }, {
    reviews: [review], permission: "admin", prAuthorLogin: "groganz-bot[bot]", reviewedHeadSha: head, approvalAt,
  });
}

test("§5d: a re-pointed approval submitted before a forward that changes the own patch-id is no approval at the head", () => {
  const r = d5Repo({ mainEdit: "near" });
  const H = d5Forward(r);
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H }), anchor: r.main1, cwd: r.dir });
  const v = d5Verify({ review: d5Review(H), head: H, approvalAt });
  assert.equal(v.ok, false, "a review submitted before H existed, re-pointed to H, read as an approval at H");
  assert.ok(v.reasons.some((x) => /patch-id/.test(x)), v.reasons.join("; "));
  // The same refusal reaches the high-risk reading of the pre-merge arm.
  const pre = analyzePreMerge({
    changedFiles: [".github/workflows/ci.yml"], rangeIdentities: [], messageBySha: {}, defaults: DEFAULTS_OK, repoSuite: null,
    reviews: [d5Review(H)], prAuthorLogin: "groganz-bot[bot]", reviewedHeadSha: H, approverLogins: ["groganz"],
    permissionByLogin: { groganz: "admin" }, apiBound: true, approvalAt,
  });
  assert.ok(pre.findings.some((f) => f.code === "high-risk-without-maintainer"), JSON.stringify(pre.findings));
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d (b): the forwarded shape (approved at A, forwarded from main to H, equal own patch-id) counts through the plain forward", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H }), anchor: r.main1, cwd: r.dir });
  assert.equal(typeof approvalAt, "function", "the gate exports no approval-at-head resolver");
  // GitHub re-pointed the review to H; the original head A is derived from submitted_at against the branch history.
  const repointed = approvalAt(d5Review(H), H);
  assert.equal(repointed.ok, true, repointed.reason);
  assert.equal(repointed.via, "plain-forward");
  assert.equal(repointed.approvedHead, r.A);
  // A review that kept its own commit (A) binds the same way.
  const kept = approvalAt(d5Review(r.A), H);
  assert.equal(kept.ok, true, kept.reason);
  assert.equal(kept.via, "plain-forward");
  assert.ok(d5Verify({ review: d5Review(H), head: H, approvalAt }).ok);
  fs.rmSync(r.dir, { recursive: true, force: true });
});

// KB-243: every activity type but a deletion sets the head branch, a merge of the pull request (pr_merge) and a merge-queue merge
// (merge_queue_merge) among them, with their `after` commit. Such an arrival, then an approval one second later: the approval counts;
// in the arrival's own second it does not (the platform's clocks read whole seconds).
test("§5d: a pr_merge or merge_queue_merge arrival of the head, then an approval one second later, is counted", () => {
  const r = d5Repo({ mainEdit: "near" });
  const H = d5Forward(r);
  for (const kind of ["pr_merge", "merge_queue_merge"]) {
    const history = [{ activity_type: kind, timestamp: D5_H_AT, before: r.A, after: H },
      { activity_type: "branch_creation", timestamp: D5_A_AT, before: "0".repeat(40), after: r.A }];
    const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H, history, suites: { total_count: 0, check_suites: [] } }), anchor: r.main1, cwd: r.dir });
    assert.equal(typeof approvalAt, "function", "the gate exports no approval-at-head resolver");
    const later = approvalAt(d5Review(H, "2026-10-14T14:22:40Z"), H);
    assert.equal(later.ok, true, kind + ": " + later.reason);
    assert.equal(later.via, "after-arrival", kind);
    const same = approvalAt(d5Review(H, D5_H_AT), H);
    assert.equal(same.ok, false, kind + ": an approval in the arrival's own second");
  }
});

// The paging rule of the merge-time reader: a list is read through its next links up to 30 pages; at the bound the next page is read
// too, and only a non-empty page past the bound refuses (a full last page is no refusal of a list that ends there).
test("§5d: a list that ends on an empty page past the 30-page bound is read; a non-empty one past it refuses", () => {
  const r = d5Repo({ mainEdit: "near" });
  const H = d5Forward(r);
  const filler = [{ event: "labeled" }];
  const first = [{ event: "committed", sha: r.A }, { event: "committed", sha: H }];
  const ended = [first, ...Array.from({ length: 29 }, () => filler), []];
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H, timelinePages: ended }), anchor: r.main1, cwd: r.dir });
  const read = approvalAt(d5Review(H, D5_FRESH), H);
  assert.equal(read.ok, true, read.reason);
  const over = [first, ...Array.from({ length: 30 }, () => filler)];
  const refused = d5ApprovalAt({ read: d5Read({ A: r.A, H, timelinePages: over }), anchor: r.main1, cwd: r.dir })(d5Review(H, D5_FRESH), H);
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /holds more than 30 pages/);
});

test("§5d (a): a fresh approval submitted after the head's arrival counts at the head", () => {
  const r = d5Repo({ mainEdit: "near" });
  const H = d5Forward(r);
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H }), anchor: r.main1, cwd: r.dir });
  assert.equal(typeof approvalAt, "function", "the gate exports no approval-at-head resolver");
  // The arrival is the LATEST reading: the earliest suite of the head branch (14:22:41Z) is after the push (14:22:39Z).
  const fresh = approvalAt(d5Review(H, "2026-10-14T14:30:00Z"), H);
  assert.equal(fresh.ok, true, fresh.reason);
  assert.equal(fresh.via, "after-arrival");
  assert.ok(d5Verify({ review: d5Review(H, "2026-10-14T14:30:00Z"), head: H, approvalAt }).ok);
  // Between the push and the earliest suite: not after the arrival, and not a forward of another head.
  const early = approvalAt(d5Review(H, "2026-10-14T14:22:40Z"), H);
  assert.equal(early.ok, false);
  // The arrival's own second refuses (the platform's clocks read whole seconds).
  const same = approvalAt(d5Review(H, "2026-10-14T14:22:41Z"), H);
  assert.equal(same.ok, false);
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d: any failed or malformed read refuses the approval at the head", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  for (const kind of ["pull", "suites", "timeline", "activity"]) {   // the head commit is never read: its dates are no time of the rule
    for (const how of ["fail", "malformed"]) {
      const read = d5Read({ A: r.A, H, [how]: kind });
      const approvalAt = d5ApprovalAt({ read, anchor: r.main1, cwd: r.dir });
      for (const review of [d5Review(H), d5Review(H, "2026-10-14T14:30:00Z")]) {
        const v = d5Verify({ review, head: H, approvalAt });
        assert.equal(v.ok, false, `a ${how}ed ${kind} read still counted the approval at the head`);
        assert.ok(v.reasons.some((x) => /cannot be read/.test(x)), `${how} ${kind}: ${v.reasons.join("; ")}`);
      }
    }
  }
  // The head branch's activity must name H: an empty one, or one whose newest change is no push of H, refuses.
  for (const history of [[], [{ activity_type: "push", timestamp: D5_H_AT, before: H, after: r.A }]]) {
    const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H, history }), anchor: r.main1, cwd: r.dir });
    const v = d5Verify({ review: d5Review(H, "2026-10-14T14:30:00Z"), head: H, approvalAt });
    assert.equal(v.ok, false, JSON.stringify(history));
  }
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d (b): a new commit after the approval refuses even when the own patch-id stays equal", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = r.commit("an empty commit on top of the approved head", "--allow-empty");
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H }), anchor: r.main1, cwd: r.dir });
  const v = d5Verify({ review: d5Review(H), head: H, approvalAt });
  assert.equal(v.ok, false, "a new commit after the approval carried the approval");
  assert.ok(v.reasons.some((x) => /new commit/.test(x)), v.reasons.join("; "));
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d (b): a forward whose overlap was settled by hand refuses", () => {
  const r = d5Repo({ mainEdit: "overlap" });
  const m = r.g("merge", "-q", "--no-ff", "-m", "Merge branch 'main' into feature", "main");
  assert.notEqual(m.status, 0, "the overlap fixture must conflict");
  fs.writeFileSync(path.join(r.dir, "f.txt"), d5Lines(12).replace("line 6\n", "line 6 EDIT\n"));   // keep the own line by hand
  const H = r.commit("Merge branch 'main' into feature");
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H }), anchor: r.main1, cwd: r.dir });
  const v = d5Verify({ review: d5Review(H), head: H, approvalAt });
  assert.equal(v.ok, false, "a hand-settled overlap carried the approval");
  assert.ok(v.reasons.some((x) => /settled by hand|hand-settled/.test(x)), v.reasons.join("; "));
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d (b): a rebase onto main (the approved head is not in the head's history) refuses", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const rb = r.g("rebase", "-q", "main");
  assert.equal(rb.status, 0, rb.stderr);
  const H = r.sha("HEAD");
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H }), anchor: r.main1, cwd: r.dir });
  const v = d5Verify({ review: d5Review(H), head: H, approvalAt });
  assert.equal(v.ok, false, "a rebased head carried the approval");
  assert.ok(v.reasons.some((x) => /plain forward/.test(x)), v.reasons.join("; "));
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d (b): the original head is derived from submitted_at; a history that cannot place it refuses", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const cases = [
    // a change of the branch in the review's own second: which head was approved cannot be told
    [{ activity_type: "push", timestamp: D5_H_AT, before: r.A, after: H }, { activity_type: "push", timestamp: D5_APPROVED_AT, before: r.base, after: r.A }],
    // no head of the branch before the review in a history that is complete
    [{ activity_type: "push", timestamp: D5_H_AT, before: r.A, after: H }],
    // the branch was deleted before the review
    [{ activity_type: "push", timestamp: D5_H_AT, before: r.A, after: H }, { activity_type: "branch_deletion", timestamp: "2026-10-14T13:00:00Z", before: r.A, after: "0".repeat(40) }, { activity_type: "branch_creation", timestamp: D5_A_AT, before: "0".repeat(40), after: r.A }],
  ];
  for (const history of cases) {
    const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H, history }), anchor: r.main1, cwd: r.dir });
    const v = d5Verify({ review: d5Review(H), head: H, approvalAt });
    assert.equal(v.ok, false, JSON.stringify(history));
  }
  // A review naming a commit that is neither its original head nor H refuses.
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H }), anchor: r.main1, cwd: r.dir });
  assert.equal(d5Verify({ review: d5Review(r.base), head: H, approvalAt }).ok, false);
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d: the queue arm and the live approved heads read a re-pointed approval by the same rule", () => {
  const r = d5Repo({ mainEdit: "near" });
  const H = d5Forward(r);
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H }), anchor: r.main1, cwd: r.dir });
  const reviews = [d5Review(H)];
  const q = verifyQueuedApprovedHead({ headAtEnqueue: H, reviews, prAuthorLogin: "groganz-bot[bot]", permissionByLogin: { groganz: "admin" }, approvalAt });
  assert.equal(q.ok, false, "the queue arm read a re-pointed approval as an approval at the enqueued head");
  assert.deepEqual(resolveApprovedHeads(reviews, { prAuthorLogin: "groganz-bot[bot]", permissionByLogin: { groganz: "admin" }, approvalAt, head: H }), []);
  // The forwarded shape with an equal own change stands at the enqueued head in both readings.
  const r2 = d5Repo({ mainEdit: "other-file" });
  const H2 = d5Forward(r2);
  const at2 = d5ApprovalAt({ read: d5Read({ A: r2.A, H: H2 }), anchor: r2.main1, cwd: r2.dir });
  const q2 = verifyQueuedApprovedHead({ headAtEnqueue: H2, reviews: [d5Review(r2.A)], prAuthorLogin: "groganz-bot[bot]", permissionByLogin: { groganz: "admin" }, approvalAt: at2 });
  assert.equal(q2.ok, true, q2.reason);
  assert.deepEqual(resolveApprovedHeads([d5Review(H2)], { prAuthorLogin: "groganz-bot[bot]", permissionByLogin: { groganz: "admin" }, approvalAt: at2, head: H2 }), [H2]);
  fs.rmSync(r.dir, { recursive: true, force: true });
  fs.rmSync(r2.dir, { recursive: true, force: true });
});

test("§5d: the readings of one head are read once per gate run", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const reads = [];
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H, reads }), anchor: r.main1, cwd: r.dir });
  assert.equal(typeof approvalAt, "function", "the gate exports no approval-at-head resolver");
  approvalAt(d5Review(H), H);
  const once = reads.length;
  approvalAt(d5Review(H, "2026-10-14T14:30:00Z"), H);
  assert.equal(reads.length, once, `the second review read the platform again: ${reads.join(",")}`);
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d (b): an equal patch-id is not enough when the own change's bytes differ (whitespace, a binary file)", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const plainForwardOf = gateExports.plainForwardOf;
  assert.equal(typeof plainForwardOf, "function", "the gate exports no plain-forward reading");
  const platform = { baseRef: "main",
    headHistory: [{ kind: "push", at: Date.parse(D5_H_AT), after: H }, { kind: "branch_creation", at: Date.parse(D5_A_AT), after: r.A }],
    baseHistory: [{ kind: "push", at: Date.parse("2026-10-14T14:00:00Z"), after: r.main1 }], baseHistoryComplete: true };
  assert.equal(plainForwardOf({ anchor: r.main1, approvedHead: r.A, head: H, cwd: r.dir, ...platform }).ok, true);
  const bytes = plainForwardOf({ anchor: r.main1, approvedHead: r.A, head: H, cwd: r.dir, ...platform, fingerprint: (base, head) => `fp-${head}` });
  assert.equal(bytes.ok, false);
  assert.match(bytes.reason, /patch-id does not read/);
  const unreadable = plainForwardOf({ anchor: r.main1, approvedHead: r.A, head: H, cwd: r.dir, ...platform, patchId: () => null });
  assert.equal(unreadable.ok, undefined);
  assert.equal(plainForwardOf({ anchor: null, approvedHead: r.A, head: H, cwd: r.dir }).ok, undefined);
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d: the post-merge record's Reviewed-by reads the approval at the head by the same rule", () => {
  const r = d5Repo({ mainEdit: "near" });
  const H = d5Forward(r);
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H }), anchor: r.main1, cwd: r.dir });
  const message = [
    "fix: a change", "",
    "Assisted-by: none",
    "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)",
  ].join("\n");
  const ctx = {
    message, changedFiles: ["src/Button.tsx"], defaults: DEFAULTS_OK, repoSuite: null,
    prAuthorLogin: "groganz-bot[bot]", reviewedHeadSha: H, permissionByLogin: { groganz: "admin" },
    treeMatch: true, apiBound: true, approvalAt,
  };
  const repointed = analyzePostMerge({ ...ctx, reviews: [d5Review(H)] });
  assert.ok(repointed.findings.some((f) => f.code === "reviewed-by-fabricated" && /does not count at the head/.test(f.message)), JSON.stringify(repointed.findings));
  const fresh = analyzePostMerge({ ...ctx, reviews: [d5Review(H, "2026-10-14T14:30:00Z")] });
  assert.deepEqual(fresh.findings, [], JSON.stringify(fresh.findings));
  fs.rmSync(r.dir, { recursive: true, force: true });
});

// ---- §5d: every read is judged whole, every list is read to its end ----

const D5_FRESH = "2026-10-14T14:30:00Z";   // after every arrival reading of H in d5Read

test("§5d: a reviews read with any malformed row trusts no row of it (a malformed later change request cannot leave the approval standing)", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H }), anchor: r.main1, cwd: r.dir });
  const approved = d5Review(H, D5_FRESH);
  const later = (patch) => ({ ...d5Review(H, "2026-10-14T15:00:00Z"), state: "CHANGES_REQUESTED", ...patch, id: 6000000001 });
  const cases = [
    later({ submitted_at: "not a time" }),
    later({ submitted_at: undefined }),
    later({ state: undefined }),
    later({ state: "WITHDRAWN" }),
    later({ user: {} }),
    later({ user: { login: "" } }),
    later({ commit_id: undefined }),
    later({ commit_id: "abc123" }),
    null,
  ];
  for (const bad of cases) {
    const reviews = [approved, bad];
    const v = d5Verify({ review: approved, head: H, approvalAt });
    assert.equal(v.ok, true, v.reasons.join("; "));   // the well-formed read alone counts (a fresh approval)
    const line = verifyReviewedLine({ login: "groganz", tier: "maintainer" }, { reviews, permission: "admin", prAuthorLogin: "groganz-bot[bot]", reviewedHeadSha: H, approvalAt });
    assert.equal(line.ok, false, `a malformed row was ignored: ${JSON.stringify(bad)}`);
    const q = verifyQueuedApprovedHead({ headAtEnqueue: H, reviews, prAuthorLogin: "groganz-bot[bot]", permissionByLogin: { groganz: "admin" }, approvalAt });
    assert.equal(q.ok, false, `the queue arm trusted a read with a malformed row: ${JSON.stringify(bad)}`);
    assert.deepEqual(resolveApprovedHeads(reviews, { prAuthorLogin: "groganz-bot[bot]", permissionByLogin: { groganz: "admin" }, approvalAt, head: H }), [], JSON.stringify(bad));
    assert.throws(() => gateExports.checkedReviews(reviews), /malformed/);
  }
  // KB-243: GitHub documents a review's user as nullable (a deleted account): such a later change request is no decision of the
  // reviewer, and the read stays whole.
  const deleted = [approved, later({ user: null })];
  assert.equal(verifyReviewedLine({ login: "groganz", tier: "maintainer" }, { reviews: deleted, permission: "admin", prAuthorLogin: "groganz-bot[bot]", reviewedHeadSha: H, approvalAt }).ok, true);
  assert.equal(gateExports.reviewRowsProblem(deleted), null);
  // The same second holding an approval and a change request decides nothing.
  const tied = [approved, { ...approved, state: "CHANGES_REQUESTED", id: approved.id + 1 }];
  assert.equal(verifyReviewedLine({ login: "groganz", tier: "maintainer" }, { reviews: tied, permission: "admin", prAuthorLogin: "groganz-bot[bot]", reviewedHeadSha: H, approvalAt }).ok, false);
  assert.equal(verifyQueuedApprovedHead({ headAtEnqueue: H, reviews: tied, prAuthorLogin: "groganz-bot[bot]", permissionByLogin: { groganz: "admin" }, approvalAt }).ok, false);
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d: an activity entry with a missing, unknown or malformed field refuses the reading", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const push = { activity_type: "push", timestamp: D5_H_AT, before: r.A, after: H };
  const cases = [
    { ...push, activity_type: undefined },
    { ...push, activity_type: "branch_rename" },
    { ...push, activity_type: "PUSH" },
    { ...push, ref: undefined },
    { ...push, ref: "refs/heads/another-branch" },
    { ...push, before: undefined },
    { ...push, after: H.toUpperCase() },
    { ...push, after: H.slice(0, 12) },
    { ...push, after: "0".repeat(40) },
    { ...push, timestamp: "yesterday" },
  ];
  for (const row of cases) {
    const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H, history: [row, { activity_type: "branch_creation", timestamp: D5_A_AT, before: "0".repeat(40), after: r.A }] }), anchor: r.main1, cwd: r.dir });
    const v = d5Verify({ review: d5Review(H, D5_FRESH), head: H, approvalAt });
    assert.equal(v.ok, false, `a malformed activity entry counted: ${JSON.stringify(row)}`);
  }
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d: the check suites are complete only at exactly their total, the same on every page, each naming the head", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const suite = (patch = {}) => ({ head_sha: H, head_branch: D5_REF, repository: { full_name: D5_SLUG }, created_at: "2026-10-14T14:22:41Z", ...patch });
  const cases = [
    { total_count: 1, check_suites: [] },                      // a suite left out would make the arrival too early
    { total_count: 5, check_suites: [suite(), suite()] },      // a short page that is not the end
    { total_count: 1, check_suites: [suite(), suite()] },      // more suites than the total
    { total_count: 1, check_suites: [suite({ head_sha: undefined })] },
    { total_count: 1, check_suites: [suite({ head_sha: r.A })] },
  ];
  for (const suites of cases) {
    const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H, suites }), anchor: r.main1, cwd: r.dir });
    // Submitted after the push (14:22:39Z) and after every suite the read shows.
    const v = d5Verify({ review: d5Review(H, "2026-10-14T14:22:42Z"), head: H, approvalAt });
    assert.equal(v.ok, false, `an incomplete or malformed suites read counted: ${JSON.stringify(suites)}`);
    assert.ok(v.reasons.some((x) => /cannot be read/.test(x)), v.reasons.join("; "));
  }
  // Totals that change between pages refuse.
  const pages = [{ total_count: 101, check_suites: Array.from({ length: 100 }, () => suite()) }, { total_count: 102, check_suites: [suite()] }];
  let page = 0;
  const base = d5Read({ A: r.A, H });
  const read = (endpoint) => (/\/check-suites\?/.test(endpoint) ? pages[page++] : base(endpoint));
  read.page = base.page;
  read.setDefaultBaseTip = base.setDefaultBaseTip;
  const v = d5Verify({ review: d5Review(H, D5_FRESH), head: H, approvalAt: d5ApprovalAt({ read, anchor: r.main1, cwd: r.dir }) });
  assert.equal(v.ok, false, "a suites total that changed between pages counted");
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d: the head branch's activity is read through its next links until the approved head is settled", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const pushH = { activity_type: "push", timestamp: D5_H_AT, before: r.A, after: H };
  const createA = { activity_type: "branch_creation", timestamp: D5_A_AT, before: "0".repeat(40), after: r.A };
  // The original head A sits on page 2: it is read, and the plain forward counts.
  const onPage2 = d5ApprovalAt({ read: d5Read({ A: r.A, H, activityPages: [[pushH], [createA]] }), anchor: r.main1, cwd: r.dir });
  assert.equal(onPage2(d5Review(H), H).ok, true, "the approved head on the next page was not read");
  // A conflicting change in the same second on the next page: which head was approved cannot be told.
  const conflict = { activity_type: "push", timestamp: D5_A_AT, before: r.base, after: r.base };
  const split = d5ApprovalAt({ read: d5Read({ A: r.A, H, activityPages: [[pushH, createA], [conflict]] }), anchor: r.main1, cwd: r.dir });
  const v = d5Verify({ review: d5Review(H), head: H, approvalAt: split });
  assert.equal(v.ok, false, "a same-second change on the next page was not read");
  // A next page that cannot be read refuses; so does a history that is not newest-first.
  const broken = d5ApprovalAt({ read: d5Read({ A: r.A, H, activityPages: [[pushH], () => { throw new Error("HTTP 502"); }] }), anchor: r.main1, cwd: r.dir });
  assert.equal(d5Verify({ review: d5Review(H), head: H, approvalAt: broken }).ok, false);
  const unordered = d5ApprovalAt({ read: d5Read({ A: r.A, H, activityPages: [[pushH, createA], [{ ...pushH, timestamp: "2026-10-14T15:00:00Z" }]] }), anchor: r.main1, cwd: r.dir });
  assert.equal(d5Verify({ review: d5Review(H), head: H, approvalAt: unordered }).ok, false);
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d (b): the plain forward validates the base branch activity and uses its tip at the merge's platform time", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const row = (patch = {}) => ({ activity_type: "push", ref: "refs/heads/main", timestamp: "2026-10-14T14:00:00Z",
    before: r.base, after: r.main1, ...patch });
  const refused = [
    [row({ ref: "refs/heads/elsewhere" })],
    [row({ timestamp: "2026-10-14T13:00:00Z" }), row({ timestamp: "2026-10-14T14:00:00Z" })],
  ];
  for (const baseHistory of refused) {
    const result = d5ApprovalAt({ read: d5Read({ A: r.A, H, baseHistory }), anchor: r.main1, cwd: r.dir })(d5Review(H), H);
    assert.equal(result.ok, false, `invalid base activity counted: ${JSON.stringify(baseHistory)}`);
    assert.equal(result.unreadable, true, result.reason);
  }
  // Equal seconds are valid ordering. When every row identifies the same tip, that tip is unambiguous and the forward counts.
  const tied = [row(), row({ before: "d".repeat(40) })];
  const result = d5ApprovalAt({ read: d5Read({ A: r.A, H, baseHistory: tied }), anchor: r.main1, cwd: r.dir })(d5Review(H), H);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.via, "plain-forward");
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d: the timeline is read to its last page, and an unrecognised row refuses", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  // A force-push of H at 14:40Z on page 2 makes the arrival later than a 14:30Z approval.
  const forced = { event: "head_ref_force_pushed", created_at: "2026-10-14T14:40:00Z", commit_id: H };
  const twoPages = d5ApprovalAt({ read: d5Read({ A: r.A, H, timelinePages: [[{ event: "committed", sha: r.A }], [forced]] }), anchor: r.main1, cwd: r.dir });
  assert.equal(d5Verify({ review: d5Review(H, D5_FRESH), head: H, approvalAt: twoPages }).ok, false, "the timeline's second page was not read");
  for (const timelinePages of [
    [[{ event: "committed" }], () => { throw new Error("HTTP 502"); }],
    [[{ sha: r.A }]],
    [[null]],
    [[{ ...forced, commit_id: "abc" }]],
    [[{ ...forced, created_at: undefined }]],
  ]) {
    const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H, timelinePages }), anchor: r.main1, cwd: r.dir });
    assert.equal(d5Verify({ review: d5Review(H, "2026-10-14T15:00:00Z"), head: H, approvalAt }).ok, false, JSON.stringify(timelinePages));
  }
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d: a review still recorded at the old head A is a live approved head only as H, and only when it counts there", () => {
  const near = d5Repo({ mainEdit: "near" });
  const H = d5Forward(near);
  const at = d5ApprovalAt({ read: d5Read({ A: near.A, H }), anchor: near.main1, cwd: near.dir });
  const reviews = [d5Review(near.A)];   // GitHub kept the review at A
  const opts = { prAuthorLogin: "groganz-bot[bot]", permissionByLogin: { groganz: "admin" }, approvalAt: at };
  assert.deepEqual(resolveApprovedHeads(reviews, { ...opts, head: H }), [], "an approval at an older head stood as a live approved head");
  assert.deepEqual(resolveReviewedHead({ prHeadSha: H, reviews, ...opts }).approvedHeads, []);
  assert.deepEqual(resolveApprovedHeads(reviews, { ...opts, head: null }), [], "with no head to judge, nothing stands");
  const same = d5Repo({ mainEdit: "other-file" });
  const H2 = d5Forward(same);
  const at2 = d5ApprovalAt({ read: d5Read({ A: same.A, H: H2 }), anchor: same.main1, cwd: same.dir });
  assert.deepEqual(resolveApprovedHeads([d5Review(same.A)], { ...opts, approvalAt: at2, head: H2 }), [H2]);
  fs.rmSync(near.dir, { recursive: true, force: true });
  fs.rmSync(same.dir, { recursive: true, force: true });
});

test("§5d: a paged answer follows only the platform's own next link to the GitHub API", () => {
  const parse = gateExports.parseGhPageOutput;
  assert.equal(typeof parse, "function", "the gate exports no paged-answer parser");
  const next = "https://api.github.com/repositories/1/activity?ref=refs%2Fheads%2Fx&after=Y3Vyc29y&per_page=100";
  assert.deepEqual(parse(`HTTP/2.0 200 OK\r\nLink: <${next}>; rel="next", <https://api.github.com/x?before=a>; rel="prev"\r\n\r\n[1,2]`), { body: [1, 2], next });
  assert.deepEqual(parse("HTTP/2.0 200 OK\nContent-Type: application/json\n\n[]"), { body: [], next: null });
  assert.throws(() => parse('HTTP/2.0 200 OK\r\nLink: <https://example.invalid/x>; rel="next"\r\n\r\n[]'), /not an API URL/);
  assert.throws(() => parse("HTTP/2.0 502 Bad Gateway\r\n\r\n{}"), /no success/);
  assert.throws(() => parse("HTTP/2.0 200 OK\r\nLink: garbage\r\n\r\n[]"), /malformed Link/);
  assert.throws(() => parse("[1,2]"), /header/);
});

// ---- §5d: a fork's own suites, the platform's whole-second time, the latest deciding review ----

const D5_FORK = "fork-owner/cinatra";

test("§5d: for a fork pull request the arrival reads the head branch's check suites in the fork", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  // The fork's suite of the head branch was created at 14:22:41Z; the base repository has none of the head branch.
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H, headSlug: D5_FORK }), anchor: r.main1, cwd: r.dir });
  assert.equal(typeof approvalAt, "function", "the gate exports no approval-at-head resolver");
  const between = approvalAt(d5Review(H, "2026-10-14T14:22:40Z"), H);   // after the push, before the fork's suite
  assert.equal(between.ok, false, "a fork's check suite was not read: the arrival read too early");
  const after = approvalAt(d5Review(H, D5_FRESH), H);
  assert.equal(after.ok, true, after.reason);
  assert.equal(after.via, "after-arrival");
  // A suite read from the base repository is no reading of the fork's head branch, even when it would be later.
  const baseOnly = d5ApprovalAt({ read: d5Read({ A: r.A, H, headSlug: D5_FORK,
    suites: { total_count: 0, check_suites: [] },
    baseSuites: { total_count: 1, check_suites: [{ head_sha: H, head_branch: D5_REF, repository: { full_name: D5_SLUG }, created_at: "2026-10-14T14:29:00Z" }] } }), anchor: r.main1, cwd: r.dir });
  assert.equal(baseOnly(d5Review(H, "2026-10-14T14:22:40Z"), H).ok, true, "the base repository's suite was read for a fork head");
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d: only the platform's whole-second UTC time is a reading; a fraction of a second or an offset refuses", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H }), anchor: r.main1, cwd: r.dir });
  assert.equal(typeof approvalAt, "function", "the gate exports no approval-at-head resolver");
  // The arrival is 14:22:41Z (the earliest suite of the head branch). Half a second later is the same second.
  for (const submitted of ["2026-10-14T14:22:41.500Z", "2026-10-14T14:22:41.999Z", "2026-10-14T16:30:00+02:00", "2026-10-14T14:30:00.000Z", "2026-10-14 14:30:00Z", "2026-10-14T14:30:00z"]) {
    const direct = approvalAt(d5Review(H, submitted), H);
    assert.equal(direct.ok, false, `the submission ${submitted} counted`);
    const v = d5Verify({ review: d5Review(H, submitted), head: H, approvalAt });
    assert.equal(v.ok, false, `the submission ${submitted} counted through Reviewed-by`);
    assert.ok(v.reasons.some((x) => /malformed|unreadable/.test(x)), `${submitted}: ${v.reasons.join("; ")}`);
    assert.match(String(gateExports.reviewRowsProblem([d5Review(H, submitted)])), /submitted_at/);
  }
  // A fraction or an offset in any platform reading of the arrival or the history refuses too.
  const fresh = d5Review(H, D5_FRESH);
  const pushH = { activity_type: "push", timestamp: D5_H_AT, before: r.A, after: H };
  const createA = { activity_type: "branch_creation", timestamp: D5_A_AT, before: "0".repeat(40), after: r.A };
  const readings = [
    { suiteAt: "2026-10-14T14:22:41.500Z" },
    { history: [{ ...pushH, timestamp: "2026-10-14T16:22:39+02:00" }, createA] },
    { timelinePages: [[{ event: "head_ref_force_pushed", created_at: "2026-10-14T14:22:39.100Z", commit_id: H }]] },
  ];
  for (const patch of readings) {
    const at = d5ApprovalAt({ read: d5Read({ A: r.A, H, ...patch }), anchor: r.main1, cwd: r.dir });
    const v = at(fresh, H);
    assert.equal(v.ok, false, `a reading with a fractional or offset time counted: ${JSON.stringify(patch)}`);
    assert.match(v.reason, /cannot be read|not a timestamp/, JSON.stringify(patch));
  }
  // Placing the original head: the history's own times must be whole seconds as well.
  const placed = d5ApprovalAt({ read: d5Read({ A: r.A, H, history: [pushH, { ...createA, timestamp: "2026-10-14T14:03:43.200Z" }] }), anchor: r.main1, cwd: r.dir });
  assert.equal(placed(d5Review(H), H).ok, false, "a fractional history time placed the original head");
  // A tie between an approval and a change request differing only below the second refuses (the read is malformed).
  const tie = [d5Review(H, D5_FRESH), { ...d5Review(H, "2026-10-14T14:30:00.400Z"), state: "CHANGES_REQUESTED" }];
  // A commit's own date, fractional or not, is never read (only times GitHub recorded date the arrival).
  assert.equal(d5ApprovalAt({ read: d5Read({ A: r.A, H, committed: "2026-10-14T14:22:39.250Z" }), anchor: r.main1, cwd: r.dir })(fresh, H).ok, true);
  assert.equal(verifyReviewedLine({ login: "groganz", tier: "maintainer" }, { reviews: tie, permission: "admin", prAuthorLogin: "groganz-bot[bot]", reviewedHeadSha: H, approvalAt }).ok, false);
  assert.equal(verifyQueuedApprovedHead({ headAtEnqueue: H, reviews: tie, prAuthorLogin: "groganz-bot[bot]", permissionByLogin: { groganz: "admin" }, approvalAt }).ok, false);
  // The whole-second form still counts at the second after the arrival.
  assert.equal(approvalAt(d5Review(H, "2026-10-14T14:22:42Z"), H).ok, true);
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d: a COMMENTED review after an approval leaves the approval standing in the Reviewed-by and high-risk readings", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H }), anchor: r.main1, cwd: r.dir });
  const approved = d5Review(H, D5_FRESH);
  const commented = { ...d5Review(H, "2026-10-14T15:00:00Z"), state: "COMMENTED" };
  const line = { login: "groganz", tier: "maintainer" };
  const args = { permission: "admin", prAuthorLogin: "groganz-bot[bot]", reviewedHeadSha: H };
  for (const at of [approvalAt, undefined]) {
    const v = verifyReviewedLine(line, { ...args, reviews: [approved, commented], approvalAt: at });
    assert.equal(v.ok, true, `${at ? "with" : "without"} the resolver: ${v.reasons.join("; ")}`);
  }
  const pre = analyzePreMerge({
    changedFiles: [".github/workflows/ci.yml"], rangeIdentities: [], messageBySha: {}, defaults: DEFAULTS_OK, repoSuite: null,
    reviews: [approved, commented], prAuthorLogin: "groganz-bot[bot]", reviewedHeadSha: H, approverLogins: ["groganz"],
    permissionByLogin: { groganz: "admin" }, apiBound: true, approvalAt,
  });
  assert.ok(!pre.findings.some((f) => f.code === "high-risk-without-maintainer"), JSON.stringify(pre.findings));
  // The latest DECIDING review still decides: a change request after the approval, then a comment, refuses.
  const changes = { ...d5Review(H, "2026-10-14T14:45:00Z"), state: "CHANGES_REQUESTED" };
  const refused = verifyReviewedLine(line, { ...args, reviews: [approved, changes, commented], approvalAt });
  assert.equal(refused.ok, false);
  assert.ok(refused.reasons.some((x) => /CHANGES_REQUESTED/.test(x)), refused.reasons.join("; "));
  // Comments alone are no review that could approve.
  assert.equal(verifyReviewedLine(line, { ...args, reviews: [commented], approvalAt }).ok, false);
  fs.rmSync(r.dir, { recursive: true, force: true });
});

// =========================================================================
// §5d (KB-239): ONE validated reading of every API answer the arrival rule uses.
//
// The gate declares a closed schema for every endpoint row the rule reads
// (ARRIVAL_SCHEMAS). Every field the rule uses — a field used only to filter
// rows included — is validated before any filter; a malformed field makes the
// whole read unreadable; timestamps are the platform's whole-second UTC form and
// must round-trip exactly. The matrix below is GENERATED from that declaration:
// every used field of every fixture row, set to missing / wrong type / empty /
// calendar-impossible / offset-or-fraction (and its kind's own malformations),
// must refuse. A field declared without a fixture row to mutate, a kind without
// mutations, or a field the rule needs that the declaration lacks fails the test.
// =========================================================================

test("§5d: a calendar-impossible timestamp is no timestamp (Date.parse would roll it into the next day)", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const at = "2026-03-01T00:00:00Z";   // H arrives here: committer date, its suite and its push
  const read = d5Read({ A: r.A, H, committed: at, suiteAt: at,
    history: [{ activity_type: "push", timestamp: at, before: r.A, after: H },
      { activity_type: "branch_creation", timestamp: "2026-02-01T00:00:00Z", before: "0".repeat(40), after: r.A }],
    suites: { total_count: 1, check_suites: [{ head_sha: H, head_branch: D5_REF, repository: { full_name: D5_SLUG }, created_at: at }] } });
  const approvalAt = d5ApprovalAt({ read, anchor: r.main1, cwd: r.dir });
  for (const submitted of ["2026-02-30T00:00:01Z", "2026-02-29T12:00:00Z", "2026-04-31T00:00:00Z", "2026-02-28T24:00:01Z", "2026-13-01T00:00:00Z", "2026-02-28T23:59:60Z"]) {
    const direct = approvalAt(d5Review(H, submitted), H);
    assert.equal(direct.ok, false, `the impossible time ${submitted} counted (${direct.via})`);
    assert.equal(d5Verify({ review: d5Review(H, submitted), head: H, approvalAt }).ok, false, submitted);
    if (typeof gateExports.canonicalTime === "function") assert.equal(gateExports.canonicalTime(submitted), null, submitted);
  }
  assert.equal(approvalAt(d5Review(H, "2026-03-01T00:00:01Z"), H).ok, true, "a possible time one second after the arrival must count");
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d: a check suite whose repository or branch is missing or malformed makes the read unreadable, never a skipped suite", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const good = { head_sha: H, head_branch: D5_REF, repository: { full_name: D5_SLUG }, created_at: "2026-10-14T14:22:41Z" };
  const bad = [
    { ...good, repository: undefined }, { ...good, repository: null }, { ...good, repository: {} }, { ...good, repository: { full_name: 42 } },
    { ...good, repository: { full_name: "" } }, { ...good, repository: "cinatra-ai/cinatra" },
    { ...good, head_branch: undefined }, { ...good, head_branch: "" }, { ...good, head_branch: 7 }, { ...good, created_at: "" },
  ];
  for (const suite of bad) {
    const read = d5Read({ A: r.A, H, suites: { total_count: 1, check_suites: [suite] } });
    const approvalAt = d5ApprovalAt({ read, anchor: r.main1, cwd: r.dir });
    // Submitted after the push (14:22:39Z), before that suite (14:22:41Z): only the suite's reading can refuse it.
    const v = approvalAt(d5Review(H, "2026-10-14T14:22:40Z"), H);
    assert.equal(v.ok, false, `a malformed suite was skipped: ${JSON.stringify(suite)}`);
  }
  // A VALID other branch or other repository still excludes a suite (it is no reading of this head branch), and so do the
  // documented nulls: a fork's push has a null head_branch, and a suite with a null created_at gives no time.
  for (const other of [{ ...good, head_branch: "another-branch" }, { ...good, repository: { full_name: "someone/else" } }, { ...good, head_branch: null },
    { ...good, created_at: null }]) {
    const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H, suites: { total_count: 1, check_suites: [other] } }), anchor: r.main1, cwd: r.dir });
    assert.equal(approvalAt(d5Review(H, "2026-10-14T14:22:40Z"), H).ok, true, JSON.stringify(other));
  }
  fs.rmSync(r.dir, { recursive: true, force: true });
});

/**
 * The field paths the rule must declare, at the least (a check of the declaration only: the
 * matrix takes its fields and kinds from ARRIVAL_SCHEMAS alone).
 */
const D5_REQUIRED_PATHS = {
  pull: ["head.sha", "head.ref", "head.repo.full_name", "base.ref", "merged_at"],
  review: ["id", "state", "user", "user.login", "submitted_at", "commit_id"],
  checkSuite: ["head_sha", "head_branch", "repository.full_name", "created_at"],
  activity: ["activity_type", "ref", "before", "after", "timestamp"],
  timeline: ["event", "created_at", "commit_id", "sha"],
};

/** The mutations of each field kind: every one must make the reading refuse. A kind without a list fails the matrix. */
const D5_MUTATIONS = (() => {
  const common = [
    ["missing", { drop: true }], ["wrong type (number)", { set: 42 }], ["wrong type (object)", { set: { x: 1 } }], ["empty", { set: "" }],
    ["whitespace only", { set: " " }], ["embedded whitespace", { insert: " " }], ["trailing whitespace", { append: " " }],
    ["control character", { insert: "\u0007" }], ["line feed", { append: "\n" }],
  ];
  const nul = [["null", { set: null }]];
  const time = [["impossible calendar day", { set: "2026-02-30T00:00:01Z" }], ["impossible hour", { set: "2026-10-14T24:00:00Z" }],
    ["impossible month", { set: "2026-13-14T14:30:00Z" }], ["offset", { set: "2026-10-14T16:30:00+02:00" }], ["fraction", { set: "2026-10-14T14:30:00.500Z" }],
    ["no zone", { set: "2026-10-14T14:30:00" }]];
  const sha = [["short", { set: "abc1234" }], ["upper case", { upper: true }]];
  const badBranches = [["double dot", "a..b"], ["tilde", "a~b"], ["caret", "a^b"], ["colon", "a:b"], ["question mark", "a?b"], ["asterisk", "a*b"],
    ["open bracket", "a[b"], ["backslash", "a\\b"], ["leading dash", "-a"], ["leading slash", "/a"], ["trailing slash", "a/"], ["lock suffix", "a.lock"],
    ["component lock suffix", "a.lock/b"], ["at brace", "a@{b"], ["double slash", "a//b"], ["dot component", "a/.b"], ["leading dot", ".a"],
    ["trailing dot", "a."], ["at alone", "@"], ["delete character", "a\u007fb"]];
  return {
    time: [...common, ...nul, ...time],
    timeOrNull: [...common, ...time],
    sha: [...common, ...nul, ...sha],
    shaOrNull: [...common, ...sha],
    // KB-243: a login is a free string: only its presence, its type and its emptiness are read
    login: [["missing", { drop: true }], ["wrong type (number)", { set: 42 }], ["wrong type (object)", { set: { x: 1 } }], ["empty", { set: "" }], ...nul],
    // a review's user: null (a deleted account) is the only value read through this path; any other value is read as a user
    nullUser: [["missing", { drop: true }], ["wrong type (number)", { set: 42 }], ["wrong type (text)", { set: "groganz" }],
      ["an object without its login", { set: {} }], ["an empty login", { set: { login: "" } }]],
    reviewId: [["missing", { drop: true }], ["zero", { set: 0 }], ["negative", { set: -1 }], ["text", { set: "1" }], ["fraction", { set: 1.5 }], ...nul,
      ["above int64", { set: 1e19 }]],
    repoSlug: [...common, ...nul, ["no owner", { set: "cinatra" }], ["empty owner", { set: "/cinatra" }], ["empty repository", { set: "example-org/" }],
      ["three parts", { set: "a/b/c" }], ["dot-dot repository", { set: "example-org/.." }], ["dot-dot owner", { set: "../cinatra" }], ["space in name", { set: "example-org/a b" }]],
    branchName: [...common, ...nul, ...badBranches.map(([label, v]) => [label, { set: v }])],
    branchNameOrNull: [...common, ...badBranches.map(([label, v]) => [label, { set: v }])],
    branchRef: [...common, ...nul, ["a tag", { set: "refs/tags/v1" }], ["no namespace", { set: "feature" }], ["empty branch", { set: "refs/heads/" }],
      ...badBranches.map(([label, v]) => [`branch ${label}`, { set: `refs/heads/${v}` }])],
    // KB-243: the published issue-event types only (an unpublished name may move the head)
    timelineEvent: [...common, ...nul, ["upper case", { set: "Committed" }], ["double hyphen", { set: "cross--referenced" }], ["unpublished", { set: "head_ref_rebased" }],
      ["unpublished hyphen form", { set: "line-commented" }], ["a webhook action", { set: "auto_merge_enabled" }], ["a retired type", { set: "added_to_project" }]],
    reviewState: [...common, ...nul, ["unknown state", { set: "WITHDRAWN" }], ["lower case", { set: "approved" }]],
    activityKind: [...common, ...nul, ["unknown kind", { set: "branch_rename" }], ["upper case", { set: "PR_MERGE" }]],
  };
})();

function d5KindOf(endpoint) {
  const p = String(endpoint).split("?")[0];
  if (/\/pulls\/\d+$/.test(p)) return "pull";
  if (/\/git\/commits\//.test(p)) return "commit";
  if (/\/check-suites$/.test(p)) return "checkSuite";
  if (/\/timeline$/.test(p)) return "timeline";
  if (/\/activity$/.test(p)) return "activity";
  return null;
}

/** Apply one mutation in place; returns false when it changed nothing (a no-op mutation proves nothing). */
function d5Mutate(row, path, how) {
  const before = JSON.stringify(row);
  const keys = path.split(".");
  if (how.parent === "drop") delete row[keys[0]];
  else if (how.parent === "wrong") row[keys[0]] = "x";
  else {
    let into = row;
    for (const key of keys.slice(0, -1)) into = into[key];
    const leaf = keys[keys.length - 1];
    if (how.drop) delete into[leaf];
    else if (how.insert !== undefined) { const v = String(into[leaf]); into[leaf] = v.slice(0, 1) + how.insert + v.slice(1); }
    else if (how.append !== undefined) into[leaf] = String(into[leaf]) + how.append;
    else if (how.upper) {
      const upper = String(into[leaf]).toUpperCase();
      into[leaf] = upper === into[leaf] ? "ABCDEF".repeat(7).slice(0, 40) : upper;   // all digits: an upper-case sha of the same length
    } else into[leaf] = how.set;
  }
  return JSON.stringify(row) !== before;
}

/** A reader whose answers for one endpoint row carry one mutation (plain and paged reads alike). */
function d5MutatedRead(base, target) {
  const rowsOf = (kind, answer) => {
    if (kind === "checkSuite") return answer.check_suites;
    if (kind === "timeline" || kind === "activity") return Array.isArray(answer) ? answer : answer.body;
    return [answer];
  };
  const apply = (endpoint, answer) => {
    const kind = d5KindOf(endpoint);
    if (kind !== target.kind || !answer || typeof answer !== "object") return answer;
    const copy = JSON.parse(JSON.stringify(answer));
    const rows = rowsOf(kind, copy);
    if (rows && rows[target.index] && typeof rows[target.index] === "object") {
      const changed = d5Mutate(rows[target.index], target.path, target.how);
      target.applied = (target.applied || 0) + 1;
      if (!changed) target.noop = true;
    }
    return copy;
  };
  const read = (endpoint) => apply(endpoint, base(endpoint));
  read.page = (endpoint) => apply(endpoint, base.page(endpoint));
  read.setDefaultBaseTip = base.setDefaultBaseTip;
  return read;
}

test("§5d (KB-239): a generated mutation matrix over every used field of every endpoint row refuses every case", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const declared = gateExports.ARRIVAL_SCHEMAS;
  const problems = [];
  if (!declared || typeof declared !== "object") problems.push("the gate declares no ARRIVAL_SCHEMAS: its readers validate ad hoc");
  // The declaration covers at least every field the rule needs (a check only: the matrix reads the declaration alone).
  for (const [endpoint, paths] of Object.entries(D5_REQUIRED_PATHS)) {
    for (const path of paths) if (!declared?.[endpoint]?.[path]) problems.push(`${endpoint}.${path} is not declared`);
  }
  const fields = declared || {};
  // The fixture: one reading where every declared field occurs, and a fresh approval that counts on it.
  const headEvent = { event: "head_ref_force_pushed", created_at: "2026-10-14T14:10:00Z", commit_id: r.A };
  const timeline = [{ event: "committed", sha: r.A }, { event: "reviewed", commit_id: H, state: "approved" }, headEvent, { event: "committed", sha: H }];
  const base = d5Read({ A: r.A, H, timelinePages: [timeline] });
  const fresh = d5Review(H, D5_FRESH);
  // the second row is a deleted account's review (user null, documented): it reads the `user` path alone
  const reviews = [{ ...d5Review(H, "2026-10-14T14:25:00Z"), state: "COMMENTED" }, { ...d5Review(H, "2026-10-14T14:26:00Z"), state: "COMMENTED", user: null }, fresh];
  const verifyList = (list, at) => verifyReviewedLine({ login: "groganz", tier: "maintainer" },
    { reviews: list, permission: "admin", prAuthorLogin: "groganz-bot[bot]", reviewedHeadSha: H, approvalAt: at });
  const unmutated = d5ApprovalAt({ read: base, anchor: r.main1, cwd: r.dir });
  assert.equal(typeof unmutated, "function", "the gate exports no approval-at-head resolver");
  assert.equal(unmutated(fresh, H).ok, true, "the unmutated fixture must count (else the matrix proves nothing)");
  assert.equal(verifyList(reviews, unmutated).ok, true);
  // The rows of each endpoint the matrix mutates, and the fields that apply to each row (the rule's own conditions).
  const rows = {
    pull: [{}],
    checkSuite: base(`/repos/${D5_SLUG}/commits/${H}/check-suites?per_page=100&page=1`).check_suites,
    activity: base.page(`/repos/${D5_SLUG}/activity?ref=refs/heads/${D5_REF}&direction=desc&per_page=100`).body,
    timeline,
    review: reviews,
  };
  const applies = (endpoint, row, path) => {
    if (endpoint === "timeline" && ["head_ref_force_pushed", "head_ref_restored"].includes(row.event)) return ["event", "created_at", "commit_id"].includes(path);
    if (endpoint === "timeline" && row.event === "committed") return ["event", "sha"].includes(path);
    if (endpoint === "timeline") return path === "event";
    if (endpoint === "review" && row.user === null) return ["id", "state", "user"].includes(path);
    if (endpoint === "review" && row.state === "PENDING") return ["id", "state", "user.login"].includes(path);
    if (endpoint === "review") return path !== "user";
    return true;
  };
  let cases = 0;
  for (const [endpoint, map] of Object.entries(fields)) {
    if (!rows[endpoint]) { problems.push(`${endpoint}: the matrix has no fixture rows for a declared endpoint`); continue; }
    for (const [path, kind] of Object.entries(map)) {
      const mutations = D5_MUTATIONS[kind];
      if (!mutations) { problems.push(`${endpoint}.${path}: no mutations for the kind ${kind}`); continue; }
      const indexes = rows[endpoint].map((row, i) => i).filter((i) => applies(endpoint, rows[endpoint][i], path));
      if (!indexes.length) { problems.push(`${endpoint}.${path}: no fixture row uses this field`); continue; }
      // a field the excerpt documents as not required is validated when present: its absence is no mutation
      const kept = (gateExports.OPTIONAL_FIELDS?.[endpoint] || []).includes(path) ? mutations.filter(([, how]) => !how.drop) : mutations;
      const all = path.includes(".") ? [...kept, ["parent missing", { parent: "drop" }], ["parent wrong type", { parent: "wrong" }]] : kept;
      for (const index of indexes) {
        for (const [label, how] of all) {
          cases += 1;
          const name = `${endpoint}[${index}].${path} ${label}`;
          if (endpoint === "review") {
            const list = JSON.parse(JSON.stringify(reviews));
            if (!d5Mutate(list[index], path, how)) problems.push(`${name}: the mutation changed nothing`);
            if (verifyList(list, unmutated).ok) problems.push(`${name}: Reviewed-by counted`);
            if (verifyQueuedApprovedHead({ headAtEnqueue: H, reviews: list, prAuthorLogin: "groganz-bot[bot]", permissionByLogin: { groganz: "admin" }, approvalAt: unmutated }).ok) problems.push(`${name}: the queue arm counted`);
            if (resolveApprovedHeads(list, { prAuthorLogin: "groganz-bot[bot]", permissionByLogin: { groganz: "admin" }, approvalAt: unmutated, head: H }).length) problems.push(`${name}: a live approved head stood`);
            if (list[index].state !== "COMMENTED" && unmutated(list[index], H).ok) problems.push(`${name}: the resolver counted the review`);
            continue;
          }
          const target = { kind: endpoint, index, path, how };
          const at = d5ApprovalAt({ read: d5MutatedRead(base, target), anchor: r.main1, cwd: r.dir });
          const v = at(fresh, H);
          if (v.ok !== false) problems.push(`${name}: ok:${v.ok} (${v.via})`);
          if (!target.applied) problems.push(`${name}: the reading never read the mutated row`);
          if (target.noop) problems.push(`${name}: the mutation changed nothing`);
        }
      }
    }
  }
  assert.ok(cases > 200, `the matrix generated only ${cases} cases`);
  assert.deepEqual(problems, [], `${problems.length} of ${cases} cases did not refuse:\n${problems.join("\n")}`);
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d (KB-239): a parsed row carries only its declared fields, and the reading reads no undeclared endpoint", () => {
  const parse = gateExports.parseArrivalRow;
  assert.equal(typeof parse, "function", "the gate exports no schema parser");
  const H = "a".repeat(40);
  const row = parse("checkSuite", { head_sha: H, head_branch: "b", repository: { full_name: "o/r", id: 5 }, created_at: "2026-10-14T14:22:41Z", app: { slug: "x" }, extra: 1 });
  assert.deepEqual([row.head_sha, row.head_branch, row.repository.full_name, row.created_at], [H, "b", "o/r", "2026-10-14T14:22:41Z"]);
  assert.throws(() => row.extra, /not declared/);
  assert.throws(() => row.repository.id, /not declared/);
  assert.throws(() => parse("noSuchEndpoint", {}), /no schema/);
  // Every endpoint the reading reads has a declaration (a reader added without one turns this red).
  const r = d5Repo({ mainEdit: "other-file" });
  const H2 = d5Forward(r);
  const kinds = [];
  const base = d5Read({ A: r.A, H: H2 });
  const read = (endpoint) => { kinds.push(d5KindOf(endpoint)); return base(endpoint); };
  read.page = (endpoint) => { kinds.push(d5KindOf(endpoint)); return base.page(endpoint); };
  read.setDefaultBaseTip = base.setDefaultBaseTip;
  assert.equal(d5ApprovalAt({ read, anchor: r.main1, cwd: r.dir })(d5Review(H2), H2).ok, true);
  for (const kind of new Set(kinds)) assert.ok(kind && gateExports.ARRIVAL_SCHEMAS[kind], `the reading reads ${kind} without a declaration`);
  fs.rmSync(r.dir, { recursive: true, force: true });
});

// ---- §5d (KB-239): each field by its own syntax; no read beyond the declaration ----

test("§5d: a branch name that git refuses (a single space) does not hide a later suite of the head branch", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const suite = { head_sha: H, head_branch: " ", repository: { full_name: D5_SLUG }, created_at: "2026-10-14T14:22:41Z" };
  for (const head_branch of [" ", "fix branch", "a..b", "-x", "x.lock", "a\tb"]) {
    const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H, suites: { total_count: 1, check_suites: [{ ...suite, head_branch }] } }), anchor: r.main1, cwd: r.dir });
    // Pushed 14:22:39Z, that suite 14:22:41Z, the approval between them.
    const v = approvalAt(d5Review(H, "2026-10-14T14:22:40Z"), H);
    assert.equal(v.ok, false, `the suite of branch ${JSON.stringify(head_branch)} was skipped as another branch`);
  }
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d (KB-243): a login is a free string compared by ASCII case folding; a later change request by another login leaves the approval", () => {
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H }), anchor: r.main1, cwd: r.dir });
  const approved = d5Review(H, D5_FRESH);
  const opts = { prAuthorLogin: "groganz-bot[bot]", permissionByLogin: { groganz: "admin" }, approvalAt };
  const line = (reviews) => verifyReviewedLine({ login: "groganz", tier: "maintainer" }, { reviews, permission: "admin", prAuthorLogin: "groganz-bot[bot]", reviewedHeadSha: H, approvalAt });
  // GitHub types a login as a free string: any non-empty login is read, and one that differs is another account's
  for (const login of [" ", "groganz ", "gro ganz", "-groganz", "groganz-", "x".repeat(40), "groganz[bot][bot]", "gro_ganz", "\u212Aroganz"]) {
    const reviews = [approved, { ...d5Review(H, "2026-10-14T15:00:00Z"), state: "CHANGES_REQUESTED", user: { login } }];
    assert.equal(gateExports.reviewRowsProblem(reviews), null, JSON.stringify(login));
    assert.equal(line(reviews).ok, true, JSON.stringify(login));
    assert.deepEqual(resolveApprovedHeads(reviews, { ...opts, head: H }), [H], JSON.stringify(login));
  }
  // the same login in another ASCII case is the reviewer's own: its later change request decides
  for (const login of ["Groganz", "GROGANZ"]) {
    const reviews = [approved, { ...d5Review(H, "2026-10-14T15:00:00Z"), state: "CHANGES_REQUESTED", user: { login } }];
    assert.equal(line(reviews).ok, false, login);
    assert.equal(verifyQueuedApprovedHead({ headAtEnqueue: H, reviews, ...opts }).ok, false, login);
  }
  // an approval by a look-alike with a non-ASCII letter (the Kelvin sign for K) is no approval of the reviewer
  assert.equal(verifyReviewedLine({ login: "kelly", tier: "maintainer" }, { reviews: [{ ...approved, user: { login: "\u212Aelly" } }], permission: "admin",
    prAuthorLogin: "groganz-bot[bot]", reviewedHeadSha: H, approvalAt }).ok, false);
  // an empty login, or none, refuses the whole read
  for (const user of [{ login: "" }, {}, { login: 7 }]) assert.notEqual(gateExports.reviewRowsProblem([approved, { ...d5Review(H, "2026-10-14T15:00:00Z"), user }]), null, JSON.stringify(user));
  fs.rmSync(r.dir, { recursive: true, force: true });
});

class D5UndeclaredRead extends Error {}

/**
 * Wrap one API row so that ANY access to a property its endpoint's ARRIVAL_SCHEMAS entry does
 * not declare — a get, an `in`, an own-property test, or an enumeration of its keys — throws
 * and is logged (the log survives a catch-all inside the code under test).
 */
function d5Declared(schemas, endpoint, value, log) {
  const tree = {};
  for (const path of Object.keys(schemas[endpoint] || {})) {
    let node = tree;
    const keys = path.split(".");
    keys.forEach((key, i) => {
      if (i === keys.length - 1) node[key] ??= true;
      else if (typeof node[key] !== "object") node[key] = {};   // `user` and `user.login` both declared: the object of its fields
      node = node[key];
    });
  }
  const own = (node, prop) => Object.prototype.hasOwnProperty.call(node, prop);
  const deny = (what) => { log.push(what); throw new D5UndeclaredRead(`undeclared read: ${what}`); };
  const wrap = (obj, node, at) => new Proxy(obj, {
    get(target, prop, receiver) {
      if (typeof prop === "symbol") return Reflect.get(target, prop, receiver);
      if (!own(node, prop)) return deny(`${at}.${prop}`);
      const v = Reflect.get(target, prop, receiver);
      return node[prop] !== true && v && typeof v === "object" ? wrap(v, node[prop], `${at}.${prop}`) : v;
    },
    has(target, prop) { if (typeof prop !== "symbol" && !own(node, prop)) deny(`${at} in ${String(prop)}`); return Reflect.has(target, prop); },
    getOwnPropertyDescriptor(target, prop) { if (typeof prop !== "symbol" && !own(node, prop)) deny(`${at} own ${String(prop)}`); return Reflect.getOwnPropertyDescriptor(target, prop); },
    ownKeys() { return deny(`${at}: keys enumerated`); },
  });
  return value && typeof value === "object" && !Array.isArray(value) ? wrap(value, tree, endpoint) : value;
}

/** A reader whose every API row is wrapped by d5Declared (plain and paged reads alike). */
function d5DeclaredRead(base, schemas, log) {
  const wrapAnswer = (endpoint, answer) => {
    const kind = d5KindOf(endpoint);
    if (!answer || typeof answer !== "object") return answer;
    if (kind === "pull" || kind === "commit") return d5Declared(schemas, kind, answer, log);
    if (kind === "checkSuite") return { ...answer, check_suites: answer.check_suites.map((row) => d5Declared(schemas, kind, row, log)) };
    if (kind === "timeline" || kind === "activity") {
      if (Array.isArray(answer)) return answer.map((row) => d5Declared(schemas, kind, row, log));
      return { ...answer, body: answer.body.map((row) => d5Declared(schemas, kind, row, log)) };
    }
    return answer;
  };
  const read = (endpoint) => wrapAnswer(endpoint, base(endpoint));
  read.page = (endpoint) => wrapAnswer(endpoint, base.page(endpoint));
  read.setDefaultBaseTip = base.setDefaultBaseTip;
  return read;
}

/**
 * The arrival rule end to end — both arms of the resolver, the Reviewed-by, queue and
 * post-merge readings, the pre- and post-merge analyses — over rows wrapped by d5Declared.
 * Returns { ok: every verdict as expected, threw, log }.
 */
function d5EndToEnd(gate, r, H, { timeline: given = null } = {}) {
  const log = [];
  const schemas = gate.ARRIVAL_SCHEMAS;
  const timeline = given || [{ event: "committed", sha: r.A }, { event: "cross-referenced", created_at: "2026-10-14T14:05:00Z" },
    { event: "head_ref_force_pushed", created_at: "2026-10-14T14:10:00Z", commit_id: r.A }, { event: "commented" }, { event: "committed", sha: H }];
  const baseHistory = [{ activity_type: "push", ref: "refs/heads/main", timestamp: "2026-10-14T14:00:00Z",
    before: r.base, after: r.main1 }];
  const read = d5DeclaredRead(d5Read({ A: r.A, H, timelinePages: [timeline], baseHistory }), schemas, log);
  const review = (row) => d5Declared(schemas, "review", row, log);
  const fresh = d5Review(H, D5_FRESH);
  const reviews = [review({ ...d5Review(H, "2026-10-14T14:25:00Z"), state: "COMMENTED" }), review(fresh)];
  const opts = { prAuthorLogin: "groganz-bot[bot]", permissionByLogin: { groganz: "admin" } };
  const results = [];
  let threw = null;
  try {
    const at = gate.makeApprovalAt({ read, readPage: read.page, slug: D5_SLUG, pr: D5_PR, anchor: r.main1, cwd: r.dir });
    const a = at(review(fresh), H);
    results.push(["after-arrival", a.ok === true && a.via === "after-arrival"]);
    const b = at(review(d5Review(H)), H);   // re-pointed, given before H: the plain forward
    results.push(["plain-forward", b.ok === true && b.via === "plain-forward"]);
    results.push(["reviewed-by", gate.verifyReviewedLine({ login: "groganz", tier: "maintainer" }, { reviews, permission: "admin", prAuthorLogin: opts.prAuthorLogin, reviewedHeadSha: H, approvalAt: at }).ok]);
    results.push(["queue", gate.verifyQueuedApprovedHead({ headAtEnqueue: H, reviews, ...opts, approvalAt: at }).ok]);
    results.push(["live heads", JSON.stringify(gate.resolveApprovedHeads(reviews, { ...opts, approvalAt: at, head: H })) === JSON.stringify([H])]);
    results.push(["post-merge head", JSON.stringify(gate.resolveReviewedHead({ prHeadSha: H, reviews, ...opts, approvalAt: at }).approvedHeads) === JSON.stringify([H])]);
    const checked = gate.checkedReviews(reviews);
    const approverLogins = [...new Set(checked.filter((x) => x.state === "APPROVED").map((x) => x.user.login))];
    const pre = gate.analyzePreMerge({ changedFiles: [".github/workflows/ci.yml"], rangeIdentities: [], messageBySha: {}, defaults: DEFAULTS_OK, repoSuite: null,
      reviews: checked, prAuthorLogin: opts.prAuthorLogin, reviewedHeadSha: H, approverLogins, permissionByLogin: opts.permissionByLogin, apiBound: true, approvalAt: at });
    results.push(["pre-merge", !pre.findings.some((f) => f.severity === "error")]);
    const message = ["fix: a change", "", "Assisted-by: none", "Reviewed-by: Sandro Groganz <sandro@cinatra.ai> (@groganz, tier=maintainer)"].join("\n");
    const post = gate.analyzePostMerge({ message, changedFiles: ["src/Button.tsx"], defaults: DEFAULTS_OK, repoSuite: null, reviews: checked,
      prAuthorLogin: opts.prAuthorLogin, reviewedHeadSha: H, permissionByLogin: opts.permissionByLogin, treeMatch: true, apiBound: true, approvalAt: at });
    results.push(["post-merge", post.findings.length === 0]);
  } catch (e) { threw = e; }
  return { ok: !threw && results.every(([, good]) => good), results, threw, log };
}

/** A copy of the gate with one line planted at a unique anchor (its import made absolute), imported from TMPDIR. */
async function d5PlantedGate(anchor, plant) {
  const source = fs.readFileSync(GATE, "utf8");
  assert.equal(source.split(anchor).length, 2, `the plant anchor is not unique: ${anchor}`);
  const receipt = path.join(import.meta.dirname, "..", "delegated-merge-receipt.mjs");
  const text = source.replace(anchor, anchor + plant).replace('from "./delegated-merge-receipt.mjs"', `from ${JSON.stringify("file://" + receipt)}`);
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "planted-gate-")));
  const file = path.join(dir, "gate.mjs");
  fs.writeFileSync(file, text);
  const mod = await import("file://" + file);
  return { mod, dir };
}

test("§5d (KB-239): the arrival rule reads no API field its schema does not declare, and a planted undeclared read is caught", async () => {
  assert.equal(typeof gateExports.ARRIVAL_SCHEMAS, "object", "the gate declares no ARRIVAL_SCHEMAS");
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const real = d5EndToEnd(gateExports, r, H);
  assert.deepEqual(real.log, [], `the gate read undeclared fields: ${real.log.join(", ")}`);
  assert.equal(real.threw, null, String(real.threw && real.threw.stack));
  assert.ok(real.ok, JSON.stringify(real.results));
  // A planted read of an undeclared field of a RAW row, before it is parsed, is seen by the wrapped rows.
  const raw = await d5PlantedGate("  if (!isPlainRow(raw)) throw new HeadReadingUnreadable(`${where} reads malformed (not an object)`);\n",
    "  if (raw.node_id === \"planted\") return null;\n");
  const rawRun = d5EndToEnd(raw.mod, r, H);
  assert.ok(rawRun.log.length > 0 && !rawRun.ok, `a planted raw read went unseen: ${JSON.stringify(rawRun.results)}`);
  // A planted read of an undeclared field of a PROJECTION (a filter on a field the schema lacks) refuses.
  const suite = await d5PlantedGate("      if (row.head_sha !== head) throw new HeadReadingUnreadable(\"a check suite read for the head does not name the head\");\n",
    "      if (row.app) continue;\n");
  const suiteRun = d5EndToEnd(suite.mod, r, H);
  assert.equal(suiteRun.ok, false, `a planted filter on an undeclared suite field went unseen: ${JSON.stringify(suiteRun.results)}`);
  const reviewPlant = await d5PlantedGate("    if (strict && r.state === \"PENDING\") continue;\n", "    if (r.body === \"planted\") continue;\n");
  const reviewRun = d5EndToEnd(reviewPlant.mod, r, H);
  assert.equal(reviewRun.ok, false, `a planted read of an undeclared review field went unseen: ${JSON.stringify(reviewRun.results)}`);
  // A projection carries its declared fields only, frozen.
  const p = gateExports.parseArrivalRow("checkSuite", { head_sha: H, head_branch: "b", repository: { full_name: "o/r", id: 5 }, created_at: "2026-10-14T14:22:41Z", app: {} });
  assert.equal(Object.isExtensible(p), false);
  for (const [form, inspect] of [
    ["in", () => "app" in p], ["Object.hasOwn", () => Object.hasOwn(p, "app")], ["constructor", () => p.constructor],
    ["Object.keys", () => Object.keys(p)], ["spread", () => ({ ...p })], ["JSON", () => JSON.stringify(p)],
    ["prototype", () => Object.getPrototypeOf(p)], ["valueOf", () => p.valueOf], ["a symbol", () => p[Symbol.iterator]],
    ["write", () => { p.head_sha = "x"; }], ["define", () => Object.defineProperty(p, "app", { value: 1 })], ["delete", () => delete p.head_sha],
    ["nested in", () => "id" in p.repository], ["nested constructor", () => p.repository.constructor],
  ]) assert.throws(inspect, /ARRIVAL_SCHEMAS/, form);
  // Declared fields answer every form; toJSON and toString answer undefined.
  assert.equal("head_sha" in p, true);
  assert.equal(Object.hasOwn(p, "head_sha"), true);
  assert.equal(p.toJSON, undefined);
  assert.equal(p.toString, undefined);
  assert.throws(() => p.app, /not declared/);
  assert.throws(() => p.repository.id, /not declared/);
  for (const dir of [raw.dir, suite.dir, reviewPlant.dir, r.dir]) fs.rmSync(dir, { recursive: true, force: true });
});

/** GitHub's published issue event types (the vendored excerpt; a test compares the gate's list with it). */
const D5_DOCUMENTED_EVENTS = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "github-rest-excerpt.json"), "utf8")).enums["timeline.event"];

test("§5d (KB-243): every published timeline event type is read, an unpublished one refuses, and a cross-referenced pull request keeps its approval", () => {
  const parse = gateExports.parseArrivalRow;
  assert.equal(typeof parse, "function", "the gate exports no schema parser");
  assert.ok(D5_DOCUMENTED_EVENTS.length >= 40, "the excerpt names the published event types");
  for (const event of D5_DOCUMENTED_EVENTS) {
    const head = event === "head_ref_force_pushed" || event === "head_ref_restored";
    const row = head ? { event, created_at: "2026-10-14T14:10:00Z", commit_id: null } : event === "committed" ? { event, sha: "a".repeat(40) } : { event };
    assert.doesNotThrow(() => parse("timeline", row), event);
  }
  // an event type GitHub does not publish may move the head: it refuses (the timeline's own comment shapes, retired project events,
  // webhook actions and every malformed name alike)
  for (const event of ["line-commented", "commit-commented", "added_to_project", "converted_note_to_issue", "moved_columns_in_project",
    "removed_from_project", "auto_merge_enabled", "head_ref_rebased", "", " ", "Cross-Referenced", "cross referenced", "cross--referenced",
    "cross_-referenced", "-referenced", "referenced-", "cross.referenced", "cross\u0007referenced", "cross/referenced", "1event", "event1", "a".repeat(65)]) {
    assert.throws(() => parse("timeline", { event }), /event/, JSON.stringify(event));
  }
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  const timeline = [{ event: "committed", sha: r.A }, { event: "cross-referenced", created_at: "2026-10-14T13:00:00Z" },
    ...D5_DOCUMENTED_EVENTS.filter((e) => !e.startsWith("head_ref_") && e !== "committed").map((event) => ({ event })), { event: "committed", sha: H }];
  const approvalAt = d5ApprovalAt({ read: d5Read({ A: r.A, H, timelinePages: [timeline] }), anchor: r.main1, cwd: r.dir });
  const fresh = approvalAt(d5Review(H, D5_FRESH), H);
  assert.equal(fresh.ok, true, `a cross-referenced pull request lost its approval: ${fresh.reason}`);
  const forwarded = approvalAt(d5Review(H), H);
  assert.equal(forwarded.ok, true, forwarded.reason);
  assert.equal(forwarded.via, "plain-forward");
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("§5d (KB-239): every inspection form of a projection beyond its declaration is caught end to end", async () => {
  assert.equal(typeof gateExports.ARRIVAL_SCHEMAS, "object", "the gate declares no ARRIVAL_SCHEMAS");
  const r = d5Repo({ mainEdit: "other-file" });
  const H = d5Forward(r);
  // A timeline every version of the reading accepts, so each plant alone decides the outcome.
  const plain = [{ event: "committed", sha: r.A }, { event: "head_ref_force_pushed", created_at: "2026-10-14T14:10:00Z", commit_id: r.A }, { event: "committed", sha: H }];
  const real = d5EndToEnd(gateExports, r, H, { timeline: plain });
  assert.ok(real.ok && real.log.length === 0, JSON.stringify(real.results));
  const anchor = "      if (row.head_sha !== head) throw new HeadReadingUnreadable(\"a check suite read for the head does not name the head\");\n";
  const plants = {
    "an in test": "      if (\"app\" in row) continue;\n",
    "Object.hasOwn": "      if (Object.hasOwn(row, \"app\")) continue;\n",
    "hasOwnProperty": "      if (Object.prototype.hasOwnProperty.call(row, \"app\")) continue;\n",
    "the constructor": "      if (row.constructor !== Object) continue;\n",
    "Object.keys beyond the declared fields": "      if (Object.keys(row).length > 4) continue;\n",
    "a spread": "      if ({ ...row }.app) continue;\n",
    "JSON": "      if (JSON.stringify(row).includes(\"planted\")) continue;\n",
    "a write": "      try { row.planted = 1; } catch { /* a write that is swallowed */ }\n      if (row.planted) continue;\n",
  };
  const plantedDirs = [];
  for (const [form, plant] of Object.entries(plants)) {
    const copy = await d5PlantedGate(anchor, plant);
    plantedDirs.push(copy.dir);
    const run = d5EndToEnd(copy.mod, r, H, { timeline: plain });
    assert.equal(run.ok, false, `a planted ${form} on a projection went unseen: ${JSON.stringify(run.results)}`);
  }
  for (const dir of plantedDirs) fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(r.dir, { recursive: true, force: true });
});

// =========================================================================
// SEVERAL PULL REQUESTS IN LINE, and the queue's own green test as the proof of
// a landing (maintainer decision of 2026-12-23). The new exports are reached
// through the namespace so this file still links against a build without them
// (the tests below then fail on their own: red-first).
// =========================================================================

function inLineRepo() {
  const { dir, g } = tmpGitRepo();
  const git = (...a) => { const r = g(...a); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\nthree\n"); fs.writeFileSync(path.join(dir, "b.txt"), "b\n");
  git("add", "."); git("commit", "-q", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("switch", "-q", "-c", "feature");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\nTWO\nthree\n"); git("commit", "-qam", "the change");
  const head = git("rev-parse", "HEAD");
  const mergeTree = git("merge-tree", "--write-tree", base, head).split("\n")[0];
  git("switch", "-q", "main");
  fs.writeFileSync(path.join(dir, "b.txt"), "b ahead in line\n"); git("commit", "-qam", "the pull request ahead in line");
  const ahead = git("rev-parse", "HEAD");
  const group = git("commit-tree", git("merge-tree", "--write-tree", ahead, head).split("\n")[0], "-p", ahead, "-m", "group");
  git("switch", "-q", "--detach", base);
  fs.writeFileSync(path.join(dir, "c.txt"), "a sibling base\n"); git("add", "."); git("commit", "-qm", "sibling");
  const sibling = git("rev-parse", "HEAD");
  const siblingGroup = git("commit-tree", git("merge-tree", "--write-tree", sibling, head).split("\n")[0], "-p", sibling, "-m", "sibling group");
  git("switch", "-q", "--detach", group);
  fs.writeFileSync(path.join(dir, "a.txt"), "one\nTWO\nthree\nfour\n");
  git("add", ".");
  const extraGroup = git("commit-tree", git("write-tree"), "-p", ahead, "-m", "carries more");
  return { dir, git, base, head, mergeTree, ahead, group, sibling, siblingGroup, extraGroup };
}

test("QUEUE IN LINE: a group on a later base carries the receipt's change only when it applies unchanged", () => {
  assert.equal(typeof gateExports.receiptChangeCarried, "function", "the gate exports no receiptChangeCarried");
  const r = inLineRepo();
  const carried = (over = {}) => gateExports.receiptChangeCarried({ receiptBase: r.base, mergeTree: r.mergeTree, groupBase: r.ahead, groupHead: r.group, cwd: r.dir, ...over });
  const ok = carried();
  assert.equal(ok.ok, true, ok.reason);
  assert.deepEqual([ok.receiptBase, ok.groupBase, ok.groupHead], [r.base, r.ahead, r.group]);
  for (const [name, over, why] of [
    ["the group carries more than the receipt's change", { groupHead: r.extraGroup }, /fingerprint differs/],
    ["the group's base does not descend from the receipt's base", { groupBase: r.sibling, groupHead: r.siblingGroup, receiptBase: r.ahead }, /does not descend/],
    ["the receipt's own base", { groupBase: r.base }, /exact tree binding/],
    ["an unknown merge tree", { mergeTree: null }, /unknown/],
    ["a merge tree this checkout cannot read", { mergeTree: "e".repeat(40) }, /could not be computed/],
    ["an unknown group head", { groupHead: "x" }, /unknown/],
  ]) {
    const v = carried(over);
    assert.equal(v.ok, false, name); assert.match(v.reason, why, name);
  }
  assert.equal(carried({ isAncestor: () => undefined }).ok, false, "an unreadable ancestry fails closed");
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test("QUEUE IN LINE: a delegated group on a later base binds only on the carried receipt change and its own merged tree", () => {
  const later = (c) => {
    const t = c.delegation.receipt.target;
    c.queueBinding.baseSha = Q_BASE; c.queueBinding.parents = [Q_BASE, t.headSha]; c.queueBinding.groupHeadSha = Q_GROUP;
    c.queueCandidate = { ok: true, groupTree: Q_OLD, expectedTree: Q_OLD };
    c.queueReceiptCarried = { ok: true, reason: null, receiptBase: t.base.sha, groupBase: Q_BASE, groupHead: Q_GROUP };
    return c;
  };
  const ok = later(qDelegatedCtx());
  assert.deepEqual(analyzeMergeGroup(ok).findings, []);
  const changes = {
    "no carried reading": c => { delete c.queueReceiptCarried; },
    "a failed carried reading": c => { c.queueReceiptCarried = { ok: false, reason: "the group's own change is not the receipt's change applied unchanged" }; },
    "carried for another group base": c => { c.queueReceiptCarried.groupBase = Q_OLD; },
    "carried for another group head": c => { c.queueReceiptCarried.groupHead = Q_OLD; },
    "carried for another receipt base": c => { c.queueReceiptCarried.receiptBase = Q_OLD; },
    "no group head on the binding": c => { delete c.queueBinding.groupHeadSha; },
    "the group is not the head merged onto its base": c => { c.queueCandidate.expectedTree = Q_HEAD2; },
    "the group's parents name another base": c => { c.queueBinding.parents[0] = Q_OLD; },
  };
  for (const [name, change] of Object.entries(changes)) {
    const ctx = later(qDelegatedCtx()); change(ctx); ctx.approvedHeadCheck = { ok: true };
    const result = analyzeMergeGroup(ctx);
    assert.ok(result.findings.some(f => f.code === "queue-approved-head"), name);
    assert.ok(result.findings.some(f => f.code === "merge-authorization-unverifiable"), name);
  }
  const failed = later(qDelegatedCtx()); failed.queueReceiptCarried = { ok: false, reason: "the group's base 55555555 does not descend from the receipt's base" };
  assert.ok(analyzeMergeGroup(failed).findings.some(f => f.code === "queue-approved-head" && /later queue base: the group's base 55555555/.test(f.message)));
  // On the receipt's own base the carried reading never replaces the exact merge tree.
  const same = qDelegatedCtx(); const t = same.delegation.receipt.target;
  same.queueReceiptCarried = { ok: true, receiptBase: t.base.sha, groupBase: t.base.sha, groupHead: Q_GROUP }; same.queueBinding.groupHeadSha = Q_GROUP;
  same.queueCandidate = { ok: true, groupTree: Q_OLD, expectedTree: Q_OLD };
  assert.ok(analyzeMergeGroup(same).findings.some(f => f.code === "queue-approved-head"));
});

const QL_LANDED = "6".repeat(40), QL_BASE = "7".repeat(40), QL_HEAD = "8".repeat(40);
const QL_CALLER = ".github/workflows/truthful-attribution-gate.yml";
function qlRuns() {
  const run = (id, runId, extra = {}) => ({ id, name: "truthful-attribution-gate / truthful-attribution-gate", status: "completed", conclusion: "success",
    app: { slug: "github-actions" }, check_suite: { id: 900 + id }, html_url: `https://github.com/cinatra-ai/cinatra/actions/runs/${runId}/job/${id}`, completed_at: "2026-12-23T10:00:00Z", ...extra });
  const runs = [run(1, "501"), run(2, "502", { status: "in_progress", conclusion: null, completed_at: null })];
  const map = {
    501: wrWith({ headSha: QL_LANDED, checkSuiteId: 901, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }],
      path: QL_CALLER, event: "merge_group", headBranch: `gh-readonly-queue/main/pr-42-${QL_BASE}` }, ["1"]),
    502: wrWith({ headSha: QL_LANDED, checkSuiteId: 902, referencedWorkflows: [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${TAG}`, sha: TAG }],
      path: QL_CALLER, event: "push", headBranch: "main", status: "in_progress", conclusion: null }, ["2"]),
  };
  const record = `truthful-attribution-gate QUEUE-PASS v1 repository=cinatra-ai/cinatra pr=42 head=${QL_HEAD} group=${QL_LANDED} base=${QL_BASE}`;
  const annotations = { 1: [{ annotation_level: "notice", message: record }] };
  return { runs, map, annotations };
}
function qlVerify({ runs, map, annotations, over = {} } = qlRuns()) {
  return gateExports.verifyQueueLanding({ checkRuns: runs, runWorkflow: (id) => map[String(id)] || null, suiteFile: WF_SUITE,
    landedSha: QL_LANDED, parents: [QL_BASE], prNumber: 42, prBaseRef: "main", prHeadSha: QL_HEAD, reviewedHeadSha: QL_HEAD,
    selfRun: map[502], repository: "cinatra-ai/cinatra", annotationsOf: (id) => { const a = annotations[String(id)]; if (a === "throw") throw new Error("403"); return a ?? null; }, ...over });
}

test("QUEUE LANDING: a landed merge-group head binds through this gate's passed merge_group run for that pull request", () => {
  assert.equal(typeof gateExports.verifyQueueLanding, "function", "the gate exports no verifyQueueLanding");
  const ok = qlVerify();
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(ok.groupHeadSha, QL_LANDED); assert.equal(ok.baseSha, QL_BASE);
  assert.equal(gateExports.queuePassRecord({ repository: "cinatra-ai/cinatra", pullRequest: 42, headSha: QL_HEAD, groupHeadSha: QL_LANDED, baseSha: QL_BASE }),
    qlRuns().annotations[1][0].message);
  // the two-parent (merge) shape binds when its second parent is the reviewed head
  assert.equal(qlVerify({ ...qlRuns(), over: { parents: [QL_BASE, QL_HEAD] } }).ok, true);
  const refused = {
    "no merge_group run (only this push run)": (f) => { f.map[501].event = "pull_request"; },
    "the merge_group run failed": (f) => { f.runs[0].conclusion = "failure"; f.map[501].conclusion = "failure"; },
    "the merge_group run is still running": (f) => { f.runs[0].status = "in_progress"; f.runs[0].conclusion = null; f.map[501].status = "in_progress"; f.map[501].conclusion = null; },
    "the run was for another pull request": (f) => { f.map[501].headBranch = `gh-readonly-queue/main/pr-43-${QL_BASE}`; },
    "the run was on another base": (f) => { f.map[501].headBranch = `gh-readonly-queue/main/pr-42-${Q_OLD}`; },
    "the run was for another base branch": (f) => { f.map[501].headBranch = `gh-readonly-queue/release/pr-42-${QL_BASE}`; },
    "the run is on no queue branch": (f) => { f.map[501].headBranch = "main"; },
    "the run ran on another commit": (f) => { f.map[501].headSha = Q_OLD; },
    "the run came from another caller workflow": (f) => { f.map[501].path = ".github/workflows/other.yml"; },
    "the run pins another engine": (f) => { f.map[501].referencedWorkflows = [{ path: `cinatra-ai/ci/.github/workflows/truthful-attribution-gate.yml@${"0".repeat(40)}`, sha: "0".repeat(40) }]; },
    "the run of a check-run cannot be read": (f) => { delete f.map[501]; },
    "a check-run names no run": (f) => { f.runs[0].html_url = "https://example.invalid/x"; },
    "a third-party check-run carrying the name": (f) => { f.runs[0].app = { slug: "other" }; },
    "no self run": (f) => { f.over = { selfRun: null }; },
    "two parents without the reviewed head": (f) => { f.over = { parents: [QL_BASE, Q_OLD] }; },
    "three parents": (f) => { f.over = { parents: [QL_BASE, QL_HEAD, Q_OLD] }; },
    "the reviewed head is not the head at merge": (f) => { f.over = { prHeadSha: Q_OLD }; },
    "unreadable check-runs": (f) => { f.runs = null; },
    "no gate context in the suite": (f) => { f.over = { suiteFile: { ok: true, value: { ...WF_SUITE.value, requiredContexts: [WF_SUITE.value.requiredContexts[0]] } } }; },
    "no resolver": (f) => { f.over = { runWorkflow: null }; },
    // the gate's own verdict, never the run's colour (a warn-mode run is green on every verdict)
    "a green run without the queue pass record": (f) => { f.annotations[1] = [{ annotation_level: "warning", message: "truthful-attribution [queue-approved-head] refused" }]; },
    "the pass record as a warning": (f) => { f.annotations[1] = [{ ...f.annotations[1][0], annotation_level: "warning" }]; },
    "the pass record of another pull request": (f) => { f.annotations[1][0].message = f.annotations[1][0].message.replace("pr=42", "pr=43"); },
    "the pass record of another head": (f) => { f.annotations[1][0].message = f.annotations[1][0].message.replace(QL_HEAD, Q_OLD); },
    "the pass record of another group": (f) => { f.annotations[1][0].message = f.annotations[1][0].message.replace(QL_LANDED, Q_OLD); },
    "the pass record of another base": (f) => { f.annotations[1][0].message = f.annotations[1][0].message.replace(QL_BASE, Q_OLD); },
    "the pass record of another repository": (f) => { f.annotations[1][0].message = f.annotations[1][0].message.replace("cinatra-ai/cinatra", "other/repository"); },
    "unreadable annotations": (f) => { f.annotations[1] = "throw"; },
    "no annotations": (f) => { delete f.annotations[1]; },
    "no annotation reader": (f) => { f.over = { annotationsOf: null }; },
  };
  for (const [name, change] of Object.entries(refused)) {
    const f = { ...qlRuns(), over: {} }; change(f);
    const v = qlVerify(f);
    assert.equal(v.ok, false, name); assert.ok(v.reason, name);
  }
});

test("QUEUE LANDING: the post-merge tree bridge accepts a proven queue landing, and only that", () => {
  const f = delegatedFixture(); f.post();
  const verified = f.check({ arm: "post-merge", mergedSha: f.pr.merge_commit_sha });
  const ref = verified.reference;
  const message = `change\n\nAssisted-by: Codex (gpt-6)\nMerge-authorization: delegated-v1 ${ref.url} sha256:${ref.digest}`;
  const ctx = { message, changedFiles: [".github/workflows/check.yml"], defaults: DEFAULTS_OK, repoSuite: null,
    apiBound: true, reviews: [], delegation: verified, treeMatch: false, contentMatch: false };
  assert.deepEqual(analyzePostMerge({ ...ctx, queueLanding: { ok: true, reason: null, groupHeadSha: QL_LANDED, baseSha: QL_BASE } }).findings, []);
  const refused = analyzePostMerge({ ...ctx, queueLanding: { ok: false, reason: "no merge_group run of this gate ran on the landed commit" } }).findings;
  assert.ok(refused.some(row => row.code === "content-mismatch" && /not a proven merge-queue landing: no merge_group run/.test(row.message)));
  assert.ok(analyzePostMerge(ctx).findings.some(row => row.code === "content-mismatch"));
  assert.ok(analyzePostMerge({ ...ctx, contentMatch: undefined }).findings.some(row => row.code === "tree-mismatch"));
  assert.deepEqual(analyzePostMerge({ ...ctx, contentMatch: undefined, queueLanding: { ok: true } }).findings, []);
});

test("QUEUE LANDING: an annotation line flattens every line break, so no message forges a second command", () => {
  assert.equal(typeof gateExports.annotationLine, "function", "the gate exports no annotationLine");
  // a finding message carrying a forged pass record after one line break of each kind
  const forged = (lineBreak) => `refused${lineBreak}::notice::truthful-attribution-gate QUEUE-PASS v1 repository=other/repository pr=1 head=${QL_HEAD} group=${QL_LANDED} base=${QL_BASE}`;
  for (const msg of ["\r", "\n", "\r\n"].map(forged)) {
    const line = gateExports.annotationLine("warning", msg);
    assert.equal(line.endsWith("\n"), true);
    assert.equal(/[\r\n]/.test(line.slice(0, -1)), false, JSON.stringify(line));
    assert.equal(line.startsWith("::warning::refused "), true, line);
  }
});

// =========================================================================
// QUEUE MACHINE ARM (ci#124): the third queue authority, `gate-suite`; a
// warning that leaves the binding standing; the platform's own squash message.
// =========================================================================

const QM_SUITE_LINES = ["Gate-suite: cinatra-core@2026.06", "Accountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)"];
const QM_GREEN = [
  { name: "source-leak-gate / source-leak-gate", status: "completed", conclusion: "success", completed_at: "2026-06-12T10:00:00Z" },
  { name: "ci / build-test", status: "completed", conclusion: "success", completed_at: "2026-06-12T10:00:00Z" },
];
const QM_REVIEW = { id: 7000124, user: { login: "groganz" }, state: "APPROVED", commit_id: Q_HEAD, submitted_at: "2026-09-09T10:00:00Z" };
const qmApproval = (over = {}) => verifyQueuedApprovedHead({ headAtEnqueue: Q_HEAD, reviews: [], prAuthorLogin: "cinatra-agent-bot",
  permissionByLogin: { groganz: "admin" }, approvalAt: () => ({ ok: true, unreadable: false }), ...over });
// A machine-arm pull request as main() hands it over: no approval, a Gate-suite
// record in the body, a measured change that is not high-risk.
function qmCtx(over = {}) {
  return qBaseCtx({
    membership: resolveQueuedPr({ groupHeadSha: Q_GROUP, parents: [Q_BASE, Q_HEAD], queuePulls: [{ number: 42, head: { sha: Q_HEAD } }] }),
    approvedHeadCheck: qmApproval(), reviews: [], approverLogins: [], reviewedHeadSha: Q_HEAD, changedSetMeasured: true,
    declaredGateArm: gateParsed(), declaredRecord: { errors: [], reviewedBy: false }, suiteFile: SUITE_FILE, checkRuns: QM_GREEN,
    ...over,
  });
}
const qmErrors = (r) => r.findings.filter((f) => f.severity === "error").map((f) => f.code);

test("QUEUE MACHINE ARM: a Gate-suite record that verifies at the enqueued head admits a change that is not high-risk", () => {
  const r = analyzeMergeGroup(qmCtx());
  assert.deepEqual(r.findings, [], JSON.stringify(r.findings));
  assert.deepEqual(r.authority, { name: "gate-suite", ok: true, reason: null });
});

test("QUEUE MACHINE ARM: every condition that does not hold fails closed, each by its own reason", () => {
  assert.equal(analyzeMergeGroup(qmCtx()).authority?.ok, true, "the unchanged context is admitted, so each case below fails by its own change");
  const red = QM_GREEN.map((c, i) => i === 1 ? { ...c, conclusion: "failure" } : c);
  for (const [name, over, why, also] of [
    ["the pull request was not read", { apiBound: false }, /could not be read/, "gate-suite-unverifiable"],
    ["no approval reading", { approvedHeadCheck: undefined }, /not read as absent/],
    ["the approvals could not be read", { approvedHeadCheck: qmApproval({ reviews: null }) }, /not read as absent/],
    ["a Reviewed-by nobody cast", { declaredReviewedBy: parseTrailers(`Assisted-by: none\n${Q_REVIEWED_LINE}`).reviewed }, /declares a Reviewed-by/, "reviewed-by-fabricated"],
    ["a Reviewed-by line outside the record or malformed", { declaredRecord: { errors: [], reviewedBy: true } }, /declares a Reviewed-by/],
    ["the declared record was not read", { declaredRecord: undefined }, /record was not read/],
    ["the declared record's errors were not read", { declaredRecord: { reviewedBy: false } }, /record was not read/],
    ["a malformed record", { declaredRecord: { errors: ["duplicate Gate-suite trailer"], reviewedBy: false } }, /malformed \(duplicate Gate-suite/],
    ["the changed set was not measured", { changedSetMeasured: undefined }, /could not be measured/],
    ["an empty changed set", { changedFiles: [] }, /set is empty/],
    ["an unread changed set", { changedFiles: null }, /set is empty/],
    ["a high-risk change", { changedFiles: ["src/x.ts", ".github/workflows/x.yml"] }, /high-risk/, "high-risk-without-maintainer"],
    ["an unreadable high-risk list", { defaults: { ok: false, reason: "x" } }, /high-risk/, "high-risk-config"],
    ["a required check failed at the enqueued head", { checkRuns: red }, /does not verify at the enqueued head/, "gate-suite-fabricated"],
    ["no check-runs", { checkRuns: null }, /does not verify at the enqueued head/, "gate-suite-unverifiable"],
    ["another suite version", { declaredGateArm: gateParsed("cinatra-core", "2026.05") }, /does not verify at the enqueued head/, "gate-suite-fabricated"],
    ["the verdict is about another head", { reviewedHeadSha: Q_OLD }, /does not verify at the enqueued head/],
  ]) {
    const r = analyzeMergeGroup(qmCtx(over));
    assert.equal(r.authority.ok, false, name);
    const f = r.findings.find((x) => x.code === "queue-approved-head");
    assert.ok(f && f.severity === "error", `${name}: ${JSON.stringify(r.findings)}`);
    assert.match(f.message, why, name);
    if (also) assert.ok(qmErrors(r).includes(also), `${name}: ${JSON.stringify(r.findings)}`);
  }
  // without a declared Gate-suite the finding reads as before
  const none = analyzeMergeGroup(qmCtx({ declaredGateArm: undefined }));
  assert.match(none.findings.find((x) => x.code === "queue-approved-head").message, /no live, qualified approval stands on the queued pull request \(enqueued head 22222222\)$/);
});

test("QUEUE MACHINE ARM: the Gate-suite verdict is the pre-merge arm's own, computed once", () => {
  let calls = 0;
  const verifyGateArm = (parsed, o) => { calls++; assert.equal(o.reviewedHeadSha, Q_HEAD); return { ok: true, reasons: [], warnings: [], notes: [] }; };
  assert.equal(analyzeMergeGroup(qmCtx({ verifyGateArm, checkRuns: [] })).authority?.ok, true);
  assert.equal(calls, 1);
});

test("QUEUE MACHINE ARM: a standing approval stays the authority, and a failed delegation falls back to nothing", () => {
  const review = analyzeMergeGroup(qmCtx({ approvedHeadCheck: qmApproval({ reviews: [QM_REVIEW] }), reviews: [QM_REVIEW], approverLogins: ["groganz"] }));
  assert.deepEqual([review.authority?.name, review.authority?.ok, review.findings.length], ["review", true, 0]);
  for (const over of [{ delegationRequested: true }, { declaredAuthorization: {} }]) {
    const r = analyzeMergeGroup(qmCtx({ ...over, delegation: { ok: false, reasons: ["untrusted"] } }));
    assert.deepEqual([r.authority?.name, r.authority?.ok], ["delegated-v1", false]);
    assert.ok(qmErrors(r).includes("queue-approved-head") && qmErrors(r).includes("merge-authorization-unverifiable"), JSON.stringify(r.findings));
  }
});

test("QUEUE MACHINE ARM: an approval is absent only when it was read and does not count at the enqueued head", () => {
  assert.equal(qmApproval().absent, true, "no review at all");
  const own = { ...QM_REVIEW, user: { login: "cinatra-agent-bot" } };
  const notCounting = () => ({ ok: false, unreadable: false, reason: "given at an older head" });
  for (const [name, absent, over] of [
    ["an approval that counts", false, { reviews: [QM_REVIEW] }],
    ["an approval that does not count at this head", true, { reviews: [QM_REVIEW], approvalAt: notCounting }],
    ["an approval whose standing at this head cannot be read", false, { reviews: [QM_REVIEW], approvalAt: () => ({ ok: false, unreadable: true, reason: "x" }) }],
    ["an approval reading that answers nothing", false, { reviews: [QM_REVIEW], approvalAt: () => null }],
    ["the author's own approval", true, { reviews: [own] }],
    ["an approval without standing", true, { reviews: [QM_REVIEW], permissionByLogin: { groganz: "read" } }],
    ["an approver whose permission could not be read", false, { reviews: [QM_REVIEW], permissionByLogin: {} }],
    ["an approval without a time", false, { reviews: [{ ...QM_REVIEW, submitted_at: null }] }],
    ["one of two approvers' permission could not be read", false, { reviews: [QM_REVIEW, { ...QM_REVIEW, id: 7000125, user: { login: "other" } }], approvalAt: notCounting }],
    ["malformed reviews", false, { reviews: [{ state: 1 }] }],
    ["unreadable reviews", false, { reviews: null }],
    ["an unknown head", false, { headAtEnqueue: null }],
    ["no reader of an approval's standing", false, { approvalAt: null }],
  ]) assert.equal(Boolean(qmApproval(over).absent), absent, name);
});

test("QUEUE MACHINE ARM: an approval that could not be read whole is not an absent approval, and gives no gate-suite authority", () => {
  const notCounting = () => ({ ok: false, unreadable: false, reason: "given at an older head" });
  const other = { ...QM_REVIEW, id: 7000125, user: { login: "other" } };
  const cases = [
    ...["", "unknown", "owner", "Admin", "constructor", null, 4].map((value) => [`the permission reads ${JSON.stringify(value)}`, { reviews: [QM_REVIEW], permissionByLogin: { groganz: value } }]),
    ["the permission is missing", { reviews: [QM_REVIEW], permissionByLogin: {} }],
    ["a second approver's permission is unknown", { reviews: [QM_REVIEW, other], permissionByLogin: { groganz: "admin", other: "unknown" }, approvalAt: notCounting }],
    ["the approval names no commit", { reviews: [{ ...QM_REVIEW, commit_id: null }] }],
    ["the approval ties with a change request", { reviews: [QM_REVIEW, { ...QM_REVIEW, id: 7000126, state: "CHANGES_REQUESTED" }] }],
  ];
  const wrong = [];
  for (const [name, over] of cases) {
    const check = qmApproval(over);
    const { authority } = analyzeMergeGroup(qmCtx({ approvedHeadCheck: check, reviews: over.reviews, permissionByLogin: over.permissionByLogin || { groganz: "admin" } }));
    if (check.absent !== false || authority?.ok !== false) wrong.push(name);
  }
  assert.deepEqual(wrong, []);
  // a permission the gate knows is a reading: the approval was read and does not count
  for (const permission of ["none", "read", "triage"]) assert.equal(qmApproval({ reviews: [QM_REVIEW], permissionByLogin: { groganz: permission } }).absent, true, permission);
  for (const permission of ["write", "maintain", "admin"]) assert.equal(qmApproval({ reviews: [QM_REVIEW], permissionByLogin: { groganz: permission }, approvalAt: notCounting }).absent, true, permission);
});

test("QUEUE BINDING: a warning or a notice leaves the binding standing, an error or an unknown severity blocks it", () => {
  assert.equal(typeof gateExports.blocksQueueBinding, "function", "the gate exports no blocksQueueBinding");
  for (const [severity, blocks] of [["warning", false], ["notice", false], ["error", true], ["Warning", true], ["", true], [undefined, true]]) {
    assert.equal(gateExports.blocksQueueBinding({ severity }), blocks, String(severity));
  }
  assert.equal(gateExports.blocksQueueBinding(null), true);
});

// The message GitHub's queue wrote for a pull request with three commits
// (cinatra#6789, group commit e5deafe1): the body, nine dashes, its co-authors.
const SQ_COAUTHOR = "Co-authored-by: groganz-bot[bot] <293224031+groganz-bot[bot]@users.noreply.github.com>";
const SQ_RECORD = [...QM_SUITE_LINES, "Assisted-by: Claude Code (claude-opus-5-6)", "Assisted-by: Codex (gpt-6.3-astra)"].join("\n");
const SQ_TOP = "fix(security): a change with several commits (#42)\n\nRefs #41\n\n";
const SQ_MESSAGE = `${SQ_TOP}${SQ_RECORD}\n\n---------\n\n${SQ_COAUTHOR}`;
const SQ_REFUSED = {
  "text after the co-authors": `${SQ_MESSAGE}\n\nmore text`,
  "text between the dashes and the co-authors": `${SQ_TOP}${SQ_RECORD}\n\n---------\n\nmore text\n\n${SQ_COAUTHOR}`,
  "text among the co-authors": `${SQ_MESSAGE}\nmore text`,
  "another trailer among the co-authors": `${SQ_MESSAGE}\nSigned-off-by: A <a@example.invalid>`,
  "a record after the dashes": `${SQ_TOP}text\n\n---------\n\n${SQ_COAUTHOR}\nReviewed-by: x`,
  "a second paragraph of co-authors": `${SQ_MESSAGE}\n\n${SQ_COAUTHOR}`,
  "a second dashes paragraph": `${SQ_TOP}${SQ_RECORD}\n\n---------\n\n---------\n\n${SQ_COAUTHOR}`,
  "a second dashes paragraph of another length": `${SQ_TOP}${SQ_RECORD}\n\n---\n\n---------\n\n${SQ_COAUTHOR}`,
  "a second dashes line in the same paragraph": `${SQ_TOP}${SQ_RECORD}\n\n---------\n---------\n\n${SQ_COAUTHOR}`,
  "dashes without the co-authors": `${SQ_TOP}${SQ_RECORD}\n\n---------`,
  "fewer dashes": `${SQ_TOP}${SQ_RECORD}\n\n--------\n\n${SQ_COAUTHOR}`,
  "more dashes": `${SQ_TOP}${SQ_RECORD}\n\n----------\n\n${SQ_COAUTHOR}`,
  "dashes with a space": `${SQ_TOP}${SQ_RECORD}\n\n--------- \n\n${SQ_COAUTHOR}`,
  "no empty line before the dashes": `${SQ_TOP}${SQ_RECORD}\n---------\n\n${SQ_COAUTHOR}`,
  "no empty line after the dashes": `${SQ_TOP}${SQ_RECORD}\n\n---------\n${SQ_COAUTHOR}`,
  "two empty lines after the dashes": `${SQ_TOP}${SQ_RECORD}\n\n---------\n\n\n${SQ_COAUTHOR}`,
  "two empty lines before the dashes": `${SQ_TOP}${SQ_RECORD}\n\n\n---------\n\n${SQ_COAUTHOR}`,
  "prose between the record and the dashes": `${SQ_TOP}${SQ_RECORD}\n\nmore text\n\n---------\n\n${SQ_COAUTHOR}`,
  "co-authors between the record and the dashes": `${SQ_TOP}${SQ_RECORD}\n\n${SQ_COAUTHOR}\n\n---------\n\n${SQ_COAUTHOR}`,
  "nothing above the dashes": `\n---------\n\n${SQ_COAUTHOR}`,
};
const sqId = { sha: Q_GROUP, ...CC_BOT, committerName: "GitHub", committerEmail: "noreply@github.com" };
const sqQueue = (message, over = {}) => analyzeMergeGroup(qmCtx({ declaredGateArm: parseTrailers(`Refs #41\n\n${SQ_RECORD}\n`),
  membership: { status: "resolved", number: 42, headAtEnqueue: Q_HEAD, candidates: [{ number: 42 }], shape: "squash", groupHeadSha: Q_GROUP },
  squashHeadGate: { ok: true }, squashEnqueuedHead: { ok: true }, rangeIdentities: [sqId], messageBySha: { [Q_GROUP]: message }, ...over }));
const sqLanded = (message, over = {}) => analyzePostMerge({ message, changedFiles: ["src/x.ts"], defaults: DEFAULTS_OK, repoSuite: null, apiBound: true,
  treeMatch: true, reviews: [], permissionByLogin: {}, reviewedHeadSha: Q_HEAD, suiteFile: SUITE_FILE, checkRuns: QM_GREEN, rangeIdentities: [sqId], ...over });

test("PLATFORM SQUASH: the queue arm and the post-merge arm read the record above the platform's dashes and co-authors", () => {
  assert.deepEqual(sqQueue(SQ_MESSAGE).findings, []);
  assert.deepEqual(sqLanded(SQ_MESSAGE).findings, []);
  // with several co-authors, and with the newline git ends a message with
  const several = `${SQ_MESSAGE}\nCo-authored-by: Other Person <other@example.invalid>\n`;
  assert.deepEqual(sqQueue(several).findings, []);
  assert.deepEqual(sqLanded(several).findings, []);
  assert.deepEqual(gateExports.parseSquashTrailers(SQ_MESSAGE), parseTrailers(`${SQ_TOP}${SQ_RECORD}\n\n${SQ_COAUTHOR}`), "the record is parsed whole, by the same parser");
});

test("QUEUE MACHINE ARM: the squash commit's own message must carry the judged record", () => {
  const admitted = (message, over) => { const r = sqQueue(message, over); return [r.authority?.name, r.authority?.ok]; };
  const single = `${SQ_TOP}${SQ_RECORD}\n\n${SQ_COAUTHOR}`;
  for (const message of [SQ_MESSAGE, single, `${SQ_TOP}${SQ_RECORD}\n`]) assert.deepEqual(admitted(message), ["gate-suite", true], message);
  const swap = (from, to) => { assert.ok(SQ_MESSAGE.includes(from)); return SQ_MESSAGE.replace(from, to); };
  const wrong = [];
  for (const [name, message, why] of [
    ["a review nobody cast", swap("Assisted-by: Claude", `${Q_REVIEWED_LINE}\nAssisted-by: Claude`), /message declares a Reviewed-by/],
    ["a Reviewed-by outside the record", swap("Refs #41", Q_REVIEWED_LINE), /message declares a Reviewed-by/],
    ["a malformed Reviewed-by", swap("Refs #41", "reviewed-by: someone"), /message declares a Reviewed-by/],
    ["no Gate-suite", swap(`${QM_SUITE_LINES.join("\n")}\n`, ""), /does not carry the record that was judged/],
    ["another suite version", swap("2026.06", "2026.05"), /does not carry the record that was judged/],
    ["another suite", swap("cinatra-core@", "other-core@"), /does not carry the record that was judged/],
    ["another Accountable", swap("(@groganz)", "(@other)"), /does not carry the record that was judged/],
    ["another Accountable name", swap("Accountable: Sandro Groganz", "Accountable: Other Person"), /does not carry the record that was judged/],
    ["a correction the body does not name", swap("Assisted-by: Codex (gpt-6.3-astra)", `Assisted-by: Codex (gpt-6.3-astra)\nCorrection-for: ${Q_OLD}`), /does not carry the record that was judged/],
    ["the second agent missing", swap("\nAssisted-by: Codex (gpt-6.3-astra)", ""), /does not carry the record that was judged/],
    ["no agent where the body names two", swap("Assisted-by: Claude Code (claude-opus-5-6)\nAssisted-by: Codex (gpt-6.3-astra)", "Assisted-by: none"), /does not carry the record that was judged/],
    ["an extra agent", swap("Assisted-by: Codex (gpt-6.3-astra)", "Assisted-by: Codex (gpt-6.3-astra)\nAssisted-by: Claude Code (claude-sonnet-5-6)"), /does not carry the record that was judged/],
    ["another model id", swap("gpt-6.3-astra", "gpt-6.2-astra"), /does not carry the record that was judged/],
    ["another agent name", swap("Assisted-by: Codex", "Assisted-by: Coder"), /does not carry the record that was judged/],
    ["a duplicated agent", swap("Assisted-by: Codex (gpt-6.3-astra)", "Assisted-by: Codex (gpt-6.3-astra)\nAssisted-by: Codex (gpt-6.3-astra)"), /does not carry the record that was judged|record is malformed/],
    ["a line with a key the parser does not know", swap("Assisted-by: Codex", "Ticket: 7\nAssisted-by: Codex"), /does not carry the record that was judged/],
    ["a delegation trailer", swap("Refs #41", "Merge-authorization: delegated-v1 x"), /message declares a delegation/],
    ["a delegation pointer", swap("Refs #41", "Merge authorization: x"), /message declares a delegation/],
    ["a malformed record", swap("Accountable:", "Gate-suite: cinatra-core@2026.06\nAccountable:"), /record is malformed/],
    ["text after the platform's co-authors", `${SQ_MESSAGE}\n\nmore text`, /record is malformed|does not carry the record/],
    ["an empty message", "\n", /message could not be read/],
    ["an unread message", undefined, /message could not be read/],
  ]) {
    const r = sqQueue(message);
    const f = r.findings.find((x) => x.code === "queue-approved-head" && x.severity === "error");
    if (r.authority?.ok !== false || !f || !why.test(f.message)) wrong.push(name);
  }
  if (admitted(SQ_MESSAGE, { messageBySha: undefined })[1] !== false) wrong.push("no messages read");
  assert.deepEqual(wrong, []);
  // the order of the record's lines and the text around it do not matter
  assert.deepEqual(admitted(swap("Assisted-by: Claude Code (claude-opus-5-6)\nAssisted-by: Codex (gpt-6.3-astra)", "Assisted-by: Codex (gpt-6.3-astra)\nAssisted-by: Claude Code (claude-opus-5-6)")), ["gate-suite", true]);
  assert.deepEqual(admitted(swap("Refs #41", "Other text.\n\n    Merge authorization: an indented example")), ["gate-suite", true]);
  // the approval keeps its authority whatever the message says; a merge-shaped group lands no message made from the body
  assert.deepEqual(admitted(single, { approvedHeadCheck: qmApproval({ reviews: [QM_REVIEW] }), messageBySha: {} }), ["review", true]);
  assert.equal(analyzeMergeGroup(qmCtx()).authority?.ok, true);
});

test("QUEUE MACHINE ARM: the platform's real group commits carry their pull request body's record whole", () => {
  // The bodies the queue read and the messages it wrote on 2026-12-24: cinatra#6789 with three
  // commits (group commit e5deafe1) and cinatra#6736 with one (group commit 398f4a42).
  const top = "Gate-suite: cinatra-core@2026.12.2\nAccountable: Sandro Groganz <sandro@cinatra.ai> (@groganz)\nAssisted-by: Claude Code (claude-opus-5-6)";
  const several = `Refs #6784\n\nRefs #6784\n\n${top}\nAssisted-by: Codex (gpt-6.3-astra)\n`;
  const one = `Refs #5576\n\nRefs #5576\n\n${top}\n`;
  const suiteFile = { ok: true, value: { ...SUITE_FILE.value, version: "2026.12.2" } };
  for (const [name, body, message] of [
    ["several commits", several, `fix(security): no host service hands the instance's MCP client to a connector (#6789)\n\n${several}\n---------\n\n${SQ_COAUTHOR}`],
    ["one commit", one, `docs(agents): how an agent step declares a review, a choice or a form (#6736)\n\n${one}\n${SQ_COAUTHOR}`],
  ]) {
    const declared = parseTrailers(body);
    assert.deepEqual(declared.errors, [], name);
    const queue = (landed) => sqQueue(landed, { suiteFile, declaredGateArm: declared });
    const r = queue(message);
    assert.deepEqual([r.authority, r.findings], [{ name: "gate-suite", ok: true, reason: null }, []], name);
    assert.deepEqual(sqLanded(message, { suiteFile }).findings, [], `${name}: post-merge`);
    assert.equal(queue(message.replace("Claude Code (claude-opus-5-6)", "Claude Code (claude-opus-5-5)")).authority?.ok, false, `${name}: another agent`);
  }
});

test("PLATFORM SQUASH: every other shape reads as before, on both arms", () => {
  assert.deepEqual([sqQueue(SQ_MESSAGE).findings, sqLanded(SQ_MESSAGE).findings], [[], []], "the exact form is read, so each case below fails by its own change");
  for (const [name, message] of Object.entries(SQ_REFUSED)) {
    assert.deepEqual(gateExports.parseSquashTrailers(message), parseTrailers(message), name);
    assert.ok(parseTrailers(message).errors.length > 0, `${name}: the shape is one parseTrailers refuses`);
    assert.ok(sqLanded(message).findings.some((f) => f.code === "no-record" && f.severity === "error"), `${name}: post-merge`);
    // the queue arm judges the commit's named agent; a shape whose agent parseTrailers still reads is not its finding
    const named = parseTrailers(message).assisted.some((a) => !a.isNone);
    assert.equal(qmErrors(sqQueue(message)).includes("agent-commit-no-assisted"), !named, `${name}: queue`);
  }
  const crlf = SQ_MESSAGE.replace(/\n/g, "\r\n");
  assert.deepEqual(gateExports.parseSquashTrailers(crlf), parseTrailers(crlf), "other line endings read as before");
});

test("PLATFORM SQUASH: the record above the dashes is still judged in full", () => {
  const swap = (from, to) => { assert.ok(SQ_MESSAGE.includes(from)); return SQ_MESSAGE.replace(from, to); };
  for (const [name, message, code] of [
    ["a review nobody cast", swap("Assisted-by: Claude", `${Q_REVIEWED_LINE}\nAssisted-by: Claude`), "reviewed-by-fabricated"],
    ["another suite version", swap("2026.06", "2026.05"), "gate-suite-fabricated"],
    ["another accountable", swap("(@groganz)", "(@other)"), "gate-suite-fabricated"],
    ["prose in the record", swap("Gate-suite:", "some prose\nGate-suite:"), "no-record"],
    ["no agent named", swap("Assisted-by: Claude Code (claude-opus-5-6)\nAssisted-by: Codex (gpt-6.3-astra)", "Assisted-by: none"), "agent-commit-no-assisted"],
  ]) assert.ok(sqLanded(message).findings.some((f) => f.code === code && f.severity === "error"), name);
  const none = sqQueue(swap("Assisted-by: Claude Code (claude-opus-5-6)\nAssisted-by: Codex (gpt-6.3-astra)", "Assisted-by: none"));
  assert.ok(qmErrors(none).includes("agent-commit-no-assisted"));
});

test("PLATFORM SQUASH: no other commit is read past the dashes", () => {
  const base = { changedFiles: ["src/x.ts"], defaults: DEFAULTS_OK, repoSuite: null, rangeIdentities: [sqId], messageBySha: { [Q_GROUP]: SQ_MESSAGE } };
  assert.ok(analyzePreMerge(base).findings.some((f) => f.code === "agent-commit-no-assisted"), "the pre-merge arm is unchanged");
  const merge = resolveQueuedPr({ groupHeadSha: Q_GROUP, parents: [Q_BASE, Q_HEAD], queuePulls: [{ number: 42, head: { sha: Q_HEAD } }] });
  assert.ok(qmErrors(sqQueue(SQ_MESSAGE, { membership: merge })).includes("agent-commit-no-assisted"), "a merge-shaped group");
  assert.ok(qmErrors(sqQueue(SQ_MESSAGE, { rangeIdentities: [{ ...sqId, sha: Q_OLD }], messageBySha: { [Q_OLD]: SQ_MESSAGE } })).includes("agent-commit-no-assisted"), "a commit that is not the group head");
  const commits = [Q_OLD, Q_HEAD].map((sha) => ({ ...sqId, sha, message: SQ_MESSAGE, changedFiles: ["src/x.ts"] }));
  assert.ok(sqLanded(SQ_MESSAGE, { landedRange: { shape: "rebase", base: Q_BASE, head: Q_HEAD, commits } }).findings.some((f) => f.code === "no-record"), "a rebase landing's own commits");
});

const sampleUrl = "https://github.com/sample/project/pull/42#issuecomment-1234567890";
const sampleDigest = "sha256:" + "a".repeat(64);
const sampleRecord = `Merge-authorization: delegated-v1 ${sampleUrl} ${sampleDigest}\nAssisted-by: Sample Tool (model)`;
const wrappedRecord = sampleRecord.replace(" https", "\nhttps").replace(" sha256", "\nsha256");
function withCopy(copy = sampleRecord, paragraph = wrappedRecord, fence = "```") {
  return `Change\n\n${fence}\n${copy}\n${fence}\n\n${paragraph}`;
}

test("a queue wrap needs a complete adjacent copy and preserves the parsed record", () => {
  const author = "Co-authored-by: Sample User <sample@example.invalid>";
  assert.deepEqual(parseTrailers(sampleRecord).errors, []);
  for (const tail of ["", "\n\n" + author, "\n\n---------\n\n" + author + "\n" + author + "\n"]) {
    const read = gateExports.parseSquashTrailers;
    assert.ok(read(wrappedRecord + tail).errors.length);
    for (const paragraph of [wrappedRecord, sampleRecord]) {
      assert.deepEqual(read(withCopy(sampleRecord, paragraph) + tail), read(sampleRecord + tail));
    }
  }
  assert.match(parseTrailers(withCopy().replaceAll("\n", "\r\n")).errors.join(), /non-LF/);
  const bad = sampleRecord.replace("delegated-v1", "delegated-v2");
  assert.deepEqual(parseTrailers(withCopy(bad, bad)), parseTrailers(bad));
});

test("a different record in either position is an error even with a valid last paragraph", () => {
  for (const changed of ["Other Tool", "Sample Other Tool", "Tool", "Tool Sample", "Sample  Tool", "Sample\tTool"]) {
    const different = sampleRecord.replace("Sample Tool", changed);
    for (const message of [withCopy(different, sampleRecord), withCopy(sampleRecord, different)]) {
      assert.match(parseTrailers(message).errors.join(), /fenced record differs/);
    }
  }
  const extra = "Reviewed-by: Sample User <sample@example.invalid> (@sample, tier=maintainer)\n";
  const parsed = parseTrailers(withCopy(extra + sampleRecord, sampleRecord));
  assert.match(parsed.errors.join(), /fenced record differs/);
  assert.deepEqual(parsed.reviewed, []);
});

test("only the nearest exact fence with one empty separator can supply line breaks", () => {
  for (const message of [
    withCopy(sampleRecord, wrappedRecord, "~~~"), withCopy().replace("```", "```text"),
    withCopy().replace("```\n\n", "``` \n\n"), withCopy().replace("```\n\n", "```\n\n\n"),
    withCopy().replace("```\n\n", "```\n\nMore text\n\n"), withCopy(sampleRecord, ""),
    withCopy("example"), withCopy(sampleRecord, withCopy("example")),
  ]) assert.ok(parseTrailers(message).errors.length);
  assert.deepEqual(parseTrailers(withCopy("example", sampleRecord)), parseTrailers(sampleRecord));
  assert.deepEqual(parseTrailers(withCopy("Assisted-by: none", withCopy())), parseTrailers(sampleRecord));
});

test("the landed record still needs the exact delegated receipt", () => {
  const ctx = { message: withCopy(), changedFiles: [".github/workflows/check.yml"], defaults: DEFAULTS_OK,
    apiBound: true, reviews: [], treeMatch: true, delegation: { ok: true, reference: parseTrailers(sampleRecord).authorization } };
  assert.deepEqual(analyzePostMerge(ctx).findings, []);
  assert.ok(analyzePostMerge({ ...ctx, delegation: undefined }).findings.some(f => f.code === "merge-authorization-unverifiable"));
  assert.ok(analyzePostMerge({ ...ctx, message: wrappedRecord }).findings.some(f => f.code === "no-record"));
});

test("the queue and landing judge the same fenced Gate-suite record", () => {
  const record = "Note: " + "x".repeat(66) + " checked\n" + SQ_RECORD;
  const message = withCopy(record, record.replace(" checked", "\nchecked")) + "\n\n---------\n\nCo-authored-by: Sample";
  for (const check of [sqQueue, sqLanded]) {
    const context = { declaredGateArm: parseTrailers(record) };
    assert.deepEqual(check(message, context).findings, []);
    assert.ok(check(message.replace("Gate-suite: ", "Gate-suite: other-"), context).findings.some(f => f.severity === "error"));
  }
});

test("a later correction must agree with its copy before it can govern", () => {
  const targetSha = "1".repeat(40);
  const correction = "Correction-for: " + targetSha + "\n" + sampleRecord;
  const message = withCopy(correction, correction.replace(sampleRecord, wrappedRecord)) + "\n\n---------\n\nCo-authored-by: Sample";
  const select = text => gateExports.selectGoverningCorrection({ targetSha, candidates: [{ sha: "2".repeat(40), message: text }] });
  assert.deepEqual(select(message).governing?.parsed, parseTrailers(correction));
  assert.equal(select(message.replace("Sample Tool", "Other Tool")).governing, null);
});

test("a conflicting copy cannot cover an earlier branch commit", () => {
  const target = "3".repeat(40), later = "4".repeat(40);
  const copy = "Correction-for: " + target + "\n" + sampleRecord;
  const cover = gateExports.inBranchCorrectionCover({
    rangeIdentities: [{ sha: later }, { sha: target }],
    messageBySha: { [later]: withCopy(copy, sampleRecord) },
  });
  assert.equal(cover.has(target), false);
});

for (const trailer of [
  "Reviewed-by: Sample <sample@example.invalid> (@sample, tier=maintainer)",
  "Gate-suite: other@2026.01",
  "Assisted-by: none",
]) {
  const note = "Note: " + "checked ".repeat(7).trim();
  const message = withCopy(`${note} ${trailer}\n${SQ_RECORD}`, `${note}\n${trailer}\n${SQ_RECORD}`);
  for (const [stage, check] of [
    ["pre-merge", text => {
      const parsed = parseTrailers(text);
      return analyzePreMerge(qmCtx({ fencedRecordErrors: parsed.errors, declaredReviewedBy: parsed.reviewed, declaredGateArm: parsed }));
    }],
    ["queue", sqQueue],
    ["post-merge", sqLanded],
  ]) {
    test(`${stage} refuses a fenced line hiding ${trailer.split(":")[0]}`, () => {
      const { findings } = check(message);
      assert.ok(findings.some(f => f.severity === "error" && /fenced record differs/.test(f.message)));
      if (stage === "pre-merge" && trailer.startsWith("Reviewed-by:")) {
        assert.ok(findings.some(f => f.code === "reviewed-by-fabricated"));
      }
    });
  }
}

test("only lines longer than 72 characters can break, preserving every original boundary", () => {
  const note = "Note: " + "x".repeat(64) + " y";
  const record = note + "\nAssisted-by: none";
  const split = record.replace(" y", "\ny");
  assert.match(parseTrailers(withCopy(record, split)).errors.join(), /fenced record differs/);
  assert.match(parseTrailers(withCopy(split, record)).errors.join(), /fenced record differs/);
  for (const paragraph of [sampleRecord.replace(" sha256", "\nsha256"), wrappedRecord]) {
    assert.deepEqual(parseTrailers(withCopy(sampleRecord, paragraph)), parseTrailers(sampleRecord));
  }
});

test("a continuation cannot introduce another key even inside a valid display field", () => {
  const note = "Note: " + "x".repeat(65);
  for (const key of ["rEvIeWeD-bY :", "Merge authorization:", "Standing authority:", "Signed-off-by:", "X.Ref:"]) {
    const block = `${note} ${key} value\nAssisted-by: none`;
    const paragraph = `${note}\n${key} value\nAssisted-by: none`;
    assert.match(parseTrailers(withCopy(block, paragraph)).errors.join(), /fenced record differs/);
  }
  const record = "Assisted-by: " + "x".repeat(50) + " Gate-suite: a";
  assert.deepEqual(parseTrailers(record).errors, []);
  assert.match(parseTrailers(withCopy(record, record.replace(" Gate", "\nGate"))).errors.join(), /fenced record differs/);
});

test("a language fence above the paragraph cannot borrow an earlier bare fence", () => {
  const message = withCopy("Assisted-by: none", withCopy("Assisted-by: none", sampleRecord).replace("```", "```text"));
  assert.deepEqual(parseTrailers(message), parseTrailers(sampleRecord));
});
