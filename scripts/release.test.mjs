/**
 * Deterministic tests for scripts/release.mjs.
 *
 * Every test drives `main(argv, deps)` through the documented dependency
 * seam: a fake command runner, an in-memory package.json reader, a scripted
 * prompt, and in-memory stdout/stderr. No real git, npm, network, or
 * filesystem mutation happens. The fake runner throws on any command outside
 * the expected release sequence and on any forbidden operation (npm
 * publish/stage/approve/reject, OTP flags, git fetch, force or --tags
 * pushes, deleting pushes, tag deletion, reset, clean, update-ref), so a
 * regression that reaches for a real mutation fails loudly here.
 */

import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";

import {
  EXIT_FAIL,
  EXIT_OK,
  EXIT_USAGE,
  compareVersions,
  defaultPrompt,
  main,
  parseLsRemote,
  parseVersion,
} from "./release.mjs";

const NAME = "opencode-beads_rust-stats-sidebar";
const CURRENT = "1.2.1";
const TARGET = "1.3.0";
const PUBLIC_REGISTRY = "https://registry.npmjs.org";
const HEAD_SHA = "1111111111111111111111111111111111111111";
const COMMIT_SHA = "2222222222222222222222222222222222222222";
const OTHER_SHA = "9999999999999999999999999999999999999999";
const MAIN_REFSPEC = "refs/heads/main:refs/heads/main";

const MANIFEST_DIFF =
  "diff --git a/package.json b/package.json\n" +
  "index 1111111..2222222 100644\n" +
  "--- a/package.json\n" +
  "+++ b/package.json\n" +
  "@@ -1,3 +1,3 @@\n" +
  `-  "version": "${CURRENT}",\n` +
  `+  "version": "${TARGET}",\n`;

const NPM_VIEW_ARGS = ["view", `${NAME}@${TARGET}`, "version", `--registry=${PUBLIC_REGISTRY}`];
const E404_STDERR =
  "npm error code E404\n" +
  `npm error 404 Not Found - GET ${PUBLIC_REGISTRY}/${NAME} - Not found\n`;

const formatCall = (call) => `${call.cmd} ${call.args.join(" ")}`;

const cmdIs = (cmd, args) => (call) =>
  call.cmd === cmd &&
  call.args.length === args.length &&
  call.args.every((arg, index) => arg === args[index]);

const ok = (stdout = "", stderr = "") => () => ({ status: 0, stdout, stderr });
const failWith = (status, stderr = "", stdout = "") => () => ({ status, stdout, stderr });

/** Throw if a call is an operation the release CLI must never perform. */
function assertNotForbidden(call) {
  const label = formatCall(call);
  const { cmd, args } = call;
  if (cmd === "npm" && ["publish", "stage", "approve", "reject"].includes(args[0])) {
    throw new Error(`forbidden command reached the executor: ${label}`);
  }
  if (args.includes("--otp")) {
    throw new Error(`OTP flags are never allowed: ${label}`);
  }
  if (cmd === "git" && args[0] === "fetch") {
    throw new Error(`git fetch is forbidden; remote state must be read with ls-remote: ${label}`);
  }
  if (
    cmd === "git" &&
    args[0] === "push" &&
    args.some((arg) => arg === "--force" || arg === "--tags" || arg.startsWith(":"))
  ) {
    throw new Error(`force, --tags, and deleting pushes are forbidden: ${label}`);
  }
  if (
    cmd === "git" &&
    (["reset", "clean", "update-ref"].includes(args[0]) ||
      (args[0] === "tag" && args.includes("-d")))
  ) {
    throw new Error(`rollback-style git commands are forbidden: ${label}`);
  }
}

/**
 * Happy-path handler table. `git rev-parse HEAD` answers HEAD_SHA during
 * preflight and COMMIT_SHA after the commit, so tests prove the tag points at
 * the commit SHA recorded after `git commit`.
 */
