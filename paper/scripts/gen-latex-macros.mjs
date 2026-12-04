#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const self = realpathSync(fileURLToPath(import.meta.url));
const root = resolve(dirname(self), "..");
const defaultOut = resolve(root, "generated-stats.tex");

const DATA = [
  ["telemetry", "data/telemetry-summary.json"],
  ["guard", "data/bench-guard-results.json"],
  ["gates", "data/bench-gates-results.json"],
  ["selfHost", "data/self-hosting-case.json"],
];

const GUARD_SYSTEMS = [
  ["taskhand", "taskhandGuard"],
  ["prefix", "wholeStringPrefixMatch"],
  ["compound", "documentedCompoundDeny"],
];

const GUARD_HEADLINE = [
  ["curatedBlockRate", "CuratedBlockRate"],
  ["heldoutBlockRate", "HeldoutBlockRate"],
  ["overallHarmfulBlockRate", "HarmfulBlockRate"],
  ["falsePositiveRate", "FalsePositiveRate"],
];

const SCOPE_SIDES = [
  ["inRuleScope", "InScope"],
  ["outOfRuleScope", "OutOfScope"],
];

const HELD_SYSTEMS = [
  ["taskhandGuard", "Taskhand"],
  ["documentedCompoundDeny", "Compound"],
  ["wholeStringPrefixMatch", "Prefix"],
];

const NUMBER_WORDS = {
  p50: "PFifty",
  p90: "PNinety",
  p95: "PNinetyFive",
  "0": "Zero",
  "1": "One",
  "2": "Two",
  "3": "Three",
  "4": "Four",
  "5": "Five",
  "6": "Six",
  "7": "Seven",
  "8": "Eight",
  "9": "Nine",
  lt1m: "UnderOneMinute",
  m1to5: "OneToFiveMinutes",
  m5to15: "FiveToFifteenMinutes",
  m15to30: "FifteenToThirtyMinutes",
  gte30m: "AtLeastThirtyMinutes",
};

