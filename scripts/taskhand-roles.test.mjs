import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ALL_ROLES,
  CANONICAL_ROLES,
  ROLE_ALIASES,
  loadRoleCard,
  normalizeRole,
  resolveUnitModel,
} from "./taskhand-roles.mjs";

const ROLES_DIR = fileURLToPath(new URL("../roles", import.meta.url));

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "taskhand-roles-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("canonical roles are the four expected names", () => {
  assert.deepEqual(CANONICAL_ROLES, ["scout", "builder", "verifier", "releaser"]);
});

test("every canonical role maps to itself and aliases map to canonical roles", () => {
  for (const role of CANONICAL_ROLES) assert.equal(ROLE_ALIASES[role], role);
  assert.equal(ROLE_ALIASES.research, "scout");
  assert.equal(ROLE_ALIASES.implementation, "builder");
  assert.equal(ROLE_ALIASES.design, "builder");
  assert.equal(ROLE_ALIASES.test, "builder");
  assert.equal(ROLE_ALIASES.general, "builder");
  assert.equal(ROLE_ALIASES.review, "verifier");
  assert.equal(ROLE_ALIASES.release, "releaser");
});

test("ALL_ROLES contains every alias key", () => {
  assert.deepEqual([...ALL_ROLES], Object.keys(ROLE_ALIASES));
  for (const role of CANONICAL_ROLES) assert.ok(ALL_ROLES.has(role));
  for (const alias of Object.keys(ROLE_ALIASES)) assert.ok(ALL_ROLES.has(alias));
});

test("normalizeRole resolves canonical names and aliases with case and whitespace tolerance", () => {
  for (const role of CANONICAL_ROLES) assert.equal(normalizeRole(role), role);
  assert.equal(normalizeRole("Research"), "scout");
  assert.equal(normalizeRole("  Implementation "), "builder");
  assert.equal(normalizeRole("REVIEW"), "verifier");
  assert.equal(normalizeRole("Release"), "releaser");
});

test("normalizeRole rejects unknown, empty, and null inputs", () => {
  assert.throws(() => normalizeRole("bogus"), /Unknown role/);
  assert.throws(() => normalizeRole(""), /Unknown role/);
  assert.throws(() => normalizeRole(null), /Unknown role/);
  assert.throws(() => normalizeRole(undefined), /Unknown role/);
});

test("loadRoleCard reads each shipped role card from file", () => {
  for (const role of CANONICAL_ROLES) {
    const card = loadRoleCard(role);
    assert.equal(card.role, role);
    assert.equal(card.name, role);
    assert.equal(card.source, "file");
    assert.equal(card.path, join(ROLES_DIR, `${role}.md`));
    assert.ok(card.boundaries.length > 0);
    assert.ok(card.report.length > 0);
    assert.equal(typeof card.defaultModel, "string");
  }
});

test("shipped role cards use the expected read-only flags and default models", () => {
  const expected = {
    scout: { readOnly: true, defaultModel: "worker" },
    builder: { readOnly: false, defaultModel: "worker" },
    verifier: { readOnly: true, defaultModel: "verifier" },
    releaser: { readOnly: false, defaultModel: "worker" },
  };
  for (const [role, want] of Object.entries(expected)) {
    const card = loadRoleCard(role);
    assert.equal(card.readOnly, want.readOnly);
    assert.equal(card.defaultModel, want.defaultModel);
  }
});

test("shipped role cards expose their aliases", () => {
  assert.deepEqual(loadRoleCard("scout").aliases, ["research"]);
  assert.deepEqual(loadRoleCard("builder").aliases, ["implementation", "design", "test", "general"]);
  assert.deepEqual(loadRoleCard("verifier").aliases, ["review"]);
  assert.deepEqual(loadRoleCard("releaser").aliases, ["release"]);
});

