#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DISPATCHES_NAME = "telemetry-dispatches.jsonl";
const WAVES_NAME = "telemetry-waves.jsonl";
const SUMMARY_NAME = "telemetry-summary.json";
const DEFAULT_EXCLUDE_PLAN_PREFIX = "taskhand-paper-";
const DEFAULT_CUTOFF = "2026-12-02T05:30:00Z";
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const GENERIC_PII = /\/Users\/|\/home\/|@[A-Za-z0-9._-]/i;
const ABSOLUTE_PATH = /(?:^|[\s"'=:(])(?:\/Users\/|\/home\/|\/[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)+)/;

const ENGINE_NAMES = new Map([
  ["claude", "claude-cli"],
  ["magpie", "gateway"],
  ["zcode", "legacy-engine"],
  ["ligong", "worker-pool"],
  ["t3", "host-orchestrator"],
]);

const CHANNEL_NAMES = new Map([
  ["primary", "primary-key"],
  ["alt", "alt-key"],
  ["magpie", "gateway"],
]);

const PUBLIC_FAMILIES = [
  ["glm", "glm"],
  ["deepseek", "deepseek"],
  ["qwen", "qwen"],
  ["kimi", "kimi"],
  ["grok", "grok"],
  ["claude", "claude"],
  ["gpt", "gpt"],
  ["gemini", "gemini"],
];

const PRIMARY_WORKER_FAMILIES = ["deepseek", "glm", "worker-pool"];

function pad(value, width) {
  return String(value).padStart(width, "0");
}

function parseArgs(argv, env = process.env) {
  const opts = {
    logFile: join(homedir(), ".ligong", "log.jsonl"),
    wavesDir: join(homedir(), ".ligong", "waves"),
    outDir: resolve("paper/data"),
    fromAnon: false,
    verify: false,
    selfTest: false,
    check: false,
    excludePlanPrefix: DEFAULT_EXCLUDE_PLAN_PREFIX,
    cutoff: DEFAULT_CUTOFF,
    denyPattern: env.TELEMETRY_DENY_PATTERN || null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--from-anon") opts.fromAnon = true;
    else if (arg === "--verify") opts.verify = true;
    else if (arg === "--self-test") opts.selfTest = true;
    else if (arg === "--check") opts.check = true;
    else if (arg === "--log-file") opts.logFile = resolve(argv[++i]);
    else if (arg === "--waves-dir") opts.wavesDir = resolve(argv[++i]);
    else if (arg === "--out-dir") opts.outDir = resolve(argv[++i]);
    else if (arg === "--exclude-plan-prefix") opts.excludePlanPrefix = argv[++i] ?? "";
    else if (arg === "--cutoff") opts.cutoff = argv[++i] ?? "";
    else if (arg === "--deny-pattern") {
      const value = argv[++i];
      if (!value) throw new Error("--deny-pattern requires a regex");
      opts.denyPattern = value;
    } else throw new Error(`unknown argument ${arg}`);
  }
  if (opts.cutoff && !Number.isFinite(Date.parse(opts.cutoff))) {
    throw new Error(`invalid --cutoff ${opts.cutoff}`);
  }
  return opts;
}

function readJsonl(file) {
  const text = readFileSync(file, "utf8");
  return text.split("\n").filter(Boolean).map((line, index) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`invalid jsonl ${file}:${index + 1}`);
    }
  });
}

function jsonlText(rows) {
  return rows.length ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "";
}

function ordinal(order, key, width) {
  if (!order.has(key)) order.set(key, `slot_${pad(order.size + 1, width)}`);
  return order.get(key);
}

function projectKey(project) {
  if (typeof project !== "string" || !project.trim()) return "";
  const normalized = project.trim().split(/[\\/]+/).filter(Boolean).join("/");
  return sha(normalized, 16);
}

const WORKER_POOL = "ligong";

function publicFamily(model) {
  if (typeof model !== "string" || !model) return null;
  const segments = model.toLowerCase().split("/");
  const leaf = segments.pop().split("@")[0];
  const named = PUBLIC_FAMILIES.find(([needle]) => leaf.includes(needle));
  if (named) return named[1];
  if (segments.at(-1) === "group" && (leaf === WORKER_POOL || leaf.startsWith(`${WORKER_POOL}[`))) return "worker-pool";
  return "other";
}

function publicLabel(value, names) {
  if (value == null) return null;
  return names.get(String(value).toLowerCase()) ?? "other";
}

function publicChannel(channel) {
  return publicLabel(channel, CHANNEL_NAMES);
}

function publicEngine(engine) {
  return publicLabel(engine, ENGINE_NAMES);
}

