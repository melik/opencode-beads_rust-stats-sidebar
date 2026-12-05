# Releasing (maintainers only)

Internal runbook for the staged npm release. This file and the release CLI
under `scripts/` live only in the repository: the `files` whitelist in
`package.json` excludes `docs/` and `scripts/`, so neither is part of the
published npm tarball. Do not move this material into `README.md` or
`README.ru.md`, which are published to npm.

## 1. Prerequisites

The release CLI checks most of these itself and refuses to continue when one
fails, but confirm them before you start:

- You are on `main` in a clean work tree: no uncommitted changes and no
  untracked files (`git status --porcelain --untracked-files=normal` prints
  nothing).
- Local `HEAD` matches the live `origin/main` exactly. The CLI compares them
  with `git ls-remote` (it never runs `git fetch`), so pull or push first if
  they differ.
- The target version is stable `X.Y.Z`: numeric only, no `v` prefix, no
  prerelease or build metadata, and newer than the current `package.json`
  version.
- No local or remote git tag named `X.Y.Z` exists, and `X.Y.Z` is not already
  published on the public npm registry. The CLI checks
  `registry.npmjs.org` directly and treats only a definite registry E404 as
  "available"; network or other registry errors fail closed.
- You have network access to GitHub and the npm registry, working git push
  credentials, and permission to push both `main` and tags under the
  repository rulesets.
- For the post-release steps: a recent npm locally (the workflow requires
  npm >= 11.15.0; `npm stage` commands need a comparable version).

## 2. Dry-run

Always start with a dry-run:

```sh
npm run release -- 1.3.0 --dry-run
```

The dry-run is strictly read-only. It performs the live preflight against
`origin` and the public npm registry, but it does not run the local checks
(`npm version`, `npm ci`, `npm test`, `npm run typecheck`,
`npm pack --dry-run`) and it never modifies files, git refs, or registry
state. It prints the full ordered release plan, including the future commit,
pushes, and tag, so review the plan before continuing.

## 3. Run the release

```sh
npm run release -- 1.3.0
```

Real mode requires an interactive terminal on stdin and stdout. The CLI:

1. Re-runs the full preflight from section 1.
2. Runs the local checks in order: `npm version 1.3.0
   --no-git-tag-version`, `npm ci`, `npm test`, `npm run typecheck`, and
   `npm pack --dry-run`.
3. Prints the manifest diff (`git diff -- package.json package-lock.json`)
   and the exact git sequence it is about to run.
4. Asks you to type the exact target version. Only an exact `1.3.0` match
   authorizes the git mutations; there is no `y`/`yes` substitute, and EOF or
   any other input aborts without mutations.
5. Stages exactly `package.json` and `package-lock.json`, verifies the staged
   paths and that the staged and working manifest versions all equal the
   target, commits `Release 1.3.0`, and records the commit SHA.
6. Pushes `origin refs/heads/main:refs/heads/main`, creates the lightweight
   tag `1.3.0` at the recorded SHA, and pushes exactly
   `origin refs/tags/1.3.0`.

The CLI stops there. It never runs `npm publish` or any `npm stage` command
and never handles OTP codes: reviewing the tag-triggered workflow and
approving the staged package remain manual (sections 5-8).

## 4. Failure and partial states

The CLI stops at the first failure. It never rolls back, resets, cleans,
retries, deletes refs, or force-pushes, so a failure can leave partial state:

- A failed local check after `npm version` (for example `npm test`) leaves
  the version edits in `package.json` and `package-lock.json`; no commit,
  tag, or push was attempted.
- A failed staged-path or manifest verification stops before the commit;
  staged changes may remain.
- A failed commit can leave staged changes or a local commit.
- A failed `main` push leaves the release commit local and no tag was
  created.
- A failed tag creation leaves `main` pushed with the release commit in
  place.
- A failed tag push leaves `main` pushed and the local commit and tag in
  place; the remote tag state is uncertain.

Stop and inspect before doing anything else: `git status`, `git log -1`,
`git show-ref --verify refs/tags/<version>`, `git ls-remote origin`, and the
workflow run. Do not blindly rerun the CLI, force-push, or delete refs to
"repair" a partial state; recover manually from what you actually find.

## 5. What happens after the tag push

Pushing the tag triggers `.github/workflows/npm-publish.yml`:

1. **verify job**: checks npm version and tag/version match, then runs
   `npm ci`, `npm test`, `npm run typecheck`, and `npm pack`. The resulting
   tarball is uploaded as a workflow artifact.
2. **publish job**: downloads that exact tarball artifact from the verify job
   (it does not rebuild or repack the package), authenticates to npm via OIDC
   (no stored npm token), and runs `npm stage publish` on the tarball.

After the publish job completes, the release is staged, not published.

## 6. Approval gate

The publish job runs in the GitHub Environment `npm-release`. Currently no
additional GitHub required reviewers are configured on that environment; the
human release gate is the npm-side approval with interactive 2FA described
below. (If required reviewers are added to the environment later, they only
control who can run the publish job; the npm approval step remains required.)

The staged version is **not public** until it is approved. Rejecting it cancels
the release before publication.

## 7. Review, approve, or reject the staged release

Use a recent npm locally (the workflow requires npm >= 11.15.0; `npm stage`
commands need a comparable version).

Get the stage ID from the publish job log (the `npm stage publish` step prints
it) or from `npm stage list`:

```sh
npm stage list                    # list staged versions, find this release
npm stage view <stage-id>         # version and metadata of the staged package
npm stage download <stage-id>     # download the staged tarball for inspection
npm stage approve <stage-id>      # publish it to the registry
npm stage reject <stage-id>       # cancel it before publication
```

Inspect before approving:

- `npm stage view <stage-id>` shows the staged version and metadata. Confirm
  they match the intended release.
- `npm stage download <stage-id>` saves the exact tarball that will be
  published. List its contents with `tar -tzf <tarball>` or extract it to
  review the files.

Both `npm stage approve` and `npm stage reject` require interactive 2FA: run
them in a terminal and answer the prompt. Do not put OTP values on the command
line or in scripts. `npm stage list`, `view`, and `download` do not require
2FA.

## 8. Verify the release

Only after approval, check that the version is public:

```sh
npm view opencode-beads_rust-stats-sidebar@1.3.0 version
```

It must print exactly `1.3.0`. Before approval this version is not publicly
available on the registry.
