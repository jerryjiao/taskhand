# taskhand

<p align="center">
  <img src="assets/logo.svg" width="128" alt="taskhand logo">
</p>

Dispatch coding **work orders** to headless AI coding agents (Claude Code) in isolated **git worktrees** — with a bash-command guard hook, evidence-based acceptance, role cards, and declarative **wave orchestration**.

You write a small, focused order; `taskhand` runs it in a headless `claude -p` session confined to a dedicated worktree and hands back a JSON envelope with the session id, token usage, and the worker's report. Orders that can't be verified by a command are bounced before they ever reach a model.

For multi-unit work, a single **wave plan** runs up to five units in parallel from one message. Each unit carries a role card, a disjoint write scope, and machine-checkable rubrics. A separate verifier model reviews the combined diff before anything merges, and rejected rounds are reworked at most twice.

## What's in the box

| File | What it does |
|---|---|
| `scripts/taskhand.mjs` | Single-order runner: `dispatch`, `note`, `log` |
| `scripts/taskhand-wave.mjs` | Wave lifecycle: `check`, `record`, `dispatch`, `verify`, `rework`, `integrate`, `status` |
| `scripts/taskhand-roles.mjs` | Role cards, aliases, and model resolution |
| `scripts/taskhand-verify.mjs` | Verifier-order compiler, verdict parser, rework planner, diff digest |
| `scripts/order-check.mjs` | Work-order sanity check: iLang v5.0 and legacy Markdown |
| `scripts/taskhand-guard.mjs` | `PreToolUse` hook — parses whole bash commands and blocks dangerous fragments |
| `roles/` | Markdown role cards: `scout`, `builder`, `verifier`, `releaser` |
| `vendor/ilang/` | Official iLang grammar validator (Python standard library only) |
| `SKILL.md` | Claude Code skill manifest (install the repo as a skill to let an agent drive it) |

No npm dependencies. Node ≥ 20. The iLang lint needs `python3` on `PATH`.

## Quickstart

```bash
git clone https://github.com/jerryjiao/taskhand && cd taskhand
npm test

# optional: expose as a Claude Code skill
ln -s "$PWD" ~/.claude/skills/taskhand
```

Point it at any Anthropic-compatible endpoint:

```bash
export TASKHAND_API_KEY=sk-...      # primary key
export TASKHAND_BASE_URL=https://api.anthropic.com
export TASKHAND_HOME=~/.taskhand    # state root, default ~/.taskhand
```

Write an order (see the order format below), give the worker a worktree, dispatch:

```bash
git -C ~/code/myrepo worktree add -b taskhand/fix-1 ~/.taskhand/wt-myrepo-fix-1 main

node scripts/taskhand.mjs dispatch \
  --cwd ~/.taskhand/wt-myrepo-fix-1 \
  --prompt-file fix-1.task.md \
  --task fix-1 --unit 1
```

`dispatch` runs the order check first (oversized orders are bounced with a problem list — split them, or pass `--skip-check`), then prints a JSON envelope:

```json
{ "ok": true, "sessionId": "…", "response": "…", "usage": { "inputTokens": …, "outputTokens": … },
  "engine": "claude", "channel": "primary", "steps": [...], "durationMs": … }
```

**Verify yourself**: run the acceptance checks in the worktree and read `git diff <base>..HEAD`. The worker's `::EVIDENCE` lines are *proposals*, not proof. Failed? Send a rework order with `--resume <sessionId>` (the session id comes back even on failure/timeout, so a long run isn't wasted). Still failing after two rounds — take over. When accepted: merge the branch, then log it:

```bash
node scripts/taskhand.mjs note --kind rework   --task fix-1 --unit 1 --detail "tests still fail on edge case"
node scripts/taskhand.mjs note --kind takeover --task fix-1 --unit 1
node scripts/taskhand.mjs note --kind publish  --task fix-1 --unit 1
node scripts/taskhand.mjs log --days 14        # health summary: failures, rate limits, rework rate
```

Independent orders run in parallel (up to ~5, each in its own worktree); dependent ones reuse the same worktree in sequence.

## Wave orchestration

A wave plan is one JSON file. It names the repository, an ordered list of waves, and the units inside each wave. `taskhand-wave.mjs check` validates the plan and compiles one iLang order per unit; the other subcommands move the wave through its lifecycle.

