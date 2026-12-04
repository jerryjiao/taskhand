import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  LARGE_FILE_LINES,
  MAX_WAVE_SKEW_RATIO,
  MIN_OVERRIDE_REASON_LEN,
  analyzeWaveBalance,
  classifyModelSpeedTier,
  estimateFileWeight,
  estimateUnitWorkload,
} from "./taskhand-balance.mjs";

function makeRepo(t, files = {}) {
  const root = mkdtempSync(join(tmpdir(), "taskhand-balance-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, lineCount] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    const body = Array.from({ length: lineCount }, (_, i) => `line ${i + 1}`).join("\n");
    writeFileSync(full, body === "" ? "" : `${body}\n`);
  }
  return root;
}

function withoutEnv(name, run) {
  const saved = process.env[name];
  delete process.env[name];
  try {
    return run();
  } finally {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
}

test("public constants", () => {
  assert.equal(MAX_WAVE_SKEW_RATIO, 3);
  assert.equal(LARGE_FILE_LINES, 500);
  assert.equal(MIN_OVERRIDE_REASON_LEN, 6);
});

test("explicit speedTier wins over every inference", () => {
  assert.equal(classifyModelSpeedTier({ speedTier: "slow", model: "plain-fast" }), "slow");
  assert.equal(classifyModelSpeedTier({ speedTier: "fast", hard: true }), "fast");
  assert.equal(classifyModelSpeedTier({ speedTier: " SLOW " }), "slow");
  assert.equal(classifyModelSpeedTier({ speedTier: "bogus", hard: true }), "slow");
  assert.equal(classifyModelSpeedTier({ speedTier: 1 }), "fast");
});

test("hard and slow efforts mark a unit slow", () => {
  assert.equal(classifyModelSpeedTier({ hard: true }), "slow");
  assert.equal(classifyModelSpeedTier({ hard: false }), "fast");
  assert.equal(classifyModelSpeedTier({ effort: "xhigh" }), "slow");
  assert.equal(classifyModelSpeedTier({ effort: " MAX " }), "slow");
  assert.equal(classifyModelSpeedTier({ effort: "high" }), "fast");
});

test("slow model names match the taskhand regex", () => {
  for (const model of [
    "zhipu/glm-5.4",
    " ZHIPU/GLM-5.4[1M] ",
    "claude-opus-5-5",
    "vendor/pro",
    "openai/o1",
    "openai/o3-mini",
    "gpt-5.2-high",
    "verifier",
    "hard-mode",
  ]) {
    assert.equal(classifyModelSpeedTier({ model }), "slow", model);
  }
  for (const model of ["group/ligong", "gemini-4-carbon", "claude-sonnet-5-5", "worker"]) {
    assert.equal(classifyModelSpeedTier({ model }), "fast", model);
  }
});

test("role default model is resolved through taskhand-roles", () => {
  withoutEnv("TASKHAND_VERIFIER_MODEL", () => {
    assert.equal(classifyModelSpeedTier({ role: "verifier" }), "slow");
  });
  withoutEnv("TASKHAND_WORKER_MODEL", () => {
    assert.equal(classifyModelSpeedTier({ role: "builder" }), "fast");
  });
  assert.equal(classifyModelSpeedTier(), "fast");
  assert.equal(classifyModelSpeedTier(null), "fast");
});

test("doc extensions weigh 1, code weighs 2", () => {
  for (const name of ["a.md", "b.txt", "c.json", "d.yaml", "e.yml", "f.toml", "g.csv"]) {
    assert.deepEqual(estimateFileWeight(name), {
      path: name,
      kind: "doc",
      lines: null,
      weight: 1,
      isLarge: false,
    });
  }
  for (const name of ["a.mjs", "b.ts", "Makefile", "dirless"]) {
    const result = estimateFileWeight(name);
    assert.equal(result.kind, "code");
    assert.equal(result.weight, 2);
  }
  assert.equal(estimateFileWeight("A.MD").kind, "doc");
});

test("directories weigh 3, both explicit flag and repoRoot probing work", (t) => {
  assert.deepEqual(estimateFileWeight({ path: "src", isDirectory: true }), {
    path: "src",
    kind: "directory",
    lines: null,
    weight: 3,
    isLarge: false,
  });
  const root = makeRepo(t, { "pkg/a.mjs": 3 });
  mkdirSync(join(root, "src"));
  const probed = estimateFileWeight("src", { repoRoot: root });
  assert.equal(probed.kind, "directory");
  assert.equal(probed.weight, 3);
  assert.equal(probed.isLarge, false);
});

test("trailing slash marks a directory without repoRoot", () => {
  const trailing = estimateFileWeight("src/");
  assert.equal(trailing.kind, "directory");
  assert.equal(trailing.weight, 3);
  assert.equal(trailing.isLarge, false);
  assert.equal(estimateFileWeight({ path: "lib/" }).kind, "directory");
  assert.equal(estimateFileWeight({ path: "src/", isDirectory: false }).kind, "directory");
});

test("doc lines add 0.5 per 300 lines past 300", (t) => {
  const root = makeRepo(t, { "exact.md": 300, "over.md": 301, "double.md": 601, "empty.md": 0 });
  assert.equal(estimateFileWeight("exact.md", { repoRoot: root }).weight, 1);
  assert.equal(estimateFileWeight("over.md", { repoRoot: root }).weight, 1.5);
  assert.equal(estimateFileWeight("double.md", { repoRoot: root }).weight, 2);
  const empty = estimateFileWeight("empty.md", { repoRoot: root });
  assert.equal(empty.lines, 0);
  assert.equal(empty.weight, 1);
  assert.equal(estimateFileWeight("missing.md", { repoRoot: root }).weight, 1);
  assert.equal(estimateFileWeight("missing.md", { repoRoot: root }).lines, null);
});

test("code lines add 1 per 250 lines past 300", (t) => {
  const root = makeRepo(t, { "exact.mjs": 300, "over.mjs": 301, "double.mjs": 551 });
  assert.equal(estimateFileWeight("exact.mjs", { repoRoot: root }).weight, 2);
  assert.equal(estimateFileWeight("over.mjs", { repoRoot: root }).weight, 3);
  assert.equal(estimateFileWeight("double.mjs", { repoRoot: root }).weight, 4);
});

test("isLarge flips above 500 lines", (t) => {
  const root = makeRepo(t, { "big.md": 501, "edge.md": 500 });
  const big = estimateFileWeight("big.md", { repoRoot: root });
  assert.equal(big.lines, 501);
  assert.equal(big.isLarge, true);
  const edge = estimateFileWeight("edge.md", { repoRoot: root });
  assert.equal(edge.lines, 500);
  assert.equal(edge.isLarge, false);
});

test("probing reads only regular files inside repoRoot", (t) => {
  const root = makeRepo(t, { "inside.md": 10 });
  assert.equal(estimateFileWeight("../escape.md", { repoRoot: root }).lines, null);
  assert.equal(estimateFileWeight("../escape.md", { repoRoot: root }).weight, 1);
  assert.equal(estimateFileWeight("/etc/hosts", { repoRoot: root }).lines, null);
  symlinkSync("/dev/null", join(root, "null.md"));
  const device = estimateFileWeight("null.md", { repoRoot: root });
  assert.equal(device.lines, null);
  assert.equal(device.weight, 1);
  assert.equal(estimateFileWeight("inside.md", { repoRoot: root }).lines, 10);
});

test("explicit weight and estimatedMinutes override the estimate", () => {
  const byWeight = estimateUnitWorkload({ weight: 7 });
  assert.equal(byWeight.source, "explicit");
  assert.equal(byWeight.score, 7);
  assert.equal(byWeight.bucket, "M");
  assert.deepEqual(byWeight.breakdown, { weight: 7 });

  const byMinutes = estimateUnitWorkload({ estimatedMinutes: 120 });
  assert.equal(byMinutes.source, "explicit");
  assert.equal(byMinutes.score, 4);
  assert.equal(byMinutes.bucket, "M");
  assert.deepEqual(byMinutes.breakdown, { estimatedMinutes: 120 });

  const weightWins = estimateUnitWorkload({ weight: 12, estimatedMinutes: 30 });
  assert.equal(weightWins.score, 12);

  const ignored = estimateUnitWorkload({ weight: 0, estimatedMinutes: -5, writeFiles: ["a.md"] });
  assert.equal(ignored.source, "estimated");
  assert.equal(ignored.score, 1);
});

test("file list falls back writeFiles, inspectFiles, then files", () => {
  const byWrite = estimateUnitWorkload({
    writeFiles: ["a.md"],
    inspectFiles: ["a.mjs"],
    files: ["a.mjs"],
  });
  assert.deepEqual(byWrite.files.map((entry) => entry.path), ["a.md"]);
  assert.equal(byWrite.breakdown.fileScore, 1);

  const byInspect = estimateUnitWorkload({ allowEmptyDiff: true, inspectFiles: ["a.mjs"] });
  assert.deepEqual(byInspect.files.map((entry) => entry.path), ["a.mjs"]);
  assert.equal(byInspect.breakdown.fileScore, 2);

  const emptyWrite = estimateUnitWorkload({ writeFiles: [], inspectFiles: ["a.mjs"] });
  assert.equal(emptyWrite.breakdown.fileScore, 2);

  const byFiles = estimateUnitWorkload({ writeFiles: [], inspectFiles: [], files: ["a.mjs"] });
  assert.equal(byFiles.breakdown.fileScore, 2);

  const nothing = estimateUnitWorkload({});
  assert.deepEqual(nothing.files, []);
  assert.equal(nothing.score, 0);
});

test("estimate combines files, role, requirement count, and model speed", () => {
  const plain = estimateUnitWorkload({ writeFiles: ["a.mjs", "b.mjs"], reqCount: 3 });
  assert.equal(plain.source, "estimated");
  assert.deepEqual(plain.breakdown, { fileScore: 4, roleFactor: 1, reqFactor: 1.3, modelFactor: 1 });
  assert.equal(plain.score, 5.2);
  assert.equal(plain.bucket, "M");

  const slow = estimateUnitWorkload({ writeFiles: ["a.mjs", "b.mjs"], reqCount: 3, hard: true });
  assert.equal(slow.score, 13);
  assert.equal(slow.bucket, "L");
  assert.equal(slow.breakdown.modelFactor, 2.5);

  const requirementsList = estimateUnitWorkload({ writeFiles: ["a.md"], requirements: ["x", "y"] });
  assert.equal(requirementsList.breakdown.reqFactor, 1.15);

  const empty = estimateUnitWorkload({});
  assert.equal(empty.score, 0);
  assert.equal(empty.bucket, "S");
});

test("scout and research roles cost 1.5 with a directory or three files", () => {
  const scoutThree = estimateUnitWorkload({
    role: "scout",
    speedTier: "fast",
    writeFiles: ["a.md", "b.md", "c.md"],
  });
  assert.equal(scoutThree.breakdown.roleFactor, 1.5);
  assert.equal(scoutThree.score, 4.5);

  const researchDir = estimateUnitWorkload({
    role: "research",
    speedTier: "fast",
    writeFiles: [{ path: "src", isDirectory: true }],
  });
  assert.equal(researchDir.breakdown.roleFactor, 1.5);
  assert.equal(researchDir.score, 4.5);

  const scoutTwo = estimateUnitWorkload({ role: "scout", speedTier: "fast", writeFiles: ["a.md", "b.md"] });
  assert.equal(scoutTwo.breakdown.roleFactor, 1);
  assert.equal(scoutTwo.score, 2);

  const builderMany = estimateUnitWorkload({
    role: "builder",
    speedTier: "fast",
    writeFiles: ["a.md", "b.md", "c.md"],
  });
  assert.equal(builderMany.breakdown.roleFactor, 1);
});

test("buckets: S below 4, M through 10, L above 10", () => {
  assert.equal(estimateUnitWorkload({ weight: 3.99 }).bucket, "S");
  assert.equal(estimateUnitWorkload({ weight: 4 }).bucket, "M");
  assert.equal(estimateUnitWorkload({ weight: 10 }).bucket, "M");
  assert.equal(estimateUnitWorkload({ weight: 10.01 }).bucket, "L");
});

test("a single-unit wave reports no mixing or skew but returns extremes", () => {
  const result = analyzeWaveBalance([{ id: "only", weight: 100, hard: true, writeFiles: ["a.md"] }]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.mixedSpeed, false);
  assert.equal(result.skewRatio, 1);
  assert.equal(result.maxScore, 100);
  assert.equal(result.minScore, 100);
  assert.equal(result.workloads.length, 1);
});

test("a single-unit wave still collects large-file warnings", (t) => {
  const root = makeRepo(t, { "big.md": 501 });
  const result = analyzeWaveBalance([{ id: "only", writeFiles: ["big.md"] }], { repoRoot: root });
  assert.equal(result.ok, true);
  assert.deepEqual(result.problems, []);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /large file/);
  assert.equal(result.maxScore, result.minScore);
});

test("empty wave returns zero extremes and ratio 1", () => {
  const result = analyzeWaveBalance([]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.maxScore, 0);
  assert.equal(result.minScore, 0);
  assert.equal(result.skewRatio, 1);
  assert.equal(result.mixedSpeed, false);
});

test("mixed speeds block without a reason, downgrade to warning with one", () => {
  const units = [
    { id: "fast", writeFiles: ["a.md"] },
    { id: "slow", writeFiles: ["b.md"], hard: true },
  ];
  const blocked = analyzeWaveBalance(units);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.mixedSpeed, true);
  assert.equal(blocked.problems.length, 1);
  assert.match(blocked.problems[0], /Mixed model speeds/);
  assert.match(blocked.problems[0], /slow=slow/);
  assert.match(blocked.problems[0], /fast=fast/);

  const shortReason = analyzeWaveBalance(units, { allowMixedSpeedReason: "short" });
  assert.equal(shortReason.ok, false);

  const waived = analyzeWaveBalance(units, { allowMixedSpeedReason: "the verifier must re-check acceptance" });
  assert.equal(waived.ok, true);
  assert.deepEqual(waived.problems, []);
  assert.equal(waived.warnings.length, 1);
  assert.match(waived.warnings[0], /waived/);
});