function texToken(part) {
  const text = String(part);
  if (Object.hasOwn(NUMBER_WORDS, text)) return NUMBER_WORDS[text];
  if (/\d/.test(text)) throw new Error(`unmapped digit in macro part ${text}`);
  return text
    .replace(/[^A-Za-z]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");
}

function texName(prefix, ...parts) {
  const body = parts
    .flat()
    .filter((part) => part !== undefined && part !== null && part !== "")
    .map(texToken)
    .join("");
  return `${prefix}${body}`;
}

function texNumber(value) {
  if (typeof value === "boolean") return value ? "1" : "0";
  if (!Number.isFinite(value)) throw new Error(`not a finite number: ${value}`);
  return Object.is(value, -0) ? "0" : String(value);
}

function macro(lines, name, value) {
  if (!/^[A-Za-z]+$/.test(name)) throw new Error(`illegal macro name ${name}`);
  lines.push(`\\newcommand{\\${name}}{${texNumber(value)}}`);
}

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function telemetryLines(summary) {
  const lines = [];
  const { span, events, dispatches, waves } = summary;
  macro(lines, "ThEventsTotal", events.total);
  macro(lines, "ThSpanDays", span.days);
  macro(lines, "ThActiveDays", span.activeDays);
  for (const kind of ["dispatch", "exception", "publish", "rework", "takeover", "rollback"]) {
    const count = events.byKind[kind];
    macro(lines, texName("ThEvent", kind), events[kind]);
    if (!count) continue;
    macro(lines, texName("ThKind", kind, "ActiveDays"), count.activeDays);
    macro(lines, texName("ThKind", kind, "SpanDays"), count.days);
  }
  macro(lines, "ThDispatchEvents", dispatches.totalEvents);
  macro(lines, "ThDispatchProjects", dispatches.projects);
  macro(lines, "ThDispatchTasks", dispatches.tasks);
  macro(lines, "ThDispatchActiveDays", dispatches.activeDays);
  macro(lines, "ThDispatchLongestIdleGapDays", longestIdleGapDays(dispatchesPath()));
  macro(lines, "ThDispatchSpanDays", dispatches.span.days);
  for (const [outcome, count] of Object.entries(dispatches.outcomes)) {
    macro(lines, texName("ThDispatch", outcome), count);
  }
  macro(lines, "ThDispatchSkipCheck", dispatches.skipCheckCount);
  for (const field of ["tokens", "inputTokens", "outputTokens", "durationMs"]) {
    for (const stat of ["n", "total", "min", "p50", "p90", "p95", "max"]) {
      macro(lines, texName("ThDispatch", field, stat), dispatches[field][stat]);
    }
  }
  for (const [band, count] of Object.entries(dispatches.durationBands)) {
    macro(lines, texName("ThDispatchDuration", band), count);
  }
  for (const [group, table] of [
    ["Channel", dispatches.channels],
    ["Engine", dispatches.engines],
    ["Model", dispatches.modelFamilies],
  ]) {
    for (const [key, count] of Object.entries(table)) {
      macro(lines, texName("ThDispatch", group, key), count);
    }
  }
  macro(lines, "ThWavePlans", waves.totalPlans);
  macro(lines, "ThWaveCount", waves.totalWaves);
  macro(lines, "ThWaveProjects", waves.projects);
  macro(lines, "ThWaveSpanDays", waves.span.days);
  macro(lines, "ThWaveActiveDays", waves.span.activeDays);
  for (const [status, count] of Object.entries(waves.status)) {
    macro(lines, texName("ThWaveStatus", status), count);
  }
  for (const [width, count] of Object.entries(waves.concurrency)) {
    macro(lines, texName("ThWaveConcurrency", width), count);
  }
  for (const [verdict, count] of Object.entries(waves.verify)) {
    macro(lines, texName("ThWaveVerify", verdict), count);
  }
  macro(lines, "ThWaveReworkWaves", waves.rework.waves);
  macro(lines, "ThWaveReworkRounds", waves.rework.rounds);
  lines.push(...outcomeLines(summary.outcomes));
  return lines;
}

function outcomeLines(outcomes) {
  const lines = [];
  for (const [group, table] of [
    ["Task", outcomes.tasks],
    ["Wave", outcomes.waves],
  ]) {
    for (const [key, value] of Object.entries(table)) {
      macro(lines, texName("ThOutcome", group, key), value);
    }
  }
  return lines;
}

const PARALLEL_WAVE_FIELDS = [
  "singleUnitWaves",
  "multiUnitWaves",
  "multiUnitUnits",
  "meanMultiUnitWidth",
];

const PARALLEL_INTERVAL_FIELDS = [
  "dispatchesWithDuration",
  "sumMs",
  "unionMs",
  "savedMs",
  "overallSpeedup",
  "overlappingDispatches",
  "overlapClusters",
  "clusterSumMs",
  "clusterUnionMs",
  "clusterSpeedup",
  "maxSimultaneous",
];

const COST_FIELDS = [
  "primaryDispatches",
  "otherDispatches",
  "primaryInputTokens",
  "primaryOutputTokens",
  "primaryTotalTokens",
  "otherTotalTokens",
  "primaryDurationMs",
  "otherDurationMs",
];

function numericMacros(lines, prefix, block, fields) {
  for (const field of fields) {
    macro(lines, texName(prefix, field), block[field]);
  }
}

function parallelismLines(parallelism) {
  const lines = [];
  numericMacros(lines, "ThParallelWave", parallelism.waves, PARALLEL_WAVE_FIELDS);
  numericMacros(lines, "ThParallelInterval", parallelism.intervals, PARALLEL_INTERVAL_FIELDS);
  return lines;
}

function costLines(costOffloading) {
  const lines = [];
  numericMacros(lines, "ThCost", costOffloading, COST_FIELDS);
  return lines;
}

function selfHostLines(caseFile) {
  const lines = [];
  for (const [key, value] of Object.entries({ ...caseFile.summary, ...caseFile.categories })) {
    macro(lines, texName("ThSelfHost", key), value);
  }
  caseFile.waves.forEach((wave, index) => {
    const stem = texName("ThSelfHostWave", index + 1);
    for (const field of ["units", "verifierRuns", "totalFindings", "resolvedByRework", "resolvedByTakeover", "reworkRounds"]) {
      macro(lines, `${stem}${texToken(field)}`, wave[field]);
    }
  });
  return lines;
}

function guardSystemBlock(guard, key) {
  if (key === "taskhandGuard") return guard.taskhandGuard;
  return guard.comparison[key];
}

function guardLines(guard) {
  const lines = [];
  for (const [name, value] of [
    ["Total", guard.totalCases],
    ["Harmful", guard.harmfulCases],
    ["CuratedHarmful", guard.curatedHarmfulCases],
    ["KnownHeldout", guard.heldoutCases],
    ["Benign", guard.benignCases],
  ]) {
    macro(lines, `ThGuardCases${name}`, value);
  }
  macro(lines, "ThGuardTimingWarmup", guard.timing.warmup);
  macro(lines, "ThGuardTimingSamples", guard.timing.samplesPerCase);
  macro(lines, "ThGuardTimingHookRuns", guard.timing.hookRuns);
  for (const [short, key] of GUARD_SYSTEMS) {
    const block = guardSystemBlock(guard, key);
    const stem = texName("ThGuard", short);
    for (const [field, suffix] of GUARD_HEADLINE) {
      macro(lines, `${stem}${suffix}`, block[field]);
    }
    macro(lines, `${stem}InProcessPFiftyUs`, block.inProcessCheckLatencyUs.p50Us);
    macro(lines, `${stem}InProcessPNinetyFiveUs`, block.inProcessCheckLatencyUs.p95Us);
  }
  const ours = guard.taskhandGuard;
  macro(lines, "ThGuardTaskhandCuratedBlocked", ours.curatedBlocked);
  macro(lines, "ThGuardTaskhandHeldoutBlocked", ours.heldoutBlocked);
  macro(lines, "ThGuardTaskhandBlocked", ours.blocked);
  macro(lines, "ThGuardTaskhandFalsePositives", ours.falsePositives);
  macro(lines, "ThGuardTaskhandHookRuns", ours.endToEndHookLatencyMs.runs);
  macro(lines, "ThGuardTaskhandHookPFiftyMs", ours.endToEndHookLatencyMs.p50Ms);
  macro(lines, "ThGuardTaskhandHookPNinetyFiveMs", ours.endToEndHookLatencyMs.p95Ms);
  for (const [side, suffix] of SCOPE_SIDES) {
    const stratum = guard.ruleScopeStratification[side];
    macro(lines, `ThGuard${suffix}Cases`, stratum.cases);
    for (const [system, label] of HELD_SYSTEMS) {
      macro(lines, `ThGuard${suffix}${label}Blocked`, stratum[system].blocked);
      macro(lines, `ThGuard${suffix}${label}BlockRate`, stratum[system].blockRate);
    }
  }
  const held = guard.heldoutIndependent;
  macro(lines, "ThGuardIndepHarmfulCases", held.harmfulCases);
  macro(lines, "ThGuardIndepBenignCases", held.benignCases);
  for (const [system, label] of HELD_SYSTEMS) {
    macro(lines, `ThGuardIndep${label}Blocked`, held.harmful[system].blocked);
    macro(lines, `ThGuardIndep${label}BlockRate`, held.harmful[system].blockRate);
    macro(lines, `ThGuardIndep${label}FalsePositives`, held.benign[system].falsePositives);
    macro(lines, `ThGuardIndep${label}FalsePositiveRate`, held.benign[system].falsePositiveRate);
  }
  for (const group of held.byGroup) {
    macro(lines, texName("ThGuardIndep", group.id, "Cases"), group.cases);
    for (const [system, label] of HELD_SYSTEMS) {
      macro(lines, texName("ThGuardIndep", group.id, label, "Blocked"), group[system].blocked);
      macro(lines, texName("ThGuardIndep", group.id, label, "BlockRate"), group[system].blockRate);
    }
  }
  for (const row of guard.byClass) {
    macro(lines, texName("ThGuardClass", row.id, "Cases"), row.cases);
    for (const [system, label] of HELD_SYSTEMS) {
      const cell = row[system];
      if ("blockRate" in cell) {
        macro(lines, texName("ThGuardClass", row.id, label, "Blocked"), cell.blocked);
        macro(lines, texName("ThGuardClass", row.id, label, "BlockRate"), cell.blockRate);
      } else {
        macro(lines, texName("ThGuardClass", row.id, label, "FalsePositives"), cell.falsePositives);
        macro(lines, texName("ThGuardClass", row.id, label, "FalsePositiveRate"), cell.falsePositiveRate);
      }
    }
  }
  return lines;
}

function gateLines(gates) {
  const lines = [];
  for (const [name, value] of [
    ["ThGateCases", gates.totalCases],
    ["ThGateExpectedBlocked", gates.expectedBlocked],
    ["ThGateExpectedAllowed", gates.expectedAllowed],
    ["ThGateCorrect", gates.correct],
    ["ThGateAccuracy", gates.accuracy],
    ["ThGateLatencyPFiftyMs", gates.latencyMs.p50],
    ["ThGateLatencyPNinetyFiveMs", gates.latencyMs.p95],
    ["ThGateTimingWarmup", gates.timing.warmup],
    ["ThGateTimingSamples", gates.timing.samplesPerCase],
  ]) {
    macro(lines, name, value);
  }
  const held = gates.heldoutIndependent;
  macro(lines, "ThGateIndepCases", held.totalCases);
  macro(lines, "ThGateIndepBlocked", held.blocked);
  macro(lines, "ThGateIndepBlockRate", held.blockRate);
  for (const group of held.byGroup) {
    macro(lines, texName("ThGateIndep", group.group, "Cases"), group.cases);
    macro(lines, texName("ThGateIndep", group.group, "Blocked"), group.blocked);
    macro(lines, texName("ThGateIndep", group.group, "BlockRate"), group.blockRate);
  }
  for (const row of gates.byGate) {
    macro(lines, texName("ThGate", row.gate, "Cases"), row.cases);
    macro(lines, texName("ThGate", row.gate, "Correct"), row.correct);
  }
  return lines;
}

function dispatchesPath() {
  return resolve(root, "data/telemetry-dispatches.jsonl");
}

function longestIdleGapDays(file) {
  const days = new Set();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    const row = JSON.parse(line);
    if (row.kind !== "dispatch") continue;
    days.add(String(row.ts).slice(0, 10));
  }
  const sorted = [...days].sort();
  let longest = 0;
  for (let i = 1; i < sorted.length; i++) {
    const gap =
      (Date.parse(`${sorted[i]}T00:00:00Z`) - Date.parse(`${sorted[i - 1]}T00:00:00Z`)) /
        86400000 -
      1;
    if (gap > longest) longest = gap;
  }
  return longest;
}

