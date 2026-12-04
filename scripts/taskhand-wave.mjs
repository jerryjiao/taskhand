#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { checkOrder } from "./order-check.mjs";
import { analyzeWaveBalance } from "./taskhand-balance.mjs";
import {
  checkDependenciesSatisfied,
  mergePartialIntegrationState,
  resolveWaveDependencies,
  selectPendingUnits,
} from "./taskhand-dag.mjs";
import { dispatch as runCliDispatch } from "./taskhand.mjs";
import { ALL_ROLES, ROLE_ALIASES, loadRoleCard, resolveUnitModel } from "./taskhand-roles.mjs";
import {
  MAX_EXTENDED_FILES,
  MAX_WAVE_UNITS,
  SINGLE_UNIT_REASONS as SCHEMA_SINGLE_UNIT_REASONS,
  buildOrderTemplate,
  buildWaveHelp,
  buildWaveSchema,
  checkDiffNoComments,
} from "./taskhand-schema.mjs";
import {
  auditVerdictEvidence,
  collectWaveDiffDigest,
  compileVerifyOrder,
  parseVerdict,
  resolveReworkTargets,
} from "./taskhand-verify.mjs";

export { MAX_EXTENDED_FILES, MAX_WAVE_UNITS };
export const SINGLE_UNIT_REASONS = new Set(SCHEMA_SINGLE_UNIT_REASONS);
export const ROLES = ALL_ROLES;
export const MULTI_DIM_SHARD_ROLES = new Set(["scout", "verifier"]);

const PLAN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/;
const UNIT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const BRANCH_PREFIX = "taskhand/";

function taskhandHome() {
  return process.env.TASKHAND_HOME ? resolve(process.env.TASKHAND_HOME) : join(homedir(), ".taskhand");
}

function defaultWavesHome() {
  return join(taskhandHome(), "waves");
}

