# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
once a first release ships.

## [Unreleased]

Typeover is in initial development. No version has been released yet — nothing here is
installable from the Chrome Web Store or as a tagged build. This section will be renamed to
the first version number at launch.

### Added

- Turborepo + pnpm workspace scaffold (`apps/`, `packages/`).
- Shared strict TypeScript config (`@typeover/tsconfig`).
- Shared Biome lint/format config (`@typeover/biome-config`).
- License (`GPL-3.0-or-later`) and initial governance documents (this file, `README.md`,
  `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `PRIVACY.md`,
  `FONT-LICENSING.md`).
- Placeholder landing/legal static site under `apps/web`.
- Placeholder `@typeover/core` package boundaries (`capture/`, `apply/`, `fonts/`,
  `tokens/`, `types/`) — implementations land in later milestones.