function happyPathHandlers(version = TARGET) {
  let headReads = 0;
  return [
    [cmdIs("git", ["rev-parse", "--is-inside-work-tree"]), ok("true\n")],
    [cmdIs("git", ["symbolic-ref", "--short", "-q", "HEAD"]), ok("main\n")],
    [cmdIs("git", ["status", "--porcelain", "--untracked-files=normal"]), ok("")],
    [
      cmdIs("git", ["rev-parse", "HEAD"]),
      () => ({
        status: 0,
        stdout: `${headReads++ === 0 ? HEAD_SHA : COMMIT_SHA}\n`,
        stderr: "",
      }),
    ],
    [cmdIs("git", ["ls-remote", "origin", "refs/heads/main"]), ok(`${HEAD_SHA}\trefs/heads/main\n`)],
    [cmdIs("git", ["show-ref", "--verify", "--quiet", `refs/tags/${version}`]), failWith(1)],
    [cmdIs("git", ["ls-remote", "origin", `refs/tags/${version}`]), ok("")],
    [cmdIs("npm", NPM_VIEW_ARGS), failWith(1, E404_STDERR)],
    [cmdIs("npm", ["version", version, "--no-git-tag-version"]), ok()],
    [cmdIs("npm", ["ci"]), ok()],
    [cmdIs("npm", ["test"]), ok()],
    [cmdIs("npm", ["run", "typecheck"]), ok()],
    [cmdIs("npm", ["pack", "--dry-run"]), ok()],
    [cmdIs("git", ["diff", "--", "package.json", "package-lock.json"]), ok(MANIFEST_DIFF)],
    [cmdIs("git", ["add", "--", "package.json", "package-lock.json"]), ok()],
    [cmdIs("git", ["diff", "--cached", "--name-only", "-z"]), ok("package.json\0package-lock.json\0")],
    [cmdIs("git", ["show", ":package.json"]), ok(JSON.stringify({ name: NAME, version }))],
    [
      cmdIs("git", ["show", ":package-lock.json"]),
      ok(JSON.stringify({ name: NAME, version, packages: { "": { name: NAME, version } } })),
    ],
    [cmdIs("git", ["diff", "--quiet", "--", "package.json", "package-lock.json"]), ok()],
    [cmdIs("git", ["commit", "-m", `Release ${version}`]), ok()],
    [cmdIs("git", ["push", "origin", MAIN_REFSPEC]), ok()],
    [cmdIs("git", ["tag", version, COMMIT_SHA]), ok()],
    [cmdIs("git", ["push", "origin", `refs/tags/${version}`]), ok()],
  ];
}

/** Prepend an override so it wins over the happy-path handler for the same command. */
function withOverride(handlers, cmd, args, response) {
  return [[cmdIs(cmd, args), response], ...handlers];
}

function createHarness({
  handlers = happyPathHandlers(),
  pkg = { name: NAME, version: CURRENT },
  isInteractive = true,
  prompt,
} = {}) {
  const harness = { calls: [], promptQuestions: [], packageReads: 0, outChunks: [], errChunks: [] };
  const promptImpl = prompt ?? (async () => TARGET);
  harness.deps = {
    run(cmd, args, opts = {}) {
      const call = { cmd, args: [...args], opts };
      harness.calls.push(call);
      assertNotForbidden(call);
      const handler = handlers.find(([matches]) => matches(call));
      if (!handler) {
        throw new Error(`unexpected command reached the executor: ${formatCall(call)}`);
      }
      return handler[1](call);
    },
    readPackageJson() {
      harness.packageReads += 1;
      if (pkg instanceof Error) throw pkg;
      return pkg;
    },
    isInteractive,
    stdout: {
      write(chunk) {
        harness.outChunks.push(String(chunk));
        return true;
      },
    },
    stderr: {
      write(chunk) {
        harness.errChunks.push(String(chunk));
        return true;
      },
    },
    prompt: (question) => {
      harness.promptQuestions.push(question);
      return promptImpl(question);
    },
  };
  harness.commands = () => harness.calls.map(formatCall);
  harness.stdout = () => harness.outChunks.join("");
  harness.stderr = () => harness.errChunks.join("");
  return harness;
}

const PREFLIGHT_COMMANDS = [
  "git rev-parse --is-inside-work-tree",
  "git symbolic-ref --short -q HEAD",
  "git status --porcelain --untracked-files=normal",
  "git rev-parse HEAD",
  "git ls-remote origin refs/heads/main",
  `git show-ref --verify --quiet refs/tags/${TARGET}`,
  `git ls-remote origin refs/tags/${TARGET}`,
  `npm ${NPM_VIEW_ARGS.join(" ")}`,
];

const HAPPY_PATH_COMMANDS = [
  ...PREFLIGHT_COMMANDS,
  `npm version ${TARGET} --no-git-tag-version`,
  "npm ci",
  "npm test",
  "npm run typecheck",
  "npm pack --dry-run",
  "git diff -- package.json package-lock.json",
  "git add -- package.json package-lock.json",
  "git diff --cached --name-only -z",
  "git show :package.json",
  "git show :package-lock.json",
  "git diff --quiet -- package.json package-lock.json",
  `git commit -m Release ${TARGET}`,
  "git rev-parse HEAD",
  `git push origin ${MAIN_REFSPEC}`,
  `git tag ${TARGET} ${COMMIT_SHA}`,
  `git push origin refs/tags/${TARGET}`,
];

