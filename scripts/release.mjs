#!/usr/bin/env node
/**
 * Internal release helper for opencode-beads_rust-stats-sidebar.
 *
 * Usage: npm run release -- <X.Y.Z> [--dry-run]
 *
 * This script implements the local and Git phases of the staged release
 * described in docs/RELEASING.md: strict preflight, version bump, local checks,
 * manifest review with exact-version confirmation, then a narrowly scoped
 * commit, main push, lightweight tag, and tag push. The tag-triggered workflow
 * only stages the npm package; manual review and interactive approval remain.
 *
 * Safety invariants:
 *   - Node builtins only; no new dependencies, no git hooks.
 *   - All external commands run through execFileSync with argument arrays;
 *     no shell-interpolated command strings.
 *   - --dry-run is strictly read-only: it never runs `git fetch` (which would
 *     move remote-tracking refs) and never modifies files, refs, or the
 *     registry. Remote state is read via `git ls-remote` only.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE_JSON_URL = new URL("../package.json", import.meta.url);

const REMOTE = "origin";
const MAIN_BRANCH = "main";
const MAIN_REF = `refs/heads/${MAIN_BRANCH}`;
const MAIN_REFSPEC = `${MAIN_REF}:${MAIN_REF}`;

// Version availability must be proven against the public npm registry, not
// whatever registry the user's npm configuration happens to point at.
const PUBLIC_NPM_REGISTRY = "https://registry.npmjs.org";

// Strict stable semver: numeric X.Y.Z, no leading "v", no leading zeros,
// no prerelease or build metadata.
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

const USAGE = `Usage: npm run release -- <X.Y.Z> [--dry-run]

Runs local verification and the confirmed Git release for this package. The
resulting tag workflow stages an npm package for separate manual approval. See
docs/RELEASING.md for the full maintainer runbook.

Arguments:
  X.Y.Z       Target stable version (strict numeric semver, no "v" prefix,
              no prerelease or build metadata). Must be newer than the
              current package.json version.

Options:
  --dry-run   Run read-only preflight checks and print the ordered release
              plan without modifying files, git refs, or the npm registry.
  --help, -h  Show this help and exit.

Real mode requires an interactive TTY. After local checks and manifest review,
the exact target version must be typed to authorize the Git mutations.

Exit codes:
  0  success (dry-run preflight passed, or real mode both pushes succeed)
  1  preflight, command, or confirmation failure
  2  invalid usage
`;

/**
 * Default command runner. Executes `cmd` with an argument array (never a
 * shell string) and returns a plain result object instead of throwing, so
 * tests can substitute a deterministic mock via `main(argv, { run })`.
 *
 * @returns {{ status: number, stdout: string, stderr: string }}
 */
export function defaultRun(cmd, args, options = {}) {
  const { cwd = PACKAGE_ROOT, inheritStdio = false } = options;
  try {
    const stdout = execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      stdio: inheritStdio ? "inherit" : ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    });
    return { status: 0, stdout: stdout ?? "", stderr: "" };
  } catch (error) {
    return {
      status: typeof error.status === "number" ? error.status : 1,
      stdout: error.stdout ? String(error.stdout) : "",
      stderr: error.stderr
        ? String(error.stderr)
        : error.code === "ENOENT"
          ? `${cmd}: command not found`
          : String(error.message ?? error),
    };
  }
}

export function defaultReadPackageJson() {
  return JSON.parse(readFileSync(PACKAGE_JSON_URL, "utf8"));
}

/**
 * Prompt for one line and close the readline interface immediately afterward.
 * EOF before an answer resolves to null, which the caller treats as rejection.
 * Stream errors and question failures reject so confirmation fails closed.
 *
 * @returns {Promise<string | null>}
 */
