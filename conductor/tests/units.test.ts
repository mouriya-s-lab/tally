import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { utcInstantFromDate } from "@botiverse/oar";
import { refKey } from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY, parsePolicyYaml } from "../src/domain/dsl.ts";
import { applyMetaToLaunch, mergeAgendaLaunch, parseIssueConductorMeta } from "../src/domain/issue-meta.ts";
import { applyResult, initAgenda, lastProgressAt, reconcileItem } from "../src/domain/machine.ts";
import { DEFAULT_RECOVERY, planRecovery, ZERO_COUNTS } from "../src/domain/recovery.ts";
import { normalizeResources, validateResourceScopesAcrossPool } from "../src/domain/resources.ts";
import { type AgendaState, EMPTY_LAUNCH, type TransitStage } from "../src/domain/types.ts";
import { decideIssuesEvent } from "../src/launcher/trigger.ts";
import { mapOarFailure } from "../src/ports/oar-host.ts";
import { classifyRpcError } from "../src/ports/omp-rpc-host.ts";
import { dispatchSeatTool, type SeatToolHandlers, seatToolDefinitions } from "../src/ports/seat-tools.ts";
import { defaultResourcesForRepo, loadConductorConfig } from "../src/runtime/config.ts";
import { formatConductorMetaYaml, formatYamlScalar, isGitHubRateLimitError } from "../src/runtime/daemon.ts";
import { parseAgendaState } from "../src/runtime/state-codec.ts";
import { child, conversation, node, prSnap, repo, treeGraph } from "./fixtures.ts";

const configTmpRoot = mkdtempSync("/tmp/tally-conductor-units-");
afterAll(() => rmSync(configTmpRoot, { recursive: true, force: true }));

describe("seat recovery plan", () => {
	test("reminds twice, then escalates a seat that keeps ending without a handoff", () => {
		const first = planRecovery({ kind: "no_handoff" }, ZERO_COUNTS, 0);
		const second = planRecovery({ kind: "no_handoff" }, first.counts, 0);
		const third = planRecovery({ kind: "no_handoff" }, second.counts, 0);
		expect([first.kind, second.kind, third.kind]).toEqual(["remind", "remind", "escalate"]);
		if (first.kind === "remind") {
			expect(first.message).toContain("tally_submit");
			expect(first.message).toContain("tally_verdict");
			expect(first.message).toContain("tally_wait_upstream");
			expect(first.message).toContain("tally_escalate");
		}
	});

	test("waits until a known rate-limit reset, capped by maxBackoffSeconds", () => {
		const soon = planRecovery({ kind: "rate_limit", resetAt: 30_000 }, ZERO_COUNTS, 0);
		expect(soon.kind === "backoff_retry" && soon.delayMs).toBe(30_000);
		const far = planRecovery({ kind: "rate_limit", resetAt: 10_000_000 }, ZERO_COUNTS, 0);
		expect(far.kind === "backoff_retry" && far.delayMs).toBe(DEFAULT_RECOVERY.maxBackoffSeconds * 1000);
	});

	test("backs off transient errors exponentially and escalates after the retry budget", () => {
		let counts = ZERO_COUNTS;
		const delays: number[] = [];
		for (let i = 0; i < DEFAULT_RECOVERY.maxTransientRetries; i += 1) {
			const action = planRecovery({ kind: "transient_error", message: "502" }, counts, 0);
			if (action.kind !== "backoff_retry") throw new Error(action.kind);
			delays.push(action.delayMs);
			counts = action.counts;
		}
		expect(delays).toEqual([15_000, 30_000, 60_000]);
		expect(planRecovery({ kind: "transient_error", message: "502" }, counts, 0).kind).toBe("escalate");
	});

	test("reopens a stalled or exited session within the restore budget and escalates provider refusals at once", () => {
		const stalled = planRecovery({ kind: "stalled", idleSeconds: 600 }, ZERO_COUNTS, 0);
		expect(stalled.kind).toBe("reopen");
		const exhausted = { ...ZERO_COUNTS, restores: DEFAULT_RECOVERY.maxRestores };
		expect(planRecovery({ kind: "process_exited", code: 1, signal: null }, exhausted, 0).kind).toBe("escalate");
		expect(planRecovery({ kind: "provider_refusal", message: "401" }, ZERO_COUNTS, 0).kind).toBe("escalate");
	});
});