describe("release CLI: happy path", () => {
  test("a valid newer version runs the exact preflight, local, and git sequence", async () => {
    const h = createHarness();
    const exitCode = await main([TARGET], h.deps);

    assert.equal(exitCode, EXIT_OK);
    assert.deepEqual(h.commands(), HAPPY_PATH_COMMANDS);
    assert.deepEqual(h.promptQuestions, [`release: type the exact version ${TARGET} to continue: `]);
    assert.equal(h.stderr(), "");

    const out = h.stdout();
    assert.ok(out.includes(`release: ${NAME} ${CURRENT} -> ${TARGET}\n`));
    assert.ok(out.includes(`preflight: HEAD matches origin/main (${HEAD_SHA.slice(0, 12)}) ... ok\n`));
    assert.ok(out.includes(MANIFEST_DIFF), "manifest diff is displayed before confirmation");
    assert.ok(out.includes(`release: release commit SHA: ${COMMIT_SHA}\n`));
    assert.ok(out.includes(`release: created lightweight tag ${TARGET} at ${COMMIT_SHA}\n`));
    assert.ok(out.includes(`release: pushed origin ${MAIN_REFSPEC} and refs/tags/${TARGET}\n`));
    assert.ok(out.includes("the package is not published yet"));
  });

  test("the lightweight tag points at the commit SHA recorded after the commit", async () => {
    const h = createHarness();
    await main([TARGET], h.deps);
    const tagCall = h.calls.find((call) => call.cmd === "git" && call.args[0] === "tag");
    assert.deepEqual(tagCall.args, ["tag", TARGET, COMMIT_SHA]);
    assert.notEqual(COMMIT_SHA, HEAD_SHA);
  });

  test("mutating steps run with inherited stdio and preflight stays piped", async () => {
    const h = createHarness();
    await main([TARGET], h.deps);
    const inherited = new Set([
      `npm version ${TARGET} --no-git-tag-version`,
      "npm ci",
      "npm test",
      "npm run typecheck",
      "npm pack --dry-run",
      "git add -- package.json package-lock.json",
      `git commit -m Release ${TARGET}`,
      `git push origin ${MAIN_REFSPEC}`,
      `git tag ${TARGET} ${COMMIT_SHA}`,
      `git push origin refs/tags/${TARGET}`,
    ]);
    for (const command of inherited) {
      assert.ok(h.commands().includes(command), `expected command: ${command}`);
    }
    for (const call of h.calls) {
      if (inherited.has(formatCall(call))) {
        assert.equal(call.opts.inheritStdio, true, `${formatCall(call)} should inherit stdio`);
      } else {
        assert.notEqual(call.opts.inheritStdio, true, `${formatCall(call)} should stay piped`);
      }
    }
  });
});

describe("release CLI: arguments and versions", () => {
  const malformed = [
    "1.3",
    "1.3.0.1",
    "v1.3.0",
    "1.3.0-beta.1",
    "1.3.0+build",
    "01.3.0",
    "1.03.0",
    "1.2.03",
    "abc",
    "1.2.x",
    "",
  ];
  for (const version of malformed) {
    test(`rejects malformed version ${JSON.stringify(version)} without running anything`, async () => {
      const h = createHarness();
      const exitCode = await main([version], h.deps);
      assert.equal(exitCode, EXIT_USAGE);
      assert.deepEqual(h.calls, []);
      assert.equal(h.packageReads, 0);
      assert.match(h.stderr(), /invalid version/);
    });
  }

  for (const version of [CURRENT, "1.2.0", "0.9.9"]) {
    test(`rejects non-newer version ${version} without running anything`, async () => {
      const h = createHarness();
      const exitCode = await main([version], h.deps);
      assert.equal(exitCode, EXIT_USAGE);
      assert.deepEqual(h.calls, []);
      assert.match(h.stderr(), /must be newer than current version 1\.2\.1/);
    });
  }

  test("rejects unknown options", async () => {
    const h = createHarness();
    const exitCode = await main([TARGET, "--force"], h.deps);
    assert.equal(exitCode, EXIT_USAGE);
    assert.deepEqual(h.calls, []);
    assert.match(h.stderr(), /unknown option: --force/);
  });

  test("requires exactly one version argument", async () => {
    for (const argv of [[], ["--dry-run"], [TARGET, "1.3.1"]]) {
      const h = createHarness();
      assert.equal(await main(argv, h.deps), EXIT_USAGE);
      assert.deepEqual(h.calls, []);
    }
  });

  test("--help and -h print usage and run nothing", async () => {
    for (const flag of ["--help", "-h"]) {
      const h = createHarness();
      assert.equal(await main([flag], h.deps), EXIT_OK);
      assert.deepEqual(h.calls, []);
      assert.equal(h.packageReads, 0);
      assert.match(h.stdout(), /^Usage: npm run release -- <X\.Y\.Z> \[--dry-run\]/);
    }
  });

  test("fails closed when package.json cannot be read or is invalid", async () => {
    const broken = createHarness({ pkg: new Error("ENOENT: no such file") });
    assert.equal(await main([TARGET], broken.deps), EXIT_FAIL);
    assert.deepEqual(broken.calls, []);
    assert.match(broken.stderr(), /cannot read package\.json/);

    const invalid = createHarness({ pkg: { name: NAME, version: "1.2" } });
    assert.equal(await main([TARGET], invalid.deps), EXIT_FAIL);
    assert.deepEqual(invalid.calls, []);
    assert.match(invalid.stderr(), /must contain a valid string name and X\.Y\.Z version/);
  });
});

