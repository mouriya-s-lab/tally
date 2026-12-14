# dispatch

Dispatch is the state-machine half of [tally](../README.md)'s omp profile `tally`: an external workflow engine that drives GitHub issue graphs to convergence without a human in the loop. Durable tickets move along a configurable state machine whose transitions read deterministic metrics (required CI and mergeability) and independent verdicts; every effect is confirmed against GitHub before the ticket moves on, and only the decisions code cannot make—including issue decomposition, intermediate branching, external contract tools, and landing intermediate branches into default branches—reach a fallback hub. Seats rotate per state and hand off through typed tools, so the session that writes the code never judges it: a work seat's rework forks its own session and keeps its prompt cache, while every judge starts from a blank session. An explicit [seat profile](#seat-profiles) decides how much of the coordinator's omp profile each seat carries. A coordinator runs in one of two forms. Inside an omp session started with `omp --profile tally --dispatch`, Main chooses which independent tickets run concurrently and which dependency edges enforce serial delivery. The standalone `omp-dispatch-coordinator` compiles the agenda from GitHub, convenes, launches and finishes it in code, and wakes a model hub only for the decisions code cannot make. In both forms the workflow decides what happens to each ticket on the way, and every seat runs on the harness its route selects: a native omp session, a top-level omp in Tern, or an OAR runtime such as Antigravity's `agy acp`.

## Demo

[![Watch the Dispatch walkthrough](https://raw.githubusercontent.com/mouriya-s-lab/tally/main/dispatch/docs/demo/dispatch-demo-poster.png)](https://cdn.jsdelivr.net/gh/mouriya-s-lab/tally@main/dispatch/docs/demo/dispatch-demo.mp4)

A 4½-minute walkthrough of one real take, every model on `openai-codex/gpt-6.1-sol`. It starts with an omp session filing a feature as an issue tree: parent [#190](https://github.com/RiriAgent/rt-e2e-20260930-0931/issues/190) with native sub-issues [#186](https://github.com/RiriAgent/rt-e2e-20260930-0931/issues/186) and [#187](https://github.com/RiriAgent/rt-e2e-20260930-0931/issues/187), which are independent, [#188](https://github.com/RiriAgent/rt-e2e-20260930-0931/issues/188) with `Depends on #186`, and [#189](https://github.com/RiriAgent/rt-e2e-20260930-0931/issues/189) with `Depends on #187` and `Depends on #188`; the parent ends with the coordinator link. A click on that link on GitHub reaches the local launcher, which opens a Tern tab running the coordinator for `RiriAgent/rt-e2e-20260930-0931#190`. Main's terminal then plays beside a ticket graph and a seat timeline drawn from the run's agenda state file and seat session logs. Every ticket passes between separate sessions: an Owner, review and accept side by side, Dispatch's own merge, then a post-merge check; the video stops on #186's relay with each seat's agent, session and duration. #186 and #187 start together, #188 starts the moment #186 is Done while #187 is still in review, and #189 waits for the later of its two dependencies; PRs #191–#194 merge and #190 closes. The video pauses and zooms at each of those moments; idle time is cut, the issue authoring plays at 6×, Main's activity at 2× and seat-only stretches at 12×.

## Starting a coordinator

A coordinator starts from the issue it delivers, never from a switch inside a session. The issue carries one link:

```
http://127.0.0.1:47591/<owner>/<repo>/issues/<number>?spec=<percent-encoded JSON>
```

`spec` is one JSON object, `{"cwd": "<absolute local checkout>", "frontend": {"kind": "<frontend>", ...}}`. `cwd` is where the coordinator runs; `frontend` names where its process runs, and every field besides `kind` belongs to that frontend. Unknown fields at either level are refused, so a frontend's options extend the link without changing its path or query grammar. The only frontend today is `{"kind": "tern"}`, which takes no options.

GitHub strips inline `<svg>` from issue bodies, so the link is written as this repository's badge image wrapped in the link, not as a bare URL. The JSON is percent-encoded as a query value; a raw space or parenthesis would end the Markdown link. For `cwd` `/Users/me/src/repo` with Tern:

```markdown
[![Coordinate with Dispatch](https://raw.githubusercontent.com/mouriya-s-lab/tally/main/dispatch/docs/badge/coordinate-with-dispatch.svg)](http://127.0.0.1:47591/<owner>/<repo>/issues/<number>?spec=%7B%22cwd%22%3A%22%2FUsers%2Fme%2Fsrc%2Frepo%22%2C%22frontend%22%3A%7B%22kind%22%3A%22tern%22%7D%7D)
```

Dispatch runs in omp profile `tally`, which the launcher's `install` creates from a tally checkout once the repository's skills are installed (see the [repository README](../README.md)): run `bun install`, then `bun src/launcher/cli.ts install` in this directory; afterwards `/dispatch-launcher install` in a `tally` session does the same. `install` builds the profile with omp's own commands — `omp --profile tally plugin link <this directory>`, `omp --profile tally plugin install https://github.com/oh-my-omp/omp-ask-ng#release`, and `omp --profile tally config set skills.includeSkills` naming the skills under the repository's `skills/` — then writes `~/Library/LaunchAgents/com.ohmyomp.dispatch-launcher.plist`, whose program starts with `trusted-run` when it is on `PATH`, and leaves `127.0.0.1:47591` answering. `uninstall` removes the LaunchAgent and keeps the profile; `status` reports the profile, the LaunchAgent, the GitHub App and its webhook listener. The profile has its own credentials, models and settings, so run `omp --profile tally` once before the first link click and finish omp's first-run setup (sign in, pick a model); until then a coordinator tab opens on that setup. The launcher and the standalone coordinator always run under `tally`.

The launcher holds no state of its own. It reads the link, calls the named frontend, and returns one page naming exactly one outcome: `launched` (the frontend now runs the coordinator in `cwd`: `omp --profile tally --dispatch <owner>/<repo>#<number>`, or the [standalone coordinator](#standalone-coordinator) `omp-dispatch-coordinator --dispatch <owner>/<repo>#<number>` when the `hubHarness` setting is set for `cwd`), `existing` (the frontend already runs a coordinator of either form for that exact reference and started nothing), `rejected` (malformed path or number, a missing, malformed or unknown `spec`, a `cwd` that is not an existing absolute directory, or a request that is not a user's click navigation), or `frontendFailed` (the frontend's own output, or the reason the coordinator settings of `cwd` are invalid). Only `Sec-Fetch-Mode: navigate` with `Sec-Fetch-User: ?1` is served, because any page can GET `127.0.0.1` and GitHub drops Referer on the https→http hop; the click is the operator's authorization. The port and the `spec` grammar are part of the published link contract.

The Tern frontend opens a tab running the coordinator, or focuses the live block that already runs that exact reference. Tern's daemon outlives its window, so it opens a window in `cwd` first whenever no window client is connected: a block started without one would run invisibly. Launches of one reference, from clicks and deliveries alike, run one after another, so a launch that arrives while another is still starting the same coordinator ends `existing` on the block that one started rather than opening a second tab.

### GitHub App trigger

The launcher can also start a coordinator without a click, when a GitHub App delivers an `issues` event. Register the App once with `omp-dispatch-launcher github-app register --webhook-url <https URL> [--org <organization>] [--name <app name>]` (or `/dispatch-launcher github-app register ...`). It opens GitHub's App manifest flow in the browser; after you confirm, GitHub's one-time code is converted into the App's credentials, written to `~/.config/omp-dispatch/github-app.json` with mode `0600`. The App asks for read access to issues and subscribes to `issues` events. Install it on the repositories whose issues may start a coordinator. Registering again replaces the file with a new App's credentials.

The webhook listener runs inside the launcher on `webhookHost:webhookPort` (default `127.0.0.1:47592`) and serves only `POST /github/webhook`, accepting a delivery only when its `X-Hub-Signature-256` matches the App's webhook secret. It is a separate port from the link listener so that exposing it never exposes the click endpoint, whose header check a non-browser client could forge. Dispatch does not provide that exposure: route your own HTTPS tunnel or reverse proxy to the listener, and pass its public URL as `--webhook-url`.

The launcher also serves a Meerkat configuration check on `configCheckHost:configCheckPort` (default `127.0.0.1:47593`; it must differ from the link port `47591` and from `webhookPort`, and an invalid value skips only this listener and is reported at start). `POST /meerkat-config/check` takes `{"files": {"shared/repos.yaml": "<text>", "shared/project.yaml": "<text>", "dispatch/delivery.yaml": "<text>"}}`, which must name exactly those three files (anything else is `400`; any method but `POST` is `405`; the response carries `Access-Control-Allow-Origin: *` and answers `OPTIONS`). It judges the candidate texts in memory with the same schemas the coordinator applies at start, and returns `{"ok": true}` or `{"ok": false, "errors": [{"file", "key", "message"}]}` with `200`. It reads and writes no Meerkat file, so an editor can refuse a save without starting a coordinator.

A delivery starts a coordinator on the event that makes the trigger condition true. A valid launcher link for the issue in its body supplies the frontend and `cwd`. In `label` mode the link is optional: without one, the coordinator runs through Tern in the local checkout that `repoWorkspaces` maps to the issue's repository, so a labelled issue needs nothing in its body. In `link` mode an issue without a valid link for itself never starts one. The condition needs an open issue whose author association is allowed, plus:

| `githubTrigger` | Condition | Events that can make it true |
|---|---|---|
| `link` (default) | the body carries a valid launcher link for this issue | `opened`, `reopened`, `edited` when the edit adds the link |
| `label` | a label from `githubTriggerLabels` (any label when empty), and either a valid launcher link for this issue or a `repoWorkspaces` entry for its repository that names an existing directory | `opened`, `reopened`, `edited` when the edit adds the link, and `labeled` when the added label is the first match |

`repoWorkspaces` is a comma-separated list of `owner/repo=/absolute/path` entries; a path may start with `~/`, repositories match case-insensitively, and a relative path or a repository named twice makes the setting invalid. A labelled issue whose repository has neither a link nor a usable entry is ignored with both reasons. `githubTriggerAssociations` (default `OWNER,MEMBER,COLLABORATOR`) lists the issue author associations GitHub reports that may start a coordinator; it describes the issue's author, not who labeled or edited it. The trigger settings and the App credentials are read on every delivery; `webhookHost` and `webhookPort` are read when the launcher starts, so changing them needs `install` again. Configure them in the `tally` profile like any plugin setting, for example `omp --profile tally plugin config set omp-dispatch githubTrigger label`. The launcher reads the `tally` profile's user-level plugin settings, not a project's `plugin-overrides.json`. Every delivery is answered with its decision once made (`launching`, `ignored` with the reason, or a rejection) and logged to the launcher's log; the frontend launch continues after the answer.

## The coordinator

This section describes `omp --profile tally --dispatch`, the coordinator whose Main is the model of an omp session (the extension is installed only in the `tally` profile, so `omp --dispatch` below always runs there); the [standalone coordinator](#standalone-coordinator) runs the same controller and tools with code in Main's place. `--dispatch` is the whole identity. From `session_start`, the process's Main coordinates that issue and keeps the same native session throughout delivery. One visible startup message tells Main the issue and lists its saved active agendas (`Saved agendas: active: <id>…`), or says `Saved agendas: no saved active agenda`; only a message that lists one tells Main to `resume`. Main reads live state through the read-only internal URL scheme `dispatch://` (`read dispatch://status`, `read dispatch://tickets[?repo=<owner/repo>&project=<owner/num>&limit=<n>]`, and `read dispatch://<ticketId>`), and mutates state through the flat write tools `dispatch_ticket` (`convene`, `resume`, `finish`) and `dispatch_step` (`launch`, `resolve`, `unimplemented`). Ending a coordinator means ending its omp process.

Without the flag the extension registers no active coordinator tools, no timers, and no dispatch state (and `dispatch://` does not inject a global `promptDoc` entry).

Main starts a new agenda with `dispatch_ticket` (`convene`), supplying optional structured `parent` (`{"owner", "repo", "number"}`, omitted when there is none) and `tickets`. Every ticket entry has an `id`, a structured `issue` (`{"owner", "repo", "number"}`), a structured `target` (`{"owner", "repo", "branch"}`), and exactly one of a `dependsOn` array of ticket IDs or `independent: true` for a ticket with no dependencies; an entry may also carry an optional structured `adoptPr` (`{"owner", "repo", "number"}`). All current parent sub-issues must be represented. Dependencies refer to ticket IDs; independent tickets have no edge. Main can change the topology and record exceptional rulings with `dispatch_step` (`resolve`), whose optional `githubActions` array encodes each GitHub write as a dedicated named action property (for example `publishPr`, `merge`, `replaceBody`, `createIssue`, `attachChild`, `rerunChecks`). A saved active agenda is taken over with `dispatch_ticket` (`resume: { agenda }`).

An agenda belongs to the issue that is its `parent` or the `issue` of any of its tickets. A coordinator sees only the active agendas that belong to its launch issue: they alone appear in the startup message, can be resumed, and refuse a new `convene` while one is saved. Resuming any other agenda is refused with `ownershipBlocked` and changes neither its file nor the coordinator. Active agendas of other issues in the same data directory, such as one an earlier coordinator of another issue left behind, stay as they are and do not keep this issue from being convened.

An attached agenda records its coordinator process: the pid and the start time the operating system reports for it (`ps -o lstart`). A coordinator that exits normally writes the agenda back to detached. `resume` asks the operating system about the recorded pid: only a process with that pid and the same start time is the previous coordinator, so a crashed or killed coordinator, or a pid since reused by another process, does not block it. While the previous coordinator still runs, `resume` refuses with `agenda_attached`, naming its pid and start time, and the agenda stays with that process. The agenda state lives on this host, so the check covers coordinators on this host only.

## Standalone coordinator

`omp-dispatch-coordinator --dispatch <owner>/<repo>#<number> [--cwd <dir>] [--preset role-split|single-node]` runs a coordinator without a Main session. It needs `hubHarness`; while that setting is set for a `cwd`, the launcher starts this program there instead of `omp --profile tally --dispatch`, for clicks and GitHub App deliveries alike. It activates the `tally` profile and reads the same `dataDir`, `recomputeIntervalSeconds`, `meerkatConfigDir`, `workflowFile` and `workflowPreset` settings as `omp --dispatch`, while `--preset` selects a [built-in workflow](#workflow) ahead of all of them and an unknown `--preset` stops it before it starts. It also reads these settings, which `omp --dispatch` validates at start too:

| Setting | Value | Effect |
|---|---|---|
| `hubHarness` | `omp` or `oar` | `omp` runs the hub as a top-level omp session in a Tern block; `oar` runs it on the OAR runtime `hubRuntime` names. Empty keeps `omp --dispatch` |
| `hubRuntime` | a lowercase OAR runtime id such as `antigravity`, `claude` or `codex` | required with `oar`, refused with `omp` |
| `hubModel`, `hubEffort` | the hub's model and reasoning effort | empty uses the harness default; refused without `hubHarness` |
| `defaultSeatHarness` | `omp-inproc`, `omp-tern` or `oar:<runtime>` | the seat harness when neither `dispatch:meta` nor the workflow names one, see [Seat harnesses and routing](#seat-harnesses-and-routing); empty means `omp-inproc` under `omp --dispatch` and `omp-tern` here |
| `repoWorkspaces` | `owner/repo=/absolute/path,...` | local checkouts for the label trigger, see [GitHub App trigger](#github-app-trigger) |

An invalid value refuses to start either coordinator and names the setting. A seat routed to `omp-inproc` cannot start here, because native in-process sessions live only inside an `omp --dispatch` process; route it to `omp-tern` or an OAR runtime. The process exits once its agenda finishes. SIGINT or SIGTERM stops it earlier and detaches the agenda, which the next start resumes.

The coordinator drives the agenda in code. It resumes the one saved active agenda of its issue when there is one. Otherwise it reads the issue's native sub-issues and compiles them into an agenda graph. Every sub-issue becomes a ticket with id `<repo>-<number>` (`<owner>-<repo>-<number>` when two repositories share a name). Its dependencies are its `Depends on #N` prose together with its `dispatch:meta` `dependsOn`, and its target is the `dispatch:meta` `target` or its repository's default branch. A dependency outside the tree is satisfied once that issue is closed. A graph without diagnostics is convened at once, every ticket is launched as soon as its dependencies are delivered, and the agenda is finished once everything rests, with the summary `Dispatch finished <issue> without a model turn: …`. A clean agenda therefore costs no coordinator token.

These stop the convene:

- a sub-issue listed twice;
- an invalid `dispatch:meta`, including a judge `forkMode` that would carry the work session's history;
- prose and `dispatch:meta` dependencies that disagree;
- a dependency that is neither in the tree nor a known issue, or one outside the tree that is still open;
- a dependency cycle;
- a ticket without a target branch;
- two or more saved active agendas of the issue.

Any diagnostic puts the coordinator in `ConveneEscalated`: no agenda is written, no seat starts, and the hub is woken with the diagnostics. The graph is compiled again on every tick, so the agenda convenes as soon as the GitHub issues are repaired.

### Hub

The hub is woken only while Attention holds an item it has not been shown yet:

- an `Escalated` ticket or closure, at its revision (`escalated:<ticket>:<revision>`);
- a failed effect (`failed:<ticket>:<effect>`);
- a ticket in `SuspendedOnGraph` (`suspended:<ticket>:<revision>`);
- a `ConveneEscalated` graph (`convene:<digest>`);
- a seat question the hub has to answer (`ask:<id>`).

Launching, running seats and finishing never wake it. A wake is a plain user prompt that lists each open item with the exact MCP call that settles it, for example `dispatch_step {"ticketId":"repo-2","resolve":{"revision":3,"kind":"operational" or "normative","ruling":"<your ruling>","to":"<workflow state to continue in>"}}`. One wake runs at a time, and items that open meanwhile go into the next one. A wake that fails is retried after 10 seconds, doubling up to 5 minutes.

The hub's tools come from a loopback MCP server at `http://127.0.0.1:<port>/mcp/<token>`. The unguessable path token is the whole binding, so the hub needs no credential, header or configuration file. The tools are:

- `dispatch_status`: the driver phase, the open Attention keys and the agenda view;
- `dispatch_tickets` and `dispatch_read`: every ticket, or one ticket or the closure in full;
- `dispatch_ticket` and `dispatch_step`: the same writes Main has under `omp --dispatch`;
- `dispatch_answer_ask`: the answer to a waiting seat question.

With `hubHarness` `oar`, the hub is an OAR session attached to that server and opened with zero changes to the runtime's own configuration. Antigravity (`hubRuntime` `antigravity`, which runs `agy acp`) is the pioneer runtime, and any OAR runtime works the same way. With `hubHarness` `omp`, the hub is `omp` under the coordinator's profile (`--profile=tally`) in a Tern session named `dispatch-hub`. omp has no flag for an MCP server, so its Dispatch tools reach the same server through this extension's bridge mode: with `OMP_DISPATCH_MCP_URL` set, the extension registers each Dispatch MCP tool as an omp tool and nothing else. Every hub tool call is logged with its outcome and, for a refusal, the reason.

### Pane

After every transition the coordinator redraws a pane on its terminal from state alone, with no model call. It shows:

- the agenda as a table, with the closure as its last row;
- every live seat, with its harness and the source of that choice, runtime, time since its last event, pending async jobs, open question, context use against its budget, and cache policy;
- the hub and the open Attention keys;
- the last eight transitions.

```
Dispatch acme/dispatch#1 · running aaaabbbb-1111-4111-8111-111111111111

Agenda
ticket      state             rev  depends     terminal
----------  ----------------  ---  ----------  --------
dispatch-2  Coding            2    -           -
dispatch-3  SuspendedOnGraph  2    dispatch-2  -

Seats
seat                harness    runtime          last event  jobs  ask                               context   cache
------------------  ---------  ---------------  ----------  ----  --------------------------------  --------  ---------
dispatch-2/owner@2  oar(meta)  oar:antigravity  1m15s       2     Which flag name does the contra…  64k/180k  1h hb240s

Hub oar:antigravity: idle · wakes 1 · last 1h1m · resolved dispatch-3
Attention: suspended:dispatch-3:2

Recent transitions
01:58:00 launched dispatch-2
01:59:00 dispatch-3 SuspendedOnGraph behind dispatch-2 on shared.txt
```

### Collisions and `SuspendedOnGraph`

On every tick, the running work seats of different tickets in one repository are compared: the paths each worktree changed against its base, and, where they overlap, a `git merge-tree` probe of the two snapshots. On a real conflict, the seat that started later becomes the follower and the leader keeps running. Dispatch then:

1. snapshots the follower's worktree as `suspended.overlay.patch` with `suspended-manifest.json` (leader, conflicting paths, base, resume state) under `<dataDir>/suspended/<agendaId>/<ticket>-r<revision>/`;
2. moves the follower's ticket to the reserved state `SuspendedOnGraph` with a suspension record, which supersedes its seat;
3. wakes the hub with `suspended:<ticket>:<revision>`.

Once the leader has landed, the hub resolves the ticket back to its work state. The next work seat checks out a fresh base and replays the overlay before it starts, so no work is lost. An overlay that no longer applies refuses that launch. The suspension record stays on the ticket until the next work handoff.

## Workflow

Every ticket, and the parent closure once every ticket is delivered, moves through a state machine defined by the workflow. The workflow decides which states exist, what each one does, the condition for entering it, and where each outcome leads. Code fixes only what a state kind does and the source checks no workflow can switch off. Two workflows are built in, each a preset selected by name:

| Preset | File | Flow | Seat profile default |
|---|---|---|---|
| `role-split` (the default) | [`src/default-workflow.yml`](src/default-workflow.yml) | `Coding → Publishing → AwaitingChecks → Reviewing → Merging → Verifying → Closing → Done`; a `fast` ticket goes `AwaitingChecks → ContractVerifying → FastMerging → FastClosing → Done` | `minimal` |
| `single-node` | [`src/single-node-workflow.yml`](src/single-node-workflow.yml) | `Deliver → Publishing → Landing → Closing → Done` | `default` |

In `role-split` the Owner uses the packaged `dispatch-owner` agent; `review`, `accept`, and `verify` on the PR, `postMerge` on the merge commit, and `closure` on the parent use the packaged `dispatch-reviewer` agent. The linked dispatch package supplies both agents to the `tally` profile. Failing CI, a conflict, or a rejected review returns the ticket to `Coding`. `AwaitingChecks` seats nobody and waits until required CI checks and mergeability pass before any review token is spent. `single-node` seats one `lead` (the `dispatch-owner` agent) on `omp-tern` with the `default` seat profile, so it works with the whole `tally` profile, including its own subagents and background jobs, as a lead session would; the rest of the machine is GitHub effects that cost no model tokens: Dispatch publishes the PR, merges it once its required checks pass, and closes the issue, and failing checks or a conflict return the ticket to `Deliver`. Across both presets, the state machine owns durable tickets, role-isolated seat handoffs, contract and stamp pinning, source-confirmed basic GitHub writes, and universal source-fact verification, while the AI coordinator/hub and seats (using their own skills and repository tools) decide issue interpretation, decomposition, intermediate or buffer branching, external contract tools, and how to land intermediate branches into each repository's `defaultBranch`.

Neither packaged agent specifies a model. The host uses the current session model by default; bind models independently in the `tally` profile's native `task.agentModelOverrides` setting (`~/.omp/profiles/tally/agent/config.yml`), for example:

```json
{
  "task": {
    "agentModelOverrides": {
      "dispatch-owner": "provider/owner-model",
      "dispatch-reviewer": "provider/reviewer-model"
    }
  }
}
```

Use valid model selectors from your host. To use other native agents, copy a built-in preset's file to your own workflow file, change its `agent` names to agents discoverable in the coordinator's workspace, and select that file with `workflowFile` below. A workflow's duties (`brief`) remain separate from the agent's base responsibilities.

| Kind | What it does | Outcomes |
|---|---|---|
| `work` | seats one `role` with its `agent` and `brief`; the seat pushes a branch and calls `submit`; a later seat of the same role forks that role's session | `submitted`, `escalated` |
| `judge` | seats every listed judge on a `subject`: `pullRequest` (the exact PR head) or `mergeCommit` (the exact merge commit); parent judges check out the parent repository's ticket target branch (or the first ticket's target branch when none targets the parent repository) | `passed` (every judge passed; an empty list passes at once), `rejected` (any judge failed), `escalated` |
| `check` | runs a read-only external command (`command` argv without a shell) pinned to the source stamp (`pullRequest` or `mergeCommit` on tickets, implicit `parent` on closure); non-zero exits record diagnostics as a `finding` note without spending review tokens | `passed`, `failed`, `error` |
| `action` | performs one durable external operation: basic GitHub writes (`publishPr`, `merge`, `closeIssue`, `rerunChecks`; parent: `closeParent`) or an external `command` (`confirm`: `merged`, `issueClosed`, `exitZero`; parent: `parentClosed`, `exitZero`) | `done` |
| `decision` | moves to the first branch whose condition holds, re-checked on every refresh; an unconditional last branch `{to}` is its fallback, and without one it waits | its branch targets |
| `final` | delivered | none |

An outcome leads to a state, to `escalate` (Main's ruling, the `Escalated` state), or to a branch list `[{when, to}, ..., {to}]` whose first matching branch wins and whose last entry is the fallback. Any state may declare an entry condition `when` with a fallback `otherwise`: whichever outcome or ruling targets the state, the ticket enters it only while `when` holds, and goes to `otherwise` instead. Conditions read only source-confirmed facts and the machine's own history: `{checks: passing|failing|pending|unknown}`, `{mergeable: 'yes'|'no'|behind|draft|unknown}` (quote `yes` and `no` in YAML), `{visits: {state, atLeast}}` for how often a state was entered, `{tier: fast|standard|critical}` for the ticket's risk tier from its `dispatch:meta` (`standard` when none), and `{all}`, `{any}`, `{not}`. The parent machine has no PR, tier, or ticket target, so it uses only `visits` and the combinators. A `tier` condition lets one workflow route risk classes differently, for example a `fast` ticket past a judge state that a `critical` one must pass. A `pullRequest` judge, a `pullRequest` check, a `merge` or `pullRequest` `command` action, and a ticket decision may declare `observe`. While the ticket holds an open PR in that state, `checksFailed`, `conflict`, `behind`, and `drift` (a new head, title, or description) lead where `observe` says, and to `escalate` when it says nothing. A PR that is closed, retargeted, a draft, or no longer closes exactly its issue, and checks that cannot be read, always escalate.

`ticket.initial` is the work state a convened ticket starts in, and the state Main launches. A ticket convened with `adoptPr` starts in `ticket.adopted.pullRequest` when the PR is open and in `ticket.adopted.mergeCommit` when it is already merged; it has not visited the initial state. `parent.initial` is entered once every ticket is delivered, and again whenever the delivered children, their terminals, or their targets change.

This workflow adds a security judge that runs only on the first round, routes a security rejection to Main instead of back to rework, and verifies the merge only for reworked tickets:

```yaml
ticket:
  initial: Build
  adopted: {pullRequest: WaitCi, mergeCommit: Close}
  states:
    Build: {kind: work, role: builder, agent: dispatch-owner, brief: Deliver the issue., on: {submitted: Open, escalated: escalate}}
    Open: {kind: action, action: publishPr, on: {done: WaitCi}}
    WaitCi:
      kind: decision
      branches: [{when: {all: [{checks: passing}, {mergeable: 'yes'}]}, to: Security}]
      observe: {checksFailed: Build, conflict: Build, behind: Build, drift: WaitCi}
    Security:
      kind: judge
      subject: pullRequest
      when: {not: {visits: {state: Build, atLeast: 2}}}
      otherwise: Quality
      judges: [{role: security, agent: dispatch-reviewer, brief: Check for injection and leaked secrets.}]
      observe: {checksFailed: Build, conflict: Build, behind: Build, drift: WaitCi}
      on: {passed: Quality, rejected: escalate, escalated: escalate}
    Quality:
      kind: judge
      subject: pullRequest
      judges: [{role: quality, agent: dispatch-reviewer, brief: Check correctness and tests.}]
      observe: {checksFailed: Build, conflict: Build, behind: Build, drift: WaitCi}
      on: {passed: Ship, rejected: Build, escalated: escalate}
    Ship:
      kind: action
      action: merge
      requires: [Quality]
      observe: {checksFailed: Build, conflict: Build, behind: Build}
      on: {done: [{when: {visits: {state: Build, atLeast: 2}}, to: Deploy}, {to: Close}]}
    Deploy: {kind: judge, subject: mergeCommit, judges: [{role: deploy, agent: dispatch-reviewer, brief: Verify the merged change.}], on: {passed: Close, rejected: escalate, escalated: escalate}}
    Close: {kind: action, action: closeIssue, on: {done: Delivered}}
    Delivered: {kind: final}
parent:
  initial: Release
  states:
    Release: {kind: judge, judges: [{role: release, agent: dispatch-reviewer, brief: Verify the parent is delivered.}, {role: compliance, agent: dispatch-reviewer, brief: Check the delivery against the release policy.}], on: {passed: CloseParent, rejected: escalate, escalated: escalate}}
    CloseParent: {kind: action, action: closeParent, requires: [Release], on: {done: Finished}}
    Finished: {kind: final}
```

- **Merging:** `merge` (and `action: command` with `confirm: merged`) waits until the PR is mergeable with passing required checks and every dependency is delivered. It then needs a passed approval, on the current PR fingerprint, from every `judge` or `check` state named in `requires` and from every PR judge state the ticket still holds. A drift drops all PR approvals, then `merge` merges the pull request at its pinned head. PRs targeting a repository's `defaultBranch` must close exactly their issue through GitHub closing references, while PRs targeting a non-default branch must carry the single closing reference for their issue in the PR body (since GitHub omits `closingIssuesReferences` on non-default bases).
- **Closing and default-branch landing:** `closeIssue` (and `action: command` with `confirm: issueClosed`) needs a Main `noCode` ruling on the current contract, or a merge still contained in the target with its `requires` approvals. For a standalone ticket or a ticket targeting `defaultBranch`, `closeIssue` closes the issue on GitHub before entering `Done`. For a tree child merged to a non-default branch, `closeIssue` routes to `Done` with its GitHub issue kept open so it is not closed prematurely before landing on `defaultBranch`. `closeParent` (and parent `action: command` with `confirm: parentClosed`) needs the current children fingerprint with its `requires` approvals and enforces the default-branch landing invariant: every non-unimplemented, non-replaced child issue must be closed on GitHub, and every merged child's changes must have landed on its repository's `defaultBranch` (either directly contained in `defaultHead` or via a merged landing PR from the non-default branch into `defaultBranch`). When any child remains open or any non-default target has not yet landed on `defaultBranch`, closure refuses to settle and parent closure escalates to the AI Hub to complete landing and resolve closure.
- **Final states:** a standalone or default-branch ticket stays in a final state only while its issue is closed and its merge or `noCode` ruling still holds in its target; a tree child targeting a non-default branch (or resolved `noCode` within a tree carrying non-default targets) stays in a final state while its `noCode` ruling holds or its merge remains contained in its target branch or landed on its repository's `defaultBranch` (directly or via a merged landing PR). The parent closure stays in a final state only while the parent issue and all non-unimplemented, non-replaced children are closed, every merged child's changes remain landed on its repository's `defaultBranch`, and its closure fingerprint (children, terminals, and targets) matches the approved stamp. Otherwise they escalate. Dependencies, the parent closure, and `finish` count a ticket as delivered when it rests in a final state.
- **Main's override:** these source checks bind Main's `resolve` too, but judge and check gate states do not. Main may resolve a ticket or the closure into a later state, including a final one, without its judges or check gates once the source facts hold; that is an explicit ruling, recorded on the ticket.
- **Failures:** a judge state that did not pass or a check state that failed or errored keeps no passing approval. A GitHub write or `command` action that fails or has an unknown outcome always escalates to Main (`exitZero` commands become `uncertain` on interruption rather than replaying). Escalating keeps the passing approvals already given; an operational ruling keeps them too, so a failed merge or command resolved operationally to its action state runs on the approvals it already holds.
- **Revisions:** every state entry starts a new ticket revision, so a seat of the previous entry is superseded. A state that completes at once, such as an empty judge list or a matching decision, moves on immediately. A machine that passes 64 states without waiting escalates as a loop.

A work state and each judge entry may also name the seat's `harness` (`omp-inproc`, `omp-tern` or `oar` with a `runtime`), `model`, `effort`, `cacheTtl` (`5m` or `1h`) and `profile`; a judge state may name one `profile` for its judges, which a judge entry's own `profile` overrides. At the top level, `workflowPreset` names the preset a file derives from, and `seatProfile` is the profile of every seat that names none. See [Seat harnesses and routing](#seat-harnesses-and-routing) and [Seat profiles](#seat-profiles). The loader refuses unknown fields, unknown targets, unreachable states, cycles of entry fallbacks, an initial state that is not an unguarded `work` state, a machine without a final state, a parent condition that reads the PR or the tier, a judge role used twice or shared with a work role, a work role with two agents, a work role whose states name different harnesses or runtimes (its session continues across them), a `requires` naming an incompatible judge or check state (or non-empty `requires` on a ticket-subject `command`), a `command` not given as a nonempty string list, an invalid command `workspace` or `timeoutSeconds`, unknown or unclosed static `{{...}}` template placeholders, a missing outcome, and the reserved names `escalate`, `Escalated`, `Asking`, `Replaced`, `Unimplemented` and `SuspendedOnGraph`. Role and state names start with a letter and use letters, digits, `_`, or `-`. A `brief` is the seat's duty. Dispatch adds the protocol to it: ticket scope, what the checkout is, the exact `submit` or `verdict` call, and that the workflow decides what follows. An `agent` is a native agent name, resolved the way `task` resolves it in the coordinator's `cwd`, and must be non-blocking.

`convene` selects the workflow from the current `omp-dispatch` plugin settings `workflowFile`, a file relative to the coordinator's `cwd` that must exist once selected, and `workflowPreset`, either `role-split` or `single-node`. The standalone coordinator's `--preset` comes first; then the environment, `OMP_DISPATCH_WORKFLOW` before `OMP_DISPATCH_WORKFLOW_PRESET`; then the settings, `workflowFile` before `workflowPreset`. An empty `workflowPreset` counts as unset. Configure the global value with `/settings` → Plugins → omp-dispatch in a `tally` session or `omp --profile tally plugin config set omp-dispatch workflowPreset single-node`. Configure a project in `.omp/plugin-overrides.json`:

```json
{
  "settings": {
    "omp-dispatch": {
      "workflowPreset": "single-node"
    }
  }
}
```

When nothing selects a file or a preset, `convene` reads `<dataDir>/workflow.yml`, falling back to the `role-split` preset when the file does not exist. An unreadable or invalid file, an empty or non-string `workflowFile`, a `workflowPreset` that names no preset, or an agent that cannot host a seat refuses `convene`. The agenda freezes the workflow it was convened with: relays, rework, and `resume` never read the file again, so edits apply to the next `convene`.

### Extending custom workflows

The built-in `role-split` and `single-node` presets remain self-contained, zero-dependency defaults. To integrate an external contract verifier, repository check CLI, or custom merge/landing command without modifying `omp-dispatch`, supply a custom `workflow.yml` (via `workflowFile` or `OMP_DISPATCH_WORKFLOW`) using two generic, shell-free primitives in `ticket.states` or `parent.states`:

- **`kind: check` (read-only external gate):** executes `command: string[]` directly as an argument vector without a shell. On `ticket.states`, set `subject` to `pullRequest` or `mergeCommit` (`workspace`: `coordinator` or `commit`, default `coordinator`; `observe` optional on `pullRequest`); on `parent.states`, the subject is implicitly `parent` (`workspace`: `coordinator` or `base`, default `coordinator`). `timeoutSeconds` is a positive integer (default `60`). Outcomes are `on: { passed, failed, error }`. Each check outcome is pinned to the exact source stamp (`checkGates`), so downstream `action` states (`merge`, `closeIssue`, `closeParent`, or `command`) can require `check` states in `requires` alongside `judge` states. Exit `0` records a passing gate and routes via `on.passed`; a non-zero exit records truncated diagnostics as a `finding` note and routes via `on.failed` (spending zero review tokens); spawn or timeout failures route via `on.error`. Because checks are read-only, interrupted checks replay safely on crash recovery.
- **`action: command` on `kind: action` (durable external command):** executes `command: string[]` directly as an argument vector without a shell, with `confirm` (`merged`, `issueClosed`, or `exitZero` on `ticket.states`; `parentClosed` or `exitZero` on `parent.states`), optional `timeoutSeconds` (default `120`), optional `requires` accepting both `judge` and `check` states (must be empty when `subject: ticket`), and `on: { done }`. On tickets, `subject` defaults to `pullRequest` for `merged`, `mergeCommit` for `issueClosed`, and `ticket` for `exitZero` (which also accepts `pullRequest` or `mergeCommit`), with `observe` allowed when `subject: pullRequest` and `workspace` defaulting to `coordinator` (`coordinator | commit` for `pullRequest`/`mergeCommit`; `coordinator | base` for `ticket`/`parent`). Modes `merged`, `issueClosed`, and `parentClosed` still require authoritative GitHub source confirmation (`parentClosed` enforces the default-branch landing invariant across all touched repositories). Mode `exitZero` confirms on exit code `0` and is never blindly replayed after a crash (entering `uncertain` until Main settles it via `resolve`).
- **Static template placeholders & read-only env:** both primitives validate `{{var.name}}` placeholders inside `command` at load time against the machine and subject allowlist (rejecting unclosed braces, empty `{{}}`, or disallowed names):
  - Ticket base (`ticket`, `pullRequest`, `mergeCommit`): `{{agenda.id}}`, `{{ticket.id}}`, `{{issue.ref}}`, `{{issue.owner}}`, `{{issue.repo}}`, `{{issue.number}}`, `{{target.repo}}`, `{{target.owner}}`, `{{target.name}}`, `{{target.base}}`
  - `pullRequest` adds: `{{pr.ref}}`, `{{pr.owner}}`, `{{pr.repo}}`, `{{pr.number}}`, `{{pr.head}}`, `{{pr.branch}}`, `{{pr.headRepo}}`
  - `mergeCommit` adds: `{{merge.sha}}`, `{{pr.ref}}`, `{{pr.owner}}`, `{{pr.repo}}`, `{{pr.number}}`
  - `parent` machine: `{{agenda.id}}`, `{{closure.id}}`, `{{parent.ref}}`, `{{parent.owner}}`, `{{parent.repo}}`, `{{parent.number}}`
  Every invocation also receives read-only `OMP_DISPATCH_AGENDA_ID` and `OMP_DISPATCH_CONTEXT_JSON` environment variables.

```yaml
ticket:
  initial: Coding
  adopted: {pullRequest: AwaitingChecks, mergeCommit: Closing}
  states:
    Coding: {kind: work, role: owner, agent: dispatch-owner, brief: Implement the contract., on: {submitted: Publishing, escalated: escalate}}
    Publishing: {kind: action, action: publishPr, on: {done: AwaitingChecks}}
    AwaitingChecks:
      kind: decision
      branches: [{when: {all: [{checks: passing}, {mergeable: 'yes'}]}, to: ContractCheck}]
      observe: {checksFailed: Coding, conflict: Coding, behind: Coding, drift: AwaitingChecks}
    ContractCheck:
      kind: check
      subject: pullRequest
      workspace: commit
      timeoutSeconds: 60
      command: ["contract-cli", "verify-pr", "{{pr.ref}}", "--head", "{{pr.head}}"]
      observe: {checksFailed: Coding, conflict: Coding, behind: Coding, drift: AwaitingChecks}
      on: {passed: Reviewing, failed: Coding, error: escalate}
    Reviewing:
      kind: judge
      subject: pullRequest
      judges: [{role: review, agent: dispatch-reviewer, brief: Review the pull request against the contract.}]
      observe: {checksFailed: Coding, conflict: Coding, behind: Coding, drift: AwaitingChecks}
      on: {passed: Merging, rejected: Coding, escalated: escalate}
    Merging: {kind: action, action: merge, requires: [ContractCheck, Reviewing], observe: {checksFailed: Coding, conflict: Coding, behind: Coding}, on: {done: Closing}}
    Closing: {kind: action, action: closeIssue, on: {done: Done}}
    Done: {kind: final}
parent:
  initial: Reviewing
  states:
    Reviewing: {kind: judge, judges: [{role: closure, agent: dispatch-reviewer, brief: Verify the delivered tree.}], on: {passed: LandAndClose, rejected: escalate, escalated: escalate}}
    LandAndClose: {kind: action, action: command, confirm: parentClosed, workspace: coordinator, timeoutSeconds: 120, requires: [Reviewing], command: ["repo-cli", "land-and-close", "{{parent.ref}}"], on: {done: Done}}
    Done: {kind: final}
```

Both coordinators read three more `omp-dispatch` plugin settings when they start, from the same global store and project `.omp/plugin-overrides.json`. Each is overridden by its environment variable whenever that is set, even to an empty value. Paths resolve against the coordinator working directory.

- `dataDir` (`OMP_DISPATCH_DIR`, default `<agentDir>/omp-dispatch`, which is `~/.omp/profiles/tally/agent/omp-dispatch` under `tally`): agenda state, repository caches, seat worktrees and session files.
- `recomputeIntervalSeconds` (`OMP_DISPATCH_RECOMPUTE_SECONDS`, default `120`): seconds between agenda recomputes, a whole number from 1 to 2147483.
- `meerkatConfigDir` (`OMP_DISPATCH_MEERKAT_CONFIG`, empty by default): the Meerkat configuration repository; empty leaves [Meerkat integration](#meerkat-integration) off.

Set them in the `tally` profile like any plugin setting, for example `omp --profile tally plugin config set omp-dispatch meerkatConfigDir /path/to/meerkat-config`. A blank `dataDir`, an interval that is not such a whole number (a decimal string such as `"30"` counts), or a non-string value refuses to start the coordinator; the notification names the setting or environment variable and its value.

## Interface language

Notifications, the transcript views of Dispatch messages and tool cards, command help, and the launcher CLI and HTML use English or Chinese. On each text generation, language is resolved from normalized `OMOMP_LANG=en|zh`, then the first nonempty `LC_ALL`, `LC_MESSAGES`, or `LANG` (`zh` prefix means Chinese), then English. Model-facing tool descriptions, results, workflow briefs, coordinator instructions, hub prompts, and the standalone coordinator's pane stay English; its usage and settings errors follow the interface language. Runtime notifications show a localized error category and point to the log for the full structured protocol diagnostic.

## Ticket handoff

Main decides only when each ticket is launched. `read dispatch://status` returns the agenda, including its workflow, with the `launchable` tickets (never launched, neither `Escalated` nor delivered, every dependency delivered), the `asking` tickets (each with its worker's question, the id of its `ask` comment once GitHub shows it, and the council `agenda` once the ask was escalated there, see [Meerkat integration](#meerkat-integration)), and the seats currently `seated`. Main calls `dispatch_step` with `ticketId` and `launch: true` (plus an optional `role`), once per ticket; an omitted `role` means the ticket's currently executable seats, and a given `role` must be one of them. The call marks the ticket started, seats its current state at once, and returns their native async job IDs, so independent tickets can be launched back to back. From then on Dispatch follows the workflow by itself: it seats each work and judge state, performs each action, and evaluates each decision, including the parent machine once every ticket is delivered. A seat is one-shot per revision: a role seated at a revision is never seated at that revision again within the process, so a seat that ends without a handoff is followed by its escalation, not by a replacement. A work seat starts only after every seat of its ticket has exited. Native `task` is not used for these seats because its session allocator cannot accept a work-session fork manager.

Main is woken by a `dispatch-attention` message only for a decision it has not yet been told about and that is still open when its current turn ends: a ticket that became launchable, an `Escalated` ticket or closure (keyed by revision), a failed Meerkat effect (`failed:<ticket>:<effect>`, see [Meerkat integration](#meerkat-integration)), or a finished agenda awaiting `dispatch_ticket` `finish`. A decision Main settles within the turn that produced it, such as launching what `convene` unlocked, never wakes it again. Launching, running seats, seat job completions, a ticket waiting in `Asking`, and effects in flight do not notify. The model reads the message text; the transcript shows the operator each open item as a list row (ready to launch, awaits a ruling, effect failed, ready to finish) in the interface language. The `dispatch-start` message that hands Main its coordinator instructions likewise shows the operator only the coordinated issue and the resumable saved agendas, or why they could not be read. The cards of `dispatch_ticket`, `dispatch_step`, and the seat tools `dispatch_escalate`, `dispatch_submit`, and `dispatch_verdict` show the result as fields rather than the JSON the model reads: an agenda summary with a ticket table when expanded, a ticket or closure with its state and pull request, the launched seats with their job IDs, or the error category and reason of a refusal. In a terminal each card starts with the tool name and the call's main arguments.

Each seat reads only its bound seat context and ticket through `read dispatch://seat`. Seats mount zero-`op`, role-specific tools: a work seat pushes its code branch and calls `dispatch_submit` with `branch`, `head`, `title`, and a PR `body` closing exactly that issue (its ticket id and revision are bound to the seat); a judge calls `dispatch_verdict` with `ok` and `note` (its ticket id, revision, and `role` are bound to the seat); any seat calls `dispatch_escalate` with `kind` (`question`, `blocked`, `split`, or `noCode`), `reason`, optional `tier` (`simple` or `complex`, only for `question`), and `cause` (`infrastructure`, `contract`, or `external`, required for `blocked` and refused otherwise), which follows its state's `escalated` outcome. A `blocked` escalation whose cause is `infrastructure` (broken CI, flaky tests, upstream bugs, merge conflicts, tool or environment errors) is refused: the seat keeps its ticket and is told to fix the fault or propose a repair ticket with `split`. With Meerkat integration on, a work seat's question goes to the intent guardians instead (see [Meerkat integration](#meerkat-integration)). A successful handoff ends the seat; it does not wait for another assignment.

A seat that stops at its current revision without a handoff is recovered according to why it stopped, and resumes the same session; a seat that cannot be started escalates its ticket instead of being relaunched. A seat whose revision was superseded, or whose state no longer offers its role, is let go without a prompt.

| Stop | Recovery | Bound |
|---|---|---|
| the turn ended without a handoff | a continue reminder | three, then the ticket escalates |
| a transient model error | wait 5 seconds, doubling up to 5 minutes, then resume | five, then the ticket escalates |
| a provider rate limit | wait until the provider's reset time (at most an hour), or back off when it gives none, then resume | none; the seat waits out the quota |
| a provider refusal | none: the session is isolated at once, never sent a stop reminder, and the ticket escalates with a `providerRefusal` note | — |
| an `omp-tern` seat with no session event for its `stallSeconds` while it works or waits on async jobs | interrupt only its foreground subprocess, then restore the session in the same worktree | then the ticket escalates |
| an `omp-tern` or OAR seat process that exited | restore the session in the same worktree | two, then the ticket escalates |
| an `omp-tern` seat whose ask broker is unreachable | back off as for a transient error | five, then the ticket escalates |

Every resume except a continue reminder opens with `Dispatch resumed this seat in the same session after <failure>`. Main, or the hub of the standalone coordinator, handles `Escalated` tickets, and records exceptional rulings on any other ticket or the closure, with `resolve`, naming the state to continue in with `to` (a parent workflow state for the closure) and the ruling's `kind`. A `normative` ruling changes the contract: it adopts the current issue body as a new contract revision, records the ruling, and drops every approval. An `operational` ruling leaves the contract, the recorded rulings and the approvals as they are and is kept as a note; it is refused while the issue body differs from the ticket contract. A resolution starts a new revision, so the seats of the state it replaces are superseded; the one exception is an `Asking` ticket resolved to `Asking`, which seats nobody and keeps its revision and question. `resolve` records a persistent ruling, synchronizes the issue contract, adjusts topology, adopts source results, or settles a failed or uncertain effect. `retry` adopts the effect if GitHub already shows it. Otherwise a Meerkat record (`comment`, `setProjectField`) or a request to the intent guardians (`requestAnswer`) is queued again under the same effect and sent once more, and any other effect is cancelled: resolving to its action state requests it afresh. A `publishPr`, `rerunChecks`, or `command` action can be retried that way directly, and so can a `merge` or `closeIssue` under an operational ruling, which keeps the fingerprint its judges and check gates approved; a normative ruling changes that fingerprint, so it has to go back through those gate states. The target is entered through its entry condition, and `resolve` is refused when that entry escalates, for example a `merge` state without the approvals it requires, or a standalone or default-branch final state whose issue is still open. Main confirms no-code work with `noCode` and a `to` whose entry lands in a `closeIssue` action state or a final state; the ticket is delivered only after GitHub confirms the closure (or directly in a final state with its issue open when the tree carries non-default targets). `resolve` may queue only `replaceBody`, `createIssue`, `attachChild`, and `rerunChecks` for a ticket, and nothing for the closure; publishing, merging, and closing belong to the workflow's action states. A started ticket resumes its relay from the named state. A changed `target` drops the ticket's work sessions, so the next work seat checks out the new target. Every accepted `dispatch_submit` counts as one attempt on its ticket. Main may declare an `Escalated` delivery ticket with at least two attempts unimplemented with `dispatch_step` `unimplemented` (`revision`, `cause` `contract` or `external`, `reason`, optional `effects`); an `infrastructure` cause is refused. The ticket ends in the built-in state `Unimplemented` with that terminal: it does not count as delivered, so its dependents stay blocked, and a later `resolve` reopens it. `finish` records the final summary only after every ticket rests in a final state or in `Unimplemented`, every effect is settled, and the parent closure rests in a final state; the closure is not required once a ticket is unimplemented. A parent final state also needs the parent issue and all delivered children closed and every merged non-default target landed on its repository's `defaultBranch`.

## Seat harnesses and routing

Every seat runs on one of three harnesses:

| Harness | Seat | Dispatch tools | Rework continues by |
|---|---|---|---|
| `omp-inproc` | a native omp session inside the `omp --dispatch` process (see [Sessions and recovery](#sessions-and-recovery)); not available to the standalone coordinator | native tools bound to the seat | `SessionManager.forkFrom` of the role's session |
| `omp-tern` | a top-level `omp` in its own Tern block under the coordinator's omp profile, with `--approval-mode yolo`, the flags of its [seat profile](#seat-profiles), the workflow agent's profile appended to its system prompt, and `--afk-solver` pointing at a dedicated ask broker | the seat's MCP binding, reached through this extension's bridge mode (`OMP_DISPATCH_MCP_URL`) | `omp --fork` of the role's session file |
| `oar:<runtime>` | a session of any OAR runtime (`antigravity` for `agy acp`, `claude`, `codex`, …) in the seat's worktree; the brief is a plain user prompt | the seat's loopback MCP binding `http://127.0.0.1:<port>/mcp/<token>`, with no credential | resuming the role's OAR session on the same runtime, recorded in a session pointer file |

`omp-tern` and OAR seats get the same tools as native seats: `dispatch_submit` and `dispatch_escalate` for work seats, `dispatch_verdict` and `dispatch_escalate` for judges, and `dispatch_seat` for the bound context. A seat's route is chosen per launch, field by field, in this order:

1. The ticket contract's `dispatch:meta`: its top-level fields for the work seat, its `judge` object for the ticket's judges.
2. The workflow state's or judge entry's `harness`, `model`, `effort` and `cacheTtl`.
3. `defaultSeatHarness`.
4. `omp-inproc` under `omp --dispatch`, `omp-tern` under the standalone coordinator.

The pane names the source of the harness choice (`meta`, `workflow` or the default). The closure has no contract, so its judges route by the workflow and the default only. The seat profile resolves the same way, with the workflow's `seatProfile` and the preset default in place of the last two steps; see [Seat profiles](#seat-profiles).

`dispatch:meta` is one line in an issue body: `<!-- dispatch:meta {...} -->` with a JSON object. A second marker, invalid JSON or an unknown field makes the marker invalid. Its fields are:

| Field | Meaning |
|---|---|
| `harness`, `runtime`, `agent`, `model`, `effort`, `cacheTtl`, `profile` | the work seat's route; `runtime` only with `harness` `oar` |
| `forkMode` | `fresh`, `static-prefix`, `fork-session`, `inherit-coder`, `cut-point`, `ephemeral-manifest` or `tangential-clone`; a judge may use only `fresh` or `static-prefix`, so no judge inherits the coder's history |
| `judge` | an object with the seat fields above, for the ticket's judges |
| `tier` | `fast`, `standard` (default) or `critical`, read by workflow `tier` conditions |
| `dependsOn` | issue numbers in the same repository that this ticket depends on |
| `target` | `<owner>/<repo>@<branch>`, the ticket's target |

The marker is read from the ticket's contract, so an edited marker takes effect once a normative ruling adopts the new issue body. Under the standalone coordinator an invalid marker stops the convene.

An `omp-tern` seat's questions go through omp's `--afk-solver` protocol to its ask broker. The broker is a loopback endpoint whose bearer token reaches the seat through a token file, and the seat waits on the broker's event stream for the answer. Dispatch sorts each question by its text into one of three tiers; a constraint the seat declares can raise the tier, never lower it.

1. A question about the contract is answered at once from the ticket's complete current contract and recorded rulings, which are the whole authority.
2. A local defect (failing tests, build, type or lint errors, crashes, flaky checks) is answered at once: the seat repairs it itself, or proposes a repair ticket with `split` when the defect lies outside the repository.
3. A question that would change the contract, its scope or an arbitration between tickets is never answered live:
   - with Meerkat integration on, a work seat is told to ask the intent guardians with `dispatch_escalate` `question`, so its ticket goes to `Asking`;
   - otherwise the standalone coordinator keeps the question open, wakes the hub with `ask:<id>`, and the seat continues with the answer the hub gives through `dispatch_answer_ask`;
   - under `omp --dispatch` the seat is told to escalate to Main.

### Seat profiles

A seat profile decides how much of the coordinator's omp profile a seat carries; an `omp-tern` seat starts under that profile (`--profile=tally` under the launcher) unless a `named` seat profile replaces it. It is written as `minimal`, `default`, or a mapping with its `kind`:

| Profile | Meaning | `omp-tern` seat | `omp-inproc` seat |
|---|---|---|---|
| `minimal`, or `{kind: minimal, tools, skills, extensions}` with every field optional | a focused single-role seat, isolated from the profile's extensions and unrelated skills | the coordinator's `--profile`, then `--no-extensions` with the ask-solver plugin and each listed extension loaded by `--extension`; `--no-skills`, or `--skills=<skills>` when `skills` is listed; `--tools=` the listed `tools`, by default those of `read,edit,write,bash,grep,glob,find,ast_edit,lsp,todo,wait,ask` for work seats and `read,bash,grep,glob,find,lsp,todo,wait,ask` for judges that the seat's omp settings enable (`find` only under `find.enabled: on`), plus the seat's Dispatch tools | the full native seat; listed `tools` replace the agent's tools while the seat's Dispatch tools stay, listed `skills` filter the session's skills, and listed `extensions` keep only those among the extensions Main loaded |
| `default` | the coordinator's whole omp profile, with its plugins, skills, `task`, `subagent_swarm` and `ask` | the coordinator's `--profile` only | the full native seat |
| `{kind: named, name, config, tools, skills}` with `config`, `tools` and `skills` optional | an isolated omp profile with optional overrides | `--profile=<name>`, `--config=<file>` per `config` entry, the ask-solver plugin, and `tools` and `skills` as for `minimal` when listed | the settings of that profile's agent directory with the `config` overlays, and `tools` and `skills` as for `minimal`; a profile that does not exist refuses the seat |

The ask-solver plugin is `omp-ask-ng`, which provides `--afk-solver`: a `minimal` or `named` `omp-tern` seat loads it from the coordinator's enabled plugins (the `tally` profile installs it) and is refused when it is not enabled. OAR seats ignore the profile. A seat's profile is the first of: its `dispatch:meta` `profile` (`judge.profile` for the ticket's judges); its work state's or judge entry's `profile`, else its judge state's; the workflow's `seatProfile`; the preset default, `minimal` for `role-split` and `default` for `single-node`. `role-split` declares `seatProfile: minimal` without fields, so its `omp-inproc` seats stay the full native seats described under [Sessions and recovery](#sessions-and-recovery).

The status of an `omp-tern` seat is judged from two sources: the Tern pane (working, quiet time, exit code) and the session's JSONL (last role and stop reason, stop errors, pending async jobs, open questions). A seat counts as stopped when the session ended its turn, or when it is idle and the pane has also been quiet for its `stallSeconds`. A provider refusal recorded in the session is a refusal, never a missing handoff.

## Sessions and recovery

Every seat checkout is a detached `git worktree` of a per-repository bare cache under `<dataDir>/repos`, which is cloned once and fetched before each checkout; seats never clone from the network. Worktrees live under `<dataDir>/worktrees/<agendaId>`. An `omp-inproc` work role's first seat receives a new persistent native session and a checkout of the target branch; the ticket records that role's accepted session in `sessions`. A later seat of the role forks it with `SessionManager.forkFrom` in the same checkout, repairing an interrupted transcript tail and resetting inherited cost, then gives that manager to `createAgentSession`. A role's first seat records its base system prompt and its tool presentation (enabled tools and the subset mounted as bash tool commands) in a `dispatch-session-contract` entry. The fork restores both and explicitly inherits the provider prompt-cache key. It clears the inherited todo list and appends only the incremental notes and rulings to the new turn. A fork source whose contract lacks the tool presentation cannot be forked, so its ticket escalates. Actual provider cache hits still depend on the provider; preserving a key is not a measured hit-rate guarantee.

Every `omp-inproc` seat is a full native omp session in its checkout, not a restricted one, unless its [seat profile](#seat-profiles) lists `tools`, `skills` or `extensions` or names another omp profile. It binds the extensions Main loaded (user plugins, configured extensions, and their extension roots), reads the workspace's settings, discovers the workspace's custom tools, shares Main's MCP servers, and keeps every tool those provide, including `todo` and replacements such as `exec_command` for `bash`. A seat is a first-level subagent of Main. A judge gets `task` and may delegate to helper agents (`spawns` follows the agent definition, `*` when unspecified) only when `task.maxRecursionDepth` is `2` or higher, or `-1`; under OMP's default `1` (or `0`) judges have no `task`. A work seat's session raises a positive `task.maxRecursionDepth` by one, so under the default `1` work seats delegate one level, as a top-level session would; `0` and negative values are kept. The user's setting itself is never changed. Only the seat's own session is bound to its ticket: work seats receive `dispatch_submit` and `dispatch_escalate`, judge seats receive `dispatch_verdict` and `dispatch_escalate`, and both read `dispatch://seat`, while helpers they spawn have their own native identities and are refused as seats. Seats run headless, so tool approvals are not prompted, and they never join IRC: a seat reaches Main only through its ticket. Extensions bind from Main's process rather than being rediscovered, so project-local extensions or MCP servers of a different target repository are not loaded into its seats.

Judge seats always receive new blank sessions; their histories are never reused or forked. `pullRequest` judges check out exactly the PR head their gate stamp names (fetched through the PR's pull ref, so fork heads work), `mergeCommit` judges check out exactly the merge commit, and parent judges check out the parent repository's ticket target branch (or the first ticket's target branch when none targets the parent repository); the host verifies the checkout's `HEAD` before the seat starts. A parent judge's brief carries the closure record (its children's issues, terminals and targets, rulings and notes), not the parent or child issue bodies, and its checkout covers only that one target even when the children span several. A superseded seat ends at its next native tool-completion boundary instead of retrying another revision's work; accepted handoffs finish normally so their checkpoints remain intact. `mergeCommit` fingerprints pin the ticket's merge commit and freshly verify target containment, so unrelated forward merges do not invalidate a running verification. Seat sessions are disposed when their native async jobs finish. Work checkouts survive process restarts and rework until `finish`; judge worktrees are removed when their jobs end. Session files remain under `<dataDir>/sessions/<agendaId>`.

### Prompt cache and context budget

Every seat carries a cache policy chosen by its role:

| Seat | `cacheTtl` | heartbeat | `stallSeconds` | context budget |
|---|---|---|---|---|
| work | `1h` | 240 s | 900 s | 180k tokens |
| judge | `5m` | 120 s | 600 s | 120k tokens |

The split follows prompt-cache prices. A judge reads one subject in one blank session and ends, so the cheaper 5-minute cache write is enough. A work seat lives on across continue reminders, recoveries and forked rework, and a one-hour cache keeps its long shared prefix warm between those turns. Both budgets stay under the 200k-token threshold where long-context pricing starts. `dispatch:meta` or the workflow may set a seat's `cacheTtl`; the rest of the policy follows the role. A policy whose heartbeat outlives its cache, whose stall timeout falls within its heartbeat, or whose budget exceeds 200k tokens is refused before the seat starts.

An `omp-inproc` seat applies its policy to its own session settings: `compaction.thresholdTokens` is the context budget, and the provider cache retention is `short` for `5m` and `long` for `1h`. The session records its role and policy in a `dispatch-cache-policy` entry. An `omp-tern` seat is judged stalled after `stallSeconds` without a session event. The pane shows every seat's context use against its budget and its `cacheTtl` and heartbeat.

Accepted transitions and effect intents are durably saved under `<dataDir>/state` before returning. Every external GitHub write first persists `executing`, performs the operation, then confirms its result through a fresh GitHub read. An unknown outcome becomes `uncertain` and is never automatically resent. Resume reconciles interrupted executing GitHub writes against GitHub rather than replaying them. External `command` actions likewise never blindly replay after interruption (`merged`, `issueClosed`, and `parentClosed` reconcile against GitHub, and `exitZero` becomes `uncertain` until Main settles it), whereas read-only `check` gates replay safely on resume. A failed or uncertain workflow effect escalates its ticket. Meerkat record effects (`comment`, `setProjectField`) never escalate their ticket or supersede its seats, because they are written while a work seat may still be running: an uncertain one is confirmed by the next complete GitHub read that shows it and turns failed when that read does not, and a failed one keeps its error text, wakes Main with `failed:<ticket>:<effect>`, and blocks `finish` until Main settles it through `resolve` (`retry` sends the same record again unless GitHub already shows it, `adopt` takes what GitHub shows, `cancel` drops it; resolving to a work state seats a new work session, which writes its own marker and, if needed, the Status again, and resolving to `Done` requests the done Status again). A re-sent record is idempotent by its marker key or field value: the executor confirms one GitHub already shows instead of writing it twice. A request to the intent guardians (`requestAnswer`) is the one effect confirmed by its own answer rather than a GitHub read, because the guardians accept a repeat of it: a connection error or any answer other than 202 or 200 fails it with that text, never leaves it uncertain, and does not escalate the ticket; a request a restart interrupted is sent again on resume, and a failed one is sent again when Main resolves the ticket to `Asking` with `retry` on it. Every effect records the state entry that requested it. A ready effect is cancelled once that entry is left, and a late confirmation records its result without moving a newer state. PR head, target, issue contract, PR body, or normative ruling changes invalidate approvals before any merge.

State envelopes use `format: 9`, which carries the agenda's frozen workflow in file shape, the attached coordinator's pid and start time, each `Asking` ticket's question, the answer a resumed Owner has yet to receive, each ticket's attempt count, read as zero when absent, and each ticket's suspension record, read as none when absent. A ticket in `SuspendedOnGraph` must carry a suspension record whose resume state is a work state. An ask's asking state and council agenda may be absent; an ask without its asking state takes it from the work role whose session asked. Older formats are rejected without migration or deletion. State saves sync the owned state directory, not its ancestors. The extension never rewrites conversation history or injects per-turn hidden ticket context; ticket reads and visible notifications are ordinary messages.

## Meerkat integration

The `meerkatConfigDir` plugin setting (`omp --profile tally plugin config set omp-dispatch meerkatConfigDir <path>`; environment `OMP_DISPATCH_MEERKAT_CONFIG`, empty by default) names the root of a Meerkat configuration repository, resolved against the coordinator working directory. Empty leaves Meerkat integration off: Dispatch reads no Meerkat file, writes no Meerkat comment or Project field, and asks no intent guardians. When it is set, the coordinator reads three YAML files at startup. A missing file, a missing key, a value of the wrong type, or a key the file does not define refuses to start the coordinator; the notification lists every problem as `<file>: <key path>: <problem>`.

- `shared/repos.yaml`: `agenda` (`repo` as `owner/name`, `project` with `owner` and `number`), `code` (a list of `repo` and local `cwd`), `design` (a list of `owner/name`), and `omp` (a list of `owner/name`).
- `shared/project.yaml`: `fields` with `status` (`name`, `options` `todo`, `inProgress`, `done`, `superseded`), `kind` (`name`, `options` `human`, `agenda`, `implementation`), `agenda` (`name`), and `proposer` (`name`, `options` `human`, `guardians`, `coordination`). Names are the Project's field and option names; node ids are looked up by name.
- `dispatch/delivery.yaml`: `guardiansURL` (an `http` or `https` URL), `defaultTier` (`simple` or `complex`), `tierHelp`, and `resumePrompt`.

[`tests/sim/meerkat-config`](tests/sim/meerkat-config) is a complete example. With Meerkat integration on, every work seat that starts, fresh or forked for rework, leaves one comment on its ticket's issue whose last line is the `impl` marker `<!-- meerkat:impl {"v":1,"host":…,"pid":…,"agenda":…,"session":…,"file":…} -->`: the host name and process id of the coordinator, the agenda id, and the seat's native session id and session file. When a work seat starts while the issue's item in the configured Project does not show the `inProgress` Status option, the item moves to it (the issue is added to the Project if it has no item there); when the ticket enters the final state `Done`, it moves to the `done` option. Both writes are effects like the workflow's own: each is persisted before it is sent and counts as done only when a fresh GitHub read shows a comment with that marker kind and session, or that Status option. Issue reads then also return every comment that ends in a `meerkat:` marker (`impl`, `ask`, `reply`, `replaced`, `escalated`, each with `"v":1` and all fields of its kind) and the issue's Project item; a malformed marker is logged and ignored.

A work seat's question is the other Meerkat path. When an Owner calls `escalate` with kind `question`, the ticket enters the built-in state `Asking` instead of its state's `escalated` outcome: it gets a new revision, seats nobody, and does not wake Main. Its `ask` records the question, the tier (the one the seat gave, else `defaultTier`), the asking session's id and file, the work state it asked from, and the id of its `ask` comment. Dispatch stops the asking session right after the handoff, so its transcript ends with that abort and no further assistant message. The question is then written verbatim to the issue as a comment whose last line is `<!-- meerkat:ask {"v":1,"tier":…,"session":…} -->`, one per asking session. Once GitHub shows that comment, its id is recorded and the intent guardians at `guardiansURL` receive `POST /v1/asks` with `{"issue":"owner/repo#n","comment":<id>,"question":…,"tier":…}`. A failed request wakes Main with `failed:<ticket>:<effect>` and leaves the ticket `Asking`. Main sends it again with `resolve` to `Asking` and `retry` on that effect, which keeps the question and its revision. `resolve` can also move an `Asking` ticket to any workflow state, which drops its question. Only a ticket already `Asking` can be resolved to `Asking`. A work seat's brief under Meerkat integration explains the tier with `tierHelp` and says that asking ends the session. A blocker, split or no-code finding, a judge's question, and every escalation with Meerkat integration off still go to Main as `Escalated`.

An ask is settled on its issue, by the guardians or the council, and every recompute reads it there. Only comments posted after the ask comment can settle it: GitHub comment ids increase, so a settlement on an earlier comment answered an earlier ask and is passed over without a note. Among the later ones, the first `reply` (`<!-- meerkat:reply {"v":1,"ask":<id>,"decision":…} -->`) or `replaced` (`<!-- meerkat:replaced {"v":1,"ask":<id>,"by":"owner/repo#n"} -->`) marker whose `ask` is the recorded ask comment id settles it. A reply returns the ticket to the work state it asked from, at a new revision, and notes the answering comment. Its Owner is forked from the asking session, so it keeps that transcript, and its first new message is `resumePrompt`, a blank line, and the reply comment's text above the marker, followed by the usual continuation for the new revision. A ticket whose asking state cannot be determined is escalated to Main instead. A replacement ends the ticket in the built-in final state `Replaced`, naming the replacing issue: it seats nobody, opens no PR, keeps its sessions, and counts as delivered for dependencies, the closure and `finish`. An `escalated` marker (`<!-- meerkat:escalated {"v":1,"ask":<id>,"agenda":…} -->`) only records the council agenda on the ask, which `status` shows; the ticket stays `Asking` until a reply or replacement follows. A later settlement marker naming another ask, or none, settles nothing and is noted once on the ticket as `ignored settlement <comment> for ask <id|none>`.

## State-flow simulation

`bun run sim [scenario...]` runs the installed host's real `omp` binary (`node_modules/.bin/omp`) in RPC mode with this extension, its controller, seat host, git worktrees, native sessions and forks. Each run gets its own home, agent and daemon directories inside its scratch directory, so the machine's omp settings and daemon take no part. Only the model, GitHub, the intent guardians and one MCP server are simulated: `tests/sim/extension.ts` registers a scripted `sim` provider that plays Main and every seat from what omp actually sends it and logs the names of the tools each request presented, `tests/sim/mcp-fixture.ts` is a stdio MCP server that `mcp-scope` configures as `fx`, `tests/sim/github-sim.ts` answers the real `src/ports/github.ts` through a `gh` shim placed first on `PATH`, backed by local bare repositories for every git fact and failing loudly on any request it does not model, and `tests/sim/ask.ts` serves a local `POST /v1/asks` that records each request and answers 202 for a new comment and 200 for a repeat. Each scenario supplies its workflow as `<dataDir>/workflow.yml`, with every seat agent defined as a scripted agent; all but `flow` use the `role-split` preset. Scenarios run in scratch directories under `/tmp/dispatch-sim-*` and need no network:

- `tree`: seven tickets with parallel, serial, gate rejection with forked rework, a `blocked` escalation whose normative ruling `D` then merges on as contract revision 2, noCode through `Closing`, and the parent closure, at `task.maxRecursionDepth` `1` (OMP's default). Every seat must record its role-specific dispatch tools (`dispatch_submit`/`dispatch_escalate` for work, `dispatch_verdict`/`dispatch_escalate` for judges) with `spawns` `*`, Owners with `task` and judges without it, and a `dispatch-cache-policy` entry with `cacheTtl` `1h` for Owners and `5m` for judges; each rework fork must keep its first Owner's prompt-cache key and clear the inherited todo list. `tree-meerkat` runs the same delivery with Meerkat integration on, using `tests/sim/meerkat-config`, and also checks that every Owner session, rework forks included, left exactly one `impl` marker naming its session, session file, host and agenda, and that every ticket's Project Status went `In Progress`, then `Done`. `tree-nested` runs the same delivery at `task.maxRecursionDepth` `2`, where every seat, judges included, must record `task`.
- `ci`: required checks that stay pending hold the ticket in `AwaitingChecks`; a failing check returns it to `Coding` for a forked rework.
- `head`: a new head pushed to an open PR while both judges are seated restarts review on the new head without escalating.
- `launch-role`: the `head` delivery with the scripted Main naming the root-level `role` `owner` in its first launch; it passes only when the checker reports `Main named a role in launch` and every other `head` check holds.
- `head-packaged`: the `head` delivery with the `role-split` preset's seats played by the packaged `dispatch-owner` and `dispatch-reviewer` agents, pointed at the scripted model through `task.agentModelOverrides`; every seat's recorded system prompt must contain its packaged agent's body.
- `abandon`: an Owner that keeps ending without a handoff gets three continue reminders, then escalates once and is seated again only after Main's operational ruling; a review seat whose model request fails with a transient error gets no continue reminder and does not escalate: it backs off, resumes its own session with `Dispatch resumed this seat in the same session after transient error`, and hands off one verdict.
- `stall`: the Owner ends its first turn without committing; one continue reminder brings it back, and it delivers from the same session without escalating or waking Main.
- `infra`: the Owner first escalates `blocked` with cause `infrastructure`; the seat is refused with `infrastructureFault`, goes on to deliver, and its ticket never escalates.
- `merge-retry`: the simulated GitHub fails the first `gh pr merge`; the uncertain merge escalates the ticket, Main's `operational` ruling to `Merging` retries the effect, and the approved PR merges without seating `review` or `accept` again, on contract revision 1 with no recorded ruling.
- `unimplemented`: `review` rejects both submitted attempts, the third Owner escalates `blocked` with cause `external`, Main declares the ticket unimplemented, and `finish` completes with the issue open and no PR merged.
- `restart`: the process is killed while a handed-off Owner is mid-tool, and the workflow file is rewritten to a different roster; after `resume`, the agenda keeps its frozen workflow, and the rework fork repairs the interrupted tail and resets inherited cost.
- `restart-meerkat`: with Meerkat integration on, the simulated GitHub holds the rework Owner's `impl` comment request and the process is killed once the hold is reached, in three branches. `restart-meerkat/arrived` records the comment before the kill and loses only its response: after `resume` the comment effect is confirmed against GitHub without escalating the ticket, a ruling, or a `failed:` notification. `restart-meerkat/lost` and `restart-meerkat/dropped` kill before the comment is recorded: after `resume` the effect is `failed`, Main is woken with `failed:<ticket>:<effect>`, and `finish` is refused until Main's `resolve` with `retry`. In `lost` the killed process's request then reaches GitHub, so the retry adopts it as confirmed without sending it again. In `dropped` the request never reaches GitHub, so the retry sends the comment again and it is confirmed on its second attempt. In every branch the agenda completes, the resumed Owner forks the accepted session, and each of the three Owner sessions has exactly one `impl` marker and one recorded comment request. `bun run sim restart-meerkat` runs all three branches.
- `flow`: the custom workflow above with scripted agents, over three tickets and a parent. `F1` passes `Security` and `Quality` and goes straight to `Close`. `F2` is rejected by `Quality`, reworks, skips `Security` on its entry condition, and passes `Deploy` on the post-merge branch. `F3` is rejected by `Security` and goes straight to Main, which resolves it to `Build`. Every seat runs its configured agent and carries only its own duty, and the parent machine finishes through both `Release` judges.
- `foreign`: the data directory already holds the active, `Escalated` agenda of another issue (the leftover of an earlier run, `tests/sim/fixtures`). The coordinator of `#1` starts with `Saved agendas: no saved active agenda`; Main's `resume` of the leftover is refused with `ownershipBlocked`; Main then convenes and delivers `#1`, and the leftover's file stays byte for byte the same.
- `ask`: with Meerkat integration on, the only Owner asks a `complex` question. Its ticket ends `Asking` naming the question, tier, Owner session and file, and comment id; the issue carries the `impl` comment, then exactly one `ask` comment holding the question verbatim; the Owner transcript ends at the accepted escalate with the guardians abort; the guardians receive one request for that comment, answered 202; and Main is never woken.
- `ask-restart`: the same question, but the guardians hold their first answer and the process is killed while the request is executing. After `resume` the request is sent again and answered 200, with still one `ask` comment, one request effect confirmed on its second attempt, the ticket `Asking`, and no Owner relaunched.
- `ask-unreachable`: the question carries no tier, so `defaultTier` applies, and nothing listens at `guardiansURL`. The request fails with the connection error text, Main is woken with `failed:A:<effect>`, and the ticket stays `Asking` without a new Owner.
- `ask-reply`: the Owner asks, then a `reply` to its ask comment arrives on the issue. The ticket returns to `Coding` and is delivered to `Done`; the second Owner session forks the asking one, its first new message opens with `resumePrompt` and the answer, the issue carries `impl`, `ask`, `reply`, `impl` with the second `impl` naming the resumed session, and Main is never woken for the question.
- `ask-replace`: the ask is settled by a `replaced` comment and the issue is closed. The ticket ends `Replaced` naming the replacing issue, no Owner is seated again, no PR is opened, and Main's `finish` succeeds.
- `ask-escalate`: an `escalated` comment records the council agenda on the ask; two recomputes later the ticket is still `Asking` with no new Owner, and the reply that follows resumes and delivers it as in `ask-reply`.
- `ask-reply-ignored`: a `reply` naming another ask leaves the ticket `Asking` through two recomputes with one `ignored settlement` note; the reply to this ask then resumes and delivers it as in `ask-reply`.
- `mcp-scope`: the work directory's `.omp/mcp.json` serves `fx`, whose `load` tool makes the server add a tool `added` while the call is in flight, and MCP tools are presented by name (`tools.commands` off). Two tickets run at once: `A`'s Owner calls `mcp__fx_load`, then `mcp__fx_added`; `B`'s Owner commits only after that load. Every seat's first request presents `mcp__fx_load`, and its session contract lists `dispatch` once. `A`'s next request after the load presents `mcp__fx_added` and calls it, and the call returns the server's result, while no later request of Main or of any other seat presents it. The scenario prints every request after the load with whether it presented `mcp__fx_added`, and every seat's first-request and contract readings.

Each delivery scenario also checks that Main launched every ticket exactly once, was never woken for a decision it had already taken, that every expected judge's accepted verdict sat on the exact commit its subject names, and that the simulated repository ends in the expected state. A scenario without Meerkat integration also checks that no issue carries a `meerkat:` comment and the Project has no item.

`bun run test` runs `merge-retry`, `stall` and `ask` side by side through `tests/state-flow-sim.test.ts`.

`bun test` also runs the standalone coordinator end to end against scripted OAR runtimes (`tests/coordinator-daemon.test.ts`): a clean agenda that finishes without waking the hub, an escalated ticket that the hub reads and resolves through its MCP tools, a graph cycle that escalates the convene, the pane, and the label trigger through `repoWorkspaces`. `OMP_DISPATCH_AGY_E2E=1 bun test tests/coordinator-daemon.test.ts tests/oar-host.test.ts` adds the real `agy acp` runs: an OAR hub calls `dispatch_status` on its binding, and a coordinator's Antigravity hub resolves an escalated ticket with `dispatch_status`, `dispatch_read` and `dispatch_step` until the agenda finishes. Both runs check that no file of the Antigravity configuration under `~/.gemini` changed.