describe("harness failure mapping", () => {
	test("omp rpc errors map to rate limits, refusals and transient failures", () => {
		expect(classifyRpcError({ httpStatus: 429, message: "slow down" })).toEqual({ kind: "rate_limit", resetAt: null });
		expect(classifyRpcError({ httpStatus: 401, message: "bad key" }).kind).toBe("provider_refusal");
		expect(classifyRpcError({ code: "cost_cap", message: "cap" }).kind).toBe("provider_refusal");
		expect(classifyRpcError({ httpStatus: 503, message: "overloaded" }).kind).toBe("transient_error");
	});

	test("oar failed turns map quota resets, refusals and runtime exits", () => {
		const resetsAt = utcInstantFromDate(new Date(60_000)) ?? undefined;
		expect(mapOarFailure({ kind: "failed", failure: "quota", reason: "q", resetsAt }, null, 0)).toEqual({
			kind: "rate_limit",
			resetAt: 60_000,
		});
		expect(mapOarFailure({ kind: "failed", failure: "auth", reason: "a" }, null, 0).kind).toBe("provider_refusal");
		expect(mapOarFailure({ kind: "failed", failure: "runtime_exited", reason: "x" }, 137, 0)).toEqual({
			kind: "process_exited",
			code: 137,
			signal: null,
		});
	});
});

