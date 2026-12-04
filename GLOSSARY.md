# Taskhand

The vocabulary of delegating coding work to headless agents under a deterministic control plane, where acceptance is a command a machine can re-run and a worker's report is not itself proof. iLang v5.0, the concrete syntax of a work order, is an externally introduced format; this glossary uses it and does not define it.

## Parties

**Orchestrator**:
The role accountable for splitting work, for each **Work Order**, and for acceptance of the result. It is not the author of the change the order describes.
_Avoid_: Planner, dispatcher, main session, lead

**Worker**:
The headless coding agent bound to a single **Work Order**, whose only deliverable back to the **Orchestrator** is an **Evidence Proposal**. It is not a second orchestrator.
_Avoid_: Agent, coder, subagent, assistant

**Cross-Model Verifier**:
A reviewer on a different model from the **Worker**, whose verdict is the merge gate for a **Wave**. The verdict is a decision, not advice.
_Avoid_: Reviewer, linter, judge, second pass

## Work

**Work Order**:
The bounded instruction for one piece of delegated work: the objective, the files in scope, the constraints, and the **Rubric**s that define done. It is written in iLang v5.0, an externally introduced format that this context uses and does not define.
_Avoid_: Prompt, ticket, task, spec

**Unit**:
One independently dispatchable slice of a **Wave**, identified by its own role, write scope, and **Rubric**s. Units of one wave have disjoint write scopes.
_Avoid_: Job, subtask, ticket

**Wave**:
A parallel group of at most five **Unit**s that share one plan and block any wave that depends on them. A one-unit wave exists only when the plan records why the work cannot be split.
_Avoid_: Batch, sprint, stage, phase

## Acceptance

**Rubric**:
The done-condition on a **Work Order** or **Unit**. At least one rubric per order is a command a machine can re-run; a human-only judgment is not enough to release the work.
_Avoid_: Test, checklist item, acceptance criterion

**Evidence Proposal**:
A **Worker**'s claim that a **Rubric** passed, offered to the **Orchestrator** as a proposal rather than proof. Acceptance is a separate act from the claim.
_Avoid_: Proof, evidence, log, result

**Bounded Rework**:
A returned attempt on a rejected **Unit**, of which a unit may have at most two. The attempt after the second rejection is outside rework.
_Avoid_: Retry, revision, iteration, fixup

**Takeover**:
The state of a **Unit** whose **Bounded Rework** is spent, in which the **Orchestrator** owns the remaining change. It is not a third rework round.
_Avoid_: Escalation, manual fix, override, exception

**Exception**:
A recorded bypass in which the **Orchestrator** makes a change with no **Work Order**, recorded in the delivery note and logged as an exception because the order would cost more than the change or because the owner required it. An exception is not a failed **Unit** and not a **Takeover**.
_Avoid_: Shortcut, special case, waiver, takeover