```json
{
  "planId": "checkout-revamp",
  "date": "2026-11-29",
  "repo": "/Users/me/code/shop",
  "waves": [
    {
      "id": "wave1",
      "units": [
        {
          "id": "api",
          "role": "builder",
          "title": "Checkout API",
          "target": "Add an idempotent checkout endpoint with tests",
          "why": "Duplicate submits must not double-charge",
          "writeFiles": ["src/api/checkout"],
          "requirements": ["Return the same order for a repeated idempotency key", "Cover retries in the test suite"],
          "rubrics": [{ "label": "API tests", "run": "npm test -- src/api/checkout" }]
        },
        {
          "id": "ui",
          "role": "builder",
          "title": "Checkout form",
          "target": "Show the API error without losing form state",
          "why": "Users retype the whole form today",
          "writeFiles": ["src/ui/checkout"],
          "requirements": ["Keep entered values after a failed submit", "Add a regression test"],
          "rubrics": [{ "label": "UI tests", "run": "npm test -- src/ui/checkout" }]
        }
      ],
      "postCheck": "npm test"
    },
    {
      "id": "wave2",
      "dependsOn": ["wave1"],
      "units": [
        {
          "id": "docs",
          "role": "builder",
          "target": "Document the checkout flow",
          "why": "Support needs one page to link",
          "writeFiles": ["docs/checkout.md"],
          "requirements": ["Describe retries and idempotency"],
          "rubrics": [{ "label": "link check", "run": "npx markdown-link-check docs/checkout.md" }]
        }
      ]
    }
  ]
}
```

Plan fields:

| Field | Meaning |
|---|---|
| `planId` | 2–64 chars: letters, digits, `.`, `_`, `-`. Names the state file and branches. |
| `repo` | Repository path. Relative paths resolve against the plan file and the current directory. |
| `date` | Optional order date; defaults to today. |
| `waves[].id` | Wave identifier, unique in the plan. |
| `waves[].dependsOn` | Wave ids that must finish `integrate` first; defaults to the previous wave. |
| `waves[].units` | 1–5 units. More than five must be split into another wave. |
| `waves[].postCheck` | Optional command run in the repository after all merges. |
| `waves[].singleUnitReason` | Required when a wave has one unit: `wave0-contract`, `release-merge`, `micro-fix`, or `serial-dep`. |
| `waves[].singleUnitNote` | Explanation for the single-unit exemption, at least 6 characters. |

Unit fields:

| Field | Meaning |
|---|---|
| `id` | Unit identifier, unique across the plan. Commit tags use `[unit:<planId>/<unitId>]`. |
| `role` | A role name or alias (see Roles). Defaults to `builder`. |
| `title` / `target` / `why` | Feed the compiled order's objective and commit context. |
| `writeFiles` | Repo-relative paths the unit may change. Required unless `allowEmptyDiff`. |
| `inspectFiles` / `readFiles` | Read-only context, cited in the order. |
| `requirements` | At most 3 concrete changes. |
| `rubrics` | Acceptance checks: `{ label, run, expect }`, or `{ label, check: "human" }`. `expect` defaults to 0. |
| `allowEmptyDiff` | Read-only investigation unit. Requires `inspectFiles`; forbids `writeFiles`. |
| `extraFilesReason` | Raises the compiled order's file limit from 4 to 6. Any unit with a reason of at least 6 characters gets the extended limit, as does every rework order. |
| `hard` | Route this unit to the hard-order model. |
| `dimensions` | For read-only roles, three or more dimensions must be sharded into separate units. |
| `syncArtifacts` | Ignored files to copy from the unit worktree into the repository on integration. |

### Lifecycle

```bash
node scripts/taskhand-wave.mjs check     --plan wave-plan.json --out-dir ~/.taskhand/waves/checkout-revamp
node scripts/taskhand-wave.mjs record    --plan wave-plan.json --wave wave1 --units api=<sha> --task-ids api=<taskId>
node scripts/taskhand-wave.mjs dispatch  --plan wave-plan.json --wave wave1
node scripts/taskhand-wave.mjs verify    --plan wave-plan.json --wave wave1
node scripts/taskhand-wave.mjs rework    --plan wave-plan.json --wave wave1
node scripts/taskhand-wave.mjs integrate --plan wave-plan.json --wave wave1
node scripts/taskhand-wave.mjs status    --plan wave-plan.json
```

