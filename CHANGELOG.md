# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.4.0] - 2026-12-10

### Changed

- The `In progress` and `Blocked` statistics rows are now hidden when their counts are zero.

### Removed

- Removed the `Total tasks` summary row and its unused localization strings.

## [1.3.1] - 2026-12-06

### Fixed

- Removed the extra top padding above the sidebar plugin block so it no longer renders a blank line before the "Beads" heading.

## [1.3.0] - 2026-12-06

### Added

- Configurable sidebar placement via a dedicated `beads_rust-stats-sidebar.json` file, read from the project (`.opencode/`) or the global OpenCode config directory; the two files are never merged.
- A boolean `renderAfterSidebar` option: `false` (or a missing key) appends the block inside the existing `sidebar.content` slot, while `true` places it immediately after `sidebar.content`.
- A warning toast with a safe fallback to appending when the selected config file is invalid or unreadable; an invalid project file does not fall back to the global file.
- Re-reading and applying the placement configuration on `/reload`, without restarting the TUI.