describe("seat tool dispatch", () => {
	const calls: string[] = [];
	const handlers: SeatToolHandlers = {
		seat: async () => ({ ok: true, value: "{}" }),
		openPr: async (input) => {
			calls.push(`openPr ${input.title}`);
			return { ok: true, value: "ok" };
		},
		fileIssue: async (input) => {
			calls.push(`fileIssue ${input.repo === null ? "default" : `${input.repo.owner}/${input.repo.name}`} ${input.title}`);
			return { ok: true, value: "ok" };
		},
		fileUpstreamIssue: async (input) => {
			calls.push(`fileUpstreamIssue ${input.repo.owner}/${input.repo.name} ${input.title} [${input.resources.join(",")}]`);
			return { ok: true, value: "ok" };
		},
		submit: async (input) => {
			calls.push(`submit ${input.prRef === null ? "none" : `${input.prRef.repo.name}#${input.prRef.number}`}`);
			return { ok: true, value: "ok" };
		},
		verdict: async (input) => {
			calls.push(`verdict ${input.verdict.kind}`);
			return { ok: true, value: "ok" };
		},
		recordEvidence: async (input) => {
			calls.push(`recordEvidence results=${input.results.join(",")} accept=${input.accept}`);
			return { ok: true, value: "ok" };
		},
		waitUpstream: async (input) => {
			const resPart = input.resources !== undefined ? ` [${input.resources.join(",")}]` : "";
			calls.push(`waitUpstream ${input.issues.map(refKey).join(",")} ${input.reason}${resPart}`);
			return { ok: true, value: "ok" };
		},
		acquireResource: async (input) => {
			calls.push(`acquireResource [${input.resources.join(",")}] ${input.reason}`);
			return { ok: true, value: "ok" };
		},
		escalate: async () => ({ ok: true, value: "ok" }),
	};

	test("each role reaches only its own handoff tools", async () => {
		expect(await dispatchSeatTool("tally_submit", { summary: "x" }, "review", handlers)).toEqual({
			ok: false,
			error: "Tool tally_submit is not available for review seat",
		});
		expect((await dispatchSeatTool("tally_verdict", { result: "PASS", body: "x" }, "deliver", handlers)).ok).toBe(false);
		expect(
			(
				await dispatchSeatTool(
					"tally_record_evidence",
					{ results: [1], shows: "s", operated: "o", quotes: ["q"], command: "c" },
					"review",
					handlers,
				)
			).ok,
		).toBe(false);
		expect((await dispatchSeatTool("tally_open_pr", { title: "t", body: "b" }, "review", handlers)).ok).toBe(false);
		expect((await dispatchSeatTool("tally_open_pr", { title: "t", body: "b" }, "ci_fix", handlers)).ok).toBe(false);
		expect((await dispatchSeatTool("tally_open_pr", { title: "t", body: "b" }, "acceptance", handlers)).ok).toBe(false);
		expect((await dispatchSeatTool("tally_file_issue", { title: "t", body: "b" }, "review", handlers)).ok).toBe(false);
		expect(
			await dispatchSeatTool("tally_file_upstream_issue", { repo: "acme/lib", title: "t", body: "b", resources: [] }, "review", handlers),
		).toEqual({
			ok: false,
			error: "Tool tally_file_upstream_issue is not available for review seat",
		});
		expect(await dispatchSeatTool("tally_wait_upstream", { issues: ["acme/lib#4"], reason: "blocked" }, "review", handlers)).toEqual({
			ok: false,
			error: "Tool tally_wait_upstream is not available for review seat",
		});
		expect(
			await dispatchSeatTool("tally_acquire_resource", { resources: ["testbed:acceptance"], reason: "need testbed" }, "review", handlers),
		).toEqual({
			ok: false,
			error: "Tool tally_acquire_resource is not available for review seat",
		});
		expect(seatToolDefinitions("review").map((t) => t.name)).not.toContain("tally_wait_upstream");
		expect(seatToolDefinitions("review").map((t) => t.name)).not.toContain("tally_file_upstream_issue");
		expect(seatToolDefinitions("review").map((t) => t.name)).not.toContain("tally_acquire_resource");
		for (const role of ["deliver", "ci_fix", "conflict_fix", "acceptance"] as const) {
			const defs = seatToolDefinitions(role);
			const names = defs.map((t) => t.name);
			expect(names).toContain("tally_wait_upstream");
			expect(names).toContain("tally_file_upstream_issue");
			expect(names).toContain("tally_acquire_resource");
			const upstreamDef = defs.find((t) => t.name === "tally_file_upstream_issue");
			expect(upstreamDef?.parameters.required).toEqual(["repo", "title", "body"]);
			expect(upstreamDef?.description).toContain('["<resource>:acceptance"]');
			expect(upstreamDef?.description).toContain("NEVER poll");
			expect(upstreamDef?.description).toContain("tally_wait_upstream");
			const upstreamProps = upstreamDef?.parameters.properties as Record<string, { readonly description?: string }> | undefined;
			expect(upstreamProps?.body?.description).toContain("ghc template --scene");
			expect(upstreamProps?.body?.description).toContain("--dry-run");
			expect(upstreamProps?.resources?.description).toContain('["<resource>:acceptance"]');
			const waitDef = defs.find((t) => t.name === "tally_wait_upstream");
			expect(waitDef?.parameters.required).toEqual(["issues", "reason"]);
			const waitProps = waitDef?.parameters.properties as Record<string, { readonly description?: string }> | undefined;
			expect(waitProps?.resources?.description).toContain('["<resource>:acceptance"]');
			const acquireDef = defs.find((t) => t.name === "tally_acquire_resource");
			expect(acquireDef?.parameters.required).toEqual(["resources", "reason"]);
			expect(acquireDef?.description).toContain('["<resource>:acceptance"]');
			const childDef = defs.find((t) => t.name === "tally_file_issue");
			expect(childDef?.description).toContain("tally_file_upstream_issue");
		}
	});

	test("evidence is recorded either for results or for one service acceptance", async () => {
		calls.length = 0;
		const record = (args: Record<string, unknown>) =>
			dispatchSeatTool(
				"tally_record_evidence",
				{ shows: "s", operated: "o", quotes: ["q"], command: "c", ...args },
				"acceptance",
				handlers,
			);
		expect((await record({ results: [1, 2] })).ok).toBe(true);
		expect((await record({ accept: 3 })).ok).toBe(true);
		expect(calls).toEqual(["recordEvidence results=1,2 accept=null", "recordEvidence results= accept=3"]);
		expect((await record({})).ok).toBe(false);
		expect((await record({ accept: 0 })).ok).toBe(false);
		expect((await record({ results: [1], accept: 3 })).ok).toBe(false);
		expect(calls).toHaveLength(2);
	});

	test("arguments are parsed before any handler runs", async () => {
		calls.length = 0;
		expect((await dispatchSeatTool("tally_verdict", { result: "MAYBE", body: "x" }, "review", handlers)).ok).toBe(false);
		expect((await dispatchSeatTool("tally_submit", { summary: "x", pr: "not-a-ref" }, "deliver", handlers)).ok).toBe(false);
		expect(
			(
				await dispatchSeatTool(
					"tally_record_evidence",
					{ results: [1], shows: "s", operated: "o", quotes: [], command: "c" },
					"acceptance",
					handlers,
				)
			).ok,
		).toBe(false);
		expect(
			await dispatchSeatTool("tally_record_evidence", { results: [1], shows: "s", quotes: ["q"], command: "c" }, "acceptance", handlers),
		).toMatchObject({ ok: false, error: expect.stringContaining("operated") });
		expect((await dispatchSeatTool("tally_open_pr", { title: "", body: "b" }, "deliver", handlers)).ok).toBe(false);
		expect((await dispatchSeatTool("tally_file_issue", { title: "t", body: "b", repo: "invalid" }, "ci_fix", handlers)).ok).toBe(false);
		expect((await dispatchSeatTool("tally_file_upstream_issue", { title: "t", body: "b", resources: [] }, "deliver", handlers)).ok).toBe(
			false,
		);
		expect(
			(await dispatchSeatTool("tally_file_upstream_issue", { repo: "  ", title: "t", body: "b", resources: [] }, "deliver", handlers)).ok,
		).toBe(false);
		expect(
			(await dispatchSeatTool("tally_file_upstream_issue", { repo: "invalid", title: "t", body: "b", resources: [] }, "deliver", handlers))
				.ok,
		).toBe(false);
		expect(
			(await dispatchSeatTool("tally_file_upstream_issue", { repo: "acme/lib", title: " ", body: "b", resources: [] }, "ci_fix", handlers))
				.ok,
		).toBe(false);
		expect(
			(
				await dispatchSeatTool(
					"tally_file_upstream_issue",
					{ repo: "acme/lib", title: "t", body: "", resources: [] },
					"conflict_fix",
					handlers,
				)
			).ok,
		).toBe(false);
		expect(
			(
				await dispatchSeatTool(
					"tally_file_upstream_issue",
					{ repo: "acme/lib", title: "t", body: "b", resources: null },
					"deliver",
					handlers,
				)
			).ok,
		).toBe(false);
		expect(
			(
				await dispatchSeatTool(
					"tally_file_upstream_issue",
					{ repo: "acme/lib", title: "t", body: "b", resources: "testbed:acceptance" },
					"deliver",
					handlers,
				)
			).ok,
		).toBe(false);
		expect(
			(
				await dispatchSeatTool(
					"tally_file_upstream_issue",
					{ repo: "acme/lib", title: "t", body: "b", resources: ["  "] },
					"deliver",
					handlers,
				)
			).ok,
		).toBe(false);
		expect(
			(
				await dispatchSeatTool(
					"tally_file_upstream_issue",
					{ repo: "acme/lib", title: "t", body: "b", resources: ["testbed:bogus"] },
					"deliver",
					handlers,
				)
			).ok,
		).toBe(false);
		expect(
			await dispatchSeatTool("tally_file_upstream_issue", { repo: "acme/lib", title: "t", body: "b", resources: [] }, "acceptance", {
				...handlers,
				fileUpstreamIssue: undefined,
			}),
		).toEqual({
			ok: false,
			error: "tally_file_upstream_issue is not available for this seat",
		});
		expect((await dispatchSeatTool("tally_wait_upstream", { issues: [], reason: "blocked" }, "deliver", handlers)).ok).toBe(false);
		expect((await dispatchSeatTool("tally_wait_upstream", { issues: "acme/lib#4", reason: "blocked" }, "deliver", handlers)).ok).toBe(
			false,
		);
		expect((await dispatchSeatTool("tally_wait_upstream", { issues: [""], reason: "blocked" }, "deliver", handlers)).ok).toBe(false);
		expect((await dispatchSeatTool("tally_wait_upstream", { issues: ["not-a-ref"], reason: "blocked" }, "deliver", handlers)).ok).toBe(
			false,
		);
		expect((await dispatchSeatTool("tally_wait_upstream", { issues: ["acme/lib#4"], reason: "  " }, "deliver", handlers)).ok).toBe(false);
		expect(
			(
				await dispatchSeatTool(
					"tally_wait_upstream",
					{ issues: ["acme/lib#4"], reason: "blocked", resources: "testbed:acceptance" },
					"deliver",
					handlers,
				)
			).ok,
		).toBe(false);
		expect(
			(await dispatchSeatTool("tally_wait_upstream", { issues: ["acme/lib#4"], reason: "blocked", resources: [""] }, "deliver", handlers))
				.ok,
		).toBe(false);
		expect(
			(
				await dispatchSeatTool(
					"tally_wait_upstream",
					{ issues: ["acme/lib#4"], reason: "blocked", resources: ["testbed:invalid_stage"] },
					"deliver",
					handlers,
				)
			).ok,
		).toBe(false);
		expect((await dispatchSeatTool("tally_acquire_resource", { resources: [], reason: "need testbed" }, "acceptance", handlers)).ok).toBe(
			false,
		);
		expect((await dispatchSeatTool("tally_acquire_resource", { reason: "need testbed" }, "acceptance", handlers)).ok).toBe(false);
		expect(
			(await dispatchSeatTool("tally_acquire_resource", { resources: ["  "], reason: "need testbed" }, "acceptance", handlers)).ok,
		).toBe(false);
		expect(
			(await dispatchSeatTool("tally_acquire_resource", { resources: ["testbed:unknown"], reason: "need testbed" }, "acceptance", handlers))
				.ok,
		).toBe(false);
		expect(
			(await dispatchSeatTool("tally_acquire_resource", { resources: ["testbed:acceptance"], reason: "  " }, "deliver", handlers)).ok,
		).toBe(false);
		expect(
			await dispatchSeatTool("tally_acquire_resource", { resources: ["testbed:acceptance"], reason: "need testbed" }, "acceptance", {
				...handlers,
				acquireResource: undefined,
			}),
		).toEqual({
			ok: false,
			error: "tally_acquire_resource is not available for this seat",
		});
		await dispatchSeatTool("tally_open_pr", { title: "PR title", body: "Closes acme/app#7" }, "deliver", handlers);
		await dispatchSeatTool("tally_file_issue", { title: "Fix CI", body: "body" }, "ci_fix", handlers);
		await dispatchSeatTool("tally_file_issue", { title: "Fix App", body: "body", repo: "acme/lib" }, "acceptance", handlers);
		const upstreamFiledDefault = await dispatchSeatTool(
			"tally_file_upstream_issue",
			{ repo: "other/backend", title: "Fix default resources", body: "standalone body" },
			"deliver",
			handlers,
		);
		expect(upstreamFiledDefault).toEqual({ ok: true, value: "ok" });
		const upstreamFiledLocal = await dispatchSeatTool(
			"tally_file_upstream_issue",
			{ repo: " other/backend ", title: " Fix local 404 ", body: " standalone body ", resources: [] },
			"deliver",
			handlers,
		);
		expect(upstreamFiledLocal).toEqual({ ok: true, value: "ok" });
		const upstreamFiledShared = await dispatchSeatTool(
			"tally_file_upstream_issue",
			{
				repo: "other/backend",
				title: "Fix testbed 500",
				body: "standalone body",
				resources: [" testbed:acceptance ", "testbed:acceptance"],
			},
			"acceptance",
			handlers,
		);
		expect(upstreamFiledShared).toEqual({ ok: true, value: "ok" });
		await dispatchSeatTool("tally_submit", { summary: "x", pr: "acme/app#12" }, "deliver", handlers);
		await dispatchSeatTool("tally_verdict", { result: "FAIL@Gate3", body: "x" }, "review", handlers);
		const waited = await dispatchSeatTool(
			"tally_wait_upstream",
			{
				issues: ["acme/lib#4", "https://github.com/acme/lib/issues/4", "acme/lib#4", "other/repo#9"],
				reason: " waiting on upstream fix ",
			},
			"acceptance",
			handlers,
		);
		expect(waited).toEqual({ ok: true, value: "ok" });
		const waitedWithResources = await dispatchSeatTool(
			"tally_wait_upstream",
			{
				issues: ["other/repo#9"],
				reason: "needs testbed",
				resources: [" testbed:acceptance ", "testbed:acceptance"],
			},
			"acceptance",
			handlers,
		);
		expect(waitedWithResources).toEqual({ ok: true, value: "ok" });
		const acquired = await dispatchSeatTool(
			"tally_acquire_resource",
			{
				resources: [" testbed:acceptance ", "testbed:acceptance"],
				reason: " run live E2E ",
			},
			"acceptance",
			handlers,
		);
		expect(acquired).toEqual({ ok: true, value: "ok" });
		expect(calls).toEqual([
			"openPr PR title",
			"fileIssue default Fix CI",
			"fileIssue acme/lib Fix App",
			"fileUpstreamIssue other/backend Fix default resources []",
			"fileUpstreamIssue other/backend Fix local 404 []",
			"fileUpstreamIssue other/backend Fix testbed 500 [testbed:acceptance]",
			"submit app#12",
			"verdict fail",
			"waitUpstream acme/lib#4,other/repo#9 waiting on upstream fix",
			"waitUpstream other/repo#9 needs testbed [testbed:acceptance]",
			"acquireResource [testbed:acceptance] run live E2E",
		]);
	});

	test("isGitHubRateLimitError identifies primary, secondary, and HTTP 429 rate-limit failures", () => {
		expect(isGitHubRateLimitError(new Error("GraphQL: API rate limit exceeded for user"))).toBe(true);
		expect(isGitHubRateLimitError(new Error("gh api failed: HTTP 429 Too Many Requests"))).toBe(true);
		expect(isGitHubRateLimitError(new Error("You have exceeded a secondary rate limit"))).toBe(true);
		expect(isGitHubRateLimitError(new Error("gh: HTTP 502 Bad Gateway"))).toBe(false);
	});
});

describe("GitHub issues trigger", () => {
	const link = "http://127.0.0.1:47591/acme/app/issues/7";
	const event = (over: Record<string, unknown>, issue: Record<string, unknown> = {}) => ({
		action: "opened",
		issue: { number: 7, state: "open", body: "", author_association: "OWNER", labels: [], ...issue },
		repository: { name: "app", owner: { login: "acme" } },
		...over,
	});
	const linkMode = { mode: "link" as const, labels: [], associations: ["OWNER"] };

	test("link mode starts only for a link naming this issue, and only on the edit that adds it", () => {
		expect(decideIssuesEvent(event({}, { body: `go ${link}` }), linkMode).kind).toBe("launch");
		expect(decideIssuesEvent(event({}, { body: "go http://127.0.0.1:47591/acme/app/issues/8" }), linkMode).kind).toBe("ignored");
		const added = event({ action: "edited", changes: { body: { from: "draft" } } }, { body: `go ${link}` });
		expect(decideIssuesEvent(added, linkMode).kind).toBe("launch");
		const kept = event({ action: "edited", changes: { body: { from: `old ${link}` } } }, { body: `go ${link}` });
		expect(decideIssuesEvent(kept, linkMode).kind).toBe("ignored");
	});

	test("label mode starts when a configured label is added by an allowed author on an open issue", () => {
		const labelMode = { mode: "label" as const, labels: ["tally"], associations: ["OWNER"] };
		const labeled = event({ action: "labeled", label: { name: "tally" } }, { labels: [{ name: "tally" }] });
		expect(decideIssuesEvent(labeled, labelMode)).toEqual({
			kind: "launch",
			target: { issue: { repo, number: 7 }, reference: "acme/app#7" },
		});
		expect(decideIssuesEvent(event({ action: "labeled", label: { name: "bug" } }, { labels: [{ name: "bug" }] }), labelMode).kind).toBe(
			"ignored",
		);
		expect(decideIssuesEvent(event({}, { body: link, author_association: "NONE" }), linkMode).kind).toBe("ignored");
		expect(decideIssuesEvent(event({}, { body: link, state: "closed" }), linkMode).kind).toBe("ignored");
	});
});

describe("state.json codec", () => {
	test("round-trips every record shape the daemon persists", () => {
		const c2 = child(2);
		const c3 = child(3);
		const graph = treeGraph([c2, c3, child(5)], child(4, { kind: "integration", composed: [c2.ref] }));
		let state: AgendaState = initAgenda("acme__app__1", graph, 1);
		state = {
			...state,
			items: {
				...state.items,
				[c2.key]: reconcileItem(
					state.items[c2.key]!,
					{ kind: "assessed", assessment: { kind: "waiting_mergeable", pr: prSnap(20) } },
					DEFAULT_POLICY,
					2,
				),
				[c3.key]: { ...state.items[c3.key]!, stage: { kind: "merged_to_transit", mergeCommit: "a".repeat(40), prNumber: 21 } },
			},
			activeSeats: {
				s1: {
					seatId: "s1",
					targetKey: c2.key,
					role: "deliver",
					harness: { kind: "omp", profile: "tally", effort: "high" },
					repo: "acme/app",
					folder: "/",
					worktree: "/w",
					sessionId: null,
					pid: 101,
					revision: 2,
					startedAt: 3,
				},
				s2: {
					seatId: "s2",
					targetKey: state.transit.key,
					role: "ci_fix",
					harness: { kind: "agy" },
					repo: "acme/app",
					folder: "/",
					worktree: "/w2",
					sessionId: "sess",
					pid: null,
					revision: 3,
					startedAt: 4,
				},
				s3: {
					seatId: "s3",
					targetKey: state.transit.key,
					role: "acceptance",
					harness: { kind: "omp", profile: "tally" },
					repo: "acme/app",
					folder: "/",
					worktree: "/w3",
					sessionId: null,
					pid: 103,
					revision: 4,
					startedAt: 5,
				},
			},
		};
		const stages: readonly TransitStage[] = [
			{ kind: "waiting_items", unmerged: [c2.key] },
			{ kind: "opening_transit_prs", missingRepos: [repo] },
			{ kind: "syncing_transit_prs", prs: [{ repo, number: 30 }], missing: ["acme/app#21"] },
			{ kind: "beginning_queue_transaction", prs: [{ repo, number: 30 }] },
			{ kind: "releasing_queue_transaction", prs: [{ repo, number: 30 }], reason: "conflict" },
			{ kind: "waiting_ci", reasons: ["acme/app#30 test：pending"] },
			{ kind: "fixing_ci", head: `acme/app@${"b".repeat(40)}`, failedChecks: ["test", "lint"], prs: ["acme/app#30"], cycle: 2 },
			{ kind: "replaying_evidence", target: "acme/app#30", runnableCount: 2 },
			{ kind: "collecting_evidence", target: "acme/app#4", reasons: ["缺证据"], nextActions: ["ghc ev run"] },
			{ kind: "publishing_evidence", target: "acme/app#4", reason: "齐全" },
			{ kind: "landing", treePrs: ["acme/app#30"] },
			{ kind: "done" },
			{ kind: "blocked", reason: "受阻" },
		];
		for (const stage of stages) {
			const withStage: AgendaState = {
				...state,
				transit: {
					...state.transit,
					stage,
					ciFixCycles: 2,
					lastFailedHead: "acme/app@h",
					runs: { mark: "m", count: 1 },
					lastError: "e",
					conversations: { acceptance: conversation("sess") },
				},
			};
			expect(parseAgendaState(JSON.parse(JSON.stringify(withStage)))).toEqual({ ok: true, value: withStage });
		}
		const blocked = applyResult(state, { kind: "action_blocked", targetKey: "acme/app#5", reason: "secrets" }, 5);
		expect(parseAgendaState(JSON.parse(JSON.stringify(blocked)))).toEqual({ ok: true, value: blocked });
		expect(blocked.version).toBe(3);
		expect(lastProgressAt({ ...blocked, updatedAt: 999_999 })).toBe(5);
	});

	test("rejects older versions and malformed stages with the offending path", () => {
		const state = initAgenda("a", treeGraph([node(2)], null), 0);
		expect(parseAgendaState({ ...state, version: 2 })).toEqual({ ok: false, error: "state.version: expected 3, found 2" });
		const broken = JSON.parse(JSON.stringify(state));
		broken.items["acme/app#2"].stage = { kind: "implementing", prKey: null };
		const parsed = parseAgendaState(broken);
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.error).toBe("state.items.acme/app#2.stage.reason: expected string");
		const brokenTransit = JSON.parse(JSON.stringify(state));
		brokenTransit.transit.stage = { kind: "fixing_ci", head: "h", cycle: 1 };
		const parsedTransit = parseAgendaState(brokenTransit);
		expect(parsedTransit.ok).toBe(false);
		if (!parsedTransit.ok) expect(parsedTransit.error).toBe("state.transit.stage.failedChecks: expected array");
	});
});

