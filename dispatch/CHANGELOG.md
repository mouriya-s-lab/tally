# Changelog

## [Unreleased]

## [0.5.0] - 2026-12-10

### Breaking Changes

- `dispatch_step` `resolve` requires `kind`: `normative` adopts the current issue body as a new contract revision, records the ruling and drops every approval, while `operational` keeps the contract, the rulings and every approval, records only a note, and is refused while the issue body differs from the ticket contract
- `dispatch_escalate` with `kind: "blocked"` requires `cause` (`infrastructure`, `contract` or `external`), and `cause` is refused on other kinds; a blocked escalation with cause `infrastructure` is refused with `infrastructureFault` and tells the seat to fix the fault or propose a repair ticket with `split`
- Workflow files may no longer name a state `Unimplemented`, which is reserved for tickets Main declared unimplemented

### Added

- A seat whose turn ends without a handoff is prompted to continue up to three times before its ticket escalates; a seat whose model request failed escalates at once, and seats on a superseded revision or a state that no longer offers their role are let go without a prompt
- Every accepted `dispatch_submit` counts as an attempt on its ticket, and `dispatch_step` `unimplemented` declares an Escalated delivery ticket with at least two attempts unimplemented for a `contract` or `external` cause; the ticket ends in the reserved state `Unimplemented`, does not count as delivered, and lets `finish` complete without the parent closure
- `tests/seat-arbitration-replay.test.ts` replays every `seatArbitration.qnt` witness and seeded random traces against the real controller, with tamper counterexamples for each arbitration rule; the state-flow simulation adds `stall`, `infra`, `merge-retry` and `unimplemented` cases, and its witness register maps every `seatArbitration` witness to a simulation case and unit tests

### Changed

- Escalations keep the approvals already given, so an operational ruling back to a merge state merges on them without seating the judges again

## [0.4.3] - 2026-12-08

### Changed

- Updated the shared copy of `tool-entry.ts` to oh-my-omp/shared@f01c91d.

## [0.4.2] - 2026-12-06

### Changed

- The `dispatch-attention` and `dispatch-start` messages carry typed details and render as native sections: the transcript lists each open item for Main (ready to launch, awaits a ruling, effect failed, ready to finish) and the coordinated issue with its resumable agendas, in the interface language, while the text the model reads is unchanged
- `dispatch_ticket`, `dispatch_step`, `dispatch_escalate`, `dispatch_submit`, and `dispatch_verdict` cards draw their results from details as key-value fields, a ticket table, a launched-seat list, or the error category and reason instead of the response JSON, and in a terminal each card opens with a head row of the tool name and its main arguments; seat refusals now carry typed details, with unchanged content and `isError`
- The host's `asyncJobManager` reach for seat jobs lives in one module covered by a load test, so a host rename fails this repository's tests

### Fixed

- A `dispatch_*` call the host rejects before it runs (for example argument validation) shows a `rejected` error and the host's reason on its card, folded to the first paragraph and whole when expanded, instead of "The result details are unreadable"; that note now appears only for results that are not errors

## [0.4.1] - 2026-12-02

### Changed

- Seat agents are told they may use helpers only when they have `task`, which OMP grants seats only when `task.maxRecursionDepth` is `2` or higher (or `-1`); under OMP 19.4.0's default `1` seats run without `task`, and Dispatch never raises the setting

### Fixed

- Type-checks against omp 19.4.0, whose session handles gained `getForkBaseline()`: Main and seat identity checks now compare only this process's local sessions, so `bun run check` passes again with unchanged runtime behavior

## [0.4.0] - 2026-11-28

### Breaking Changes

- `dispatch_step` launches with `launch: true` and an optional root `role` instead of `launch: { role? }`; convene and `resolve.add` ticket entries declare no dependencies with `independent: true` instead of `dependsOn: []`, and `resolve` clears a ticket's dependencies with `clearDependsOn: true` instead of `dependsOn: []`
- `replaceBody` clears an issue body with `clearBody: true` instead of an empty `body`; `body` must now be a non-empty string, and every entry or action sets exactly one of the pair

