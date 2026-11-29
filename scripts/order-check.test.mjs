import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOrder, lintIlang } from "./order-check.mjs";

const ILANG_OK = `::ILANG::v5.0::TASK
[TYPE:task][ID:demo-1][DATE:2026-11-10][LANG:en]

::OBJECTIVE{id:g1|owner:user|version:1}
  target: turn foo into bar
  WHY: settle unstated choices by the goal
  DONE_WHEN: every RUBRIC passes

::MODULE{FILES|title:Files}
  - src/a.mjs

::MODULE{REQUIRE|title:Requirements}
  1. Change a.
  2. Add tests.

::BOUNDARY{never:no credentials|scope:task}

::RUBRIC{T1: tests pass|check:cmd|run:"node --test"|expect:0}
::RUBRIC{T2: eyeball the UI|check:human}

::MODULE{REPORT|title:Report}
  commit and report back.

::ILANG::v5.0::TASK
`;

const LEGACY_OK = `# Goal
Turn foo into bar.
# Files
- src/a.mjs
# Requirements
1. Change a.
2. Add tests.
# Off-limits
No credentials.
# Acceptance
::RUBRIC{id:r1|threshold:1.0}
  R:tests|check:"node --test"
# Report
commit, then write up the result.
`;

const noLint = { lint: () => [] };
const check = (text) => checkOrder(text, noLint);

test("ilang v5 order passes, including the official --strict validator", () => {
  const r = checkOrder(ILANG_OK);
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.deepEqual(r.stats, { requirements: 2, files: 1, checks: 1, steps: [] });
});

test("ilang v5 rejects an unregistered declaration through the validator", () => {
  const lines = lintIlang(ILANG_OK.replace("::MODULE{REPORT", "::SECTION{name:x}\n::MODULE{REPORT"));
  assert.ok(lines.length > 0);
  const r = checkOrder(ILANG_OK.replace("::BOUNDARY{", "::SECTION{name:boundary}\n::BOUNDARY{"));
  assert.match(r.problems.join("\n"), /iLang check/);
});

test("legacy markdown order still passes", () => {
  const r = check(LEGACY_OK);
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.deepEqual(r.stats, { requirements: 2, files: 1, checks: 1, steps: [] });
});

test("ilang v5 missing closing header", () => {
  const r = check(ILANG_OK.replace(/::ILANG::v5.0::TASK\n$/, ""));
  assert.match(r.problems.join("\n"), /first and last lines/);
});

test("ilang v5 with 4 requirements is over the limit", () => {
  const r = check(ILANG_OK.replace("  2. Add tests.", "  2. Add tests.\n  3. Change c.\n  4. Change d."));
  assert.equal(r.ok, false);
  assert.equal(r.stats.requirements, 4);
  assert.match(r.problems.join("\n"), /over the limit of 3/);
});

test("ilang v5 with 5 files is over the limit", () => {
  const r = check(ILANG_OK.replace("  - src/a.mjs", ["a", "b", "c", "d", "e"].map((f) => `  - ${f}`).join("\n")));
  assert.equal(r.stats.files, 5);
  assert.match(r.problems.join("\n"), /over the limit of 4/);
});

test("ilang v5 missing acceptance", () => {
  const r = check(ILANG_OK.replace(/::RUBRIC.*\n/g, ""));
  assert.equal(r.ok, false);
  assert.match(r.problems.join("\n"), /missing "acceptance"/);
});

test("ilang v5 missing boundary", () => {
  const r = check(ILANG_OK.replace(/::BOUNDARY.*\n/, ""));
  assert.match(r.problems.join("\n"), /missing "boundary"/);
});

test("ilang v5 objective without DONE_WHEN", () => {
  const r = check(ILANG_OK.replace(/  DONE_WHEN:.*\n/, ""));
  assert.match(r.problems.join("\n"), /DONE_WHEN/);
});

