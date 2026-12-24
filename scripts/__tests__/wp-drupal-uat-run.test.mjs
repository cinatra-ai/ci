// The composite action wp-drupal-uat-run: which steps run for which inputs, and
// how start-connector-sites.sh calls Docker (a stand-in on PATH records it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { load } from "../lib/vendor/js-yaml/js-yaml.mjs";

const ACTION_DIR = fileURLToPath(new URL("../../.github/actions/wp-drupal-uat-run", import.meta.url));
const SCRIPT = path.join(ACTION_DIR, "start-connector-sites.sh");
const action = load(readFileSync(path.join(ACTION_DIR, "action.yml"), "utf8"));

/** The `run` texts of the steps that run when the caller passes `given`. */
function runsFor(given) {
  const inputs = Object.fromEntries(
    Object.entries(action.inputs).map(([name, spec]) => [name, given[name] ?? spec.default]),
  );
  const applies = (condition) =>
    runInNewContext(condition.replace(/inputs\.([a-z-]+)/g, 'inputs["$1"]'), { inputs });
  return action.runs.steps
    .filter((step) => step.if === undefined || applies(step.if))
    .map((step) => step.run ?? "");
}
const has = (runs, text) => runs.some((run) => run.includes(text));

const CORE_START = "docker compose --profile wordpress --profile drupal up -d";
const CORE_SUITE = "corepack pnpm test:e2e:wp-drupal";

test("wp-drupal-uat-run: a caller that passes only deploy-key gets core's profiles and the package script", () => {
  for (const given of [{}, { "deploy-key": "" }]) {
    const runs = runsFor(given);
    assert.ok(has(runs, CORE_START));
    assert.equal(runs.at(-1), CORE_SUITE);
    assert.ok(!has(runs, "start-connector-sites.sh"));
    assert.ok(!has(runs, "playwright test -c"));
    assert.ok(!has(runs, "sites-from must be"));
  }
});

test("wp-drupal-uat-run: sites-from connectors replaces the start and nothing else", () => {
  const runs = runsFor({ "sites-from": "connectors" });
  const start = runs.findIndex((run) => run.includes("start-connector-sites.sh"));
  const clones = runs.findIndex((run) => run.includes("setup:dev --pinned"));
  assert.ok(clones >= 0 && start > clones, "the clones exist before the sites start");
  assert.ok(!has(runs, CORE_START));
  assert.equal(runs.at(-1), CORE_SUITE);
});

test("wp-drupal-uat-run: suite-config calls the suite by its config file", () => {
  const runs = runsFor({ "suite-config": "tests/x.config.ts" });
  assert.equal(runs.at(-1), 'corepack pnpm exec playwright test -c "$SUITE_CONFIG"');
  assert.ok(!has(runs, CORE_SUITE));
  assert.equal(action.runs.steps.at(-1).env.SUITE_CONFIG, "${{ inputs.suite-config }}");
});

test("wp-drupal-uat-run: an unknown sites-from is refused before anything else", () => {
  for (const value of ["", "connector"]) {
    assert.match(runsFor({ "sites-from": value }).find(Boolean), /sites-from must be[\s\S]*exit 1/);
  }
});

const WP = "extensions/cinatra-ai/wordpress-mcp-connector/cinatra/dev/services";
const DRUPAL = "extensions/cinatra-ai/drupal-mcp-connector/cinatra/dev/services";
/** The same path in a connector whose pinned commit is older than the move. */
const older = (file) => file.replace("/cinatra/dev/services", "/dev-services");
/** The two compose files with these sources for the mount of the plugin and of the module. */
const composeFiles = (plugin, module) => ({
  [`${WP}/compose.yml`]: `# WordPress\nname: wp-site\nvolumes:\n  - ${plugin}:/plugins/cinatra\n`,
  [`${DRUPAL}/compose.yml`]: `name: "drupal-site" # quoted\nvolumes:\n  - ${module}:/modules/cinatra\n`,
});
const FILES = {
  ...composeFiles("${WORDPRESS_DEV_PLUGIN_DIR:-./wordpress-plugin}", "${DRUPAL_DEV_MODULE_DIR:-./drupal-module}"),
  "dev/wordpress-plugin/cinatra.php": "",
  "dev/drupal-module/cinatra/cinatra.module": "",
};
const WRITTEN_OUT = { ...FILES, ...composeFiles("./wordpress-plugin", "./drupal-module") };

