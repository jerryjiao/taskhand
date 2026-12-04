.DEFAULT_GOAL := pdf
.PHONY: pdf pdf-zh clean check reproduce

define lint_script
const fs = require("fs");
const main = fs.readFileSync("main.tex", "utf8");
const gen = fs.readFileSync("generated-stats.tex", "utf8");
const cff = fs.readFileSync("../CITATION.cff", "utf8");

const macros = new Map();
for (const m of gen.matchAll(/\\newcommand\{\\(Th[A-Za-z]+)\}\{([^}]*)\}/g)) {
  macros.set(m[1], m[2]);
}
const used = new Set([...main.matchAll(/\\(Th[A-Za-z]+)(?![A-Za-z])/g)].map((m) => m[1]));
const missing = [...macros.keys()].filter((k) => !used.has(k));
const unknown = [...used].filter((k) => !macros.has(k));
if (missing.length) throw new Error("unused macros: " + missing.join(", "));
if (unknown.length) throw new Error("unknown macros: " + unknown.join(", "));
const crossFoots = [
  ["ThOutcomeTaskDispatchedTasks", ["ThOutcomeTaskFirstPassTasks", "ThOutcomeTaskReworkedOrResumedTasks", "ThOutcomeTaskTakeoverTaggedTasks"]],
  ["ThDispatchTasks", ["ThOutcomeTaskDispatchedTasks"]],
  ["ThEventTakeover", ["ThOutcomeTaskTakeoverTaggedTasks", "ThOutcomeTaskNonDispatchedTaskTakeovers", "ThOutcomeTaskUntaggedTakeoverEvents"]],
  ["ThOutcomeWaveMergedWaves", ["ThWaveStatusIntegrated", "ThWaveStatusCleanupPending"]],
  ["ThOutcomeWaveMultiUnitWaves", ["ThWaveConcurrencyTwo", "ThWaveConcurrencyThree", "ThWaveConcurrencyFour", "ThWaveConcurrencyFive"]],
  ["ThOutcomeWaveReworkedWaves", ["ThWaveReworkWaves"]],
  ["ThOutcomeWaveVerifyAcceptedWaves", ["ThWaveVerifyAccepted"]],
  ["ThParallelWaveSingleUnitWaves", ["ThWaveConcurrencyOne"]],
  ["ThParallelWaveMultiUnitWaves", ["ThOutcomeWaveMultiUnitWaves"]],
  ["ThOutcomeWaveTotalUnits", ["ThParallelWaveSingleUnitWaves", "ThParallelWaveMultiUnitUnits"]],
  ["ThParallelIntervalSumMs", ["ThDispatchDurationMsTotal"]],
  ["ThParallelIntervalSumMs", ["ThParallelIntervalUnionMs", "ThParallelIntervalSavedMs"]],
  ["ThParallelIntervalClusterSumMs", ["ThParallelIntervalClusterUnionMs", "ThParallelIntervalSavedMs"]],
  ["ThDispatchEvents", ["ThCostPrimaryDispatches", "ThCostOtherDispatches"]],
  ["ThCostPrimaryTotalTokens", ["ThCostPrimaryInputTokens", "ThCostPrimaryOutputTokens"]],
  ["ThDispatchTokensTotal", ["ThCostPrimaryTotalTokens", "ThCostOtherTotalTokens"]],
  ["ThDispatchDurationMsTotal", ["ThCostPrimaryDurationMs", "ThCostOtherDurationMs"]],
];
for (const [total, parts] of crossFoots) {
  const sum = parts.reduce((value, key) => value + Number(macros.get(key)), 0);
  if (sum !== Number(macros.get(total))) throw new Error("cross-foot broken: " + parts.join(" + ") + " != " + total);
}

const body = main.slice(main.indexOf("\\begin{document}"));
const stripped = body
  .replace(/\\(setcounter|addtocounter|setlength)\{[^}]*\}\{[^}]*\}/g, "")
  .replace(/\\(label|ref|cite[a-z]*|url|path|figinput|input)\{[^}]*\}/g, "")
  .replace(/\\texttt\{[^}]*\}/g, "")
  .replace(/\x24[^\x24]*\x24/g, "")
  .replace(/\\(Decimal|DecimalTwo|Percent|Integer|FormatNumber)\{[^}]*\}/g, "")
  .replace(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}\b/g, "")
  .replace(/\bv\d+(\.\d+)+\b/g, "")
  .replace(/\bCC-BY-\d+(\.\d+)?\b/g, "")
  .replace(/\[[0-9.]+(?:pt|mm|cm|em|ex)\]/g, "")
  .replace(/\\Th[A-Za-z]+/g, "");
const literals = [...stripped.matchAll(/\b\d+(?:\.\d+)?\b/g)].map((m) => m[0]);
if (literals.length) throw new Error("literal numbers in body: " + literals.join(", "));

