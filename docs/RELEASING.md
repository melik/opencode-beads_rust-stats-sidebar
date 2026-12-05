# Bumping the package version

The version is bumped with a single `npm version` command. It updates the
`version` field in `package.json` and `package-lock.json` and, by default,
creates a Git commit and a `v<version>` tag for the new version.

## Release tag format

In this repository, the release tag must use the `v<version>` form, where
`<version>` exactly matches the `version` field in `package.json`. The publish
workflow requires this exact match. By default, npm adds the `v` prefix, so
`npm version` creates the required tag without additional options.

## Commands

All examples start with a hypothetical version of `1.2.2`.

Patch (`1.2.2` -> `1.2.3`):

```sh
npm version patch
```

Minor (`1.2.2` -> `1.3.0`):

```sh
npm version minor
```

Major (`1.2.2` -> `2.0.0`):

```sh
npm version major
```

## Alternative without a commit or tag

If you only need to change the files, without a Git commit or tag:

```sh
npm version patch --no-git-tag-version
```

This command updates `package.json` and `package-lock.json` but creates
neither a commit nor a tag. It does not create a release tag, so for
publishing you will have to create the tag manually in the `v<version>` form,
with `<version>` exactly equal to the package version.