function sha(value, length = 16) {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

let activeDeny = null;

function compileDenyPattern(source) {
  if (source == null || source === "") return null;
  let pattern;
  try {
    pattern = new RegExp(source, "i");
  } catch {
    throw new Error(`invalid deny pattern ${source}`);
  }
  if (pattern.test("")) throw new Error("deny pattern matches empty text");
  return pattern;
}

function useDenyPattern(source) {
  activeDeny = compileDenyPattern(source);
}

function withDeny(source, fn) {
  const saved = activeDeny;
  useDenyPattern(source);
  try {
    return fn();
  } finally {
    activeDeny = saved;
  }
}

function assertClean(label, value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const leak = text.match(GENERIC_PII) ?? (activeDeny && text.match(activeDeny)) ?? text.match(ABSOLUTE_PATH);
  if (leak) throw new Error(`anonymization rejected ${label}: ${leak[0]}`);
}

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function hourStamp(value) {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(Math.floor(parsed / HOUR_MS) * HOUR_MS).toISOString().replace(".000Z", "Z");
}

function unitAlias(scope, unit) {
  if (unit == null || unit === "") return null;
  return `u_${sha(`${scope}\u0000${String(unit)}`, 8)}`;
}

function withinCutoff(stamp, cutoff) {
  return !cutoff || !stamp || Date.parse(stamp) < Date.parse(cutoff);
}

function fallbackScopeFor(events, filters) {
  const scopes = new Set(
    events
      .filter((event) => withinCutoff(event.ts, filters.cutoff))
      .map((event) => projectKey(event.project))
      .filter(Boolean),
  );
  return sha(`unscoped\u0000${[...scopes].sort().join(",")}`);
}

function firstScopeByTask(events, filters) {
  const first = new Map();
  for (const event of events) {
    if (!withinCutoff(event.ts, filters.cutoff) || event.kind !== "dispatch" || !event.task) continue;
    const scope = projectKey(event.project);
    if (scope && !first.has(event.task)) first.set(event.task, scope);
  }
  return first;
}

function anonymizeDispatches(events, projects, filters) {
  const rows = [];
  let projectCount = 0;
  const fallbackScope = fallbackScopeFor(events, filters);
  const firstDispatchScope = firstScopeByTask(events, filters);
  const lastDispatchScope = new Map();
  for (const event of events) {
    if (!withinCutoff(event.ts, filters.cutoff)) continue;
    const scope = projectKey(event.project);
    if (event.kind !== "dispatch") {
      const owner = scope || lastDispatchScope.get(event.task) || firstDispatchScope.get(event.task) || fallbackScope;
      const note = { ts: hourStamp(event.ts), kind: event.kind, task: event.task ? sha(`${owner}\u0000${event.task}`) : null };
      assertClean("note", note);
      rows.push(note);
      continue;
    }
    const freshProject = Boolean(scope) && !projects.has(scope);
    if (scope && event.task) lastDispatchScope.set(event.task, scope);
    const row = {
      ts: hourStamp(event.ts),
      kind: "dispatch",
      task: event.task ? sha(`${scope}\u0000${event.task}`) : null,
      unit: unitAlias(event.task ? `${scope}\u0000${event.task}` : scope, event.unit),
      project: scope ? ordinal(projects, scope, 2).replace("slot_", "proj_") : null,
      resumed: Boolean(event.resume),
      ok: event.ok === true,
      engine: publicEngine(event.engine),
      modelFamily: publicFamily(event.model),
      channel: publicChannel(event.channel),
      attempts: numberOrNull(event.attempts),
      timedOut: event.timedOut === true,
      rateLimited: event.rateLimited === true,
      skipCheck: event.skipCheck === true,
      inputTokens: numberOrNull(event.inputTokens),
      outputTokens: numberOrNull(event.outputTokens),
      durationMs: numberOrNull(event.durationMs),
    };
    assertClean("dispatch", row);
    if (freshProject) projectCount++;
    rows.push(row);
  }
  return { rows, projects: projectCount };
}

function countBy(rows, keyFn) {
  const counts = {};
  for (const row of rows) {
    const key = keyFn(row);
    const name = key == null ? "unknown" : String(key);
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

function quantile(sorted, p) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

function distribution(values) {
  const sorted = values.filter((value) => value != null).slice().sort((a, b) => a - b);
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    n: sorted.length,
    total,
    min: sorted.length ? sorted[0] : null,
    p50: quantile(sorted, 0.5),
    p90: quantile(sorted, 0.9),
    p95: quantile(sorted, 0.95),
    max: sorted.length ? sorted[sorted.length - 1] : null,
  };
}

function durationBands(values) {
  const bands = { lt1m: 0, m1to5: 0, m5to15: 0, m15to30: 0, gte30m: 0 };
  for (const value of values) {
    if (value == null) continue;
    if (value < 60_000) bands.lt1m++;
    else if (value < 300_000) bands.m1to5++;
    else if (value < 900_000) bands.m5to15++;
    else if (value < 1_800_000) bands.m15to30++;
    else bands.gte30m++;
  }
  return bands;
}

function spanOf(values) {
  const stamps = values.map((value) => Date.parse(value)).filter(Number.isFinite).sort((a, b) => a - b);
  if (!stamps.length) return { from: null, to: null, days: 0, activeDays: 0 };
  const days = new Set(stamps.map((stamp) => new Date(stamp).toISOString().slice(0, 10)));
  return {
    from: new Date(stamps[0]).toISOString().replace(".000Z", "Z"),
    to: new Date(stamps[stamps.length - 1]).toISOString().replace(".000Z", "Z"),
    days: Number(((stamps[stamps.length - 1] - stamps[0]) / DAY_MS).toFixed(2)),
    activeDays: days.size,
  };
}

function kindSpans(rows) {
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.kind)) grouped.set(row.kind, []);
    grouped.get(row.kind).push(row.ts);
  }
  return Object.fromEntries(
    [...grouped.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([kind, stamps]) => [kind, { count: stamps.length, ...spanOf(stamps) }]),
  );
}

function eventCounts(rows) {
  const byKind = kindSpans(rows);
  return {
    total: rows.length,
    byKind,
    dispatch: byKind.dispatch?.count ?? 0,
    exception: byKind.exception?.count ?? 0,
    publish: byKind.publish?.count ?? 0,
    rework: byKind.rework?.count ?? 0,
    takeover: byKind.takeover?.count ?? 0,
    rollback: byKind.rollback?.count ?? 0,
  };
}

function summarizeDispatches(rows, projects) {
  const dispatches = rows.filter((row) => row.kind === "dispatch");
  const taskCount = new Set(dispatches.map((row) => row.task).filter(Boolean)).size;
  const tokens = dispatches.map((row) => (
    row.inputTokens == null && row.outputTokens == null ? null : (row.inputTokens ?? 0) + (row.outputTokens ?? 0)
  ));
  const outcomes = {
    ok: dispatches.filter((row) => row.ok).length,
    failed: dispatches.filter((row) => !row.ok).length,
    timedOut: dispatches.filter((row) => row.timedOut).length,
    rateLimited: dispatches.filter((row) => row.rateLimited).length,
    resumed: dispatches.filter((row) => row.resumed).length,
  };
  const span = spanOf(dispatches.map((row) => row.ts));
  return {
    totalEvents: dispatches.length,
    projects,
    tasks: taskCount,
    outcomes,
    skipCheckCount: dispatches.filter((row) => row.skipCheck).length,
    tokens: distribution(tokens),
    inputTokens: distribution(dispatches.map((row) => row.inputTokens)),
    outputTokens: distribution(dispatches.map((row) => row.outputTokens)),
    durationMs: distribution(dispatches.map((row) => row.durationMs)),
    durationBands: durationBands(dispatches.map((row) => row.durationMs)),
    channels: countBy(dispatches, (row) => row.channel),
    engines: countBy(dispatches, (row) => row.engine),
    modelFamilies: countBy(dispatches, (row) => row.modelFamily),
    span,
    activeDays: span.activeDays,
  };
}

function waveStamp(wave, plan) {
  return wave.dispatchedAt ?? wave.integratedAt ?? plan.updatedAt ?? null;
}

function verifyOutcome(verification) {
  if (!verification || typeof verification !== "object") return "none";
  const verdict = verification.verdict;
  if (verdict && typeof verdict === "object" && typeof verdict.verdict === "string") return verdict.verdict;
  return verification.status ?? "unknown";
}

function planIdOrder(left, right) {
  const a = String(left.planId);
  const b = String(right.planId);
  return a < b ? -1 : a > b ? 1 : 0;
}

function planContributes(plan, filters) {
  if (filters.excludePlanPrefix && String(plan.planId ?? "").startsWith(filters.excludePlanPrefix)) return false;
  return Object.values(plan.waves ?? {}).some((wave) => withinCutoff(waveStamp(wave, plan), filters.cutoff));
}

function anonymizeWaves(plans, projects, filters) {
  const rows = [];
  const ordered = plans.filter((plan) => planContributes(plan, filters)).slice().sort(planIdOrder);
  ordered.forEach((plan, index) => {
    const planRef = `plan_${pad(index + 1, 3)}`;
    const project = projectKey(plan.repo);
    const projectRef = project ? ordinal(projects, project, 2).replace("slot_", "proj_") : null;
    const waves = Object.entries(plan.waves ?? {}).sort(([a], [b]) => a.localeCompare(b));
    for (const [waveId, wave] of waves) {
      const stamp = waveStamp(wave, plan);
      if (!withinCutoff(stamp, filters.cutoff)) continue;
      const units = Object.values(wave.units ?? {});
      const row = {
        plan: planRef,
        project: projectRef,
        wave: sha(`${plan.planId}\u0000${waveId}`),
        ts: hourStamp(stamp),
        status: wave.status ?? null,
        concurrency: units.length,
        unitsOk: units.filter((unit) => unit?.ok === true).length,
        unitsFailed: units.filter((unit) => unit?.ok === false).length,
        reworkRound: numberOrNull(wave.rework?.round) ?? 0,
        verify: verifyOutcome(wave.verification),
      };
      if (row.concurrency > 5) throw new Error(`wave concurrency ${row.concurrency} exceeds 5`);
      assertClean("wave", row);
      rows.push(row);
    }
  });
  rows.sort((a, b) => String(a.ts).localeCompare(String(b.ts)) || a.plan.localeCompare(b.plan) || a.wave.localeCompare(b.wave));
  return rows;
}

