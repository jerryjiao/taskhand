import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_EXTENDED_FILES,
  MULTI_DIM_SHARD_ROLES,
  ROLES,
  compileUnitOrder,
  dispatchWave,
  integrateWave,
  isWithinWriteScope,
  listGitWorktrees,
  pathsOverlap,
  recordWave,
  reworkWave,
  unitCommitTag,
  validatePlan,
  verifyWave,
  waveStatus,
} from "./taskhand-wave.mjs";
import { checkOrder } from "./order-check.mjs";
import { ROLE_ALIASES } from "./taskhand-roles.mjs";
import { MAX_REWORK_ROUNDS } from "./taskhand-verify.mjs";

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

function branchFor(planId, unitId) {
  return `taskhand/${planId}-${unitId}`;
}

function dispatchPath(wtRoot, repo, planId, unitId) {
  return join(wtRoot, `${basename(repo)}-${planId}-${unitId}`);
}

function makeUnitWorktree(git, baseHead, wtPath, branch, planId, unitId, files, message = `feat: ${unitId}`) {
  git("worktree", "add", "-b", branch, wtPath, baseHead);
  writeFiles(wtPath, files);
  gitIn(wtPath, "add", ".");
  gitIn(wtPath, "commit", "-m", `${message} ${unitCommitTag(planId, unitId)}`);
  return { wtPath, head: gitIn(wtPath, "rev-parse", "HEAD") };
}

function readonlyUnit(id, role, target) {
  return {
    id,
    role,
    title: target,
    target,
    allowEmptyDiff: true,
    inspectFiles: ["src"],
    requirements: ["State conclusions with sources."],
    rubrics: [{ label: "has a conclusion", run: "test -f src/contract.js" }],
  };
}

function sampleUnit(id, file, extra = {}) {
  return {
    id,
    title: `Implement module ${id}`,
    role: "implementation",
    target: `Implement the ${id} module logic in ${file}`,
    why: "Split boundaries so multiple workers run in parallel",
    writeFiles: [file],
    readFiles: ["src/contract.js"],
    requirements: [
      `Implement the exported functions of ${file} and keep zero comments.`,
      "Cover boundary inputs with assertions.",
    ],
    rubrics: [
      { label: `${id} self-check passes`, run: `node -e "process.exit(require('fs').existsSync('${file}')?0:1)"` },
    ],
    ...extra,
  };
}

function samplePlan(overrides = {}) {
  return {
    planId: "cat-wave-demo",
    date: "2026-11-25",
    waves: [
      {
        id: "wave0",
        singleUnitReason: "wave0-contract",
        singleUnitNote: "Land the shared contract before the parallel wave",
        units: [sampleUnit("contract", "src/contract.js", { readFiles: [] })],
      },
      {
        id: "wave1",
        postCheck: "node -e \"['a','b','c'].forEach((k)=>process.exit(require('fs').existsSync('src/'+k+'.js')?0:1))\"",
        units: [
          sampleUnit("mod-a", "src/a.js"),
          sampleUnit("mod-b", "src/b.js"),
          sampleUnit("mod-c", "src/c.js"),
        ],
      },
    ],
    ...overrides,
  };
}