test("explicit weights still take part in speed tiering", () => {
  const result = analyzeWaveBalance([
    { id: "a", weight: 1 },
    { id: "b", weight: 1, effort: "max" },
  ]);
  assert.equal(result.mixedSpeed, true);
  assert.equal(result.workloads.find((entry) => entry.unitId === "b").speedTier, "slow");
  assert.equal(result.skewRatio, 1);
  assert.equal(result.problems.length, 1);
  assert.match(result.problems[0], /Mixed model speeds/);
});

test("skew blocks without a reason, downgrades to warning with one", () => {
  const units = [
    { id: "big", weight: 18 },
    { id: "small", weight: 2 },
  ];
  const blocked = analyzeWaveBalance(units);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.skewRatio, 9);
  assert.equal(blocked.problems.length, 1);
  assert.match(blocked.problems[0], /imbalance/);

  const waived = analyzeWaveBalance(units, { balanceOverrideReason: "both units share one research result" });
  assert.equal(waived.ok, true);
  assert.equal(waived.warnings.length, 1);
  assert.match(waived.warnings[0], /waived/);

  const custom = analyzeWaveBalance(units, { maxSkewRatio: 10 });
  assert.equal(custom.ok, true);
  assert.deepEqual(custom.problems, []);
});

test("an empty unit uses the 0.5 denominator floor", () => {
  const result = analyzeWaveBalance([{ id: "empty" }, { id: "one", weight: 1 }]);
  assert.equal(result.minScore, 0);
  assert.equal(result.skewRatio, 2);
  assert.equal(result.ok, true);
});