const expectedTitle = (cff.match(/^preferred-citation:[\s\S]*?^\s+title:\s*"([^"]+)"/m) || [])[1];
const titleDef = (main.match(/\\newcommand\{\\PaperTitle\}\[1\]\{([^}]+)\}/) || [])[1];
if (!expectedTitle || !titleDef) throw new Error("title definition or CITATION.cff title missing");
const resolvedTitle = titleDef
  .replace("#1", " ")
  .replace(/\\WindowDays\b/g, String(Math.round(Number(macros.get("ThSpanDays")))));
if (resolvedTitle !== expectedTitle) {
  throw new Error("title mismatch: " + resolvedTitle + " !== " + expectedTitle);
}

const tel = fs.readFileSync("figures/fig-telemetry.tex", "utf8");
if (!/\\Th[A-Za-z]+/.test(tel)) {
  const mustHave = [
    String(Math.round(Number(macros.get("ThSpanDays")))) + " days",
    "n{=}" + macros.get("ThEventsTotal"),
    macros.get("ThActiveDays") + " active days",
    "dispatch/" + macros.get("ThEventDispatch"),
    "exception/" + macros.get("ThEventException"),
    "publish/" + macros.get("ThEventPublish"),
    "rework/" + macros.get("ThEventRework"),
    "takeover/" + macros.get("ThEventTakeover"),
    macros.get("ThWaveCount") + " waves",
    macros.get("ThWavePlans") + " plans",
    macros.get("ThWaveProjects") + " projects",
    "0/" + macros.get("ThWaveConcurrencyZero"),
    "1/" + macros.get("ThWaveConcurrencyOne"),
    "2/" + macros.get("ThWaveConcurrencyTwo"),
    "3/" + macros.get("ThWaveConcurrencyThree"),
    "4/" + macros.get("ThWaveConcurrencyFour"),
    "5/" + macros.get("ThWaveConcurrencyFive"),
    "integrated " + macros.get("ThWaveStatusIntegrated"),
    "cleanup\\_pending " + macros.get("ThWaveStatusCleanupPending"),
    "dispatched " + macros.get("ThWaveStatusDispatched"),
    "rework\\_needed " + macros.get("ThWaveStatusReworkNeeded"),
    "dispatch\\_failed " + macros.get("ThWaveStatusDispatchFailed"),
    "accepted " + macros.get("ThWaveVerifyAccepted"),
    "rejected " + macros.get("ThWaveVerifyRejected"),
    "pending " + macros.get("ThWaveVerifyPending"),
    "failed " + macros.get("ThWaveVerifyFailed"),
    "none " + macros.get("ThWaveVerifyNone"),
  ];
  for (const needle of mustHave) {
    if (!tel.includes(needle)) throw new Error("fig-telemetry drift: missing " + needle);
  }
}

const guardFig = fs.readFileSync("figures/fig-guard-eval.tex", "utf8");
if (!/\\Th[A-Za-z]+/.test(guardFig)) {
  const mustHave = [
    "n{=}" + macros.get("ThGuardCasesCuratedHarmful"),
    macros.get("ThGuardInScopeCases") + " in-scope",
    macros.get("ThGuardOutOfScopeCases") + " out-of-scope",
    "n{=}" + macros.get("ThGuardCasesKnownHeldout"),
    "n{=}" + macros.get("ThGuardIndepHarmfulCases"),
  ];
  for (const needle of mustHave) {
    if (!guardFig.includes(needle)) throw new Error("fig-guard-eval drift: missing " + needle);
  }
}
console.log("check ok:", macros.size, "macros,", crossFoots.length, "cross-foots,", "0 body literals");
endef
export lint_script

check:
	@node -e "$$lint_script"

pdf: check
	latexmk -pdf -interaction=nonstopmode -halt-on-error main.tex
	@if grep -E "Overfull|Underfull|Warning:.*(Citation|Reference).*undefined|There were undefined" main.log; then exit 1; fi

pdf-zh:
	latexmk -xelatex -interaction=nonstopmode -halt-on-error guide-zh.tex
	@if grep -E "Overfull|Warning:.*(Citation|Reference).*undefined|There were undefined" guide-zh.log; then exit 1; fi

clean:
	latexmk -c main.tex
	-latexmk -c -xelatex guide-zh.tex
	rm -f main.aux main.bbl main.blg main.fdb_latexmk main.fls main.log main.out main.run.xml main-blx.bib main.synctex.gz main.xdv
	rm -f guide-zh.aux guide-zh.log guide-zh.out guide-zh.fls guide-zh.fdb_latexmk guide-zh.synctex.gz guide-zh.xdv

reproduce: check
	cd .. && node paper/scripts/export-telemetry.mjs --from-anon --verify
	cd .. && node paper/scripts/export-telemetry.mjs --self-test
	cd .. && node paper/scripts/check-selfhost.mjs
	cd .. && node paper/scripts/gen-latex-macros.mjs --check
	cd .. && node paper/scripts/bench-guard.mjs --check
	cd .. && node paper/scripts/bench-gates.mjs --check
	$(MAKE) pdf
