import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_EXTENDED_FILES,
  MAX_WAVE_UNITS,
  SINGLE_UNIT_REASONS,
  dispatchWave,
  integrateWave,
  recordWave,
  reworkWave,
  unitCommitTag,
  validatePlan,
  verifyWave,
  waveStatus,
} from "./taskhand-wave.mjs";
import { checkOrder } from "./order-check.mjs";
import { buildOrderTemplate, buildWaveSchema } from "./taskhand-schema.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "taskhand-wave.mjs");
const noLint = () => [];

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}

function gitIn(dir, ...args) {
  return spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).stdout.trim();
}

function initTempGitRepo() {
  const root = mkdtempSync(join(tmpdir(), "th-par-git-"));
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  const git = (...args) => {
    const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return r.stdout.trim();
  };
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test Runner");
  writeFileSync(join(repo, ".gitignore"), "dist/\n");
  writeFileSync(join(repo, "src/contract.js"), "export const VERSION = 1;\n");
  git("add", ".");
  git("commit", "-m", "chore: baseline");
  return { root, repo, git };
}

function makeUnitWorktree(git, baseHead, wtPath, branch, planId, unitId, files) {
  git("worktree", "add", "-b", branch, wtPath, baseHead);
  writeFiles(wtPath, files);
  gitIn(wtPath, "add", ".");
  gitIn(wtPath, "commit", "-m", `feat: ${unitId} ${unitCommitTag(planId, unitId)}`);
  return { wtPath, head: gitIn(wtPath, "rev-parse", "HEAD") };
}

function unit(id, file, extra = {}) {
  return {
    id,
    title: `Implement ${id}`,
    role: "builder",
    target: `Implement the ${id} module in ${file}`,
    why: "Split boundaries so multiple workers run in parallel",
    writeFiles: [file],
    requirements: [`Implement ${file} and write no comments.`],
    rubrics: [{ label: `${id} behavior`, check: "cmd", run: `node -e "process.exit(require('fs').existsSync('${file}')?0:1)"` }],
    ...extra,
  };
}