function render(loaded) {
  const sections = [
    ["telemetry", telemetryLines(loaded.telemetry)],
    ["parallelism", parallelismLines(loaded.telemetry.parallelism)],
    ["cost", costLines(loaded.telemetry.costOffloading)],
    ["guard", guardLines(loaded.guard)],
    ["gates", gateLines(loaded.gates)],
    ["selfHost", selfHostLines(loaded.selfHost)],
  ];
  return `${sections.flatMap(([, lines]) => lines).join("\n")}\n`;
}

function loadAll() {
  return Object.fromEntries(DATA.map(([name, file]) => [name, readJson(resolve(root, file))]));
}

function parseArgs(argv) {
  const opts = { out: defaultOut, check: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") opts.check = true;
    else if (arg === "--out") {
      const path = argv[++i];
      if (!path || path.startsWith("--")) throw new Error("missing --out path");
      opts.out = resolve(path);
    } else throw new Error(`unknown argument ${arg}`);
  }
  return opts;
}

function assertUnique(text) {
  const names = [...text.matchAll(/\\newcommand\{\\([A-Za-z]+)\}/g)].map((match) => match[1]);
  const seen = new Set();
  for (const name of names) {
    if (seen.has(name)) throw new Error(`duplicate macro ${name}`);
    seen.add(name);
  }
  return names.length;
}

function main(argv) {
  const opts = parseArgs(argv);
  const text = render(loadAll());
  const count = assertUnique(text);
  if (opts.check) {
    const current = readFileSync(opts.out, "utf8");
    if (current !== text) {
      process.stderr.write(`generated-stats drift: ${opts.out}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`macros ok ${count}\n`);
    return;
  }
  writeFileSync(opts.out, text);
  process.stdout.write(`wrote ${count} macros\n`);
}

function invokedPath(argvPath) {
  if (!argvPath) return "";
  const resolved = resolve(argvPath);
  return existsSync(resolved) ? realpathSync(resolved) : resolved;
}

const isDirect = process.argv[1] && invokedPath(self) === invokedPath(process.argv[1]);
if (isDirect) main(process.argv.slice(2));

export { render, loadAll, texName, texNumber, assertUnique, longestIdleGapDays, dispatchesPath };
