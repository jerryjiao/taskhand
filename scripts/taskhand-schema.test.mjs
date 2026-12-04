import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { DEFAULT_LARGE_FILE_LINES, MAX_FILES, MAX_REQUIREMENTS, MIN_CHECKS, checkOrder } from "./order-check.mjs";
import { CANONICAL_ROLES, ROLE_ALIASES } from "./taskhand-roles.mjs";
import {
  MAX_EXTENDED_FILES,
  MAX_WAVE_UNITS,
  SINGLE_UNIT_REASONS,
  buildCliHelp,
  buildOrderTemplate,
  buildWaveHelp,
  buildWaveSchema,
  checkDiffNoComments,
} from "./taskhand-schema.mjs";
import { SINGLE_UNIT_REASONS as WAVE_SINGLE_UNIT_REASONS, validatePlan } from "./taskhand-wave.mjs";

const noLint = () => [];

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));

function git(repo, ...args) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
}

function commitAll(repo, message) {
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD").trim();
}

function withTempRepo(run) {
  const repo = mkdtempSync(join(tmpdir(), "taskhand-schema-"));
  try {
    git(repo, "init", "-q");
    return run(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test("buildOrderTemplate passes strict order check in process and via CLI", () => {
  const template = buildOrderTemplate({ planId: "schema-template" });
  const result = checkOrder(template);
  assert.equal(result.ok, true, result.problems.join("\n"));
  assert.equal(result.stats.files, 1);
  assert.equal(result.stats.checks, 1);

  const file = join(mkdtempSync(join(tmpdir(), "taskhand-schema-order-")), "order.md");
  try {
    writeFileSync(file, template);
    const output = execFileSync("node", [join(SCRIPTS_DIR, "order-check.mjs"), file], { encoding: "utf8" });
    assert.equal(JSON.parse(output).ok, true);
  } finally {
    rmSync(dirname(file), { recursive: true, force: true });
  }
});

test("buildWaveSchema aligns roles and limits with the source modules", () => {
  const schema = buildWaveSchema();
  assert.deepEqual(schema.roles, [...CANONICAL_ROLES]);
  assert.deepEqual(schema.roleAliases, { ...ROLE_ALIASES });
  assert.deepEqual(schema.singleUnitReasons, [...WAVE_SINGLE_UNIT_REASONS]);
  assert.deepEqual(schema.singleUnitReasons, [...SINGLE_UNIT_REASONS]);
  assert.equal(schema.limits.maxWaveUnits, MAX_WAVE_UNITS);
  assert.equal(schema.limits.maxExtendedFiles, MAX_EXTENDED_FILES);
  assert.equal(schema.limits.maxRequirements, MAX_REQUIREMENTS);
  assert.equal(schema.limits.maxFiles, MAX_FILES);
  assert.equal(schema.limits.minChecks, MIN_CHECKS);
  assert.equal(schema.limits.largeFileLines, DEFAULT_LARGE_FILE_LINES);
  assert.ok(schema.commands.wave.includes("integrate"));
  assert.ok(schema.commands.cli.includes("note"));
  assert.ok(schema.unitFields.includes("writeFiles"));
  assert.ok(schema.waveFields.includes("singleUnitReason"));
  assert.ok(schema.planFields.includes("waves"));
});

test("buildWaveSchema example is a valid two-wave plan and every reason carries semantics", () => {
  const schema = buildWaveSchema();
  assert.deepEqual(Object.keys(schema.singleUnitReasonSemantics).sort(), [...SINGLE_UNIT_REASONS].sort());
  for (const reason of SINGLE_UNIT_REASONS) assert.match(schema.singleUnitReasonSemantics[reason], /\S/);

  const result = validatePlan(schema.example, { lint: noLint });
  assert.equal(result.ok, true, result.problems.join("\n"));

  const [wave1, wave2] = schema.example.waves;
  assert.deepEqual(wave1.dependsOn, []);
  assert.deepEqual(wave2.dependsOn, ["wave1"]);
  assert.ok(wave2.units.some((u) => u.allowEmptyDiff && u.inspectFiles.length > 0));
  assert.ok(wave1.units.every((u) => u.rubrics.every((r) => r.check === "cmd" && r.run && r.expect === 0)));
});

test("buildWaveHelp and buildCliHelp expose every command and note kind", () => {
  const schema = buildWaveSchema();
  const waveHelp = buildWaveHelp();
  for (const command of schema.commands.wave) assert.ok(waveHelp.includes(command), command);
  const cliHelp = buildCliHelp();
  for (const command of schema.commands.cli) assert.ok(cliHelp.includes(command), command);
  for (const kind of schema.commands.noteKinds) assert.ok(cliHelp.includes(kind), kind);
  assert.ok(waveHelp.includes(`${schema.limits.maxWaveUnits}`));
});

test("checkDiffNoComments ignores directives and urls and flags added comments", () => {
  withTempRepo((repo) => {
    writeFileSync(join(repo, "a.mjs"), "export const x = 1;\n");
    writeFileSync(join(repo, "a.css"), ".a { color: red; }\n");
    writeFileSync(join(repo, "notes.md"), "keep\n");
    const base = commitAll(repo, "base");

    writeFileSync(
      join(repo, "a.mjs"),
      [
        "export const x = 1;",
        'export const url = "https://example.com/a";',
        "export const y = 2; // tail comment",
        "/* block comment */",
        "// @ts-expect-error",
        "// eslint-disable-next-line no-console",
        "// eslint is not configured here",
        "/* Copyright 2026 Example */",
        "// SPDX-License-Identifier: MIT",
        "const ratio = /a\\/b/;",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(repo, "a.css"),
      ".a { color: red; }\n.b { background: url(https://example.com/b.png); }\n",
    );
    writeFileSync(join(repo, "notes.md"), "keep\nmore\n");
    const head = commitAll(repo, "head");

    const result = checkDiffNoComments(repo, base, head, ["a.mjs", "a.css", "notes.md"]);
    assert.deepEqual(result.scannedFiles, ["a.mjs", "a.css"]);
    assert.equal(result.ok, false);
    assert.deepEqual(
      result.violations.map((violation) => [violation.file, violation.line, violation.kind]),
      [
        ["a.mjs", 3, "line"],
        ["a.mjs", 4, "block"],
        ["a.mjs", 7, "line"],
      ],
    );
  });
});

test("checkDiffNoComments passes clean diffs and empty file lists", () => {
  withTempRepo((repo) => {
    writeFileSync(join(repo, "a.mjs"), "export const x = 1;\n");
    const base = commitAll(repo, "base");
    writeFileSync(join(repo, "a.mjs"), "export const x = 1;\nexport const y = 2;\n");
    const head = commitAll(repo, "head");

    assert.deepEqual(checkDiffNoComments(repo, base, head, ["a.mjs"]), {
      ok: true,
      scannedFiles: ["a.mjs"],
      violations: [],
    });
    assert.deepEqual(checkDiffNoComments(repo, base, head, ["notes.md", "b.png"]), {
      ok: true,
      scannedFiles: [],
      violations: [],
    });
    assert.deepEqual(checkDiffNoComments(repo, base, head, []), {
      ok: true,
      scannedFiles: [],
      violations: [],
    });
  });
});

test("checkDiffNoComments counts added body lines that look like diff headers", () => {
  withTempRepo((repo) => {
    writeFileSync(join(repo, "a.mjs"), "export const x = 1;\n");
    const base = commitAll(repo, "base");
    writeFileSync(
      join(repo, "a.mjs"),
      ["export const x = 1;", "++ not a header", "+++ also not a header", "// real comment", ""].join("\n"),
    );
    const head = commitAll(repo, "head");

    const result = checkDiffNoComments(repo, base, head, ["a.mjs"]);
    assert.equal(result.ok, false);
    assert.deepEqual(result.violations.map((v) => [v.file, v.line, v.kind]), [["a.mjs", 4, "line"]]);
  });
});

test("checkDiffNoComments flags tail comments after regex literals and nested templates", () => {
  withTempRepo((repo) => {
    writeFileSync(join(repo, "a.mjs"), "export const x = 1;\n");
    const base = commitAll(repo, "base");
    writeFileSync(
      join(repo, "a.mjs"),
      [
        "export const x = 1;",
        'const re = /"/; // tail after regex with quote',
        "const tpl = `a${`b`}`; // tail after nested template",
        "",
      ].join("\n"),
    );
    const head = commitAll(repo, "head");

    const result = checkDiffNoComments(repo, base, head, ["a.mjs"]);
    assert.equal(result.ok, false);
    assert.deepEqual(
      result.violations.map((violation) => [violation.file, violation.line, violation.kind]),
      [
        ["a.mjs", 2, "line"],
        ["a.mjs", 3, "line"],
      ],
    );
  });
});

test("checkDiffNoComments flags tail comments after postfix increment division", () => {
  withTempRepo((repo) => {
    writeFileSync(join(repo, "a.mjs"), "export const x = 1;\n");
    const base = commitAll(repo, "base");
    writeFileSync(
      join(repo, "a.mjs"),
      ["export const x = 1;", "const b = y++ / z // inc comment", "const c = y-- / z // dec comment", ""].join("\n"),
    );
    const head = commitAll(repo, "head");

    const result = checkDiffNoComments(repo, base, head, ["a.mjs"]);
    assert.equal(result.ok, false);
    assert.deepEqual(
      result.violations.map((violation) => [violation.file, violation.line, violation.kind]),
      [
        ["a.mjs", 2, "line"],
        ["a.mjs", 3, "line"],
      ],
    );
  });
});

test("checkDiffNoComments allows multi-line license blocks only when they carry a directive", () => {
  withTempRepo((repo) => {
    writeFileSync(join(repo, "a.mjs"), "export const x = 1;\n");
    const base = commitAll(repo, "base");
    writeFileSync(join(repo, "a.mjs"), ["/*", " * Copyright 2026 Example", " * SPDX-License-Identifier: MIT", " */", "export const x = 1;", ""].join("\n"));
    const head = commitAll(repo, "head");

    const result = checkDiffNoComments(repo, base, head, ["a.mjs"]);
    assert.equal(result.ok, true, JSON.stringify(result.violations));
  });
});

test("checkDiffNoComments tracks multiline templates, quoted braces inside ${}, and object colon comments", () => {
  withTempRepo((repo) => {
    writeFileSync(join(repo, "a.mjs"), "export const base = 0;\n");
    const base = commitAll(repo, "base");
    writeFileSync(
      join(repo, "a.mjs"),
      [
        "export const base = 0;",
        "const url = `https://example.com",
        "path // not a comment",
        "`;",
        "const t = `multi",
        "line`; // real tail comment",
        'const s = `${"}`"}`; // real tail 2',
        "const o = { foo:// comment no space",
        "  a: 1 };",
        "",
      ].join("\n"),
    );
    const head = commitAll(repo, "head");

    const result = checkDiffNoComments(repo, base, head, ["a.mjs"]);
    assert.equal(result.ok, false);
    assert.deepEqual(
      result.violations.map((v) => [v.file, v.line, v.kind]),
      [
        ["a.mjs", 6, "line"],
        ["a.mjs", 7, "line"],
        ["a.mjs", 8, "line"],
      ],
    );
  });
});

test("checkDiffNoComments table-driven property matrix across JS/CSS edge cases", () => {
  const cases = [
    { name: "ternary colon no space", code: "const v = ok ? a :// ternary comment\n  b;", expectCount: 1 },
    { name: "regex char class with escaped bracket", code: "const r = /[\\]/]/; // after regex class", expectCount: 1 },
    { name: "regex containing double slash in class", code: "const r = /[//]/; const n = 1;", expectCount: 0 },
    { name: "template with nested quote and no comment", code: 'const x = `${"https://a.com"} // inside template`;', expectCount: 0 },
    { name: "string containing block comment tokens", code: 'const s = "/* not comment */ // also not";', expectCount: 0 },
    { name: "css url with https and real block comment", file: "a.css", code: ".a { background: url(https://example.com/a.png); }\n/* real css comment */", expectCount: 1 },
    { name: "css url only without comments", file: "b.css", code: ".a { background: url(https://example.com/a.png); }", expectCount: 0 },
  ];
  withTempRepo((repo) => {
    writeFileSync(join(repo, "init.mjs"), "export const INIT = 1;\n");
    const base = commitAll(repo, "base");
    for (let idx = 0; idx < cases.length; idx += 1) {
      const c = cases[idx];
      const file = c.file ?? `case-${idx}.mjs`;
      writeFileSync(join(repo, file), `${c.code}\n`);
      const head = commitAll(repo, `case-${idx}`);
      const res = checkDiffNoComments(repo, base, head, [file]);
      assert.equal(res.violations.length, c.expectCount, `${c.name}: ${JSON.stringify(res.violations)}`);
    }
  });
});
