---
name: taskhand
description: Dispatch coding work orders and wave plans to headless Claude Code workers in isolated git worktrees, with guard rails, role cards, evidence-based verification, bounded rework, and wave orchestration. Use whenever the next step touches files: reading code, several files, tests or builds, sweeps, research, merges, pushes, deploys. A wave runs up to five disjoint units in parallel. Tiny edits are faster done directly.
---

# taskhand — dispatch orders and waves

- `node scripts/taskhand-wave.mjs help|schema|template` — wave plan schema, order templates, full flags.
- `node scripts/taskhand.mjs help` — single-order dispatch, note, log.

Operations only; when to dispatch and how to verify live in the project's own docs. Workers run headless `claude -p` by default; `--engine` forces zcode.

## Choose the path

- **One order**: one coherent change, or one sweep that needs a single worker.
- **Wave plan**: two or more units on disjoint files, or a sequence of such waves. The default for multi-file work. The runner enforces the write-scope split, adds a verifier pass, and bounds rework.
- A one-unit wave needs `singleUnitReason` (`wave0-contract`, `release-merge`, `micro-fix`, `serial-dep`) and a `singleUnitNote`; otherwise use one order.

## Plan judgments `check` cannot derive

- Balance work per unit within 3x; split a unit whose main file exceeds 500 lines before dispatch.
- Put fast and slow units in different waves so slow ones do not hold the gate.
- Declare `dependsOn: []` explicitly: omitting it defaults to the previous wave. Use `dependsOnUnits` for unit-level cross-wave dependencies.
- Read-only units set `allowEmptyDiff` and declare `inspectFiles`.
- `extraFilesReason` raises a unit's compiled file limit from 4 to 6.

## Run a wave

```
node scripts/taskhand-wave.mjs check|dispatch|verify|rework|integrate|status --plan wave-plan.json [--wave id]
```

- `check` exits 2 with the problem list; nothing is dispatched.
- `dispatch` refuses while an upstream wave is unintegrated; `--dry-run` shows backends, models, and scopes. Units run in parallel, each in its own worktree.
- `verify` compiles a read-only verifier order with a bounded diff digest and returns `verified`, `rework_required`, `verdict_invalid`, or `verify_dispatch`. `--units unit=sha,…` accepts heads located externally.
- `integrate --units unit=sha,…` merges early-accepted heads without waiting for the whole wave. `--skip-verify` is the explicit escape hatch.
- `rework` requires a rejected verdict and builds one order per rejected unit. Two rounds maximum, then `takeover_required` — do it yourself.

State: `$TASKHAND_HOME/waves/<planId>.json`; worktrees `$TASKHAND_HOME/wt`.

## Verify and publish

Worker evidence is a proposal: run each RUBRIC command yourself and read `git diff`. A verifier fix item must cite `file:line` or a real path; `auditVerdictEvidence` flags rejected items that do not. After acceptance, merge, then note every external result. Pushing, publishing, deploying, app-store submission, and payment ask the human first; order boundaries are the second net, not the first.