test("role card files are ascii-only and carry the required sections", () => {
  for (const role of CANONICAL_ROLES) {
    const text = readFileSync(join(ROLES_DIR, `${role}.md`), "utf8");
    assert.equal(/[^\x00-\x7F]/.test(text), false, `${role}.md must be ascii-only`);
    assert.match(text, /^---\n/);
    assert.match(text, /^name: /m);
    assert.match(text, /^aliases: /m);
    assert.match(text, /^defaultModel: /m);
    assert.match(text, /^readOnly: (true|false)$/m);
    assert.match(text, /^## boundaries$/m);
    assert.match(text, /^## report$/m);
  }
});

test("loadRoleCard parses a custom roles directory", () =>
  withTempDir((dir) => {
    const md = [
      "---",
      "name: custom-scout",
      "aliases:",
      "  - research",
      "  - explore",
      'defaultModel: "custom/model"',
      "readOnly: true",
      "---",
      "## boundaries",
      "- read only",
      "- cite sources",
      "## report",
      "- findings",
    ].join("\n");
    writeFileSync(join(dir, "scout.md"), md, "utf8");
    const card = loadRoleCard("research", { rolesDir: dir });
    assert.equal(card.role, "scout");
    assert.equal(card.name, "custom-scout");
    assert.deepEqual(card.aliases, ["research", "explore"]);
    assert.equal(card.defaultModel, "custom/model");
    assert.equal(card.readOnly, true);
    assert.deepEqual(card.boundaries, ["read only", "cite sources"]);
    assert.deepEqual(card.report, ["findings"]);
    assert.equal(card.source, "file");
    assert.equal(card.path, join(dir, "scout.md"));
  }));

test("loadRoleCard parses inline alias lists and boolean values", () =>
  withTempDir((dir) => {
    const md = [
      "---",
      "name: worker-card",
      "aliases: [impl, build]",
      "defaultModel: fast",
      "readOnly: false",
      "---",
      "## boundaries",
      "- one",
      "## report",
      "- two",
    ].join("\n");
    writeFileSync(join(dir, "builder.md"), md, "utf8");
    const card = loadRoleCard("implementation", { rolesDir: dir });
    assert.deepEqual(card.aliases, ["impl", "build"]);
    assert.equal(card.defaultModel, "fast");
    assert.equal(card.readOnly, false);
    assert.deepEqual(card.boundaries, ["one"]);
    assert.deepEqual(card.report, ["two"]);
  }));

test("loadRoleCard falls back to builtin cards when a file is missing", () =>
  withTempDir((dir) => {
    for (const role of CANONICAL_ROLES) {
      const card = loadRoleCard(role, { rolesDir: dir });
      assert.equal(card.role, role);
      assert.equal(card.source, "builtin");
      assert.equal(card.name, role);
      assert.ok(card.boundaries.length > 0);
      assert.ok(card.report.length > 0);
      assert.equal(typeof card.defaultModel, "string");
    }
    assert.equal(loadRoleCard("research", { rolesDir: dir }).role, "scout");
  }));

test("loadRoleCard rejects an unknown role", () => {
  assert.throws(() => loadRoleCard("bogus"), /Unknown role/);
});

test("resolveUnitModel uses role defaults when no overrides are set", () => {
  const env = {};
  assert.equal(resolveUnitModel({ role: "scout" }, { env }), "worker");
  assert.equal(resolveUnitModel({ role: "builder" }, { env }), "worker");
  assert.equal(resolveUnitModel({ role: "verifier" }, { env }), "verifier");
  assert.equal(resolveUnitModel({ role: "releaser" }, { env }), "worker");
});

test("resolveUnitModel resolves aliases before picking a model", () => {
  const env = {};
  assert.equal(resolveUnitModel({ role: "research" }, { env }), "worker");
  assert.equal(resolveUnitModel({ role: "review" }, { env }), "verifier");
});

test("resolveUnitModel applies environment overrides by role", () => {
  const env = {
    TASKHAND_WORKER_MODEL: "worker-env",
    TASKHAND_VERIFIER_MODEL: "verifier-env",
  };
  assert.equal(resolveUnitModel({ role: "scout" }, { env }), "worker-env");
  assert.equal(resolveUnitModel({ role: "builder" }, { env }), "worker-env");
  assert.equal(resolveUnitModel({ role: "releaser" }, { env }), "worker-env");
  assert.equal(resolveUnitModel({ role: "verifier" }, { env }), "verifier-env");
});

test("resolveUnitModel ignores empty environment values", () => {
  const env = { TASKHAND_WORKER_MODEL: "", TASKHAND_VERIFIER_MODEL: "   " };
  assert.equal(resolveUnitModel({ role: "builder" }, { env }), "worker");
  assert.equal(resolveUnitModel({ role: "verifier" }, { env }), "verifier");
});

test("resolveUnitModel lets an explicit unit model win over role and environment", () => {
  const env = { TASKHAND_WORKER_MODEL: "worker-env", TASKHAND_VERIFIER_MODEL: "verifier-env" };
  assert.equal(resolveUnitModel({ role: "builder", model: "unit-model" }, { env }), "unit-model");
  assert.equal(resolveUnitModel({ role: "verifier", model: "unit-model" }, { env }), "unit-model");
  assert.equal(resolveUnitModel({ role: "builder", model: "  padded  " }, { env }), "padded");
  assert.equal(resolveUnitModel({ role: "builder", model: "unit-model", hard: true }, { env }), "unit-model");
});

test("resolveUnitModel routes hard units through the hard environment override", () => {
  const env = { TASKHAND_HARD_MODEL: "hard-env", TASKHAND_WORKER_MODEL: "worker-env" };
  assert.equal(resolveUnitModel({ role: "builder", hard: true }, { env }), "hard-env");
  assert.equal(resolveUnitModel({ role: "verifier", hard: true }, { env }), "hard-env");
  assert.equal(resolveUnitModel({ role: "builder", hard: false }, { env }), "worker-env");
});

test("resolveUnitModel falls back to the role default for hard units without an override", () => {
  const env = { TASKHAND_HARD_MODEL: "   " };
  assert.equal(resolveUnitModel({ role: "builder", hard: true }, { env }), "worker");
  assert.equal(resolveUnitModel({ role: "verifier", hard: true }, { env }), "verifier");
});

test("resolveUnitModel reads the live process environment when no env is passed", () => {
  const saved = process.env.TASKHAND_HARD_MODEL;
  process.env.TASKHAND_HARD_MODEL = "live-hard";
  try {
    assert.equal(resolveUnitModel({ role: "builder", hard: true }), "live-hard");
  } finally {
    if (saved === undefined) delete process.env.TASKHAND_HARD_MODEL;
    else process.env.TASKHAND_HARD_MODEL = saved;
  }
});

test("resolveUnitModel honors a custom roles directory", () =>
  withTempDir((dir) => {
    writeFileSync(join(dir, "verifier.md"), "---\nname: verifier\ndefaultModel: custom-verifier\nreadOnly: true\n---\n", "utf8");
    assert.equal(resolveUnitModel({ role: "verifier" }, { env: {}, rolesDir: dir }), "custom-verifier");
    assert.equal(resolveUnitModel({ role: "builder" }, { env: {}, rolesDir: dir }), "worker");
  }));

test("resolveUnitModel rejects an unknown role", () => {
  assert.throws(() => resolveUnitModel({ role: "bogus" }, { env: {} }), /Unknown role/);
  assert.throws(() => resolveUnitModel({}, { env: {} }), /Unknown role/);
});
