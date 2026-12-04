import { execFileSync } from "node:child_process";
import { extname } from "node:path";

import { DEFAULT_LARGE_FILE_LINES, MAX_FILES, MAX_REQUIREMENTS, MIN_CHECKS } from "./order-check.mjs";
import { CANONICAL_ROLES, ROLE_ALIASES } from "./taskhand-roles.mjs";

export const MAX_WAVE_UNITS = 5;
export const MAX_EXTENDED_FILES = 6;
export const MIN_SINGLE_UNIT_NOTE_CHARS = 6;

const PLAN_FIELDS = Object.freeze(["planId", "date", "repo", "waves"]);
const WAVE_FIELDS = Object.freeze([
  "id", "dependsOn", "dependsOnUnits", "postCheck", "singleUnitReason", "singleUnitNote",
  "allowMixedSpeedReason", "balanceOverrideReason", "maxSkewRatio", "units",
]);
const UNIT_FIELDS = Object.freeze([
  "id", "title", "role", "hard", "target", "why", "writeFiles", "readFiles", "inspectFiles",
  "allowEmptyDiff", "allowComments", "requirements", "rubrics", "syncArtifacts", "dimensions", "model", "extraFilesReason", "reworkRound",
]);
export const SINGLE_UNIT_REASONS = Object.freeze(["wave0-contract", "release-merge", "micro-fix", "serial-dep"]);
export const SINGLE_UNIT_REASON_SEMANTICS = Object.freeze({
  "wave0-contract": "Wave 0 lands the shared contract or interface baseline first; no independent object can run in parallel yet.",
  "release-merge": "Merging, releasing or submitting can only run serially, so it cannot split into parallel work.",
  "micro-fix": "A micro fix touching at most 2 files costs more to split than to keep whole.",
  "serial-dep": "The same file or a strictly serial dependency; parallel work would write-conflict.",
});
const EXAMPLE_PLAN = Object.freeze({
  planId: "schema-example",
  date: "2026-01-01",
  waves: [
    {
      id: "wave1",
      dependsOn: [],
      postCheck: "node --test tests/core.test.mjs",
      units: [
        {
          id: "core",
          title: "Build the core module",
          role: "builder",
          target: "Implement the core exports in src/core.mjs",
          why: "Give downstream units a stable interface",
          writeFiles: ["src/core.mjs"],
          requirements: ["Implement the core exports and write no comments."],
          rubrics: [{ label: "core behavior tests", check: "cmd", run: "node --test tests/core.test.mjs", expect: 0 }],
        },
        {
          id: "cli",
          title: "Build the command-line entry",
          role: "builder",
          target: "Implement the CLI entry in src/cli.mjs",
          why: "Ship the entry alongside the core in one wave",
          writeFiles: ["src/cli.mjs"],
          requirements: ["Parse arguments and write no comments."],
          rubrics: [{ label: "CLI behavior tests", check: "cmd", run: "node --test tests/cli.test.mjs", expect: 0 }],
        },
      ],
    },
    {
      id: "wave2",
      dependsOn: ["wave1"],
      units: [
        {
          id: "audit",
          title: "Audit the interface contract",
          role: "scout",
          target: "Audit the core interface contract",
          why: "Start once the core lands",
          allowEmptyDiff: true,
          inspectFiles: ["src/core.mjs"],
          requirements: ["List contract gaps with locating evidence."],
          rubrics: [{ label: "contract audit", check: "cmd", run: "node --test tests/contract.test.mjs", expect: 0 }],
        },
        {
          id: "docs",
          title: "Write the usage docs",
          role: "builder",
          target: "Complete the usage guide in docs/usage.md",
          why: "Write docs in parallel once the contract is confirmed",
          writeFiles: ["docs/usage.md"],
          requirements: ["Document usage against the confirmed contract."],
          rubrics: [{ label: "docs assertions", check: "cmd", run: "node --test tests/docs.test.mjs", expect: 0 }],
        },
      ],
    },
  ],
});
const WAVE_COMMANDS = Object.freeze(["check", "dispatch", "verify", "rework", "record", "integrate", "status"]);
const CLI_COMMANDS = Object.freeze(["dispatch", "note", "log"]);
const CLI_NOTE_KINDS = Object.freeze(["exception", "takeover", "rework", "publish", "rollback"]);

