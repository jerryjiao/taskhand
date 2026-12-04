import { readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { resolveUnitModel } from "./taskhand-roles.mjs";

export const MAX_WAVE_SKEW_RATIO = 3;
export const LARGE_FILE_LINES = 500;
export const MIN_OVERRIDE_REASON_LEN = 6;

const DOC_EXTENSIONS = new Set([".md", ".txt", ".json", ".yaml", ".yml", ".toml", ".csv"]);
const DOC_BASE_WEIGHT = 1;
const DOC_LINES_PER_STEP = 300;
const DOC_STEP_WEIGHT = 0.5;
const CODE_BASE_WEIGHT = 2;
const CODE_LINES_PER_STEP = 250;
const CODE_STEP_WEIGHT = 1;
const DIRECTORY_BASE_WEIGHT = 3;
const LINE_STEP_THRESHOLD = 300;
const NEUTRAL_FACTOR = 1;
const SLOW_MODEL_FACTOR = 2.5;
const FAST_MODEL_FACTOR = 1;
const SLOW_EFFORTS = new Set(["xhigh", "max"]);
const SLOW_MODEL_RE = /(glm-5\.4|opus|pro|o1|o3|gpt-5\.\d+-high|verifier|hard)/i;
const SPEED_TIERS = new Set(["slow", "fast"]);
const SCOUT_ROLES = new Set(["scout", "research"]);
const MIN_SKEW_DENOMINATOR = 0.5;
const SKEW_RATIO_EPSILON = 1e-9;
const MINUTES_PER_WEIGHT = 30;
const SMALL_BUCKET_CEILING = 4;
const MEDIUM_BUCKET_CEILING = 10;

function finiteNumber(value) {
  const parsed =
    typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : null;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : null;
}

function positiveNumber(value) {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function nonNegativeNumber(value) {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function countLines(text) {
  if (!text) return 0;
  let newlines = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) newlines += 1;
  }
  return text.endsWith("\n") ? newlines : newlines + 1;
}

function normalizeFileEntry(file) {
  if (typeof file === "string") {
    const pathValue = file.trim();
    return { path: pathValue, isDirectory: pathValue.endsWith("/") };
  }
  if (!file || typeof file !== "object") return { path: "", isDirectory: false };
  const pathValue = typeof file.path === "string" ? file.path.trim() : "";
  return { path: pathValue, isDirectory: file.isDirectory === true || pathValue.endsWith("/") };
}

function probeFile(path, repoRoot) {
  if (!path || !repoRoot) return null;
  try {
    const root = resolve(repoRoot);
    const fullPath = resolve(root, path);
    const rel = relative(root, fullPath);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    const stats = statSync(fullPath);
    if (stats.isDirectory()) return { isDirectory: true, lines: null };
    if (!stats.isFile()) return null;
    return { isDirectory: false, lines: countLines(readFileSync(fullPath, "utf8")) };
  } catch {
    return null;
  }
}

function fileEntriesFor(unit) {
  for (const value of [unit.writeFiles, unit.inspectFiles, unit.files]) {
    if (!Array.isArray(value)) continue;
    const entries = value.map(normalizeFileEntry).filter((entry) => entry.path !== "");
    if (entries.length > 0) return entries;
  }
  return [];
}

function explicitSpeedTier(unit) {
  const raw = typeof unit.speedTier === "string" ? unit.speedTier.trim().toLowerCase() : "";
  return SPEED_TIERS.has(raw) ? raw : null;
}

function resolvedModelText(unit) {
  if (typeof unit.model === "string" && unit.model.trim() !== "") return unit.model.trim();
  try {
    return resolveUnitModel(unit);
  } catch {
    return "";
  }
}

export function classifyModelSpeedTier(unit = {}) {
  if (!unit || typeof unit !== "object") return "fast";
  const explicit = explicitSpeedTier(unit);
  if (explicit) return explicit;
  if (unit.hard === true) return "slow";
  const effort = typeof unit.effort === "string" ? unit.effort.trim().toLowerCase() : "";
  if (SLOW_EFFORTS.has(effort)) return "slow";
  return SLOW_MODEL_RE.test(resolvedModelText(unit)) ? "slow" : "fast";
}

export function estimateFileWeight(file, options = {}) {
  const entry = normalizeFileEntry(file);
  const opts = options && typeof options === "object" ? options : {};
  const repoRoot = typeof opts.repoRoot === "string" && opts.repoRoot.trim() !== "" ? opts.repoRoot : null;
  const probed = probeFile(entry.path, repoRoot);

  if (entry.isDirectory || probed?.isDirectory === true) {
    return { path: entry.path, kind: "directory", lines: null, weight: DIRECTORY_BASE_WEIGHT, isLarge: false };
  }

  const kind = DOC_EXTENSIONS.has(extname(entry.path).toLowerCase()) ? "doc" : "code";
  const lines = probed && probed.lines !== null ? probed.lines : null;
  const baseWeight = kind === "doc" ? DOC_BASE_WEIGHT : CODE_BASE_WEIGHT;
  const linesPerStep = kind === "doc" ? DOC_LINES_PER_STEP : CODE_LINES_PER_STEP;
  const stepWeight = kind === "doc" ? DOC_STEP_WEIGHT : CODE_STEP_WEIGHT;
  const surplus = lines !== null ? lines - LINE_STEP_THRESHOLD : 0;
  const extraWeight = surplus > 0 ? Math.ceil(surplus / linesPerStep) * stepWeight : 0;

  return {
    path: entry.path,
    kind,
    lines,
    weight: baseWeight + extraWeight,
    isLarge: lines !== null && lines > LARGE_FILE_LINES,
  };
}

function requirementCount(unit) {
  const explicit = nonNegativeNumber(unit.reqCount);
  if (explicit !== null) return Math.floor(explicit);
  return Array.isArray(unit.requirements) ? unit.requirements.length : 0;
}

function roleWeightFactor(unit, fileWeights) {
  const role = typeof unit.role === "string" ? unit.role.trim().toLowerCase() : "";
  if (!SCOUT_ROLES.has(role)) return NEUTRAL_FACTOR;
  const hasDirectory = fileWeights.some((entry) => entry.kind === "directory");
  return hasDirectory || fileWeights.length >= 3 ? 1.5 : NEUTRAL_FACTOR;
}

function bucketFor(score) {
  if (score < SMALL_BUCKET_CEILING) return "S";
  if (score <= MEDIUM_BUCKET_CEILING) return "M";
  return "L";
}

function workloadResult(score, source, speedTier, breakdown, files) {
  const rounded = round2(score);
  return { score: rounded, rawScore: score, bucket: bucketFor(rounded), source, speedTier, breakdown, files };
}

export function estimateUnitWorkload(unit = {}, options = {}) {
  const safeUnit = unit && typeof unit === "object" ? unit : {};
  const speedTier = classifyModelSpeedTier(safeUnit);
  const fileWeights = fileEntriesFor(safeUnit).map((file) => estimateFileWeight(file, options));
  const explicitWeight = positiveNumber(safeUnit.weight);
  if (explicitWeight !== null) {
    return workloadResult(explicitWeight, "explicit", speedTier, { weight: explicitWeight }, fileWeights);
  }
  const explicitMinutes = positiveNumber(safeUnit.estimatedMinutes);
  if (explicitMinutes !== null) {
    const converted = explicitMinutes / MINUTES_PER_WEIGHT;
    return workloadResult(converted, "explicit", speedTier, { estimatedMinutes: explicitMinutes }, fileWeights);
  }

  const fileScore = round2(fileWeights.reduce((sum, entry) => sum + entry.weight, 0));
  const roleFactor = roleWeightFactor(safeUnit, fileWeights);
  const reqFactor = round2(1 + 0.15 * Math.max(0, requirementCount(safeUnit) - 1));
  const modelFactor = speedTier === "slow" ? SLOW_MODEL_FACTOR : FAST_MODEL_FACTOR;
  const score = fileScore * roleFactor * reqFactor * modelFactor;
  return workloadResult(score, "estimated", speedTier, { fileScore, roleFactor, reqFactor, modelFactor }, fileWeights);
}

function overrideReason(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length >= MIN_OVERRIDE_REASON_LEN ? trimmed : null;
}

function unitIdOf(unit, index) {
  const raw = unit && typeof unit === "object" ? unit.id ?? unit.unitId : null;
  const text = raw === null || raw === undefined ? "" : String(raw).trim();
  return text || `#${index + 1}`;
}

function skewRatioFromScores(scores) {
  if (scores.length < 2) return 1;
  const maxScore = Math.max(...scores);
  if (maxScore <= 0) return 1;
  const minScore = Math.min(...scores);
  return maxScore / (minScore > 0 ? minScore : MIN_SKEW_DENOMINATOR);
}

function exceedsSkewThreshold(rawRatio, threshold) {
  return rawRatio > threshold * (1 + SKEW_RATIO_EPSILON);
}

function reportedSkewRatio(rawRatio, threshold) {
  const rounded = round2(rawRatio);
  if (exceedsSkewThreshold(rawRatio, threshold) && rounded <= threshold) {
    return Math.ceil(rawRatio * 100) / 100;
  }
  return rounded;
}

export function analyzeWaveBalance(units, options = {}) {
  const list = Array.isArray(units) ? units : [];
  const opts = options && typeof options === "object" ? options : {};
  const workloads = list.map((unit, index) => ({
    unitId: unitIdOf(unit, index),
    ...estimateUnitWorkload(unit, opts),
  }));
  const problems = [];
  const warnings = [];
  const scores = workloads.map((entry) => entry.rawScore);
  const maxScore = scores.length > 0 ? round2(Math.max(...scores)) : 0;
  const minScore = scores.length > 0 ? round2(Math.min(...scores)) : 0;
  const rawRatio = skewRatioFromScores(scores);
  const maxSkewRatio = positiveNumber(opts.maxSkewRatio) ?? MAX_WAVE_SKEW_RATIO;
  const skewRatio = reportedSkewRatio(rawRatio, maxSkewRatio);

  const slowIds = workloads.filter((entry) => entry.speedTier === "slow").map((entry) => entry.unitId);
  const fastIds = workloads.filter((entry) => entry.speedTier === "fast").map((entry) => entry.unitId);
  const mixedSpeed = slowIds.length > 0 && fastIds.length > 0;
  if (mixedSpeed) {
    const message = `Mixed model speeds in one wave: slow=${slowIds.join(", ")}, fast=${fastIds.join(", ")}`;
    const reason = overrideReason(opts.allowMixedSpeedReason);
    if (reason) {
      warnings.push(`${message} (waived: ${reason})`);
    } else {
      problems.push(
        `${message}; supply at least ${MIN_OVERRIDE_REASON_LEN} characters in allowMixedSpeedReason if this is necessary`,
      );
    }
  }

  if (workloads.length >= 2 && exceedsSkewThreshold(rawRatio, maxSkewRatio)) {
    const breakdown = workloads.map((entry) => `${entry.unitId}=${entry.score}`).join(", ");
    const message = `Wave workload imbalance: max ${maxScore} / min ${minScore} = ${skewRatio} exceeds ${maxSkewRatio} (${breakdown})`;
    const reason = overrideReason(opts.balanceOverrideReason);
    if (reason) {
      warnings.push(`${message} (waived: ${reason})`);
    } else {
      problems.push(
        `${message}; supply at least ${MIN_OVERRIDE_REASON_LEN} characters in balanceOverrideReason if this is necessary`,
      );
    }
  }

  for (const entry of workloads) {
    for (const file of entry.files) {
      if (file.isLarge) {
        warnings.push(`Unit ${entry.unitId} contains large file ${file.path} (${file.lines} lines); consider splitting it`);
      }
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    warnings,
    workloads,
    mixedSpeed,
    skewRatio,
    maxScore,
    minScore,
  };
}
