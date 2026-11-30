# Changelog

All notable changes to this project are documented here. This project follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `taskhand-wave record`: registers a wave dispatched outside the runner, with `--base`, `--backend` (default `external`), `--units unit=sha,…`, `--task-ids unit=id,…`, and `--rework`.
- `taskhand-wave verify --prepare`: writes the verifier order and pending snapshot to state and returns `manual_dispatch_required` for dispatching the verifier yourself.
- `extraFilesReason`: raises a unit's compiled order limit from 4 files to 6; rework orders get the same extended limit.
- `order-check.mjs --max-files <n>`: overrides the default 4-file limit for both iLang and legacy Markdown orders.

### Changed

- `check --wave <id>` skips history waves already recorded as `integrated`, so a later wave of a partially integrated plan still checks.
- `verify --verdict` / `--verdict-file` accepts `--commits unit=sha,…` to refresh the pending per-unit heads before a verdict produced elsewhere is applied.

## [0.2.0] - 2026-11-29

### Added

- `scripts/taskhand-wave.mjs`: declarative wave orchestration with `check`, `dispatch`, `verify`, `rework`, `integrate`, and `status`.
- Wave plans run up to five units in parallel, each in its own git worktree, with enforced disjoint `writeFiles` scopes.
- Deterministic plan gates: dependency-cycle detection, write-path overlap rejection, single-unit exemption reasons, read-only dimension sharding, and compiled-order linting.
- `scripts/taskhand-roles.mjs` and `roles/`: four canonical role cards (`scout`, `builder`, `verifier`, `releaser`) with aliases, read-only flags, boundaries, and report requirements.
- Per-role model resolution through `TASKHAND_WORKER_MODEL`, `TASKHAND_VERIFIER_MODEL`, and `TASKHAND_HARD_MODEL`.
- `scripts/taskhand-verify.mjs`: verifier-order compiler with bounded diff digests, verdict parsing, and a rework planner capped at two rounds.
- Cross-model verification gate before integration, with `verify_required` and `verify_stale` stages and a `--skip-verify` escape hatch.
- Integration gates for dirty worktrees, empty commits, out-of-scope writes, rubric failures, merge conflicts, and a failing `postCheck`.
- Post-integration cleanup of unit worktrees and branches, resumable through the `cleanup_pending` state.
- iLang v5.0 work orders with the vendored grammar validator; legacy Markdown orders remain supported.
- `TASKHAND_HOME` override for state, logs, configuration, wave state, and worktrees.

### Changed

- Work-order checks now accept iLang v5.0 documents and keep the legacy section format as a fallback.
- Documentation covers the wave lifecycle, role cards, the two order formats, and the new environment variables.

## [0.1.0] - 2026-11-29

### Added

- `scripts/taskhand.mjs`: single-order `dispatch`, `note`, and `log` commands for headless Claude Code workers in isolated git worktrees.
- `scripts/taskhand-guard.mjs`: `PreToolUse` hook that splits compound bash commands and blocks force push, branch deletion, credential access, package publishing, and destructive file operations.
- `scripts/order-check.mjs`: work-order sanity check for size limits, machine-checkable acceptance criteria, and sequential-step phrases.
- Channel and engine fallback across a local gateway, an alternate keychain key, and a primary Anthropic-compatible endpoint.
- JSON dispatch envelopes with session id, token usage, engine, channel, steps, and duration.
- Evidence-based acceptance: workers propose `::EVIDENCE` lines; the orchestrator verifies the commands and the diff.
- `SKILL.md` manifest for installing the repository as a Claude Code skill.