test("skew boundary around threshold 3", () => {
  const cases = [
    [3, 1, true],
    [3.01, 1, false],
    [10, 3.34, true],
    [10, 3.33, false],
  ];
  for (const [big, small, expectedOk] of cases) {
    const result = analyzeWaveBalance([
      { id: "big", weight: big },
      { id: "small", weight: small },
    ]);
    assert.equal(result.ok, expectedOk, `ratio ${big}/${small}`);
  }
});

test("estimatedMinutes at exact 3x boundary and scaling invariance", () => {
  const blocked = analyzeWaveBalance([
    { id: "big", estimatedMinutes: 40 },
    { id: "small", estimatedMinutes: 10 },
  ]);
  assert.equal(blocked.ok, false);
  assert.match(blocked.problems[0], /imbalance/);

  const passed = analyzeWaveBalance([
    { id: "big", estimatedMinutes: 120 },
    { id: "small", estimatedMinutes: 40 },
  ]);
  assert.equal(passed.ok, true);
  assert.deepEqual(passed.problems, []);
  assert.equal(passed.skewRatio, 3);

  const wide = analyzeWaveBalance([
    { id: "big", estimatedMinutes: 45 },
    { id: "small", estimatedMinutes: 3 },
  ]);
  assert.equal(wide.ok, false);
  assert.equal(wide.skewRatio, 15);
});

