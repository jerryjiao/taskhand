#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DATA = resolve(dirname(realpathSync(fileURLToPath(import.meta.url))), "../data/self-hosting-case.json");
const PRIVATE_PATTERNS = [/\/Users\//, /\/home\//, /\.ligong\b/, /\bjerry\b/i, /[A-Za-z]:\\/];
const EXPECTED_FINDINGS = { wave1: 21, wave2: 10, wave3: 0, wave4: 0, wave5: 0, wave6: 0 };
const EXPECTED_CATEGORIES = {
  dataAndPrivacy: 10,
  benchmarkValidity: 6,
  figureAndRendering: 6,
  domainCitationAndTooling: 9,
};

const source = readFileSync(DATA, "utf8");
const data = JSON.parse(source);
const errors = [];
const checkEqual = (label, actual, expected) => {
  if (actual !== expected) errors.push(`${label}: expected ${expected}, got ${actual}`);
};
const sum = (numbers) => numbers.reduce((total, value) => total + value, 0);

const codeWaves = data.waves.filter((wave) => wave.kind === "code");
const docWaves = data.waves.filter((wave) => wave.kind === "documentation");
const expectedSummary = {
  waves: data.waves.length,
  units: sum(data.waves.map((wave) => wave.units)),
  codeWaves: codeWaves.length,
  codeUnits: sum(codeWaves.map((wave) => wave.units)),
  docWaves: docWaves.length,
  docUnits: sum(docWaves.map((wave) => wave.units)),
  verifierRuns: sum(data.waves.map((wave) => wave.verifierRuns)),
  totalFindings: sum(data.waves.map((wave) => wave.totalFindings)),
  resolvedByRework: sum(codeWaves.map((wave) => wave.resolvedByRework)),
  resolvedByTakeover: sum(codeWaves.map((wave) => wave.resolvedByTakeover)),
  firstVerifyAcceptedWaves: codeWaves.filter((wave) => wave.findingsByRound.length > 0 && wave.findingsByRound[0] === 0).length,
  convergedWithinTwoReworksWaves: codeWaves.filter((wave) => wave.finalOutcome === "accepted_and_integrated" && wave.reworkRounds <= 2).length,
  takeoverWaves: codeWaves.filter((wave) => wave.resolvedByTakeover > 0).length,
};
const categoryTotal = sum(Object.values(data.categories));

checkEqual("waves 3+3", codeWaves.length + docWaves.length, 6);
checkEqual("units 7+3", expectedSummary.codeUnits + expectedSummary.docUnits, 10);
checkEqual("code units", expectedSummary.codeUnits, 7);
checkEqual("doc units", expectedSummary.docUnits, 3);
checkEqual("findings 21+10+0", expectedSummary.totalFindings, 31);
checkEqual("resolution 28+3", expectedSummary.resolvedByRework + expectedSummary.resolvedByTakeover, 31);
checkEqual("categories 10+6+6+9", categoryTotal, 31);

for (const wave of data.waves) {
  checkEqual(`${wave.id} findings total`, wave.totalFindings, EXPECTED_FINDINGS[wave.id]);
  checkEqual(`${wave.id} findings by round`, sum(wave.findingsByRound), wave.totalFindings);
  checkEqual(`${wave.id} resolution`, wave.resolvedByRework + wave.resolvedByTakeover, wave.totalFindings);
  checkEqual(`${wave.id} verifier runs`, wave.verifierRuns >= 0, true);
  if (wave.kind === "documentation") checkEqual(`${wave.id} doc has no verifier findings`, wave.totalFindings, 0);
}

for (const [category, count] of Object.entries(EXPECTED_CATEGORIES)) {
  checkEqual(`category ${category}`, data.categories[category], count);
}

for (const [field, expected] of Object.entries(expectedSummary)) {
  checkEqual(`summary ${field}`, data.summary[field], expected);
}
checkEqual("summary total findings", data.summary.totalFindings, categoryTotal);

for (const pattern of PRIVATE_PATTERNS) {
  if (pattern.test(source)) errors.push(`private path leaked: ${pattern}`);
}

if (errors.length > 0) {
  for (const error of errors) console.error(error);
  process.exit(1);
}
console.log(`selfhost ok ${expectedSummary.totalFindings}`);
