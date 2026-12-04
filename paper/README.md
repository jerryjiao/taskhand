# Taskhand Paper

Chinese reading guide: [README.zh-CN.md](./README.zh-CN.md) (中文导读), also compiled as a PDF guide: [guide-zh.pdf](./guide-zh.pdf) (source `guide-zh.tex`, build with `make pdf-zh`).

Source files for *Taskhand: A Deterministic Control Plane for Delegated Coding Work, with a 47-Day De-identified Production Study*.

Text is licensed under CC-BY-4.0. Code in this repository is licensed under the MIT License.

## Preprint

Published on Zenodo: <https://zenodo.org/records/24833066>

- Version DOI: <https://doi.org/10.5281/zenodo.24833066>
- Concept DOI (all versions): <https://doi.org/10.5281/zenodo.24833065>

## Requirements

- Node.js 22 or newer
- Python 3 (for the vendored iLang v5.0 grammar validator)
- A TeX distribution with `latexmk`, `pdflatex`, `xelatex`, `bibtex`, `tikz`, `booktabs`, `tabularx`, `fancyhdr`, `natbib`, `xfp`, and `hyperref` (tested with TinyTeX / TeX Live 2026). Building `guide-zh.pdf` additionally needs the `xeCJK` package and the macOS fonts Songti SC and Hiragino Sans GB.

## One-command reproduction

From this directory (`paper/`):

```sh
make reproduce
```

This runs, in order:

1. `make check` — verifies that `main.tex` uses every macro from `generated-stats.tex`, passes all 17 cross-foot additive identities, contains no hardcoded experimental numbers in the body, matches the title in `../CITATION.cff`, and stays aligned with the data figures.
2. `node paper/scripts/export-telemetry.mjs --from-anon --verify` (from the repository root) — rebuilds the telemetry summary from the released de-identified records in `data/`, checks the arithmetic and structural invariants of `parallelism.intervals` against the anonymous dispatch rows, and compares the result with `data/telemetry-summary.json`.
3. `node paper/scripts/export-telemetry.mjs --self-test` — runs the export script's de-identification, interval-aggregation, and tamper-rejection self-tests.
4. `node paper/scripts/check-selfhost.mjs` — verifies that `data/self-hosting-case.json` reconciles across waves, rounds, categories, and summary totals and contains no private paths or terms.
5. `node paper/scripts/gen-latex-macros.mjs --check` — checks that `generated-stats.tex` matches the committed JSON summaries.
6. `node paper/scripts/bench-guard.mjs --check` — re-runs the command guard benchmark and checks the results against `data/bench-guard-results.json`.
7. `node paper/scripts/bench-gates.mjs --check` — re-runs the order and wave gate benchmark and checks the results against `data/bench-gates-results.json`.
8. `make pdf` — builds `main.pdf` with `latexmk` and fails if `main.log` reports any overfull or underfull boxes, or any undefined references or citations.

The raw production log is private and is not in this repository. Only the de-identified event lists (`data/telemetry-dispatches.jsonl`, `data/telemetry-waves.jsonl`) and derived summaries are released. Because de-identification truncates timestamps in the JSONL files to the hour, `parallelism.intervals` in `data/telemetry-summary.json` is aggregated from the raw millisecond dispatch intervals during export (`source: "raw-ms-intervals"`). When running `--from-anon --verify` without the raw log, `export-telemetry.mjs` recomputes every other summary field from the released JSONL records and validates `parallelism.intervals` via anonymous arithmetic and structural invariants (matching dispatch count and cumulative millisecond duration, `unionMs + savedMs === sumMs`, `clusterSumMs - clusterUnionMs === savedMs`, speedup ratios, overlap-cluster bounds, and peak-simultaneous coverage bounds).

## Re-running benchmarks and regenerating files

The `make reproduce` target verifies committed artifacts without overwriting them. To regenerate outputs from scratch, run from the repository root (benchmark latency varies slightly across machines):

```sh
node paper/scripts/bench-guard.mjs
node paper/scripts/bench-gates.mjs
node paper/scripts/gen-latex-macros.mjs
make -C paper pdf
```

## Building and cleaning

```sh
make pdf
make pdf-zh
make clean
```

`make clean` removes LaTeX and BibTeX build intermediates and keeps `main.pdf` and `guide-zh.pdf`. `make pdf-zh` builds `guide-zh.pdf` with `latexmk` and XeLaTeX and fails if `guide-zh.log` reports any overfull boxes or undefined references or citations.

## Files

- `guide-zh.tex` — Chinese reading guide source (中文导读, XeLaTeX)
- `guide-zh.pdf` — compiled Chinese reading guide
- `main.tex` — manuscript source
- `README.zh-CN.md` — Chinese reading guide (中文导读)
- `main.pdf` — compiled preprint
- `refs.bib` — BibTeX bibliography (13 entries)
- `generated-stats.tex` — generated `\Th*` macros bound to `data/*.json`
- `figures/` — four TikZ figures (`fig-architecture.tex`, `fig-state-machine.tex`, `fig-guard-eval.tex`, `fig-telemetry.tex`)
- `data/` — de-identified trace files and benchmark results
- `scripts/` — telemetry export, self-hosting ledger check, macro generator, and deterministic benchmarks

## Archiving

The preprint is archived on Zenodo under CC-BY-4.0: record <https://zenodo.org/records/24833066>, version DOI <https://doi.org/10.5281/zenodo.24833066>, concept DOI <https://doi.org/10.5281/zenodo.24833065>.