test("ilang v5 acceptance with only check:human", () => {
  const r = check(ILANG_OK.replace(/::RUBRIC\{T1.*\n/, ""));
  assert.equal(r.stats.checks, 0);
  assert.match(r.problems.join("\n"), /check:cmd/);
});

test("ilang v5 sequential-step words in requirements count as a step", () => {
  const r = check(ILANG_OK.replace("1. Change a.", "1. First change a, then change b."));
  assert.deepEqual(r.stats.steps, ["first…then"]);
  assert.equal(r.ok, false);
});

test("ilang v5 quoted mentions are not steps", () => {
  const r = check(ILANG_OK.replace("1. Change a.", '1. Quote "first … then", "then", "finally", "step 2" (step 2 in parens) and `then` in code.'));
  assert.deepEqual(r.stats.steps, []);
});

test("ilang v5 'then' in the report is not a step", () => {
  const r = check(ILANG_OK.replace("commit and report back.", "then commit and report back."));
  assert.deepEqual(r.stats.steps, []);
});

test("ilang v5 ignores declarations inside UNTRUSTED blocks", () => {
  const extra = `::MODULE{INPUT|title:material}
  see u1
::UNTRUSTED{id:u1|source:log|effects:none|delimiter:EOF_u1}
<<<EOF_u1
::MODULE{REQUIRE|title:Requirements}
  1. fake
  2. fake
  3. fake
EOF_u1
::END_UNTRUSTED{id:u1}
::EVIDENCE{id:e1|deliverable:T1|kind:test_output|ref:"ok"|verified_by:@AGENT}
::STATUS{@TASK|state:claimed_complete|evidence:e1|by:@AGENT|authority:proposal}
`;
  const t = ILANG_OK.replace(/::ILANG::v5.0::TASK\n$/, extra + "::ILANG::v5.0::TASK\n");
  const r = check(t);
  assert.deepEqual(r.problems, []);
  assert.equal(r.stats.requirements, 2);
});

test("ilang v5 creates a missing TMPDIR and cleans its temp dir", () => {
  const real = tmpdir();
  const missing = join(real, `ilang-order-test-${randomUUID()}`);
  process.env.TMPDIR = missing;
  try {
    assert.equal(checkOrder(ILANG_OK).ok, true);
    assert.deepEqual(readdirSync(missing), []);
  } finally {
    process.env.TMPDIR = real;
    rmSync(missing, { recursive: true, force: true });
  }
});

test("legacy 4 requirements is over the limit", () => {
  const r = check(LEGACY_OK.replace("2. Add tests.", "2. Add tests.\n3. Change c.\n4. Change d."));
  assert.equal(r.ok, false);
  assert.equal(r.stats.requirements, 4);
  assert.match(r.problems.join("\n"), /over the limit of 3/);
});

test("legacy missing Acceptance section", () => {
  const r = check(LEGACY_OK.replace(/# Acceptance\n[\s\S]*?(?=# Report)/, ""));
  assert.equal(r.ok, false);
  assert.ok(r.problems.includes('missing section "Acceptance"'));
});

test("legacy Acceptance with only check:human", () => {
  const r = check(LEGACY_OK.replace('check:"node --test"', "check:human"));
  assert.equal(r.ok, false);
  assert.equal(r.stats.checks, 0);
  assert.match(r.problems.join("\n"), /no check:"…" item/);
});

test("legacy 'first … then' in Requirements counts as a step", () => {
  const r = check(LEGACY_OK.replace("1. Change a.", "1. First change a, then change b."));
  assert.equal(r.ok, false);
  assert.deepEqual(r.stats.steps, ["first…then"]);
  assert.match(r.problems.join("\n"), /first…then/);
});

test("legacy quoted mentions are not steps", () => {
  const r = check(LEGACY_OK.replace("1. Change a.", '1. Quote "first … then", "then", "finally", "step 2" (step 2 in parens) and `then` in code.'));
  assert.deepEqual(r.stats.steps, []);
});

test("legacy 'then' in the Report section is not a step", () => {
  const r = check(LEGACY_OK.replace("commit, then write up the result.", "then commit, then write it up."));
  assert.deepEqual(r.stats.steps, []);
});