const COMMENTABLE_EXTS = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".css"]);
const DIRECTIVE_PATTERNS = [
  /^\s*#!/, /^\s*eslint-(?:disable(?:-next-line|-line)?|enable)(?:\s|$)/i,
  /^\s*@ts-(?:expect-error|ignore|nocheck|check)(?:\s|$|:)/, /(?:^|\s)noqa(?::|\s|$)/i,
  /\bSPDX-[A-Za-z0-9-]+\s*:/i, /@license\b/i,
  /^\s*(?:license\b|licensed\s+under\b|copyright\b|(?:mit|apache|bsd|isc|gpl|lgpl|mpl)\s+license\b)/i,
];
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function buildWaveSchema() {
  return {
    planFields: [...PLAN_FIELDS], waveFields: [...WAVE_FIELDS], unitFields: [...UNIT_FIELDS],
    singleUnitReasons: [...SINGLE_UNIT_REASONS], singleUnitReasonSemantics: { ...SINGLE_UNIT_REASON_SEMANTICS },
    example: structuredClone(EXAMPLE_PLAN), roles: [...CANONICAL_ROLES], roleAliases: { ...ROLE_ALIASES },
    commands: { wave: [...WAVE_COMMANDS], cli: [...CLI_COMMANDS], noteKinds: [...CLI_NOTE_KINDS] },
    limits: {
      maxWaveUnits: MAX_WAVE_UNITS, maxExtendedFiles: MAX_EXTENDED_FILES, maxRequirements: MAX_REQUIREMENTS,
      maxFiles: MAX_FILES, minChecks: MIN_CHECKS, largeFileLines: DEFAULT_LARGE_FILE_LINES,
      minSingleUnitNoteChars: MIN_SINGLE_UNIT_NOTE_CHARS,
    },
  };
}

export function buildOrderTemplate({ planId = "sample-task", date = new Date().toISOString().slice(0, 10) } = {}) {
  return [
    "::ILANG::v5.0::TASK",
    `[TYPE:task][ID:${planId}-1][DATE:${date}][LANG:en]`,
    "",
    "::OBJECTIVE{id:g1|owner:user|version:1}",
    "  target: State the goal as one deliverable outcome",
    "  WHY: Write the trade-off so unstated choices follow the goal",
    "  DONE_WHEN: Every machine-runnable RUBRIC passes",
    "",
    "::MODULE{FILES|title:Files}",
    "  - scripts/taskhand-schema.mjs",
    "",
    "::MODULE{REQUIRE|title:Requirements}",
    "  1. State the change and its constraints, keeping module boundaries independent",
    "",
    "::BOUNDARY{never:Touch credentials (keys, passwords, .env, keychain)|scope:task}",
    "",
    "::RUBRIC{T1: unit tests pass|check:cmd|run:\"node --test scripts/taskhand-schema.test.mjs\"|expect:0}",
    "",
    "::MODULE{REPORT|title:Report}",
    "  Commit locally in the worktree (do not push). Run each RUBRIC and answer EVIDENCE and STATUS lines.",
    "  End with the changed files, commit id and any problems.",
    "",
    "::ILANG::v5.0::TASK",
    "",
  ].join("\n");
}

export function buildWaveHelp(schema = buildWaveSchema()) {
  const verbs = ["schema", "template", "help", ...schema.commands.wave];
  return [
    `taskhand-wave: ${verbs.join("|")} --plan <wave-plan.json> [--wave <id>]`,
    "state: TASKHAND_HOME (default ~/.taskhand); wave state in $TASKHAND_HOME/waves, worktrees in $TASKHAND_HOME/wt",
    "check: --plan --wave --out-dir",
    "dispatch: --plan --wave --out-dir --base --dry-run --force --timeout-min",
    "verify: --plan --wave --out-dir --base --timeout-min --prepare --verdict --verdict-file --commits --units",
    "rework: --plan --wave --out-dir --base --timeout-min",
    "record: --plan --wave --out-dir --base --backend --units --task-ids --rework",
    "integrate: --plan --wave --out-dir --base --commits --timeout-min --skip-verify --no-cleanup --units",
    "status: --plan --wave --out-dir",
    `plan: ${schema.planFields.join(",")}`,
    `wave: ${schema.waveFields.join(",")}`,
    `unit: ${schema.unitFields.join(",")}`,
    `roles: ${schema.roles.join("|")} (aliases ${Object.keys(schema.roleAliases).join("|")})`,
    `limits: units<=${schema.limits.maxWaveUnits} files<=${schema.limits.maxFiles} requirements<=${schema.limits.maxRequirements} checks>=${schema.limits.minChecks} large>${schema.limits.largeFileLines}`,
    `single-unit: ${schema.singleUnitReasons.join("|")} + >=${schema.limits.minSingleUnitNoteChars} chars note`,
  ].join("\n");
}

