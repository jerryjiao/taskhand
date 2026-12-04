import test from "node:test";
import assert from "node:assert/strict";

import {
  checkDependenciesSatisfied,
  mergePartialIntegrationState,
  parseUnitSelector,
  resolveWaveDependencies,
  selectPendingUnits,
} from "./taskhand-dag.mjs";

const makeUnit = (id) => ({ id, role: "implementation" });
const makeWave = (id, unitIds = [], extra = {}) => ({ id, units: unitIds.map(makeUnit), ...extra });
const findWave = (waves, id) => waves.find((wave) => wave.id === id);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("parseUnitSelector parses waveId/unitId and plan-unique unitId", () => {
  assert.deepEqual(parseUnitSelector("wave1/alpha"), {
    ok: true,
    selector: "wave1/alpha",
    waveId: "wave1",
    unitId: "alpha",
  });
  assert.deepEqual(parseUnitSelector("  alpha  "), { ok: true, selector: "alpha", waveId: null, unitId: "alpha" });
  assert.equal(parseUnitSelector("  wave1/alpha  ").waveId, "wave1");
  for (const invalid of ["", "   ", "a/b/c", "/alpha", "wave1/"]) {
    assert.equal(parseUnitSelector(invalid).ok, false, invalid);
  }
});

test("resolveWaveDependencies defaults to chaining the previous wave", () => {
  const result = resolveWaveDependencies({
    waves: [makeWave("w1", ["a"]), makeWave("w2", ["b"]), makeWave("w3", ["c"])],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.waves.map((wave) => wave.dependsOn), [[], ["w1"], ["w2"]]);
  assert.deepEqual(result.waves.map((wave) => wave.dependsOnUnits), [[], [], []]);
});

test("resolveWaveDependencies lets explicit dependsOn override default chaining", () => {
  const result = resolveWaveDependencies({
    waves: [
      makeWave("w1", ["a"]),
      makeWave("w2", ["b"], { dependsOn: [] }),
      makeWave("w3", ["c"], { dependsOn: ["w1"] }),
    ],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.waves.map((wave) => wave.dependsOn), [[], [], ["w1"]]);
});

test("resolveWaveDependencies resolves dependsOnUnits and suppresses whole-wave defaults", () => {
  const result = resolveWaveDependencies({
    waves: [
      makeWave("w1", ["alpha", "beta"]),
      makeWave("w2", ["gamma"], { dependsOnUnits: ["w1/alpha", "beta"] }),
      makeWave("w3", ["delta"], { dependsOnUnits: [] }),
    ],
  });
  assert.equal(result.ok, true);
  const w2 = findWave(result.waves, "w2");
  assert.deepEqual(w2.dependsOn, []);
  assert.deepEqual(w2.dependsOnUnits, [
    { waveId: "w1", unitId: "alpha" },
    { waveId: "w1", unitId: "beta" },
  ]);
  const w3 = findWave(result.waves, "w3");
  assert.deepEqual(w3.dependsOn, []);
  assert.deepEqual(w3.dependsOnUnits, []);
});

test("resolveWaveDependencies deduplicates repeated unit dependencies", () => {
  const result = resolveWaveDependencies({
    waves: [makeWave("w1", ["alpha"]), makeWave("w2", ["beta"], { dependsOnUnits: ["w1/alpha", "alpha", "w1/alpha"] })],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(findWave(result.waves, "w2").dependsOnUnits, [{ waveId: "w1", unitId: "alpha" }]);
});

test("resolveWaveDependencies rejects unknown, ambiguous and self references", () => {
  const result = resolveWaveDependencies({
    waves: [
      makeWave("w1", ["alpha"], { dependsOn: ["ghost"], dependsOnUnits: ["w1/alpha"] }),
      makeWave("w2", ["beta"], { dependsOnUnits: ["w9/alpha", "missing", "a/b/c"] }),
      makeWave("w3", ["alpha"], { dependsOnUnits: ["alpha"] }),
    ],
  });
  assert.equal(result.ok, false);
  const problems = result.problems.join("\n");
  assert.match(problems, /unknown wave: ghost/);
  assert.match(problems, /cannot depend on a unit in its own wave/);
  assert.match(problems, /unknown wave: w9\/alpha/);
  assert.match(problems, /unknown unit: missing/);
  assert.match(problems, /invalid unit selector: a\/b\/c/);
  assert.match(problems, /not unique/);
});

test("resolveWaveDependencies detects cycles from both wave and unit dependencies", () => {
  const waveCycle = resolveWaveDependencies({
    waves: [makeWave("w1", ["a"], { dependsOn: ["w2"] }), makeWave("w2", ["b"], { dependsOn: ["w1"] })],
  });
  assert.equal(waveCycle.ok, false);
  assert.match(waveCycle.problems.join("\n"), /cycle/);

  const unitCycle = resolveWaveDependencies({
    waves: [
      makeWave("w1", ["a"], { dependsOnUnits: ["w2/b"] }),
      makeWave("w2", ["b"], { dependsOnUnits: ["w1/a"] }),
    ],
  });
  assert.equal(unitCycle.ok, false);
  assert.match(unitCycle.problems.join("\n"), /cycle/);

  const selfCycle = resolveWaveDependencies({
    waves: [makeWave("w1", ["a"], { dependsOn: ["w1"] })],
  });
  assert.equal(selfCycle.ok, false);
  assert.match(selfCycle.problems.join("\n"), /cannot depend on itself/);
});

test("checkDependenciesSatisfied requires depended waves to be integrated", () => {
  const wave = { id: "w2", dependsOn: ["w1"], dependsOnUnits: [] };
  assert.deepEqual(checkDependenciesSatisfied(wave, { w1: { status: "integrated" } }), { ok: true, unsatisfied: [] });
  for (const status of ["partial_integrated", "cleanup_pending", "dispatched", undefined]) {
    const result = checkDependenciesSatisfied(wave, status ? { w1: { status, integratedUnits: ["a"] } } : {});
    assert.equal(result.ok, false, String(status));
    assert.deepEqual(result.unsatisfied, [{ kind: "wave", waveId: "w1", status: status ?? null }]);
  }
});

test("checkDependenciesSatisfied accepts unit dependencies satisfied by early integration", () => {
  const wave = { id: "w3", dependsOn: [], dependsOnUnits: [{ waveId: "w2", unitId: "alpha" }] };
  assert.equal(checkDependenciesSatisfied(wave, { w2: { status: "partial_integrated", integratedUnits: ["alpha"] } }).ok, true);
  assert.equal(checkDependenciesSatisfied(wave, { w2: { status: "integrated" } }).ok, true);
  const blocked = checkDependenciesSatisfied(wave, { w2: { status: "partial_integrated", integratedUnits: ["beta"] } });
  assert.deepEqual(blocked.unsatisfied, [{ kind: "unit", waveId: "w2", unitId: "alpha", status: "partial_integrated" }]);
  const missing = checkDependenciesSatisfied(wave, {});
  assert.deepEqual(missing.unsatisfied, [{ kind: "unit", waveId: "w2", unitId: "alpha", status: null }]);
});

test("resolveWaveDependencies output feeds checkDependenciesSatisfied directly", () => {
  const { waves } = resolveWaveDependencies({
    waves: [makeWave("w1", ["alpha", "beta"]), makeWave("w2", ["gamma"], { dependsOnUnits: ["w1/beta"] })],
  });
  const w2 = findWave(waves, "w2");
  assert.equal(checkDependenciesSatisfied(w2, { w1: { status: "partial_integrated", integratedUnits: ["beta"] } }).ok, true);
  assert.equal(checkDependenciesSatisfied(w2, { w1: { status: "partial_integrated", integratedUnits: [] } }).ok, false);
});

test("selectPendingUnits selects all by default and skips already integrated units", () => {
  const units = [{ unitId: "alpha" }, { unitId: "beta" }, { unitId: "gamma" }];
  const result = selectPendingUnits(units, null, { waveId: "w1", integratedUnits: ["beta"] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.pending, ["alpha", "gamma"]);
  assert.deepEqual(result.skipped, ["beta"]);
  assert.deepEqual(selectPendingUnits(units, "", { waveId: "w1" }).pending, ["alpha", "beta", "gamma"]);
});

test("selectPendingUnits validates --units existence and filters by selection", () => {
  const units = [{ unitId: "alpha" }, { unitId: "beta" }];
  const selected = selectPendingUnits(units, "w1/alpha,w1/beta", { waveId: "w1", integratedUnits: ["alpha"] });
  assert.equal(selected.ok, true);
  assert.deepEqual(selected.pending, ["beta"]);
  assert.deepEqual(selected.skipped, ["alpha"]);
  assert.deepEqual(selectPendingUnits(units, ["alpha", "w1/alpha"], { waveId: "w1" }).pending, ["alpha"]);

  const unknown = selectPendingUnits(units, ["w1/ghost"], { waveId: "w1" });
  assert.equal(unknown.ok, false);
  assert.match(unknown.problems.join("\n"), /ghost/);

  const foreignWave = selectPendingUnits(units, ["w9/alpha"], { waveId: "w1" });
  assert.equal(foreignWave.ok, false);

  const malformed = selectPendingUnits(units, ["a/b/c"], { waveId: "w1" });
  assert.equal(malformed.ok, false);

  const bare = selectPendingUnits(units, ["beta"], { waveId: "w1" });
  assert.deepEqual(bare.pending, ["beta"]);
});

test("mergePartialIntegrationState merges old and new integrated units and reports per-unit status", () => {
  const partial = mergePartialIntegrationState(
    { status: "partial_integrated", integratedUnits: ["alpha"] },
    ["alpha", "beta", "gamma"],
    ["beta", "beta"],
  );
  assert.deepEqual(partial.integratedUnits, ["alpha", "beta"]);
  assert.deepEqual(partial.remaining, ["gamma"]);
  assert.equal(partial.allIntegrated, false);
  assert.equal(partial.status, "partial_integrated");

  const initial = mergePartialIntegrationState(undefined, ["alpha", "beta"], ["alpha"]);
  assert.deepEqual(initial.integratedUnits, ["alpha"]);
  assert.equal(initial.status, "partial_integrated");

  const done = mergePartialIntegrationState({ integratedUnits: ["alpha", "beta"] }, ["alpha", "beta"], ["beta"]);
  assert.deepEqual(done.integratedUnits, ["alpha", "beta"]);
  assert.equal(done.allIntegrated, true);
  assert.equal(done.status, "integrated");

  const clean = mergePartialIntegrationState({}, ["alpha"], ["alpha"], { cleanupPending: [{ unitId: "alpha" }] });
  assert.equal(clean.status, "cleanup_pending");
});

test("random forward-dependency plans always resolve and point only to earlier waves", () => {
  const rnd = mulberry32(20261204);
  for (let round = 0; round < 100; round += 1) {
    const size = 1 + Math.floor(rnd() * 6);
    const waves = [];
    for (let index = 0; index < size; index += 1) {
      const extra = {};
      if (index > 0 && rnd() < 0.5) {
        const targets = [];
        for (let earlier = 0; earlier < index; earlier += 1) {
          if (rnd() < 0.4) targets.push(`w${earlier}/u${earlier}${rnd() < 0.5 ? "a" : "b"}`);
        }
        extra.dependsOnUnits = targets;
        if (rnd() < 0.5) extra.dependsOn = waves.filter(() => rnd() < 0.4).map((wave) => wave.id);
      }
      waves.push(makeWave(`w${index}`, [`u${index}a`, `u${index}b`], extra));
    }
    const result = resolveWaveDependencies({ waves });
    assert.equal(result.ok, true, result.problems.join("; "));
    const order = new Map(waves.map((wave, index) => [wave.id, index]));
    for (const wave of result.waves) {
      for (const dependency of wave.dependsOn) {
        assert.ok(order.get(dependency) < order.get(wave.id), `${dependency} -> ${wave.id}`);
      }
      for (const dependency of wave.dependsOnUnits) {
        assert.ok(order.get(dependency.waveId) < order.get(wave.id), `${dependency.waveId} -> ${wave.id}`);
      }
    }
  }
});

test("any early-wave dependency on a later-wave unit triggers cycle detection", () => {
  for (let size = 2; size <= 6; size += 1) {
    for (let from = 0; from < size; from += 1) {
      for (let to = from + 1; to < size; to += 1) {
        const waves = Array.from({ length: size }, (_, index) => makeWave(`w${index}`, [`u${index}`]));
        waves[from].dependsOnUnits = [`w${to}/u${to}`];
        const result = resolveWaveDependencies({ waves });
        assert.equal(result.ok, false, `w${from} -> w${to}`);
        assert.match(result.problems.join("\n"), /cycle/);
      }
    }
  }
});

test("parseUnitSelector handles single segments without empty-part dead branches", () => {
  assert.equal(parseUnitSelector("solo").ok, true);
  assert.equal(parseUnitSelector("/").ok, false);
  assert.equal(parseUnitSelector(" / ").ok, false);
});

test("resolveWaveDependencies rejects non-array dependsOn and dependsOnUnits", () => {
  const badUnits = resolveWaveDependencies({
    waves: [makeWave("w1", ["a"]), makeWave("w2", ["b"], { dependsOnUnits: "w1/a" })],
  });
  assert.equal(badUnits.ok, false);
  assert.match(badUnits.problems.join("\n"), /dependsOnUnits must be an array/);

  const badWaves = resolveWaveDependencies({
    waves: [makeWave("w1", ["a"]), makeWave("w2", ["b"], { dependsOn: "w1" })],
  });
  assert.equal(badWaves.ok, false);
  assert.match(badWaves.problems.join("\n"), /dependsOn must be an array/);
});

test("resolveWaveDependencies trims and deduplicates dependsOn", () => {
  const result = resolveWaveDependencies({
    waves: [makeWave("w1", ["a"]), makeWave("w2", ["b"]), makeWave("w3", ["c"], { dependsOn: [" w1 ", "w1", "w2"] })],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(findWave(result.waves, "w3").dependsOn, ["w1", "w2"]);
});

test("selectPendingUnits rejects separator-only --units and tolerates non-array units", () => {
  const units = [{ unitId: "alpha" }, { unitId: "beta" }];
  for (const bad of [",", " , ", "alpha,,beta", ",alpha"]) {
    const result = selectPendingUnits(units, bad, { waveId: "w1" });
    assert.equal(result.ok, false, bad);
    assert.deepEqual(result.pending, [], bad);
  }
  const noUnits = selectPendingUnits(null, null, { waveId: "w1" });
  assert.equal(noUnits.ok, true);
  assert.deepEqual(noUnits.pending, []);
});

test("mergePartialIntegrationState keeps untouched waves out of partial state and filters blank IDs", () => {
  const untouched = mergePartialIntegrationState(undefined, ["alpha", "beta"], []);
  assert.deepEqual(untouched.integratedUnits, []);
  assert.deepEqual(untouched.remaining, ["alpha", "beta"]);
  assert.equal(untouched.allIntegrated, false);
  assert.equal(untouched.status, "dispatched");

  const preserved = mergePartialIntegrationState({ status: "cleanup_pending", integratedUnits: [] }, ["alpha"], []);
  assert.equal(preserved.status, "cleanup_pending");

  const filtered = mergePartialIntegrationState({ integratedUnits: ["", "alpha"] }, ["alpha", " ", "beta"], ["", "beta", "beta"]);
  assert.deepEqual(filtered.integratedUnits, ["alpha", "beta"]);
  assert.deepEqual(filtered.remaining, []);
  assert.equal(filtered.allIntegrated, true);
  assert.equal(filtered.status, "integrated");
});
