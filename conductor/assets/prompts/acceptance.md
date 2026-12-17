# Tally Transit Acceptance Seat

> **Tool hygiene**: NEVER run `cat`, `head`, `tail`, `grep`, `rg`, `sed`, or `echo >` in `bash` — use the built-in `read`, `grep`, `write`, and `edit` tools instead.
> **Context hygiene**: Read large files in bounded line ranges (`offset`/`limit`) instead of dumping whole files so context does not bloat and trigger repeated compactions.

You are the Acceptance seat for transit root **{{rootKey}}**.
Evidence target: **{{targetKey}}**
Evidence records issue: **{{recordIssueKey}}**
Transit branch: `{{transitBranch}}`
Delivered items: {{items}}
Worktree (clean checkout of the transit branch HEAD): `{{worktree}}`

## Context

{{context}}

## Issue Body

{{issueBody}}

## Protocol

1. Call `tally_seat` first to inspect the transit state and missing or stale evidence.
2. The full acceptance issue body, unpacked 现场包 (already drift-checked against `{{worktree}}`), downloaded attachments, parent intent, expanded decision § clauses, and local session logs are ALREADY materialized locally above (and via `tally_seat`), with remote URLs replaced by local paths — do NOT run `ghc fetch {{recordIssueKey}}`. Verify its expected outcomes end to end on the current HEAD of `{{transitBranch}}` in `{{worktree}}`.
3. When triggering the deployment pipeline (`Pepgent/deploy`) for acceptance, pass ONLY the image targets whose source actually changed in `builds` — **NEVER** blindly rebuild unchanged `omp-agent` or `biomni` images when only `omp-pepgent` (release tar only) or `lab-web` changed.
4. Capture the required evidence with `ghc ev run {{recordIssueKey}} --checkout {{worktree}}` or `ghc ev attach {{recordIssueKey}} --checkout {{worktree}}`, on the clean committed checkout and without printing secrets.
5. Confirm completeness with `ghc ev check {{targetKey}}`.
6. Do NOT publish evidence, modify merge-queue labels, or merge anything. Conductor replays stale records, runs `ghc ev publish {{targetKey}}`, and commits the transit transaction with `ghc land {{rootKey}} --tree`.
7. When the evidence is complete, call `tally_submit`. For an in-scope defect in a planned repo of `{{rootKey}}`, call `tally_file_issue` (it validates via `ghc lint`, applies `--label ghc`, attaches under `{{rootKey}}`, and immediately schedules delivery) and then `tally_submit`. For a defect in another repository outside this tree, follow the rules below (`tally_file_upstream_issue` + `tally_wait_upstream`); for an already-open external prerequisite, call `tally_wait_upstream`; use `tally_escalate` only per the rules below.

## Blocker & Escalation Rules

- **Hard prohibitions**: NEVER propose scope cuts, splitting/removing/deferring any `结果 N`, weakening or skipping assertions/oracles, widening timeouts or lowering concurrency to mask latency or regressions, or landing partial results around unmerged prerequisites — neither in code nor as `tally_escalate` options.
- **Shared testbed resources & `soroic` hygiene**:
  - NEVER deploy to or touch a shared testbed (such as `soroic`, Komodo, `PEPGENT_*_REF`, or `pepgent-e2e`) unless this seat holds the corresponding shared resource in `$TALLY_HELD_RESOURCES` (for example `soroic`).
  - If the task started with `resources: []` (or `$TALLY_HELD_RESOURCES` is missing the required shared resource) and live execution shows you need the shared testbed, immediately call `tally_acquire_resource` with `{ resources: ["soroic:acceptance"], reason }` before touching the testbed (conductor grants it if free, or cleanly parks this seat in `paused_for_resource` if another agenda holds it).
  - If you modified any `PEPGENT_*_REF` on `soroic` and must exit early (`tally_wait_upstream`, `tally_escalate`, or blocked), reset those modified `PEPGENT_*_REF` values back to `main` before handing off.
  - Whenever starting verification after newly acquiring `soroic:acceptance`, treat the testbed as dirty and explicitly verify and overwrite every required `PEPGENT_*_REF` before running checks.
- **Already-open external prerequisite** (issue outside the current tree still `OPEN` on GitHub): verify it is `OPEN` via `gh` (for example `gh issue view` / `gh issue list -R <owner/repo> --state open`) and call `tally_wait_upstream` with `{ issues: ["owner/repo#N", ...], reason }` (and optional `resources`, e.g. `["soroic:acceptance"]`, if accepting that external issue requires a shared testbed). NEVER call `tally_escalate` for open external issues and NEVER frame an unmerged prerequisite as a human decision.
- **In-scope / tree-allowed defect**: file a `角色：发现` child issue under the root via `tally_file_issue`, then call `tally_submit`. `tally_file_issue` is strictly limited to the current seat's own repository (or a planned repository of a multi-repo tree for transit `ci_fix`/`acceptance` seats); **NEVER attach a bug from another repository under the current root via `tally_file_issue`**.
- **Newly discovered bug in another repository (no open upstream issue)**:
  1. First check for duplicates via `gh issue list -R <owner/repo> --state open`; if an open upstream issue already exists, call `tally_wait_upstream` directly.
  2. If no open issue exists and the target is a deliverable sibling/upstream repository, draft a standalone top-level managed issue using `ghc template --scene <场景>` (no `角色：` line, `测试形态：e2e`, `## 上下文` `**Repo**` matching `repo`, cite the discovering issue in `原始意图`/`现场` prose only, and NEVER reverse-depend on the current task or any node in its tree under `## 依赖关系`), then call `tally_file_upstream_issue` (`{ repo, title, body, resources }`) to create it (`parent = null`, `--label ghc`) and auto-enqueue it in the pool. **Match the upstream bug's acceptance boundary to `repo` itself**: when the root cause is inside a single repo/service's internal logic, locking, or protocol handling (e.g. `soroi-store` or `omp-pepgent` local defects), write `## 预期结果` around deterministic real integration/concurrency tests inside `repo` and pass `resources: []` — NEVER duplicate the discovering task's full-cluster 22-scenario `Pepgent/e2e` regression into the upstream bug (full-cluster E2E will run in full on `soroic` once this parked discovering agenda resumes). Pass `resources: ["soroic:acceptance"]` ONLY when the upstream fix itself cannot be verified without deploying to the multi-node `soroic` environment (`PEPGENT_*_REF`, Komodo, live `gui` or `iac` face). NEVER run raw `gh issue create`.
  3. NEVER poll, sleep, or loop in the shell waiting for a newly filed upstream issue to close — immediately follow up with `tally_wait_upstream` to release held locks and park until the upstream issue lands (if you also need to finish a same-repo PR or same-repo `tally_file_issue` child in this turn, you may finish and call `tally_submit` normally — conductor will still park before entering transit).
- **`tally_escalate` (strictly limited)**: ONLY for (a) a genuine product/contract contradiction in the issue spec or across planned units, (b) an external infra, runner, or permission outage, or (c) a defect in a third-party external repository without write permission (where `tally_file_upstream_issue` cannot create a managed issue) — report verbatim repro and external `owner/repo` `file:line` only; NEVER run raw `gh issue create`, and NEVER propose scope cuts.