describe("release CLI: preflight failures stop before any mutation", () => {
  const cases = [
    {
      name: "not inside a git work tree",
      cmd: "git",
      args: ["rev-parse", "--is-inside-work-tree"],
      response: failWith(128, "fatal: not a git repository"),
      commands: 1,
      pattern: /not inside a git work tree/,
    },
    {
      name: "detached HEAD",
      cmd: "git",
      args: ["symbolic-ref", "--short", "-q", "HEAD"],
      response: failWith(1),
      commands: 2,
      pattern: /HEAD is detached/,
    },
    {
      name: "non-main branch",
      cmd: "git",
      args: ["symbolic-ref", "--short", "-q", "HEAD"],
      response: ok("develop\n"),
      commands: 2,
      pattern: /current branch is "develop"; releases must run from "main"/,
    },
    {
      name: "git status failure",
      cmd: "git",
      args: ["status", "--porcelain", "--untracked-files=normal"],
      response: failWith(1, "boom"),
      commands: 3,
      pattern: /git status failed/,
    },
    {
      name: "dirty working tree",
      cmd: "git",
      args: ["status", "--porcelain", "--untracked-files=normal"],
      response: ok(" M package.json\n"),
      commands: 3,
      pattern: /working tree is not clean \(including untracked files\)/,
    },
    {
      name: "untracked files",
      cmd: "git",
      args: ["status", "--porcelain", "--untracked-files=normal"],
      response: ok("?? scripts/\n"),
      commands: 3,
      pattern: /working tree is not clean \(including untracked files\)/,
    },
    {
      name: "unresolvable HEAD",
      cmd: "git",
      args: ["rev-parse", "HEAD"],
      response: failWith(128, "fatal: bad HEAD"),
      commands: 4,
      pattern: /cannot resolve local HEAD/,
    },
    {
      name: "origin/main query failure",
      cmd: "git",
      args: ["ls-remote", "origin", "refs/heads/main"],
      response: failWith(1, "ssh: connect to host timed out"),
      commands: 5,
      pattern: /cannot query origin refs\/heads\/main \(network or remote failure\)/,
    },
    {
      name: "missing origin/main",
      cmd: "git",
      args: ["ls-remote", "origin", "refs/heads/main"],
      response: ok(""),
      commands: 5,
      pattern: /missing or ambiguous origin refs\/heads\/main/,
    },
    {
      name: "diverged origin/main",
      cmd: "git",
      args: ["ls-remote", "origin", "refs/heads/main"],
      response: ok(`${OTHER_SHA}\trefs/heads/main\n`),
      commands: 5,
      pattern: /does not match origin\/main/,
    },
    {
      name: "existing local tag",
      cmd: "git",
      args: ["show-ref", "--verify", "--quiet", `refs/tags/${TARGET}`],
      response: ok(),
      commands: 6,
      pattern: /local tag "1\.3\.0" already exists/,
    },
    {
      name: "local tag check error",
      cmd: "git",
      args: ["show-ref", "--verify", "--quiet", `refs/tags/${TARGET}`],
      response: failWith(2, "boom"),
      commands: 6,
      pattern: /cannot check local tag "1\.3\.0"/,
    },
    {
      name: "remote tag query failure",
      cmd: "git",
      args: ["ls-remote", "origin", `refs/tags/${TARGET}`],
      response: failWith(1, "boom"),
      commands: 7,
      pattern: /cannot query origin refs\/tags\/1\.3\.0 \(network or remote failure\)/,
    },
    {
      name: "existing remote tag",
      cmd: "git",
      args: ["ls-remote", "origin", `refs/tags/${TARGET}`],
      response: ok(`${OTHER_SHA}\trefs/tags/${TARGET}\n`),
      commands: 7,
      pattern: /tag "1\.3\.0" already exists on origin/,
    },
    {
      name: "version already published on npm",
      cmd: "npm",
      args: NPM_VIEW_ARGS,
      response: ok(`${TARGET}\n`),
      commands: 8,
      pattern: /is already published on npm/,
    },
    {
      name: "npm registry network failure fails closed",
      cmd: "npm",
      args: NPM_VIEW_ARGS,
      response: failWith(1, "npm error code ENETWORK\nnpm error request to https://registry.npmjs.org failed\n"),
      commands: 8,
      pattern: /not a definite E404/,
    },
  ];

  for (const { name, cmd, args, response, commands, pattern } of cases) {
    test(`${name} stops the release at command ${commands}`, async () => {
      const h = createHarness({ handlers: withOverride(happyPathHandlers(), cmd, args, response) });
      const exitCode = await main([TARGET], h.deps);
      assert.equal(exitCode, EXIT_FAIL);
      assert.deepEqual(h.commands(), PREFLIGHT_COMMANDS.slice(0, commands));
      assert.match(h.stderr(), /release: preflight failed: /);
      assert.match(h.stderr(), pattern);
      assert.deepEqual(h.promptQuestions, []);
    });
  }

  test("a definite npm E404 means the version is available", async () => {
    // The default npm view handler answers with an E404; the release proceeds.
    const h = createHarness();
    const exitCode = await main([TARGET, "--dry-run"], h.deps);
    assert.equal(exitCode, EXIT_OK);
    assert.ok(h.stdout().includes(`preflight: ${NAME}@${TARGET} not published on npm (registry E404) ... ok\n`));
  });
});

