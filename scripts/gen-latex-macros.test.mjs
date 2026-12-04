import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const script = new URL("../paper/scripts/gen-latex-macros.mjs", import.meta.url);
const stats = new URL("../paper/generated-stats.tex", import.meta.url);
const dispatches = new URL("../paper/data/telemetry-dispatches.jsonl", import.meta.url);

const PARALLEL_COST_MACROS = [
  ["waves", "singleUnitWaves", "ThParallelWaveSingleUnitWaves"],
  ["waves", "multiUnitWaves", "ThParallelWaveMultiUnitWaves"],
  ["waves", "multiUnitUnits", "ThParallelWaveMultiUnitUnits"],
  ["waves", "meanMultiUnitWidth", "ThParallelWaveMeanMultiUnitWidth"],
  ["intervals", "dispatchesWithDuration", "ThParallelIntervalDispatchesWithDuration"],
  ["intervals", "sumMs", "ThParallelIntervalSumMs"],
  ["intervals", "unionMs", "ThParallelIntervalUnionMs"],
  ["intervals", "savedMs", "ThParallelIntervalSavedMs"],
  ["intervals", "overallSpeedup", "ThParallelIntervalOverallSpeedup"],
  ["intervals", "overlappingDispatches", "ThParallelIntervalOverlappingDispatches"],
  ["intervals", "overlapClusters", "ThParallelIntervalOverlapClusters"],
  ["intervals", "clusterSumMs", "ThParallelIntervalClusterSumMs"],
  ["intervals", "clusterUnionMs", "ThParallelIntervalClusterUnionMs"],
  ["intervals", "clusterSpeedup", "ThParallelIntervalClusterSpeedup"],
  ["intervals", "maxSimultaneous", "ThParallelIntervalMaxSimultaneous"],
  ["costOffloading", "primaryDispatches", "ThCostPrimaryDispatches"],
  ["costOffloading", "otherDispatches", "ThCostOtherDispatches"],
  ["costOffloading", "primaryInputTokens", "ThCostPrimaryInputTokens"],
  ["costOffloading", "primaryOutputTokens", "ThCostPrimaryOutputTokens"],
  ["costOffloading", "primaryTotalTokens", "ThCostPrimaryTotalTokens"],
  ["costOffloading", "otherTotalTokens", "ThCostOtherTotalTokens"],
  ["costOffloading", "primaryDurationMs", "ThCostPrimaryDurationMs"],
  ["costOffloading", "otherDurationMs", "ThCostOtherDurationMs"],
];

function parallelCostBlock(loaded, block) {
  return block === "costOffloading"
    ? loaded.telemetry.costOffloading
    : loaded.telemetry.parallelism[block];
}


function run(args, { nodeArgs = [], cwd } = {}) {
  return spawnSync(process.execPath, [...nodeArgs, script.pathname, ...args], {
    cwd,
    encoding: "utf8",
  });
}

