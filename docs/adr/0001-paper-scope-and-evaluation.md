# Paper scope and evaluation

We publish taskhand as an open-source control plane whose deterministic parts are worktree isolation, a tool deny list, a command guard, and the static work-order and wave gates, with the **Cross-Model Verifier** as a model-review gate above them whose verdict is not deterministic, evaluated over a 47-day window with a de-identified production trace and a zero-cost deterministic benchmark, and we archive a native LaTeX single-column preprint on Zenodo under CC-BY-4.0.

## Status

accepted

## Context

The claim worth publishing is not a coding agent and not a prompt format. It is that delegation stays checkable when the deterministic parts sit in front of the model: worktree isolation, a tool deny list, a command guard, and the static work-order and wave gates. The **Cross-Model Verifier** is a model-review gate on top of those; model distinctness is configured via role cards and environment variables rather than enforced in code, its verdict is not deterministic, and a deterministic state-machine gate enforces it. iLang v5.0 is an externally introduced order format. The paper uses it and does not claim it.

The production trace over a 47-day window comes from taskhand's pre-open-source internal deployment and is evidence that this plane was used, not a lab script. The trace is de-identified before it is cited. The benchmark costs nothing because the score is the same command **Rubric** a **Wave** already re-runs. No model call is part of the score.

The report is a native LaTeX preprint in a single column, so the source is the paper rather than a conference template converted afterwards. Zenodo archives that preprint under CC-BY-4.0 and mints the DOI.

## Considered options

**Tool documentation only.** A repository guide with no empirical claim. Rejected. Readers can already get the command surface from the repository, and the decision this record exists to defend is the evaluation claim.

**End-to-end LLM ablation.** Scoring whole agent stacks against each other, or removing layers and letting a model judge the difference. Rejected. The score would then depend on the model under test, the comparison would mix control-plane effects with model effects, and each run would spend model calls to produce a number that will not stand still.

## Consequences

**Threats to validity.** The production trace is one operator over a 47-day window: 33 active days out of the 47-day window, a 13-day gap without dispatches, and wave logs covering only the final 8 days, across evolving worker engines and model families, so it does not estimate how another team would fare. De-identification removes the raw sessions, so a reader cannot replay the trace. The study does not ablate models, so a gain cannot be assigned to a model. Deterministic rubrics do not score work whose done-ness is a judgment. The paper states these limits next to the claim.

**Irreversible DOI de-identification gate.** Zenodo keeps a published version, and the DOI points at it. Names, paths, client work, and secrets that would re-identify the trace must be gone before the first upload. A later version can add text. It cannot pull the first record back. De-identification is a release gate, not a cleanup pass.
