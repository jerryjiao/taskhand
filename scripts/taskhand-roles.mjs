import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const CANONICAL_ROLES = ["scout", "builder", "verifier", "releaser"];

export const ROLE_ALIASES = {
  scout: "scout",
  builder: "builder",
  verifier: "verifier",
  releaser: "releaser",
  research: "scout",
  implementation: "builder",
  design: "builder",
  test: "builder",
  general: "builder",
  review: "verifier",
  release: "releaser",
};

export const ALL_ROLES = new Set(Object.keys(ROLE_ALIASES));

const DEFAULT_ROLES_DIR = fileURLToPath(new URL("../roles", import.meta.url));
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function stripQuotes(value) {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function parseScalar(value) {
  const trimmed = value.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((item) => stripQuotes(item.trim())).filter(Boolean);
  }
  return stripQuotes(trimmed);
}

function parseFrontmatter(body) {
  const out = {};
  let key = null;
  for (const line of body.split(/\r?\n/)) {
    const entry = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(line);
    if (entry) {
      key = entry[1];
      out[key] = entry[2].trim() === "" ? [] : parseScalar(entry[2]);
      continue;
    }
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    if (item && key && Array.isArray(out[key])) out[key].push(stripQuotes(item[1].trim()));
  }
  return out;
}

function parseSectionList(lines, heading) {
  const out = [];
  let active = false;
  for (const line of lines) {
    const title = /^##\s+(.*)$/.exec(line);
    if (title) {
      active = title[1].trim().toLowerCase() === heading;
      continue;
    }
    if (!active) continue;
    const item = /^\s*[-*]\s+(.*)$/.exec(line);
    if (item) out.push(item[1].trim());
  }
  return out;
}

function toList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === "string" && value.trim()) {
    return value.split(/[\s,]+/).map((item) => stripQuotes(item)).filter(Boolean);
  }
  return [];
}

function aliasesFor(canonical) {
  return Object.entries(ROLE_ALIASES)
    .filter(([alias, target]) => target === canonical && alias !== canonical)
    .map(([alias]) => alias);
}

function parseRoleCardMarkdown(text) {
  const raw = String(text ?? "");
  const frontmatter = FRONTMATTER_RE.exec(raw);
  const meta = frontmatter ? parseFrontmatter(frontmatter[1]) : {};
  const body = frontmatter ? raw.slice(frontmatter[0].length) : raw;
  const lines = body.split(/\r?\n/);
  return {
    name: typeof meta.name === "string" && meta.name.trim() ? meta.name.trim() : null,
    aliases: toList(meta.aliases),
    defaultModel: typeof meta.defaultModel === "string" && meta.defaultModel.trim() ? meta.defaultModel.trim() : null,
    readOnly: meta.readOnly === true,
    boundaries: parseSectionList(lines, "boundaries"),
    report: parseSectionList(lines, "report"),
  };
}

const BUILTIN_CARDS = {
  scout: {
    name: "scout",
    aliases: aliasesFor("scout"),
    defaultModel: "worker",
    readOnly: true,
    boundaries: [
      "Read-only: never modify repository files.",
      "Cite each finding with a path and line number, or a full URL.",
      "Mark checks you did not run as not measured.",
      "Do not touch credentials.",
    ],
    report: ["One line per finding with its source", "A list of not-measured checkpoints"],
  },
  builder: {
    name: "builder",
    aliases: aliasesFor("builder"),
    defaultModel: "worker",
    readOnly: false,
    boundaries: [
      "Change only the paths declared in the order.",
      "Write no comments in code; keep machine directives.",
      "Commit locally in the worktree when done; do not push.",
      "Do not touch credentials.",
    ],
    report: ["Changed file list", "One evidence line per acceptance check", "Commit id and problems encountered"],
  },
  verifier: {
    name: "verifier",
    aliases: aliasesFor("verifier"),
    defaultModel: "verifier",
    readOnly: true,
    boundaries: [
      "Change no files; read the diff and the repository only.",
      "Re-run the acceptance commands yourself.",
      "Do not lower acceptance thresholds.",
      "Do not touch credentials.",
    ],
    report: ["One verdict line, accepted or rejected", "Evidence per checkpoint", "Commands run and result summaries"],
  },
  releaser: {
    name: "releaser",
    aliases: aliasesFor("releaser"),
    defaultModel: "worker",
    readOnly: false,
    boundaries: [
      "Confirm all acceptance checks pass before releasing.",
      "Ask before any irreversible external release.",
      "Do not touch credentials.",
    ],
    report: ["Merge and release action list", "Post-release verification", "Rollback point"],
  },
};

export function normalizeRole(raw) {
  const key = String(raw ?? "").trim().toLowerCase();
  const canonical = Object.prototype.hasOwnProperty.call(ROLE_ALIASES, key) ? ROLE_ALIASES[key] : null;
  if (!canonical) {
    throw new Error(
      `Unknown role: ${raw} (canonical ${CANONICAL_ROLES.join("|")}, aliases ${Object.keys(ROLE_ALIASES).join("|")})`,
    );
  }
  return canonical;
}

export function loadRoleCard(raw, opts = {}) {
  const role = normalizeRole(raw);
  const rolesDir = opts.rolesDir ?? DEFAULT_ROLES_DIR;
  const path = join(rolesDir, `${role}.md`);
  let text = null;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const builtin = BUILTIN_CARDS[role];
  const parsed = text === null ? builtin : parseRoleCardMarkdown(text);
  return {
    role,
    name: parsed.name || role,
    aliases: parsed.aliases.length ? parsed.aliases : builtin.aliases,
    defaultModel: parsed.defaultModel ?? builtin.defaultModel,
    readOnly: parsed.readOnly,
    boundaries: parsed.boundaries.length ? parsed.boundaries : builtin.boundaries,
    report: parsed.report.length ? parsed.report : builtin.report,
    source: text === null ? "builtin" : "file",
    path,
  };
}

function envString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function resolveUnitModel(unit = {}, opts = {}) {
  const env = opts.env ?? process.env;
  if (typeof unit.model === "string" && unit.model.trim()) return unit.model.trim();
  const role = normalizeRole(unit.role);
  const fallback = loadRoleCard(role, opts).defaultModel;
  if (unit.hard) return envString(env.TASKHAND_HARD_MODEL) ?? fallback;
  const key = role === "verifier" ? "TASKHAND_VERIFIER_MODEL" : "TASKHAND_WORKER_MODEL";
  return envString(env[key]) ?? fallback;
}