function summarizeWaves(rows) {
  const tracked = ["integrated", "cleanup_pending", "dispatched"];
  const status = countBy(rows, (row) => row.status);
  for (const name of tracked) status[name] ??= 0;
  return {
    totalPlans: new Set(rows.map((row) => row.plan)).size,
    totalWaves: rows.length,
    projects: new Set(rows.map((row) => row.project).filter(Boolean)).size,
    status: Object.fromEntries(Object.entries(status).sort(([a], [b]) => a.localeCompare(b))),
    concurrency: countBy(rows, (row) => row.concurrency),
    verify: countBy(rows, (row) => row.verify),
    rework: {
      waves: rows.filter((row) => row.reworkRound > 0).length,
      rounds: rows.reduce((sum, row) => sum + row.reworkRound, 0),
    },
    span: spanOf(rows.map((row) => row.ts)),
  };
}

function summarizeWaveParallelism(rows) {
  const multi = rows.filter((row) => row.concurrency >= 2);
  const multiUnitUnits = multi.reduce((sum, row) => sum + row.concurrency, 0);
  return {
    singleUnitWaves: rows.filter((row) => row.concurrency === 1).length,
    multiUnitWaves: multi.length,
    multiUnitUnits,
    meanMultiUnitWidth: multi.length ? Number((multiUnitUnits / multi.length).toFixed(2)) : 0,
  };
}

function summarizeCostOffloading(rows) {
  const dispatches = rows.filter((row) => row.kind === "dispatch");
  const primary = dispatches.filter((row) => PRIMARY_WORKER_FAMILIES.includes(row.modelFamily));
  const other = dispatches.filter((row) => !PRIMARY_WORKER_FAMILIES.includes(row.modelFamily));
  const total = (list, key) => list.reduce((sum, row) => sum + (row[key] ?? 0), 0);
  return {
    primaryDispatches: primary.length,
    otherDispatches: other.length,
    primaryInputTokens: total(primary, "inputTokens"),
    primaryOutputTokens: total(primary, "outputTokens"),
    primaryTotalTokens: total(primary, "inputTokens") + total(primary, "outputTokens"),
    otherTotalTokens: total(other, "inputTokens") + total(other, "outputTokens"),
    primaryDurationMs: total(primary, "durationMs"),
    otherDurationMs: total(other, "durationMs"),
  };
}

function speedupRatio(totalMs, unionMs) {
  return unionMs > 0 ? Number((totalMs / unionMs).toFixed(2)) : 0;
}

function intervalClusters(intervals) {
  const clusters = [];
  let current = null;
  for (const interval of intervals) {
    if (current && interval.startMs < current.endMs) {
      current.items.push(interval);
      current.endMs = Math.max(current.endMs, interval.endMs);
      continue;
    }
    current = { items: [interval], startMs: interval.startMs, endMs: interval.endMs };
    clusters.push(current);
  }
  return clusters;
}

function maxSimultaneousIntervals(intervals) {
  const deltas = intervals.flatMap((interval) => [[interval.startMs, 1], [interval.endMs, -1]]);
  deltas.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let active = 0;
  let peak = 0;
  for (const [, delta] of deltas) {
    active += delta;
    if (active > peak) peak = active;
  }
  return peak;
}

function summarizeIntervalParallelism(events, filters) {
  const intervals = events
    .filter((event) => event.kind === "dispatch" && withinCutoff(event.ts, filters.cutoff))
    .map((event) => {
      const endMs = Date.parse(event.ts);
      const durationMs = numberOrNull(event.durationMs);
      return durationMs == null || durationMs < 0 || !Number.isInteger(durationMs) || !Number.isFinite(endMs)
        ? null
        : { startMs: endMs - durationMs, endMs, durationMs };
    })
    .filter(Boolean)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const positive = intervals.filter((interval) => interval.durationMs > 0);
  const sumMs = intervals.reduce((sum, interval) => sum + interval.durationMs, 0);
  let unionMs = 0;
  let overlappingDispatches = 0;
  let overlapClusters = 0;
  let clusterSumMs = 0;
  let clusterUnionMs = 0;
  for (const cluster of intervalClusters(positive)) {
    const spanMs = cluster.endMs - cluster.startMs;
    unionMs += spanMs;
    if (cluster.items.length < 2) continue;
    overlapClusters++;
    overlappingDispatches += cluster.items.length;
    clusterUnionMs += spanMs;
    clusterSumMs += cluster.items.reduce((sum, interval) => sum + interval.durationMs, 0);
  }
  return {
    source: "raw-ms-intervals",
    dispatchesWithDuration: intervals.length,
    sumMs,
    unionMs,
    savedMs: sumMs - unionMs,
    overallSpeedup: speedupRatio(sumMs, unionMs),
    overlappingDispatches,
    overlapClusters,
    clusterSumMs,
    clusterUnionMs,
    clusterSpeedup: speedupRatio(clusterSumMs, clusterUnionMs),
    maxSimultaneous: maxSimultaneousIntervals(positive),
  };
}

function taskSet(rows, kind, predicate = () => true) {
  return new Set(rows.filter((row) => row.kind === kind && row.task && predicate(row)).map((row) => row.task));
}

function taskOutcomes(rows) {
  const dispatched = taskSet(rows, "dispatch");
  const reworked = taskSet(rows, "rework");
  const resumed = taskSet(rows, "dispatch", (row) => row.resumed);
  const takeover = taskSet(rows, "takeover");
  const published = taskSet(rows, "publish");
  return {
    dispatchedTasks: dispatched.size,
    firstPassTasks: [...dispatched].filter((task) => !reworked.has(task) && !resumed.has(task) && !takeover.has(task)).length,
    reworkedOrResumedTasks: [...dispatched].filter((task) => (reworked.has(task) || resumed.has(task)) && !takeover.has(task)).length,
    takeoverTaggedTasks: [...dispatched].filter((task) => takeover.has(task)).length,
    publishedTasks: [...published].filter((task) => dispatched.has(task)).length,
    untaggedTakeoverEvents: rows.filter((row) => row.kind === "takeover" && !row.task).length,
    nonDispatchedTaskTakeovers: [...takeover].filter((task) => !dispatched.has(task)).length,
  };
}

function waveOutcomes(rows) {
  const merged = (row) => row.status === "integrated" || row.status === "cleanup_pending";
  const count = (predicate) => rows.filter(predicate).length;
  const sum = (pick) => rows.reduce((total, row) => total + pick(row), 0);
  return {
    totalUnits: sum((row) => row.concurrency),
    unitsOk: sum((row) => row.unitsOk),
    unitsFailed: sum((row) => row.unitsFailed),
    mergedWaves: count(merged),
    mergedUnits: sum((row) => (merged(row) ? row.concurrency : 0)),
    multiUnitWaves: count((row) => row.concurrency >= 2),
    multiUnitMerged: count((row) => row.concurrency >= 2 && merged(row)),
    reworkedWaves: count((row) => row.reworkRound > 0),
    reworkedMerged: count((row) => row.reworkRound > 0 && merged(row)),
    verifyAcceptedWaves: count((row) => row.verify === "accepted"),
    verifyAcceptedMerged: count((row) => row.verify === "accepted" && merged(row)),
  };
}