test("direct --check passes on the committed macros", () => {
  const result = run(["--check"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^macros ok \d+\n$/);
});

test("symlink --check passes with and without preserve-symlinks-main", () => {
  const dir = mkdtempSync(join(tmpdir(), "gen-latex-macros-"));
  const link = join(dir, "gen-latex-macros.mjs");
  symlinkSync(script.pathname, link);
  try {
    for (const nodeArgs of [[], ["--preserve-symlinks-main"]]) {
      const result = spawnSync(process.execPath, [...nodeArgs, link, "--check"], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, `${nodeArgs.join(" ")} ${result.stderr}`);
      assert.match(result.stdout, /^macros ok \d+\n$/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("importing the generator has no side effects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gen-latex-macros-"));
  const link = join(dir, "gen-latex-macros.mjs");
  symlinkSync(script.pathname, link);
  try {
    const before = readFileSync(stats, "utf8");
    await import(pathToFileURL(link).href);
    assert.equal(readFileSync(stats, "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--check reports drift and exits 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "gen-latex-macros-"));
  const out = join(dir, "generated-stats.tex");
  writeFileSync(out, "\\newcommand{\\ThDrift}{1}\n");
  try {
    const result = run(["--check", "--out", out]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /generated-stats drift/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("longest idle gap between dispatch days is 13", async () => {
  const { longestIdleGapDays } = await import(script.href);
  assert.equal(longestIdleGapDays(dispatches.pathname), 13);
  assert.match(readFileSync(stats, "utf8"), /\\newcommand\{\\ThDispatchLongestIdleGapDays\}\{13\}/);
});

test("parallelism and cost macros match fixed sources in 414 unique macros", async () => {
  const { loadAll, render, assertUnique } = await import(script.href);
  const loaded = loadAll();
  const text = render(loaded);
  for (const [block, key, name] of PARALLEL_COST_MACROS) {
    assert.ok(
      text.includes(`\\newcommand{\\${name}}{${parallelCostBlock(loaded, block)[key]}}`),
      name,
    );
  }
  assert.equal(assertUnique(text), 414);
  assert.equal(text.includes("ThParallelIntervalSource"), false);
  assert.equal(text.includes("ThCostPrimaryWorkerFamilies"), false);
});

test("parallelism and cost reject non-numeric metric fields", async () => {
  const { loadAll, render } = await import(script.href);
  for (const [block, key] of PARALLEL_COST_MACROS) {
    for (const bad of [null, "1", Number.NaN]) {
      const loaded = loadAll();
      parallelCostBlock(loaded, block)[key] = bad;
      assert.throws(() => render(loaded), /not a finite number/, `${block}.${key}`);
    }
  }
  const loaded = loadAll();
  loaded.telemetry.parallelism.intervals.source = 42;
  loaded.telemetry.costOffloading.primaryWorkerFamilies = 7;
  const text = render(loaded);
  assert.equal(text.includes("ThParallelIntervalSource"), false);
  assert.equal(text.includes("ThCostPrimaryWorkerFamilies"), false);
});

test("outcome and self-hosting macros track their sources and drift", async () => {
  const { loadAll, render } = await import(script.href);
  const text = render(loadAll());
  const summary = JSON.parse(
    readFileSync(new URL("../paper/data/telemetry-summary.json", import.meta.url), "utf8"),
  );
  const selfHost = JSON.parse(
    readFileSync(new URL("../paper/data/self-hosting-case.json", import.meta.url), "utf8"),
  );
  const expected = {
    ThOutcomeTaskDispatchedTasks: summary.outcomes.tasks.dispatchedTasks,
    ThOutcomeTaskFirstPassTasks: summary.outcomes.tasks.firstPassTasks,
    ThOutcomeWaveMergedWaves: summary.outcomes.waves.mergedWaves,
    ThOutcomeWaveReworkedMerged: summary.outcomes.waves.reworkedMerged,
    ThSelfHostWaves: selfHost.summary.waves,
    ThSelfHostCodeWaves: selfHost.summary.codeWaves,
    ThSelfHostDocWaves: selfHost.summary.docWaves,
    ThSelfHostTotalFindings: selfHost.summary.totalFindings,
    ThSelfHostResolvedByRework: selfHost.summary.resolvedByRework,
    ThSelfHostResolvedByTakeover: selfHost.summary.resolvedByTakeover,
    ThSelfHostDataAndPrivacy: selfHost.categories.dataAndPrivacy,
    ThSelfHostWaveOneTotalFindings: selfHost.waves[0].totalFindings,
    ThSelfHostWaveOneReworkRounds: selfHost.waves[0].reworkRounds,
    ThSelfHostWaveSixReworkRounds: selfHost.waves[5].reworkRounds,
  };
  for (const [name, value] of Object.entries(expected)) {
    assert.ok(text.includes(`\\newcommand{\\${name}}{${value}}`), name);
  }
  assert.equal(readFileSync(stats, "utf8"), text);
  const dir = mkdtempSync(join(tmpdir(), "gen-latex-macros-"));
  const out = join(dir, "generated-stats.tex");
  try {
    writeFileSync(out, text);
    assert.equal(run(["--check", "--out", out]).status, 0);
    const mutated = join(dir, "drifted.tex");
    writeFileSync(
      mutated,
      text.replace(/\\ThSelfHostTotalFindings\}\{\d+\}/, "\\ThSelfHostTotalFindings}{999999}"),
    );
    const drifted = run(["--check", "--out", mutated]);
    assert.equal(drifted.status, 1);
    assert.match(drifted.stderr, /generated-stats drift/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
