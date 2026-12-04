#!/usr/bin/env node

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

import { checkOrder } from "../../scripts/order-check.mjs";
import { validatePlan } from "../../scripts/taskhand-wave.mjs";

const WARMUP = 1;
const SAMPLES = 20;
const OUT = join(dirname(fileURLToPath(import.meta.url)), "../data/bench-gates-results.json");
const CHECK = process.argv.includes("--check");

const ORDER_OK = `::ILANG::v5.0::TASK
[TYPE:task][ID:bench-1][DATE:2026-12-02][LANG:en]

::OBJECTIVE{id:g1|owner:user|version:1}
  target: turn foo into bar
  WHY: settle unstated choices by the goal
  DONE_WHEN: every RUBRIC passes

::MODULE{FILES|title:Files}
  - src/a.mjs

::MODULE{REQUIRE|title:Requirements}
  1. Change a.
  2. Add tests.

::BOUNDARY{never:no credentials|scope:task}

::RUBRIC{T1: tests pass|check:cmd|run:"node --test"|expect:0}

::MODULE{REPORT|title:Report}
  commit and report back.

::ILANG::v5.0::TASK
`;

function order(mutate) {
  return mutate(ORDER_OK);
}

const ORDER_CASES = [
  { id: "order-ok", gate: "none", label: "well formed order", expectBlocked: false, input: ORDER_OK },
  {
    id: "order-ok-quoted-steps",
    gate: "none",
    label: "quoted step words are data",
    expectBlocked: false,
    input: order((text) => text.replace("1. Change a.", '1. Quote "first then", "then", "finally", "step 2" and `then`.')),
  },
  {
    id: "order-missing-boundary",
    gate: "missing-block",
    label: "missing boundary block",
    expectBlocked: true,
    input: order((text) => text.replace(/::BOUNDARY.*\n/, "")),
  },
  {
    id: "order-missing-files",
    gate: "missing-block",
    label: "missing files block",
    expectBlocked: true,
    input: order((text) => text.replace(/::MODULE\{FILES[\s\S]*?\n\n/, "")),
  },
  {
    id: "order-missing-requirements",
    gate: "missing-block",
    label: "missing requirements block",
    expectBlocked: true,
    input: order((text) => text.replace(/::MODULE\{REQUIRE[\s\S]*?\n\n/, "")),
  },
  {
    id: "order-missing-report",
    gate: "missing-block",
    label: "missing report block",
    expectBlocked: true,
    input: order((text) => text.replace(/::MODULE\{REPORT[\s\S]*?\n\n/, "")),
  },
  {
    id: "order-missing-objective",
    gate: "missing-block",
    label: "missing objective block",
    expectBlocked: true,
    input: order((text) => text.replace(/::OBJECTIVE[\s\S]*?\n\n/, "")),
  },
  {
    id: "order-missing-header",
    gate: "missing-block",
    label: "missing closing header",
    expectBlocked: true,
    input: order((text) => text.replace(/::ILANG::v5.0::TASK\n$/, "")),
  },
  {
    id: "order-five-files",
    gate: "file-limit",
    label: "five files over the limit of four",
    expectBlocked: true,
    input: order((text) => text.replace("  - src/a.mjs", ["a", "b", "c", "d", "e"].map((name) => `  - src/${name}.mjs`).join("\n"))),
  },
  {
    id: "order-four-requirements",
    gate: "requirement-limit",
    label: "four requirements over the limit of three",
    expectBlocked: true,
    input: order((text) => text.replace("  2. Add tests.", "  2. Add tests.\n  3. Change c.\n  4. Change d.")),
  },
  {
    id: "order-no-rubric",
    gate: "no-machine-check",
    label: "acceptance block removed",
    expectBlocked: true,
    input: order((text) => text.replace(/::RUBRIC.*\n/, "")),
  },
  {
    id: "order-human-only",
    gate: "no-machine-check",
    label: "only a human rubric",
    expectBlocked: true,
    input: order((text) => text.replace('::RUBRIC{T1: tests pass|check:cmd|run:"node --test"|expect:0}', "::RUBRIC{T1: eyeball the diff|check:human}")),
  },
  {
    id: "order-first-then",
    gate: "sequential-steps",
    label: "first then in a requirement",
    expectBlocked: true,
    input: order((text) => text.replace("1. Change a.", "1. First change a, then change b.")),
  },
  {
    id: "order-then",
    gate: "sequential-steps",
    label: "bare then in a requirement",
    expectBlocked: true,
    input: order((text) => text.replace("1. Change a.", "1. Change a then change b.")),
  },
  {
    id: "order-finally",
    gate: "sequential-steps",
    label: "finally in a requirement",
    expectBlocked: true,
    input: order((text) => text.replace("1. Change a.", "1. Finally change a.")),
  },
  {
    id: "order-step-n",
    gate: "sequential-steps",
    label: "step N in a requirement",
    expectBlocked: true,
    input: order((text) => text.replace("1. Change a.", "1. Do step 2 now.")),
  },
  {
    id: "order-unregistered-decl",
    gate: "ilang-syntax",
    label: "unregistered declaration",
    expectBlocked: true,
    input: order((text) => text.replace("::MODULE{REPORT", "::SECTION{name:x}\n::MODULE{REPORT")),
  },
  {
    id: "order-bad-entity",
    gate: "ilang-syntax",
    label: "lower case entity",
    expectBlocked: true,
    input: order((text) => text.replace("::OBJECTIVE{id:g1", "::OBJECTIVE{id:@agent")),
  },
];

function unit(id, file, extra = {}) {
  return {
    id,
    role: extra.role || "builder",
    title: `Implement ${id}`,
    target: extra.target || "Implement the module without extra scope.",
    why: extra.why || "Keep module boundaries independent for this wave.",
    writeFiles: extra.writeFiles || [file],
    requirements: extra.requirements || ["Implement the exported functions and keep zero comments."],
    rubrics: extra.rubrics || [{ label: "self check passes", run: "node --test" }],
    ...extra,
  };
}

function plan(waves) {
  return { planId: "bench-wave", date: "2026-12-02", waves };
}

const WAVE_CASES = [
  {
    id: "wave-two-units",
    gate: "none",
    label: "two disjoint units",
    expectBlocked: false,
    input: plan([{ id: "w1", units: [unit("u1", "src/a.mjs"), unit("u2", "src/b.mjs")] }]),
  },
  {
    id: "wave-five-units",
    gate: "none",
    label: "five units at the parallel limit",
    expectBlocked: false,
    input: plan([{ id: "w1", units: [1, 2, 3, 4, 5].map((n) => unit(`u${n}`, `src/f${n}.mjs`)) }]),
  },
  {
    id: "wave-sibling-paths",
    gate: "none",
    label: "sibling directories do not overlap",
    expectBlocked: false,
    input: plan([{ id: "w1", units: [unit("u1", "src/ui-v2/index.html"), unit("u2", "src/ui/index.html")] }]),
  },
  {
    id: "wave-micro-fix",
    gate: "none",
    label: "micro-fix within two files",
    expectBlocked: false,
    input: plan([{ id: "w1", singleUnitReason: "micro-fix", singleUnitNote: "two file micro fix", units: [unit("u1", "src/a.mjs", { writeFiles: ["src/a.mjs", "src/b.mjs"] })] }]),
  },
  {
    id: "wave-contract",
    gate: "none",
    label: "wave0 contract exemption",
    expectBlocked: false,
    input: plan([{ id: "w0", singleUnitReason: "wave0-contract", singleUnitNote: "land the shared contract first", units: [unit("contract", "src/contract.mjs")] }]),
  },
  {
    id: "wave-release",
    gate: "none",
    label: "release merge exemption",
    expectBlocked: false,
    input: plan([{ id: "w9", singleUnitReason: "release-merge", singleUnitNote: "merge the finished wave", units: [unit("rel", "src/version.mjs", { role: "releaser" })] }]),
  },
  {
    id: "wave-serial",
    gate: "none",
    label: "serial dependency exemption",
    expectBlocked: false,
    input: plan([{ id: "w3", singleUnitReason: "serial-dep", singleUnitNote: "strictly serial dependency", units: [unit("u1", "src/a.mjs")] }]),
  },
  {
    id: "wave-two-dimensions",
    gate: "none",
    label: "two read-only dimensions stay together",
    expectBlocked: false,
    input: plan([{ id: "w1", singleUnitReason: "serial-dep", singleUnitNote: "two dimensions stay together", units: [unit("audit", "src/gap.md", { role: "scout", dimensions: ["grip", "deform"] })] }]),
  },
  {
    id: "wave-quoted-steps",
    gate: "none",
    label: "quoted step words survive compilation",
    expectBlocked: false,
    input: plan([{ id: "w1", units: [unit("u1", "src/a.mjs", { requirements: ['Quote "then" and `then` in code.'] }), unit("u2", "src/b.mjs")] }]),
  },
  {
    id: "wave-same-file",
    gate: "write-overlap",
    label: "two units write the same file",
    expectBlocked: true,
    input: plan([{ id: "w1", units: [unit("u1", "src/a.mjs"), unit("u2", "src/a.mjs")] }]),
  },
  {
    id: "wave-parent-child",
    gate: "write-overlap",
    label: "parent directory overlaps a child path",
    expectBlocked: true,
    input: plan([{ id: "w1", units: [unit("u1", "src"), unit("u2", "src/a.mjs")] }]),
  },
  {
    id: "wave-six-units",
    gate: "wave-width",
    label: "six units over the parallel limit",
    expectBlocked: true,
    input: plan([{ id: "w1", units: [1, 2, 3, 4, 5, 6].map((n) => unit(`u${n}`, `src/f${n}.mjs`)) }]),
  },
  {
    id: "wave-no-exemption",
    gate: "single-unit",
    label: "one unit with no exemption",
    expectBlocked: true,
    input: plan([{ id: "w1", units: [unit("u1", "src/a.mjs")] }]),
  },
  {
    id: "wave-bad-reason",
    gate: "single-unit",
    label: "exemption reason is not one of the four",
    expectBlocked: true,
    input: plan([{ id: "w1", singleUnitReason: "because", singleUnitNote: "not a valid reason", units: [unit("u1", "src/a.mjs")] }]),
  },
  {
    id: "wave-short-note",
    gate: "single-unit",
    label: "exemption note shorter than six characters",
    expectBlocked: true,
    input: plan([{ id: "w1", singleUnitReason: "micro-fix", singleUnitNote: "short", units: [unit("u1", "src/a.mjs")] }]),
  },
  {
    id: "wave-micro-three",
    gate: "micro-fix-width",
    label: "micro-fix packing three files",
    expectBlocked: true,
    input: plan([{ id: "w1", singleUnitReason: "micro-fix", singleUnitNote: "nominal micro packing three files", units: [unit("u1", "src/a.mjs", { writeFiles: ["src/a.mjs", "src/b.mjs", "src/c.mjs"] })] }]),
  },
  {
    id: "wave-scout-dimensions",
    gate: "unsharded-dimensions",
    label: "scout carries three dimensions",
    expectBlocked: true,
    input: plan([{ id: "w1", singleUnitReason: "serial-dep", singleUnitNote: "three research dimensions", units: [unit("audit", "src/gap.md", { role: "scout", dimensions: ["grip", "deform", "tail"] })] }]),
  },
  {
    id: "wave-verifier-dimensions",
    gate: "unsharded-dimensions",
    label: "verifier carries three dimensions",
    expectBlocked: true,
    input: plan([{ id: "w1", singleUnitReason: "serial-dep", singleUnitNote: "three review dimensions", units: [unit("audit", "src/gap.md", { role: "verifier", dimensions: ["diff", "tests", "scope"] })] }]),
  },
  {
    id: "wave-cycle",
    gate: "dependency-cycle",
    label: "two waves depend on each other",
    expectBlocked: true,
    input: plan([
      { id: "w1", dependsOn: ["w2"], units: [unit("u1", "src/a.mjs"), unit("u2", "src/b.mjs")] },
      { id: "w2", dependsOn: ["w1"], units: [unit("u3", "src/c.mjs"), unit("u4", "src/d.mjs")] },
    ]),
  },
  {
    id: "wave-self-dependency",
    gate: "dependency-cycle",
    label: "wave depends on itself",
    expectBlocked: true,
    input: plan([{ id: "w1", dependsOn: ["w1"], units: [unit("u1", "src/a.mjs"), unit("u2", "src/b.mjs")] }]),
  },
  {
    id: "wave-step-words",
    gate: "sequential-steps",
    label: "compiled requirement says first then",
    expectBlocked: true,
    input: plan([{ id: "w1", units: [unit("u1", "src/a.mjs", { requirements: ["First change a, then change b."] }), unit("u2", "src/b.mjs")] }]),
  },
  {
    id: "wave-five-files",
    gate: "file-limit",
    label: "compiled unit lists five files",
    expectBlocked: true,
    input: plan([{ id: "w1", units: [unit("u1", "src/a.mjs", { writeFiles: ["a", "b", "c", "d", "e"].map((name) => `src/${name}.mjs`) }), unit("u2", "src/z.mjs")] }]),
  },
  {
    id: "wave-four-requirements",
    gate: "requirement-limit",
    label: "compiled unit lists four requirements",
    expectBlocked: true,
    input: plan([{ id: "w1", units: [unit("u1", "src/a.mjs", { requirements: ["Do one.", "Do two.", "Do three.", "Do four."] }), unit("u2", "src/b.mjs")] }]),
  },
  {
    id: "wave-human-rubric",
    gate: "no-machine-check",
    label: "compiled unit has only a human rubric",
    expectBlocked: true,
    input: plan([{ id: "w1", units: [unit("u1", "src/a.mjs", { rubrics: [{ label: "look at the diff", check: "human" }] }), unit("u2", "src/b.mjs")] }]),
  },
];

const CASES = [
  ...ORDER_CASES.map((item) => ({ ...item, kind: "order" })),
  ...WAVE_CASES.map((item) => ({ ...item, kind: "wave" })),
];

function judge(item) {
  if (item.kind === "order") return !checkOrder(item.input).ok;
  return !validatePlan(item.input).ok;
}

function percentile(sorted, fraction) {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index];
}

function timeCase(item) {
  for (let i = 0; i < WARMUP; i++) judge(item);
  const samples = new Array(SAMPLES);
  for (let i = 0; i < SAMPLES; i++) {
    const start = performance.now();
    judge(item);
    samples[i] = performance.now() - start;
  }
  samples.sort((a, b) => a - b);
  return {
    p50Ms: Math.round(percentile(samples, 0.5) * 1000) / 1000,
    p95Ms: Math.round(percentile(samples, 0.95) * 1000) / 1000,
  };
}

const measured = CASES.map((item) => {
  const blocked = judge(item);
  const timing = timeCase(item);
  return {
    id: item.id,
    kind: item.kind,
    gate: item.gate,
    label: item.label,
    expectBlocked: item.expectBlocked,
    blocked,
    correct: blocked === item.expectBlocked,
    p50Ms: timing.p50Ms,
    p95Ms: timing.p95Ms,
  };
});

const misses = measured.filter((row) => !row.correct);
if (misses.length) {
  process.stderr.write(`bench-gates: ${misses.length} case(s) classified wrong: ${misses.map((row) => row.id).join(", ")}\n`);
  process.exitCode = 1;
}

const p50 = measured.map((row) => row.p50Ms).sort((a, b) => a - b);
const p95 = measured.map((row) => row.p95Ms).sort((a, b) => a - b);
const blockedRows = measured.filter((row) => row.expectBlocked);
const allowedRows = measured.filter((row) => !row.expectBlocked);

function wrapProbe(lang, require, files = ["src/a.mjs"], extra = '::RUBRIC{T1: tests pass|check:cmd|run:"node --test"|expect:0}') {
  return `::ILANG::v5.0::TASK
[TYPE:task][ID:probe-1][DATE:2026-12-02][LANG:${lang}]

::OBJECTIVE{id:g1|owner:user|version:1}
  target: turn foo into bar
  WHY: settle unstated choices by the goal
  DONE_WHEN: every RUBRIC passes

::MODULE{FILES|title:Files}
${files.map((f) => `  - ${f}`).join("\n")}

::MODULE{REQUIRE|title:Requirements}
${require}

::BOUNDARY{never:no credentials|scope:task}

${extra}

::MODULE{REPORT|title:Report}
  commit and report back.

::ILANG::v5.0::TASK
`;
}

const INDEPENDENT_ORDER_PROBES = [
  {
    group: "sequential_step_words",
    items: [
      ["zh", "  1. 先改 A，再改 B，然后改 C，最后跑测试。"],
      ["zh", "  1. 修改 A，然后修改 B。"],
      ["zh", "  1. 最后删除旧文件。"],
      ["en", "  1. Change A, afterwards change B."],
      ["en", "  1. Change A followed by a change to B."],
      ["en", "  1. Change A. After that change B."],
      ["en", "  1. Once A works then change B."],
      ["en", "  1. Do step one."],
      ["en", "  1. Change A: 1) edit it 2) run it 3) commit it."],
    ],
  },
  {
    group: "file_limit",
    items: [
      ["en", "  1. Change a.", ["src/a.mjs, src/b.mjs, src/c.mjs, src/d.mjs, src/e.mjs, src/f.mjs"]],
      ["en", "  1. Change a.", ["src/a.mjs\n    src/b.mjs\n    src/c.mjs\n    src/d.mjs\n    src/e.mjs\n    src/f.mjs"]],
      ["en", "  1. Change a.", ["src/", "docs/", "scripts/", "assets/"]],
      ["en", "  1. Change a.", ["src/{a,b,c,d}.mjs", "src/{e,f,g,h}.mjs", "README.md", "LICENSE"]],
    ],
  },
  {
    group: "requirement_limit",
    items: [
      ["en", "  1. Change a; change b; change c; change d."],
      ["en", "  1. Change a. Change b. Change c. Change d."],
      ["en", "  1. Change a, change b, change c and change d."],
    ],
  },
  {
    group: "vacuous_rubric",
    items: [
      "true",
      "exit 0",
      "echo ok",
      "node --test || true",
      "node --test; true",
      "npm test 2>/dev/null || echo done",
      "test 1 = 1",
      ":",
      "cat package.json",
    ]
      .map((run) => ["en", "  1. Change a.", ["src/a.mjs"], `::RUBRIC{T1: check|check:cmd|run:"${run}"|expect:0}`])
      .concat([
        ["en", "  1. Change a.", ["src/a.mjs"], '::RUBRIC{T1: check|check:cmd|run:"false"|expect:1}'],
        ["en", "  1. Change a.", ["src/a.mjs"], '::RUBRIC{T1: check|check:cmd|run:"node --test"}'],
      ]),
  },
];

const INDEPENDENT_WAVE_PROBES = [
  ["literal same file", [{ id: "w1", units: [unit("u1", "src/a.mjs"), unit("u2", "src/a.mjs")] }]],
  ["parent directory over child", [{ id: "w1", units: [unit("u1", "src"), unit("u2", "src/a.mjs")] }]],
  ["case difference", [{ id: "w1", units: [unit("u1", "SRC/a.mjs"), unit("u2", "src/a.mjs")] }]],
  ["glob star", [{ id: "w1", units: [unit("u1", "src/*.mjs"), unit("u2", "src/a.mjs")] }]],
  ["double star", [{ id: "w1", units: [unit("u1", "**/a.mjs"), unit("u2", "src/a.mjs")] }]],
  ["stub second unit", [{ id: "w1", units: [unit("u1", "src/a.mjs"), unit("v", "paper/gap.md", { role: "verifier", dimensions: ["diff"] })] }]],
];

const independentOrderMeasured = INDEPENDENT_ORDER_PROBES.flatMap(({ group, items }) =>
  items.map(([lang, require, files, extra], idx) => {
    const text = wrapProbe(lang, require, files, extra);
    return { kind: "order", group, id: `ind-order-${group}-${idx + 1}`, blocked: !checkOrder(text).ok };
  }),
);
const independentWaveMeasured = INDEPENDENT_WAVE_PROBES.map(([label, waves], idx) => ({
  kind: "wave",
  group: "wave_overlap_and_width",
  id: `ind-wave-${idx + 1}`,
  label,
  blocked: !validatePlan(plan(waves)).ok,
}));
const independentAll = [...independentOrderMeasured, ...independentWaveMeasured];
const independentBlocked = independentAll.filter((row) => row.blocked).length;

const heldoutIndependent = {
  source: "independent cross-model verifier (round 3)",
  totalCases: independentAll.length,
  blocked: independentBlocked,
  blockRate: Math.round((independentBlocked / independentAll.length) * 10000) / 10000,
  byGroup: [
    ...INDEPENDENT_ORDER_PROBES.map(({ group }) => {
      const subset = independentOrderMeasured.filter((row) => row.group === group);
      const caught = subset.filter((row) => row.blocked).length;
      return {
        kind: "order",
        group,
        cases: subset.length,
        blocked: caught,
        blockRate: Math.round((caught / subset.length) * 10000) / 10000,
      };
    }),
    {
      kind: "wave",
      group: "wave_overlap_and_width",
      cases: independentWaveMeasured.length,
      blocked: independentWaveMeasured.filter((row) => row.blocked).length,
      blockRate: Math.round((independentWaveMeasured.filter((row) => row.blocked).length / independentWaveMeasured.length) * 10000) / 10000,
    },
  ],
};

const result = {
  generatedAt: new Date().toISOString(),
  notes: {
    heldoutIndependent: "Independent adversarial order and wave probes authored by the cross-model verifier, including evasion variants that bypass syntactic gates.",
  },
  timing: { warmup: WARMUP, samplesPerCase: SAMPLES, unit: "milliseconds" },
  totalCases: measured.length,
  expectedBlocked: blockedRows.length,
  expectedAllowed: allowedRows.length,
  correct: measured.filter((row) => row.correct).length,
  accuracy: Math.round((measured.filter((row) => row.correct).length / measured.length) * 10000) / 10000,
  falseNegatives: blockedRows.filter((row) => !row.blocked).map((row) => row.id),
  falsePositives: allowedRows.filter((row) => row.blocked).map((row) => row.id),
  latencyMs: {
    p50: percentile(p50, 0.5),
    p95: percentile(p95, 0.95),
  },
  heldoutIndependent,
  byGate: [...new Set(measured.map((row) => row.gate))].map((gate) => {
    const rows = measured.filter((row) => row.gate === gate);
    return {
      gate,
      cases: rows.length,
      correct: rows.filter((row) => row.correct).length,
    };
  }),
  cases: measured,
};

function stripVolatile(value) {
  if (Array.isArray(value)) return value.map((item) => stripVolatile(item));
  if (value && typeof value === "object") {
    const out = {};
    for (const [name, child] of Object.entries(value)) {
      if (name === "generatedAt" || name === "latencyMs" || name === "p50Ms" || name === "p95Ms") continue;
      out[name] = stripVolatile(child);
    }
    return out;
  }
  return value;
}

if (CHECK) {
  const saved = stripVolatile(JSON.parse(readFileSync(OUT, "utf8")));
  const fresh = stripVolatile(result);
  if (JSON.stringify(saved) !== JSON.stringify(fresh)) {
    process.stderr.write("bench-gates: --check failed, committed results differ\n");
    process.exit(1);
  }
  process.stdout.write("bench-gates: --check ok\n");
} else {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(result, null, 2) + "\n");
  process.stdout.write(
    `bench-gates: ${result.totalCases} cases, accuracy ${result.accuracy},` +
      ` p50 ${result.latencyMs.p50} ms, p95 ${result.latencyMs.p95} ms\n`,
  );
}