describe("hidden issue conductor metadata", () => {
	test("parses YAML and JSON tally-conductor HTML comments outside code fences and merges precedence cleanly", () => {
		const body = [
			"## 上下文",
			"```html",
			"<!-- tally-conductor",
			"workspace: /should/be/ignored",
			"-->",
			"```",
			"<!-- tally-conductor",
			"workspace: /Users/dev/acme",
			"harness: omp:tally",
			"repos:",
			"  acme/design: /Users/dev/acme/acme-design",
			"env:",
			"  ACME_DESIGN_DIR: /Users/dev/acme/acme-design",
			"-->",
			'<!-- tally-conductor {"env":{"ACME_LAB_DIR":"/Users/dev/acme/acme-app"}} -->',
		].join("\n");
		const parsed = parseIssueConductorMeta(body);
		expect(parsed).toEqual({
			ok: true,
			value: {
				workspace: "/Users/dev/acme",
				harness: { kind: "omp", profile: "tally" },
				promptsDir: null,
				repos: { "acme/design": "/Users/dev/acme/acme-design" },
				env: {
					ACME_DESIGN_DIR: "/Users/dev/acme/acme-design",
					ACME_LAB_DIR: "/Users/dev/acme/acme-app",
				},
				resources: [],
			},
		});
		if (!parsed.ok) return;
		const merged = mergeAgendaLaunch(applyMetaToLaunch(EMPTY_LAUNCH, parsed.value), {
			harness: { kind: "omp", profile: "custom" },
			env: { EXTRA: "1" },
		});
		expect(merged.workspace).toBe("/Users/dev/acme");
		expect(merged.harness).toEqual({ kind: "omp", profile: "custom" });
		expect(merged.env).toEqual({
			ACME_DESIGN_DIR: "/Users/dev/acme/acme-design",
			ACME_LAB_DIR: "/Users/dev/acme/acme-app",
			EXTRA: "1",
		});
	});

	test("rejects unknown keys, invalid repo names and invalid env variable keys", () => {
		expect(parseIssueConductorMeta("<!-- tally-conductor\nunknown: 1\n-->").ok).toBe(false);
		expect(parseIssueConductorMeta("<!-- tally-conductor\nrepos:\n  badrepo: /x\n-->").ok).toBe(false);
		expect(parseIssueConductorMeta("<!-- tally-conductor\nenv:\n  9BAD: x\n-->").ok).toBe(false);
	});
});