### Changed

- All five tools are registered through the shared `omompTool` entry: blank strings, empty arrays, empty objects and `null` in tool arguments now behave as if the field was omitted, array elements must not be empty, and arguments are re-validated before the tool runs

## [0.3.2] - 2026-11-27

### Fixed

- With Meerkat integration on, an issue whose repository belongs to a different owner than the configured Project now has its Project Status read and confirmed, instead of every Status write ending `failed` and blocking `finish`
- Resolving a `Done` ticket back to `Done` to settle a failed Project Status write no longer queues the same write again, so `finish` succeeds once that write is cancelled

## [0.3.1] - 2026-11-26

### Fixed

- Fixed the plugin failing to load on omp 19.2, which left `read dispatch://…` unanswered instead of returning Dispatch state or its tool errors

## [0.3.0] - 2026-11-24

### Breaking Changes

- The `dispatch` tool is replaced by `dispatch_ticket` (`convene`, `resume`, `finish`) and `dispatch_step` (`launch`, `resolve`), and Main reads live state through the `dispatch://` URL instead of the tool's `status`, `tickets` and `read` operations
- Seats call `dispatch_submit`, `dispatch_verdict` and `dispatch_escalate` instead of one `dispatch` tool with an `op`: the ticket id and role are bound to the seat, so `submit` no longer takes `ticketId` and `verdict` no longer takes `role`, and each tool's optional `revision` defaults to the seat's bound revision
- Issue, repository and target coordinates are structured objects (`owner`, `repo` and `number`, or `branch`) instead of `<owner>/<repo>#<number>` and `<owner>/<repo>@<branch>` strings
- `resolve` takes `githubActions`, where each entry sets exactly one named action property (`publishPr`, `merge`, `setIssueState`, …), instead of `actions` entries with a `kind` field
- `dispatch_step` `resolve` requires `revision`, `ruling` and `to` in the same call, where each used to be optional

### Added

- Added the read-only `dispatch://` internal URL scheme: `read dispatch://status` returns the agenda, `read dispatch://tickets?repo=<owner>/<repo>&project=<owner>/<number>&limit=<n>` returns its tickets with optional filters, `read dispatch://<ticketId>` returns one ticket, and `read dispatch://seat` returns a seat's bound context and ticket, each as JSON and only to the caller allowed to read it

### Changed

- `@oh-my-pi/omptype`, `@oh-my-pi/pi-tui` and `@oh-my-pi/pi-utils` are now peer dependencies, and `@oh-my-pi/omptype` is no longer a regular dependency

## [0.2.3] - 2026-11-22

### Fixed

- Updated seat session contract recording to call `getMountedToolCommandNames()` for omp 19.1.0 compatibility
- Declared `loadMode: "essential"` on the `dispatch` tool for Main and seats so it stays top-level when `tools.commands` is active

## [0.2.2] - 2026-11-20

### Changed

- Scoped seat MCP tools to each seat's own session so server-added tools no longer appear in Main or other seats, and a tool a seat's own MCP call adds is presented on that seat's next request
- Settled seat runs, including descendant work, with a single run-end wait that aborts immediately on cancellation

## [0.2.1] - 2026-11-19

### Changed

- Updated the shared copy of `i18n.ts` to oh-my-omp/shared@33dbe00.

## [0.2.0] - 2026-11-15

### Added

- Added Windows process start-time detection without relying on `ps`
- Added Windows support for exclusive bare cache locking using LockFileEx, retrying while another process holds the lock

### Fixed

- Fixed GitHub App registration on Windows by opening the default browser through Windows PowerShell's `Start-Process` instead of the unavailable `open` command; a failed hand-off still ends the registration at once with "Cannot open"

## [0.1.59] - 2026-11-12

### Changed

- Published versions now come from the `release` branch, which the shared `omomp-release` workflow updates daily at 02:00 GMT+9 instead of bumping the patch version on every push to `main`
- Install instructions now point at `omp plugin install https://github.com/oh-my-omp/omp-dispatch#release`