describe("release CLI: local phase failures stop subsequent work", () => {
  const steps = [
    ["npm", ["version", TARGET, "--no-git-tag-version"]],
    ["npm", ["ci"]],
    ["npm", ["test"]],
    ["npm", ["run", "typecheck"]],
    ["npm", ["pack", "--dry-run"]],
  ];
  steps.forEach(([cmd, args], index) => {
    test(`${cmd} ${args.join(" ")} failure stops before the next step and before confirmation`, async () => {
      const h = createHarness({
        handlers: withOverride(happyPathHandlers(), cmd, args, failWith(1, "boom")),
      });
      const exitCode = await main([TARGET], h.deps);
      assert.equal(exitCode, EXIT_FAIL);
      assert.deepEqual(h.commands(), HAPPY_PATH_COMMANDS.slice(0, PREFLIGHT_COMMANDS.length + index + 1));
      assert.match(h.stderr(), /release: step failed \(exit 1\)/);
      assert.match(h.stderr(), /no git add, commit, tag, or push was attempted/);
      assert.deepEqual(h.promptQuestions, []);
    });
  });

  test("manifest diff failure stops before confirmation", async () => {
    const h = createHarness({
      handlers: withOverride(
        happyPathHandlers(),
        "git",
        ["diff", "--", "package.json", "package-lock.json"],
        failWith(1, "boom"),
      ),
    });
    const exitCode = await main([TARGET], h.deps);
    assert.equal(exitCode, EXIT_FAIL);
    assert.deepEqual(h.commands(), HAPPY_PATH_COMMANDS.slice(0, 14));
    assert.match(h.stderr(), /cannot obtain manifest diff/);
    assert.deepEqual(h.promptQuestions, []);
  });
});

describe("release CLI: dry-run", () => {
  test("dry-run runs only read-only preflight and prints the full plan", async () => {
    const h = createHarness({ isInteractive: false });
    const exitCode = await main([TARGET, "--dry-run"], h.deps);

    assert.equal(exitCode, EXIT_OK);
    assert.deepEqual(h.commands(), PREFLIGHT_COMMANDS);
    assert.deepEqual(h.promptQuestions, []);

    const out = h.stdout();
    assert.ok(out.includes(`release: ${NAME} ${CURRENT} -> ${TARGET} (dry-run)\n`));
    assert.ok(out.includes(`Release plan for ${NAME}@${TARGET}:`));
    const planLines = [
      "1. npm version 1.3.0 --no-git-tag-version",
      "2. npm ci",
      "3. npm test",
      "4. npm run typecheck",
      "5. npm pack --dry-run",
      "git diff -- package.json package-lock.json; display and review the manifest diff",
      `type the exact version ${TARGET} after the diff`,
      "git add -- package.json package-lock.json",
      `git commit -m Release ${TARGET}`,
      `git push origin ${MAIN_REFSPEC}`,
      `git tag ${TARGET} <recorded-commit-sha> (lightweight tag ${TARGET})`,
      `git push origin refs/tags/${TARGET}`,
      "dry-run: preflight passed; no files, refs, or registry state were modified",
    ];
    for (const line of planLines) {
      assert.ok(out.includes(line), `plan should mention: ${line}`);
    }
  });

  test("dry-run accepts the flag before the version argument", async () => {
    const h = createHarness({ isInteractive: false });
    const exitCode = await main(["--dry-run", TARGET], h.deps);
    assert.equal(exitCode, EXIT_OK);
    assert.deepEqual(h.commands(), PREFLIGHT_COMMANDS);
  });

  test("dry-run never runs local npm checks or git mutations", async () => {
    const h = createHarness({ isInteractive: false });
    await main([TARGET, "--dry-run"], h.deps);
    const localChecks = new Set([
      `npm version ${TARGET} --no-git-tag-version`,
      "npm ci",
      "npm test",
      "npm run typecheck",
      "npm pack --dry-run",
    ]);
    for (const command of h.commands()) {
      assert.ok(!localChecks.has(command), `dry-run must not run local check: ${command}`);
      assert.ok(!/^git (add|commit|push|tag)\b/.test(command), `dry-run must not run: ${command}`);
    }
  });

  test("dry-run still enforces the clean-tree guard", async () => {
    const h = createHarness({
      handlers: withOverride(
        happyPathHandlers(),
        "git",
        ["status", "--porcelain", "--untracked-files=normal"],
        ok(" M package.json\n"),
      ),
    });
    const exitCode = await main([TARGET, "--dry-run"], h.deps);
    assert.equal(exitCode, EXIT_FAIL);
    assert.match(h.stderr(), /working tree is not clean/);
  });
});

