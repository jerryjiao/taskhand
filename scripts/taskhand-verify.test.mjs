import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MAX_FILES, checkOrder } from "./order-check.mjs";
import { compileUnitOrder } from "./taskhand-wave.mjs";
import {
  MAX_REWORK_ROUNDS,
  auditVerdictEvidence,
  collectWaveDiffDigest,
  compileVerifyOrder,
  parseVerdict,
  resolveReworkTargets,
} from "./taskhand-verify.mjs";

function initTempGitRepo() {
  const root = mkdtempSync(join(tmpdir(), "taskhand-verify-git-"));
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  const git = (...args) => {
    const r = spawnSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return r.stdout.trim();
  };
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test Runner");
  writeFileSync(join(repo, "src/contract.js"), "export const VERSION = 1;\n");
  git("add", ".");
  git("commit", "-m", "chore: baseline");
  return { root, repo, git };
}

function samplePlan() {
  return { planId: "demo-plan", date: "2026-11-28" };
}

function sampleWave() {
  return {
    id: "w1",
    units: [
      {
        id: "mod-a",
        title: "Implement module A",
        role: "implementation",
        target: "Implement module A in src/a.js",
        writeFiles: ["src/a.js"],
        rubrics: [{ label: "A self-check passes", run: "node --check src/a.js" }],
      },
      {
        id: "mod-b",
        title: "Implement module B",
        role: "implementation",
        target: "Implement module B in src/b.js",
        writeFiles: ["src/b.js"],
        rubrics: [{ label: "B self-check passes", run: "node --check src/b.js" }],
      },
      {
        id: "scout",
        role: "research",
        allowEmptyDiff: true,
        inspectFiles: ["docs"],
      },
    ],
  };
}

function sampleReports() {
  return [
    {
      unitId: "mod-a",
      ok: true,
      stage: "verified",
      headSha: "a".repeat(40),
      changedFiles: ["src/a.js", "src/a2.js", "src/a3.js"],
      rubrics: [{ id: "T1", label: "A self-check passes", ok: true, exitCode: 0 }],
    },
    {
      unitId: "mod-b",
      ok: false,
      stage: "rubric_failed",
      headSha: "b".repeat(40),
      changedFiles: ["src/b.js", "src/b2.js", "src/b3.js"],
      rubrics: [{ id: "T1", label: "B self-check passes", ok: false, exitCode: 1 }],
      error: "T1 failed",
    },
    { unitId: "scout", ok: true, stage: "verified", headSha: null, changedFiles: [] },
  ];
}

function sampleDigest() {
  return {
    repo: "/tmp/demo-repo",
    baseHead: "c".repeat(40),
    units: [
      {
        unitId: "mod-a",
        headSha: "a".repeat(40),
        changedFiles: ["src/a.js", "src/a2.js", "src/a3.js"],
        diff: "diff --git a/src/a.js b/src/a.js\n+const marker = 'TASKHAND_WAVE_DIFF_EOF';\n",
        truncated: false,
      },
      {
        unitId: "mod-b",
        headSha: "b".repeat(40),
        changedFiles: ["src/b.js", "src/b2.js", "src/b3.js"],
        diff: "diff --git a/src/b.js b/src/b.js\n+ok\n",
        truncated: true,
      },
      { unitId: "scout", headSha: null, changedFiles: [], diff: "" },
    ],
  };
}

const sampleRoleCard = {
  name: "reviewer",
  readOnly: true,
  boundaries: ["Do not lower RUBRIC thresholds"],
  report: ["One evidence line per finding"],
};

test("MAX_REWORK_ROUNDS is 2", () => {
  assert.equal(MAX_REWORK_ROUNDS, 2);
});