export function buildCliHelp(schema = buildWaveSchema()) {
  return [
    `taskhand: ${schema.commands.cli.join("|")}`,
    "dispatch: --cwd <dir> --prompt-file <task.md> --task <name> --unit <n> [--hard] [--model <id>] [--magpie-model <id>] [--channel auto|magpie|primary|alt] [--engine auto|claude|zcode] [--mode yolo|build|edit|plan|guarded] [--timeout-min <n>] [--skip-check] [--resume <sessionId>]",
    `note: --kind ${schema.commands.noteKinds.join("|")} --task <name> --unit <n> --detail <text>`,
    "log: [--days <n>]",
  ].join("\n");
}

function isDirective(body) {
  return DIRECTIVE_PATTERNS.some((re) => re.test(body));
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void",
  "throw", "case", "do", "else", "yield", "await",
]);

function regexAllowed(line, index, prev) {
  if (!prev) return true;
  if (prev === '"' || prev === "'" || prev === "`" || prev === ")" || prev === "]") return false;
  if (prev === "+" || prev === "-") {
    const tail = line.slice(0, index).trimEnd();
    return !(tail[tail.length - 1] === prev && tail[tail.length - 2] === prev);
  }
  if (/[A-Za-z0-9_$]/.test(prev)) {
    const word = /[A-Za-z0-9_$]+$/.exec(line.slice(0, index));
    return word !== null && REGEX_PRECEDING_KEYWORDS.has(word[0]);
  }
  return true;
}

