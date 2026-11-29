#!/usr/bin/env node

import { readFileSync, realpathSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MAX_REQUIREMENTS = 3;
export const MAX_FILES = 4;
export const MIN_CHECKS = 1;

export const VALIDATOR = fileURLToPath(new URL("../vendor/ilang/ilang_grammar_validator.py", import.meta.url));

const ILANG_HEADER = "::ILANG::v5.0::TASK";

const ILANG_BLOCKS = {
  objective: "::OBJECTIVE{",
  files: "::MODULE{FILES|",
  requirements: "::MODULE{REQUIRE|",
  boundary: "::BOUNDARY{",
  acceptance: "::RUBRIC{",
  report: "::MODULE{REPORT|",
};

const LEGACY_SECTIONS = ["Goal", "Files", "Requirements", "Off-limits", "Acceptance", "Report"];

const STEP_PATTERNS = [
  [/\bfirst\b[^.;\n]*\bthen\b/gi, "first…then"],
  [/\bthen\b/i, "then"],
  [/\bfinally\b/i, "finally"],
  [/\bstep\s*\d+/i, "step N"],
];

export function lintIlang(text) {
  mkdirSync(tmpdir(), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), "ilang-order-"));
  const file = join(dir, "order.md");
  try {
    writeFileSync(file, text);
    execFileSync("python3", ["-I", VALIDATOR, "--lint", file, "--strict"], { stdio: "pipe" });
    return [];
  } catch (e) {
    if (e.code === "ENOENT") throw new Error("order check needs python3 to run the iLang validator, and python3 was not found");
    const out = String(e.stdout ?? "");
    const lines = out.split("\n").filter((l) => /\[(ERROR|WARN)/.test(l)).map((l) => l.replace(`${file}:`, "line "));
    return lines.length ? lines : [out.trim() || String(e.message)];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const stripMentions = (text) =>
  text
    .replace(/`[^`]*`/g, "")
    .replace(/"[^"]*"/g, "")
    .replace(/\([^)]*\)/g, "");

function findSteps(text) {
  const spans = [...text.matchAll(STEP_PATTERNS[0][0])];
  const residual = spans.length ? text.replace(STEP_PATTERNS[0][0], " ") : text;
  const steps = spans.map(() => STEP_PATTERNS[0][1]);
  for (const [re, word] of STEP_PATTERNS.slice(1)) if (re.test(residual)) steps.push(word);
  return steps;
}

const isIlangOrder = (text) => /^::ILANG::v\d+\.\d+::TASK\s*$/m.test(text) || /^::OBJECTIVE\{/m.test(text);

function splitIlangBlocks(text) {
  const blocks = [];
  let cur = null;
  let untrustedEnd = null;
  for (const line of text.split("\n")) {
    if (untrustedEnd) {
      if (line.trim() === untrustedEnd) untrustedEnd = null;
      continue;
    }
    const open = line.match(/^<<<(\S+)\s*$/);
    if (open) {
      untrustedEnd = open[1];
      cur = null;
      continue;
    }
    if (line.startsWith("::")) {
      cur = { head: line, body: [] };
      blocks.push(cur);
    } else if (cur && /^\s/.test(line)) cur.body.push(line);
  }
  return blocks;
}

const countItems = (lines) => lines.filter((l) => /^(?:\s*- |\s*\d+\.\s)/.test(l)).length;

function checkIlangOrder(text, lint, maxFiles = MAX_FILES) {
  const blocks = splitIlangBlocks(text);
  const of = (marker) => blocks.filter((b) => b.head.startsWith(marker));
  const body = (marker) => of(marker).flatMap((b) => b.body);

  const requirements = countItems(body(ILANG_BLOCKS.requirements));
  const files = countItems(body(ILANG_BLOCKS.files));
  const checks = of(ILANG_BLOCKS.acceptance).filter((b) => /\|check:cmd\|/.test(b.head) && /\|run:"[^"]+"/.test(b.head)).length;
  const objective = of(ILANG_BLOCKS.objective)[0];
  const steps = findSteps(stripMentions([...(objective?.body ?? []), ...body(ILANG_BLOCKS.requirements)].join("\n")));

  const problems = [];
  const nonBlank = text.split("\n").filter((l) => l.trim());
  if (nonBlank[0]?.trim() !== ILANG_HEADER || nonBlank.at(-1)?.trim() !== ILANG_HEADER)
    problems.push(`first and last lines must both be ${ILANG_HEADER}`);
  for (const [name, marker] of Object.entries(ILANG_BLOCKS))
    if (!of(marker).length) problems.push(`missing "${name}" block (${marker}…)`);
  if (objective && !/^\s*DONE_WHEN:/m.test(objective.body.join("\n"))) problems.push("::OBJECTIVE is missing a DONE_WHEN: line");
  if (requirements > MAX_REQUIREMENTS)
    problems.push(`Requirements has ${requirements} items, over the limit of ${MAX_REQUIREMENTS} — split the order`);
  if (files > maxFiles) problems.push(`Files has ${files} entries, over the limit of ${maxFiles} — split the order`);
  if (checks < MIN_CHECKS) problems.push(`Acceptance has no ::RUBRIC with check:cmd|run:"…"`);
  if (steps.length) problems.push(`Goal/Requirements contain sequential-step words: ${steps.join(", ")} — split the order`);
  for (const l of lint(text)) problems.push(`iLang check: ${l}`);

  return { ok: problems.length === 0, problems, stats: { requirements, files, checks, steps } };
}

function splitLegacySections(text) {
  const sections = new Map();
  let cur = null;
  let inFence = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    else if (!inFence) {
      const m = line.match(/^#(?!#)\s*(.+)$/);
      if (m) {
        cur = { title: m[1].trim(), lines: [] };
        sections.set(cur.title, cur);
        continue;
      }
    }
    cur?.lines.push(line);
  }
  return sections;
}

function checkLegacyOrder(text, maxFiles = MAX_FILES) {
  const sections = splitLegacySections(text);
  const lines = (name) => sections.get(name)?.lines ?? [];

  const requirements = countItems(lines("Requirements"));
  const files = countItems(lines("Files"));
  const checks = (lines("Acceptance").join("\n").match(/check:"[^"]*"/g) ?? []).length;
  const steps = findSteps(stripMentions([...lines("Goal"), ...lines("Requirements")].join("\n")));

  const problems = [];
  for (const name of LEGACY_SECTIONS) if (!sections.has(name)) problems.push(`missing section "${name}"`);
  if (requirements > MAX_REQUIREMENTS)
    problems.push(`Requirements has ${requirements} items, over the limit of ${MAX_REQUIREMENTS} — split the order`);
  if (files > maxFiles) problems.push(`Files has ${files} entries, over the limit of ${maxFiles} — split the order`);
  if (checks < MIN_CHECKS) problems.push(`Acceptance has no check:"…" item`);
  if (steps.length) problems.push(`Goal/Requirements contain sequential-step words: ${steps.join(", ")} — split the order`);

  return { ok: problems.length === 0, problems, stats: { requirements, files, checks, steps } };
}

export function checkOrder(text, { lint = lintIlang, maxFiles = MAX_FILES } = {}) {
  return isIlangOrder(text) ? checkIlangOrder(text, lint, maxFiles) : checkLegacyOrder(text, maxFiles);
}

try {
  if (import.meta.url === pathToFileURL(realpathSync(process.argv[1] ?? "")).href) {
    const argv = process.argv.slice(2);
    const flagAt = argv.indexOf("--max-files");
    const file = argv.find((arg, index) => !arg.startsWith("--") && (flagAt === -1 || index !== flagAt + 1));
    const maxFiles = flagAt === -1 ? MAX_FILES : Number(argv[flagAt + 1]);
    if (!file || !Number.isInteger(maxFiles) || maxFiles < 1) {
      process.stderr.write("usage: node order-check.mjs <order-file> [--max-files <positive int>]\n");
      process.exitCode = 1;
    } else {
      const result = checkOrder(readFileSync(file, "utf8"), { maxFiles });
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      process.exitCode = result.ok ? 0 : 1;
    }
  }
} catch {}
