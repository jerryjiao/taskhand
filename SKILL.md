---
name: taskhand
description: Dispatch orders to headless Claude Code workers in isolated git worktrees, with guard rails, role cards, evidence-based acceptance and wave orchestration. Use when work spans files or needs tests, builds, sweeps, research, merges, pushes or deploys. Waves run up to five disjoint units in parallel, verify separately, rework twice at most, integrate after the gate. Tiny one-line edits are faster done directly.
---

# taskhand

One order uses `scripts/taskhand.mjs`; a wave plan uses `scripts/taskhand-wave.mjs`. Get the live surface from:

```bash
node scripts/taskhand.mjs help
node scripts/taskhand-wave.mjs help
node scripts/taskhand-wave.mjs schema
node scripts/taskhand-wave.mjs template
```

## Choose the path

- **One order**: one coherent change, or a sweep/inventory that needs one worker.
- **Wave**: two or more units that can run in parallel on disjoint files, or a sequence of such waves. Waves are the default for multi-file work; the runner enforces the write-scope split, adds an independent verifier, and bounds rework.
- A one-unit wave needs `singleUnitReason` plus a note; otherwise use the single-order path for a micro-fix, a serial dependency, a release merge, or a wave-0 contract.

## Judgement calls

- Split a file over 500 lines before editing it.
- Keep work balanced inside a wave: the heaviest unit may not exceed 3x the lightest.
- Put fast units and slow units in separate waves instead of stalling the whole wave.
- Write `dependsOn: []` explicitly when a wave has no dependency; independent units may also declare `dependsOnUnits`.
- Merge early: `verify --units` and `integrate --units` take the units that are ready.
- Two rework rounds and still failing: `note --kind takeover` and do it yourself.
- Ask the user before any irreversible action: pushing a shared branch, publishing, submitting, mass messaging, paying.

## Order shape

Orders are iLang v5.0 and are enforced by `order-check.mjs`; `template` prints a full one. Blocks: `::OBJECTIVE`, `::MODULE{FILES}`, `::MODULE{REQUIRE}`, `::BOUNDARY`, `::RUBRIC` (`check:cmd|run:"…"|expect:0`), `::MODULE{REPORT}`. `dispatch` health-checks every new order (at most 3 requirements, 4 files, and at least 1 command rubric) and exits 2 with the problem list; `--skip-check` overrides. Untrusted material goes in a `::UNTRUSTED{…}` block. Legacy Markdown orders (`# Goal`, `# Files`, `# Requirements`, `# Off-limits`, `# Acceptance`, `# Report`) are still accepted.

## Wave lifecycle

`check` → `dispatch` → `verify` → (`rework`) → `integrate`, plus `record` for waves dispatched outside the runner and `status`. `check` validates the plan and exits 2 with problems. `dispatch` refuses until upstream waves integrate (`--force` overrides) and runs units in parallel, one worktree each. `verify` preflights each unit, compiles a read-only verifier order and returns a verdict. `rework` re-pins the rejected commits; two rounds maximum, then `takeover_required`. `integrate` re-runs rubrics, merges accepted heads, runs `postCheck`, then cleans worktrees.

## Dispatch one order

`dispatch --cwd <worktree> --prompt-file <task.md> --task <label> --unit <n>` returns JSON (`ok`, `sessionId`, `response`, `steps`, `error`). `--resume <sessionId>` continues a failed or reworked order. The claude run is sandboxed: isolated config, an appended worker prompt, denied dangerous tools, and the `taskhand-guard.mjs` hook. `ok:false` means engines and channels are exhausted; stop and tell the user.

Run the acceptance commands in the worktree yourself and read the diff. Merge the branch, then `note --kind publish`; on failure `--kind rollback` and a revert order.