// Like a real site, it has the plugin or module only when the folder that the
// compose file mounts holds it.
const DOCKER = `#!/usr/bin/env bash
echo "$PWD|$*|$WORDPRESS_DEV_PLUGIN_DIR|$DRUPAL_DEV_MODULE_DIR" >> "$CALLS"
mounts() { eval "source=$(sed -nE 's|^  - (.*):/.*|\\1|p' compose.yml)"; [ -f "$source/$1" ]; }
case "$*" in
  *"$FAIL_ON"*) exit 1 ;;
  *is-active*) mounts cinatra.php ;;
  *pm:list*) if mounts cinatra.module; then echo "$MODULES"; fi ;;
esac
`;

/** Run the script in a checkout with `files` and `links`; Docker fails for a call that contains `failOn`. */
function start({ files = FILES, links = {}, failOn = "no such call", modules = "node\ncinatra" } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "uat-sites-")));
  try {
    for (const [file, text] of Object.entries({ ...files, "bin/docker": DOCKER })) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), text);
    }
    for (const [link, target] of Object.entries(links)) {
      mkdirSync(path.dirname(path.join(root, link)), { recursive: true });
      symlinkSync(target, path.join(root, link));
    }
    chmodSync(path.join(root, "bin/docker"), 0o755);
    const calls = path.join(root, "calls");
    const { status, stdout, stderr } = spawnSync("bash", [SCRIPT], {
      cwd: root,
      encoding: "utf8",
      env: {
        PATH: `${path.join(root, "bin")}:${process.env.PATH}`,
        CALLS: calls,
        FAIL_ON: failOn,
        MODULES: modules,
        COMPOSE_PROJECT_NAME: "of-the-caller",
      },
    });
    const lines = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
    return {
      status,
      out: stdout + stderr,
      calls: lines.map((line) => {
        const [cwd, args, plugin, module] = line.replaceAll(root, "ROOT").split("|");
        return { cwd, args, plugin, module };
      }),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("start-connector-sites: core's services, then each site under its file's own name with its clone", () => {
  const { status, out, calls } = start();
  assert.equal(status, 0, out);
  const wordpress = `compose -p wp-site -f ROOT/${WP}/compose.yml`;
  const drupal = `compose -p drupal-site -f ROOT/${DRUPAL}/compose.yml`;
  assert.deepEqual(
    calls.map(({ cwd, args }) => [cwd, args]),
    [
      ["ROOT", "compose --profile wayflow up -d"],
      [`ROOT/${WP}`, `${wordpress} up -d --wait --wait-timeout 600`],
      [`ROOT/${DRUPAL}`, `${drupal} up -d --wait --wait-timeout 600`],
      [`ROOT/${WP}`, `${wordpress} exec -T wordpress wp plugin is-active cinatra --allow-root`],
      [`ROOT/${DRUPAL}`, `${drupal} exec -T drupal drush --root=/drupal/web pm:list --status=enabled --field=name`],
    ],
  );
  assert.equal(calls[1].plugin, `ROOT/${WP}/wordpress-plugin`);
  assert.equal(calls[2].module, `ROOT/${DRUPAL}/drupal-module`);
});

test("start-connector-sites: a mount that is written out holds the clone too, in the new and in the old folder", () => {
  for (const place of [(file) => file, older]) {
    const files = Object.fromEntries(Object.entries(WRITTEN_OUT).map(([file, text]) => [place(file), text]));
    const { status, out } = start({ files });
    assert.equal(status, 0, out);
  }
});

test("start-connector-sites: a folder left over at the mount is replaced by the clone", () => {
  const left = { [`${WP}/wordpress-plugin/cinatra.php/a-folder`]: "", [`${DRUPAL}/drupal-module/cinatra.module/a-folder`]: "" };
  const { status, out } = start({ files: { ...WRITTEN_OUT, ...left } });
  assert.equal(status, 0, out);
});

test("start-connector-sites: nothing starts when a compose file, its name or a clone is missing", () => {
  for (const missing of Object.keys(FILES)) {
    const files = { ...FILES };
    delete files[missing];
    const { status, out, calls } = start({ files });
    assert.equal(status, 1, missing);
    assert.match(out, /^::error::/m);
    assert.deepEqual(calls, [], missing);
  }
  const { status, out, calls } = start({ files: { ...FILES, [`${DRUPAL}/compose.yml`]: "services: {}\n" } });
  assert.equal(status, 1);
  assert.match(out, /drupal-mcp-connector has no top-level name/);
  assert.deepEqual(calls, []);
});

const COMPOSE_FILES = [`${WP}/compose.yml`, `${DRUPAL}/compose.yml`];
/** The compose files that the sites were started from. */
const startedFrom = (calls) => calls.map(({ args }) => args.match(/ -f ROOT\/(\S+) up /)?.[1]).filter(Boolean);

test("start-connector-sites: a connector with the old folder only starts from it", () => {
  const files = Object.fromEntries(Object.entries(FILES).map(([file, text]) => [older(file), text]));
  const { status, out, calls } = start({ files });
  assert.equal(status, 0, out);
  assert.deepEqual(startedFrom(calls), COMPOSE_FILES.map(older));
  assert.equal(calls[1].cwd, `ROOT/${older(WP)}`);
});

test("start-connector-sites: with both folders the new one is taken", () => {
  const files = { ...FILES };
  for (const file of COMPOSE_FILES) files[older(file)] = "name: old-site\nservices: {}\n";
  const { status, out, calls } = start({ files });
  assert.equal(status, 0, out);
  assert.deepEqual(startedFrom(calls), COMPOSE_FILES);
  assert.ok(!calls.some(({ args }) => args.includes("old-site")));
});

test("start-connector-sites: a broken file in the new folder is refused, never replaced by the old one", () => {
  for (const file of COMPOSE_FILES) {
    const connector = file.split("/")[2];
    const files = { ...FILES, [older(file)]: FILES[file] };
    delete files[file];
    for (const [broken, message] of [
      [{ files: { ...files, [file]: "" } }, `The compose file of ${connector} has no top-level name.`],
      [{ files: { ...files, [`${file}/a-folder`]: "" } }, `The compose file of ${connector} is not a regular file.`],
      [{ files, links: { [file]: "nowhere.yml" } }, `The compose file of ${connector} is not a regular file.`],
    ]) {
      const { status, out, calls } = start(broken);
      assert.equal(status, 1, out);
      assert.ok(out.includes(message), out);
      assert.deepEqual(calls, []);
    }
  }
});

test("start-connector-sites: with neither folder the refusal names both", () => {
  for (const file of COMPOSE_FILES) {
    const files = { ...FILES };
    delete files[file];
    const { status, out, calls } = start({ files });
    assert.equal(status, 1);
    assert.match(out, /has neither cinatra\/dev\/services\/compose\.yml nor dev-services\/compose\.yml/);
    assert.deepEqual(calls, []);
  }
});

test("start-connector-sites: a failed start fails the run and shows that site's containers and logs", () => {
  for (const [connector, project] of [
    ["wordpress-mcp-connector", "wp-site"],
    ["drupal-mcp-connector", "drupal-site"],
  ]) {
    const { status, out, calls } = start({ failOn: `-p ${project} ` });
    assert.equal(status, 1);
    assert.ok(out.includes(`::error::The site of ${connector} did not start or did not become healthy.`), out);
    const [containers, logs] = calls.slice(-2).map(({ args }) => args);
    assert.ok(containers.startsWith(`compose -p ${project} `) && containers.endsWith(" ps -a"));
    assert.ok(logs.startsWith(`compose -p ${project} `) && logs.endsWith(" logs --no-color --tail=100"));
  }
});

test("start-connector-sites: a site without the plugin or module fails the run", () => {
  const wordpress = start({ failOn: "plugin is-active" });
  assert.equal(wordpress.status, 1);
  assert.match(wordpress.out, /wordpress-mcp-connector runs without the cinatra plugin/);
  for (const broken of [{ modules: "node\ncinatra_other" }, { failOn: "pm:list" }]) {
    const drupal = start(broken);
    assert.equal(drupal.status, 1);
    assert.match(drupal.out, /drupal-mcp-connector runs without the cinatra module/);
  }
});