function buildSummary(dispatches, waves, filters, rawEvents) {
  const summary = {
    generatedBy: "paper/scripts/export-telemetry.mjs",
    filters: {
      excludePlanPrefix: filters.excludePlanPrefix,
      cutoff: filters.cutoff || null,
    },
    span: spanOf([
      ...dispatches.rows.map((row) => row.ts),
      ...waves.rows.map((row) => row.ts),
    ]),
    events: eventCounts(dispatches.rows),
    dispatches: dispatches.summary,
    waves: waves.summary,
    outcomes: {
      tasks: taskOutcomes(dispatches.rows),
      waves: waveOutcomes(waves.rows),
    },
    parallelism: {
      waves: summarizeWaveParallelism(waves.rows),
      intervals: rawEvents ? summarizeIntervalParallelism(rawEvents, filters) : null,
    },
    costOffloading: summarizeCostOffloading(dispatches.rows),
  };
  assertClean("summary", summary);
  return summary;
}

function readWavePlans(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".state.json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
}

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

const INTERVAL_KEYS = [
  "clusterSpeedup",
  "clusterSumMs",
  "clusterUnionMs",
  "dispatchesWithDuration",
  "maxSimultaneous",
  "overallSpeedup",
  "overlapClusters",
  "overlappingDispatches",
  "savedMs",
  "source",
  "sumMs",
  "unionMs",
];

const INTERVAL_COUNTS = [
  "dispatchesWithDuration",
  "overlappingDispatches",
  "overlapClusters",
  "maxSimultaneous",
];

const INTERVAL_MS = [
  "sumMs",
  "unionMs",
  "savedMs",
  "clusterSumMs",
  "clusterUnionMs",
];

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function nonNegativeNumber(value) {
  return Number.isFinite(value) && value >= 0;
}

function intervalInvariantFailures(intervals, rebuilt, dispatches) {
  if (!intervals || typeof intervals !== "object") return ["missing"];
  const baseline = dispatches.filter((row) => (
    row.kind === "dispatch" && row.ts != null && Number.isInteger(row.durationMs) && row.durationMs >= 0
  ));
  const baselineSumMs = baseline.reduce((sum, row) => sum + row.durationMs, 0);
  const checks = [
    ["keys", sameJson(Object.keys(intervals).sort(), INTERVAL_KEYS)],
    ["source", intervals.source === "raw-ms-intervals"],
    ["dispatchesWithDuration", intervals.dispatchesWithDuration === baseline.length],
    ["sumMs", intervals.sumMs === baselineSumMs],
    ...INTERVAL_COUNTS.map((key) => [`${key}Integer`, nonNegativeInteger(intervals[key])]),
    ...INTERVAL_MS.map((key) => [`${key}NonNegative`, nonNegativeNumber(intervals[key])]),
    ["savedMsIdentity", intervals.unionMs + intervals.savedMs === intervals.sumMs],
    ["unionMsBounded", intervals.unionMs <= intervals.sumMs],
    ["clusterUnionMsBounded", intervals.clusterUnionMs <= intervals.clusterSumMs],
    ["clusterSumMsBounded", intervals.clusterSumMs <= intervals.sumMs],
    ["clusterUnionMsSaving", intervals.clusterSumMs - intervals.clusterUnionMs === intervals.savedMs],
    ["overlappingDispatchesBounded", intervals.overlappingDispatches <= intervals.dispatchesWithDuration],
    ["overallSpeedup", intervals.overallSpeedup === speedupRatio(intervals.sumMs, intervals.unionMs)],
    ["clusterSpeedup", intervals.clusterSpeedup === speedupRatio(intervals.clusterSumMs, intervals.clusterUnionMs)],
    ["coverageBound", intervals.sumMs <= intervals.maxSimultaneous * intervals.unionMs],
    ["clusterCoverageBound", intervals.clusterSumMs <= intervals.maxSimultaneous * intervals.clusterUnionMs],
  ];
  if (intervals.dispatchesWithDuration === 0 || intervals.sumMs === 0) {
    checks.push(
      ["zeroUnionMs", intervals.unionMs === 0],
      ["zeroSavedMs", intervals.savedMs === 0],
      ["zeroOverlappingDispatches", intervals.overlappingDispatches === 0],
      ["zeroOverlapClusters", intervals.overlapClusters === 0],
      ["zeroClusterSumMs", intervals.clusterSumMs === 0],
      ["zeroClusterUnionMs", intervals.clusterUnionMs === 0],
      ["zeroMaxSimultaneous", intervals.maxSimultaneous === 0],
      ["zeroSpeedups", intervals.overallSpeedup === 0 && intervals.clusterSpeedup === 0],
    );
  } else if (intervals.overlapClusters === 0) {
    checks.push(
      ["emptyOverlapDispatches", intervals.overlappingDispatches === 0],
      ["emptyClusterSumMs", intervals.clusterSumMs === 0],
      ["emptyClusterUnionMs", intervals.clusterUnionMs === 0],
      ["emptySavedMs", intervals.savedMs === 0],
      ["maxSimultaneousSingle", intervals.maxSimultaneous <= 1],
    );
  } else {
    checks.push(
      ["overlapClustersFloor", 2 * intervals.overlapClusters <= intervals.overlappingDispatches],
      ["maxSimultaneousBounded", intervals.maxSimultaneous <= intervals.overlappingDispatches - 2 * (intervals.overlapClusters - 1)],
      ["maxSimultaneousOverlap", intervals.maxSimultaneous >= 2],
      ["savingClusters", intervals.savedMs > 0],
    );
  }
  if (intervals.savedMs > 0) {
    checks.push(
      ["savingRequiresClusters", intervals.overlapClusters >= 1],
      ["savingRequiresPeak", intervals.maxSimultaneous >= 2],
    );
  }
  if (intervals.maxSimultaneous >= 1) {
    checks.push(["unionMsAboveMax", intervals.unionMs >= rebuilt.dispatches.durationMs.max]);
  }
  return checks.filter(([, ok]) => !ok).map(([name]) => name);
}

function verifyAnon(outDir) {
  const dispatches = readJsonl(join(outDir, DISPATCHES_NAME));
  const waves = readJsonl(join(outDir, WAVES_NAME));
  const stored = JSON.parse(readFileSync(join(outDir, SUMMARY_NAME), "utf8"));
  for (const [label, rows] of [["dispatches", dispatches], ["waves", waves]]) {
    rows.forEach((row, index) => assertClean(`${label}:${index + 1}`, row));
  }
  assertClean("stored-summary", stored);
  const filters = stored.filters ?? { excludePlanPrefix: "", cutoff: null };
  const rebuilt = buildSummary(
    {
      rows: dispatches,
      summary: summarizeDispatches(
        dispatches,
        new Set(dispatches.map((row) => row.project).filter(Boolean)).size,
      ),
    },
    { rows: waves, summary: summarizeWaves(waves) },
    filters,
    null,
  );
  const failures = intervalInvariantFailures(stored.parallelism?.intervals, rebuilt, dispatches);
  if (failures.length) {
    throw new Error(`telemetry-summary.json does not match the anonymous records: ${failures.map((name) => `parallelism.intervals.${name}`).join(", ")}`);
  }
  rebuilt.parallelism.intervals = stored.parallelism.intervals;
  const drifted = [...new Set([...Object.keys(rebuilt), ...Object.keys(stored)])]
    .filter((key) => !sameJson(rebuilt[key], stored[key]))
    .sort();
  if (drifted.length) {
    throw new Error(`telemetry-summary.json does not match the anonymous records: ${drifted.join(", ")}`);
  }
  return rebuilt;
}

