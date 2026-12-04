const UNIT_SELECTOR_SEPARATOR = "/";

export function parseUnitSelector(raw) {
  const selector = String(raw ?? "").trim();
  if (!selector) return { ok: false, error: "unit selector must not be empty" };
  const parts = selector.split(UNIT_SELECTOR_SEPARATOR).map((part) => part.trim());
  if (parts.length === 1) return { ok: true, selector, waveId: null, unitId: parts[0] };
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { ok: true, selector, waveId: parts[0], unitId: parts[1] };
  }
  return { ok: false, error: `invalid unit selector: ${selector} (expected waveId/unitId or a plan-unique unitId)` };
}

function defaultDependsOn(rawWaves, index) {
  const previousId = index > 0 ? String(rawWaves[index - 1]?.id ?? "") : "";
  return previousId ? [previousId] : [];
}

function indexPlanUnits(waves) {
  const unitIdsByWave = new Map();
  const unitOccurrences = new Map();
  const unitWaveIds = new Map();
  for (const wave of waves) {
    const ids = new Set();
    for (const unit of Array.isArray(wave.units) ? wave.units : []) {
      const unitId = String(unit?.id ?? "");
      if (!unitId) continue;
      ids.add(unitId);
      unitOccurrences.set(unitId, (unitOccurrences.get(unitId) ?? 0) + 1);
      unitWaveIds.set(unitId, wave.id);
    }
    unitIdsByWave.set(wave.id, ids);
  }
  return { unitIdsByWave, unitOccurrences, unitWaveIds };
}

function resolveUnitDependency(problemWaveId, raw, { unitIdsByWave, unitOccurrences, unitWaveIds }) {
  const parsed = parseUnitSelector(raw);
  if (!parsed.ok) return { problem: `wave ${problemWaveId} has an invalid dependsOnUnits entry: ${parsed.error}` };
  if (!parsed.waveId) {
    if ((unitOccurrences.get(parsed.unitId) ?? 0) > 1) {
      return { problem: `wave ${problemWaveId} dependsOnUnits references a unit id that is not unique in the plan; use waveId/unitId: ${parsed.selector}` };
    }
    const waveId = unitWaveIds.get(parsed.unitId);
    if (!waveId) return { problem: `wave ${problemWaveId} dependsOnUnits references unknown unit: ${parsed.selector}` };
    return { dep: { waveId, unitId: parsed.unitId } };
  }
  const unitIds = unitIdsByWave.get(parsed.waveId);
  if (!unitIds) return { problem: `wave ${problemWaveId} dependsOnUnits references unknown wave: ${parsed.selector}` };
  if (!unitIds.has(parsed.unitId)) {
    return { problem: `wave ${problemWaveId} dependsOnUnits references unknown unit "${parsed.unitId}" in wave ${parsed.waveId}` };
  }
  return { dep: { waveId: parsed.waveId, unitId: parsed.unitId } };
}

function collectWaveCycles(waves) {
  const adjacency = new Map(
    waves.map((wave) => [
      wave.id,
      new Set([...wave.dependsOn, ...wave.dependsOnUnits.map((dep) => dep.waveId)]),
    ]),
  );
  const colors = new Map();
  const cycles = [];
  function visit(id, path) {
    const color = colors.get(id) ?? 0;
    if (color === 2) return;
    if (color === 1) {
      cycles.push([...path, id].join(" -> "));
      return;
    }
    colors.set(id, 1);
    for (const dependency of adjacency.get(id) ?? []) {
      if (adjacency.has(dependency)) visit(dependency, [...path, id]);
    }
    colors.set(id, 2);
  }
  for (const wave of waves) visit(wave.id, []);
  return cycles;
}

