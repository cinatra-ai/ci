// The composite action wp-drupal-uat-run: which steps run for which inputs, and
// how start-connector-sites.sh calls Docker (a stand-in on PATH records it).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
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
/** From one of these two folders to the root of the checkout. */
const UP = "../../../../../../";
/** The same path in a connector whose pinned commit is older than the move. */
const older = (file) => file.replace("/cinatra/dev/services", "/dev-services");
const service = (mount) => `services:\n  site:\n    image: "example:1"\n    volumes:\n      - "${mount}"\n`;
/** The two compose files with these sources for the mount of the plugin and of the module. */
const composeFiles = (plugin, module) => ({
  [`${WP}/compose.yml`]: `# WordPress\nname: wp-site\n${service(`${plugin}:/plugins/cinatra`)}`,
  [`${DRUPAL}/compose.yml`]: `name: "drupal-site" # quoted\n${service(`${module}:/modules/cinatra`)}`,
});
const FILES = {
  ...composeFiles("${WORDPRESS_DEV_PLUGIN_DIR:-./wordpress-plugin}", "${DRUPAL_DEV_MODULE_DIR:-./drupal-module}"),
  "dev/wordpress-plugin/cinatra.php": "the plugin",
  "dev/drupal-module/cinatra/cinatra.module": "the module",
};
const WRITTEN_OUT = { ...FILES, ...composeFiles("./wordpress-plugin", "./drupal-module") };

// Like a real site, it has the plugin or module only when the folder that the
// compose file mounts holds it.
const DOCKER = `#!/usr/bin/env bash
echo "$PWD|$*|$WORDPRESS_DEV_PLUGIN_DIR|$DRUPAL_DEV_MODULE_DIR" >> "$CALLS"
mounts() { eval "source=$(sed -nE 's|^ +- "(.*):/.*|\\1|p' compose.yml)"; [ -f "$source/$1" ]; }
case "$*" in
  *"$FAIL_ON"*) exit 1 ;;
  *is-active*) mounts cinatra.php ;;
  *pm:list*) if mounts cinatra.module; then echo "$MODULES"; fi ;;
esac
`;

/** Everything in a folder, a link not followed: its path, and its kind, identity and content. */
function tree(root) {
  return new Map(
    readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => {
      const full = path.join(entry.parentPath, entry.name);
      const content = entry.isSymbolicLink() ? readlinkSync(full) : entry.isFile() ? readFileSync(full, "utf8") : "a folder";
      return [path.relative(root, full), `${lstatSync(full).ino} ${content}`];
    }),
  );
}

/**
 * Run the script in a checkout with `files` and `links`; Docker fails for a call
 * that contains `failOn`. No run may delete or change anything that stood in the
 * checkout; `added` is what it wrote. `after` gets the checkout's folder before it
 * is removed, and a function that runs the script there again.
 */
function start({ files = FILES, links = {}, failOn = "no such call", modules = "node\ncinatra", after } = {}) {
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
    const run = () =>
      spawnSync("bash", [SCRIPT], {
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
    const before = tree(root);
    const { status, stdout, stderr } = run();
    const now = tree(root);
    for (const [file, was] of before) assert.equal(now.get(file), was, `${file} is as it was`);
    const added = [...now.keys()].filter((file) => !before.has(file) && file !== "calls");
    after?.(root, run);
    const lines = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
    return {
      status,
      added,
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
      [`ROOT/${WP}`, `${wordpress} up -d --force-recreate --wait --wait-timeout 600`],
      [`ROOT/${DRUPAL}`, `${drupal} up -d --force-recreate --wait --wait-timeout 600`],
      [`ROOT/${WP}`, `${wordpress} exec -T wordpress wp plugin is-active cinatra --allow-root`],
      [`ROOT/${DRUPAL}`, `${drupal} exec -T drupal drush --root=/drupal/web pm:list --status=enabled --field=name`],
    ],
  );
  assert.equal(calls[1].plugin, `ROOT/${WP}/wordpress-plugin`);
  assert.equal(calls[2].module, `ROOT/${DRUPAL}/drupal-module`);
});

/** `after` for start(): each mounted folder is a real one with a copy of its clone, and the clone is intact. */
const copiesStand = (place = (file) => file) => (root) => {
  for (const [folder, clone, file, text] of [
    [`${WP}/wordpress-plugin`, "dev/wordpress-plugin", "cinatra.php", "the plugin"],
    [`${DRUPAL}/drupal-module`, "dev/drupal-module/cinatra", "cinatra.module", "the module"],
  ]) {
    const mounted = path.join(root, place(folder));
    assert.ok(lstatSync(mounted).isDirectory(), `${mounted} is a real folder`);
    assert.deepEqual(readdirSync(mounted), [file]);
    assert.equal(readFileSync(path.join(mounted, file), "utf8"), text);
    assert.equal(readFileSync(path.join(root, clone, file), "utf8"), text);
  }
};

test("start-connector-sites: a mount that is written out holds the clone too, in the new and in the old folder", () => {
  for (const place of [(file) => file, older]) {
    const files = Object.fromEntries(Object.entries(WRITTEN_OUT).map(([file, text]) => [place(file), text]));
    const { status, out } = start({ files, after: copiesStand(place) });
    assert.equal(status, 0, out);
  }
});

