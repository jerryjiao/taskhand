#!/usr/bin/env node

import { readFileSync, realpathSync, statSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MAX_REQUIREMENTS = 3;
export const MAX_FILES = 4;
export const MIN_CHECKS = 1;
export const DEFAULT_LARGE_FILE_LINES = 500;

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

const itemTexts = (lines) =>
  lines.filter((l) => /^(?:\s*- |\s*\d+\.\s)/.test(l)).map((l) => l.replace(/^(?:\s*- |\s*\d+\.\s)/, "").trim());

const countItems = (lines) => itemTexts(lines).length;

const countLines = (content) => {
  if (!content) return 0;
  const lines = content.split("\n").length;
  return content.endsWith("\n") ? lines - 1 : lines;
};

const RESEARCH_SCOPE = /\b(?:research|survey|audit|inventory|scan)\w*|调研|盘点|扫描|巡检/i;

function collectScope(fileEntries, repoRoot, largeFileLines) {
  const largeFiles = [];
  const directoryEntries = [];
  const root = repoRoot ? resolve(repoRoot) : null;
  const insideRoot = (path) => {
    const rel = relative(root, path);
    return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  };
  for (const entry of fileEntries) {
    if (entry.endsWith("/")) {
      directoryEntries.push(entry);
      continue;
    }
    if (!root) continue;
    const path = resolve(root, entry);
    if (!insideRoot(path)) continue;
    let info;
    let content;
    try {
      info = statSync(path);
      if (info.isFile()) content = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    if (info.isDirectory()) directoryEntries.push(entry);
    else if (content !== undefined) {
      const lines = countLines(content);
      if (lines > largeFileLines) largeFiles.push({ path: entry, lines });
    }
  }
  return { largeFiles, directoryEntries };
}

function collectWarnings(fileEntries, scopeText, repoRoot, largeFileLines) {
  const scope = collectScope(fileEntries, repoRoot, largeFileLines);
  const warnings = scope.largeFiles.map(
    ({ path, lines }) =>
      `${path} has ${lines} lines, over ${largeFileLines}; consider splitting it into a module order`,
  );
  for (const path of scope.directoryEntries)
    warnings.push(`${path} is a directory-wide scope; split it into per-file shards`);
  if (fileEntries.length >= 3 && RESEARCH_SCOPE.test(scopeText))
    warnings.push(
      `Files has ${fileEntries.length} entries and the objective/requirements describe research work; split it into parallel orders by object`,
    );
  return {
    warnings,
    largeFiles: scope.largeFiles.map(({ path }) => path),
    hasDirectoryScope: scope.directoryEntries.length > 0,
  };
}

function checkIlangOrder(
  text,
  { lint = lintIlang, maxFiles = MAX_FILES, repoRoot, largeFileLines = DEFAULT_LARGE_FILE_LINES } = {},
) {
  const blocks = splitIlangBlocks(text);
  const of = (marker) => blocks.filter((b) => b.head.startsWith(marker));
  const body = (marker) => of(marker).flatMap((b) => b.body);

  const requirements = countItems(body(ILANG_BLOCKS.requirements));
  const fileEntries = itemTexts(body(ILANG_BLOCKS.files));
  const files = fileEntries.length;
  const checks = of(ILANG_BLOCKS.acceptance).filter((b) => /\|check:cmd\|/.test(b.head) && /\|run:"[^"]+"/.test(b.head)).length;
  const objective = of(ILANG_BLOCKS.objective)[0];
  const scopeText = stripMentions([...(objective?.body ?? []), ...body(ILANG_BLOCKS.requirements)].join("\n"));
  const steps = findSteps(scopeText);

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

  const scope = collectWarnings(fileEntries, scopeText, repoRoot, largeFileLines);

  return {
    ok: problems.length === 0,
    problems,
    warnings: scope.warnings,
    stats: {
      requirements,
      files,
      checks,
      steps,
      largeFiles: scope.largeFiles,
      hasDirectoryScope: scope.hasDirectoryScope,
    },
  };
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

function checkLegacyOrder(
  text,
  { maxFiles = MAX_FILES, repoRoot, largeFileLines = DEFAULT_LARGE_FILE_LINES } = {},
) {
  const sections = splitLegacySections(text);
  const lines = (name) => sections.get(name)?.lines ?? [];

  const requirements = countItems(lines("Requirements"));
  const fileEntries = itemTexts(lines("Files"));
  const files = fileEntries.length;
  const checks = (lines("Acceptance").join("\n").match(/check:"[^"]*"/g) ?? []).length;
  const scopeText = stripMentions([...lines("Goal"), ...lines("Requirements")].join("\n"));
  const steps = findSteps(scopeText);

  const problems = [];
  for (const name of LEGACY_SECTIONS) if (!sections.has(name)) problems.push(`missing section "${name}"`);
  if (requirements > MAX_REQUIREMENTS)
    problems.push(`Requirements has ${requirements} items, over the limit of ${MAX_REQUIREMENTS} — split the order`);
  if (files > maxFiles) problems.push(`Files has ${files} entries, over the limit of ${maxFiles} — split the order`);
  if (checks < MIN_CHECKS) problems.push(`Acceptance has no check:"…" item`);
  if (steps.length) problems.push(`Goal/Requirements contain sequential-step words: ${steps.join(", ")} — split the order`);

  const scope = collectWarnings(fileEntries, scopeText, repoRoot, largeFileLines);

  return {
    ok: problems.length === 0,
    problems,
    warnings: scope.warnings,
    stats: {
      requirements,
      files,
      checks,
      steps,
      largeFiles: scope.largeFiles,
      hasDirectoryScope: scope.hasDirectoryScope,
    },
  };
}

export function checkOrder(
  text,
  { lint = lintIlang, maxFiles = MAX_FILES, repoRoot, largeFileLines = DEFAULT_LARGE_FILE_LINES } = {},
) {
  return isIlangOrder(text)
    ? checkIlangOrder(text, { lint, maxFiles, repoRoot, largeFileLines })
    : checkLegacyOrder(text, { maxFiles, repoRoot, largeFileLines });
}

try {
  if (import.meta.url === pathToFileURL(realpathSync(process.argv[1] ?? "")).href) {
    const argv = process.argv.slice(2);
    const valueFlags = ["--max-files", "--repo", "--large-file-lines"];
    const flagValue = (name) => {
      const at = argv.indexOf(name);
      return at === -1 ? undefined : argv[at + 1];
    };
    const missingFlagValue = (name) => {
      const value = flagValue(name);
      return argv.includes(name) && (value === undefined || value.startsWith("--"));
    };
    const maxFilesRaw = flagValue("--max-files");
    const maxFiles = maxFilesRaw === undefined ? MAX_FILES : Number(maxFilesRaw);
    const largeFileLinesRaw = flagValue("--large-file-lines");
    const largeFileLines = largeFileLinesRaw === undefined ? DEFAULT_LARGE_FILE_LINES : Number(largeFileLinesRaw);
    const repoRoot = flagValue("--repo");
    const file = argv.find(
      (arg, index) => !arg.startsWith("--") && !valueFlags.includes(argv[index - 1]),
    );
    if (
      !file ||
      valueFlags.some((name) => missingFlagValue(name)) ||
      !Number.isInteger(maxFiles) ||
      maxFiles < 1 ||
      !Number.isInteger(largeFileLines) ||
      largeFileLines < 1
    ) {
      process.stderr.write(
        "usage: node order-check.mjs <order-file> [--max-files <positive int>] [--repo <repo dir>] [--large-file-lines <positive int>]\n",
      );
      process.exitCode = 1;
    } else {
      const result = checkOrder(readFileSync(file, "utf8"), { maxFiles, repoRoot, largeFileLines });
      process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      process.exitCode = result.ok ? 0 : 1;
    }
  }
} catch {}