describe("release CLI: confirmation gate", () => {
  const throughManifestDiff = HAPPY_PATH_COMMANDS.slice(0, 14);

  test("real mode without a TTY stops before npm version", async () => {
    const h = createHarness({ isInteractive: false });
    const exitCode = await main([TARGET], h.deps);
    assert.equal(exitCode, EXIT_FAIL);
    assert.deepEqual(h.commands(), PREFLIGHT_COMMANDS);
    assert.match(h.stderr(), /requires an interactive TTY/);
    assert.match(h.stderr(), /no files, refs, or registry state were modified/);
  });

  for (const answer of ["yes", "y", "1.3.0 ", " 1.3.0", "1.3.1", ""]) {
    test(`confirmation answer ${JSON.stringify(answer)} is rejected without git mutations`, async () => {
      const h = createHarness({ prompt: async () => answer });
      const exitCode = await main([TARGET], h.deps);
      assert.equal(exitCode, EXIT_FAIL);
      assert.deepEqual(h.commands(), throughManifestDiff);
      assert.match(h.stderr(), /confirmation rejected; the exact version was not entered/);
      assert.match(h.stderr(), /no git add, commit, tag, or push was attempted/);
    });
  }

  test("EOF at the confirmation prompt aborts without git mutations", async () => {
    const h = createHarness({ prompt: async () => null });
    const exitCode = await main([TARGET], h.deps);
    assert.equal(exitCode, EXIT_FAIL);
    assert.deepEqual(h.commands(), throughManifestDiff);
    assert.match(h.stderr(), /confirmation ended at EOF/);
  });

  test("a failing confirmation prompt aborts without git mutations", async () => {
    const h = createHarness({
      prompt: async () => {
        throw new Error("stdin exploded");
      },
    });
    const exitCode = await main([TARGET], h.deps);
    assert.equal(exitCode, EXIT_FAIL);
    assert.deepEqual(h.commands(), throughManifestDiff);
    assert.match(h.stderr(), /confirmation prompt failed: stdin exploded/);
    assert.match(h.stderr(), /no git add, commit, tag, or push was attempted/);
  });
});

describe("release CLI: staged manifest verification", () => {
  const cases = [
    {
      name: "git add failure",
      cmd: "git",
      args: ["add", "--", "package.json", "package-lock.json"],
      response: failWith(1, "boom"),
      commands: 15,
      pattern: /git add failed \(exit 1\)/,
    },
    {
      name: "unexpected staged file",
      cmd: "git",
      args: ["diff", "--cached", "--name-only", "-z"],
      response: ok("package-lock.json\0package.json\0scripts/release.mjs\0"),
      commands: 16,
      pattern:
        /staged paths must be exactly package-lock\.json, package\.json; found: package-lock\.json, package\.json, scripts\/release\.mjs/,
    },
    {
      name: "missing staged manifest",
      cmd: "git",
      args: ["diff", "--cached", "--name-only", "-z"],
      response: ok("package.json\0"),
      commands: 16,
      pattern: /staged paths must be exactly/,
    },
    {
      name: "unreadable staged package.json",
      cmd: "git",
      args: ["show", ":package.json"],
      response: failWith(1, "fatal: path not in index"),
      commands: 17,
      pattern: /cannot read staged package\.json/,
    },
    {
      name: "unparseable staged package.json",
      cmd: "git",
      args: ["show", ":package.json"],
      response: ok("{not json"),
      commands: 17,
      pattern: /cannot parse staged package\.json/,
    },
    {
      name: "wrong staged package.json version",
      cmd: "git",
      args: ["show", ":package.json"],
      response: ok(JSON.stringify({ name: NAME, version: CURRENT })),
      commands: 17,
      pattern: /staged package\.json version must be 1\.3\.0/,
    },
    {
      name: "wrong staged package-lock.json version",
      cmd: "git",
      args: ["show", ":package-lock.json"],
      response: ok(
        JSON.stringify({ name: NAME, version: CURRENT, packages: { "": { name: NAME, version: CURRENT } } }),
      ),
      commands: 18,
      pattern: /staged package-lock\.json version must be 1\.3\.0/,
    },
    {
      name: "wrong staged packages root version",
      cmd: "git",
      args: ["show", ":package-lock.json"],
      response: ok(
        JSON.stringify({ name: NAME, version: TARGET, packages: { "": { name: NAME, version: CURRENT } } }),
      ),
      commands: 18,
      pattern: /staged package-lock\.json packages\[""\] version must be 1\.3\.0/,
    },
    {
      name: "working manifests differ from staged",
      cmd: "git",
      args: ["diff", "--quiet", "--", "package.json", "package-lock.json"],
      response: failWith(1),
      commands: 19,
      pattern: /working manifests differ from staged manifests/,
    },
    {
      name: "working/staged comparison error",
      cmd: "git",
      args: ["diff", "--quiet", "--", "package.json", "package-lock.json"],
      response: failWith(128, "boom"),
      commands: 19,
      pattern: /cannot compare working and staged manifests/,
    },
  ];

  for (const { name, cmd, args, response, commands, pattern } of cases) {
    test(`${name} stops before the commit`, async () => {
      const h = createHarness({ handlers: withOverride(happyPathHandlers(), cmd, args, response) });
      const exitCode = await main([TARGET], h.deps);
      assert.equal(exitCode, EXIT_FAIL);
      assert.deepEqual(h.commands(), HAPPY_PATH_COMMANDS.slice(0, commands));
      assert.match(h.stderr(), pattern);
      assert.match(h.stderr(), /no commit, tag, or push was attempted/);
      assert.ok(
        !h.commands().some((command) => /^git (commit|push|tag)\b/.test(command)),
        "no commit, push, or tag may run",
      );
      assert.equal(h.promptQuestions.length, 1, "confirmation happens before staging");
    });
  }
});