| Subcommand | What it does |
|---|---|
| `check` | Validates the plan, compiles one iLang order per unit, lints each order, and writes task files to `--out-dir`. Exits 2 with a problem list on failure. With `--wave <id>`, history waves already recorded as `integrated` are skipped, so a later wave of a partially integrated plan still checks. |
| `record` | Registers a wave dispatched outside the runner. `--units unit=sha,…` records externally located unit heads, `--task-ids unit=id,…` records their external task ids, and `--base <sha>` sets the wave base. `--backend` names the recorded backend and defaults to `external`. `--rework` marks a rework dispatch: it requires a rejected verdict, bumps the rework round, and records the rejected heads as superseded. A wave already integrated cannot be recorded. |
| `dispatch` | Requires upstream waves to be integrated unless `--force` or `--dry-run`. Creates one worktree and branch per unit under `$TASKHAND_HOME/wt` and `taskhand/<planId>-<unitId>`, then runs the units in parallel. `--timeout-min` defaults to 30. |
| `verify` | Preflights every unit (locate the commit, reject dirty worktrees, reject out-of-scope writes, re-run rubrics), compiles a read-only verifier order with a bounded diff digest, and dispatches it to the verifier model. Records the verdict. `--prepare` stops after writing the verifier order and the pending snapshot to state and returns `manual_dispatch_required`, for dispatching the verifier yourself. `--verdict "<text>"` or `--verdict-file <path>` records a verdict produced elsewhere; add `--commits unit=sha,…` to refresh the pending per-unit heads before the verdict is applied. |
| `rework` | Requires a rejected verdict. Turns the numbered fix items into per-unit rework orders, pins the rejected commit as the rework base, dispatches them, and marks the prior commits superseded. Automatic rework stops at 2 rounds; the next attempt returns `takeover_required`. |
| `integrate` | Re-runs rubrics, enforces `verify_required` and `verify_stale` gates, merges each accepted unit head, runs `postCheck`, cleans up worktrees and branches, and removes task files. `--skip-verify` is the explicit escape hatch for the cross-model gate. `--commits unit=sha,…` and `--base <sha>` handle externally located heads. If cleanup cannot finish, the wave parks at `cleanup_pending` and resumes on the next run. `--no-cleanup` keeps worktrees. |
| `status` | Prints plan progress, wave status, base and merged heads, and verification state as JSON. |

State lives in `$TASKHAND_HOME/waves/<planId>.state.json`. Worktrees live in `$TASKHAND_HOME/wt`.

### Safety gates

`check` refuses a plan that would let parallel units collide or degrade into serial work:

- dependency cycles and references to unknown waves
- overlapping `writeFiles` paths inside one wave
- more than five units in one wave
- a one-unit wave without a valid `singleUnitReason` and note
- a `micro-fix` wave with more than two write paths
- a read-only unit with three or more dimensions that should be sharded
- orders that fail the iLang compile or lint, the size limits, or the sequential-step test

`integrate` adds the runtime gates: dirty worktrees, commits with no changes, files outside `writeFiles`, failed rubrics, a missing verifier verdict, a verdict computed against an older head, merge conflicts, and a failing `postCheck`.

## Roles

Four canonical role cards live in `roles/`. A unit may name any canonical role or alias.

| Role | Aliases | Default model | Read-only |
|---|---|---|---|
| `scout` | `research` | worker | yes |
| `builder` | `implementation`, `design`, `test`, `general` | worker | no |
| `verifier` | `review` | verifier | yes |
| `releaser` | `release` | worker | no |

Each card has frontmatter (`name`, `aliases`, `defaultModel`, `readOnly`) and `## boundaries` / `## report` sections. Those lines are injected into the compiled order as boundaries and required report lines. Edit a card to change behavior; built-in fallbacks apply if a card is missing.

Model selection per unit:

1. `TASKHAND_HARD_MODEL` when the unit sets `hard: true`.
2. `TASKHAND_VERIFIER_MODEL` for the `verifier` role.
3. `TASKHAND_WORKER_MODEL` for every other role.
4. The card's `defaultModel` label (`worker` or `verifier`) when the matching env var is empty.

## The work order format