function defaultWtHome() {
  return join(taskhandHome(), "wt");
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out[key] = true;
      else {
        out[key] = next;
        i++;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function die(msg) {
  process.stderr.write(`taskhand-wave: ${msg}\n`);
  process.exit(2);
}

function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, "utf8");
  const written = statSync(tmp).size;
  const expected = Buffer.byteLength(content, "utf8");
  if (written !== expected) {
    rmSync(tmp, { force: true });
    throw new Error(`atomic write byte check failed: expected ${expected}, wrote ${written}`);
  }
  renameSync(tmp, filePath);
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function cleanSingleLine(value) {
  return String(value ?? "").replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
}

function escapeDoubleQuoted(value) {
  return cleanSingleLine(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatIlangHeaderValue(value) {
  const clean = cleanSingleLine(value);
  if (/[|{}"]/u.test(clean)) return `"${escapeDoubleQuoted(clean)}"`;
  return clean;
}

export function normalizeRepoRelPath(rawPath) {
  const raw = String(rawPath ?? "").trim().replace(/\\/g, "/");
  if (!raw || raw.startsWith("/")) return null;
  const norm = posix.normalize(raw).replace(/^\.\//, "").replace(/\/+$/, "");
  if (!norm || norm === "." || norm === ".." || norm.startsWith("../")) return null;
  return norm;
}

export function pathsOverlap(pathA, pathB) {
  return pathA === pathB || pathA.startsWith(`${pathB}/`) || pathB.startsWith(`${pathA}/`);
}

export function isWithinWriteScope(changedFile, writeFiles) {
  const norm = normalizeRepoRelPath(changedFile);
  if (!norm) return false;
  return writeFiles.some((allowed) => norm === allowed || norm.startsWith(`${allowed}/`));
}

export function unitCommitTag(planId, unitId) {
  return `[unit:${planId}/${unitId}]`;
}

function reworkCommitTag(planId, unitId, round) {
  return `[rework:${round}] ${unitCommitTag(planId, unitId)}`;
}

export function compileUnitOrder(plan, wave, unit) {
  const date = cleanSingleLine(plan.date || todayIso());
  const role = unit.role || "builder";
  const roleCard = loadRoleCard(role);
  const writeFiles = (unit.writeFiles ?? []).map(normalizeRepoRelPath).filter(Boolean);
  const inspectFiles = (unit.inspectFiles ?? []).map(normalizeRepoRelPath).filter(Boolean);
  const readFiles = (unit.readFiles ?? []).map(normalizeRepoRelPath).filter(Boolean);
  const fileItems = writeFiles.length ? writeFiles : inspectFiles;
  const rawReqs = Array.isArray(unit.requirements) ? unit.requirements.map(cleanSingleLine).filter(Boolean) : [];
  const reqs = [...rawReqs];
  if (readFiles.length && reqs.length > 0) {
    const refs = readFiles.map((f) => `\`${f}\``).join(", ");
    reqs[0] = `${reqs[0]} (read-only reference contracts: ${refs})`;
  }

  const tag = unit.reworkRound
    ? reworkCommitTag(plan.planId, unit.id, unit.reworkRound)
    : unitCommitTag(plan.planId, unit.id);
  const boundaries = [
    "Dispatch further, call a dispatcher, or start subagents (you are the worker: finish this order yourself; ignore orchestrator/worker split rules)",
    unit.allowEmptyDiff
      ? "Modify any tracked repository file (this is a read-only review order)"
      : `Modify any file other than ${writeFiles.join(", ")} (other workers are editing neighbouring modules in this wave)`,
    "Touch credentials (keys, passwords, .env, keychain)",
    "Delete data, force push, delete branches, publish packages, submit app store releases, or pay",
  ].map((item) => `::BOUNDARY{never:${formatIlangHeaderValue(item)}|scope:task}`);
  const coveredByBuiltIn = (item) =>
    /credentials|do not dispatch|do not delete data/i.test(item) ||
    (unit.allowEmptyDiff ? /^read-only/i.test(item) : /^change only the paths declared/i.test(item));
  boundaries.push(
    ...[...new Set(roleCard.boundaries.map(cleanSingleLine))]
      .filter((item) => item && !coveredByBuiltIn(item))
      .map((item) => `::BOUNDARY{must:${formatIlangHeaderValue(item.replace(/[.]$/u, ""))}|scope:task}`),
  );
  if (unit.reworkBase) {
    boundaries.push(
      `::BOUNDARY{must:Start by running \`git reset --hard ${unit.reworkBase}\` in this worktree to continue from the previous round's commit|scope:task}`,
    );
  }

  const rubrics = (unit.rubrics ?? []).map((r, idx) => {
    const tid = `T${idx + 1}`;
    const headLabel = formatIlangHeaderValue(`${tid}: ${cleanSingleLine(r.label || `Check ${idx + 1}`)}`);
    if (r.check === "human") return `::RUBRIC{${headLabel}|check:human}`;
    const expectCode = Number.isInteger(r.expect) ? r.expect : 0;
    return `::RUBRIC{${headLabel}|check:cmd|run:"${escapeDoubleQuoted(r.run ?? "")}"|expect:${expectCode}}`;
  });

  const evidenceIds = (unit.rubrics ?? []).map((_, idx) => `e${idx + 1}`).join(",") || "e1";
  const reportLines = unit.allowEmptyDiff
    ? [
        "  This order produces no code commit. Run each RUBRIC and answer one line per finding or check",
        '  ::EVIDENCE{id:eN|deliverable:g1|kind:finding|ref:"<file:line or key output>"|verified_by:@AGENT},',
        `  Return one line when all checks finish ::STATUS{@TASK|state:claimed_complete|evidence:${evidenceIds}|by:@AGENT|authority:proposal}.`,
        "  End with the key findings and their locating evidence.",
      ]
    : [
        `  Stage only this order's files in the worktree and commit locally (do not push); the commit subject must end with ${tag}.`,
        "  Write no comments in added or changed code (keep machine directives such as shebang). Run each RUBRIC and answer one line",
        '  ::EVIDENCE{id:eN|deliverable:TN|kind:test_output|ref:"<key output line>"|verified_by:@AGENT},',
        `  Return one line when all checks finish ::STATUS{@TASK|state:claimed_complete|evidence:${evidenceIds}|by:@AGENT|authority:proposal}.`,
        "  For a failed item, write what is missing right after its EVIDENCE line. End with the changed files, worktree path, commit id and any problems.",
      ];

  return [
    "::ILANG::v5.0::TASK",
    `[TYPE:task][ID:${plan.planId}-${unit.id}][DATE:${date}][LANG:en]`,
    "",
    "::OBJECTIVE{id:g1|owner:user|version:1}",
    `  target: ${cleanSingleLine(unit.target)}`,
    `  WHY: ${cleanSingleLine(unit.why || `Deliver the ${role} unit of wave ${wave.id} while keeping module boundaries independent`)}`,
    "  DONE_WHEN: Every machine-runnable RUBRIC passes",
    "",
    "::MODULE{FILES|title:Files}",
    ...fileItems.map((f) => `  - ${f}`),
    "",
    "::MODULE{REQUIRE|title:Requirements}",
    ...reqs.map((req, idx) => `  ${idx + 1}. ${req}`),
    "",
    ...boundaries,
    "",
    ...rubrics,
    "",
    "::MODULE{REPORT|title:Report}",
    ...reportLines,
    ...[...new Set(roleCard.report.map(cleanSingleLine))].filter(Boolean).map((item) => `  Role card: ${item.replace(/[.]$/u, "")}.`),
    "",
    "::ILANG::v5.0::TASK",
    "",
  ].join("\n");
}

const WEAK_RUBRIC_COMMAND_PATTERNS = [
  /^node\s+(?:--check|-c)\b/,
  /^test\s+-[ef]\b/,
  /^\[\s+-[ef]\b/,
  /^(?:ls|cat|grep|rg|find|wc|head|tail|stat|file)\b/,
  /^(?:true|false|echo|exit\s+0|pwd|whoami|cd)\b|^:(?:\s|$)/,
  /^git\s+(?:diff\s+--quiet|status|ls-files)\b/,
];
const BEHAVIOR_RUBRIC_RE =
  /(?:^|\s)(?:node\s+--test|--test\b|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test|bun\s+test|vitest|jest|mocha|pytest|assert\b)/;

function isWeakRubricCommand(run) {
  const segments = String(run ?? "")
    .split(/&&|\|\||;/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (segments.length === 0) return false;
  return segments.every(
    (segment) => !BEHAVIOR_RUBRIC_RE.test(segment) && WEAK_RUBRIC_COMMAND_PATTERNS.some((pattern) => pattern.test(segment)),
  );
}

function weakRubricWarning(unit) {
  if (!unit || unit.allowEmptyDiff) return null;
  const commands = (Array.isArray(unit.rubrics) ? unit.rubrics : [])
    .filter((rubric) => rubric && rubric.check !== "human" && typeof rubric.run === "string" && rubric.run.trim())
    .map((rubric) => rubric.run.trim());
  if (commands.length === 0 || !commands.every(isWeakRubricCommand)) return null;
  return `RUBRIC commands are all syntax, file-existence or read-only checks (${commands.join("; ")}); add a behavior test or assertion command such as node --test`;
}

export function validatePlan(plan, { lint, outDir, skipWaveIds, repoRoot, integratedUnitsByWave, env } = {}) {
  const problems = [];
  const warnings = [];
  const balance = {};
  const skipIds = skipWaveIds instanceof Set ? skipWaveIds : new Set(skipWaveIds ?? []);
  const integratedByWave =
    integratedUnitsByWave && typeof integratedUnitsByWave === "object" ? integratedUnitsByWave : {};
  const modelEnv = env ?? process.env;
  if (!plan || typeof plan !== "object") {
    return { ok: false, problems: ["the plan must be a JSON object"], warnings, balance, compiled: [] };
  }
  if (!PLAN_ID_RE.test(String(plan.planId ?? ""))) {
    problems.push("planId is required and may only contain letters, digits, dots, underscores and hyphens (length 2..64)");
  }
  if (!Array.isArray(plan.waves) || plan.waves.length === 0) {
    problems.push("waves must be a non-empty array");
    return { ok: false, problems, warnings, balance, compiled: [] };
  }

  const dependency = resolveWaveDependencies(plan);
  problems.push(...dependency.problems);
  const normalizedWaves = dependency.waves;
  if (normalizedWaves.length === 0) {
    return { ok: false, problems, warnings, balance, compiled: [] };
  }

  const waveIds = new Set();
  const unitIds = new Set();

  for (let wIdx = 0; wIdx < normalizedWaves.length; wIdx++) {
    const waveId = normalizedWaves[wIdx].id;
    if (!UNIT_ID_RE.test(waveId)) {
      problems.push(`wave ${wIdx + 1} has an invalid id: ${waveId || "<empty>"}`);
    } else if (waveIds.has(waveId)) {
      problems.push(`duplicate wave id: ${waveId}`);
    } else {
      waveIds.add(waveId);
    }
  }

  const planRepoRoot = (() => {
    if (typeof plan.repo !== "string" || !plan.repo.trim()) return null;
    try {
      return statSync(plan.repo).isDirectory() ? plan.repo : null;
    } catch {
      return null;
    }
  })();
  const balanceRepoRoot = typeof repoRoot === "string" && repoRoot.trim() ? repoRoot : planRepoRoot;

  const compiled = [];

  for (const wave of normalizedWaves) {
    if (skipIds.has(wave.id)) continue;
    const units = Array.isArray(wave.units) ? wave.units : [];
    if (units.length === 0) {
      problems.push(`wave ${wave.id} must have at least one unit`);
      continue;
    }
    if (units.length > MAX_WAVE_UNITS) {
      problems.push(`wave ${wave.id} has ${units.length} units, over the per-wave parallel limit of ${MAX_WAVE_UNITS}`);
    }

    if (units.length === 1) {
      const only = units[0] ?? {};
      const reason = String(wave.singleUnitReason ?? "");
      const note = cleanSingleLine(wave.singleUnitNote ?? "");
      if (!SINGLE_UNIT_REASONS.has(reason) || note.length < 6) {
        problems.push(
          `wave ${wave.id} dispatches only 1 worker, which trips the anti-degeneration single-unit gate: split into parallel units, or supply a valid singleUnitReason (${[...SINGLE_UNIT_REASONS].join("|")}) and a singleUnitNote of at least 6 characters`,
        );
      } else if (reason === "micro-fix" && Array.isArray(only.writeFiles) && only.writeFiles.length > 2) {
        problems.push(`wave ${wave.id} declares micro-fix but writeFiles has ${only.writeFiles.length} entries (limit 2); split the units`);
      }
      const role = String(only.role ?? "builder");
      const canonical = ROLE_ALIASES[role] ?? role;
      if (MULTI_DIM_SHARD_ROLES.has(canonical) && Array.isArray(only.dimensions) && only.dimensions.length >= 3) {
        problems.push(
          `wave ${wave.id} ${role} unit ${only.id || "<unnamed>"} carries ${only.dimensions.length} dimensions; at 3 or more dimensions the single-unit exemption is forbidden, so shard it by dimension into parallel units`,
        );
      }
    }

    const waveWriteSets = [];
    const waveCompiled = [];
    const rawById = new Map(units.map((unit) => [String(unit?.id ?? ""), unit]));

    for (let uIdx = 0; uIdx < units.length; uIdx++) {
      const unit = units[uIdx] ?? {};
      const uid = String(unit.id ?? "");
      if (!UNIT_ID_RE.test(uid)) {
        problems.push(`wave ${wave.id} unit ${uIdx + 1} has an invalid id: ${uid || "<empty>"}`);
        continue;
      }
      if (unitIds.has(uid)) {
        problems.push(`duplicate unit id in the plan: ${uid}`);
        continue;
      }
      unitIds.add(uid);

      const role = String(unit.role ?? "builder");
      if (!ROLES.has(role)) {
        problems.push(`unit ${wave.id}/${uid} has an invalid role: ${role} (allowed ${[...ROLES].join("|")})`);
        continue;
      }

      const rawWrite = Array.isArray(unit.writeFiles) ? unit.writeFiles : [];
      const rawInspect = Array.isArray(unit.inspectFiles) ? unit.inspectFiles : [];
      const rawRead = Array.isArray(unit.readFiles) ? unit.readFiles : [];
      const normWrite = [];
      for (const p of rawWrite) {
        const n = normalizeRepoRelPath(p);
        if (!n) problems.push(`unit ${wave.id}/${uid} writeFiles has an invalid relative path: ${p}`);
        else normWrite.push(n);
      }
      for (const p of [...rawInspect, ...rawRead]) {
        if (!normalizeRepoRelPath(p)) problems.push(`unit ${wave.id}/${uid} read-only path is invalid: ${p}`);
      }

      if (unit.allowEmptyDiff) {
        if (normWrite.length > 0) problems.push(`unit ${wave.id}/${uid} sets allowEmptyDiff and must not declare writeFiles`);
        if (rawInspect.length === 0) problems.push(`unit ${wave.id}/${uid} sets allowEmptyDiff and must declare at least 1 inspectFiles entry`);
      } else if (normWrite.length === 0) {
        problems.push(`unit ${wave.id}/${uid} must declare non-empty writeFiles (for a read-only order set allowEmptyDiff: true and fill inspectFiles)`);
      }

      for (const prev of waveWriteSets) {
        for (const pA of prev.writeFiles) {
          for (const pB of normWrite) {
            if (pathsOverlap(pA, pB)) {
              problems.push(`wave ${wave.id} write-path conflict: ${prev.unitId} (${pA}) overlaps ${uid} (${pB}); decouple them or move one to the next wave`);
            }
          }
        }
      }
      waveWriteSets.push({ unitId: uid, writeFiles: normWrite });

      const weakRubric = weakRubricWarning(unit);
      if (weakRubric) warnings.push(`wave ${wave.id}: unit ${uid} ${weakRubric}`);

      const text = compileUnitOrder(plan, wave, { ...unit, id: uid, role, writeFiles: normWrite });
      const extendedFiles = Boolean(unit.reworkRound) || cleanSingleLine(unit.extraFilesReason ?? "").length >= 6;
      const checkRes = checkOrder(text, {
        ...(lint ? { lint } : {}),
        ...(extendedFiles ? { maxFiles: MAX_EXTENDED_FILES } : {}),
      });
      if (!checkRes.ok) {
        for (const p of checkRes.problems) problems.push(`unit ${wave.id}/${uid} failed the order check: ${p}`);
      }
      const taskFile = outDir ? join(outDir, `${wave.id}-${uid}.task.md`) : null;
      if (taskFile && checkRes.ok) writeAtomic(taskFile, text);
      const entry = {
        waveId: wave.id,
        unitId: uid,
        role,
        hard: Boolean(unit.hard),
        model: unit.model,
        allowEmptyDiff: Boolean(unit.allowEmptyDiff),
        allowComments: unit.allowComments === true,
        writeFiles: normWrite,
        syncArtifacts: (unit.syncArtifacts ?? []).map(normalizeRepoRelPath).filter(Boolean),
        rubrics: unit.rubrics ?? [],
        title: cleanSingleLine(unit.title || unit.target || uid),
        text,
        taskFile,
      };
      compiled.push(entry);
      waveCompiled.push(entry);
    }

    if (waveCompiled.length > 0) {
      const workloadUnits = waveCompiled.map((entry) => {
        const raw = rawById.get(entry.unitId) ?? {};
        return {
          ...raw,
          id: entry.unitId,
          role: entry.role,
          hard: entry.hard,
          model: resolveUnitModel({ role: entry.role, hard: entry.hard, model: entry.model }, { env: modelEnv }),
        };
      });
      const integratedIds = new Set((integratedByWave[wave.id] ?? []).map(String));
      const balanceUnits = workloadUnits.filter((unit) => !integratedIds.has(String(unit.id)));
      const analysis = analyzeWaveBalance(balanceUnits, {
        ...(balanceRepoRoot ? { repoRoot: balanceRepoRoot } : {}),
        ...(wave.allowMixedSpeedReason !== undefined ? { allowMixedSpeedReason: wave.allowMixedSpeedReason } : {}),
        ...(wave.balanceOverrideReason !== undefined ? { balanceOverrideReason: wave.balanceOverrideReason } : {}),
        ...(wave.maxSkewRatio !== undefined ? { maxSkewRatio: wave.maxSkewRatio } : {}),
      });
      problems.push(...analysis.problems.map((problem) => `wave ${wave.id} balance gate: ${problem}`));
      warnings.push(...analysis.warnings.map((warning) => `wave ${wave.id}: ${warning}`));
      balance[wave.id] = {
        ok: analysis.ok,
        problems: analysis.problems,
        warnings: analysis.warnings,
        mixedSpeed: analysis.mixedSpeed,
        skewRatio: analysis.skewRatio,
        maxScore: analysis.maxScore,
        minScore: analysis.minScore,
      };
    }
  }

  return { ok: problems.length === 0, problems, warnings, balance, compiled, waves: normalizedWaves };
}

function runGit(repo, args) {
  return spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveRepoRoot(planRepo, planFile) {
  const candidates = [planRepo, process.cwd(), planFile ? dirname(planFile) : null].filter(Boolean);
  for (const raw of candidates) {
    const candidate = resolve(String(raw));
    if (!existsSync(candidate)) continue;
    const r = runGit(candidate, ["rev-parse", "--show-toplevel"]);
    if (r.status === 0) return r.stdout.trim();
  }
  throw new Error(`not a valid git repository: ${resolve(String(planRepo || process.cwd()))}`);
}

function tryResolveRepoRoot(planRepo, planFile) {
  try {
    return resolveRepoRoot(planRepo, planFile);
  } catch {
    return null;
  }
}

function stateFilePath(planId, stateDir) {
  return join(stateDir, `${planId}.state.json`);
}

function loadState(planId, stateDir) {
  const fp = stateFilePath(planId, stateDir);
  if (!existsSync(fp)) return { planId, waves: {} };
  return JSON.parse(readFileSync(fp, "utf8"));
}

function loadStateIfValid(plan, stateDir) {
  if (!plan || !PLAN_ID_RE.test(String(plan.planId ?? ""))) return { planId: plan?.planId ?? null, waves: {} };
  return loadState(plan.planId, stateDir);
}

function integratedUnitsByWaveFromState(state) {
  const result = {};
  for (const [id, waveState] of Object.entries(state?.waves ?? {})) {
    if (Array.isArray(waveState?.integratedUnits) && waveState.integratedUnits.length > 0) {
      result[id] = waveState.integratedUnits.map(String);
    }
  }
  return result;
}

function saveState(planId, state, stateDir) {
  state.updatedAt = new Date().toISOString();
  writeAtomic(stateFilePath(planId, stateDir), JSON.stringify(state, null, 2) + "\n");
}

function integratedHistoryWaveIds(plan, opts, stateDir = defaultWavesHome()) {
  if (!plan || !PLAN_ID_RE.test(String(plan.planId ?? ""))) return new Set();
  const state = loadState(plan.planId, stateDir);
  const target = String(opts.wave ?? plan.waves?.[0]?.id ?? "");
  const skip = new Set();
  for (const [id, waveState] of Object.entries(state.waves ?? {})) {
    if (id !== target && waveState?.status === "integrated") skip.add(id);
  }
  return skip;
}

function ensureCliWorktree(repo, branchName, wtPath, baseHead) {
  mkdirSync(dirname(wtPath), { recursive: true });
  if (existsSync(wtPath)) return;
  const branchExists = runGit(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`]).status === 0;
  const args = branchExists
    ? ["worktree", "add", wtPath, branchName]
    : ["worktree", "add", "-b", branchName, wtPath, baseHead];
  const r = runGit(repo, args);
  if (r.status !== 0) {
    throw new Error(`failed to create worktree (${wtPath}): ${(r.stderr || r.stdout).trim()}`);
  }
}

function pickModel(unit, env, deps = {}) {
  return resolveUnitModel({ role: unit.role, hard: unit.hard, model: unit.model }, { env, rolesDir: deps.rolesDir });
}

async function dispatchUnits({ plan, waveId, waveUnits, repo, baseHead, env, opts, deps, wtRoot }) {
  const dispatchFn = deps.cliDispatchFn ?? runCliDispatch;
  const repoName = basename(repo);
  return Promise.all(
    waveUnits.map(async (u) => {
      const branch = `${BRANCH_PREFIX}${plan.planId}-${u.unitId}`;
      const wtPath = join(wtRoot, `${repoName}-${plan.planId}-${u.unitId}`);
      ensureCliWorktree(repo, branch, wtPath, baseHead);
      const model = pickModel(u, env, deps);
      const res = await dispatchFn(
        {
          cwd: wtPath,
          "prompt-file": u.taskFile,
          task: plan.planId,
          unit: `${waveId}/${u.unitId}`,
          model,
          hard: u.hard,
          "timeout-min": opts["timeout-min"] ?? 30,
        },
        { returnResult: true },
      );
      const wtHead = runGit(wtPath, ["rev-parse", "HEAD"]).stdout.trim();
      return {
        unitId: u.unitId,
        ok: Boolean(res.ok),
        backend: "cli",
        model: res.model ?? model,
        sessionId: res.sessionId ?? null,
        worktreePath: wtPath,
        branch,
        headSha: wtHead || null,
        rateLimited: Boolean(res.rateLimited),
        taskFile: u.taskFile,
        writeFiles: u.writeFiles,
        error: res.error ?? null,
      };
    }),
  );
}

export async function dispatchWave(opts, deps = {}) {
  const { plan, planFile, stateDir, outDir } = loadWavePlan(opts, deps);
  const wtRoot = deps.wtRoot ?? defaultWtHome();
  const state = loadStateIfValid(plan, stateDir);

  const validation = validatePlan(plan, {
    lint: deps.lint,
    outDir,
    repoRoot: deps.repoRoot ?? tryResolveRepoRoot(plan.repo, planFile),
    skipWaveIds: integratedHistoryWaveIds(plan, opts, stateDir),
    integratedUnitsByWave: integratedUnitsByWaveFromState(state),
    env: deps.env,
  });
  if (!validation.ok) {
    return { ok: false, stage: "check", problems: validation.problems, warnings: validation.warnings, balance: validation.balance };
  }

  const repo = deps.repoRoot ?? resolveRepoRoot(plan.repo, planFile);
  const waveId = String(opts.wave ?? validation.waves[0].id);
  const waveIndex = validation.waves.findIndex((w) => w.id === waveId);
  if (waveIndex === -1) {
    return { ok: false, stage: "check", problems: [`no wave ${waveId} in the plan`] };
  }
  const wave = validation.waves[waveIndex];
  const dryRun = Boolean(opts["dry-run"]);

  if (!dryRun && !opts.force) {
    const satisfaction = checkDependenciesSatisfied(wave, state.waves ?? {});
    if (!satisfaction.ok) {
      return {
        ok: false,
        stage: "dependency",
        problems: satisfaction.unsatisfied.map((dep) =>
          dep.kind === "unit"
            ? `upstream unit ${dep.waveId}/${dep.unitId} is not integrated yet (current ${dep.status ?? "pending"}); refusing to dispatch ${waveId} early (use --force to override)`
            : `upstream wave ${dep.waveId} is not integrated yet (current ${dep.status ?? "pending"}); refusing to dispatch ${waveId} early (use --force to override)`,
        ),
      };
    }
  }

  const env = deps.env ?? process.env;
  const waveUnits = validation.compiled.filter((c) => c.waveId === waveId);

  const headRes = runGit(repo, ["rev-parse", "HEAD"]);
  if (headRes.status !== 0) throw new Error("cannot read the repository HEAD");
  const baseHead = headRes.stdout.trim();

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      backend: "cli",
      planId: plan.planId,
      waveId,
      baseHead,
      units: waveUnits.map((u) => ({
        unitId: u.unitId,
        role: u.role,
        model: pickModel(u, env, deps),
        writeFiles: u.writeFiles,
        taskFile: u.taskFile,
      })),
    };
  }

  const integratedUnits = Array.isArray(state.waves?.[waveId]?.integratedUnits)
    ? state.waves[waveId].integratedUnits
    : [];
  if (integratedUnits.length > 0) {
    return {
      ok: false,
      stage: "check",
      planId: plan.planId,
      waveId,
      problems: [
        `wave ${waveId} already has early-integrated units (${integratedUnits.join(", ")}); refusing to re-dispatch the whole wave because it would discard the integrated state; handle the remaining units with verify and integrate --units`,
      ],
    };
  }

  const attempt = (state.waves?.[waveId]?.attempts ?? 0) + 1;
  const unitResults = await dispatchUnits({
    plan,
    waveId,
    waveUnits,
    repo,
    baseHead,
    env,
    opts,
    deps,
    wtRoot,
  });

  const allDispatched = unitResults.every((u) => u.ok);
  state.repo = repo;
  state.waves[waveId] = {
    status: allDispatched ? "dispatched" : "dispatch_failed",
    backend: "cli",
    attempts: attempt,
    baseHead,
    dispatchedAt: new Date().toISOString(),
    units: Object.fromEntries(unitResults.map((u) => [u.unitId, u])),
  };
  saveState(plan.planId, state, stateDir);

  return {
    ok: allDispatched,
    backend: "cli",
    planId: plan.planId,
    waveId,
    baseHead,
    units: unitResults,
  };
}

export function listGitWorktrees(repo) {
  const r = runGit(repo, ["worktree", "list", "--porcelain"]);
  if (r.status !== 0) return [];
  const entries = [];
  let cur = null;
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (cur) entries.push(cur);
      cur = { path: line.slice("worktree ".length).trim(), head: null, branch: null };
    } else if (cur && line.startsWith("HEAD ")) {
      cur.head = line.slice("HEAD ".length).trim();
    } else if (cur && line.startsWith("branch refs/heads/")) {
      cur.branch = line.slice("branch refs/heads/".length).trim();
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

function parseCommitOverrides(raw) {
  const map = new Map();
  if (!raw) return map;
  for (const pair of String(raw).split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = pair.indexOf("=");
    if (eq > 0) map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return map;
}

function realpathIfPresent(path) {
  if (!path) return null;
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function locateUnitArtifact({ repo, planId, unit, baseHead, worktrees, stateUnit, verifiedUnit, explicitSha, supersededHeads = [] }) {
  const mainReal = realpathSync(repo);
  const candidateWts = worktrees.filter((wt) => {
    const path = realpathIfPresent(wt.path);
    return path && path !== mainReal;
  });
  const tag = unitCommitTag(planId, unit.unitId);
  const stateReal = realpathIfPresent(stateUnit?.worktreePath);
  const verifiedReal = realpathIfPresent(verifiedUnit?.worktreePath);
  const locateAtHead = (headSha, candidate) => {
    const atHead = candidateWts.filter((wt) => wt.head === headSha);
    const atPath = (path, branch) => path && atHead.find((wt) =>
      realpathIfPresent(wt.path) === path && (!branch || branch === wt.branch));
    const plausible = atHead.filter((wt) => isCleanupBranch(wt.branch));
    const recorded = atPath(stateReal, stateUnit?.branch) ??
      (verifiedUnit?.headSha === headSha ? atPath(verifiedReal, verifiedUnit.branch) : null);
    const tagged = !recorded && plausible.length > 0 && commitRangeHasTag(repo, baseHead, headSha, tag);
    if (tagged && plausible.length > 1) return { headSha, ambiguousPaths: plausible.map((wt) => wt.path) };
    const matched = recorded ?? (tagged ? plausible[0] : null);
    return {
      headSha,
      checkPath: matched?.path ?? candidate?.path ?? (atHead.length === 1 ? atHead[0].path : null),
      worktreePath: matched?.path ?? null,
      branch: matched?.branch ?? null,
    };
  };

  if (explicitSha) {
    const rev = runGit(repo, ["rev-parse", "--verify", `${explicitSha}^{commit}`]);
    if (rev.status !== 0) return null;
    return locateAtHead(rev.stdout.trim());
  }

  const stateWorktree = stateReal && candidateWts.find((wt) => realpathIfPresent(wt.path) === stateReal);
  if (stateWorktree?.head && stateWorktree.head !== baseHead && !supersededHeads.includes(stateWorktree.head)) {
    return locateAtHead(stateWorktree.head, stateWorktree);
  }

  const tagged = candidateWts.filter((wt) => {
    if (!wt.head || wt.head === baseHead) return false;
    return commitRangeHasTag(repo, baseHead, wt.head, tag);
  });
  const unsuperseded = tagged.filter((wt) => !supersededHeads.includes(wt.head));
  const latestSuperseded = supersededHeads.at(-1) ?? null;
  const pick =
    unsuperseded.find(
      (wt) => latestSuperseded && runGit(repo, ["merge-base", "--is-ancestor", latestSuperseded, wt.head]).status === 0,
    ) ??
    unsuperseded[0] ??
    null;
  if (pick) return locateAtHead(pick.head, pick);

  const scopeMatches = [];
  for (const wt of candidateWts) {
    if (!wt.head || wt.head === baseHead || supersededHeads.includes(wt.head)) continue;
    const diff = runGit(repo, ["diff", "--name-only", `${baseHead}..${wt.head}`]);
    const files = diff.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    if (files.length > 0 && files.every((f) => isWithinWriteScope(f, unit.writeFiles))) {
      scopeMatches.push(wt);
    }
  }
  if (scopeMatches.length === 1) {
    return locateAtHead(scopeMatches[0].head, scopeMatches[0]);
  }

  return null;
}

function runShellCheck(command, cwd, timeoutMs = 10 * 60_000) {
  const r = spawnSync("/bin/sh", ["-c", command], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
  });
  const combined = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
  return {
    exitCode: r.status ?? -1,
    timedOut: r.error?.code === "ETIMEDOUT",
    outputTail: combined.slice(-800),
  };
}

function syncIgnoredArtifacts(worktreePath, repo, relPaths) {
  if (!worktreePath || !relPaths.length) return [];
  const synced = [];
  for (const rel of relPaths) {
    const src = join(worktreePath, rel);
    const dest = join(repo, rel);
    if (!existsSync(src)) continue;
    if (isAbsolute(relative(repo, dest)) || relative(repo, dest).startsWith("..")) continue;
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest, { recursive: true, force: true });
    synced.push(rel);
  }
  return synced;
}

function isCleanupBranch(branch) {
  return Boolean(branch) && branch.startsWith(BRANCH_PREFIX);
}

function commitRangeHasTag(repo, baseHead, headSha, tag) {
  const log = runGit(repo, ["log", "--format=%B", `${baseHead}..${headSha}`]);
  return log.status === 0 && log.stdout.includes(tag);
}

function verificationTaskFiles(verification) {
  const files = [
    ...(Array.isArray(verification?.taskFiles) ? verification.taskFiles : []),
    verification?.taskFile,
  ].filter(Boolean);
  return [...new Set(files)];
}

function supersededBranchTip(repo, branch) {
  const r = runGit(repo, ["rev-parse", "--verify", `refs/heads/${branch}`]);
  return r.status === 0 ? r.stdout.trim() : null;
}

function collectSupersededTargets(repo, baseHead, planId, waveState) {
  const superseded = waveState.rework?.superseded ?? {};
  const targets = new Map();
  const add = (unitId, headSha, worktreePath, branch) => {
    const key = JSON.stringify([unitId, worktreePath ?? null, branch ?? null]);
    const target =
      targets.get(key) ?? { unitId: unitId ?? null, headShas: [], worktreePath: worktreePath ?? null, branch: branch ?? null };
    if (headSha && !target.headShas.includes(headSha)) target.headShas.push(headSha);
    targets.set(key, target);
  };
  for (const [unitId, entries] of Object.entries(superseded)) {
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!entry?.headSha) continue;
      if (!entry.worktreePath && !entry.branch) continue;
      add(unitId, entry.headSha, entry.worktreePath, entry.branch);
    }
  }

  const headsByUnit = waveState.rework?.supersededHeads ?? {};
  const coveredHeads = new Set([...targets.values()].flatMap((target) => target.headShas.map((head) => `${target.unitId}:${head}`)));
  const mainReal = realpathSync(repo);
  const onDisk = listGitWorktrees(repo).filter((wt) => {
    const path = realpathIfPresent(wt.path);
    return wt.head && path && path !== mainReal;
  });
  for (const [unitId, heads] of Object.entries(headsByUnit)) {
    for (const headSha of Array.isArray(heads) ? heads : []) {
      const key = `${unitId}:${headSha}`;
      if (!headSha || coveredHeads.has(key)) continue;
      const atHead = onDisk.filter((wt) => wt.head === headSha);
      const tag = unitCommitTag(planId, unitId);
      const plausible = atHead.filter((wt) => isCleanupBranch(wt.branch));
      const owned = plausible.length === 1 && commitRangeHasTag(repo, baseHead, headSha, tag) ? plausible[0] : null;
      if (owned) {
        add(unitId, headSha, owned.path, owned.branch);
      } else {
        for (const candidate of atHead) {
          targets.set(`unconfirmed:${key}:${candidate.path}`, {
            unitId,
            headShas: [headSha],
            worktreePath: candidate.path,
            branch: candidate.branch,
            unconfirmed: true,
          });
        }
      }
      coveredHeads.add(key);
    }
  }
  return [...targets.values()];
}

function artifactMatches(repo, worktreePath, path, syncedArtifacts) {
  if (path.endsWith("/") || !isWithinWriteScope(path, syncedArtifacts)) return false;
  try {
    if (![repo, worktreePath].every((root) => lstatSync(join(root, path)).isFile())) return false;
  } catch {
    return false;
  }
  const source = runGit(worktreePath, ["hash-object", "--no-filters", "--", path]);
  const copied = runGit(repo, ["hash-object", "--no-filters", "--", path]);
  return source.status === 0 && copied.status === 0 && source.stdout === copied.stdout;
}

function worktreeCleanupError(repo, worktreePath, syncedArtifacts) {
  const ignored = runGit(worktreePath, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard"]);
  if (ignored.status !== 0) {
    return `cannot inspect git-ignored files: ${(ignored.stderr || ignored.error?.message || ignored.stdout).trim()}`;
  }
  const unsynced = ignored.stdout.split("\0").filter((path) =>
    path && !artifactMatches(repo, worktreePath, path, syncedArtifacts));
  return unsynced.length ? `git-ignored files or nested worktrees are not synced; kept: ${unsynced.slice(0, 5).join(", ")}` : null;
}

function removeCleanupBranch(repo, target, keepBranch) {
  const branch = target.branch;
  if (keepBranch || !isCleanupBranch(branch)) return null;
  const tip = supersededBranchTip(repo, branch);
  if (!tip || !target.headShas.includes(tip)) return null;
  let r = runGit(repo, ["branch", "-d", branch]);
  if (r.status !== 0 && target.kind !== "unit") r = runGit(repo, ["branch", "-D", branch]);
  if (r.status !== 0) return { target: "branch", branch, error: (r.stderr || r.error?.message || r.stdout).trim() };
  return { target: "branch", branch, removed: true };
}

function cleanupWorktreeTargets(repo, targets, unitReports) {
  const keptPaths = new Set(unitReports.map((r) => realpathIfPresent(r.worktreePath)).filter(Boolean));
  const keptBranches = new Set(unitReports.map((r) => r.branch).filter(Boolean));
  const mainReal = realpathSync(repo);
  const cleaned = [];
  const pending = [];
  for (const { failures: priorFailures, ...target } of targets) {
    const path = target.worktreePath;
    const real = realpathIfPresent(path);
    const isFinal = target.kind === "unit";
    if (real && (real === mainReal || (!isFinal && keptPaths.has(real)))) continue;
    const registered = real && listGitWorktrees(repo).find((wt) => realpathIfPresent(wt.path) === real);
    const unconfirmed = target.unconfirmed || (target.kind === undefined &&
      priorFailures?.some((failure) => failure.error?.startsWith("cannot confirm ownership")));
    const fail = (error, overrides = {}) => pending.push({ ...target, ...overrides, failures: [{ target: "worktree", path, error }] });
    if (unconfirmed) {
      if (real) fail("cannot confirm ownership; kept", { unconfirmed: true });
      continue;
    }
    if (real && !registered) {
      fail("path exists but is not registered as this repository's worktree; kept");
      continue;
    }
    if (registered && (!target.headShas.includes(registered.head) || registered.branch !== target.branch)) continue;
    if (registered) {
      const blocked = worktreeCleanupError(repo, registered.path, target.syncedArtifacts ?? []);
      if (blocked) {
        fail(blocked);
        continue;
      }
      const removal = runGit(repo, ["worktree", "remove", registered.path]);
      if (removal.status !== 0) {
        fail((removal.stderr || removal.error?.message || removal.stdout).trim());
        continue;
      }
    }
    const branch = removeCleanupBranch(repo, target, !isFinal && keptBranches.has(target.branch));
    if (branch?.error) pending.push({ ...target, failures: [branch] });
    else if (!isFinal && (registered || branch?.removed)) cleaned.push(target);
  }
  return { cleaned, pending };
}

function cleanupIntegratedWave({ repo, baseHead, planId, waveState, reports, syncedArtifacts }) {
  const targets = collectSupersededTargets(repo, baseHead, planId, waveState);
  if (Array.isArray(waveState.cleanupPending)) targets.push(...waveState.cleanupPending);
  for (const report of reports) {
    if (!report.worktreePath) continue;
    targets.push({
      kind: "unit",
      unitId: report.unitId,
      worktreePath: report.worktreePath,
      branch: report.branch,
      headShas: [report.headSha ?? baseHead],
      syncedArtifacts: syncedArtifacts[report.unitId] ?? [],
    });
  }
  const cleanup = cleanupWorktreeTargets(repo, targets, reports);
  runGit(repo, ["worktree", "prune"]);
  for (const file of new Set([...reports.map((report) => report.taskFile), ...verificationTaskFiles(waveState.verification)])) {
    if (file && existsSync(file)) rmSync(file, { force: true });
  }
  return cleanup;
}

export function integrateWave(opts, deps = {}) {
  const { plan, planFile, stateDir, outDir } = loadWavePlan(opts, deps);
  const state = loadStateIfValid(plan, stateDir);

  const validation = validatePlan(plan, {
    lint: deps.lint,
    repoRoot: deps.repoRoot ?? tryResolveRepoRoot(plan.repo, planFile),
    skipWaveIds: integratedHistoryWaveIds(plan, opts, stateDir),
    integratedUnitsByWave: integratedUnitsByWaveFromState(state),
    env: deps.env,
  });
  if (!validation.ok) {
    return { ok: false, stage: "check", problems: validation.problems, warnings: validation.warnings, balance: validation.balance };
  }

  const repo = deps.repoRoot ?? resolveRepoRoot(plan.repo, planFile);
  const waveId = String(opts.wave ?? validation.waves[0].id);
  const wave = validation.waves.find((w) => w.id === waveId);
  if (!wave) return { ok: false, stage: "check", problems: [`no wave ${waveId} in the plan`] };

  const waveState = state.waves?.[waveId] ?? {};
  const baseHead = String(opts.base ?? waveState.baseHead ?? runGit(repo, ["rev-parse", "HEAD"]).stdout.trim());

  if (waveState.status === "cleanup_pending") {
    const paused = {
      ok: false,
      stage: "cleanup_pending",
      planId: plan.planId,
      waveId,
      mergedHead: waveState.mergedHead ?? null,
      integratedUnits: waveState.integratedUnits ?? [],
      cleanedSuperseded: [],
      cleanupPending: waveState.cleanupPending ?? [],
      verifySkipped: waveState.verifySkipped ?? false,
      units: waveState.reports ?? [],
    };
    if (opts["no-cleanup"] || deps.preflightOnly) return paused;
    const reports = Array.isArray(waveState.reports) ? waveState.reports : [];
    const resumed = cleanupWorktreeTargets(repo, paused.cleanupPending, reports);
    const remainingWorktrees = listGitWorktrees(repo).map((w) => w.path);
    if (resumed.pending.length === 0) {
      state.waves[waveId] = { ...waveState, status: "integrated", cleanupPending: [], integratedAt: new Date().toISOString() };
      saveState(plan.planId, state, stateDir);
      return {
        ok: true,
        stage: "integrated",
        planId: plan.planId,
        waveId,
        mergedHead: waveState.mergedHead ?? null,
        integratedUnits: waveState.integratedUnits ?? [],
        syncedArtifacts: waveState.syncedArtifacts ?? {},
        postCheck: waveState.postCheck ?? null,
        remainingWorktrees,
        cleanedSuperseded: resumed.cleaned,
        cleanupPending: [],
        verifySkipped: waveState.verifySkipped ?? false,
        resumedCleanup: true,
        units: reports,
      };
    }
    state.waves[waveId] = { ...waveState, cleanupPending: resumed.pending };
    saveState(plan.planId, state, stateDir);
    return { ...paused, remainingWorktrees, cleanedSuperseded: resumed.cleaned, cleanupPending: resumed.pending, resumedCleanup: true };
  }

  if (!deps.preflightOnly && waveState.status === "integrated") {
    if (!opts["no-cleanup"] && waveState.cleanupSkipped) {
      const reports = Array.isArray(waveState.reports) ? waveState.reports : [];
      const syncedArtifacts = waveState.syncedArtifacts ?? {};
      const cleanup = cleanupIntegratedWave({
        repo,
        baseHead,
        planId: plan.planId,
        waveState,
        reports,
        syncedArtifacts,
      });
      const remainingWorktrees = listGitWorktrees(repo).map((w) => w.path);
      const nextStatus = cleanup.pending.length === 0 ? "integrated" : "cleanup_pending";
      state.waves[waveId] = {
        ...waveState,
        status: nextStatus,
        cleanupSkipped: false,
        cleanupPending: cleanup.pending,
      };
      saveState(plan.planId, state, stateDir);
      return {
        ok: cleanup.pending.length === 0,
        stage: nextStatus,
        planId: plan.planId,
        waveId,
        mergedHead: waveState.mergedHead ?? null,
        integratedUnits: waveState.integratedUnits ?? [],
        syncedArtifacts,
        postCheck: waveState.postCheck ?? null,
        remainingWorktrees,
        cleanedSuperseded: cleanup.cleaned,
        cleanupPending: cleanup.pending,
        verifySkipped: waveState.verifySkipped ?? false,
        resumedCleanup: true,
        units: reports,
      };
    }
    return {
      ok: false,
      stage: "check",
      planId: plan.planId,
      waveId,
      problems: [`wave ${waveId} is already integrated; integrate cannot run twice`],
    };
  }

  const overrides = parseCommitOverrides(opts.commits);
  const worktrees = listGitWorktrees(repo);
  const waveUnits = validation.compiled.filter((c) => c.waveId === waveId);
  const timeoutMs = Number(opts["timeout-min"] ?? 10) * 60_000;

  const selection = selectPendingUnits(
    waveUnits.map((u) => ({ unitId: u.unitId })),
    opts.units === true ? "" : opts.units,
    { waveId, integratedUnits: waveState.integratedUnits ?? [] },
  );
  if (!selection.ok) {
    return { ok: false, stage: "check", planId: plan.planId, waveId, problems: selection.problems };
  }
  if (!deps.preflightOnly && selection.pending.length === 0 && selection.skipped.length > 0 && waveState.status !== "postcheck_failed") {
    return {
      ok: false,
      stage: "check",
      planId: plan.planId,
      waveId,
      problems: [`all selected units (${selection.skipped.join(", ")}) are already integrated; nothing left to merge`],
    };
  }
  const pendingIds = new Set(selection.pending);
  const selectedUnits = waveUnits.filter((u) => pendingIds.has(u.unitId));

  const unitReports = [];
  const mergeQueue = [];

  for (const u of selectedUnits) {
    const stateUnit = waveState.units?.[u.unitId] ?? null;
    const taskFile = stateUnit?.taskFile ?? join(outDir, `${waveId}-${u.unitId}.task.md`);

    if (u.allowEmptyDiff) {
      const checkCwd = stateUnit?.worktreePath && existsSync(stateUnit.worktreePath) ? stateUnit.worktreePath : repo;
      const rubricResults = [];
      let allRubricsPass = true;
      for (let i = 0; i < u.rubrics.length; i++) {
        const r = u.rubrics[i];
        if (r.check === "human") continue;
        const expected = Number.isInteger(r.expect) ? r.expect : 0;
        const execRes = runShellCheck(r.run, checkCwd, timeoutMs);
        const pass = !execRes.timedOut && execRes.exitCode === expected;
        if (!pass) allRubricsPass = false;
        rubricResults.push({ id: `T${i + 1}`, label: r.label, ok: pass, ...execRes });
      }
      unitReports.push({
        unitId: u.unitId,
        ok: allRubricsPass,
        stage: allRubricsPass ? "verified" : "rubric_failed",
        headSha: null,
        worktreePath: stateUnit?.worktreePath ?? null,
        branch: stateUnit?.branch ?? null,
        taskFile,
        changedFiles: [],
        rubrics: rubricResults,
      });
      continue;
    }

    const located = locateUnitArtifact({
      repo,
      planId: plan.planId,
      unit: u,
      baseHead,
      worktrees,
      stateUnit,
      verifiedUnit: waveState.verification?.units?.[u.unitId],
      explicitSha: overrides.get(u.unitId),
      supersededHeads: waveState.rework?.supersededHeads?.[u.unitId] ?? [],
    });

    if (!located) {
      unitReports.push({
        unitId: u.unitId,
        ok: false,
        stage: "locate_failed",
        error: `no completed commit found for unit ${u.unitId} (base ${baseHead.slice(0, 8)})`,
      });
      continue;
    }

    if (located.ambiguousPaths) {
      unitReports.push({
        unitId: u.unitId,
        ok: false,
        stage: "ambiguous_worktree",
        headSha: located.headSha,
        worktreePaths: located.ambiguousPaths,
        error: `the commit for unit ${u.unitId} is linked to several worktrees; ownership is unclear, all kept`,
      });
      continue;
    }

    if (located.checkPath) {
      const dirty = runGit(located.checkPath, ["status", "--porcelain", "--untracked-files=normal"]);
      if (dirty.status !== 0 || dirty.stdout.trim()) {
        unitReports.push({
          unitId: u.unitId,
          ok: false,
          stage: dirty.status === 0 ? "dirty_worktree" : "worktree_check_failed",
          worktreePath: located.checkPath,
          headSha: located.headSha,
          error: dirty.status === 0
            ? `worktree has uncommitted files:\n${dirty.stdout.trim()}`
            : `cannot inspect worktree: ${(dirty.stderr || dirty.error?.message || "").trim()}`,
        });
        continue;
      }
    }

    const diffRes = runGit(repo, ["diff", "--name-only", `${baseHead}..${located.headSha}`]);
    const changedFiles = diffRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    const outOfScope = changedFiles.filter((f) => !isWithinWriteScope(f, u.writeFiles));

    if (changedFiles.length === 0 || outOfScope.length > 0) {
      unitReports.push({
        unitId: u.unitId,
        ok: false,
        stage: "scope_violation",
        worktreePath: located.worktreePath,
        headSha: located.headSha,
        changedFiles,
        outOfScope,
        error: changedFiles.length === 0 ? "the commit changed no files" : `modified files outside this unit's declaration: ${outOfScope.join(", ")}`,
      });
      continue;
    }

    if (!u.allowComments) {
      const commentAudit = checkDiffNoComments(repo, baseHead, located.headSha, changedFiles);
      if (!commentAudit.ok) {
        unitReports.push({
          unitId: u.unitId,
          ok: false,
          stage: "comments_violation",
          worktreePath: located.worktreePath,
          headSha: located.headSha,
          changedFiles,
          violations: commentAudit.violations,
          error: `added lines contain comments: ${commentAudit.violations.map((v) => `${v.file}:${v.line}`).join(", ")}`,
        });
        continue;
      }
    }

    const checkCwd = located.checkPath ?? repo;
    const rubricResults = [];
    let allRubricsPass = true;
    for (let i = 0; i < u.rubrics.length; i++) {
      const r = u.rubrics[i];
      if (r.check === "human") continue;
      const expected = Number.isInteger(r.expect) ? r.expect : 0;
      const execRes = runShellCheck(r.run, checkCwd, timeoutMs);
      const pass = !execRes.timedOut && execRes.exitCode === expected;
      if (!pass) allRubricsPass = false;
      rubricResults.push({ id: `T${i + 1}`, label: r.label, ok: pass, ...execRes });
    }

    const report = {
      unitId: u.unitId,
      ok: allRubricsPass,
      stage: allRubricsPass ? "verified" : "rubric_failed",
      headSha: located.headSha,
      worktreePath: located.worktreePath,
      branch: located.branch,
      taskFile,
      syncArtifacts: u.syncArtifacts,
      changedFiles,
      rubrics: rubricResults,
    };
    unitReports.push(report);
    if (allRubricsPass) mergeQueue.push(report);
  }

  const priorReports = Array.isArray(waveState.reports) ? waveState.reports : [];
  const mergedReports = [
    ...priorReports.filter((report) => !unitReports.some((next) => next.unitId === report.unitId)),
    ...unitReports,
  ];

  if (unitReports.some((r) => !r.ok)) {
    state.waves[waveId] = {
      ...waveState,
      status: "rework_needed",
      baseHead,
      lastVerifyAt: new Date().toISOString(),
      reports: mergedReports,
    };
    saveState(plan.planId, state, stateDir);
    return { ok: false, stage: "verify", planId: plan.planId, waveId, units: unitReports };
  }

  if (deps.preflightOnly) {
    return { ok: true, stage: "preflight_passed", planId: plan.planId, waveId, baseHead, units: unitReports };
  }

  const verifySkipped = Boolean(opts["skip-verify"]);
  const verification = waveState.verification ?? null;
  const codeUnitReports = unitReports.filter((r) => r.headSha);
  if (!verifySkipped && codeUnitReports.length > 0) {
    if (!verification) {
      return { ok: false, stage: "verify_required", planId: plan.planId, waveId, verification, units: unitReports };
    }
    const hasPerUnitTracking =
      Boolean(verification.acceptedUnits && typeof verification.acceptedUnits === "object") ||
      Array.isArray(verification.batch);
    if (hasPerUnitTracking) {
      const acceptedMap = verification.acceptedUnits ?? {};
      const staleUnits = codeUnitReports
        .filter((r) => acceptedMap[r.unitId] !== r.headSha)
        .map((r) => r.unitId);
      if (staleUnits.length) {
        if (verification.status !== "accepted" && staleUnits.length === codeUnitReports.length) {
          return { ok: false, stage: "verify_required", planId: plan.planId, waveId, verification, units: unitReports };
        }
        return { ok: false, stage: "verify_stale", planId: plan.planId, waveId, staleUnits, units: unitReports };
      }
    } else {
      if (verification.status !== "accepted") {
        return { ok: false, stage: "verify_required", planId: plan.planId, waveId, verification, units: unitReports };
      }
      const staleUnits = codeUnitReports
        .filter((r) => verification.units?.[r.unitId]?.headSha !== r.headSha)
        .map((r) => r.unitId);
      if (staleUnits.length) {
        return { ok: false, stage: "verify_stale", planId: plan.planId, waveId, staleUnits, units: unitReports };
      }
    }
  }

  const syncedArtifacts = { ...(waveState.syncedArtifacts ?? {}) };
  for (const item of mergeQueue) {
    if (item.syncArtifacts?.length) {
      syncedArtifacts[item.unitId] = syncIgnoredArtifacts(item.worktreePath, repo, item.syncArtifacts);
    }
    const mergeRes = runGit(repo, ["merge", "--no-edit", item.headSha]);
    if (mergeRes.status !== 0) {
      runGit(repo, ["merge", "--abort"]);
      return {
        ok: false,
        stage: "merge_conflict",
        planId: plan.planId,
        waveId,
        failedUnit: item.unitId,
        error: (mergeRes.stderr || mergeRes.stdout).trim(),
        units: unitReports,
      };
    }
  }

  const plannedUnitIds = waveUnits.map((u) => u.unitId);
  const newlyIntegrated = [
    ...mergeQueue.map((item) => item.unitId),
    ...unitReports.filter((report) => report.ok && !report.headSha).map((report) => report.unitId),
  ];
  const partial = mergePartialIntegrationState(waveState, plannedUnitIds, newlyIntegrated);
  const mergedHead = runGit(repo, ["rev-parse", "HEAD"]).stdout.trim();

  if (!partial.allIntegrated) {
    const mergedIds = new Set(newlyIntegrated);
    let cleanedSuperseded = [];
    let cleanupPending = [];
    if (!opts["no-cleanup"]) {
      const targets = Array.isArray(waveState.cleanupPending) ? [...waveState.cleanupPending] : [];
      for (const report of unitReports) {
        if (!report.worktreePath || !mergedIds.has(report.unitId)) continue;
        targets.push({
          kind: "unit",
          unitId: report.unitId,
          worktreePath: report.worktreePath,
          branch: report.branch,
          headShas: [report.headSha ?? baseHead],
          syncedArtifacts: syncedArtifacts[report.unitId] ?? [],
        });
      }
      const cleanup = cleanupWorktreeTargets(repo, targets, mergedReports);
      cleanedSuperseded = cleanup.cleaned;
      cleanupPending = cleanup.pending;
      runGit(repo, ["worktree", "prune"]);
      for (const file of new Set(unitReports.filter((r) => mergedIds.has(r.unitId)).map((r) => r.taskFile))) {
        if (existsSync(file)) rmSync(file, { force: true });
      }
    }
    state.waves[waveId] = {
      ...waveState,
      status: "partial_integrated",
      baseHead,
      mergedHead,
      integratedUnits: partial.integratedUnits,
      syncedArtifacts,
      reports: mergedReports,
      cleanupPending,
      lastIntegratedAt: new Date().toISOString(),
    };
    saveState(plan.planId, state, stateDir);
    return {
      ok: true,
      stage: "partial_integrated",
      planId: plan.planId,
      waveId,
      mergedHead,
      integratedUnits: partial.integratedUnits,
      remainingUnits: partial.remaining,
      syncedArtifacts,
      postCheck: null,
      remainingWorktrees: listGitWorktrees(repo).map((w) => w.path),
      cleanedSuperseded,
      cleanupPending,
      verifySkipped,
      units: unitReports,
    };
  }

  let postCheckResult = null;
  if (wave.postCheck) {
    const pc = runShellCheck(String(wave.postCheck), repo, timeoutMs);
    postCheckResult = { command: wave.postCheck, ok: !pc.timedOut && pc.exitCode === 0, ...pc };
    if (!postCheckResult.ok) {
      state.waves[waveId] = {
        ...waveState,
        status: "postcheck_failed",
        baseHead,
        mergedHead,
        integratedUnits: partial.integratedUnits,
        syncedArtifacts,
        postCheck: postCheckResult,
        reports: mergedReports,
      };
      saveState(plan.planId, state, stateDir);
      return {
        ok: false,
        stage: "postcheck",
        planId: plan.planId,
        waveId,
        postCheck: postCheckResult,
        integratedUnits: partial.integratedUnits,
        units: unitReports,
      };
    }
  }

  let cleanedSuperseded = [];
  let cleanupPending = [];
  if (!opts["no-cleanup"]) {
    const cleanup = cleanupIntegratedWave({
      repo,
      baseHead,
      planId: plan.planId,
      waveState,
      reports: mergedReports,
      syncedArtifacts,
    });
    cleanedSuperseded = cleanup.cleaned;
    cleanupPending = cleanup.pending;
  }

  const finalState = mergePartialIntegrationState(waveState, plannedUnitIds, newlyIntegrated, { cleanupPending });
  const remainingWorktrees = listGitWorktrees(repo).map((w) => w.path);
  state.waves[waveId] = {
    ...waveState,
    status: finalState.status,
    cleanupSkipped: Boolean(opts["no-cleanup"]),
    baseHead,
    mergedHead,
    integratedUnits: finalState.integratedUnits,
    integratedAt: new Date().toISOString(),
    syncedArtifacts,
    postCheck: postCheckResult,
    reports: mergedReports,
    cleanupPending,
    verifySkipped,
  };
  saveState(plan.planId, state, stateDir);

  return {
    ok: cleanupPending.length === 0,
    stage: finalState.status,
    planId: plan.planId,
    waveId,
    mergedHead,
    integratedUnits: finalState.integratedUnits,
    remainingUnits: finalState.remaining,
    syncedArtifacts,
    postCheck: postCheckResult,
    remainingWorktrees,
    cleanedSuperseded,
    cleanupPending,
    verifySkipped,
    units: unitReports,
  };
}

function loadWavePlan(opts, deps) {
  const planFile = resolve(String(opts.plan ?? ""));
  if (!opts.plan || !existsSync(planFile)) throw new Error("--plan must point to an existing wave-plan.json");
  const plan = JSON.parse(readFileSync(planFile, "utf8"));
  const stateDir = deps.stateDir ?? defaultWavesHome();
  return {
    plan,
    planFile,
    stateDir,
    outDir: opts["out-dir"] ? resolve(String(opts["out-dir"])) : join(stateDir, plan.planId || "invalid"),
  };
}

const VERIFY_OUTCOMES = {
  accepted: ["verified", true],
  pending: ["verifying", true],
  rejected: ["rework_required", false],
  invalid: ["verdict_invalid", false],
  failed: ["verify_dispatch", false],
};

function verificationOutcome(planId, waveId, verification, extra = {}) {
  const [stage, ok] = VERIFY_OUTCOMES[verification.status] ?? ["verify_required", false];
  return { ok, stage, planId, waveId, ...extra, verification };
}

function revokeAcceptedUnits(priorAccepted, batch) {
  const next = { ...(priorAccepted ?? {}) };
  for (const unitId of Array.isArray(batch) ? batch : []) {
    delete next[unitId];
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function acceptedUnitsFor(priorAccepted, batch, units) {
  const ids = Array.isArray(batch) ? batch : Object.keys(units ?? {});
  return {
    ...(priorAccepted ?? {}),
    ...Object.fromEntries(
      ids.filter((unitId) => units?.[unitId]?.headSha).map((unitId) => [unitId, units[unitId].headSha]),
    ),
  };
}

function readVerdictText(opts) {
  if (opts["verdict-file"] !== undefined) {
    const file = resolve(String(opts["verdict-file"]));
    if (!existsSync(file)) throw new Error("--verdict-file must point to an existing review receipt");
    return readFileSync(file, "utf8");
  }
  if (opts.verdict === true) throw new Error("--verdict needs the review receipt text; for multi-line receipts use --verdict-file <path>");
  return opts.verdict === undefined ? null : String(opts.verdict);
}

export async function verifyWave(opts, deps = {}) {
  const { plan, planFile, stateDir, outDir } = loadWavePlan(opts, deps);
  const lint = deps.lint;
  const state = loadStateIfValid(plan, stateDir);
  const validation = validatePlan(plan, {
    lint,
    repoRoot: deps.repoRoot ?? tryResolveRepoRoot(plan.repo, planFile),
    skipWaveIds: integratedHistoryWaveIds(plan, opts, stateDir),
    integratedUnitsByWave: integratedUnitsByWaveFromState(state),
    env: deps.env,
  });
  if (!validation.ok) {
    return { ok: false, stage: "check", problems: validation.problems, warnings: validation.warnings, balance: validation.balance };
  }
  const repo = deps.repoRoot ?? resolveRepoRoot(plan.repo, planFile);
  const waveId = String(opts.wave ?? validation.waves[0].id);
  const waveIndex = validation.waves.findIndex((w) => w.id === waveId);
  if (waveIndex === -1) {
    return { ok: false, stage: "check", problems: [`no wave ${waveId} in the plan`] };
  }
  const wave = validation.waves[waveIndex];
  const waveState = state.waves?.[waveId] ?? {};

  const verdictText = readVerdictText(opts);
  if (verdictText !== null) {
    const merged = waveState.status === "integrated" || waveState.status === "cleanup_pending";
    if (merged || !waveState.verification) {
      return {
        ok: false,
        stage: "check",
        planId: plan.planId,
        waveId,
        problems: [
          merged
            ? `wave ${waveId} is already merged; no further review verdict is recorded`
            : `wave ${waveId} has no dispatched review; run verify to dispatch one first`,
        ],
      };
    }
    const overrides = parseCommitOverrides(opts.commits);
    const units = { ...(waveState.verification.units ?? {}) };
    for (const [unitId, rawSha] of overrides) {
      if (!(wave.units ?? []).some((unit) => String(unit?.id) === unitId)) {
        return {
          ok: false,
          stage: "check",
          planId: plan.planId,
          waveId,
          problems: [`--commits references a unit missing from wave ${waveId}: ${unitId}`],
        };
      }
      const rev = runGit(repo, ["rev-parse", "--verify", `${rawSha}^{commit}`]);
      if (rev.status !== 0) {
        return {
          ok: false,
          stage: "check",
          planId: plan.planId,
          waveId,
          problems: [`--commits entry for ${unitId} cannot be resolved: ${rawSha}`],
        };
      }
      units[unitId] = { ...(units[unitId] ?? {}), headSha: rev.stdout.trim() };
    }
    const verdict = parseVerdict(verdictText);
    const evidenceAudit = auditVerdictEvidence(verdict);
    const prior = waveState.verification;
    const acceptedUnits =
      verdict.verdict === "accepted"
        ? acceptedUnitsFor(prior.acceptedUnits, prior.batch, units)
        : revokeAcceptedUnits(prior.acceptedUnits, prior.batch);
    const verification = {
      ...prior,
      units,
      status: verdict.verdict,
      verdict,
      evidenceAudit,
      recordedAt: new Date().toISOString(),
    };
    if (acceptedUnits) verification.acceptedUnits = acceptedUnits;
    else delete verification.acceptedUnits;
    state.waves[waveId] = { ...waveState, verification };
    saveState(plan.planId, state, stateDir);
    return verificationOutcome(plan.planId, waveId, verification);
  }

  if (waveState.status === "integrated" || waveState.status === "cleanup_pending") {
    return { ok: false, stage: "check", planId: plan.planId, waveId, problems: [`wave ${waveId} is already merged; no review needed`] };
  }

  const env = deps.env ?? process.env;
  const preflight = integrateWave(opts, { ...deps, preflightOnly: true });
  if (!preflight.ok) return preflight;
  const codeReports = preflight.units.filter((r) => r.headSha);
  if (!codeReports.length) return { ...preflight, stage: "no_code_changes" };

  const roleCard = loadRoleCard("verifier", { rolesDir: deps.rolesDir });
  const model = resolveUnitModel({ role: "verifier" }, { env, rolesDir: deps.rolesDir });
  const baseHead = preflight.baseHead;
  const attempt = (waveState.verification?.attempt ?? 0) + 1;
  const text = compileVerifyOrder({
    plan,
    wave,
    baseHead,
    unitReports: codeReports,
    diffDigest: collectWaveDiffDigest(repo, baseHead, codeReports),
    roleCard,
  });
  const orderCheck = checkOrder(text, lint ? { lint } : undefined);
  if (!orderCheck.ok) {
    return {
      ok: false,
      stage: "check",
      planId: plan.planId,
      waveId,
      problems: orderCheck.problems.map((p) => `review order failed the order check: ${p}`),
    };
  }
  const taskFile = join(outDir, `${waveId}-verify.task.md`);
  writeAtomic(taskFile, text);
  const batchUnits = Object.fromEntries(
    codeReports.map((r) => [r.unitId, { headSha: r.headSha, worktreePath: r.worktreePath ?? null, branch: r.branch ?? null }]),
  );
  const priorVerification = waveState.verification ?? {};
  const batchIds = codeReports.map((r) => r.unitId);
  const remainingAccepted = revokeAcceptedUnits(priorVerification.acceptedUnits, batchIds);
  const verification = {
    status: "pending",
    attempt,
    baseHead,
    taskFile,
    taskFiles: [...new Set([...verificationTaskFiles(waveState.verification), taskFile])],
    model,
    at: new Date().toISOString(),
    units: { ...(priorVerification.units ?? {}), ...batchUnits },
    batch: batchIds,
    ...(remainingAccepted ? { acceptedUnits: remainingAccepted } : {}),
  };

  if (opts.prepare) {
    verification.backend = "external";
    state.repo = repo;
    state.waves[waveId] = { ...waveState, verification };
    saveState(plan.planId, state, stateDir);
    return {
      ok: true,
      stage: "manual_dispatch_required",
      planId: plan.planId,
      waveId,
      backend: "external",
      baseHead,
      taskFile,
      verification,
      units: preflight.units,
    };
  }

  const res = await (deps.cliDispatchFn ?? runCliDispatch)(
    {
      cwd: codeReports.find((r) => r.worktreePath && existsSync(r.worktreePath))?.worktreePath ?? repo,
      "prompt-file": taskFile,
      task: plan.planId,
      unit: `${waveId}/verify`,
      model,
      hard: true,
      "timeout-min": opts["timeout-min"] ?? 30,
    },
    { returnResult: true },
  );
  const verdict = res.ok ? parseVerdict(res.response) : null;
  const nextAccepted =
    verdict?.verdict === "accepted"
      ? acceptedUnitsFor(verification.acceptedUnits, verification.batch, verification.units)
      : revokeAcceptedUnits(verification.acceptedUnits, verification.batch);
  Object.assign(verification, {
    backend: "cli",
    model: res.model ?? model,
    sessionId: res.sessionId ?? null,
    status: res.ok ? verdict.verdict : "failed",
    verdict,
    ...(verdict ? { evidenceAudit: auditVerdictEvidence(verdict) } : {}),
    error: res.ok ? null : res.error ?? null,
  });
  if (nextAccepted) verification.acceptedUnits = nextAccepted;
  else delete verification.acceptedUnits;

  state.repo = repo;
  state.waves[waveId] = { ...waveState, verification };
  saveState(plan.planId, state, stateDir);
  return verificationOutcome(plan.planId, waveId, verification, { backend: "cli", baseHead, units: preflight.units });
}

function compileReworkUnit(plan, wave, unit, reworkBase, outDir) {
  const role = String(unit.role ?? "builder");
  const writeFiles = (unit.writeFiles ?? []).map(normalizeRepoRelPath).filter(Boolean);
  const text = compileUnitOrder(plan, wave, { ...unit, role, writeFiles, reworkBase });
  return {
    waveId: wave.id,
    unitId: unit.id,
    role,
    hard: Boolean(unit.hard),
    model: unit.model,
    writeFiles,
    title: cleanSingleLine(unit.title || unit.id),
    text,
    taskFile: join(outDir, `${wave.id}-${unit.id}.task.md`),
  };
}

export async function reworkWave(opts, deps = {}) {
  const { plan, planFile, stateDir, outDir } = loadWavePlan(opts, deps);
  const lint = deps.lint;
  const state = loadStateIfValid(plan, stateDir);
  const validation = validatePlan(plan, {
    lint,
    repoRoot: deps.repoRoot ?? tryResolveRepoRoot(plan.repo, planFile),
    skipWaveIds: integratedHistoryWaveIds(plan, opts, stateDir),
    integratedUnitsByWave: integratedUnitsByWaveFromState(state),
    env: deps.env,
  });
  if (!validation.ok) {
    return { ok: false, stage: "check", problems: validation.problems, warnings: validation.warnings, balance: validation.balance };
  }
  const repo = deps.repoRoot ?? resolveRepoRoot(plan.repo, planFile);
  const waveId = String(opts.wave ?? validation.waves[0].id);
  const waveIndex = validation.waves.findIndex((w) => w.id === waveId);
  if (waveIndex === -1) {
    return { ok: false, stage: "check", problems: [`no wave ${waveId} in the plan`] };
  }
  const wave = validation.waves[waveIndex];
  const waveState = state.waves?.[waveId] ?? {};
  const verification = waveState.verification ?? null;
  if (verification?.status !== "rejected") {
    return {
      ok: false,
      stage: "check",
      planId: plan.planId,
      waveId,
      problems: [`wave ${waveId} has no rejected review verdict (current ${verification?.status ?? "no review record"}); no rework needed`],
    };
  }
  if (verification.evidenceAudit?.ok === false) {
    const missingIndexes = verification.evidenceAudit.missingIndexes ?? [];
    return {
      ok: false,
      stage: "verdict_invalid",
      planId: plan.planId,
      waveId,
      problems: [`verdict rejected items missing locating evidence: ${missingIndexes.join(", ")}`],
      missingIndexes,
    };
  }

  const env = deps.env ?? process.env;
  const round = (waveState.rework?.round ?? 0) + 1;
  const built = resolveReworkTargets({ plan, wave, verdict: verification.verdict, unitReports: waveState.reports ?? [], round });
  if (!built.ok) {
    return built.takeoverRequired
      ? { ok: false, stage: "takeover_required", takeoverRequired: true, planId: plan.planId, waveId, round, reason: built.reason }
      : { ok: false, stage: "check", planId: plan.planId, waveId, problems: [built.reason], unknownUnitIds: built.unknownUnitIds };
  }

  const integratedUnits = new Set((Array.isArray(waveState.integratedUnits) ? waveState.integratedUnits : []).map(String));
  const integratedTargets = built.units.map((unit) => String(unit.id)).filter((id) => integratedUnits.has(id));
  if (integratedTargets.length) {
    return {
      ok: false,
      stage: "check",
      planId: plan.planId,
      waveId,
      round,
      problems: [`units ${integratedTargets.join(", ")} were already integrated into the main repo in wave ${waveId}; rework cannot re-dispatch them, so verify and integrate the new commit separately`],
    };
  }

  const rejectedHead = (unitId) => verification.units?.[unitId]?.headSha ?? null;
  const waveUnits = built.units.map((unit) => compileReworkUnit(plan, wave, unit, rejectedHead(unit.id), outDir));
  const orderProblems = waveUnits.flatMap((u) =>
    checkOrder(u.text, {
      ...(lint ? { lint } : {}),
      maxFiles: MAX_EXTENDED_FILES,
    }).problems.map((p) => `rework order ${u.unitId} failed the order check: ${p}`),
  );
  if (orderProblems.length) return { ok: false, stage: "check", planId: plan.planId, waveId, problems: orderProblems };
  for (const u of waveUnits) writeAtomic(u.taskFile, u.text);

  const baseHead = String(opts.base ?? waveState.baseHead ?? runGit(repo, ["rev-parse", "HEAD"]).stdout.trim());
  const unitResults = await dispatchUnits({
    plan,
    waveId,
    waveUnits,
    repo,
    baseHead,
    env,
    opts,
    deps,
    wtRoot: deps.wtRoot ?? defaultWtHome(),
  });

  const allDispatched = unitResults.every((u) => u.ok);
  const supersededHeads = { ...waveState.rework?.supersededHeads };
  const superseded = { ...waveState.rework?.superseded };
  for (const u of built.units) {
    const head = rejectedHead(u.id);
    if (!head) continue;
    supersededHeads[u.id] = [...(supersededHeads[u.id] ?? []), head];
    const prior = verification.units?.[u.id] ?? {};
    const entry = { headSha: head, worktreePath: prior.worktreePath ?? null, branch: prior.branch ?? null };
    const recorded = superseded[u.id] ?? [];
    if (!recorded.some((item) => item?.headSha === head)) superseded[u.id] = [...recorded, entry];
  }
  state.repo = repo;
  state.waves[waveId] = {
    ...waveState,
    status: allDispatched ? "dispatched" : "dispatch_failed",
    backend: "cli",
    baseHead,
    rework: { round, supersededHeads, superseded },
    lastDispatchedAt: new Date().toISOString(),
    units: { ...waveState.units, ...Object.fromEntries(unitResults.map((u) => [u.unitId, u])) },
    verification: { ...verification, status: "rework_dispatched" },
  };
  saveState(plan.planId, state, stateDir);

  return {
    ok: allDispatched,
    stage: allDispatched ? "rework_dispatched" : "dispatch_failed",
    planId: plan.planId,
    waveId,
    round,
    maxRounds: built.maxRounds,
    backend: "cli",
    baseHead,
    units: unitResults,
  };
}

export function recordWave(opts, deps = {}) {
  const { plan, planFile, stateDir, outDir } = loadWavePlan(opts, deps);
  const state = loadStateIfValid(plan, stateDir);
  const validation = validatePlan(plan, {
    lint: deps.lint,
    outDir,
    repoRoot: deps.repoRoot ?? tryResolveRepoRoot(plan.repo, planFile),
    skipWaveIds: integratedHistoryWaveIds(plan, opts, stateDir),
    integratedUnitsByWave: integratedUnitsByWaveFromState(state),
    env: deps.env,
  });
  if (!validation.ok) {
    return { ok: false, stage: "check", problems: validation.problems, warnings: validation.warnings, balance: validation.balance };
  }
  const repo = deps.repoRoot ?? resolveRepoRoot(plan.repo, planFile);
  const waveId = String(opts.wave ?? validation.waves[0].id);
  const waveIndex = validation.waves.findIndex((w) => w.id === waveId);
  if (waveIndex === -1) {
    return { ok: false, stage: "check", problems: [`no wave ${waveId} in the plan`] };
  }
  const backend = String(opts.backend ?? "external");
  if (!["external", "cli"].includes(backend)) {
    throw new Error("--backend must be external|cli");
  }
  const waveState = state.waves?.[waveId] ?? {};
  if (waveState.status === "integrated" || waveState.status === "cleanup_pending") {
    return { ok: false, stage: "check", planId: plan.planId, waveId, problems: [`wave ${waveId} is already merged; cannot record a dispatch`] };
  }

  const heads = parseCommitOverrides(opts.units);
  const taskIds = parseCommitOverrides(opts["task-ids"]);
  const waveUnits = validation.compiled.filter((c) => c.waveId === waveId);
  const byId = new Map(waveUnits.map((u) => [u.unitId, u]));
  for (const unitId of [...heads.keys(), ...taskIds.keys()]) {
    if (!byId.has(unitId)) {
      return { ok: false, stage: "check", planId: plan.planId, waveId, problems: [`wave ${waveId} has no unit ${unitId}`] };
    }
  }
  const resolvedHeads = new Map();
  for (const [unitId, rawSha] of heads) {
    const rev = runGit(repo, ["rev-parse", "--verify", `${rawSha}^{commit}`]);
    if (rev.status !== 0) {
      return {
        ok: false,
        stage: "check",
        planId: plan.planId,
        waveId,
        problems: [`--units commit for ${unitId} cannot be resolved: ${rawSha}`],
      };
    }
    resolvedHeads.set(unitId, rev.stdout.trim());
  }

  const verification = waveState.verification ?? null;
  const rework = Boolean(opts.rework);
  if (rework && verification?.status !== "rejected") {
    return {
      ok: false,
      stage: "check",
      planId: plan.planId,
      waveId,
      problems: [`wave ${waveId} has no rejected review verdict (current ${verification?.status ?? "no review record"}); no rework needed`],
    };
  }
  const integratedUnits = new Set(
    (Array.isArray(waveState.integratedUnits) ? waveState.integratedUnits : []).map(String),
  );
  if (integratedUnits.size > 0) {
    const requestedIds = [...new Set([...heads.keys(), ...taskIds.keys()])];
    const overlappingRequested = requestedIds.filter((id) => integratedUnits.has(id));
    if (overlappingRequested.length > 0) {
      return {
        ok: false,
        stage: "check",
        planId: plan.planId,
        waveId,
        problems: [`units ${overlappingRequested.join(", ")} were already integrated into the main repo; they cannot be recorded again`],
      };
    }
    if (!rework && requestedIds.length === 0) {
      return {
        ok: false,
        stage: "check",
        planId: plan.planId,
        waveId,
        problems: [`wave ${waveId} already has early-integrated units; recording the remaining units requires --units or --task-ids`],
      };
    }
    if (rework) {
      const reworkIds =
        heads.size > 0
          ? [...heads.keys()]
          : (Array.isArray(verification.verdict?.fixes) ? verification.verdict.fixes : [])
              .map((fix) => fix?.unitId)
              .filter(Boolean);
      const overlappingRework = [...new Set(reworkIds)].filter((id) => integratedUnits.has(id));
      if (overlappingRework.length > 0) {
        return {
          ok: false,
          stage: "check",
          planId: plan.planId,
          waveId,
          problems: [`units ${overlappingRework.join(", ")} were already integrated into the main repo; rework cannot be recorded for them`],
        };
      }
    }
  }
  const round = rework ? (waveState.rework?.round ?? 0) + 1 : waveState.rework?.round;
  const baseHead = String(opts.base ?? waveState.baseHead ?? runGit(repo, ["rev-parse", "HEAD"]).stdout.trim());

  const results = waveUnits
    .filter((u) => heads.has(u.unitId) || taskIds.has(u.unitId))
    .map((u) => ({
      unitId: u.unitId,
      ok: true,
      backend,
      model: null,
      taskId: taskIds.get(u.unitId) ?? null,
      headSha: resolvedHeads.get(u.unitId) ?? null,
      taskFile: u.taskFile,
      writeFiles: u.writeFiles,
    }));

  const reworkState = { ...waveState.rework };
  if (rework) {
    const reworkedIds =
      heads.size > 0
        ? [...heads.keys()]
        : (Array.isArray(verification.verdict?.fixes) ? verification.verdict.fixes : [])
            .map((fix) => fix?.unitId)
            .filter(Boolean);
    const supersededHeads = { ...waveState.rework?.supersededHeads };
    const superseded = { ...waveState.rework?.superseded };
    for (const unitId of reworkedIds) {
      const prior = verification.units?.[unitId] ?? {};
      const headSha = prior.headSha ?? null;
      if (!headSha) continue;
      supersededHeads[unitId] = [...(supersededHeads[unitId] ?? []), headSha];
      const recorded = superseded[unitId] ?? [];
      if (!recorded.some((item) => item?.headSha === headSha)) {
        superseded[unitId] = [
          ...recorded,
          { headSha, worktreePath: prior.worktreePath ?? null, branch: prior.branch ?? null },
        ];
      }
    }
    Object.assign(reworkState, { round, supersededHeads, superseded });
  }

  state.repo = repo;
  state.waves[waveId] = {
    ...waveState,
    status: integratedUnits.size > 0 && waveState.status === "partial_integrated" ? "partial_integrated" : "dispatched",
    backend,
    attempts: (waveState.attempts ?? 0) + 1,
    baseHead,
    dispatchedAt: new Date().toISOString(),
    units: { ...waveState.units, ...Object.fromEntries(results.map((u) => [u.unitId, u])) },
    ...(rework
      ? {
          rework: reworkState,
          lastDispatchedAt: new Date().toISOString(),
          verification: { ...verification, status: "rework_dispatched" },
        }
      : {}),
  };
  saveState(plan.planId, state, stateDir);

  return {
    ok: true,
    stage: "recorded",
    planId: plan.planId,
    waveId,
    backend,
    baseHead,
    round: rework ? round : null,
    units: results,
  };
}

export function waveStatus(opts, deps = {}) {
  const { plan, planFile, stateDir } = loadWavePlan(opts, deps);
  const repo = deps.repoRoot ?? resolveRepoRoot(plan.repo, planFile);
  const state = loadState(plan.planId, stateDir);
  return {
    planId: plan.planId,
    repo,
    worktrees: listGitWorktrees(repo),
    waves: plan.waves.map((w) => ({
      id: w.id,
      unitCount: w.units?.length ?? 0,
      status: state.waves?.[w.id]?.status ?? "pending",
      integratedUnits: state.waves?.[w.id]?.integratedUnits ?? [],
      backend: state.waves?.[w.id]?.backend ?? null,
      baseHead: state.waves?.[w.id]?.baseHead ?? null,
      mergedHead: state.waves?.[w.id]?.mergedHead ?? null,
      verification: state.waves?.[w.id]?.verification ?? null,
    })),
  };
}

try {
  if (import.meta.url === pathToFileURL(realpathSync(process.argv[1] ?? "")).href) {
    const opts = parseArgs(process.argv.slice(2));
    const cmd = opts._[0];
    if (cmd === "schema") {
      process.stdout.write(JSON.stringify(buildWaveSchema(), null, 2) + "\n");
      process.exit(0);
    } else if (cmd === "template") {
      process.stdout.write(buildOrderTemplate() + "\n");
      process.exit(0);
    } else if (cmd === "help" || cmd === "-h" || opts.help) {
      process.stdout.write(buildWaveHelp() + "\n");
      process.exit(0);
    } else if (cmd === "check") {
      if (!opts.plan || !existsSync(String(opts.plan))) die("--plan must point to an existing wave-plan.json");
      const plan = JSON.parse(readFileSync(String(opts.plan), "utf8"));
      const outDir = opts["out-dir"] ? resolve(String(opts["out-dir"])) : undefined;
      const skipWaveIds = typeof opts.wave === "string" && opts.wave ? integratedHistoryWaveIds(plan, opts) : undefined;
      const res = validatePlan(plan, {
        outDir,
        skipWaveIds,
        repoRoot: tryResolveRepoRoot(plan.repo, resolve(String(opts.plan))),
        integratedUnitsByWave: integratedUnitsByWaveFromState(loadStateIfValid(plan, defaultWavesHome())),
      });
      process.stdout.write(
        JSON.stringify(
          { ok: res.ok, problems: res.problems, warnings: res.warnings, balance: res.balance, unitCount: res.compiled.length },
          null,
          2,
        ) + "\n",
      );
      process.exit(res.ok ? 0 : 2);
    } else if (cmd === "dispatch") {
      const res = await dispatchWave(opts);
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      process.exit(res.ok ? 0 : res.stage === "check" || res.stage === "dependency" ? 2 : 1);
    } else if (cmd === "verify") {
      const res = await verifyWave(opts);
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      process.exit(res.ok ? 0 : res.stage === "check" ? 2 : 1);
    } else if (cmd === "rework") {
      const res = await reworkWave(opts);
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      process.exit(res.ok ? 0 : res.stage === "check" ? 2 : 1);
    } else if (cmd === "record") {
      const res = recordWave(opts);
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      process.exit(res.ok ? 0 : res.stage === "check" ? 2 : 1);
    } else if (cmd === "integrate") {
      const res = integrateWave(opts);
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      process.exit(res.ok ? 0 : res.stage === "check" ? 2 : 1);
    } else if (cmd === "status") {
      const res = waveStatus(opts);
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
      process.exit(0);
    } else {
      die("usage: taskhand-wave.mjs schema|template|help|check|dispatch|verify|rework|record|integrate|status --plan <wave-plan.json> [--wave <id>] [--units <id1,id2>]");
    }
  }
} catch (err) {
  if (err && typeof err.message === "string" && import.meta.url === pathToFileURL(realpathSync(process.argv[1] ?? "")).href) {
    die(err.message);
  }
}