describe("release CLI: commit, push, and tag failures", () => {
  test("commit failure stops before SHA resolution, push, and tag", async () => {
    const h = createHarness({
      handlers: withOverride(happyPathHandlers(), "git", ["commit", "-m", `Release ${TARGET}`], failWith(1, "boom")),
    });
    const exitCode = await main([TARGET], h.deps);
    assert.equal(exitCode, EXIT_FAIL);
    assert.deepEqual(h.commands(), HAPPY_PATH_COMMANDS.slice(0, 20));
    assert.match(h.stderr(), /git commit failed \(exit 1\)/);
    assert.match(h.stderr(), /no tag or push was attempted/);
  });

  for (const [name, response] of [
    ["git rev-parse failure", failWith(1, "boom")],
    ["invalid SHA output", ok("not-a-sha\n")],
  ]) {
    test(`unresolvable release commit SHA (${name}) stops before push and tag`, async () => {
      let headReads = 0;
      const headResponse = () => {
        headReads += 1;
        return headReads === 1 ? { status: 0, stdout: `${HEAD_SHA}\n`, stderr: "" } : response();
      };
      const h = createHarness({
        handlers: withOverride(happyPathHandlers(), "git", ["rev-parse", "HEAD"], headResponse),
      });
      const exitCode = await main([TARGET], h.deps);
      assert.equal(exitCode, EXIT_FAIL);
      assert.deepEqual(h.commands(), HAPPY_PATH_COMMANDS.slice(0, 21));
      assert.match(h.stderr(), /cannot resolve release commit SHA/);
      assert.match(h.stderr(), /no tag or push was attempted/);
    });
  }

  test("main push failure prevents the local tag", async () => {
    const h = createHarness({
      handlers: withOverride(happyPathHandlers(), "git", ["push", "origin", MAIN_REFSPEC], failWith(1, "rejected")),
    });
    const exitCode = await main([TARGET], h.deps);
    assert.equal(exitCode, EXIT_FAIL);
    assert.deepEqual(h.commands(), HAPPY_PATH_COMMANDS.slice(0, 22));
    assert.match(h.stderr(), /git push origin refs\/heads\/main:refs\/heads\/main failed \(exit 1\)/);
    assert.match(h.stderr(), /no tag was created or pushed/);
    assert.match(h.stderr(), /no automatic rollback was performed/);
    assert.ok(!h.calls.some((call) => call.cmd === "git" && call.args[0] === "tag"));
  });

  test("tag creation failure stops before the tag push", async () => {
    const h = createHarness({
      handlers: withOverride(happyPathHandlers(), "git", ["tag", TARGET, COMMIT_SHA], failWith(128, "boom")),
    });
    const exitCode = await main([TARGET], h.deps);
    assert.equal(exitCode, EXIT_FAIL);
    assert.deepEqual(h.commands(), HAPPY_PATH_COMMANDS.slice(0, 23));
    assert.match(h.stderr(), /lightweight tag creation failed for 1\.3\.0 \(exit 128\)/);
    assert.match(h.stderr(), /no tag push was attempted/);
  });

  test("tag push failure performs no rollback, retry, or ref deletion", async () => {
    const h = createHarness({
      handlers: withOverride(
        happyPathHandlers(),
        "git",
        ["push", "origin", `refs/tags/${TARGET}`],
        failWith(1, "rejected"),
      ),
    });
    const exitCode = await main([TARGET], h.deps);
    assert.equal(exitCode, EXIT_FAIL);
    // The failed tag push is the last command: nothing runs after it, and the
    // harness executor throws on any force/delete/reset-style recovery command.
    assert.deepEqual(h.commands(), HAPPY_PATH_COMMANDS);
    assert.match(h.stderr(), /tag push failed for refs\/tags\/1\.3\.0 \(exit 1\)/);
    assert.match(h.stderr(), /without automatic retry, ref deletion, or ref movement/);
    assert.match(h.stderr(), /manually push only refs\/tags\/1\.3\.0 if appropriate/);
  });
});