describe("resource scope validation and conductor config defaults", () => {
	test("validateResourceScopesAcrossPool allows consistent scopes and rejects mixing :acceptance with :transit or whole scope", () => {
		expect(validateResourceScopesAcrossPool([])).toEqual({ ok: true, value: undefined });
		expect(validateResourceScopesAcrossPool(["testbed:acceptance", "testbed:acceptance", "gpu:transit", "build-cache"])).toEqual({
			ok: true,
			value: undefined,
		});
		expect(normalizeResources([" testbed:acceptance ", "testbed:acceptance", "gpu:transit"])).toEqual({
			ok: true,
			value: ["testbed:acceptance", "gpu:transit"],
		});
		expect(normalizeResources(["testbed:bad"]).ok).toBe(false);

		const mixTransit = validateResourceScopesAcrossPool(["testbed:acceptance", "testbed:transit"]);
		expect(mixTransit.ok).toBe(false);
		if (!mixTransit.ok) {
			expect(mixTransit.error).toContain("testbed");
			expect(mixTransit.error).toContain("testbed:acceptance");
			expect(mixTransit.error).toContain("testbed:transit");
		}

		const mixWhole = validateResourceScopesAcrossPool(["testbed", "testbed:acceptance"]);
		expect(mixWhole.ok).toBe(false);
		if (!mixWhole.ok) {
			expect(mixWhole.error).toContain("testbed");
			expect(mixWhole.error).toContain("testbed:acceptance");
		}

		const mixStage = validateResourceScopesAcrossPool(["testbed:collecting_evidence", "testbed:transit"]);
		expect(mixStage.ok).toBe(false);

		const mixWaitingCi = validateResourceScopesAcrossPool(["testbed:waiting_ci", "testbed:acceptance"]);
		expect(mixWaitingCi.ok).toBe(false);
		if (!mixWaitingCi.ok) {
			expect(mixWaitingCi.error).toContain("testbed:waiting_ci");
			expect(mixWaitingCi.error).toContain("testbed:acceptance");
		}

		const mixBeginQueue = validateResourceScopesAcrossPool(["testbed:beginning_queue_transaction", "testbed:collecting_evidence"]);
		expect(mixBeginQueue.ok).toBe(false);

		expect(validateResourceScopesAcrossPool(["testbed:collecting_evidence", "testbed:replaying_evidence", "testbed:acceptance"])).toEqual({
			ok: true,
			value: undefined,
		});

		expect(validateResourceScopesAcrossPool(["bad tag"]).ok).toBe(false);
	});

	test("formatYamlScalar and formatConductorMetaYaml round-trip reserved YAML scalars and @-prefixed strings safely", () => {
		for (const sample of ["@foo", "true", "false", "null", "123", "testbed:acceptance", "a: b # c"]) {
			const scalar = formatYamlScalar(sample);
			expect(scalar.startsWith('"') && scalar.endsWith('"')).toBe(true);
			expect(Bun.YAML.parse(scalar)).toBe(sample);
		}
		const yaml = formatConductorMetaYaml({
			workspace: "@ws",
			env: {
				BOOL_TRUE: "true",
				BOOL_FALSE: "false",
				NULL_STR: "null",
				NUM_STR: "123",
				AT_VAL: "@foo",
			},
			resources: ["testbed:acceptance"],
		});
		const parsed = parseIssueConductorMeta(`<!-- tally-conductor\n${yaml}\n-->`);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok || parsed.value === null) throw new Error(parsed.ok ? "missing meta" : parsed.error);
		expect(parsed.value.workspace).toBe("@ws");
		expect(parsed.value.env).toEqual({
			BOOL_TRUE: "true",
			BOOL_FALSE: "false",
			NULL_STR: "null",
			NUM_STR: "123",
			AT_VAL: "@foo",
		});
		expect(parsed.value.resources).toEqual(["testbed:acceptance"]);
	});

	test("loadConductorConfig parses repoResources (lowercased and validated) and circuit-breaker policy overrides", async () => {
		expect(DEFAULT_POLICY.warnResourceHoldSeconds).toBe(3600);
		expect(DEFAULT_POLICY.maxAcceptanceCycles).toBe(4);
		expect(DEFAULT_POLICY.maxBugAcceptanceCycles).toBe(3);
		expect(DEFAULT_POLICY.maxDynamicFindingsPerRepo).toBe(3);

		const cfgPath = join(configTmpRoot, "conductor-res.yml");
		writeFileSync(
			cfgPath,
			`
policy:
  warnResourceHoldSeconds: 1800
  maxAcceptanceCycles: 5
  maxBugAcceptanceCycles: 2
  maxDynamicFindingsPerRepo: 4
repoResources:
  acme/e2e:
    - " testbed:acceptance "
    - testbed:acceptance
  acme/Deploy:
    - testbed:acceptance
    - gpu:transit
`,
		);
		const loaded = await loadConductorConfig(cfgPath);
		expect(loaded.ok).toBe(true);
		if (!loaded.ok) return;
		expect(loaded.value.policy.warnResourceHoldSeconds).toBe(1800);
		expect(loaded.value.policy.maxAcceptanceCycles).toBe(5);
		expect(loaded.value.policy.maxBugAcceptanceCycles).toBe(2);
		expect(loaded.value.policy.maxDynamicFindingsPerRepo).toBe(4);
		expect(loaded.value.repoResources).toEqual({
			"acme/e2e": ["testbed:acceptance"],
			"acme/deploy": ["testbed:acceptance", "gpu:transit"],
		});
		expect(defaultResourcesForRepo(loaded.value.repoResources, "acme/E2E")).toEqual(["testbed:acceptance"]);
		expect(defaultResourcesForRepo(loaded.value.repoResources, "acme/unknown")).toEqual([]);

		const invalidRepo = join(configTmpRoot, "bad-repo.yml");
		writeFileSync(invalidRepo, "repoResources:\n  not-a-repo: [testbed:acceptance]\n");
		expect((await loadConductorConfig(invalidRepo)).ok).toBe(false);

		const invalidSpec = join(configTmpRoot, "bad-spec.yml");
		writeFileSync(invalidSpec, "repoResources:\n  acme/e2e: [testbed:invalid]\n");
		expect((await loadConductorConfig(invalidSpec)).ok).toBe(false);

		const conflictingScope = join(configTmpRoot, "conflict-scope.yml");
		writeFileSync(conflictingScope, "repoResources:\n  acme/e2e: [testbed:acceptance]\n  acme/deploy: [testbed:transit]\n");
		const conflictRes = await loadConductorConfig(conflictingScope);
		expect(conflictRes.ok).toBe(false);
		if (!conflictRes.ok) expect(conflictRes.error).toContain("testbed");

		expect(parsePolicyYaml("warnResourceHoldSeconds: 0").ok).toBe(false);
		expect(parsePolicyYaml("maxAcceptanceCycles: 0").ok).toBe(false);
		expect(parsePolicyYaml("maxBugAcceptanceCycles: -1").ok).toBe(false);
		expect(parsePolicyYaml("maxDynamicFindingsPerRepo: 1.5").ok).toBe(false);
	});
});