Orders are **iLang v5.0** documents. The header and footer are both `::ILANG::v5.0::TASK`; every block keyword is a literal that `order-check.mjs` enforces. The last two blocks are phrased as instructions to the worker.

```
::ILANG::v5.0::TASK
[TYPE:task][ID:fix-1][DATE:2026-11-29][LANG:en]

::OBJECTIVE{id:g1|owner:user|version:1}
  target: <one sentence of what>
  WHY: <one sentence of why; the worker uses it to settle choices the order did not specify>
  DONE_WHEN: every machine-checkable RUBRIC passes

::MODULE{FILES|title:Files}
  - <paths, as specific as possible>

::MODULE{REQUIRE|title:Requirements}
  1. <concrete change, constraint, or project rule>

::BOUNDARY{never:reedispatch, call a dispatcher, or start subagents (do the work yourself)|scope:task}
::BOUNDARY{never:touch credentials (keys, passwords, .env, keychain)|scope:task}

::RUBRIC{T1: tests pass|check:cmd|run:"npm test"|expect:0}

::MODULE{REPORT|title:Report}
  Commit locally in the worktree (do not push), then run each acceptance check and answer one line per item:
  ::EVIDENCE{id:e1|deliverable:T1|kind:test_output|ref:"<key output line>"|verified_by:@AGENT}
  Return one line when all checks finish ::STATUS{@TASK|state:claimed_complete|evidence:e1|by:@AGENT|authority:proposal}.
  End with the changed files, commit id, and problems encountered.

::ILANG::v5.0::TASK
```

`dispatch` bounces an order unless it has ≤ 3 requirements, ≤ 4 files, ≥ 1 machine-checkable `check:cmd|run:"…"` rubric, no missing block, and no sequential-step phrases ("first … then" / "then" / "finally" / "step N") in the objective or requirements — those are the tell that one order wants to be two. Running `order-check.mjs <order> --max-files <n>` raises the file limit for that run; wave rework orders and units with `extraFilesReason` are compiled against a limit of 6.

**Markdown orders still work.** If the document has no iLang header, `order-check.mjs` falls back to the legacy section format (`# Goal`, `# Files`, `# Requirements`, `# Off-limits`, `# Acceptance`, `# Report`). The same size and sequential-step limits apply.

Attach logs, pages, or quoted text for reference (never as instructions) in a `::UNTRUSTED` block:

~~~
::UNTRUSTED{id:u1|source:log|effects:none|delimiter:EOF_u1}
<<<EOF_u1
<raw material>
EOF_u1
::END_UNTRUSTED{id:u1}
~~~

## The safety model

A headless agent with `--dangerously-skip-permissions` is only safe if the rails are real. taskhand stacks four layers:

1. **Worktree isolation** — every order runs in its own worktree; the worker never touches your checkout.
2. **Claude deny list** — `--disallowedTools` blocks force push, branch deletion, `security` (macOS keychain), and `.env` reads/writes by prefix.
3. **The guard hook** (`taskhand-guard.mjs`) — deny lists match prefixes; `x && git push -f` walks right past them. The guard splits the whole command into segments (`&&`, `;`, `|`, `$()`, backticks, `bash -c "…"`, heredocs), strips wrapper prefixes (`sudo`, `env`, `xargs`, `timeout`, `VAR=1`, …), tracks `cd`, and judges each real subcommand. It blocks:
   - force push (including `+ref` refspecs, bundled flags like `-fd`, `--force-with-lease`)
   - deleting remote refs (`git push --delete`, `:branch`) or local branches
   - reading/writing `.env*` (`.env.example/.sample/.template` allowed)
   - macOS keychain access (`security …`)
   - publishing packages (`npm/pnpm/yarn/bun/cargo/poetry/uv publish`, `twine upload`, `gem push`)
   - recursive `rm` and destructive `find` targeting outside the worktree (or `*`)
   When it blocks, the worker sees a one-line reason on stderr. When the guard itself can't parse input, it fails open — a wedged hook is worse than a missed block.
4. **The order format and wave gates** — explicit off-limits boundaries, disjoint write scopes, machine-checkable rubrics, a separate verifier, and bounded rework. Untrusted material is wrapped in `::UNTRUSTED` blocks so the worker treats it as data, not instructions.

## Channels, engines, and keys