test("start-connector-sites: a mounted folder that already exists in any form is refused", () => {
  for (const mounted of [`${WP}/wordpress-plugin`, `${DRUPAL}/drupal-module`]) {
    for (const place of [(file) => file, older]) {
      const target = place(mounted);
      const base = Object.fromEntries(Object.entries(WRITTEN_OUT).map(([file, text]) => [place(file), text]));
      for (const { files = {}, links } of [
        { files: { [`${target}/left/sentinel`]: "keep" } },
        { files: { [target]: "a file" } },
        { files: { "elsewhere/sentinel": "keep" }, links: { [target]: path.relative(path.dirname(target), "elsewhere") } },
        { links: { [target]: "nowhere" } },
      ]) {
        const { status, out, calls, added } = start({ files: { ...base, ...files }, links });
        assert.equal(status, 1, out);
        assert.ok(out.includes(`::error::${target} already exists.`), out);
        assert.deepEqual({ calls, added }, { calls: [], added: [] });
      }
    }
  }
});

test("start-connector-sites: a second run in the same checkout is refused and changes nothing", () => {
  const { status, out, calls } = start({
    files: WRITTEN_OUT,
    after: (root, run) => {
      const first = tree(root);
      const again = run();
      assert.equal(again.status, 1);
      assert.match(again.stdout, /wordpress-plugin already exists/);
      assert.deepEqual(tree(root), first);
    },
  });
  assert.equal(status, 0, out);
  assert.equal(calls.length, 5);
});

test("start-connector-sites: a site folder reached through a link is refused", () => {
  for (const services of [WP, DRUPAL]) {
    const connector = path.dirname(path.dirname(path.dirname(services)));
    for (const [link, below, layout] of [
      [services, "", services],
      [path.dirname(services), "services/", services],
      [connector, "cinatra/dev/services/", services],
      [older(services), "", older(services)],
      [connector, "dev-services/", older(services)],
    ]) {
      const behind = `elsewhere/${below}`;
      const files = {
        ...Object.fromEntries(Object.entries(WRITTEN_OUT).filter(([file]) => !file.startsWith(`${services}/`))),
        [`${behind}compose.yml`]: WRITTEN_OUT[`${services}/compose.yml`],
      };
      const links = { [link]: path.relative(path.dirname(link), "elsewhere") };
      const { status, out, calls, added } = start({ files, links });
      assert.equal(status, 1, out);
      assert.ok(out.includes(`::error::${layout} is reached through a link`), out);
      assert.deepEqual({ calls, added }, { calls: [], added: [] });
    }
  }
});

test("start-connector-sites: a folder that appears with the first copy is never taken for the second site", () => {
  // Drupal's new folder leads into the WordPress mount, where nothing stands yet, so
  // the old folder is taken. The plugin then brings a link to a folder elsewhere there.
  const files = {
    ...Object.fromEntries(
      Object.entries(WRITTEN_OUT).map(([file, text]) => [file.startsWith(DRUPAL) ? older(file) : file, text]),
    ),
    "elsewhere/compose.yml": WRITTEN_OUT[`${DRUPAL}/compose.yml`],
    "elsewhere/drupal-module/sentinel": "keep",
  };
  const { status, out, calls } = start({
    files,
    links: { [DRUPAL]: `../../../../../${WP}/wordpress-plugin/later`, "dev/wordpress-plugin/later": `${UP}../elsewhere` },
    after: (root) => {
      assert.ok(existsSync(path.join(root, DRUPAL, "compose.yml")), "the new folder has a compose file now");
      assert.deepEqual(readdirSync(path.join(root, "elsewhere/drupal-module")), ["sentinel"]);
    },
  });
  assert.equal(status, 0, out);
  assert.deepEqual(startedFrom(calls), [`${WP}/compose.yml`, older(`${DRUPAL}/compose.yml`)]);
  assert.ok(calls.slice(1).every(({ cwd }) => [`ROOT/${WP}`, `ROOT/${older(DRUPAL)}`].includes(cwd)));
});

test("start-connector-sites: a clone reached through a link is refused", () => {
  for (const clone of ["dev/wordpress-plugin", "dev/drupal-module/cinatra", "dev/drupal-module"]) {
    const files = Object.fromEntries(
      Object.entries(WRITTEN_OUT).map(([file, text]) => [file.startsWith(`${clone}/`) ? file.replace(clone, "elsewhere") : file, text]),
    );
    const { status, out, calls, added } = start({ files, links: { [clone]: path.relative(path.dirname(clone), "elsewhere") } });
    assert.equal(status, 1, out);
    assert.match(out, /::error::dev\/\S+ is reached through a link/);
    assert.deepEqual({ calls, added }, { calls: [], added: [] });
  }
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
      [
        { files: { ...files, "elsewhere.yml": FILES[file] }, links: { [file]: `${UP}elsewhere.yml` } },
        `The compose file of ${connector} is not a regular file.`,
      ],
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