function collectAddedLinesByFile(diffOutput) {
  const byFile = new Map();
  let file = null;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;

  for (const raw of diffOutput.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (raw.startsWith("+")) {
        if (file) byFile.get(file).add(newLine);
        newLine += 1;
        newLeft -= 1;
      } else if (raw.startsWith("-")) {
        oldLeft -= 1;
      } else if (raw.startsWith(" ")) {
        newLine += 1;
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue;
    }
    if (raw.startsWith("diff --git ")) {
      file = null;
      continue;
    }
    if (raw.startsWith("+++ ")) {
      const path = raw.slice(4).trim();
      file = path === "/dev/null" ? null : path.replace(/^b\//, "");
      if (file && !byFile.has(file)) byFile.set(file, new Set());
      continue;
    }
    if (raw.startsWith("--- ")) continue;
    const hunk = HUNK_RE.exec(raw);
    if (hunk) {
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      newLine = Number(hunk[3]);
    }
  }
  return byFile;
}

function readCommittedFile(repo, headSha, file) {
  try {
    return execFileSync("git", ["-C", repo, "show", `${headSha}:${file}`], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

function trimBlockBody(rawBody) {
  return rawBody
    .split("\n")
    .map((line) => line.replace(/^\s*\*+\s?/, "").trim())
    .filter(Boolean)
    .join("\n");
}

function scanCssComments(source) {
  const comments = [];
  let line = 1;
  let quote = null;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\n") {
      line += 1;
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        if (source[i + 1] === "\n") line += 1;
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const startLine = line;
      const start = i + 2;
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line += 1;
        i += 1;
      }
      const endLine = line;
      const body = trimBlockBody(source.slice(start, i));
      comments.push({ startLine, endLine, kind: "block", text: body });
      if (i < source.length) i += 1;
    }
  }
  return comments;
}

function scanJsComments(source) {
  const comments = [];
  const templates = [];
  let line = 1;
  let quote = null;
  let inRegex = false;
  let regexClass = false;
  let prev = "";
  let i = 0;

  if (source.startsWith("#!")) {
    const nl = source.indexOf("\n");
    if (nl === -1) return comments;
    i = nl + 1;
    line = 2;
  }

  for (; i < source.length; i += 1) {
    const ch = source[i];
    const frame = templates[templates.length - 1];

    if (ch === "\n") {
      line += 1;
      if (inRegex) {
        inRegex = false;
        regexClass = false;
      }
      if (quote) quote = null;
      continue;
    }

    if (frame && frame.depth === null) {
      if (ch === "\\") {
        if (source[i + 1] === "\n") line += 1;
        i += 1;
        continue;
      }
      if (ch === "`") {
        templates.pop();
        prev = "`";
        continue;
      }
      if (ch === "$" && source[i + 1] === "{") {
        i += 1;
        frame.depth = 0;
        prev = "{";
      }
      continue;
    }

    if (quote) {
      if (ch === "\\") {
        if (source[i + 1] === "\n") line += 1;
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        prev = ch;
      }
      continue;
    }

    if (inRegex) {
      if (ch === "\\") {
        if (source[i + 1] === "\n") line += 1;
        i += 1;
        continue;
      }
      if (regexClass) {
        if (ch === "]") regexClass = false;
        continue;
      }
      if (ch === "[") {
        regexClass = true;
        continue;
      }
      if (ch === "/") {
        inRegex = false;
        prev = "/";
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "`") {
      templates.push({ depth: null });
      prev = "`";
      continue;
    }
    if (ch === "/") {
      const next = source[i + 1];
      if (next === "/") {
        const startLine = line;
        const nl = source.indexOf("\n", i + 2);
        const end = nl === -1 ? source.length : nl;
        const body = source.slice(i + 2, end).trim();
        comments.push({ startLine, endLine: startLine, kind: "line", text: body });
        i = end - 1;
        continue;
      }
      if (next === "*") {
        const startLine = line;
        const start = i + 2;
        i += 2;
        while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
          if (source[i] === "\n") line += 1;
          i += 1;
        }
        const endLine = line;
        const body = trimBlockBody(source.slice(start, i));
        comments.push({ startLine, endLine, kind: "block", text: body });
        if (i < source.length) i += 1;
        continue;
      }
      if (regexAllowed(source, i, prev)) {
        inRegex = true;
        regexClass = false;
        continue;
      }
      prev = "/";
      continue;
    }
    if (ch === "{") {
      if (frame) frame.depth += 1;
      prev = ch;
      continue;
    }
    if (ch === "}") {
      if (frame && frame.depth === 0) {
        frame.depth = null;
        prev = ch;
        continue;
      }
      if (frame) frame.depth -= 1;
      prev = ch;
      continue;
    }
    if (!/\s/.test(ch)) prev = ch;
  }
  return comments;
}

function scanSourceComments(file, source) {
  return extname(file).toLowerCase() === ".css" ? scanCssComments(source) : scanJsComments(source);
}

function commentTouchesAddedLines(comment, addedLines) {
  for (let ln = comment.startLine; ln <= comment.endLine; ln += 1) {
    if (addedLines.has(ln)) return true;
  }
  return false;
}

function eligibleFiles(changedFiles) {
  const list = Array.isArray(changedFiles) ? changedFiles : [];
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    const file = typeof entry === "string" ? entry.trim() : "";
    if (!file || !COMMENTABLE_EXTS.has(extname(file).toLowerCase()) || seen.has(file)) continue;
    seen.add(file);
    out.push(file);
  }
  return out;
}

function diffText(repo, baseHead, headSha, files) {
  return execFileSync(
    "git",
    ["-C", repo, "diff", "-U0", "--no-color", "--no-ext-diff", `${baseHead}..${headSha}`, "--", ...files],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
}

export function checkDiffNoComments(repo, baseHead, headSha, changedFiles) {
  const scannedFiles = eligibleFiles(changedFiles);
  if (scannedFiles.length === 0) return { ok: true, scannedFiles, violations: [] };
  const addedByFile = collectAddedLinesByFile(diffText(repo, baseHead, headSha, scannedFiles));
  const violations = [];

  for (const file of scannedFiles) {
    const addedLines = addedByFile.get(file);
    if (!addedLines || addedLines.size === 0) continue;
    const source = readCommittedFile(repo, headSha, file);
    if (source === null) continue;
    for (const comment of scanSourceComments(file, source)) {
      if (!commentTouchesAddedLines(comment, addedLines)) continue;
      if (isDirective(comment.text)) continue;
      violations.push({ file, line: comment.startLine, kind: comment.kind, text: comment.text });
    }
  }
  return { ok: violations.length === 0, scannedFiles, violations };
}