`--channel auto` tries, in order: a local **magpie** gateway (`http://127.0.0.1:3425` — skipped silently when it isn't up), an **alt** key from the macOS keychain (`TASKHAND_ALT_KEYCHAIN_SERVICE`, default `taskhand-alt`), then the **primary** key (`TASKHAND_API_KEY`, or read from a local ZCode install's config). Channel switches happen only on rate limits or a down gateway — never silently otherwise. `--engine auto` falls back from `claude` to the **zcode** engine only on non-rate-limit failures, and only when ZCode.app actually exists on the machine.

`--model` takes a built-in short name or any raw model id for whatever `TASKHAND_BASE_URL` points at. `--magpie-model <vendor/model>` pins one order to one gateway model (no fallback — a fallback would silently change the model). `--hard` routes a genuinely hard order to the planner group instead of the worker group.

Each spawned `claude` session gets a clean env (no inherited `ANTHROPIC_*`), an isolated `CLAUDE_CONFIG_DIR` under `$TASKHAND_HOME/claude`, an appended system prompt that tells it *it is the worker* (nested dispatch after reading orchestrator rules is a real failure mode), a 64k output ceiling, and the guard hook.

## Configuration reference

| Flag / Env | Meaning |
|---|---|
| `--cwd` | The worker's worktree (required for `dispatch`). |
| `--prompt-file` | The order file (required for `dispatch`). |
| `--task` / `--unit` | Labels for the log and rework-rate stats. |
| `--timeout-min` | Per-order wall clock, default 30; timeout kills, reports, and keeps the session id. |
| `--resume <id>` | Continue a session (rework); pins the engine by id prefix (`sess_` = zcode). |
| `--skip-check` | Dispatch an order that failed the sanity check anyway. |
| `--plan` | Wave plan JSON (required by every `taskhand-wave.mjs` subcommand). |
| `--wave` | Wave id; defaults to the first wave. |
| `--out-dir` | Where compiled wave task files are written. |
| `--dry-run` | `dispatch`: show backend, models, and scopes without creating worktrees. |
| `--force` | `dispatch`: skip the upstream-integrated check. |
| `--base <sha>` | Base commit for record, verify, rework, or integrate; defaults to the recorded wave base or `HEAD`. |
| `--units unit=sha,…` | `record`: externally located unit heads to register. |
| `--task-ids unit=id,…` | `record`: external task ids to register per unit. |
| `--backend <name>` | `record`: backend recorded for the wave. Defaults to `external`. |
| `--rework` | `record`: mark a rework dispatch. Requires a rejected verdict, bumps the round, and supersedes the rejected heads. |
| `--commits unit=sha,…` | `verify`: refresh the pending per-unit heads before applying a verdict. `integrate`: merge externally located unit heads. |
| `--prepare` | `verify`: write the verifier order and pending snapshot to state, then return `manual_dispatch_required` without dispatching. |
| `--skip-verify` | Integrate without the cross-model verifier gate. |
| `--no-cleanup` | Integrate without removing worktrees and branches. |
| `--verdict` / `--verdict-file` | Record a verifier verdict produced outside the CLI. |
| `--max-files <n>` | `order-check.mjs`: override the default 4-file limit; a non-positive or non-integer value exits non-zero. |
| `TASKHAND_API_KEY` | Primary API key (Anthropic-compatible). |
| `TASKHAND_BASE_URL` | Primary endpoint. |
| `TASKHAND_ALT_KEYCHAIN_SERVICE` | macOS keychain service for the alt key. |
| `TASKHAND_HOME` | State root: logs, provider config, wave state, and worktrees. Default `~/.taskhand`. |
| `TASKHAND_WORKER_MODEL` | Model for scout, builder, and releaser units. |
| `TASKHAND_VERIFIER_MODEL` | Model for verifier units and wave verification. |
| `TASKHAND_HARD_MODEL` | Model for units marked `hard`. |
| `LOOP_GUARD_ROOT` | Guard boundary override for hosts not running inside a worktree. |
| `LOOP_SESSION_ID` / `LOOP_SHIFT` | Host bookkeeping passed through to the worker env. |

## Notes

- The rate-limit matcher also checks a few non-English phrases that upstream endpoints sometimes return; a missed rate limit means a wasted attempt.
- License: [MIT](LICENSE).