export function defaultPrompt(question, { input = process.stdin, output = process.stdout } = {}) {
  return new Promise((resolve, reject) => {
    let readline;
    try {
      readline = createInterface({ input, output });
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    function cleanup() {
      input.removeListener("error", onError);
      output.removeListener("error", onError);
      readline.removeListener("error", onError);
      readline.removeListener("close", onClose);
    }
    function settle(callback, value) {
      if (settled) return;
      settled = true;
      cleanup();
      readline.close();
      callback(value);
    }
    function onError(error) {
      settle(reject, error);
    }
    function onClose() {
      settle(resolve, null);
    }

    readline.once("error", onError);
    input.once("error", onError);
    output.once("error", onError);
    readline.once("close", onClose);
    try {
      readline.question(question, (answer) => settle(resolve, answer));
    } catch (error) {
      settle(reject, error);
    }
  });
}

/** Parse a strict stable version into numeric components, or null. */
export function parseVersion(value) {
  if (typeof value !== "string") return null;
  const match = VERSION_PATTERN.exec(value);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Numeric semver comparison: negative if a < b, 0 if equal, positive if a > b. */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) {
    throw new Error(`compareVersions requires valid versions, got "${a}" and "${b}"`);
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/** Parse `git ls-remote` output into { sha, ref } entries. */
export function parseLsRemote(output) {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const [sha, ref] = line.split(/\s+/);
      return { sha, ref };
    });
}

function parseArgs(argv) {
  let dryRun = false;
  let help = false;
  const positionals = [];
  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg.startsWith("-")) {
      return { error: `unknown option: ${arg}` };
    } else {
      positionals.push(arg);
    }
  }
  if (help) return { help: true };
  if (positionals.length === 0) return { error: "missing required <X.Y.Z> version argument" };
  if (positionals.length > 1) {
    return { error: `expected exactly one version argument, got ${positionals.length} extra` };
  }
  return { version: positionals[0], dryRun };
}

/**
 * Read-only preflight. Every check must pass before any mutation. Remote
 * state is queried with `git ls-remote` only; `git fetch` is never used
 * because it would move remote-tracking refs.
 *
 * @returns {{ ok: true, headSha: string } | { ok: false, message: string }}
 */