function exportRecords(opts) {
  const projects = new Map();
  const filters = { excludePlanPrefix: opts.excludePlanPrefix, cutoff: opts.cutoff };
  const rawEvents = readJsonl(opts.logFile);
  const dispatch = anonymizeDispatches(rawEvents, projects, filters);
  const wave = { rows: anonymizeWaves(readWavePlans(opts.wavesDir), projects, filters) };
  dispatch.summary = summarizeDispatches(dispatch.rows, dispatch.projects);
  wave.summary = summarizeWaves(wave.rows);
  return { dispatch, wave, summary: buildSummary(dispatch, wave, filters, rawEvents) };
}

function recordsText(records) {
  return {
    dispatches: jsonlText(records.dispatch.rows),
    waves: jsonlText(records.wave.rows),
    summary: `${JSON.stringify(records.summary, null, 2)}\n`,
  };
}

function exportTelemetry(opts) {
  const records = exportRecords(opts);
  mkdirSync(opts.outDir, { recursive: true });
  const text = recordsText(records);
  writeFileSync(join(opts.outDir, DISPATCHES_NAME), text.dispatches);
  writeFileSync(join(opts.outDir, WAVES_NAME), text.waves);
  writeFileSync(join(opts.outDir, SUMMARY_NAME), text.summary);
  return records.summary;
}

function checkExport(opts) {
  const text = recordsText(exportRecords(opts));
  const names = [
    [DISPATCHES_NAME, text.dispatches],
    [WAVES_NAME, text.waves],
    [SUMMARY_NAME, text.summary],
  ];
  const drifted = names.filter(([name, body]) => readFileSync(join(opts.outDir, name), "utf8") !== body);
  if (drifted.length) throw new Error(`telemetry export drifted: ${drifted.map(([name]) => name).join(", ")}`);
}

function assertInvariant(name, ok) {
  if (!ok) throw new Error(`self-test failed: ${name}`);
}

function sharedLabel(dispatchFirst) {
  const projects = new Map();
  const filters = { excludePlanPrefix: "", cutoff: "2026-12-01T00:00:00Z" };
  const events = [
    { ts: "2026-11-01T01:05:00Z", kind: "dispatch", task: "t", unit: "u", project: "/repo/alpha", engine: "claude", model: "group/ligong", channel: "primary", ok: true, skipCheck: true, durationMs: 1000 },
  ];
  const plans = [
    { planId: "alpha", repo: "/repo/alpha", waves: { w: { dispatchedAt: "2026-11-03T03:00:00Z", units: {} } } },
  ];
  const dispatchLabel = () => anonymizeDispatches(events, projects, filters).rows[0].project;
  const waveLabel = () => anonymizeWaves(plans, projects, filters)[0].project;
  return dispatchFirst ? [dispatchLabel(), waveLabel()] : [waveLabel(), dispatchLabel()];
}

function leakedKind(kind) {
  return anonymizeDispatches(
    [{ ts: "2026-11-01T00:00:00Z", kind }],
    new Map(),
    { cutoff: "" },
  ).rows[0].kind;
}

function rejectionIncludes(source, sample, fragment) {
  try {
    withDeny(source, () => leakedKind(sample));
    return false;
  } catch (error) {
    return error instanceof Error && error.message.toLowerCase().includes(fragment.toLowerCase());
  }
}

function deniesCustomTerm() {
  const term = "acme-secret";
  const flagged = parseArgs(["--deny-pattern", term], {});
  const inherited = parseArgs([], { TELEMETRY_DENY_PATTERN: term });
  const plain = parseArgs([], {});
  const override = parseArgs(["--deny-pattern", term], { TELEMETRY_DENY_PATTERN: "other-term" });
  const builtin = ["/Users/ada", "/home/ada", "user@host"].every((sample) => {
    try {
      leakedKind(sample);
      return false;
    } catch (error) {
      return error instanceof Error && error.message.startsWith("anonymization rejected");
    }
  });
  const throwsMessage = (fn, text) => {
    try {
      fn();
      return false;
    } catch (error) {
      return error instanceof Error && error.message === text;
    }
  };
  return flagged.denyPattern === term
    && inherited.denyPattern === term
    && plain.denyPattern == null
    && parseArgs([], { TELEMETRY_DENY_PATTERN: "" }).denyPattern == null
    && override.denyPattern === term
    && rejectionIncludes(flagged.denyPattern, term, term)
    && rejectionIncludes(inherited.denyPattern, `prefix-${term.toUpperCase()}-suffix`, term)
    && withDeny(null, () => leakedKind(term) === term)
    && builtin
    && throwsMessage(() => compileDenyPattern("("), "invalid deny pattern (")
    && throwsMessage(() => compileDenyPattern("a*"), "deny pattern matches empty text")
    && throwsMessage(() => parseArgs(["--deny-pattern"], {}), "--deny-pattern requires a regex");
}