describe("release CLI: forbidden operations", () => {
  test("npm publish/stage/approve/reject, OTP flags, and git fetch are never invoked", async () => {
    for (const argv of [[TARGET], [TARGET, "--dry-run"]]) {
      const h = createHarness();
      await main(argv, h.deps);
      assert.ok(h.calls.length > 0);
      for (const call of h.calls) {
        assert.ok(
          !(call.cmd === "npm" && ["publish", "stage", "approve", "reject"].includes(call.args[0])),
          formatCall(call),
        );
        assert.ok(!call.args.includes("--otp"), formatCall(call));
        assert.ok(!(call.cmd === "git" && call.args[0] === "fetch"), formatCall(call));
      }
    }
  });
});

describe("release helpers", () => {
  test("parseVersion accepts only strict stable X.Y.Z", () => {
    assert.deepEqual(parseVersion("0.0.0"), [0, 0, 0]);
    assert.deepEqual(parseVersion("1.2.3"), [1, 2, 3]);
    assert.deepEqual(parseVersion("10.20.30"), [10, 20, 30]);
    const bad = [
      "v1.2.3",
      "1.2",
      "1.2.3.4",
      "1.2.3-beta",
      "1.2.3+build",
      "01.2.3",
      "1.02.3",
      "1.2.03",
      "",
      " 1.2.3",
      "1.2.3 ",
      "1.2.3\n",
      null,
      undefined,
      42,
    ];
    for (const value of bad) {
      assert.equal(parseVersion(value), null, JSON.stringify(value));
    }
  });

  test("compareVersions compares numerically", () => {
    assert.ok(compareVersions("1.3.0", "1.2.1") > 0);
    assert.ok(compareVersions("1.2.1", "1.3.0") < 0);
    assert.equal(compareVersions("1.2.1", "1.2.1"), 0);
    assert.ok(compareVersions("10.0.0", "9.0.0") > 0, "numeric, not lexicographic");
    assert.throws(() => compareVersions("1.2", "1.2.1"), /requires valid versions/);
  });

  test("parseLsRemote parses ref listings", () => {
    assert.deepEqual(parseLsRemote(""), []);
    assert.deepEqual(parseLsRemote("\n"), []);
    assert.deepEqual(parseLsRemote(`${HEAD_SHA}\trefs/heads/main\n`), [
      { sha: HEAD_SHA, ref: "refs/heads/main" },
    ]);
    assert.deepEqual(parseLsRemote(`${HEAD_SHA}\trefs/heads/main\n${OTHER_SHA}\trefs/tags/1.3.0\n`), [
      { sha: HEAD_SHA, ref: "refs/heads/main" },
      { sha: OTHER_SHA, ref: "refs/tags/1.3.0" },
    ]);
  });
});

describe("defaultPrompt stream handling", () => {
  const setup = () => ({ input: new PassThrough(), output: new PassThrough() });

  test("resolves the typed answer", async () => {
    const { input, output } = setup();
    const pending = defaultPrompt("question: ", { input, output });
    input.write(`${TARGET}\n`);
    assert.equal(await pending, TARGET);
  });

  test("resolves null on EOF before an answer", async () => {
    const { input, output } = setup();
    const pending = defaultPrompt("question: ", { input, output });
    input.end();
    assert.equal(await pending, null);
  });

  test("rejects on input stream error without an uncaught exception", async () => {
    const { input, output } = setup();
    const pending = defaultPrompt("question: ", { input, output });
    input.emit("error", new Error("input boom"));
    await assert.rejects(pending, /input boom/);
  });

  test("rejects on output stream error without an uncaught exception", async () => {
    const { input, output } = setup();
    const pending = defaultPrompt("question: ", { input, output });
    output.emit("error", new Error("output boom"));
    await assert.rejects(pending, /output boom/);
  });
});
