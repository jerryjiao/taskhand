import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildWaveHelp, buildWaveSchema } from "./taskhand-schema.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKILL = readFileSync(join(ROOT, "SKILL.md"), "utf8");
const ROLES = join(ROOT, "roles");
const bytes = (text) => Buffer.byteLength(text);

test("SKILL.md stays within 4500 bytes and its frontmatter within 450", () => {
  assert.ok(bytes(SKILL) <= 4500, `SKILL.md is ${bytes(SKILL)} bytes`);
  const frontmatter = /^---\n[\s\S]*?\n---\n/.exec(SKILL)[0];
  assert.ok(bytes(frontmatter) <= 450, `frontmatter is ${bytes(frontmatter)} bytes`);
});

test("role cards together stay within 2200 bytes", () => {
  const files = readdirSync(ROLES).filter((f) => f.endsWith(".md"));
  assert.equal(files.length, 4);
  const total = files.reduce((n, f) => n + bytes(readFileSync(join(ROLES, f))), 0);
  assert.ok(total <= 2200, `roles total ${total} bytes`);
});

test("SKILL.md embeds no order template: the order shape lives behind the CLIs", () => {
  assert.equal(SKILL.includes("::ILANG::v5.0::TASK"), false);
});

test("SKILL.md points at the help, schema and template surfaces of both CLIs", () => {
  for (const pointer of [
    "node scripts/taskhand.mjs help",
    "node scripts/taskhand-wave.mjs help",
    "node scripts/taskhand-wave.mjs schema",
    "node scripts/taskhand-wave.mjs template",
  ]) assert.ok(SKILL.includes(pointer), pointer);
});

test("wave help lists every real CLI option and the state directory", () => {
  const help = buildWaveHelp();
  for (const option of [
    "--units", "--commits", "--base", "--task-ids", "--backend", "--rework", "--dry-run",
    "--force", "--timeout-min", "--prepare", "--verdict", "--verdict-file", "--skip-verify",
    "--no-cleanup", "--out-dir",
  ]) assert.ok(help.includes(option), option);
  assert.ok(help.includes("TASKHAND_HOME"));
  assert.ok(help.includes("~/.taskhand"));
});

test("wave help documents --units on both the verify and integrate rows", () => {
  const lines = buildWaveHelp().split("\n");
  for (const verb of ["verify", "integrate"]) {
    const line = lines.find((entry) => entry.startsWith(`${verb}:`));
    assert.ok(line, `help has a ${verb} row`);
    assert.ok(line.includes("--units"), `${verb} row documents --units`);
  }
});

test("wave schema and help expose the dependency, balance and comment fields", () => {
  const schema = buildWaveSchema();
  const help = buildWaveHelp(schema);
  const fields = {
    waveFields: ["dependsOnUnits", "allowMixedSpeedReason", "balanceOverrideReason", "maxSkewRatio"],
    unitFields: ["allowComments"],
  };
  for (const [listName, names] of Object.entries(fields)) {
    for (const name of names) {
      assert.ok(schema[listName].includes(name), `schema.${listName} has ${name}`);
      assert.ok(help.includes(name), `help has ${name}`);
    }
  }
});