function writePlan(root, plan) {
  const planFile = join(root, "plan.json");
  writeFileSync(planFile, JSON.stringify(plan, null, 2));
  return planFile;
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

test("CLI schema, template, help, --help and -h all exit 0 with the documented surface", () => {
  const schemaRun = runCli(["schema"]);
  assert.equal(schemaRun.status, 0);
  const schema = JSON.parse(schemaRun.stdout);
  assert.ok(Array.isArray(schema.planFields));
  assert.ok(schema.commands.wave.includes("integrate"));
  assert.equal(schema.limits.maxWaveUnits, MAX_WAVE_UNITS);
  assert.equal(schema.limits.maxExtendedFiles, MAX_EXTENDED_FILES);

  const templateRun = runCli(["template"]);
  assert.equal(templateRun.status, 0);
  assert.match(templateRun.stdout, /::ILANG::v5\.0::TASK/);
  assert.equal(checkOrder(templateRun.stdout).ok, true);
  assert.equal(templateRun.stdout, `${buildOrderTemplate()}\n`);

  for (const verb of [["help"], ["--help"], ["-h"]]) {
    const helpRun = runCli(verb);
    assert.equal(helpRun.status, 0, verb.join(" "));
    assert.match(helpRun.stdout, /schema\|template\|help/);
    assert.match(helpRun.stdout, /\bintegrate\b/);
    assert.match(helpRun.stdout, /--units/);
  }
});

test("re-exported limits stay aligned with the schema module", () => {
  const schema = buildWaveSchema();
  assert.equal(MAX_WAVE_UNITS, schema.limits.maxWaveUnits);
  assert.equal(MAX_EXTENDED_FILES, schema.limits.maxExtendedFiles);
  assert.ok(SINGLE_UNIT_REASONS instanceof Set);
  assert.deepEqual([...SINGLE_UNIT_REASONS], schema.singleUnitReasons);
});

test("buildWaveSchema().example passes validatePlan with zero problems, zero warnings and clean balance", () => {
  const schema = buildWaveSchema();
  const res = validatePlan(schema.example, { lint: noLint, env: {} });
  assert.deepEqual(res.problems, []);
  assert.deepEqual(res.warnings, []);
  assert.equal(res.ok, true);
  assert.equal(res.compiled.length, 4);
  assert.equal(res.balance.wave1.ok, true);
  assert.equal(res.balance.wave2.ok, true);
  assert.deepEqual(res.balance.wave1.problems, []);
  assert.deepEqual(res.balance.wave2.warnings, []);
  const [wave1, wave2] = res.waves;
  assert.deepEqual(wave1.dependsOn, []);
  assert.deepEqual(wave2.dependsOn, ["wave1"]);
  assert.deepEqual(wave2.dependsOnUnits, []);
});

test("weak RUBRIC commands produce non-blocking warnings while behavior tests stay quiet", () => {
  const weak = {
    planId: "weak-rubric",
    waves: [{
      id: "w1",
      units: [
        unit("a", "src/a.js", { rubrics: [{ label: "file exists", run: "test -f src/a.js" }] }),
        unit("b", "src/b.js", { rubrics: [{ label: "syntax only", run: "node --check src/b.js" }] }),
        unit("c", "src/c.js", {
          rubrics: [
            { label: "noop true", run: "true" },
            { label: "echo ok", run: "echo ok" },
          ],
        }),
      ],
    }],
  };
  const weakRes = validatePlan(weak, { lint: noLint, env: {} });
  assert.equal(weakRes.ok, true);
  assert.deepEqual(weakRes.problems, []);
  assert.equal(weakRes.warnings.length, 3);
  assert.match(weakRes.warnings[0], /RUBRIC commands are all syntax, file-existence or read-only checks/);
  assert.match(weakRes.warnings[0], /behavior test or assertion/);

  const strong = {
    planId: "strong-rubric",
    waves: [{
      id: "w1",
      units: [
        unit("a", "src/a.js", { rubrics: [{ label: "behavior", run: "node --test tests/a.test.mjs" }] }),
        {
          id: "audit",
          title: "Audit",
          role: "scout",
          target: "Audit src",
          allowEmptyDiff: true,
          inspectFiles: ["src"],
          requirements: ["Report gaps."],
          rubrics: [{ label: "exists", run: "test -f src/a.js" }],
        },
      ],
    }],
  };
  const strongRes = validatePlan(strong, { lint: noLint, env: {} });
  assert.equal(strongRes.ok, true);
  assert.deepEqual(strongRes.warnings, []);

  const root = mkdtempSync(join(tmpdir(), "th-par-weak-"));
  try {
    const planFile = writePlan(root, weak);
    const cliRes = runCli(["check", "--plan", planFile], { TASKHAND_HOME: join(root, "home") });
    assert.equal(cliRes.status, 0);
    const output = JSON.parse(cliRes.stdout);
    assert.equal(output.ok, true);
    assert.equal(output.warnings.length, 3);
    assert.equal(output.balance.w1.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("balance gate blocks skew and mixed speeds, honors both waiver reasons and maxSkewRatio, and only warns on large files", () => {
  const skewed = {
    planId: "skew-gate",
    waves: [{
      id: "w1",
      units: [
        unit("big", "src/a.js", {
          writeFiles: ["src/a.js", "src/b.js", "src/c.js", "src/d.js", "src/e.js"],
          extraFilesReason: "five files share one contract",
        }),
        unit("small", "src/f.js"),
      ],
    }],
  };
  const blocked = validatePlan(skewed, { lint: noLint, env: {} });
  assert.equal(blocked.ok, false);
  assert.match(blocked.problems.join("\n"), /wave w1 balance gate: Wave workload imbalance/);
  assert.equal(blocked.balance.w1.ok, false);

  const waived = validatePlan(
    { ...skewed, waves: [{ ...skewed.waves[0], balanceOverrideReason: "the core unit spans five files" }] },
    { lint: noLint, env: {} },
  );
  assert.equal(waived.ok, true);
  assert.match(waived.warnings.join("\n"), /waived: the core unit spans five files/);

  const relaxed = validatePlan(
    { ...skewed, waves: [{ ...skewed.waves[0], maxSkewRatio: 10 }] },
    { lint: noLint, env: {} },
  );
  assert.equal(relaxed.ok, true);
  assert.deepEqual(relaxed.balance.w1.problems, []);

  const excluded = validatePlan(skewed, {
    lint: noLint,
    env: {},
    integratedUnitsByWave: { w1: ["big"] },
  });
  assert.equal(excluded.ok, true);
  assert.deepEqual(excluded.balance.w1.problems, []);
  assert.equal(excluded.balance.w1.maxScore, 2);

  const mixed = {
    planId: "mixed-speed",
    waves: [{
      id: "w1",
      units: [unit("fast", "src/a.js"), unit("slow", "src/b.js", { hard: true })],
    }],
  };
  const mixedBlocked = validatePlan(mixed, { lint: noLint, env: {} });
  assert.equal(mixedBlocked.ok, false);
  assert.match(mixedBlocked.problems.join("\n"), /Mixed model speeds in one wave/);
  assert.equal(mixedBlocked.balance.w1.mixedSpeed, true);

  const mixedWaived = validatePlan(
    { ...mixed, waves: [{ ...mixed.waves[0], allowMixedSpeedReason: "the hard unit genuinely needs the strong model" }] },
    { lint: noLint, env: {} },
  );
  assert.equal(mixedWaived.ok, true);
  assert.match(mixedWaived.warnings.join("\n"), /waived: the hard unit genuinely needs the strong model/);

  const { root, repo } = initTempGitRepo();
  try {
    writeFileSync(join(repo, "src/big.js"), "export const x = 0;\n".repeat(600));
    const large = {
      planId: "large-file",
      waves: [{
        id: "w1",
        singleUnitReason: "serial-dep",
        singleUnitNote: "Only one unit touches the large file",
        units: [unit("large", "src/big.js")],
      }],
    };
    const probed = validatePlan(large, { lint: noLint, env: {}, repoRoot: repo });
    assert.equal(probed.ok, true);
    assert.match(probed.warnings.join("\n"), /large file src\/big\.js \(600 lines\)/);
    assert.equal(probed.balance.w1.warnings.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tryResolveRepoRoot feeds the balance probe from cwd when plan.repo is unusable", async () => {
  const { root, repo } = initTempGitRepo();
  const planDir = mkdtempSync(join(tmpdir(), "th-par-external-"));
  const prevCwd = process.cwd();
  try {
    writeFileSync(join(repo, "big.js"), "export const x = 0;\n".repeat(1400));
    writeFileSync(join(repo, "small.js"), "export const y = 1;\n");
    const plan = {
      planId: "probe-balance",
      repo: "/definitely/not/a/repo",
      waves: [{ id: "w1", units: [unit("big", "big.js"), unit("small", "small.js")] }],
    };
    const planFile = join(planDir, "external-plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    process.chdir(repo);
    const res = await dispatchWave(
      { plan: planFile, wave: "w1", "dry-run": true },
      { stateDir: join(root, "state"), wtRoot: join(root, "wt"), lint: noLint, env: {} },
    );
    assert.equal(res.ok, false);
    assert.equal(res.stage, "check");
    assert.match(res.problems.join("\n"), /Wave workload imbalance/);
    assert.match(res.warnings.join("\n"), /large file big\.js \(1400 lines\)/);
  } finally {
    process.chdir(prevCwd);
    rmSync(planDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("dependsOnUnits gate blocks early dispatch until that unit is integrated, is satisfied by integratedUnits, and --force overrides", async () => {
  const { root, repo } = initTempGitRepo();
  try {
    const plan = {
      planId: "dep-units",
      waves: [
        { id: "w1", units: [unit("a", "src/a.js"), unit("b", "src/b.js")] },
        { id: "w2", dependsOnUnits: ["w1/a"], units: [unit("c", "src/c.js"), unit("d", "src/d.js")] },
      ],
    };
    const planFile = writePlan(root, plan);
    const validated = validatePlan(plan, { lint: noLint, env: {} });
    assert.equal(validated.ok, true);
    assert.deepEqual(validated.waves[1].dependsOnUnits, [{ waveId: "w1", unitId: "a" }]);
    assert.deepEqual(validated.waves[1].dependsOn, []);

    const stateDir = join(root, "state");
    const wtRoot = join(root, "wt");
    const dispatched = [];
    const deps = {
      repoRoot: repo,
      stateDir,
      wtRoot,
      lint: noLint,
      env: {},
      cliDispatchFn: async (opts) => {
        dispatched.push(opts);
        return { ok: true, model: opts.model, sessionId: `s-${dispatched.length}` };
      },
    };

    const blocked = await dispatchWave({ plan: planFile, wave: "w2" }, deps);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.stage, "dependency");
    assert.match(blocked.problems.join("\n"), /upstream unit w1\/a is not integrated/);
    assert.equal(dispatched.length, 0);

    const forced = await dispatchWave({ plan: planFile, wave: "w2", force: true }, deps);
    assert.equal(forced.ok, true);
    assert.equal(dispatched.length, 2);

    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, "dep-units.state.json"),
      JSON.stringify({ planId: "dep-units", waves: { w1: { status: "dispatched", integratedUnits: ["a"] } } }),
    );
    const satisfied = await dispatchWave({ plan: planFile, wave: "w2" }, deps);
    assert.equal(satisfied.ok, true);
    assert.deepEqual(satisfied.units.map((u) => u.unitId), ["c", "d"]);
    assert.equal(dispatched.length, 4);

    writeFileSync(
      join(stateDir, "dep-units.state.json"),
      JSON.stringify({ planId: "dep-units", waves: { w1: { status: "integrated" } } }),
    );
    const waveSatisfied = await dispatchWave({ plan: planFile, wave: "w2" }, deps);
    assert.equal(waveSatisfied.ok, true);
    assert.equal(dispatched.length, 6);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("integrate --units lands a reviewed subset, verify gates the rest per unit, and record/dispatch guards protect early-integrated units", async () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const planId = "partial-units";
    const plan = {
      planId,
      waves: [{ id: "w1", units: [unit("mod-a", "src/a.js"), unit("mod-b", "src/b.js")] }],
    };
    const planFile = writePlan(root, plan);
    const stateDir = join(root, "state");
    const wtDir = join(root, "wts");
    const wtA = makeUnitWorktree(git, baseHead, join(wtDir, "aaaa1111"), `taskhand/${planId}-mod-a`, planId, "mod-a", {
      "src/a.js": "export const A = 1;\n",
    });
    const wtB = makeUnitWorktree(git, baseHead, join(wtDir, "bbbb2222"), `taskhand/${planId}-mod-b`, planId, "mod-b", {
      "src/b.js": "export const B = 1;\n",
    });
    let response = "[accepted]\n1. all checkpoints pass";
    const deps = {
      repoRoot: repo,
      stateDir,
      wtRoot: join(root, "wt"),
      lint: noLint,
      env: {},
      cliDispatchFn: async () => ({ ok: true, response, model: "verifier-env" }),
    };
    const inspect = { repoRoot: repo, stateDir, lint: noLint };
    const waveOpts = { plan: planFile, wave: "w1" };
    const readWave = () => JSON.parse(readFileSync(join(stateDir, `${planId}.state.json`), "utf8")).waves.w1;

    const firstVerify = await verifyWave({ ...waveOpts, units: "mod-a" }, deps);
    assert.equal(firstVerify.stage, "verified");
    assert.deepEqual(firstVerify.verification.batch, ["mod-a"]);
    assert.deepEqual(firstVerify.verification.acceptedUnits, { "mod-a": wtA.head });
    assert.deepEqual(firstVerify.verification.evidenceAudit, { ok: true, missingIndexes: [] });

    const partial = integrateWave({ ...waveOpts, units: "mod-a", base: baseHead }, inspect);
    assert.equal(partial.ok, true);
    assert.equal(partial.stage, "partial_integrated");
    assert.deepEqual(partial.integratedUnits, ["mod-a"]);
    assert.deepEqual(partial.remainingUnits, ["mod-b"]);
    assert.equal(readFileSync(join(repo, "src/a.js"), "utf8"), "export const A = 1;\n");
    assert.equal(existsSync(join(repo, "src/b.js")), false);
    assert.equal(readWave().status, "partial_integrated");
    assert.deepEqual(waveStatus(waveOpts, inspect).waves[0].integratedUnits, ["mod-a"]);

    const stale = integrateWave({ ...waveOpts, base: baseHead }, inspect);
    assert.equal(stale.ok, false);
    assert.equal(stale.stage, "verify_stale");
    assert.deepEqual(stale.staleUnits, ["mod-b"]);

    const wholeDispatch = await dispatchWave({ ...waveOpts, force: true }, deps);
    assert.equal(wholeDispatch.ok, false);
    assert.equal(wholeDispatch.stage, "check");
    assert.match(wholeDispatch.problems.join("\n"), /already has early-integrated units \(mod-a\)/);

    const blindRecord = recordWave({ ...waveOpts }, inspect);
    assert.equal(blindRecord.ok, false);
    assert.match(blindRecord.problems.join("\n"), /requires --units or --task-ids/);

    const overlapRecord = recordWave({ ...waveOpts, units: `mod-a=${wtA.head}` }, inspect);
    assert.equal(overlapRecord.ok, false);
    assert.match(overlapRecord.problems.join("\n"), /already integrated into the main repo/);

    const recorded = recordWave({ ...waveOpts, units: `mod-b=${wtB.head}`, "task-ids": "mod-b=ext-b" }, inspect);
    assert.equal(recorded.ok, true);
    assert.equal(readWave().status, "partial_integrated");
    assert.equal(readWave().units["mod-b"].taskId, "ext-b");

    response = "[rejected]\n1. [unit:mod-b] rename the export";
    const rejected = await verifyWave({ ...waveOpts, units: "mod-b" }, deps);
    assert.equal(rejected.stage, "rework_required");
    assert.deepEqual(rejected.verification.acceptedUnits, { "mod-a": wtA.head });
    assert.deepEqual(rejected.verification.evidenceAudit, { ok: false, missingIndexes: [1] });

    response = "[accepted]\n1. [unit:mod-b] fixed";
    const accepted = await verifyWave({ ...waveOpts, units: "mod-b" }, deps);
    assert.equal(accepted.stage, "verified");
    assert.deepEqual(accepted.verification.acceptedUnits, { "mod-a": wtA.head, "mod-b": wtB.head });

    const integrated = integrateWave({ ...waveOpts, base: baseHead }, inspect);
    assert.equal(integrated.ok, true);
    assert.equal(integrated.stage, "integrated");
    assert.deepEqual(integrated.integratedUnits, ["mod-a", "mod-b"]);
    assert.equal(readFileSync(join(repo, "src/b.js"), "utf8"), "export const B = 1;\n");
    assert.equal(existsSync(wtA.wtPath), false);
    assert.equal(existsSync(wtB.wtPath), false);
    assert.deepEqual(readWave().integratedUnits, ["mod-a", "mod-b"]);

    const duplicate = integrateWave({ ...waveOpts, base: baseHead }, inspect);
    assert.equal(duplicate.ok, false);
    assert.equal(duplicate.stage, "check");
    assert.match(duplicate.problems.join("\n"), /already integrated; integrate cannot run twice/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reworkWave refuses a rejected verdict whose fix items carry no locating evidence", async () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const planId = "evidence-gate";
    const plan = {
      planId,
      waves: [{ id: "w1", singleUnitReason: "micro-fix", singleUnitNote: "Single-file micro change", units: [unit("mod-a", "src/a.js")] }],
    };
    const planFile = writePlan(root, plan);
    const stateDir = join(root, "state");
    const wtRoot = join(root, "wt");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, `${planId}.state.json`),
      JSON.stringify({
        planId,
        waves: {
          w1: {
            status: "dispatched",
            baseHead,
            reports: [],
            verification: {
              status: "rejected",
              units: { "mod-a": { headSha: "a".repeat(40) } },
              verdict: { verdict: "rejected", accepted: false, fixes: [{ index: 1, unitId: "mod-a", text: "rename the export" }], reason: null },
              evidenceAudit: { ok: false, missingIndexes: [1] },
            },
          },
        },
      }),
    );
    let dispatches = 0;
    const res = await reworkWave(
      { plan: planFile, wave: "w1" },
      {
        repoRoot: repo,
        stateDir,
        wtRoot,
        lint: noLint,
        env: {},
        cliDispatchFn: async () => {
          dispatches++;
          return { ok: true, model: "worker-env", sessionId: `sess-${dispatches}` };
        },
      },
    );
    assert.equal(res.ok, false);
    assert.equal(res.stage, "verdict_invalid");
    assert.deepEqual(res.missingIndexes, [1]);
    assert.match(res.problems.join("\n"), /verdict rejected items missing locating evidence: 1/);
    assert.equal(dispatches, 0);
    assert.equal(existsSync(wtRoot), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("integrate rejects added-line comments with stage comments_violation and allowComments exempts the unit", () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const planId = "comment-gate";
    const plan = {
      planId,
      waves: [{ id: "w1", units: [unit("mod-a", "src/a.js"), unit("mod-b", "src/b.js")] }],
    };
    const planFile = writePlan(root, plan);
    const stateDir = join(root, "state");
    const wtDir = join(root, "wts");
    makeUnitWorktree(git, baseHead, join(wtDir, "aaaa1111"), `taskhand/${planId}-mod-a`, planId, "mod-a", {
      "src/a.js": "export const A = 1;\n// explain the constant\nexport const B = 2;\n",
    });
    makeUnitWorktree(git, baseHead, join(wtDir, "bbbb2222"), `taskhand/${planId}-mod-b`, planId, "mod-b", {
      "src/b.js": "export const BEE = 1;\n",
    });
    const inspect = { repoRoot: repo, stateDir, lint: noLint };
    const waveOpts = { plan: planFile, wave: "w1", base: baseHead };

    const blocked = integrateWave(waveOpts, inspect);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.stage, "verify");
    const reportA = blocked.units.find((u) => u.unitId === "mod-a");
    assert.equal(reportA.stage, "comments_violation");
    assert.deepEqual(reportA.violations, [{ file: "src/a.js", line: 2, kind: "line", text: "explain the constant" }]);
    assert.match(reportA.error, /added lines contain comments: src\/a\.js:2/);
    const reportB = blocked.units.find((u) => u.unitId === "mod-b");
    assert.equal(reportB.stage, "verified");
    assert.equal(existsSync(join(repo, "src/a.js")), false);

    plan.waves[0].units[0].allowComments = true;
    writePlan(root, plan);
    const exempted = integrateWave(waveOpts, inspect);
    assert.equal(exempted.ok, false);
    assert.equal(exempted.stage, "verify_required");
    assert.equal(exempted.units.find((u) => u.unitId === "mod-a").stage, "verified");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