export function resolveWaveDependencies(plan) {
  const rawWaves = Array.isArray(plan?.waves) ? plan.waves : [];
  if (rawWaves.length === 0) return { ok: false, problems: ["waves must be a non-empty array"], waves: [] };

  const problems = [];
  const waves = rawWaves.map((rawWave, index) => {
    const wave = { ...(rawWave ?? {}) };
    wave.id = String(wave.id ?? "");
    for (const field of ["dependsOn", "dependsOnUnits"]) {
      const value = wave[field];
      if (value !== undefined && value !== null && !Array.isArray(value)) {
        problems.push(`wave ${wave.id} field ${field} must be an array`);
      }
    }
    const declaresUnitDependencies = Array.isArray(wave.dependsOnUnits);
    const explicitDependsOn = Array.isArray(wave.dependsOn)
      ? [...new Set(wave.dependsOn.map((dep) => String(dep ?? "").trim()))]
      : null;
    wave.dependsOn = explicitDependsOn ?? (declaresUnitDependencies ? [] : defaultDependsOn(rawWaves, index));
    return wave;
  });
  const rawUnitDependenciesPerWave = rawWaves.map((rawWave) =>
    Array.isArray(rawWave?.dependsOnUnits) ? rawWave.dependsOnUnits : [],
  );

  const waveIds = new Set(waves.map((wave) => wave.id));
  const unitIndex = indexPlanUnits(waves);

  for (const wave of waves) {
    for (const dependency of wave.dependsOn) {
      if (!waveIds.has(dependency)) problems.push(`wave ${wave.id} dependsOn references unknown wave: ${dependency}`);
      if (dependency === wave.id) problems.push(`wave ${wave.id} cannot depend on itself`);
    }
  }

  waves.forEach((wave, index) => {
    const resolved = [];
    const seen = new Set();
    for (const raw of rawUnitDependenciesPerWave[index]) {
      const result = resolveUnitDependency(wave.id, raw, unitIndex);
      if (result.problem) {
        problems.push(result.problem);
        continue;
      }
      if (result.dep.waveId === wave.id) {
        problems.push(`wave ${wave.id} cannot depend on a unit in its own wave: ${String(raw).trim()}`);
        continue;
      }
      const key = `${result.dep.waveId}/${result.dep.unitId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      resolved.push(result.dep);
    }
    wave.dependsOnUnits = resolved;
  });

  for (const cycle of collectWaveCycles(waves)) problems.push(`wave dependency cycle: ${cycle}`);

  return { ok: problems.length === 0, problems, waves };
}

export function checkDependenciesSatisfied(wave, stateWaves = {}) {
  const unsatisfied = [];
  for (const dependency of wave?.dependsOn ?? []) {
    const status = stateWaves?.[dependency]?.status ?? null;
    if (status !== "integrated") unsatisfied.push({ kind: "wave", waveId: dependency, status });
  }
  for (const dependency of wave?.dependsOnUnits ?? []) {
    const waveState = stateWaves?.[dependency.waveId];
    const integratedUnits = Array.isArray(waveState?.integratedUnits) ? waveState.integratedUnits : [];
    if (waveState?.status === "integrated" || integratedUnits.includes(dependency.unitId)) continue;
    unsatisfied.push({
      kind: "unit",
      waveId: dependency.waveId,
      unitId: dependency.unitId,
      status: waveState?.status ?? null,
    });
  }
  return { ok: unsatisfied.length === 0, unsatisfied };
}

export function selectPendingUnits(units, selectors, { waveId = null, integratedUnits = [] } = {}) {
  const problems = [];
  const unitIds = (Array.isArray(units) ? units : [])
    .map((unit) => String(unit?.unitId ?? unit?.id ?? ""))
    .filter(Boolean);
  const known = new Set(unitIds);
  const merged = new Set((Array.isArray(integratedUnits) ? integratedUnits : []).map(String));
  const wanted = new Set();
  const selectorText = String(selectors ?? "").trim();
  const defaultAll = Array.isArray(selectors)
    ? selectors.length === 0
    : selectorText === "";
  let list = [];
  if (Array.isArray(selectors)) {
    list = selectors;
  } else if (!defaultAll) {
    list = selectorText.split(",").map((item) => item.trim());
    if (list.some((item) => !item)) {
      problems.push(`invalid --units value: ${selectorText}`);
      list = [];
    }
  }

  if (defaultAll) {
    for (const unitId of unitIds) wanted.add(unitId);
  } else {
    for (const raw of list) {
      const parsed = parseUnitSelector(raw);
      if (!parsed.ok) {
        problems.push(parsed.error);
        continue;
      }
      if (parsed.waveId && parsed.waveId !== waveId) {
        problems.push(`--units references a unit that does not exist in the current wave: ${parsed.selector}`);
        continue;
      }
      if (!known.has(parsed.unitId)) {
        problems.push(`--units references a unit that does not exist in the current wave: ${parsed.selector}`);
        continue;
      }
      wanted.add(parsed.unitId);
    }
  }

  return {
    ok: problems.length === 0,
    pending: unitIds.filter((unitId) => wanted.has(unitId) && !merged.has(unitId)),
    skipped: unitIds.filter((unitId) => wanted.has(unitId) && merged.has(unitId)),
    problems,
  };
}

export function mergePartialIntegrationState(waveState, plannedUnitIds, newlyIntegrated, { cleanupPending = [] } = {}) {
  const toIds = (list) => [
    ...new Set(
      (Array.isArray(list) ? list : [])
        .map((id) => String(id ?? "").trim())
        .filter(Boolean),
    ),
  ];
  const previous = toIds(waveState?.integratedUnits);
  const added = toIds(newlyIntegrated);
  const integratedUnits = toIds([...previous, ...added]);
  const planned = toIds(plannedUnitIds);
  const remaining = planned.filter((unitId) => !integratedUnits.includes(unitId));
  const allIntegrated = remaining.length === 0;
  const status = !allIntegrated
    ? integratedUnits.length === 0
      ? String(waveState?.status ?? "dispatched")
      : "partial_integrated"
    : Array.isArray(cleanupPending) && cleanupPending.length > 0
      ? "cleanup_pending"
      : "integrated";
  return { status, integratedUnits, allIntegrated, remaining };
}
