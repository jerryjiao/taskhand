import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
const CLI = fileURLToPath(new URL("./order-check.mjs", import.meta.url));
const fiveFiles = (prefix) => ["a", "b", "c", "d", "e"].map((f) => `${prefix}${f}`).join("\n");
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

test("ilang v5 order passes, including the official --strict validator", () => {
  const r = checkOrder(ILANG_OK);
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.deepEqual(r.stats, {
    requirements: 2,
    files: 1,
    checks: 1,
    steps: [],
    largeFiles: [],
    hasDirectoryScope: false,
  });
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
  assert.deepEqual(r.stats, {
    requirements: 2,
    files: 1,
    checks: 1,
    steps: [],
    largeFiles: [],
    hasDirectoryScope: false,
  });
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

test("ilang maxFiles option overrides the file limit", () => {
  const text = ILANG_OK.replace("  - src/a.mjs", fiveFiles("  - "));
  const r = checkOrder(text, { ...noLint, maxFiles: 5 });
  assert.equal(r.ok, true);
  assert.equal(r.stats.files, 5);
  assert.deepEqual(r.problems, []);
});

test("legacy maxFiles option overrides the file limit", () => {
  const text = LEGACY_OK.replace("- src/a.mjs", fiveFiles("- "));
  const r = checkOrder(text, { ...noLint, maxFiles: 5 });
  assert.equal(r.ok, true);
  assert.equal(r.stats.files, 5);
  assert.deepEqual(r.problems, []);
});

test("CLI --max-files raises the file limit and rejects invalid values", () => {
  const dir = mkdtempSync(join(tmpdir(), "order-check-cli-"));
  try {
    const file = join(dir, "order.md");
    writeFileSync(file, LEGACY_OK.replace("- src/a.mjs", fiveFiles("- ")));
    assert.equal(runCli([file, "--max-files", "5"]).status, 0);
    assert.equal(runCli([file]).status, 1);
    const zero = runCli([file, "--max-files", "0"]);
    assert.equal(zero.status, 1);
    assert.match(zero.stderr, /positive int/);
    assert.equal(runCli([file, "--max-files", "abc"]).status, 1);
    assert.equal(runCli([file, "--max-files"]).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("large files inside the repo root become stats.largeFiles and non-blocking warnings", () => {
  const dir = mkdtempSync(join(tmpdir(), "order-check-scope-"));
  try {
    writeFileSync(join(dir, "big.mjs"), "x\n".repeat(501));
    writeFileSync(join(dir, "small.mjs"), "x\n");
    const text = ILANG_OK.replace("  - src/a.mjs", ["  - big.mjs", "  - small.mjs"].join("\n"));
    const r = checkOrder(text, { ...noLint, repoRoot: dir });
    assert.equal(r.ok, true);
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.stats.largeFiles, ["big.mjs"]);
    assert.match(r.warnings.join("\n"), /big\.mjs has 501 lines, over 500/);

    const relaxed = checkOrder(text, { ...noLint, repoRoot: dir, largeFileLines: 1000 });
    assert.deepEqual(relaxed.stats.largeFiles, []);
    assert.deepEqual(relaxed.warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("directory scope sets hasDirectoryScope and warns with and without a repo root", () => {
  const trailing = checkOrder(ILANG_OK.replace("  - src/a.mjs", "  - src/"), noLint);
  assert.equal(trailing.ok, true);
  assert.equal(trailing.stats.hasDirectoryScope, true);
  assert.match(trailing.warnings.join("\n"), /src\/ is a directory-wide scope/);

  const dir = mkdtempSync(join(tmpdir(), "order-check-dir-"));
  try {
    mkdirSync(join(dir, "src"));
    const viaRepo = checkOrder(ILANG_OK.replace("  - src/a.mjs", "  - src"), { ...noLint, repoRoot: dir });
    assert.equal(viaRepo.stats.hasDirectoryScope, true);
    assert.match(viaRepo.warnings.join("\n"), /src is a directory-wide scope/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scope checks ignore paths outside the repo root and missing entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "order-check-outside-"));
  try {
    const text = ILANG_OK.replace(
      "  - src/a.mjs",
      ["  - ../escape.mjs", "  - missing.mjs", "  - /etc/passwd"].join("\n"),
    );
    const r = checkOrder(text, { ...noLint, repoRoot: dir });
    assert.equal(r.ok, true);
    assert.deepEqual(r.stats.largeFiles, []);
    assert.equal(r.stats.hasDirectoryScope, false);
    assert.deepEqual(r.warnings, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unreadable file is skipped without failing the order", () => {
  const dir = mkdtempSync(join(tmpdir(), "order-check-unreadable-"));
  const locked = join(dir, "locked.mjs");
  try {
    writeFileSync(locked, "x\n".repeat(501));
    chmodSync(locked, 0o000);
    const file = join(dir, "order.md");
    writeFileSync(file, ILANG_OK.replace("  - src/a.mjs", "  - locked.mjs"));
    const r = checkOrder(ILANG_OK.replace("  - src/a.mjs", "  - locked.mjs"), { ...noLint, repoRoot: dir });
    assert.equal(r.ok, true);
    assert.deepEqual(r.stats.largeFiles, []);
    assert.deepEqual(r.warnings, []);
    const cli = runCli([file, "--repo", dir]);
    assert.equal(cli.status, 0);
    assert.equal(JSON.parse(cli.stdout).ok, true);
  } finally {
    chmodSync(locked, 0o600);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("three or more files with research wording in objective/requirements warns once and ignores the report", () => {
  const threeFiles = ["  - a.mjs", "  - b.mjs", "  - c.mjs"].join("\n");
  const researchGoal = ILANG_OK.replace("  target: turn foo into bar", "  target: survey the module boundaries");
  const research = checkOrder(researchGoal.replace("  - src/a.mjs", threeFiles), noLint);
  assert.equal(research.ok, true);
  assert.equal(research.warnings.filter((w) => /parallel orders by object/.test(w)).length, 1);

  const twoFiles = checkOrder(researchGoal, noLint);
  assert.equal(twoFiles.warnings.some((w) => /parallel orders by object/.test(w)), false);

  const reportOnly = checkOrder(
    ILANG_OK.replace("  - src/a.mjs", threeFiles).replace("commit and report back.", "survey the modules and report back."),
    noLint,
  );
  assert.deepEqual(reportOnly.warnings, []);
});

test("legacy orders report large files, directory scope and research hints", () => {
  const dir = mkdtempSync(join(tmpdir(), "order-check-legacy-scope-"));
  try {
    writeFileSync(join(dir, "big.mjs"), "x\n".repeat(501));
    mkdirSync(join(dir, "src"));
    const text = LEGACY_OK.replace("- src/a.mjs", ["- big.mjs", "- src", "- c.mjs"].join("\n")).replace(
      "Turn foo into bar.",
      "Survey foo and turn it into bar.",
    );
    const r = checkOrder(text, { repoRoot: dir });
    assert.equal(r.ok, true);
    assert.deepEqual(r.stats.largeFiles, ["big.mjs"]);
    assert.equal(r.stats.hasDirectoryScope, true);
    assert.match(r.warnings.join("\n"), /big\.mjs has 501 lines/);
    assert.match(r.warnings.join("\n"), /src is a directory-wide scope/);
    assert.match(r.warnings.join("\n"), /parallel orders by object/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI --repo and --large-file-lines surface warnings and reject invalid values", () => {
  const dir = mkdtempSync(join(tmpdir(), "order-check-cli-scope-"));
  try {
    writeFileSync(join(dir, "big.mjs"), "x\n".repeat(501));
    const file = join(dir, "order.md");
    writeFileSync(file, ILANG_OK.replace("  - src/a.mjs", "  - big.mjs"));
    const parsed = JSON.parse(runCli([file, "--repo", dir]).stdout);
    assert.deepEqual(parsed.stats.largeFiles, ["big.mjs"]);
    assert.match(parsed.warnings.join("\n"), /consider splitting/);

    const relaxed = JSON.parse(runCli([file, "--repo", dir, "--large-file-lines", "1000"]).stdout);
    assert.deepEqual(relaxed.stats.largeFiles, []);
    assert.deepEqual(relaxed.warnings, []);

    assert.equal(runCli([file, "--large-file-lines", "0"]).status, 1);
    assert.equal(runCli([file, "--large-file-lines", "abc"]).status, 1);
    assert.equal(runCli([file, "--large-file-lines"]).status, 1);
    assert.equal(runCli([file, "--repo"]).status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