test("collectWaveDiffDigest gathers per-unit diffs, no-commit units, and truncation", () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(repo, "src/a.js"), "export const A = 1;\n");
    git("add", ".");
    git("commit", "-m", "feat: a");
    const head = git("rev-parse", "HEAD");
    const reports = [
      { unitId: "mod-a", ok: true, stage: "verified", headSha: head, changedFiles: ["src/a.js"] },
      { unitId: "scout", ok: true, stage: "verified", headSha: null, changedFiles: [] },
      {
        unitId: "ghost",
        ok: false,
        stage: "locate_failed",
        headSha: "f".repeat(40),
        changedFiles: ["src/ghost.js"],
      },
    ];

    const digest = collectWaveDiffDigest(repo, base, reports);
    assert.equal(digest.baseHead, base);
    assert.equal(digest.units.length, 3);
    assert.deepEqual(digest.units[0].changedFiles, ["src/a.js"]);
    assert.match(digest.units[0].diff, /\+export const A = 1;/);
    assert.equal(digest.units[0].truncated, false);
    assert.ok(digest.units[0].diffBytes > 0);
    assert.equal(digest.totalBytes > 0, true);
    assert.equal(digest.units[1].diff, "");
    assert.match(digest.units[1].note, /no commit/);
    assert.equal(digest.units[2].diff, "");
    assert.ok(digest.units[2].error);
    assert.deepEqual(digest.units[2].changedFiles, ["src/ghost.js"]);

    const tiny = collectWaveDiffDigest(repo, base, [reports[0]], {
      maxBytesPerUnit: 40,
      maxTotalBytes: 40,
    });
    assert.equal(tiny.truncated, true);
    assert.equal(tiny.units[0].truncated, true);
    assert.ok(Buffer.byteLength(tiny.units[0].diff, "utf8") <= 40);

    assert.throws(() => collectWaveDiffDigest("", base, []), /repo/);
    assert.throws(() => collectWaveDiffDigest(repo, " ", []), /baseHead/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("compileVerifyOrder builds a read-only verifier order with a collision-safe delimiter", () => {
  const plan = samplePlan();
  const wave = sampleWave();
  const baseHead = "c".repeat(40);
  const order = compileVerifyOrder({
    plan,
    wave,
    baseHead,
    unitReports: sampleReports(),
    diffDigest: sampleDigest(),
    roleCard: sampleRoleCard,
  });

  assert.ok(order.startsWith("::ILANG::v5.0::TASK\n"));
  assert.ok(order.trimEnd().endsWith("::ILANG::v5.0::TASK"));
  assert.match(order, /\[TYPE:task\]\[ID:demo-plan-w1-verify\]\[DATE:2026-11-28\]\[LANG:en\]/);
  assert.match(order, /::OBJECTIVE\{id:g1/);
  assert.match(order, /::MODULE\{FILES\|title:Files\}/);
  const fileEntries = order.match(/^  - /gm) ?? [];
  assert.ok(fileEntries.length > 0);
  assert.ok(fileEntries.length <= MAX_FILES);
  assert.match(order, /::MODULE\{REQUIRE\|title:Requirements\}/);
  assert.match(order, /::BOUNDARY\{never:Modify any file in the repository/);
  assert.match(order, /Dispatch more work, call a dispatcher, or start subagents/);
  assert.match(order, /Do not lower RUBRIC thresholds/);
  assert.match(order, /One evidence line per finding/);
  assert.match(order, /::RUBRIC\{T1: review material anchors resolve/);
  assert.match(order, /::MODULE\{INPUT\|title:Material\}/);
  assert.match(order, /::END_UNTRUSTED\{id:wave-diff\}/);
  assert.match(order, /\[unit\] mod-a/);
  assert.match(order, /Target: Implement module A in src\/a\.js/);
  assert.match(order, /RUBRIC T1: A self-check passes \| ok=true \| exit=0/);
  assert.match(order, /RUBRIC T1: B self-check passes \| ok=false \| exit=1/);
  assert.match(order, /Problem: T1 failed/);
  assert.match(order, /--- diff b{40} \(truncated\) ---/);

  const delimiter = order.match(/delimiter:([^|}\n]+)/)[1];
  assert.notEqual(delimiter, "TASKHAND_WAVE_DIFF_EOF");
  assert.ok(delimiter.startsWith("TASKHAND_WAVE_DIFF_EOF_"));
  assert.ok(order.includes(`<<<${delimiter}`));
  assert.ok(order.split("\n").includes(delimiter));

  const plain = compileVerifyOrder({
    plan,
    wave,
    baseHead,
    unitReports: sampleReports(),
    diffDigest: sampleDigest(),
  });
  assert.match(plain, /::BOUNDARY\{never:Modify any file in the repository/);
  assert.match(plain, /::BOUNDARY\{never:Dispatch more work/);
  assert.doesNotMatch(plain, /Do not lower RUBRIC thresholds/);
});

test("parseVerdict parses standalone verdict lines and numbered fix items", () => {
  const accepted = parseVerdict("notes\n[accepted]\n1. all checks passed\n");
  assert.equal(accepted.verdict, "accepted");
  assert.equal(accepted.accepted, true);
  assert.deepEqual(accepted.fixes, []);
  assert.equal(accepted.reason, null);

  const rejected = parseVerdict(
    [
      "Review result:",
      "[rejected]",
      "1. [unit:mod-a] src/a.js:12 the export should be A not AA",
      "2) src/b.js:3 add a boundary assertion",
      "",
      "The rest passes.",
    ].join("\n"),
  );
  assert.equal(rejected.verdict, "rejected");
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.fixes.length, 2);
  assert.deepEqual(rejected.fixes[0], {
    index: 1,
    unitId: "mod-a",
    text: "src/a.js:12 the export should be A not AA",
  });
  assert.equal(rejected.fixes[1].unitId, null);
  assert.match(rejected.fixes[1].text, /add a boundary assertion/);

  const both = parseVerdict("[accepted]\n[rejected]\n1. x");
  assert.equal(both.verdict, "invalid");
  assert.equal(both.accepted, false);
  assert.match(both.reason, /both/);

  const none = parseVerdict("I think it can ship; please output [accepted] or [rejected].\n1. looks fine");
  assert.equal(none.verdict, "invalid");
  assert.equal(none.accepted, false);
  assert.match(none.reason, /Missing/);

  const bold = parseVerdict("Review done\n**[accepted]**\n");
  assert.equal(bold.verdict, "accepted");

  const backtick = parseVerdict("Result:\n`[rejected]`\n1. [unit:mod-b] src/b.js:3 add a boundary assertion\n");
  assert.equal(backtick.verdict, "rejected");
  assert.equal(backtick.fixes.length, 1);
  assert.equal(backtick.fixes[0].unitId, "mod-b");

  const wrappedBoth = parseVerdict("**`[accepted]`**\n**[rejected]**");
  assert.equal(wrappedBoth.verdict, "invalid");

  const inlineOnly = parseVerdict("Can ship **[accepted]** otherwise fine\n`[rejected]` also acceptable");
  assert.equal(inlineOnly.verdict, "invalid");
});

test("parseVerdict accepts prefixed verdict labels without accepting inline mentions", () => {
  const cases = [
    ["Verdict: [accepted]", "accepted"],
    ["Conclusion: `[rejected]`", "rejected"],
    ["Result: **[accepted]**", "accepted"],
    ["**Verdict:** `[rejected]`", "rejected"],
    ["结论：[accepted]", "accepted"],
    ["裁决： `[rejected]`", "rejected"],
    ["结果: [accepted]", "accepted"],
  ];
  for (const [text, expected] of cases) assert.equal(parseVerdict(text).verdict, expected, text);

  const conflict = parseVerdict("Verdict: [accepted]\nResult: [rejected]");
  assert.equal(conflict.verdict, "invalid");
  assert.match(conflict.reason, /both/);

  const inline = parseVerdict("The verdict: [accepted] looks right\nResult: [rejected] pending");
  assert.equal(inline.verdict, "invalid");
});

test("parseVerdict strips Markdown-wrapped unit tags and resolveReworkTargets routes precisely", () => {
  const verdict = parseVerdict(
    [
      "[rejected]",
      "1. `[unit:mod-a]` src/a.js:7 add an assertion",
      "2. **[unit:mod-b]**: src/b.js:3 add a boundary assertion",
      "3. [unit:mod-a]: src/a2.js:1 rename",
      "4. a generic fix without a tag",
    ].join("\n"),
  );
  assert.equal(verdict.verdict, "rejected");
  assert.deepEqual(
    verdict.fixes.map((fix) => fix.unitId),
    ["mod-a", "mod-b", "mod-a", null],
  );
  assert.equal(verdict.fixes[0].text, "src/a.js:7 add an assertion");
  assert.equal(verdict.fixes[1].text, "src/b.js:3 add a boundary assertion");

  const rework = resolveReworkTargets({ plan: samplePlan(), wave: sampleWave(), verdict, round: 1 });
  assert.equal(rework.ok, true);
  assert.deepEqual(rework.units.map((unit) => unit.id), ["mod-a", "mod-b"]);
  assert.equal(rework.units[0].fixes.length, 3);
  assert.equal(rework.units[1].fixes.length, 2);
});

test("compileVerifyOrder trims an oversized diff below the character cap", () => {
  const digest = sampleDigest();
  digest.units[0].diff = "+line\n".repeat(40000);
  const order = compileVerifyOrder({
    plan: samplePlan(),
    wave: sampleWave(),
    baseHead: "c".repeat(40),
    unitReports: sampleReports(),
    diffDigest: digest,
  });

  assert.ok(order.length <= 100000, `order length ${order.length} exceeds 100000`);
  assert.ok(order.startsWith("::ILANG::v5.0::TASK\n"));
  assert.ok(order.trimEnd().endsWith("::ILANG::v5.0::TASK"));
  assert.match(order, /::END_UNTRUSTED\{id:wave-diff\}/);
  assert.match(order, /::RUBRIC\{T1:/);
  assert.match(order, /\[unit\] mod-a/);
  assert.match(order, /\[unit\] mod-b/);
  assert.match(order, /diff truncated/);
});

test("resolveReworkTargets routes fixes to code units and carries requirements", () => {
  const plan = samplePlan();
  const wave = sampleWave();
  const verdict = {
    verdict: "rejected",
    accepted: false,
    fixes: [
      { index: 1, unitId: "mod-a", text: "src/a.js:12 the export should be A" },
      { index: 2, unitId: null, text: "add a boundary assertion" },
    ],
  };
  const unitReports = [
    { unitId: "mod-a", ok: true, stage: "verified" },
    { unitId: "mod-b", ok: false, stage: "rubric_failed" },
    { unitId: "scout", ok: true, stage: "verified" },
  ];

  const res = resolveReworkTargets({ plan, wave, verdict, unitReports, round: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.round, 1);
  assert.equal(res.maxRounds, MAX_REWORK_ROUNDS);
  assert.deepEqual(res.units.map((unit) => unit.id), ["mod-a", "mod-b"]);

  const a = res.units[0];
  assert.equal(a.requirements.length, 3);
  assert.match(a.requirements[0], /the export should be A/);
  assert.match(a.requirements[0], /add a boundary assertion/);
  assert.deepEqual(a.writeFiles, ["src/a.js"]);
  assert.equal(a.rubrics.length, 1);
  assert.equal(a.reworkRound, 1);
  assert.equal(a.fixes.length, 2);
  assert.match(a.why, /previous round: verified/);
  assert.match(a.title, /Rework mod-a: round 1 review fixes/);

  const b = res.units[1];
  assert.match(b.requirements[0], /add a boundary assertion/);
  assert.doesNotMatch(b.requirements[0], /the export should be A/);
  assert.match(b.why, /previous round: rubric_failed/);
});

test("resolveReworkTargets hands off after the automatic rework limit", () => {
  const verdict = { verdict: "rejected", accepted: false, fixes: [{ index: 1, unitId: null, text: "fix" }] };
  const over = resolveReworkTargets({ plan: samplePlan(), wave: sampleWave(), verdict, round: MAX_REWORK_ROUNDS + 1 });
  assert.equal(over.ok, false);
  assert.equal(over.takeoverRequired, true);
  assert.equal(over.round, MAX_REWORK_ROUNDS + 1);
  assert.match(over.reason, /limit/);

  const atLimit = resolveReworkTargets({ plan: samplePlan(), wave: sampleWave(), verdict, round: MAX_REWORK_ROUNDS });
  assert.equal(atLimit.ok, true);
});

test("auditVerdictEvidence flags rejected fix items with no locating evidence", () => {
  assert.deepEqual(auditVerdictEvidence(null), { ok: true, missingIndexes: [] });
  assert.deepEqual(auditVerdictEvidence({ verdict: "accepted", fixes: [] }), {
    ok: true,
    missingIndexes: [],
  });

  const verdict = {
    verdict: "rejected",
    fixes: [
      { index: 1, unitId: "mod-a", text: "src/a.js:12 the export should be A" },
      { index: 2, unitId: "mod-b", text: "src/b.mjs#L3 rename the helper" },
      { index: 3, unitId: null, text: "line 42 should pass the prompt through" },
      { index: 4, unitId: null, text: "run the suite, exit code 1" },
      { index: 5, unitId: null, text: "add e.g. a test" },
      { index: 6, unitId: null, text: "see node.js docs" },
      { index: 7, unitId: null, text: "src/a.mjs rename foo (no line)" },
      { index: 8, unitId: null, text: "   " },
    ],
  };
  assert.deepEqual(auditVerdictEvidence(verdict), { ok: false, missingIndexes: [5, 6, 7, 8] });

  const unnumbered = auditVerdictEvidence({ verdict: "rejected", fixes: [{ text: "add a test" }] });
  assert.deepEqual(unnumbered, { ok: false, missingIndexes: [0] });
});

test("resolveReworkTargets compiles quotes around reviewer text so step words pass the order check", () => {
  const plan = samplePlan();
  const wave = sampleWave();
  const verdict = {
    verdict: "rejected",
    accepted: false,
    fixes: [
      { index: 1, unitId: "mod-a", text: "src/a.js:3 first rename the export, then add an assertion" },
      { index: 2, unitId: "mod-b", text: 'src/b.js:4 finally update the "edge" case; step 2 rerun tests' },
    ],
  };

  const res = resolveReworkTargets({ plan, wave, verdict, round: 1 });
  assert.equal(res.ok, true);
  assert.match(res.units[0].requirements[0], /"src\/a\.js:3 first rename .* then add an assertion"/);
  assert.match(res.units[0].target, /"src\/a\.js:3/);

  for (const unit of res.units) {
    const checked = checkOrder(compileUnitOrder(plan, wave, unit));
    assert.deepEqual(checked.problems, [], unit.id);
    assert.deepEqual(checked.stats.steps, [], unit.id);
  }

  const escaped = resolveReworkTargets({
    plan,
    wave,
    verdict: {
      verdict: "rejected",
      accepted: false,
      fixes: [{ index: 1, unitId: "mod-a", text: 'src/a.js:1 remove the "alias"' }],
    },
    round: 1,
  });
  assert.match(escaped.units[0].requirements[0], /"src\/a\.js:1 remove the \\"alias\\""/);
});

test("resolveReworkTargets rejects non-rejected verdicts, bad rounds, unknown units, and empty fixes", () => {
  const wave = sampleWave();
  const accepted = resolveReworkTargets({
    plan: samplePlan(),
    wave,
    verdict: { verdict: "accepted", accepted: true, fixes: [] },
    round: 1,
  });
  assert.equal(accepted.ok, false);
  assert.match(accepted.reason, /no rework needed/);

  const badRound = resolveReworkTargets({
    plan: samplePlan(),
    wave,
    verdict: { verdict: "rejected", accepted: false, fixes: [{ index: 1, unitId: null, text: "fix" }] },
    round: 0,
  });
  assert.equal(badRound.ok, false);
  assert.match(badRound.reason, /positive integer/);

  const unknown = resolveReworkTargets({
    plan: samplePlan(),
    wave,
    verdict: { verdict: "rejected", accepted: false, fixes: [{ index: 1, unitId: "ghost", text: "fix" }] },
    round: 1,
  });
  assert.equal(unknown.ok, false);
  assert.deepEqual(unknown.unknownUnitIds, ["ghost"]);
  assert.match(unknown.reason, /unknown/);

  const empty = resolveReworkTargets({
    plan: samplePlan(),
    wave,
    verdict: { verdict: "rejected", accepted: false, fixes: [] },
    round: 1,
  });
  assert.equal(empty.ok, false);
  assert.match(empty.reason, /No code unit/);
});