function preflight({ run, version, packageName, log }) {
  const fail = (message) => ({ ok: false, message });

  const inside = run("git", ["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0 || inside.stdout.trim() !== "true") {
    return fail("not inside a git work tree; run this from the package repository");
  }
  log("git work tree");

  const branch = run("git", ["symbolic-ref", "--short", "-q", "HEAD"]);
  const branchName = branch.stdout.trim();
  if (branch.status !== 0 || branchName === "") {
    return fail("HEAD is detached; check out the main branch before releasing");
  }
  if (branchName !== MAIN_BRANCH) {
    return fail(`current branch is "${branchName}"; releases must run from "${MAIN_BRANCH}"`);
  }
  log(`branch is ${MAIN_BRANCH}`);

  const status = run("git", ["status", "--porcelain", "--untracked-files=normal"]);
  if (status.status !== 0) {
    return fail(`git status failed: ${status.stderr.trim() || "unknown error"}`);
  }
  if (status.stdout.trim() !== "") {
    return fail(
      "working tree is not clean (including untracked files); commit, stash, or remove changes first",
    );
  }
  log("working tree clean (including untracked files)");

  const head = run("git", ["rev-parse", "HEAD"]);
  if (head.status !== 0 || head.stdout.trim() === "") {
    return fail(`cannot resolve local HEAD: ${head.stderr.trim() || "unknown error"}`);
  }
  const headSha = head.stdout.trim();

  // Read-only remote check: ls-remote does not touch local refs (no fetch).
  const remoteMain = run("git", ["ls-remote", REMOTE, MAIN_REF]);
  if (remoteMain.status !== 0) {
    return fail(
      `cannot query ${REMOTE} ${MAIN_REF} (network or remote failure): ${remoteMain.stderr.trim() || "unknown error"}`,
    );
  }
  const remoteMainEntries = parseLsRemote(remoteMain.stdout);
  if (remoteMainEntries.length !== 1 || remoteMainEntries[0].ref !== MAIN_REF) {
    return fail(
      `missing or ambiguous ${REMOTE} ${MAIN_REF}; cannot verify local HEAD is up to date`,
    );
  }
  if (remoteMainEntries[0].sha !== headSha) {
    return fail(
      `local HEAD (${headSha}) does not match ${REMOTE}/${MAIN_BRANCH} (${remoteMainEntries[0].sha}); ` +
        "pull/push so they match before releasing",
    );
  }
  log(`HEAD matches ${REMOTE}/${MAIN_BRANCH} (${headSha.slice(0, 12)})`);

  const tagRef = `refs/tags/${version}`;
  const localTag = run("git", ["show-ref", "--verify", "--quiet", tagRef]);
  if (localTag.status === 0) {
    return fail(`local tag "${version}" already exists; refusing to reuse a released version`);
  }
  if (localTag.status !== 1) {
    return fail(`cannot check local tag "${version}": ${localTag.stderr.trim() || "unknown error"}`);
  }
  log(`local tag ${version} absent`);

  const remoteTag = run("git", ["ls-remote", REMOTE, tagRef]);
  if (remoteTag.status !== 0) {
    return fail(
      `cannot query ${REMOTE} ${tagRef} (network or remote failure): ${remoteTag.stderr.trim() || "unknown error"}`,
    );
  }
  if (parseLsRemote(remoteTag.stdout).length > 0) {
    return fail(`tag "${version}" already exists on ${REMOTE}; refusing to reuse a released version`);
  }
  log(`remote tag ${version} absent`);

  // A definite registry E404 means the version is free to use. Any other
  // failure (network, auth, registry outage) blocks the release.
  const npmView = run("npm", [
    "view",
    `${packageName}@${version}`,
    "version",
    `--registry=${PUBLIC_NPM_REGISTRY}`,
  ]);
  if (npmView.status === 0) {
    return fail(`${packageName}@${version} is already published on npm`);
  }
  if (!/\bE404\b/.test(npmView.stderr)) {
    return fail(
      `cannot confirm npm availability of ${packageName}@${version} ` +
        `(registry error, not a definite E404): ${npmView.stderr.trim() || "unknown error"}`,
    );
  }
  log(`${packageName}@${version} not published on npm (registry E404)`);

  return { ok: true, headSha };
}

/** Ordered local-phase commands, run before review and Git mutations. */
function localPhaseSteps(version) {
  return [
    { cmd: "npm", args: ["version", version, "--no-git-tag-version"] },
    { cmd: "npm", args: ["ci"] },
    { cmd: "npm", args: ["test"] },
    { cmd: "npm", args: ["run", "typecheck"] },
    { cmd: "npm", args: ["pack", "--dry-run"] },
  ];
}

function formatStep({ cmd, args }) {
  return [cmd, ...args].join(" ");
}

function printPlan(write, packageName, version, { dryRun }) {
  write(`Release plan for ${packageName}@${version}:\n`);
  const steps = localPhaseSteps(version);
  steps.forEach((step, index) => {
    write(`  ${index + 1}. ${formatStep(step)}\n`);
  });
  const gitSteps = [
    "git diff -- package.json package-lock.json; display and review the manifest diff",
    `type the exact version ${version} after the diff to authorize Git mutations (no y/yes substitute)`,
    "git add -- package.json package-lock.json; verify staged paths are exactly those two files and staged/working manifest versions match the target",
    `git commit -m Release ${version}; resolve and record the resulting commit SHA`,
    `git push origin ${MAIN_REFSPEC}`,
    `git tag ${version} <recorded-commit-sha> (lightweight tag ${version})`,
    `git push origin refs/tags/${version}`,
    "Monitor the tag-triggered workflow, find and review the staged package, then complete manual npm approval with interactive 2FA",
  ];
  gitSteps.forEach((step, index) => {
    write(`  ${steps.length + index + 1}. ${step}\n`);
  });
  if (dryRun) {
    write("dry-run: preflight passed; no files, refs, or registry state were modified\n");
  }
}

function reportWithoutGitMutation(writeErr, message) {
  writeErr(`release: error: ${message}\n`);
  writeErr(
    "release: version edits may remain for inspection; no git add, commit, tag, or push was attempted\n",
  );
}

function reportBeforeCommit(writeErr, message) {
  writeErr(`release: error: ${message}\n`);
  writeErr(
    "release: version edits and staged changes may remain for inspection; no commit, tag, or push was attempted\n",
  );
}

function readStagedJson(run, path) {
  const result = run("git", ["show", `:${path}`]);
  if (result.status !== 0) {
    return {
      ok: false,
      message: `cannot read staged ${path}: ${result.stderr.trim() || `git show exited ${result.status}`}`,
    };
  }
  try {
    return { ok: true, value: JSON.parse(result.stdout) };
  } catch (error) {
    return { ok: false, message: `cannot parse staged ${path}: ${error.message}` };
  }
}

/** Verify the index and working manifests before allowing a commit. */
function verifyStagedManifests(run, version) {
  const staged = run("git", ["diff", "--cached", "--name-only", "-z"]);
  if (staged.status !== 0) {
    return {
      ok: false,
      message: `cannot verify staged paths: ${staged.stderr.trim() || `git diff exited ${staged.status}`}`,
    };
  }
  const stagedPaths = staged.stdout.split("\0").filter(Boolean).sort();
  const expectedPaths = ["package-lock.json", "package.json"];
  if (
    stagedPaths.length !== expectedPaths.length ||
    stagedPaths.some((path, index) => path !== expectedPaths[index])
  ) {
    return {
      ok: false,
      message:
        `staged paths must be exactly ${expectedPaths.join(", ")}; found: ` +
        (stagedPaths.join(", ") || "(none)"),
    };
  }

  const packageJson = readStagedJson(run, "package.json");
  if (!packageJson.ok) return packageJson;
  if (packageJson.value?.version !== version) {
    return { ok: false, message: `staged package.json version must be ${version}` };
  }

  const packageLock = readStagedJson(run, "package-lock.json");
  if (!packageLock.ok) return packageLock;
  if (packageLock.value?.version !== version) {
    return { ok: false, message: `staged package-lock.json version must be ${version}` };
  }
  if (packageLock.value?.packages?.[""]?.version !== version) {
    return {
      ok: false,
      message: `staged package-lock.json packages[""] version must be ${version}`,
    };
  }

  // The working files must equal the staged blobs. Together with the staged
  // version checks above, this verifies both working manifest versions too.
  const unstaged = run("git", ["diff", "--quiet", "--", "package.json", "package-lock.json"]);
  if (unstaged.status === 1) {
    return { ok: false, message: "working manifests differ from staged manifests" };
  }
  if (unstaged.status !== 0) {
    return {
      ok: false,
      message:
        `cannot compare working and staged manifests: ` +
        (unstaged.stderr.trim() || `git diff exited ${unstaged.status}`),
    };
  }

  return { ok: true };
}

/**
 * CLI entry point. `deps` is the test seam: pass a mock `run` (and optionally
 * `readPackageJson`, `prompt`, `isInteractive`, `input`, `stdout`, `stderr`)
 * for deterministic tests. In normal use, both stdin and stdout must be TTYs.
 *
 * @returns {Promise<number>} process exit code
 */
export async function main(argv, deps = {}) {
  const run = deps.run ?? defaultRun;
  const readPackageJson = deps.readPackageJson ?? defaultReadPackageJson;
  const input = deps.input ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const isInteractive = deps.isInteractive ?? (input.isTTY === true && stdout.isTTY === true);
  const prompt = deps.prompt ?? ((question) => defaultPrompt(question, { input, output: stdout }));
  const writeOut = (text) => stdout.write(text);
  const writeErr = (text) => stderr.write(text);

  const parsed = parseArgs(argv);
  if (parsed.help) {
    writeOut(USAGE);
    return EXIT_OK;
  }
  if (parsed.error) {
    writeErr(`release: error: ${parsed.error}\n\n${USAGE}`);
    return EXIT_USAGE;
  }

  const { version, dryRun } = parsed;
  if (!parseVersion(version)) {
    writeErr(
      `release: error: invalid version "${version}": expected stable X.Y.Z ` +
        "(no \"v\" prefix, no prerelease or build metadata)\n",
    );
    return EXIT_USAGE;
  }

  let pkg;
  try {
    pkg = readPackageJson();
  } catch (error) {
    writeErr(`release: error: cannot read package.json: ${error.message}\n`);
    return EXIT_FAIL;
  }
  const packageName = pkg?.name;
  const currentVersion = pkg?.version;
  if (typeof packageName !== "string" || !parseVersion(currentVersion)) {
    writeErr("release: error: package.json must contain a valid string name and X.Y.Z version\n");
    return EXIT_FAIL;
  }

  if (compareVersions(version, currentVersion) <= 0) {
    writeErr(
      `release: error: target version ${version} must be newer than current version ${currentVersion}\n`,
    );
    return EXIT_USAGE;
  }

  writeOut(
    `release: ${packageName} ${currentVersion} -> ${version}${dryRun ? " (dry-run)" : ""}\n`,
  );

  const log = (check) => writeOut(`preflight: ${check} ... ok\n`);
  const result = preflight({ run, version, packageName, log });
  if (!result.ok) {
    writeErr(`release: preflight failed: ${result.message}\n`);
    return EXIT_FAIL;
  }

  if (dryRun) {
    printPlan(writeOut, packageName, version, { dryRun: true });
    return EXIT_OK;
  }

  if (!isInteractive) {
    writeErr(
      "release: error: real mode requires an interactive TTY on stdin and stdout; " +
        "stopping before npm version\n",
    );
    writeErr("release: no files, refs, or registry state were modified; use --dry-run for a read-only plan\n");
    return EXIT_FAIL;
  }

  writeOut(`release: preflight passed; starting local release phase for ${version}\n`);
  for (const step of localPhaseSteps(version)) {
    writeOut(`release: running: ${formatStep(step)}\n`);
    const stepResult = run(step.cmd, step.args, { inheritStdio: true });
    if (stepResult.status !== 0) {
      writeErr(`release: step failed (exit ${stepResult.status}): ${formatStep(step)}\n`);
      writeErr(
        "release: version edits may remain for inspection; no git add, commit, tag, or push was attempted\n",
      );
      return EXIT_FAIL;
    }
  }

  writeOut(`release: local phase complete for ${packageName}@${version}\n`);
  const manifestDiff = run("git", ["diff", "--", "package.json", "package-lock.json"]);
  if (manifestDiff.status !== 0) {
    reportWithoutGitMutation(
      writeErr,
      `cannot obtain manifest diff: ${manifestDiff.stderr.trim() || `git diff exited ${manifestDiff.status}`}`,
    );
    return EXIT_FAIL;
  }
  writeOut("release: manifest diff from git diff -- package.json package-lock.json:\n");
  writeOut(manifestDiff.stdout);
  if (manifestDiff.stdout !== "" && !manifestDiff.stdout.endsWith("\n")) writeOut("\n");
  writeOut("release: end manifest diff\n");
  writeOut(`release: target version: ${packageName}@${version}\n`);
  writeOut("release: exact confirmation authorizes only this sequence:\n");
  writeOut("  - stage exactly package.json and package-lock.json, then verify staged paths and manifest versions\n");
  writeOut(`  - create commit Release ${version}, record its SHA, and push origin ${MAIN_REFSPEC}\n`);
  writeOut(
    `  - create lightweight tag ${version} at that SHA and push origin refs/tags/${version}\n`,
  );
  writeOut(
    "release: the pushes update origin; the tag may trigger the staging workflow, but npm publication still requires manual approval\n",
  );

  let confirmation;
  try {
    confirmation = await prompt(`release: type the exact version ${version} to continue: `);
  } catch (error) {
    reportWithoutGitMutation(writeErr, `confirmation prompt failed: ${error.message ?? error}`);
    return EXIT_FAIL;
  }
  if (confirmation !== version) {
    reportWithoutGitMutation(
      writeErr,
      confirmation === null
        ? "confirmation ended at EOF; the exact version was not entered"
        : "confirmation rejected; the exact version was not entered (input did not match the target)",
    );
    return EXIT_FAIL;
  }

  writeOut(`release: running: git add -- package.json package-lock.json\n`);
  const add = run("git", ["add", "--", "package.json", "package-lock.json"], {
    inheritStdio: true,
  });
  if (add.status !== 0) {
    reportBeforeCommit(writeErr, `git add failed (exit ${add.status})`);
    return EXIT_FAIL;
  }

  const verification = verifyStagedManifests(run, version);
  if (!verification.ok) {
    reportBeforeCommit(writeErr, verification.message);
    return EXIT_FAIL;
  }
  writeOut(`release: staged paths and staged/working manifest versions verified for ${version}\n`);

  const commitCommand = { cmd: "git", args: ["commit", "-m", `Release ${version}`] };
  writeOut(`release: running: ${formatStep(commitCommand)}\n`);
  const commit = run(commitCommand.cmd, commitCommand.args, { inheritStdio: true });
  if (commit.status !== 0) {
    writeErr(`release: error: git commit failed (exit ${commit.status})\n`);
    writeErr(
      "release: no tag or push was attempted; version edits, staged changes, or a local commit may remain; " +
        "inspect git status and git log -1 before taking any further action\n",
    );
    return EXIT_FAIL;
  }

  const head = run("git", ["rev-parse", "HEAD"]);
  const commitSha = head.stdout.trim();
  if (head.status !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commitSha)) {
    writeErr(
      `release: error: cannot resolve release commit SHA: ${head.stderr.trim() || "invalid or empty git rev-parse output"}\n`,
    );
    writeErr(
      "release: no tag or push was attempted; the local commit may remain; " +
        "inspect git status and git log -1 before taking any further action\n",
    );
    return EXIT_FAIL;
  }
  writeOut(`release: release commit SHA: ${commitSha}\n`);

  writeOut(`release: running: git push origin ${MAIN_REFSPEC}\n`);
  const pushMain = run("git", ["push", REMOTE, MAIN_REFSPEC], { inheritStdio: true });
  if (pushMain.status !== 0) {
    writeErr(`release: error: git push origin ${MAIN_REFSPEC} failed (exit ${pushMain.status})\n`);
    writeErr(
      `release: no tag was created or pushed; local commit ${commitSha} remains; ` +
        `inspect git status, git log -1, and git ls-remote origin ${MAIN_REF}, then resolve the push failure manually; ` +
        "no automatic rollback was performed\n",
    );
    return EXIT_FAIL;
  }

  writeOut(`release: running: git tag ${version} ${commitSha}\n`);
  const tag = run("git", ["tag", version, commitSha], { inheritStdio: true });
  if (tag.status !== 0) {
    writeErr(`release: error: lightweight tag creation failed for ${version} (exit ${tag.status})\n`);
    writeErr(
      `release: main was pushed with explicit refspec ${MAIN_REFSPEC} and local commit ${commitSha} remains; a local tag may remain, but no tag push was attempted; ` +
        `inspect git log -1 and git show-ref --verify refs/tags/${version}; ` +
        "recover manually without deleting or moving refs automatically\n",
    );
    return EXIT_FAIL;
  }
  writeOut(`release: created lightweight tag ${version} at ${commitSha}\n`);

  const tagRef = `refs/tags/${version}`;
  writeOut(`release: running: git push origin ${tagRef}\n`);
  const pushTag = run("git", ["push", REMOTE, tagRef], { inheritStdio: true });
  if (pushTag.status !== 0) {
    writeErr(`release: error: tag push failed for ${tagRef} (exit ${pushTag.status})\n`);
    writeErr(
      `release: main was pushed with explicit refspec ${MAIN_REFSPEC}; local commit and tag remain (${commitSha}, ${version}); remote tag state is uncertain; ` +
        `inspect git show-ref --verify ${tagRef}, git ls-remote origin ${tagRef}, and the workflow. ` +
        "The script stopped without automatic retry, ref deletion, or ref movement; " +
        `after verifying remote state, manually push only ${tagRef} if appropriate\n`,
    );
    return EXIT_FAIL;
  }

  writeOut(`release: pushed origin ${MAIN_REFSPEC} and ${tagRef}\n`);
  writeOut(`release: commit SHA: ${commitSha}\n`);
  writeOut(`release: exact tag: ${version}\n`);
  writeOut("release: Git release complete; the package is not published yet\n\n");
  writeOut("Next manual steps:\n");
  writeOut(
    `  1. Monitor the tag-triggered npm publish workflow for ${version} until the verify and publish jobs finish.\n`,
  );
  writeOut(
    "  2. Find the staged package ID in the publish-job log or stage list, then review its metadata and downloaded tarball.\n",
  );
  writeOut(
    "  3. After review, complete interactive npm approval with 2FA. Only then verify that the version is publicly available.\n",
  );
  return EXIT_OK;
}

const invokedAsScript = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
})();

if (invokedAsScript) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`release: unexpected failure: ${error.message ?? error}\n`);
    process.exitCode = EXIT_FAIL;
  }
}
