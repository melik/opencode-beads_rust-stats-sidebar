# Releasing (maintainers only)

Internal runbook for the staged npm release. This file lives only in the
repository: the `files` whitelist in `package.json` excludes `docs/`, so it is
not part of the published npm tarball. Do not move this material into
`README.md` or `README.ru.md`, which are published to npm.

## 1. Prepare the version

Update the version in `package.json` and `package-lock.json` together:

```sh
npm version 1.3.0 --no-git-tag-version
```

`--no-git-tag-version` skips the automatic git commit and tag so you can commit
the version bump yourself.

Commit the change, then create and push a tag that exactly equals
`package.json`'s `version`: `1.3.0`, not `v1.3.0`. The verify job fails the
release if the tag and the package version differ.

```sh
git tag 1.3.0
git push origin 1.3.0
```

## 2. What happens after the tag push

Pushing the tag triggers `.github/workflows/npm-publish.yml`:

1. **verify job**: checks npm version and tag/version match, then runs
   `npm ci`, `npm test`, `npm run typecheck`, and `npm pack`. The resulting
   tarball is uploaded as a workflow artifact.
2. **publish job**: downloads that exact tarball artifact from the verify job
   (it does not rebuild or repack the package), authenticates to npm via OIDC
   (no stored npm token), and runs `npm stage publish` on the tarball.

After the publish job completes, the release is staged, not published.

## 3. Approval gate

The publish job runs in the GitHub Environment `npm-release`. Currently no
additional GitHub required reviewers are configured on that environment; the
human release gate is the npm-side approval with interactive 2FA described
below. (If required reviewers are added to the environment later, they only
control who can run the publish job; the npm approval step remains required.)

The staged version is **not public** until it is approved. Rejecting it cancels
the release before publication.

## 4. Review, approve, or reject the staged release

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

## 5. Verify the release

Only after approval, check that the version is public:

```sh
npm view opencode-beads_rust-stats-sidebar@1.3.0 version
```

It must print exactly `1.3.0`. Before approval this version is not publicly
available on the registry.