function initTempGitRepo() {
  const root = mkdtempSync(join(tmpdir(), "th-wave-git-"));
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

test("CLI without a subcommand exits 2 and prints usage", () => {
  const r = spawnSync(process.execPath, [CLI], { encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: taskhand-wave\.mjs/);
});

test("compileUnitOrder emits iLang v5.0 that passes the strict validator, with the unit tag and read-only contracts", () => {
  const plan = samplePlan();
  const text = compileUnitOrder(plan, plan.waves[1], plan.waves[1].units[0]);
  const res = checkOrder(text);
  assert.deepEqual(res.problems, []);
  assert.equal(res.ok, true);
  assert.match(text, /\[unit:cat-wave-demo\/mod-a\]/);
  assert.match(text, /read-only reference contracts: `src\/contract\.js`/);
});

test("validatePlan accepts a valid two-wave plan and shared readFiles do not conflict", () => {
  const res = validatePlan(samplePlan());
  assert.deepEqual(res.problems, []);
  assert.equal(res.ok, true);
  assert.equal(res.compiled.length, 4);
});

test("disjoint write-set gate rejects identical files and parent/child path overlap", () => {
  assert.equal(pathsOverlap("src/app.js", "src/app.js"), true);
  assert.equal(pathsOverlap("03-ui", "03-ui/index.html"), true);
  assert.equal(pathsOverlap("03-ui-v2/index.html", "03-ui/index.html"), false);
  assert.equal(isWithinWriteScope("03-ui/assets/a.js", ["03-ui"]), true);
  assert.equal(isWithinWriteScope("03-ui", ["03-ui/index.html"]), false);

  const conflictPlan = {
    planId: "conflict-demo",
    waves: [
      {
        id: "w1",
        units: [
          sampleUnit("u1", "04-build/src/assets"),
          sampleUnit("u2", "04-build/src/assets/app.js"),
        ],
      },
    ],
  };
  const res = validatePlan(conflictPlan, { lint: noLint });
  assert.equal(res.ok, false);
  assert.match(res.problems.join("\n"), /write-path conflict.*u1.*u2/);
});

test("anti-serial gate rejects a lazy single unit, an oversized micro-fix, and a 3-dimension read-only unit", () => {
  const lazySingle = {
    planId: "lazy-single",
    waves: [{ id: "w1", units: [sampleUnit("all-in-one", "src/app.js")] }],
  };
  const r1 = validatePlan(lazySingle, { lint: noLint });
  assert.equal(r1.ok, false);
  assert.match(r1.problems.join("\n"), /single-unit gate/);

  const bloatedMicro = {
    planId: "bloated-micro",
    waves: [
      {
        id: "w1",
        singleUnitReason: "micro-fix",
        singleUnitNote: "A nominal micro change packing three files",
        units: [sampleUnit("u1", "src/a.js", { writeFiles: ["src/a.js", "src/b.js", "src/c.js"] })],
      },
    ],
  };
  const r2 = validatePlan(bloatedMicro, { lint: noLint });
  assert.equal(r2.ok, false);
  assert.match(r2.problems.join("\n"), /micro-fix.*limit 2/);

  const bundledAudit = {
    planId: "bundled-audit",
    waves: [
      {
        id: "w1",
        singleUnitReason: "serial-dep",
        singleUnitNote: "Trying to cram four read-only dimensions into one unit",
        units: [
          sampleUnit("audit-all", "05-test/tactile-gap.md", {
            role: "research",
            dimensions: ["grip", "deform", "tail", "audio"],
          }),
        ],
      },
    ],
  };
  const r3 = validatePlan(bundledAudit, { lint: noLint });
  assert.equal(r3.ok, false);
  assert.match(r3.problems.join("\n"), /single-unit exemption is forbidden/);
});

test("DAG gate rejects more than 5 units per wave and cyclic wave dependencies", () => {
  const sixUnits = {
    planId: "too-wide",
    waves: [{ id: "w1", units: [1, 2, 3, 4, 5, 6].map((n) => sampleUnit(`u${n}`, `src/f${n}.js`)) }],
  };
  assert.match(validatePlan(sixUnits, { lint: noLint }).problems.join("\n"), /over the per-wave parallel limit of 5/);

  const cyclic = {
    planId: "cyclic-waves",
    waves: [
      { id: "w1", dependsOn: ["w2"], units: [sampleUnit("u1", "src/a.js"), sampleUnit("u2", "src/b.js")] },
      { id: "w2", dependsOn: ["w1"], units: [sampleUnit("u3", "src/c.js"), sampleUnit("u4", "src/d.js")] },
    ],
  };
  assert.match(validatePlan(cyclic, { lint: noLint }).problems.join("\n"), /cycle/);
});

test("dispatchWave creates isolated worktrees, passes env-configured models, and blocks an unmerged upstream wave", async () => {
  const { root, repo } = initTempGitRepo();
  try {
    const plan = samplePlan({ repo });
    plan.waves[1].units[2].hard = true;
    plan.waves[1].allowMixedSpeedReason = "the hard unit deliberately runs on the strong model";
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const wtRoot = join(root, "wt");

    const blocked = await dispatchWave(
      { plan: planFile, wave: "wave1" },
      { repoRoot: repo, stateDir, wtRoot, lint: noLint, env: {} },
    );
    assert.equal(blocked.ok, false);
    assert.equal(blocked.stage, "dependency");

    const dispatched = [];
    const res = await dispatchWave(
      { plan: planFile, wave: "wave1", force: true },
      {
        repoRoot: repo,
        stateDir,
        wtRoot,
        lint: noLint,
        env: { TASKHAND_WORKER_MODEL: "worker-env", TASKHAND_HARD_MODEL: "hard-env" },
        cliDispatchFn: async (opts) => {
          dispatched.push(opts);
          return { ok: true, model: opts.model, sessionId: `sess-${dispatched.length}` };
        },
      },
    );
    assert.equal(res.ok, true);
    assert.equal(res.backend, "cli");
    assert.equal(dispatched.length, 3);
    assert.equal(dispatched[0].model, "worker-env");
    assert.equal(dispatched[2].model, "hard-env");
    assert.equal(dispatched[0].hard, false);
    assert.equal(dispatched[2].hard, true);
    assert.match(dispatched[0].unit, /^wave1\/mod-a$/);
    assert.ok(existsSync(dispatched[0]["prompt-file"]));
    assert.equal(listGitWorktrees(repo).length, 4);

    const st = waveStatus({ plan: planFile }, { repoRoot: repo, stateDir });
    assert.equal(st.waves[1].status, "dispatched");
    assert.equal(st.waves[1].backend, "cli");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dispatchWave dry-run reports env-routed models for scout, verifier, releaser and hard units", async () => {
  const { root, repo } = initTempGitRepo();
  try {
    const plan = {
      planId: "role-route",
      date: "2026-11-28",
      waves: [
        {
          id: "w1",
          allowMixedSpeedReason: "the verifier and hard units deliberately run on slow models",
          balanceOverrideReason: "the read-only audit scans a whole directory",
          units: [
            readonlyUnit("scout", "scout", "Scout the contract"),
            readonlyUnit("audit", "verifier", "Audit the contract"),
            sampleUnit("ship", "src/rel.js", { role: "releaser" }),
            sampleUnit("core", "src/core.js", { hard: true }),
          ],
        },
      ],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const dry = await dispatchWave(
      { plan: planFile, wave: "w1", "dry-run": true },
      {
        repoRoot: repo,
        stateDir: join(root, "state"),
        wtRoot: join(root, "wt"),
        lint: noLint,
        env: { TASKHAND_WORKER_MODEL: "worker-env", TASKHAND_VERIFIER_MODEL: "verifier-env", TASKHAND_HARD_MODEL: "hard-env" },
      },
    );
    assert.equal(dry.backend, "cli");
    assert.deepEqual(dry.units.map((u) => u.model), ["worker-env", "verifier-env", "worker-env", "hard-env"]);
    assert.equal(listGitWorktrees(repo).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("integrateWave full lifecycle: scope violation, verify_required, cross-model verify, merge of 3 worktrees, artifact sync and cleanup", async () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const stateDir = join(root, "state");
    const plan = {
      planId: "merge-three",
      date: "2026-11-25",
      repo,
      waves: [
        {
          id: "w1",
          postCheck: "node -e \"['a','b','c'].forEach((k)=>process.exit(require('fs').existsSync('src/'+k+'.js')?0:1))\"",
          units: [
            sampleUnit("mod-a", "src/a.js", { syncArtifacts: ["dist/preview.txt"] }),
            sampleUnit("mod-b", "src/b.js"),
            sampleUnit("mod-c", "src/c.js"),
          ],
        },
      ],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));

    const wtDir = join(root, "wts");
    const makeWt = (name, unitId, files, extraIgnored) => {
      const wtPath = join(wtDir, name);
      const branch = `taskhand/${name}`;
      git("worktree", "add", "-b", branch, wtPath, baseHead);
      writeFiles(wtPath, files);
      if (extraIgnored) writeFiles(wtPath, extraIgnored);
      spawnSync("git", ["-C", wtPath, "add", "."], { stdio: "ignore" });
      spawnSync("git", ["-C", wtPath, "commit", "-m", `feat: ${unitId} ${unitCommitTag("merge-three", unitId)}`], { stdio: "ignore" });
      return wtPath;
    };

    const wtA = makeWt("aaaa1111", "mod-a", { "src/a.js": "export const A = 1;\n" }, { "dist/preview.txt": "QR_READY" });
    const wtB = makeWt("bbbb2222", "mod-b", { "src/b.js": "export const B = 2;\n", "src/sneaky.js": "bad\n" });
    const wtC = makeWt("cccc3333", "mod-c", { "src/c.js": "export const C = 3;\n" });
    const inspect = { repoRoot: repo, stateDir, lint: noLint };

    const badScope = integrateWave({ plan: planFile, wave: "w1", base: baseHead }, inspect);
    assert.equal(badScope.ok, false);
    const reportB = badScope.units.find((u) => u.unitId === "mod-b");
    assert.equal(reportB.stage, "scope_violation");
    assert.deepEqual(reportB.outOfScope, ["src/sneaky.js"]);
    assert.equal(existsSync(wtB), true);

    spawnSync("git", ["-C", wtB, "rm", "src/sneaky.js"], { stdio: "ignore" });
    spawnSync("git", ["-C", wtB, "commit", "-m", `fix: clean scope ${unitCommitTag("merge-three", "mod-b")}`], { stdio: "ignore" });

    const gated = integrateWave({ plan: planFile, wave: "w1", base: baseHead }, inspect);
    assert.equal(gated.ok, false);
    assert.equal(gated.stage, "verify_required");
    assert.equal(existsSync(join(repo, "src/a.js")), false);

    const verified = await verifyWave(
      { plan: planFile, wave: "w1", base: baseHead },
      { ...inspect, env: {}, cliDispatchFn: async () => ({ ok: true, response: "[accepted]\n1. all checks pass" }) },
    );
    assert.equal(verified.stage, "verified");
    assert.equal(verified.verification.model, "verifier");

    const okRes = integrateWave({ plan: planFile, wave: "w1", base: baseHead }, inspect);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.stage, "integrated");
    assert.equal(okRes.verifySkipped, false);
    assert.equal(existsSync(join(repo, "src/a.js")), true);
    assert.equal(existsSync(join(repo, "src/b.js")), true);
    assert.equal(existsSync(join(repo, "src/c.js")), true);
    assert.equal(readFileSync(join(repo, "dist/preview.txt"), "utf8"), "QR_READY");
    assert.equal(existsSync(wtA), false);
    assert.equal(existsSync(wtB), false);
    assert.equal(existsSync(wtC), false);
    assert.equal(listGitWorktrees(repo).length, 1);
    assert.equal(git("branch", "--list", "taskhand/*"), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dispatchWave resolves the git repo from cwd for an out-of-tree plan and creates independent worktrees", async () => {
  const { root, repo } = initTempGitRepo();
  const planDir = mkdtempSync(join(tmpdir(), "th-external-plan-"));
  const prevCwd = process.cwd();
  try {
    const plan = {
      planId: "cli-par",
      date: "2026-11-25",
      waves: [
        {
          id: "w1",
          units: [sampleUnit("u1", "src/u1.js"), sampleUnit("u2", "src/u2.js")],
        },
      ],
    };
    const planFile = join(planDir, "external-plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    process.chdir(repo);

    const dispatched = [];
    const res = await dispatchWave(
      { plan: planFile, wave: "w1" },
      {
        stateDir: join(root, "state"),
        wtRoot: join(root, "wt"),
        lint: noLint,
        env: {},
        cliDispatchFn: async (opts) => {
          dispatched.push(opts);
          return { ok: true, model: opts.model, sessionId: `sess-${dispatched.length}` };
        },
      },
    );
    assert.equal(res.ok, true);
    assert.equal(dispatched.length, 2);
    assert.equal(listGitWorktrees(repo).length, 3);
  } finally {
    process.chdir(prevCwd);
    rmSync(planDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("integrateWave keeps the worktree when a RUBRIC fails", () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const plan = {
      planId: "rubric-fail-demo",
      date: "2026-11-25",
      repo,
      waves: [
        {
          id: "w1",
          singleUnitReason: "micro-fix",
          singleUnitNote: "Single-file failure protection test",
          units: [
            sampleUnit("bad-mod", "src/bad.js", {
              rubrics: [{ label: "deliberate failure", run: "node -e \"process.exit(3)\"" }],
            }),
          ],
        },
      ],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const wtPath = join(root, "wt-bad");
    git("worktree", "add", "-b", "taskhand/bad1", wtPath, baseHead);
    writeFileSync(join(wtPath, "src/bad.js"), "export const X = 0;\n");
    spawnSync("git", ["-C", wtPath, "add", "."], { stdio: "ignore" });
    spawnSync("git", ["-C", wtPath, "commit", "-m", `feat: bad ${unitCommitTag("rubric-fail-demo", "bad-mod")}`], { stdio: "ignore" });

    const res = integrateWave({ plan: planFile, wave: "w1", base: baseHead }, { repoRoot: repo, stateDir: join(root, "state"), lint: noLint });
    assert.equal(res.ok, false);
    assert.equal(res.units[0].stage, "rubric_failed");
    assert.equal(existsSync(join(repo, "src/bad.js")), false);
    assert.equal(existsSync(wtPath), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("compileUnitOrder injects role cards: deduplicated must boundaries and report items, across four roles and rework orders", () => {
  const plan = samplePlan();
  const wave = plan.waves[1];
  const byRole = {
    implementation: sampleUnit("impl", "src/a.js"),
    research: readonlyUnit("scout", "research", "Scout the gesture"),
    review: readonlyUnit("audit", "review", "Audit the gesture"),
    release: sampleUnit("ship", "src/rel.js", { role: "release" }),
  };
  for (const [role, unit] of Object.entries(byRole)) {
    const text = compileUnitOrder(plan, wave, unit);
    assert.deepEqual(checkOrder(text).problems, [], role);
    assert.equal(text.match(/^::BOUNDARY\{never:/gm).length, 4, role);
    assert.equal(text.match(/credentials/g).length, 1, role);
  }

  const builder = compileUnitOrder(plan, wave, byRole.implementation);
  assert.match(builder, /^::BOUNDARY\{must:Commit locally in the worktree/m);
  assert.match(builder, /Role card: End with the list of changed files/m);

  const scout = compileUnitOrder(plan, wave, byRole.research);
  assert.match(scout, /^::BOUNDARY\{must:Cite each finding/m);
  assert.match(scout, /Role card: A separate "not measured" section/m);

  const verifier = compileUnitOrder(plan, wave, byRole.review);
  assert.match(verifier, /^::BOUNDARY\{must:Re-run the acceptance commands yourself/m);

  const releaser = compileUnitOrder(plan, wave, byRole.release);
  assert.match(releaser, /^::BOUNDARY\{must:Scope is limited to merge, push, deploy/m);

  const rework = compileUnitOrder(plan, wave, { ...byRole.implementation, reworkRound: 2, reworkBase: "c".repeat(40) });
  assert.deepEqual(checkOrder(rework).problems, []);
  assert.match(rework, /must end with \[rework:2\] \[unit:cat-wave-demo\/impl\]/);
  assert.match(rework, /^::BOUNDARY\{must:Start by running `git reset --hard c{40}`/m);
});

test("role aliases wire in: ROLES matches ROLE_ALIASES, scout and verifier shard at 3 dimensions, unknown roles report a problem", () => {
  assert.deepEqual([...ROLES].sort(), Object.keys(ROLE_ALIASES).sort());
  for (const role of ["scout", "verifier"]) assert.equal(MULTI_DIM_SHARD_ROLES.has(role), true);

  for (const role of ["scout", "verifier", "research", "review"]) {
    const plan = {
      planId: `shard-${role}`,
      waves: [{
        id: "w1",
        singleUnitReason: "serial-dep",
        singleUnitNote: "Nominally serial but packing three dimensions",
        units: [{ ...sampleUnit("audit-all", "05-test/gap.md"), role, dimensions: ["grip", "deform", "rebound"] }],
      }],
    };
    assert.match(validatePlan(plan, { lint: noLint }).problems.join("\n"), /single-unit exemption is forbidden/);
  }

  const wizard = {
    planId: "wizard-role",
    waves: [{ id: "w1", units: [{ ...sampleUnit("u1", "src/a.js"), role: "wizard" }, sampleUnit("u2", "src/b.js")] }],
  };
  const res = validatePlan(wizard, { lint: noLint });
  assert.equal(res.ok, false);
  assert.match(res.problems.join("\n"), /invalid role: wizard/);
  assert.equal(res.compiled.length, 1);
});

test("verify then rework closed loop: reject re-dispatches only the rejected unit, rework commit is found, and an accepted recheck merges it", async () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const plan = {
      planId: "verify-loop",
      date: "2026-11-28",
      waves: [{ id: "w1", units: [sampleUnit("mod-a", "src/a.js"), sampleUnit("mod-b", "src/b.js")] }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const wtRoot = join(root, "wt");
    const wtA = makeUnitWorktree(git, baseHead, dispatchPath(wtRoot, repo, "verify-loop", "mod-a"), branchFor("verify-loop", "mod-a"), "verify-loop", "mod-a", { "src/a.js": "export const A = 1;\n" });
    const wtB = makeUnitWorktree(git, baseHead, dispatchPath(wtRoot, repo, "verify-loop", "mod-b"), branchFor("verify-loop", "mod-b"), "verify-loop", "mod-b", { "src/b.js": "export const B = 1;\n" });
    const cliCalls = [];
    const acceptDispatch = async (o) => {
      cliCalls.push(o);
      return { ok: true, response: "[accepted]\n1. all checkpoints pass", model: "verifier-env", sessionId: "sess-verify" };
    };
    const deps = { repoRoot: repo, stateDir, wtRoot, lint: noLint, env: { TASKHAND_VERIFIER_MODEL: "verifier-env" }, cliDispatchFn: acceptDispatch };
    const inspect = { repoRoot: repo, stateDir, lint: noLint };
    const readWave = () => JSON.parse(readFileSync(join(stateDir, "verify-loop.state.json"), "utf8")).waves.w1;

    const dispatched = await verifyWave(
      { plan: planFile, wave: "w1" },
      {
        ...deps,
        cliDispatchFn: async (o) => {
          cliCalls.push(o);
          return { ok: true, response: "[rejected]\n1. [unit:mod-b] src/b.js:1 export name should be BEE", model: "verifier-env", sessionId: "sess-verify" };
        },
      },
    );
    assert.equal(dispatched.ok, false);
    assert.equal(dispatched.stage, "rework_required");
    assert.equal(cliCalls[0].hard, true);
    assert.equal(cliCalls[0].model, "verifier-env");
    const verifyOrder = readFileSync(cliCalls[0]["prompt-file"], "utf8");
    assert.match(verifyOrder, /\[unit\] mod-a/);
    assert.match(verifyOrder, /\+export const A = 1;/);
    const rejectedHead = readWave().verification.units["mod-b"].headSha;
    assert.equal(integrateWave({ plan: planFile, wave: "w1" }, inspect).stage, "verify_required");

    const rework = await reworkWave({ plan: planFile, wave: "w1" }, deps);
    assert.equal(rework.ok, true);
    assert.equal(rework.stage, "rework_dispatched");
    assert.equal(rework.round, 1);
    assert.equal(rework.maxRounds, MAX_REWORK_ROUNDS);
    assert.deepEqual(rework.units.map((u) => u.unitId), ["mod-b"]);
    const reworkOrder = readFileSync(cliCalls.at(-1)["prompt-file"], "utf8");
    assert.match(reworkOrder, /export name should be BEE/);
    assert.match(reworkOrder, /\[rework:1\] \[unit:verify-loop\/mod-b\]/);
    assert.ok(reworkOrder.includes(`git reset --hard ${rejectedHead}`));
    assert.deepEqual(readWave().rework.supersededHeads, { "mod-b": [rejectedHead] });
    assert.equal(readWave().verification.status, "rework_dispatched");
    assert.equal(listGitWorktrees(repo).length, 3);

    const repeated = await reworkWave({ plan: planFile, wave: "w1" }, { ...deps, cliDispatchFn: async () => { throw new Error("must not dispatch"); } });
    assert.equal(repeated.ok, false);

    writeFiles(wtB.wtPath, { "src/b.js": "export const BEE = 1;\n" });
    gitIn(wtB.wtPath, "add", ".");
    gitIn(wtB.wtPath, "commit", "-m", `fix: rework [rework:1] ${unitCommitTag("verify-loop", "mod-b")}`);
    const reworkedHead = gitIn(wtB.wtPath, "rev-parse", "HEAD");

    const accepted = await verifyWave({ plan: planFile, wave: "w1" }, deps);
    assert.equal(accepted.stage, "verified");
    assert.equal(accepted.verification.status, "accepted");
    assert.equal(accepted.verification.units["mod-b"].headSha, reworkedHead);
    assert.equal(cliCalls.at(-1).cwd, realpathSync(wtA.wtPath));
    assert.match(readFileSync(cliCalls.at(-1)["prompt-file"], "utf8"), /\[unit\] mod-b[\s\S]*\+export const BEE = 1;/);

    const integrated = integrateWave({ plan: planFile, wave: "w1" }, inspect);
    assert.equal(integrated.stage, "integrated");
    assert.equal(integrated.verifySkipped, false);
    assert.equal(readFileSync(join(repo, "src/b.js"), "utf8"), "export const BEE = 1;\n");
    assert.equal(listGitWorktrees(repo).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verifyWave preflight: an out-of-scope write dispatches no review, returns a failing report and marks the wave rework_needed", async () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const plan = {
      planId: "verify-preflight",
      date: "2026-11-28",
      waves: [{
        id: "w1",
        singleUnitReason: "micro-fix",
        singleUnitNote: "Single-file micro change for the preflight test",
        units: [sampleUnit("mod-a", "src/a.js")],
      }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    makeUnitWorktree(git, baseHead, join(root, "wts", "aaaa1111"), "taskhand/aaaa1111", "verify-preflight", "mod-a", {
      "src/a.js": "export const A = 1;\n",
      "src/sneaky.js": "bad\n",
    });
    let verifierRuns = 0;
    const res = await verifyWave({ plan: planFile, wave: "w1" }, {
      repoRoot: repo,
      stateDir,
      lint: noLint,
      env: {},
      cliDispatchFn: async () => {
        verifierRuns++;
        return { ok: true, response: "[accepted]" };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.stage, "verify");
    assert.equal(res.units[0].stage, "scope_violation");
    assert.deepEqual(res.units[0].outOfScope, ["src/sneaky.js"]);
    assert.equal(verifierRuns, 0);
    const st = waveStatus({ plan: planFile }, { repoRoot: repo, stateDir });
    assert.equal(st.waves[0].status, "rework_needed");
    assert.equal(st.waves[0].verification, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verify receipts: no orphan verdicts, verdict-file equals verdict, missing mark is invalid, dispatch failure is reported, merged waves are closed", async () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const plan = {
      planId: "verdict-record",
      date: "2026-11-28",
      waves: [{ id: "w1", units: [sampleUnit("mod-a", "src/a.js"), sampleUnit("mod-b", "src/b.js")] }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const wtDir = join(root, "wts");
    const deps = { repoRoot: repo, stateDir, lint: noLint, env: {}, cliDispatchFn: async () => ({ ok: true, response: "[accepted]" }) };
    const readVerification = () =>
      JSON.parse(readFileSync(join(stateDir, "verdict-record.state.json"), "utf8")).waves.w1.verification;

    makeUnitWorktree(git, baseHead, join(wtDir, "aaaa1111"), "taskhand/aaaa1111", "verdict-record", "mod-a", { "src/a.js": "export const A = 1;\n" });
    makeUnitWorktree(git, baseHead, join(wtDir, "bbbb2222"), "taskhand/bbbb2222", "verdict-record", "mod-b", { "src/b.js": "export const B = 1;\n" });

    const orphan = await verifyWave({ plan: planFile, wave: "w1", verdict: "[accepted]" }, deps);
    assert.equal(orphan.ok, false);
    assert.equal(orphan.stage, "check");
    assert.match(orphan.problems.join("\n"), /no dispatched review/);

    await verifyWave({ plan: planFile, wave: "w1" }, deps);
    const verdictFile = join(root, "verdict.md");
    writeFileSync(verdictFile, "Review:\n[rejected]\n1. [unit:mod-a] src/a.js:1 export name should be AA\n");
    const byFile = await verifyWave({ plan: planFile, wave: "w1", "verdict-file": verdictFile }, deps);
    assert.equal(byFile.stage, "rework_required");
    assert.deepEqual(readVerification().verdict.fixes, [{ index: 1, unitId: "mod-a", text: "src/a.js:1 export name should be AA" }]);

    const invalid = await verifyWave({ plan: planFile, wave: "w1", verdict: "[accepted]\n[rejected]" }, deps);
    assert.equal(invalid.stage, "verdict_invalid");
    assert.equal(readVerification().status, "invalid");
    assert.match(readVerification().verdict.reason, /both/i);

    const noMark = await verifyWave({ plan: planFile, wave: "w1" }, {
      ...deps,
      cliDispatchFn: async () => ({ ok: true, response: "looks fine" }),
    });
    assert.equal(noMark.stage, "verdict_invalid");
    assert.match(noMark.verification.verdict.reason, /Missing/i);

    const crashed = await verifyWave({ plan: planFile, wave: "w1" }, {
      ...deps,
      cliDispatchFn: async () => ({ ok: false, error: "no API key" }),
    });
    assert.equal(crashed.ok, false);
    assert.equal(crashed.stage, "verify_dispatch");
    assert.equal(crashed.verification.status, "failed");
    assert.equal(crashed.verification.error, "no API key");

    await verifyWave({ plan: planFile, wave: "w1", verdict: "[accepted]" }, deps);
    assert.equal(integrateWave({ plan: planFile, wave: "w1" }, { repoRoot: repo, stateDir, lint: noLint }).stage, "integrated");
    const closed = await verifyWave({ plan: planFile, wave: "w1", verdict: "[rejected]" }, deps);
    assert.equal(closed.ok, false);
    assert.match(closed.problems.join("\n"), /already merged/);

    const relaunched = await verifyWave({ plan: planFile, wave: "w1" }, deps);
    assert.equal(relaunched.ok, false);
    assert.equal(relaunched.stage, "check");
    assert.match(relaunched.problems.join("\n"), /already merged; no review needed/);
    assert.equal(waveStatus({ plan: planFile }, { repoRoot: repo, stateDir }).waves[0].status, "integrated");

    await assert.rejects(() => verifyWave({ plan: planFile, wave: "w1", verdict: true }, deps), /--verdict needs/);
    await assert.rejects(
      () => verifyWave({ plan: planFile, wave: "w1", "verdict-file": join(root, "missing.md") }, deps),
      /--verdict-file must/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reworkWave: round 2 still reworks automatically, round 3 hands off to a human, and non-rejected or unknown-unit verdicts never dispatch", async () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const plan = {
      planId: "takeover-demo",
      date: "2026-11-28",
      waves: [{
        id: "w1",
        singleUnitReason: "micro-fix",
        singleUnitNote: "Single-file micro change for the takeover test",
        units: [sampleUnit("mod-a", "src/a.js")],
      }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const rejectedFix = (unitId) => ({
      verdict: "rejected",
      accepted: false,
      fixes: [{ index: 1, unitId, text: "src/a.js:1 add boundary assertions" }],
      reason: null,
    });
    const seed = (wave) => {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, "takeover-demo.state.json"),
        JSON.stringify({ planId: "takeover-demo", waves: { w1: { status: "dispatched", baseHead, reports: [], ...wave } } }, null, 2),
      );
    };
    let dispatches = 0;
    const deps = {
      repoRoot: repo,
      stateDir,
      wtRoot: join(root, "wt"),
      lint: noLint,
      env: {},
      cliDispatchFn: async () => {
        dispatches++;
        return { ok: true, model: "worker-env", sessionId: `sess-${dispatches}` };
      },
    };
    const run = () => reworkWave({ plan: planFile, wave: "w1" }, deps);

    seed({
      rework: { round: 1, supersededHeads: { "mod-a": ["b".repeat(40)] } },
      verification: { status: "rejected", attempt: 2, units: { "mod-a": { headSha: "a".repeat(40) } }, verdict: rejectedFix("mod-a") },
    });
    const second = await run();
    assert.equal(second.ok, true);
    assert.equal(second.round, 2);
    assert.equal(dispatches, 1);
    assert.deepEqual(JSON.parse(readFileSync(join(stateDir, "takeover-demo.state.json"), "utf8")).waves.w1.rework.supersededHeads, {
      "mod-a": ["b".repeat(40), "a".repeat(40)],
    });

    seed({
      rework: { round: MAX_REWORK_ROUNDS, supersededHeads: {} },
      verification: { status: "rejected", attempt: 3, units: { "mod-a": { headSha: "a".repeat(40) } }, verdict: rejectedFix("mod-a") },
    });
    const takeover = await run();
    assert.equal(takeover.ok, false);
    assert.equal(takeover.stage, "takeover_required");
    assert.equal(takeover.takeoverRequired, true);
    assert.equal(takeover.round, MAX_REWORK_ROUNDS + 1);
    assert.equal(dispatches, 1);

    seed({ verification: { status: "accepted", attempt: 1, units: {}, verdict: { verdict: "accepted", accepted: true, fixes: [], reason: null } } });
    const accepted = await run();
    assert.equal(accepted.ok, false);
    assert.equal(accepted.stage, "check");
    assert.match(accepted.problems.join("\n"), /no rejected review verdict/);

    seed({ verification: { status: "rejected", attempt: 1, units: {}, verdict: rejectedFix("ghost") } });
    const ghost = await run();
    assert.equal(ghost.ok, false);
    assert.equal(ghost.stage, "check");
    assert.deepEqual(ghost.unknownUnitIds, ["ghost"]);
    assert.equal(dispatches, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("integrate verify gate: a late unit commit returns verify_stale, and --skip-verify bypasses the gate with verifySkipped set", async () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const plan = {
      planId: "stale-gate",
      date: "2026-11-28",
      waves: [{
        id: "w1",
        singleUnitReason: "micro-fix",
        singleUnitNote: "Single-file micro change for the gate test",
        units: [sampleUnit("mod-a", "src/a.js")],
      }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const wt = makeUnitWorktree(git, baseHead, join(root, "wts", "aaaa1111"), "taskhand/aaaa1111", "stale-gate", "mod-a", { "src/a.js": "export const A = 1;\n" });
    const inspect = { repoRoot: repo, stateDir, lint: noLint };
    const integrate = (extra = {}) => integrateWave({ plan: planFile, wave: "w1", ...extra }, inspect);

    const missing = integrate();
    assert.equal(missing.ok, false);
    assert.equal(missing.stage, "verify_required");
    assert.equal(missing.verification, null);

    const verified = await verifyWave({ plan: planFile, wave: "w1" }, {
      ...inspect,
      env: {},
      cliDispatchFn: async () => ({ ok: true, response: "[accepted]" }),
    });
    assert.equal(verified.stage, "verified");

    writeFiles(wt.wtPath, { "src/a.js": "export const A = 2;\n" });
    gitIn(wt.wtPath, "add", ".");
    gitIn(wt.wtPath, "commit", "-m", `feat: late change ${unitCommitTag("stale-gate", "mod-a")}`);
    const stale = integrate();
    assert.equal(stale.ok, false);
    assert.equal(stale.stage, "verify_stale");
    assert.deepEqual(stale.staleUnits, ["mod-a"]);
    assert.equal(existsSync(join(repo, "src/a.js")), false);

    const skipped = integrate({ "skip-verify": true });
    assert.equal(skipped.stage, "integrated");
    assert.equal(skipped.verifySkipped, true);
    assert.equal(readFileSync(join(repo, "src/a.js"), "utf8"), "export const A = 2;\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("multi-round rework cleanup removes superseded, intermediate and final worktrees while unrelated worktrees and branches survive", async () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const plan = {
      planId: "rework-cleanup",
      date: "2026-11-28",
      waves: [{ id: "w1", units: [sampleUnit("mod-a", "src/a.js"), sampleUnit("mod-b", "src/b.js")] }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const wtRoot = join(root, "wt");
    const wtA = makeUnitWorktree(git, baseHead, dispatchPath(wtRoot, repo, "rework-cleanup", "mod-a"), branchFor("rework-cleanup", "mod-a"), "rework-cleanup", "mod-a", { "src/a.js": "export const A = 1;\n" });
    const wtB = makeUnitWorktree(git, baseHead, dispatchPath(wtRoot, repo, "rework-cleanup", "mod-b"), branchFor("rework-cleanup", "mod-b"), "rework-cleanup", "mod-b", { "src/b.js": "export const B = 1;\n" });
    const wtOther = makeUnitWorktree(git, baseHead, join(root, "other"), "taskhand/other-plan", "other-plan", "other-unit", { "src/other.js": "export const OTHER = 1;\n" });
    let response = "[accepted]";
    const cliDispatchFn = async () => ({ ok: true, response, model: "verifier-env" });
    const deps = { repoRoot: repo, stateDir, wtRoot, lint: noLint, env: {}, cliDispatchFn };
    const inspect = { repoRoot: repo, stateDir, lint: noLint };
    const waveOpts = { plan: planFile, wave: "w1" };
    const readWave = () => JSON.parse(readFileSync(join(stateDir, "rework-cleanup.state.json"), "utf8")).waves.w1;
    const verifyTaskFile = join(stateDir, "rework-cleanup", "w1-verify.task.md");

    response = "[rejected]\n1. [unit:mod-b] src/b.js:1 export name should be BEE";
    const firstReject = await verifyWave(waveOpts, deps);
    assert.equal(firstReject.stage, "rework_required");
    const roundOne = await reworkWave(waveOpts, deps);
    assert.equal(roundOne.round, 1);
    assert.deepEqual(readWave().rework.superseded["mod-b"], [
      { headSha: wtB.head, worktreePath: realpathSync(wtB.wtPath), branch: branchFor("rework-cleanup", "mod-b") },
    ]);

    writeFiles(wtB.wtPath, { "src/b.js": "export const BEE = 1;\n" });
    gitIn(wtB.wtPath, "add", ".");
    gitIn(wtB.wtPath, "commit", "-m", `fix: rework [rework:1] ${unitCommitTag("rework-cleanup", "mod-b")}`);
    const round1Head = gitIn(wtB.wtPath, "rev-parse", "HEAD");
    response = "[rejected]\n1. [unit:mod-b] src/b.js:1 still should be BEE";
    const secondReject = await verifyWave(waveOpts, deps);
    assert.equal(secondReject.stage, "rework_required");
    const roundTwo = await reworkWave(waveOpts, deps);
    assert.equal(roundTwo.round, 2);
    assert.deepEqual(readWave().rework.supersededHeads["mod-b"], [wtB.head, round1Head]);

    writeFiles(wtB.wtPath, { "src/b.js": "export const BEE = 2;\n" });
    gitIn(wtB.wtPath, "add", ".");
    gitIn(wtB.wtPath, "commit", "-m", `fix: rework [rework:2] ${unitCommitTag("rework-cleanup", "mod-b")}`);
    response = "[accepted]\n1. all checkpoints pass";
    const accepted = await verifyWave(waveOpts, deps);
    assert.equal(accepted.stage, "verified");
    assert.equal(existsSync(verifyTaskFile), true);

    const kept = integrateWave({ ...waveOpts, base: baseHead, "no-cleanup": true }, inspect);
    assert.equal(kept.stage, "integrated");
    assert.deepEqual(kept.cleanedSuperseded, []);
    for (const path of [wtA.wtPath, wtB.wtPath, wtOther.wtPath, verifyTaskFile]) {
      assert.equal(existsSync(path), true, path);
    }

    const cleaned = integrateWave({ ...waveOpts, base: baseHead }, inspect);
    assert.equal(cleaned.stage, "integrated");
    for (const path of [wtA.wtPath, wtB.wtPath]) assert.equal(existsSync(path), false, path);
    assert.equal(existsSync(wtOther.wtPath), true);
    assert.equal(existsSync(verifyTaskFile), false);
    assert.equal(git("branch", "--list", branchFor("rework-cleanup", "mod-a")), "");
    assert.equal(git("branch", "--list", branchFor("rework-cleanup", "mod-b")), "");
    assert.match(git("branch", "--list", "taskhand/other-plan"), /taskhand\/other-plan/);
    assert.equal(listGitWorktrees(repo).length, 2);
    assert.equal(readFileSync(join(repo, "src/b.js"), "utf8"), "export const BEE = 2;\n");
    assert.equal(readFileSync(join(repo, "src/a.js"), "utf8"), "export const A = 1;\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("superseded cleanup targets only ownership-confirmed worktrees; a same-SHA unrelated worktree, reused path and advanced branch are kept", () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const planId = "superseded-safety";
    const plan = {
      planId,
      date: "2026-11-28",
      waves: [{
        id: "w1",
        singleUnitReason: "micro-fix",
        singleUnitNote: "Single-file micro change for the cleanup safety test",
        units: [sampleUnit("mod-a", "src/a.js")],
      }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const wtDir = join(root, "wts");
    const cur = makeUnitWorktree(git, baseHead, join(wtDir, "curr1111"), "taskhand/curr1111", planId, "mod-a", { "src/a.js": "export const A = 'current';\n" });
    const old = makeUnitWorktree(git, baseHead, join(wtDir, "oldd1111"), "taskhand/oldd1111", planId, "mod-a", { "src/a.js": "export const A = 'old';\n" });
    const oldReal = realpathSync(old.wtPath);
    const unrelatedPath = join(wtDir, "same-sha");
    git("worktree", "add", "-b", "other/same-sha", unrelatedPath, old.head);
    const reused = makeUnitWorktree(git, baseHead, join(wtDir, "reused2222"), "taskhand/reused2222", planId, "mod-x", { "src/x.js": "export const X = 1;\n" });
    const adv = makeUnitWorktree(git, baseHead, join(wtDir, "advv3333"), "taskhand/advv3333", planId, "mod-y", { "src/y.js": "export const Y = 1;\n" });
    writeFiles(adv.wtPath, { "src/y.js": "export const Y = 2;\n" });
    gitIn(adv.wtPath, "add", ".");
    gitIn(adv.wtPath, "commit", "-m", "chore: advance superseded branch");
    git("worktree", "remove", "--force", adv.wtPath);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, `${planId}.state.json`),
      JSON.stringify(
        {
          planId,
          waves: {
            w1: {
              status: "dispatched",
              baseHead,
              units: { "mod-a": { worktreePath: realpathSync(cur.wtPath), branch: "taskhand/curr1111", headSha: cur.head } },
              reports: [{ unitId: "mod-a", headSha: cur.head }],
              rework: {
                round: 1,
                supersededHeads: { "mod-a": [old.head], "mod-x": [old.head], "mod-y": [adv.head] },
                superseded: {
                  "mod-a": [{ headSha: old.head, worktreePath: oldReal, branch: "taskhand/oldd1111" }],
                  "mod-x": [{ headSha: old.head, worktreePath: realpathSync(reused.wtPath), branch: "taskhand/gone3333" }],
                  "mod-y": [{ headSha: adv.head, worktreePath: null, branch: "taskhand/advv3333" }],
                },
              },
              verification: {
                status: "accepted",
                attempt: 1,
                units: { "mod-a": { headSha: cur.head } },
                verdict: { verdict: "accepted", accepted: true, fixes: [], reason: null },
              },
            },
          },
        },
        null,
        2,
      ),
    );

    const res = integrateWave({ plan: planFile, wave: "w1", base: baseHead }, { repoRoot: repo, stateDir, lint: noLint });
    assert.equal(res.ok, true);
    assert.equal(res.stage, "integrated");
    assert.deepEqual(res.cleanedSuperseded, [
      { unitId: "mod-a", headShas: [old.head], worktreePath: oldReal, branch: "taskhand/oldd1111" },
    ]);
    assert.deepEqual(res.cleanupPending, []);
    assert.equal(existsSync(old.wtPath), false);
    assert.equal(git("branch", "--list", "taskhand/oldd1111"), "");
    assert.equal(existsSync(cur.wtPath), false);
    assert.equal(git("branch", "--list", "taskhand/curr1111"), "");
    assert.equal(existsSync(unrelatedPath), true);
    assert.equal(gitIn(unrelatedPath, "rev-parse", "HEAD"), old.head);
    assert.match(git("branch", "--list", "other/same-sha"), /other\/same-sha/);
    assert.equal(existsSync(reused.wtPath), true);
    assert.equal(readFileSync(join(reused.wtPath, "src/x.js"), "utf8"), "export const X = 1;\n");
    assert.match(git("branch", "--list", "taskhand/reused2222"), /taskhand\/reused2222/);
    assert.match(git("branch", "--list", "taskhand/advv3333"), /taskhand\/advv3333/);
    assert.equal(readFileSync(join(repo, "src/a.js"), "utf8"), "export const A = 'current';\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup failures are reported honestly: locked worktrees are not claimed cleaned and retry succeeds after unlock", () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const planId = "superseded-locked";
    const plan = {
      planId,
      date: "2026-11-28",
      waves: [{
        id: "w1",
        singleUnitReason: "micro-fix",
        singleUnitNote: "Single-file micro change for the locked cleanup test",
        units: [sampleUnit("mod-a", "src/a.js")],
      }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const wtDir = join(root, "wts");
    const cur = makeUnitWorktree(git, baseHead, join(wtDir, "curr2222"), "taskhand/curr2222", planId, "mod-a", { "src/a.js": "export const A = 'current';\n" });
    const old = makeUnitWorktree(git, baseHead, join(wtDir, "oldd2222"), "taskhand/oldd2222", planId, "mod-a", { "src/a.js": "export const A = 'old';\n" });
    const oldReal = realpathSync(old.wtPath);
    git("worktree", "lock", old.wtPath);
    git("worktree", "lock", cur.wtPath);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, `${planId}.state.json`),
      JSON.stringify(
        {
          planId,
          waves: {
            w1: {
              status: "dispatched",
              baseHead,
              units: { "mod-a": { worktreePath: realpathSync(cur.wtPath), branch: "taskhand/curr2222", headSha: cur.head } },
              reports: [{ unitId: "mod-a", headSha: cur.head }],
              rework: {
                round: 1,
                supersededHeads: { "mod-a": [old.head] },
                superseded: { "mod-a": [{ headSha: old.head, worktreePath: oldReal, branch: "taskhand/oldd2222" }] },
              },
              verification: {
                status: "accepted",
                attempt: 1,
                units: { "mod-a": { headSha: cur.head } },
                verdict: { verdict: "accepted", accepted: true, fixes: [], reason: null },
              },
            },
          },
        },
        null,
        2,
      ),
    );
    const inspect = { repoRoot: repo, stateDir, lint: noLint };
    const failed = integrateWave({ plan: planFile, wave: "w1", base: baseHead }, inspect);
    assert.equal(failed.ok, false);
    assert.equal(failed.stage, "cleanup_pending");
    assert.deepEqual(failed.cleanedSuperseded, []);
    assert.equal(failed.cleanupPending.length, 2);
    const [pending] = failed.cleanupPending;
    assert.equal(pending.worktreePath, oldReal);
    assert.equal(pending.branch, "taskhand/oldd2222");
    assert.match(pending.failures.find((f) => f.target === "worktree").error, /locked/i);
    assert.equal(existsSync(old.wtPath), true);
    assert.match(git("branch", "--list", "taskhand/oldd2222"), /taskhand\/oldd2222/);
    assert.equal(existsSync(cur.wtPath), true);
    assert.match(failed.cleanupPending[1].failures[0].error, /locked/i);
    assert.equal(readFileSync(join(repo, "src/a.js"), "utf8"), "export const A = 'current';\n");

    git("worktree", "unlock", old.wtPath);
    git("worktree", "unlock", cur.wtPath);
    const retried = integrateWave({ plan: planFile, wave: "w1", base: baseHead, commits: `mod-a=${cur.head}` }, inspect);
    assert.equal(retried.ok, true);
    assert.equal(retried.stage, "integrated");
    assert.deepEqual(retried.cleanedSuperseded.map((entry) => entry.worktreePath), [oldReal]);
    assert.deepEqual(retried.cleanupPending, []);
    assert.equal(existsSync(old.wtPath), false);
    assert.equal(existsSync(cur.wtPath), false);
    assert.equal(git("branch", "--list", "taskhand/oldd2222"), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup protects nested repositories and untracked files in old and final worktrees, then resumes", async () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const planId = "superseded-dirty";
    const plan = {
      planId,
      date: "2026-11-28",
      waves: [{
        id: "w1",
        singleUnitReason: "micro-fix",
        singleUnitNote: "Single-file micro change for the dirty cleanup test",
        units: [sampleUnit("mod-a", "src/a.js")],
      }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const wtDir = join(root, "wts");
    const cur = makeUnitWorktree(git, baseHead, join(wtDir, "curr3333"), "taskhand/curr3333", planId, "mod-a", { "src/a.js": "export const A = 'current';\n" });
    const old = makeUnitWorktree(git, baseHead, join(wtDir, "oldd3333"), "taskhand/oldd3333", planId, "mod-a", { "src/a.js": "export const A = 'old';\n" });
    const oldReal = realpathSync(old.wtPath);
    const { root: wikiRoot, git: wikiGit } = initTempGitRepo();
    try {
      for (const [worktree, branch] of [[old.wtPath, "taskhand/wiki-old"], [cur.wtPath, "taskhand/wiki-current"]]) {
        const nested = join(worktree, "dist", "wiki");
        mkdirSync(dirname(nested), { recursive: true });
        wikiGit("worktree", "add", "-b", branch, nested);
        writeFiles(nested, { "dist/scratch.txt": "wip\n" });
        assert.equal(gitIn(worktree, "status", "--porcelain"), "");
      }
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, `${planId}.state.json`),
        JSON.stringify(
          {
            planId,
            waves: {
              w1: {
                status: "dispatched",
                baseHead,
                units: { "mod-a": { worktreePath: realpathSync(cur.wtPath), branch: "taskhand/curr3333", headSha: cur.head } },
                reports: [{ unitId: "mod-a", headSha: cur.head }],
                rework: {
                  round: 1,
                  supersededHeads: { "mod-a": [old.head] },
                  superseded: { "mod-a": [{ headSha: old.head, worktreePath: oldReal, branch: "taskhand/oldd3333" }] },
                },
                verification: {
                  status: "accepted",
                  attempt: 1,
                  units: { "mod-a": { headSha: cur.head } },
                  verdict: { verdict: "accepted", accepted: true, fixes: [], reason: null },
                },
              },
            },
          },
          null,
          2,
        ),
      );
      const readWave = () => JSON.parse(readFileSync(join(stateDir, `${planId}.state.json`), "utf8")).waves.w1;
      const inspect = { repoRoot: repo, stateDir, lint: noLint };

      const failed = integrateWave({ plan: planFile, wave: "w1", base: baseHead }, inspect);
      assert.equal(failed.ok, false);
      assert.equal(failed.stage, "cleanup_pending");
      assert.equal(failed.cleanupPending.length, 2);
      const [pending] = failed.cleanupPending;
      assert.equal(pending.worktreePath, oldReal);
      assert.match(pending.failures.find((f) => f.target === "worktree").error, /dist\/wiki/);
      assert.equal(existsSync(old.wtPath), true);
      for (const worktree of [old.wtPath, cur.wtPath]) {
        assert.equal(readFileSync(join(worktree, "dist", "wiki", "dist", "scratch.txt"), "utf8"), "wip\n");
      }
      assert.equal(readWave().status, "cleanup_pending");
      assert.equal(readWave().cleanupPending.length, 2);
      assert.equal(readFileSync(join(repo, "src/a.js"), "utf8"), "export const A = 'current';\n");
      const closed = await verifyWave({ plan: planFile, wave: "w1", verdict: "[rejected]" }, inspect);
      assert.equal(closed.ok, false);
      assert.equal(closed.stage, "check");
      assert.match(closed.problems.join("\n"), /already merged/);

      for (const worktree of [old.wtPath, cur.wtPath]) {
        const nested = join(worktree, "dist", "wiki");
        rmSync(join(nested, "dist", "scratch.txt"));
        wikiGit("worktree", "remove", nested);
      }
      writeFiles(old.wtPath, { "scratch.txt": "ordinary untracked file\n" });
      const blocked = integrateWave({ plan: planFile, wave: "w1" }, inspect);
      assert.equal(blocked.stage, "cleanup_pending");
      assert.equal(blocked.cleanupPending.length, 1);
      assert.equal(readFileSync(join(old.wtPath, "scratch.txt"), "utf8"), "ordinary untracked file\n");
      rmSync(join(old.wtPath, "scratch.txt"));
      const retried = integrateWave({ plan: planFile, wave: "w1", base: baseHead }, inspect);
      assert.equal(retried.ok, true);
      assert.equal(retried.stage, "integrated");
      assert.equal(retried.resumedCleanup, true);
      assert.deepEqual(retried.cleanedSuperseded.map((entry) => entry.worktreePath), [oldReal]);
      assert.deepEqual(retried.cleanupPending, []);
      assert.equal(retried.mergedHead, failed.mergedHead);
      assert.equal(existsSync(old.wtPath), false);
      assert.equal(git("branch", "--list", "taskhand/oldd3333"), "");
      assert.equal(readWave().status, "integrated");
      assert.deepEqual(readWave().cleanupPending, []);
    } finally {
      rmSync(wikiRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scope fallback checks dirty state and RUBRICs in an unmarked unit worktree while keeping unconfirmed worktrees", () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const worktree = join(root, "unmarked");
    const file = "src/contract.js";
    git("worktree", "add", "-b", "scratch/unmarked", worktree);
    writeFiles(worktree, { [file]: "export const VERSION = 2;\n" });
    gitIn(worktree, "add", file);
    gitIn(worktree, "commit", "-m", "change contract version");
    const headSha = gitIn(worktree, "rev-parse", "HEAD");
    const planId = "scope-rubric";
    const planFile = join(root, "plan.json");
    const stateDir = join(root, "state");
    const unit = sampleUnit("contract", file, {
      rubrics: [{ label: "check the committed version", run: `test "$(cat ${file})" = 'export const VERSION = 2;'` }],
    });
    writeFileSync(planFile, JSON.stringify({
      planId,
      date: "2026-11-28",
      waves: [{ id: "w1", singleUnitReason: "micro-fix", singleUnitNote: "Single-file version assertion", units: [unit] }],
    }));
    mkdirSync(stateDir);
    writeFileSync(join(stateDir, `${planId}.state.json`), JSON.stringify({
      planId,
      waves: { w1: { baseHead, verification: { status: "accepted", units: { contract: { headSha } } } } },
    }));
    const opts = { plan: planFile, wave: "w1" };
    const deps = { repoRoot: repo, stateDir, lint: noLint };
    writeFiles(worktree, { "in-progress.txt": "keep me\n" });
    assert.equal(integrateWave(opts, deps).units[0].stage, "dirty_worktree");
    assert.equal(git("rev-parse", "HEAD"), baseHead);
    rmSync(join(worktree, "in-progress.txt"));

    const result = integrateWave(opts, deps);
    assert.equal(result.stage, "integrated");
    assert.equal(result.units[0].worktreePath, null);
    assert.equal(result.units[0].rubrics[0].ok, true);
    assert.equal(readFileSync(join(repo, file), "utf8"), "export const VERSION = 2;\n");
    assert.equal(existsSync(worktree), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--commits ownership binds only the unit's own worktree even when an unrelated same-SHA worktree sorts first", () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const planId = "commit-ownership";
    const plan = {
      planId,
      date: "2026-11-28",
      waves: [{
        id: "w1",
        singleUnitReason: "micro-fix",
        singleUnitNote: "Single-file micro change for commit ownership",
        units: [sampleUnit("mod-a", "src/a.js")],
      }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const wtDir = join(root, "wts");
    const tagged = makeUnitWorktree(git, baseHead, join(wtDir, "zzz-tagged"), "taskhand/zzz-tagged", planId, "mod-a", { "src/a.js": "export const A = 1;\n" });
    const unrelatedPath = join(wtDir, "aaa-same-sha");
    git("worktree", "add", "-b", "taskhand/same-sha", unrelatedPath, tagged.head);
    const taggedReal = realpathSync(tagged.wtPath);
    const order = listGitWorktrees(repo).map((wt) => wt.path);
    assert.ok(order.indexOf(realpathSync(unrelatedPath)) < order.indexOf(taggedReal));
    mkdirSync(stateDir, { recursive: true });
    const stateFile = join(stateDir, `${planId}.state.json`);
    const savedWave = {
      status: "dispatched",
      baseHead,
      units: {},
      verification: { status: "accepted", units: { "mod-a": { headSha: tagged.head } } },
    };
    const saveWave = () => writeFileSync(stateFile, JSON.stringify({ planId, waves: { w1: savedWave } }));
    const opts = { plan: planFile, wave: "w1", base: baseHead, commits: `mod-a=${tagged.head}` };
    const deps = { repoRoot: repo, stateDir, lint: noLint };
    saveWave();
    const blocked = integrateWave(opts, deps);
    assert.equal(blocked.units[0].stage, "ambiguous_worktree");
    assert.equal(git("rev-parse", "HEAD"), baseHead);
    assert.equal(existsSync(tagged.wtPath), true);
    assert.equal(existsSync(unrelatedPath), true);

    savedWave.units["mod-a"] = { worktreePath: taggedReal };
    saveWave();
    const res = integrateWave(opts, deps);
    assert.equal(res.ok, true);
    assert.equal(res.stage, "integrated");
    assert.equal(res.units[0].worktreePath, taggedReal);
    assert.equal(res.units[0].branch, "taskhand/zzz-tagged");
    assert.equal(existsSync(unrelatedPath), true);
    assert.match(git("branch", "--list", "taskhand/same-sha"), /taskhand\/same-sha/);
    assert.equal(existsSync(tagged.wtPath), false);
    assert.equal(git("branch", "--list", "taskhand/zzz-tagged"), "");
    assert.equal(readFileSync(join(repo, "src/a.js"), "utf8"), "export const A = 1;\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy state with only supersededHeads cleans the confirmable old worktree, keeps unknown ones and reports cleanup_pending", () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const planId = "state-only-heads";
    const plan = {
      planId,
      date: "2026-11-28",
      waves: [{
        id: "w1",
        singleUnitReason: "micro-fix",
        singleUnitNote: "Single-file micro change for legacy state",
        units: [sampleUnit("mod-a", "src/a.js")],
      }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const wtDir = join(root, "wts");
    const cur = makeUnitWorktree(git, baseHead, join(wtDir, "curr4444"), "taskhand/curr4444", planId, "mod-a", { "src/a.js": "export const A = 'current';\n" });
    const old = makeUnitWorktree(git, baseHead, join(wtDir, "oldd4444"), "taskhand/oldd4444", planId, "mod-a", { "src/a.js": "export const A = 'old';\n" });
    const oldReal = realpathSync(old.wtPath);
    const orphanPath = join(wtDir, "orphan4444");
    git("worktree", "add", "-b", "scratch/keep", orphanPath, baseHead);
    writeFiles(orphanPath, { "src/scratch.js": "export const SCRATCH = 1;\n" });
    gitIn(orphanPath, "add", ".");
    gitIn(orphanPath, "commit", "-m", "chore: scratch without unit tag");
    const orphanHead = gitIn(orphanPath, "rev-parse", "HEAD");
    const orphanReal = realpathSync(orphanPath);
    const ambiguous = makeUnitWorktree(git, baseHead, join(wtDir, "ambiguous-one"), "taskhand/ambiguous-one", planId, "mod-a", { "src/a.js": "export const A = 'ambiguous';\n" });
    const ambiguousPath = join(wtDir, "ambiguous-two");
    git("worktree", "add", "-b", "taskhand/ambiguous-two", ambiguousPath, ambiguous.head);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, `${planId}.state.json`),
      JSON.stringify(
        {
          planId,
          waves: {
            w1: {
              status: "dispatched",
              baseHead,
              units: { "mod-a": { worktreePath: realpathSync(cur.wtPath), branch: "taskhand/curr4444", headSha: cur.head } },
              reports: [{ unitId: "mod-a", headSha: cur.head }],
              rework: { round: 1, supersededHeads: { "mod-a": [old.head, ambiguous.head], "mod-z": [orphanHead] } },
              verification: {
                status: "accepted",
                attempt: 1,
                units: { "mod-a": { headSha: cur.head } },
                verdict: { verdict: "accepted", accepted: true, fixes: [], reason: null },
              },
            },
          },
        },
        null,
        2,
      ),
    );
    const readWave = () => JSON.parse(readFileSync(join(stateDir, `${planId}.state.json`), "utf8")).waves.w1;
    const inspect = { repoRoot: repo, stateDir, lint: noLint };

    const res = integrateWave({ plan: planFile, wave: "w1", base: baseHead }, inspect);
    assert.equal(res.ok, false);
    assert.equal(res.stage, "cleanup_pending");
    assert.deepEqual(res.cleanedSuperseded.map((entry) => entry.worktreePath), [oldReal]);
    assert.equal(res.cleanupPending.length, 3);
    const pending = res.cleanupPending.find((entry) => entry.worktreePath === orphanReal);
    assert.equal(pending.worktreePath, orphanReal);
    assert.equal(pending.branch, "scratch/keep");
    assert.match(pending.failures[0].error, /cannot confirm ownership/);
    assert.equal(existsSync(old.wtPath), false);
    assert.equal(existsSync(orphanPath), true);
    assert.equal(git("branch", "--list", "taskhand/oldd4444"), "");
    assert.match(git("branch", "--list", "scratch/keep"), /scratch\/keep/);
    assert.equal(readWave().status, "cleanup_pending");
    assert.equal(readWave().cleanupPending.length, 3);

    const latePath = join(wtDir, "late-unrelated");
    git("worktree", "add", "-b", "taskhand/late-unrelated", latePath, old.head);

    const again = integrateWave({ plan: planFile, wave: "w1", base: baseHead }, inspect);
    assert.equal(again.ok, false);
    assert.equal(again.stage, "cleanup_pending");
    assert.deepEqual(again.cleanedSuperseded, []);
    assert.equal(again.cleanupPending.length, 3);
    assert.equal(existsSync(orphanPath), true);
    assert.equal(existsSync(ambiguous.wtPath), true);
    assert.equal(existsSync(ambiguousPath), true);
    assert.equal(existsSync(latePath), true);

    git("worktree", "remove", "--force", orphanPath);
    git("worktree", "remove", ambiguousPath);
    assert.equal(integrateWave({ plan: planFile, wave: "w1" }, inspect).stage, "cleanup_pending");
    assert.equal(existsSync(ambiguous.wtPath), true);
    git("worktree", "remove", ambiguous.wtPath);
    const done = integrateWave({ plan: planFile, wave: "w1", base: baseHead }, inspect);
    assert.equal(done.ok, true);
    assert.equal(done.stage, "integrated");
    assert.deepEqual(done.cleanupPending, []);
    assert.equal(existsSync(latePath), true);
    assert.equal(readWave().status, "integrated");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("accumulated verify task files from different out-dirs are all deleted after integrate", async () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const planId = "verify-taskfiles";
    const plan = {
      planId,
      date: "2026-11-28",
      waves: [{
        id: "w1",
        singleUnitReason: "micro-fix",
        singleUnitNote: "Single-file micro change for task file cleanup",
        units: [sampleUnit("mod-a", "src/a.js")],
      }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const wtDir = join(root, "wts");
    const outA = join(root, "out-a");
    const outB = join(root, "out-b");
    const taskA = join(outA, "w1-verify.task.md");
    const taskB = join(outB, "w1-verify.task.md");
    const wt = makeUnitWorktree(git, baseHead, join(wtDir, "round0"), "taskhand/round0", planId, "mod-a", { "src/a.js": "export const A = 1;\n" });
    const deps = { repoRoot: repo, stateDir, wtRoot: join(root, "wt"), lint: noLint, env: {}, cliDispatchFn: async () => ({ ok: true, response: "[accepted]" }) };
    const inspect = { repoRoot: repo, stateDir, lint: noLint };
    const waveOpts = { plan: planFile, wave: "w1" };
    const readWave = () => JSON.parse(readFileSync(join(stateDir, `${planId}.state.json`), "utf8")).waves.w1;

    assert.equal((await verifyWave({ ...waveOpts, "out-dir": outA }, deps)).stage, "verified");
    assert.equal(existsSync(taskA), true);
    assert.deepEqual(readWave().verification.taskFiles, [taskA]);
    assert.equal(
      (await verifyWave({ ...waveOpts, verdict: "[rejected]\n1. [unit:mod-a] src/a.js:1 export name should be A1" }, deps)).stage,
      "rework_required",
    );
    assert.equal((await reworkWave(waveOpts, deps)).round, 1);
    writeFiles(wt.wtPath, { "src/a.js": "export const A1 = 1;\n" });
    gitIn(wt.wtPath, "add", ".");
    gitIn(wt.wtPath, "commit", "-m", `fix: rework [rework:1] ${unitCommitTag(planId, "mod-a")}`);
    assert.equal((await verifyWave({ ...waveOpts, "out-dir": outB }, deps)).stage, "verified");
    assert.equal(existsSync(taskB), true);
    assert.deepEqual(readWave().verification.taskFiles, [taskA, taskB]);
    assert.equal((await verifyWave({ ...waveOpts, verdict: "[accepted]" }, deps)).stage, "verified");

    const res = integrateWave({ ...waveOpts, base: baseHead }, inspect);
    assert.equal(res.ok, true);
    assert.equal(res.stage, "integrated");
    assert.equal(existsSync(taskA), false);
    assert.equal(existsSync(taskB), false);
    assert.equal(readFileSync(join(repo, "src/a.js"), "utf8"), "export const A1 = 1;\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a purely read-only wave has no verify gate: verify returns no_code_changes and integrate completes directly", async () => {
  const { root, repo } = initTempGitRepo();
  try {
    const plan = {
      planId: "readonly-wave",
      date: "2026-11-28",
      waves: [{
        id: "w1",
        singleUnitReason: "serial-dep",
        singleUnitNote: "Single read-only reconnaissance unit",
        units: [readonlyUnit("scout", "research", "Inventory the src contract")],
      }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    let verifierRuns = 0;
    const verified = await verifyWave({ plan: planFile, wave: "w1" }, {
      repoRoot: repo,
      stateDir,
      lint: noLint,
      env: {},
      cliDispatchFn: async () => {
        verifierRuns++;
        return { ok: true, response: "[accepted]" };
      },
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.stage, "no_code_changes");
    assert.equal(verifierRuns, 0);
    const res = integrateWave({ plan: planFile, wave: "w1" }, { repoRoot: repo, stateDir, lint: noLint });
    assert.equal(res.stage, "integrated");
    assert.equal(res.verifySkipped, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("validatePlan skipWaveIds skips a history wave's unit checks but keeps global wave checks, and extraFilesReason raises the file limit to 6", () => {
  const five = ["src/a.js", "src/b.js", "src/c.js", "src/d.js", "src/e.js"];
  const history = {
    planId: "skip-history",
    waves: [
      { id: "wave0", units: [sampleUnit("old-a", "src/a.js", { writeFiles: five })] },
      { id: "wave1", units: [sampleUnit("new-a", "src/f.js"), sampleUnit("new-b", "src/g.js")] },
    ],
  };
  const strict = validatePlan(history, { lint: noLint });
  assert.equal(strict.ok, false);
  assert.match(strict.problems.join("\n"), /Files has 5 entries, over the limit of 4/);
  const skipped = validatePlan(history, { lint: noLint, skipWaveIds: ["wave0"] });
  assert.equal(skipped.ok, true);
  assert.deepEqual(skipped.compiled.map((c) => c.unitId), ["new-a", "new-b"]);

  const cyclic = {
    planId: "skip-cycle",
    waves: [
      { id: "w1", dependsOn: ["w2"], units: [sampleUnit("u1", "src/a.js")] },
      { id: "w2", dependsOn: ["w1"], units: [sampleUnit("u2", "src/b.js")] },
    ],
  };
  assert.match(validatePlan(cyclic, { lint: noLint, skipWaveIds: ["w1", "w2"] }).problems.join("\n"), /cycle/);

  const extended = {
    planId: "extended-files",
    waves: [{ id: "w1", units: [sampleUnit("core", "src/a.js", { writeFiles: five }), sampleUnit("helper", "src/f.js")] }],
  };
  assert.match(validatePlan(extended, { lint: noLint }).problems.join("\n"), /Files has 5 entries, over the limit of 4/);
  const withReason = {
    ...extended,
    waves: [{
      ...extended.waves[0],
      balanceOverrideReason: "the core unit legitimately spans five files",
      units: [{ ...extended.waves[0].units[0], extraFilesReason: "five files share one contract" }, extended.waves[0].units[1]],
    }],
  };
  assert.equal(validatePlan(withReason, { lint: noLint }).ok, true);
  const shortReason = {
    ...extended,
    waves: [{ ...extended.waves[0], units: [{ ...extended.waves[0].units[0], extraFilesReason: "tiny" }, extended.waves[0].units[1]] }],
  };
  assert.match(validatePlan(shortReason, { lint: noLint }).problems.join("\n"), /over the limit of 4/);
  assert.equal(MAX_EXTENDED_FILES, 6);
});

test("CLI check --wave skips an already-integrated non-target history wave while no --wave still validates everything", () => {
  const root = mkdtempSync(join(tmpdir(), "th-wave-check-"));
  try {
    const plan = {
      planId: "skip-cli",
      waves: [
        { id: "wave0", units: [sampleUnit("legacy", "src/legacy.js", { writeFiles: ["src/l1.js", "src/l2.js", "src/l3.js", "src/l4.js", "src/l5.js"] })] },
        { id: "wave1", units: [sampleUnit("mod-a", "src/a.js"), sampleUnit("mod-b", "src/b.js")] },
      ],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const home = join(root, "home");
    mkdirSync(join(home, "waves"), { recursive: true });
    writeFileSync(join(home, "waves", "skip-cli.state.json"), JSON.stringify({ planId: "skip-cli", waves: { wave0: { status: "integrated" } } }));
    const runCheck = (args = [], taskhandHome = home) =>
      spawnSync(process.execPath, [CLI, "check", "--plan", planFile, ...args], {
        encoding: "utf8",
        env: { ...process.env, TASKHAND_HOME: taskhandHome },
      });

    const full = runCheck();
    assert.equal(full.status, 2);
    assert.match(full.stdout, /Files has 5 entries, over the limit of 4/);

    const targeted = runCheck(["--wave", "wave0"]);
    assert.equal(targeted.status, 2);
    assert.match(targeted.stdout, /over the limit of 4/);

    const skipped = runCheck(["--wave", "wave1"]);
    assert.equal(skipped.status, 0);
    const output = JSON.parse(skipped.stdout);
    assert.equal(output.ok, true);
    assert.equal(output.unitCount, 2);

    const unrecorded = runCheck(["--wave", "wave1"], join(root, "empty-home"));
    assert.equal(unrecorded.status, 2);
    assert.match(unrecorded.stdout, /over the limit of 4/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("dispatchWave validates an integrated history wave lazily and still dispatches the target wave", async () => {
  const { root, repo } = initTempGitRepo();
  try {
    const plan = {
      planId: "skip-dispatch",
      waves: [
        { id: "wave0", units: [sampleUnit("legacy", "src/legacy.js", { writeFiles: ["src/l1.js", "src/l2.js", "src/l3.js", "src/l4.js", "src/l5.js"] })] },
        { id: "wave1", units: [sampleUnit("mod-a", "src/a.js"), sampleUnit("mod-b", "src/b.js")] },
      ],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "skip-dispatch.state.json"), JSON.stringify({ planId: "skip-dispatch", waves: { wave0: { status: "integrated" } } }));
    let dispatches = 0;
    const res = await dispatchWave({ plan: planFile, wave: "wave1" }, {
      repoRoot: repo,
      stateDir,
      wtRoot: join(root, "wt"),
      lint: noLint,
      env: {},
      cliDispatchFn: async () => {
        dispatches++;
        return { ok: true, model: "worker", sessionId: `s-${dispatches}` };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(dispatches, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("record registers an external dispatch with task ids and commit heads, then verify and integrate consume it", async () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const planId = "record-wave";
    const plan = {
      planId,
      date: "2026-11-30",
      waves: [{ id: "w1", units: [sampleUnit("mod-a", "src/a.js"), sampleUnit("mod-b", "src/b.js")] }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const unitA = makeUnitWorktree(git, baseHead, join(root, "wts", "aaaa1111"), "taskhand/aaaa1111", planId, "mod-a", { "src/a.js": "export const A = 1;\n" });
    makeUnitWorktree(git, baseHead, join(root, "wts", "bbbb2222"), "taskhand/bbbb2222", planId, "mod-b", { "src/b.js": "export const B = 1;\n" });
    const deps = { repoRoot: repo, stateDir, lint: noLint };
    const opts = { plan: planFile, wave: "w1", units: `mod-a=${unitA.head}`, "task-ids": "mod-a=tid-a" };

    assert.throws(() => recordWave({ ...opts, backend: "fax" }, deps), /--backend must be/);
    const ghost = recordWave({ ...opts, units: `ghost=${unitA.head}` }, deps);
    assert.equal(ghost.stage, "check");
    assert.match(ghost.problems.join("\n"), /has no unit ghost/);
    const badSha = recordWave({ ...opts, units: "mod-a=zzzz" }, deps);
    assert.equal(badSha.stage, "check");
    assert.match(badSha.problems.join("\n"), /cannot be resolved: zzzz/);

    const recorded = recordWave(opts, deps);
    assert.equal(recorded.ok, true);
    assert.equal(recorded.stage, "recorded");
    assert.equal(recorded.backend, "external");
    assert.equal(recorded.baseHead, baseHead);
    assert.equal(recorded.round, null);
    const readWave = () => JSON.parse(readFileSync(join(stateDir, `${planId}.state.json`), "utf8")).waves.w1;
    assert.equal(readWave().status, "dispatched");
    assert.equal(readWave().backend, "external");
    assert.equal(readWave().units["mod-a"].taskId, "tid-a");
    assert.equal(readWave().units["mod-a"].headSha, unitA.head);
    assert.equal(readWave().units["mod-b"], undefined);
    assert.equal(waveStatus({ plan: planFile }, deps).waves[0].status, "dispatched");

    assert.equal(integrateWave({ plan: planFile, wave: "w1", base: baseHead }, deps).stage, "verify_required");
    const verified = await verifyWave({ plan: planFile, wave: "w1" }, { ...deps, env: {}, cliDispatchFn: async () => ({ ok: true, response: "[accepted]" }) });
    assert.equal(verified.stage, "verified");
    const integrated = integrateWave({ plan: planFile, wave: "w1", base: baseHead }, deps);
    assert.equal(integrated.stage, "integrated");
    assert.equal(readFileSync(join(repo, "src/a.js"), "utf8"), "export const A = 1;\n");

    const closed = recordWave(opts, deps);
    assert.equal(closed.ok, false);
    assert.match(closed.problems.join("\n"), /already merged; cannot record a dispatch/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("record --rework bumps the round, records the rejected head as superseded, and refuses a non-rejected verdict", () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const planId = "record-rework";
    const plan = {
      planId,
      date: "2026-11-30",
      waves: [{ id: "w1", units: [sampleUnit("mod-a", "src/a.js"), sampleUnit("mod-b", "src/b.js")] }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const statePath = join(stateDir, `${planId}.state.json`);
    const deps = { repoRoot: repo, stateDir, lint: noLint };
    const opts = { plan: planFile, wave: "w1", rework: true, "task-ids": "mod-a=tid-rw" };

    const orphan = recordWave(opts, deps);
    assert.equal(orphan.ok, false);
    assert.match(orphan.problems.join("\n"), /no review record/);

    const oldHead = "a".repeat(40);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(statePath, JSON.stringify({
      planId,
      waves: {
        w1: {
          status: "dispatched",
          baseHead,
          verification: {
            status: "rejected",
            attempt: 2,
            units: { "mod-a": { headSha: oldHead, worktreePath: null, branch: null } },
            verdict: { verdict: "rejected", accepted: false, fixes: [{ index: 1, unitId: "mod-a", text: "src/a.js:1 rename A" }], reason: null },
          },
        },
      },
    }));

    const recorded = recordWave(opts, deps);
    assert.equal(recorded.ok, true);
    assert.equal(recorded.stage, "recorded");
    assert.equal(recorded.round, 1);
    const wave = JSON.parse(readFileSync(statePath, "utf8")).waves.w1;
    assert.equal(wave.status, "dispatched");
    assert.equal(wave.rework.round, 1);
    assert.deepEqual(wave.rework.supersededHeads, { "mod-a": [oldHead] });
    assert.deepEqual(wave.rework.superseded["mod-a"], [{ headSha: oldHead, worktreePath: null, branch: null }]);
    assert.equal(wave.verification.status, "rework_dispatched");
    assert.equal(wave.units["mod-a"].taskId, "tid-rw");

    const again = recordWave(opts, deps);
    assert.equal(again.ok, false);
    assert.match(again.problems.join("\n"), /rework_dispatched/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verify --prepare writes the review order and pending snapshot without dispatching, and --commits refreshes the snapshot", async () => {
  const { root, repo, git } = initTempGitRepo();
  try {
    const baseHead = git("rev-parse", "HEAD");
    const planId = "prepare-verify";
    const plan = {
      planId,
      date: "2026-11-30",
      waves: [{ id: "w1", units: [sampleUnit("mod-a", "src/a.js"), sampleUnit("mod-b", "src/b.js")] }],
    };
    const planFile = join(root, "plan.json");
    writeFileSync(planFile, JSON.stringify(plan, null, 2));
    const stateDir = join(root, "state");
    const wtA = makeUnitWorktree(git, baseHead, join(root, "wts", "aaaa1111"), "taskhand/aaaa1111", planId, "mod-a", { "src/a.js": "export const A = 1;\n" });
    const wtB = makeUnitWorktree(git, baseHead, join(root, "wts", "bbbb2222"), "taskhand/bbbb2222", planId, "mod-b", { "src/b.js": "export const B = 1;\n" });
    let runs = 0;
    const deps = {
      repoRoot: repo,
      stateDir,
      lint: noLint,
      env: {},
      cliDispatchFn: async () => {
        runs++;
        return { ok: true, response: "[accepted]" };
      },
    };
    const readVerification = () => JSON.parse(readFileSync(join(stateDir, `${planId}.state.json`), "utf8")).waves.w1.verification;

    const prepared = await verifyWave({ plan: planFile, wave: "w1", prepare: true }, deps);
    assert.equal(prepared.ok, true);
    assert.equal(prepared.stage, "manual_dispatch_required");
    assert.equal(prepared.backend, "external");
    assert.equal(runs, 0);
    assert.equal(existsSync(prepared.taskFile), true);
    assert.match(readFileSync(prepared.taskFile, "utf8"), /\[unit\] mod-a/);
    assert.equal(readVerification().status, "pending");
    const originalHead = readVerification().units["mod-a"].headSha;

    const ghost = await verifyWave({ plan: planFile, wave: "w1", verdict: "[accepted]", commits: `ghost=${wtA.head}` }, deps);
    assert.equal(ghost.stage, "check");
    assert.match(ghost.problems.join("\n"), /references a unit missing from wave w1: ghost/);

    const badSha = await verifyWave({ plan: planFile, wave: "w1", verdict: "[accepted]", commits: "mod-a=zzzz" }, deps);
    assert.equal(badSha.stage, "check");
    assert.match(badSha.problems.join("\n"), /cannot be resolved: zzzz/);

    writeFiles(wtA.wtPath, { "src/a.js": "export const A = 2;\n" });
    gitIn(wtA.wtPath, "add", ".");
    gitIn(wtA.wtPath, "commit", "-m", `fix: rework ${unitCommitTag(planId, "mod-a")}`);
    const newHead = gitIn(wtA.wtPath, "rev-parse", "HEAD");
    assert.notEqual(newHead, originalHead);

    const accepted = await verifyWave({ plan: planFile, wave: "w1", verdict: "[accepted]", commits: `mod-a=${newHead}` }, deps);
    assert.equal(accepted.stage, "verified");
    assert.equal(accepted.verification.units["mod-a"].headSha, newHead);
    assert.equal(accepted.verification.units["mod-b"].headSha, readVerification().units["mod-b"].headSha);
    assert.equal(runs, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