test("raw scores drive the ratio so display never says 3 exceeds 3", () => {
  const result = analyzeWaveBalance([
    { id: "big", weight: 10 },
    { id: "small", weight: 3.33 },
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.skewRatio, 3.01);
  assert.match(result.problems[0], /3\.01 exceeds 3/);
  assert.doesNotMatch(result.problems[0], /= 3 exceeds 3/);
});

test("fixed-seed scaling invariance keeps the verdict", () => {
  let state = 20261204;
  const random = () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  for (let i = 0; i < 40; i += 1) {
    const a = 5 + Math.floor(random() * 200);
    const b = 5 + Math.floor(random() * 200);
    const base = analyzeWaveBalance([
      { id: "a", estimatedMinutes: a },
      { id: "b", estimatedMinutes: b },
    ]);
    for (const factor of [2, 3, 7]) {
      const scaled = analyzeWaveBalance([
        { id: "a", estimatedMinutes: a * factor },
        { id: "b", estimatedMinutes: b * factor },
      ]);
      assert.equal(scaled.ok, base.ok, `${a}v${b} x${factor}`);
      assert.ok(Math.abs(scaled.skewRatio - base.skewRatio) <= 0.011, `${a}v${b} x${factor}`);
    }
  }
});

test("large files only warn and never block", (t) => {
  const root = makeRepo(t, { "big.md": 501, "small.md": 10 });
  const result = analyzeWaveBalance(
    [
      { id: "a", writeFiles: ["big.md"] },
      { id: "b", writeFiles: ["small.md"] },
    ],
    { repoRoot: root },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.problems, []);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /large file/);
  assert.match(result.warnings[0], /big\.md/);
});

test("workloads return score, bucket, source, and a unit-id fallback", () => {
  const result = analyzeWaveBalance([{ writeFiles: ["a.md"] }, { unitId: "u2", weight: 5 }]);
  assert.equal(result.workloads[0].unitId, "#1");
  assert.equal(result.workloads[1].unitId, "u2");
  assert.equal(result.workloads[0].bucket, "S");
  assert.equal(result.workloads[1].source, "explicit");
});