function exportFixture(dir, events, filters) {
  const dispatch = anonymizeDispatches(events, new Map(), filters);
  dispatch.summary = summarizeDispatches(dispatch.rows, dispatch.projects);
  const summary = buildSummary(dispatch, { rows: [], summary: summarizeWaves([]) }, filters, events);
  writeFileSync(join(dir, DISPATCHES_NAME), jsonlText(dispatch.rows));
  writeFileSync(join(dir, WAVES_NAME), "");
  writeFileSync(join(dir, SUMMARY_NAME), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

function verifyFixture(events, filters) {
  const dir = mkdtempSync(join(tmpdir(), "telemetry-roundtrip-"));
  try {
    const summary = exportFixture(dir, events, filters);
    verifyAnon(dir);
    return summary;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function tamperMessages(events, filters, cases) {
  const dir = mkdtempSync(join(tmpdir(), "telemetry-verify-"));
  try {
    const summary = exportFixture(dir, events, filters);
    verifyAnon(dir);
    const messages = {};
    for (const [name, mutate] of Object.entries(cases)) {
      writeFileSync(join(dir, SUMMARY_NAME), `${JSON.stringify(mutate(structuredClone(summary)), null, 2)}\n`);
      try {
        verifyAnon(dir);
        messages[name] = null;
      } catch (error) {
        messages[name] = error instanceof Error ? error.message : String(error);
      }
    }
    return messages;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const FIXTURE_BASE_MS = Date.parse("2026-11-01T00:00:00.000Z");

function intervalEvent(index, startMs, endMs) {
  return {
    ts: new Date(FIXTURE_BASE_MS + endMs).toISOString(),
    kind: "dispatch",
    task: `t${index}`,
    unit: "u",
    project: `/repo/${index % 4}`,
    model: index % 2 ? "group/ligong" : "bigmodel/glm",
    inputTokens: 10 + index,
    outputTokens: 1,
    durationMs: endMs - startMs,
    ok: true,
  };
}

function coverageCounts(intervals) {
  const counts = new Map();
  for (const interval of intervals) {
    for (let ms = interval.startMs; ms < interval.endMs; ms++) counts.set(ms, (counts.get(ms) ?? 0) + 1);
  }
  return counts;
}

function bruteOverlapClusters(intervals) {
  const positive = intervals.filter((interval) => interval.durationMs > 0);
  const roots = positive.map((interval, index) => index);
  const find = (index) => (roots[index] === index ? index : (roots[index] = find(roots[index])));
  for (let i = 0; i < positive.length; i++) {
    for (let j = i + 1; j < positive.length; j++) {
      if (positive[i].startMs < positive[j].endMs && positive[j].startMs < positive[i].endMs) roots[find(i)] = find(j);
    }
  }
  const groups = new Map();
  positive.forEach((interval, index) => {
    const root = find(index);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(interval);
  });
  return [...groups.values()].filter((items) => items.length >= 2);
}

function bruteIntervalSummary(events, cutoff) {
  const intervals = events
    .filter((event) => event.kind === "dispatch" && withinCutoff(event.ts, cutoff))
    .map((event) => {
      const endMs = Date.parse(event.ts);
      const durationMs = numberOrNull(event.durationMs);
      return durationMs == null || durationMs < 0 || !Number.isInteger(durationMs) || !Number.isFinite(endMs)
        ? null
        : { startMs: endMs - durationMs, endMs, durationMs };
    })
    .filter(Boolean);
  const positive = intervals.filter((interval) => interval.durationMs > 0);
  const coverage = coverageCounts(positive);
  const sumMs = intervals.reduce((sum, interval) => sum + interval.durationMs, 0);
  const unionMs = coverage.size;
  const clusters = bruteOverlapClusters(intervals);
  const clusterSumMs = clusters.reduce((sum, items) => sum + items.reduce((total, interval) => total + interval.durationMs, 0), 0);
  const clusterUnionMs = clusters.reduce((sum, items) => sum + coverageCounts(items).size, 0);
  return {
    dispatchesWithDuration: intervals.length,
    sumMs,
    unionMs,
    savedMs: sumMs - unionMs,
    overallSpeedup: speedupRatio(sumMs, unionMs),
    overlappingDispatches: clusters.reduce((sum, items) => sum + items.length, 0),
    overlapClusters: clusters.length,
    clusterSumMs,
    clusterUnionMs,
    clusterSpeedup: speedupRatio(clusterSumMs, clusterUnionMs),
    maxSimultaneous: [...coverage.values()].reduce((peak, count) => Math.max(peak, count), 0),
  };
}

function seededIntervalEvents() {
  let state = 20261204;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const events = [];
  let cursor = 0;
  for (let index = 0; index < 80; index++) {
    const durationMs = Math.floor(random() * 50) - 10;
    events.push(intervalEvent(index, cursor, cursor + durationMs));
    cursor += Math.floor(random() * 20);
    if (index % 10 === 9) cursor += 500;
  }
  for (let index = events.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [events[index], events[swap]] = [events[swap], events[index]];
  }
  return events;
}

function intervalScenarioFailures(filters) {
  const scenarios = [
    ["empty", []],
    ["single", [intervalEvent(0, 1000, 1500)]],
    ["disjoint", [intervalEvent(0, 1000, 1500), intervalEvent(1, 2000, 2400), intervalEvent(2, 3000, 3300)]],
    ["touching", [intervalEvent(0, 1000, 2000), intervalEvent(1, 2000, 3000)]],
    ["zeroDuration", [intervalEvent(0, 1000, 1000), intervalEvent(1, 2000, 2000)]],
    ["negativeDuration", [intervalEvent(0, 2000, 1000)]],
    ["fractionalDuration", [
      intervalEvent(0, 1000, 6000),
      { ...intervalEvent(1, 6000, 7500), durationMs: 1500.5 },
    ]],
    ["mixed", [
      intervalEvent(0, 1000, 3000),
      intervalEvent(1, 2000, 2500),
      intervalEvent(2, 4000, 4000),
      intervalEvent(3, 5000, 4000),
    ]],
    ["random", seededIntervalEvents()],
  ];
  const failed = [];
  for (const [name, events] of scenarios) {
    const summary = verifyFixture(events, filters);
    const actual = { ...summary.parallelism.intervals };
    delete actual.source;
    if (!sameJson(actual, bruteIntervalSummary(events, filters.cutoff))) failed.push(name);
    if (name === "random" && !(summary.parallelism.intervals.overlapClusters > 0 && summary.parallelism.intervals.maxSimultaneous >= 2)) {
      failed.push(`${name}:overlap`);
    }
  }
  return failed;
}

function selfTest() {
  const forward = sharedLabel(true);
  const backward = sharedLabel(false);
  assertInvariant("shared labels", forward[0] === forward[1] && backward[0] === backward[1] && forward[0] === backward[0]);
  const first = anonymizeDispatches([
    { ts: "2026-11-01T01:05:00Z", kind: "dispatch", task: "t", unit: "u", project: "/repo/alpha", engine: "claude", model: "group/ligong", channel: "primary", ok: true, skipCheck: true, durationMs: 1000 },
    { ts: "2026-11-02T02:00:00.000Z", kind: "exception", project: "/repo/alpha" },
  ], new Map(), { cutoff: "2026-12-01T00:00:00Z" });
  const second = anonymizeWaves([
    { planId: "beta", repo: "/repo/beta", waves: { w: { dispatchedAt: "2026-11-03T03:00:00Z", units: {} } } },
    { planId: "alpha", repo: "/elsewhere/alpha", waves: { w: { dispatchedAt: "2026-11-03T04:00:00Z", units: {} } } },
  ], new Map(), { excludePlanPrefix: "", cutoff: "2026-12-01T00:00:00Z" });

  const split = new Map();
  anonymizeDispatches([
    { ts: "2026-11-01T00:00:00Z", kind: "dispatch", task: "t", unit: "u", project: "/one/same", ok: true },
    { ts: "2026-11-01T01:00:00Z", kind: "dispatch", task: "t", unit: "u", project: "/two/same", ok: true },
  ], split, { cutoff: "" });
  assertInvariant("distinct directories", split.size === 2);

  const sameName = anonymizeDispatches([
    { ts: "2026-11-01T00:00:00Z", kind: "dispatch", task: "same", project: "/repo/one", ok: true },
    { ts: "2026-11-01T01:00:00Z", kind: "rework", task: "same" },
    { ts: "2026-11-01T02:00:00Z", kind: "dispatch", task: "same", project: "/repo/two", ok: true },
    { ts: "2026-11-01T03:00:00Z", kind: "rework", task: "same" },
    { ts: "2026-11-01T04:00:00Z", kind: "rework", task: "first" },
    { ts: "2026-11-01T05:00:00Z", kind: "dispatch", task: "first", project: "/repo/one", ok: true },
  ], new Map(), { cutoff: "" }).rows;
  const orphan = anonymizeDispatches([
    { ts: "2026-11-01T00:00:00Z", kind: "takeover", task: "orphan" },
  ], new Map(), { cutoff: "" }).rows[0].task;
  assertInvariant(
    "scoped task keys",
    sameName[0].task === sha(`${projectKey("/repo/one")}\u0000same`)
      && sameName[2].task === sha(`${projectKey("/repo/two")}\u0000same`)
      && sameName[0].task !== sameName[2].task
      && sameName[1].task === sameName[0].task
      && sameName[3].task === sameName[2].task
      && sameName[4].task === sameName[5].task
      && orphan === sha(`${sha("unscoped\u0000")}\u0000orphan`),
  );

  const cutoff = "2026-12-01T00:00:00Z";
  const bounded = anonymizeDispatches([
    { ts: "2026-11-30T23:59:59.999Z", kind: "dispatch", task: "keep", unit: "u", project: "/repo/a", ok: true },
    { ts: cutoff, kind: "dispatch", task: "edge", unit: "u", project: "/repo/a", ok: true },
    { ts: "2026-12-01T00:00:00.001Z", kind: "dispatch", task: "plus", unit: "u", project: "/repo/a", ok: true },
    { ts: "2026-12-01T00:00:00.500Z", kind: "dispatch", task: "dot", unit: "u", project: "/repo/a", ok: true },
  ], new Map(), { cutoff });
  const keepTask = sha(`${projectKey("/repo/a")}\u0000keep`);
  assertInvariant("cutoff bounds", bounded.rows.length === 1 && bounded.rows[0].task === keepTask);

  const quietFallback = fallbackScopeFor([{ ts: "2026-11-01T00:00:00Z", project: "/repo/a" }], { cutoff });
  const lateEvents = [
    { ts: "2026-11-01T00:00:00Z", project: "/repo/a" },
    { ts: "2026-12-02T00:00:00Z", project: "/repo/late" },
  ];
  assertInvariant(
    "fallback cutoff isolation",
    quietFallback === fallbackScopeFor(lateEvents, { cutoff })
      && quietFallback !== fallbackScopeFor(lateEvents, { cutoff: "" }),
  );

  const noteSeed = [
    { ts: "2026-11-01T00:00:00Z", kind: "dispatch", task: "seed", unit: "u", project: "/repo/seed", ok: true },
    { ts: "2026-11-01T01:00:00Z", kind: "exception", task: "orphan" },
  ];
  const noteBoundary = [
    { ts: cutoff, kind: "dispatch", task: "late", unit: "u", project: "/repo/late", ok: true },
    ...noteSeed,
  ];
  const noteLateTail = [
    ...noteSeed,
    { ts: "2026-12-02T00:00:00Z", kind: "dispatch", task: "late", unit: "u", project: "/repo/late", ok: true },
  ];
  const noteTask = (events, noteCutoff) => anonymizeDispatches(events, new Map(), { cutoff: noteCutoff }).rows.find((row) => row.kind === "exception").task;
  assertInvariant(
    "isolated note cutoff",
    noteTask(noteSeed, cutoff) === noteTask(noteBoundary, cutoff)
      && noteTask(noteSeed, cutoff) === noteTask(noteLateTail, cutoff)
      && noteTask(noteSeed, cutoff) !== noteTask(noteLateTail, ""),
  );

  const scope = projectKey("/repo/a");
  const alias = unitAlias(`${scope}\u0000task`, "unit");
  assertInvariant(
    "aliases",
    alias === unitAlias(`${scope}\u0000task`, "unit")
      && alias !== unitAlias(`${scope}\u0000other`, "unit")
      && hourStamp("2026-11-01T01:59:59.999Z") === "2026-11-01T01:00:00Z"
      && bounded.rows.every((row) => row.skipCheck !== true)
      && first.rows.filter((row) => row.skipCheck).length === 1,
  );

  const labeled = anonymizeDispatches([
    { ts: "2026-11-01T00:00:00Z", kind: "dispatch", task: "t", unit: "u", project: "/repo/a", engine: "nope", channel: "nope", model: "vendor/mystery", ok: true },
    { ts: "2026-11-01T01:00:00Z", kind: "dispatch", task: "t", unit: "u", project: "/repo/a", engine: null, channel: null, model: null, ok: true },
  ], new Map(), { cutoff: "" });
  assertInvariant("unknown labels", labeled.rows[0].engine === "other" && labeled.rows[0].channel === "other" && labeled.rows[0].modelFamily === "other" && labeled.rows[1].engine === null && labeled.rows[1].channel === null && labeled.rows[1].modelFamily === null);

  const mixed = anonymizeDispatches([
    { ts: "2026-11-01T00:30:00Z", kind: "dispatch", task: "t", unit: "u", project: "/repo/a", ok: true },
    { ts: "2026-11-09T00:30:00Z", kind: "exception", project: "/repo/a" },
  ], new Map(), { cutoff: "" });
  const summary = summarizeDispatches(mixed.rows, mixed.projects);
  assertInvariant("dispatch span", summary.span.activeDays === 1 && summary.span.days === 0 && summary.activeDays === 1);

  const filters = { excludePlanPrefix: "", cutoff: "2026-12-01T00:00:00Z" };
  const basePlans = [
    { planId: "m-plan", repo: "/repo/m", waves: { w: { dispatchedAt: "2026-11-01T00:00:00Z", units: {} } } },
    { planId: "a-plan", repo: "/repo/a", waves: { w: { dispatchedAt: "2026-11-02T00:00:00Z", units: {} } } },
  ];
  const latePlans = [
    ...basePlans,
    { planId: "b-plan", repo: "/repo/z", waves: { w: { dispatchedAt: "2026-12-02T00:00:00Z", units: {} } } },
  ];
  const before = anonymizeWaves(basePlans, new Map(), filters);
  const after = anonymizeWaves(latePlans, new Map(), filters);
  assertInvariant(
    "late plans",
    before.length === after.length
      && before.every((row, index) => row.plan === after[index].plan && row.project === after[index].project)
      && after.every((row) => row.plan !== "plan_003"),
  );
  assertInvariant("plan order", second[0].plan === "plan_002" && second[1].plan === "plan_001");

  const linked = anonymizeDispatches([
    { ts: "2026-11-01T00:00:00Z", kind: "dispatch", task: "linked", unit: "u", project: "/repo/a", ok: true },
    { ts: "2026-11-01T01:00:00Z", kind: "rework", task: "linked", project: "/repo/a", detail: "private note" },
    { ts: "2026-11-01T02:00:00Z", kind: "publish", task: "other", project: "/repo/a" },
    { ts: "2026-11-01T03:00:00Z", kind: "takeover", project: "/repo/a" },
  ], new Map(), { cutoff: "" });
  const linkedScope = projectKey("/repo/a");
  assertInvariant(
    "task keys",
    linked.rows[0].task === sha(`${linkedScope}\u0000linked`)
      && linked.rows[1].task === linked.rows[0].task
      && linked.rows[2].task === sha(`${linkedScope}\u0000other`)
      && linked.rows[3].task === null,
  );
  assertInvariant(
    "note fields",
    linked.rows.slice(1).every((row) => Object.keys(row).join(",") === "ts,kind,task"),
  );

  const taskRollup = taskOutcomes(anonymizeDispatches([
    { ts: "2026-11-01T00:00:00Z", kind: "dispatch", task: "t1", project: "/repo/a", ok: true },
    { ts: "2026-11-01T00:10:00Z", kind: "dispatch", task: "t2", project: "/repo/a", ok: false },
    { ts: "2026-11-01T00:20:00Z", kind: "dispatch", task: "t3", project: "/repo/a", resume: true, ok: true },
    { ts: "2026-11-01T00:30:00Z", kind: "dispatch", task: "t4", project: "/repo/a", ok: true },
    { ts: "2026-11-01T00:40:00Z", kind: "rework", task: "t2", project: "/repo/a" },
    { ts: "2026-11-01T00:50:00Z", kind: "publish", task: "t4", project: "/repo/a" },
    { ts: "2026-11-01T01:00:00Z", kind: "publish", task: "t9", project: "/repo/a" },
    { ts: "2026-11-01T01:10:00Z", kind: "takeover", task: "t4", project: "/repo/a" },
    { ts: "2026-11-01T01:20:00Z", kind: "takeover", task: "t5", project: "/repo/a" },
    { ts: "2026-11-01T01:30:00Z", kind: "takeover", project: "/repo/a" },
  ], new Map(), { cutoff: "" }).rows);
  assertInvariant(
    "task outcomes",
    taskRollup.dispatchedTasks === 4
      && taskRollup.firstPassTasks === 1
      && taskRollup.reworkedOrResumedTasks === 2
      && taskRollup.takeoverTaggedTasks === 1
      && taskRollup.publishedTasks === 1
      && taskRollup.untaggedTakeoverEvents === 1
      && taskRollup.nonDispatchedTaskTakeovers === 1,
  );

  const waveRollup = waveOutcomes([
    { status: "integrated", concurrency: 2, unitsOk: 2, unitsFailed: 0, reworkRound: 0, verify: "accepted" },
    { status: "cleanup_pending", concurrency: 1, unitsOk: 0, unitsFailed: 1, reworkRound: 1, verify: "rejected" },
    { status: "dispatched", concurrency: 1, unitsOk: 1, unitsFailed: 0, reworkRound: 0, verify: "none" },
  ]);
  assertInvariant(
    "wave outcomes",
    waveRollup.totalUnits === 4
      && waveRollup.unitsOk === 3
      && waveRollup.unitsFailed === 1
      && waveRollup.mergedWaves === 2
      && waveRollup.mergedUnits === 3
      && waveRollup.multiUnitWaves === 1
      && waveRollup.multiUnitMerged === 1
      && waveRollup.reworkedWaves === 1
      && waveRollup.reworkedMerged === 1
      && waveRollup.verifyAcceptedWaves === 1
      && waveRollup.verifyAcceptedMerged === 1,
  );

  const built = buildSummary(
    { rows: linked.rows, summary: summarizeDispatches(linked.rows, 1) },
    { rows: [], summary: summarizeWaves([]) },
    { excludePlanPrefix: "", cutoff: null },
  );
  assertInvariant(
    "summary outcomes",
    sameJson(built.outcomes, { tasks: taskOutcomes(linked.rows), waves: waveOutcomes([]) }),
  );

  const waveShape = summarizeWaveParallelism([
    { concurrency: 0 },
    { concurrency: 1 },
    { concurrency: 1 },
    { concurrency: 2 },
    { concurrency: 3 },
  ]);
  assertInvariant(
    "wave parallelism",
    waveShape.singleUnitWaves === 2
      && waveShape.multiUnitWaves === 2
      && waveShape.multiUnitUnits === 5
      && waveShape.meanMultiUnitWidth === 2.5,
  );

  const intervalFilters = { excludePlanPrefix: "", cutoff };
  const intervalEvents = [
    { ts: "2026-11-01T00:10:00.000Z", kind: "dispatch", task: "a", unit: "u1", project: "/repo/a", model: "group/ligong", inputTokens: 100, outputTokens: 10, durationMs: 120_000, ok: true },
    { ts: "2026-11-01T00:11:00.000Z", kind: "dispatch", task: "a", unit: "u2", project: "/repo/a", model: "bigmodel/glm", inputTokens: 200, outputTokens: 20, durationMs: 120_000, ok: true },
    { ts: "2026-11-01T01:00:00.000Z", kind: "dispatch", task: "b", unit: "u1", project: "/repo/b", model: "vendor/mystery", inputTokens: 300, outputTokens: 30, durationMs: 30_000, ok: true },
    { ts: "2026-12-02T00:00:00.000Z", kind: "dispatch", task: "late", unit: "u1", project: "/repo/c", model: "group/ligong", inputTokens: 999, outputTokens: 99, durationMs: 999_999, ok: true },
  ];
  const intervals = summarizeIntervalParallelism(intervalEvents, intervalFilters);
  assertInvariant(
    "interval parallelism",
    intervals.source === "raw-ms-intervals"
      && intervals.dispatchesWithDuration === 3
      && intervals.sumMs === 270_000
      && intervals.unionMs === 210_000
      && intervals.savedMs === 60_000
      && intervals.overallSpeedup === 1.29
      && intervals.overlappingDispatches === 2
      && intervals.overlapClusters === 1
      && intervals.clusterSumMs === 240_000
      && intervals.clusterUnionMs === 180_000
      && intervals.clusterSpeedup === 1.33
      && intervals.maxSimultaneous === 2,
  );

  const offloading = summarizeCostOffloading(anonymizeDispatches(intervalEvents, new Map(), intervalFilters).rows);
  assertInvariant(
    "cost offloading",
    offloading.primaryDispatches === 2
      && offloading.otherDispatches === 1
      && offloading.primaryInputTokens === 300
      && offloading.primaryOutputTokens === 30
      && offloading.primaryTotalTokens === 330
      && offloading.otherTotalTokens === 330
      && offloading.primaryDurationMs === 240_000
      && offloading.otherDurationMs === 30_000,
  );

  assertInvariant("interval scenarios", sameJson(intervalScenarioFailures(intervalFilters), []));

  const tamper = tamperMessages(intervalEvents.slice(0, 2), intervalFilters, {
    generatedBy: (summary) => {
      summary.generatedBy = "elsewhere";
      return summary;
    },
    extraKey: (summary) => {
      summary.extra = true;
      return summary;
    },
    dispatchesWithDuration: (summary) => {
      summary.parallelism.intervals.dispatchesWithDuration += 1;
      return summary;
    },
    overlapClusters: (summary) => {
      summary.parallelism.intervals.overlapClusters = -999;
      return summary;
    },
    clusterSumMs: (summary) => {
      summary.parallelism.intervals.clusterSumMs += 1;
      return summary;
    },
    clusterUnionMs: (summary) => {
      summary.parallelism.intervals.clusterUnionMs += 1;
      return summary;
    },
    overlappingDispatches: (summary) => {
      summary.parallelism.intervals.overlappingDispatches = -5;
      return summary;
    },
    maxSimultaneous: (summary) => {
      summary.parallelism.intervals.maxSimultaneous = 999_999;
      return summary;
    },
    unionBelowMax: (summary) => {
      summary.parallelism.intervals.unionMs = 60_000;
      return summary;
    },
  });
  const rejectedWith = (name, fragment) => typeof tamper[name] === "string" && tamper[name].includes(fragment);
  assertInvariant(
    "verify rejects tampered summaries",
    rejectedWith("generatedBy", "generatedBy")
      && rejectedWith("extraKey", "extra")
      && rejectedWith("dispatchesWithDuration", "dispatchesWithDuration")
      && rejectedWith("overlapClusters", "overlapClusters")
      && rejectedWith("clusterSumMs", "clusterSumMs")
      && rejectedWith("clusterUnionMs", "clusterUnionMs")
      && rejectedWith("overlappingDispatches", "overlappingDispatches")
      && rejectedWith("maxSimultaneous", "maxSimultaneous")
      && rejectedWith("unionBelowMax", "unionMs"),
  );

  assertInvariant("deny pattern", deniesCustomTerm());
  process.stdout.write("self-test ok\n");
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.selfTest) {
    selfTest();
    return;
  }
  useDenyPattern(opts.denyPattern);
  if (opts.check) {
    checkExport(opts);
    process.stdout.write("telemetry export matches committed files\n");
    return;
  }
  if (opts.fromAnon) {
    if (!opts.verify) throw new Error("--from-anon requires --verify");
    const summary = verifyAnon(opts.outDir);
    process.stdout.write(`verified ${summary.dispatches.totalEvents} dispatches, ${summary.waves.totalPlans} plans\n`);
    return;
  }
  const summary = exportTelemetry(opts);
  if (opts.verify) verifyAnon(opts.outDir);
  process.stdout.write(
    `wrote ${summary.dispatches.totalEvents} dispatches, ${summary.waves.totalWaves} waves, ${summary.waves.totalPlans} plans\n`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2));
}

export {
  anonymizeDispatches,
  anonymizeWaves,
  distribution,
  hourStamp,
  projectKey,
  publicChannel,
  publicEngine,
  publicFamily,
  summarizeDispatches,
  summarizeWaves,
  unitAlias,
  verifyAnon,
};
