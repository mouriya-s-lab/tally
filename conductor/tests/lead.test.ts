import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Claim, parseRef, type Ref, refKey, sameHolder, type TallyGraph } from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY } from "../src/domain/dsl.ts";
import { applyDirection, applyResult, initAgenda, planEffects } from "../src/domain/machine.ts";
import { parkedOn } from "../src/domain/order.ts";
import type { ActiveSeat, AgendaState, ConductorPolicy } from "../src/domain/types.ts";
import type { FolderReport } from "../src/ports/kept-seats.ts";
import type { SeatHost, SeatLaunchRequest, SeatOutcome } from "../src/ports/seat-host.ts";
import type { OrderInput } from "../src/ports/seat-tools.ts";
import type { TallyContractPort } from "../src/ports/tally-contract.ts";
import { runAgendaDaemon } from "../src/runtime/daemon.ts";
import { enqueuePoolEntry, loadPoolState } from "../src/runtime/pool.ts";
import { type AgendaEvent, agendaDir, agendaIdForRef, saveAgendaState } from "../src/runtime/store.ts";
import {
	check,
	child,
	contract,
	issueData,
	node,
	parked,
	prSnap,
	ref,
	repo,
	saveArranged,
	standaloneGraph,
	treeGraph,
} from "./fixtures.ts";

setDefaultTimeout(20_000);

const root = realpathSync(mkdtempSync("/tmp/tally-conductor-lead-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const policy: ConductorPolicy = { ...DEFAULT_POLICY, recomputeIntervalSeconds: 0.02, ciPollSeconds: 1 };
const spec = node(7);
const graph = standaloneGraph(spec);
const leadTarget = "lead:acme/app#7";
const clean: FolderReport = { unpublished: [], failures: [] };
const merged = { kind: "merged_to_transit", mergeCommit: "abc", prNumber: 12, mergedAt: "2026-12-01T00:00:00Z" } as const;
const handedOff: SeatOutcome = { kind: "handed_off", handoff: { kind: "submit", prRef: null, summary: "done" }, sessionId: null };
const escalated = (reason: string): SeatOutcome => ({ kind: "escalated", reason, sessionId: null });

type Seat = (req: SeatLaunchRequest) => Promise<SeatOutcome>;

function host(seat: Seat, discard: () => FolderReport = () => clean): SeatHost {
	let launched = 0;
	return {
		async launch(req, onDone) {
			launched += 1;
			const active: ActiveSeat = {
				seatId: `seat-${launched}`,
				targetKey: req.targetKey,
				role: req.role,
				harness: req.harness,
				repo: "acme/app",
				folder: "/seat",
				worktree: "/seat/app",
				sessionId: null,
				pid: null,
				revision: req.revision,
				startedAt: Date.now(),
			};
			setImmediate(() => void seat(req).then((outcome) => onDone(active, outcome)));
			return { ok: true, value: active };
		},
		reclaim: async () => clean,
		discardAgenda: async () => discard(),
		cancelAll: async () => {},
		displace: () => {},
		dispose: async () => {},
	};
}

async function run(
	name: string,
	port: TallyContractPort,
	seatHost: SeatHost,
	rootRef: Ref = spec.ref,
	runPolicy: ConductorPolicy = policy,
) {
	const events: AgendaEvent[] = [];
	const dataDir = join(root, name);
	const res = await runAgendaDaemon({
		rootRef,
		dataDir,
		policy: runPolicy,
		contract: port,
		seatHost,
		log: () => {},
		onEvent: (ev) => events.push(ev),
	});
	if (!res.ok) throw new Error(res.error);
	return { ...res.value, events, dataDir, kinds: events.map((e) => e.kind) };
}

const problemsOf = async (req: SeatLaunchRequest): Promise<readonly { readonly targetKey: string; readonly reason: string }[]> =>
	JSON.parse(await req.seatContext()).problems;

const decideAll =
	(instruction: string): Seat =>
	async (req) => {
		for (const { targetKey } of await problemsOf(req)) {
			const directed = await req.onDirect!({ target: targetKey, instruction, takeOverClaim: false });
			if (!directed.ok) throw new Error(directed.error);
		}
		return handedOff;
	};

describe("the lead solves what the seats cannot", () => {
	test("an escalated deliver seat goes to the lead, whose instruction reaches the next deliver seat, and the agenda completes", async () => {
		const briefs: string[] = [];
		const undecided: (string | null)[] = [];
		let delivered = false;
		const seat: Seat = async (req) => {
			if (req.role === "lead") {
				expect(await req.brief("/lead", {})).toContain("the hook rejects every push");
				undecided.push(req.submitRefusal!());
				const outcome = await decideAll("split the work into three commits")(req);
				undecided.push(req.submitRefusal!());
				return outcome;
			}
			const brief = await req.brief("/deliver", {});
			briefs.push(brief);
			if (!brief.includes("split the work into three commits")) return escalated("the hook rejects every push");
			delivered = true;
			return handedOff;
		};
		await saveArranged(join(root, "escalated"), graph);
		const result = await run(
			"escalated",
			contract({
				loadGraph: async () => graph,
				assessItem: async () => (delivered ? merged : { kind: "needs_implementation", pr: null, reason: "no PR" }),
				assessTransit: async () => ({ kind: "closed" }),
			}),
			host(seat),
		);
		expect(result.state.status).toBe("completed");
		expect(briefs).toHaveLength(2);
		expect(undecided[0]).toContain(spec.key);
		expect(undecided[1]).toBeNull();
		expect(result.events.find((e) => e.kind === "lead_directed")?.target).toBe(spec.key);
	});

	test("a step whose role got stuck three times is done by the lead with a generated scope and successor, then the next role runs normally", async () => {
		const leadHarness = { kind: "omp", profile: "lead" } as const;
		const taken: { readonly role: string; readonly brief: string; readonly context: Record<string, unknown> }[] = [];
		const launched: string[] = [];
		let delivered = false;
		let reviewed = false;
		const seat: Seat = async (req) => {
			const byLead = req.harness.kind === "omp" && req.harness.profile === "lead";
			launched.push(`${req.role}:${byLead ? "lead" : "seat"}`);
			if (req.role === "lead") return decideAll("try smaller commits")(req);
			if (req.role === "review") {
				reviewed = true;
				return handedOff;
			}
			if (!byLead) return escalated(`attempt ${launched.length} timed out`);
			expect(req.priorConversation).toBeNull();
			taken.push({ role: req.role, brief: await req.brief("/deliver", {}), context: JSON.parse(await req.seatContext()) });
			delivered = true;
			return handedOff;
		};
		await saveArranged(join(root, "takeover"), graph);
		const result = await run(
			"takeover",
			contract({
				loadGraph: async () => graph,
				assessItem: async () => {
					if (reviewed) return merged;
					return delivered
						? { kind: "needs_review", pr: prSnap(12), review: { kind: "missing", reason: "none" }, mode: "full" }
						: { kind: "needs_implementation", pr: null, reason: "no PR" };
				},
				assessTransit: async () => ({ kind: "closed" }),
			}),
			host(seat),
			spec.ref,
			{ ...policy, routing: { ...policy.routing, roleOverrides: { lead: leadHarness } } },
		);
		expect(result.state.status).toBe("completed");
		expect(launched).toEqual(["deliver:seat", "lead:lead", "deliver:seat", "lead:lead", "deliver:seat", "deliver:lead", "review:seat"]);
		expect(taken).toHaveLength(1);
		const { brief, context } = taken[0]!;
		expect(brief).toContain("## Lead Takeover");
		expect(brief).toContain("- Target: `acme/app#7`");
		expect(brief).toContain("- Branch you may change: `tally/acme-app-7`");
		expect(brief).toContain("- after `tally_submit`: `review` (a separate seat) reviews the diff of the PR");
		for (const attempt of [1, 3, 5]) expect(brief).toContain(`attempt ${attempt} timed out`);
		expect(context.takeover).toMatchObject({ step: { role: "deliver" }, writableBranch: "tally/acme-app-7", next: [{ to: "review" }] });
		expect(result.events.filter((e) => e.kind === "seat_launched" && e.data?.takeover === true)).toHaveLength(1);
	});

	test("a takeover that fails returns to the lead's problem list, and its decision sends the lead to the step again", async () => {
		const launched: string[] = [];
		let delivered = false;
		const seat: Seat = async (req) => {
			const brief = req.role === "lead" ? "" : await req.brief("/deliver", {});
			const takeover = brief.includes("## Lead Takeover");
			launched.push(takeover ? "takeover" : req.role);
			if (req.role === "lead") {
				const [problem] = await problemsOf(req);
				if (launched.includes("takeover")) expect(problem?.reason).toContain("主席位接手后仍未完成");
				return decideAll("the hook is repaired")(req);
			}
			if (!takeover) return handedOff;
			if (launched.filter((name) => name === "takeover").length === 1) return escalated("the hook rejects every push");
			delivered = true;
			return handedOff;
		};
		await saveArranged(join(root, "takeover-fails"), graph);
		const result = await run(
			"takeover-fails",
			contract({
				loadGraph: async () => graph,
				assessItem: async () => (delivered ? merged : { kind: "needs_implementation", pr: null, reason: "no PR" }),
				assessTransit: async () => ({ kind: "closed" }),
			}),
			host(seat),
		);
		expect(result.state.status).toBe("completed");
		expect(launched).toEqual(["deliver", "deliver", "deliver", "takeover", "lead", "takeover"]);
	});

	test("a lead that ends without deciding is sent out again", async () => {
		let leads = 0;
		let delivered = false;
		const seat: Seat = async (req) => {
			if (req.role === "lead") {
				leads += 1;
				return leads === 1 ? escalated("process exited") : decideAll("try again")(req);
			}
			delivered = leads > 0;
			return delivered ? handedOff : escalated("stuck");
		};
		const result = await run(
			"lead-again",
			contract({
				loadGraph: async () => graph,
				assessItem: async () => (delivered ? merged : { kind: "needs_implementation", pr: null, reason: "no PR" }),
				assessTransit: async () => ({ kind: "closed" }),
			}),
			host(seat),
		);
		expect(result.state.status).toBe("completed");
		expect(leads).toBe(2);
	});

	test("an issue tree that fails lint is repaired by the lead and read again", async () => {
		let repaired = false;
		const roles: string[] = [];
		const seat: Seat = async (req) => {
			roles.push(req.role);
			expect(await problemsOf(req)).toEqual([{ targetKey: "graph:acme/app#7", reason: "结果 1 没有声明面" }]);
			repaired = true;
			return decideAll("the issue now declares its faces")(req);
		};
		const result = await run(
			"lint",
			contract({
				loadGraph: async () => standaloneGraph(spec, repaired ? [] : ["结果 1 没有声明面"]),
				assessItem: async () => merged,
				assessTransit: async () => ({ kind: "closed" }),
			}),
			host(seat),
		);
		expect(result.state.status).toBe("completed");
		expect(roles).toEqual(["lead"]);
	});

	test("an issue tree that cannot be read is handed to the lead and the agenda recovers once it can", async () => {
		let readable = false;
		const seat: Seat = async (req) => {
			expect((await problemsOf(req))[0]?.reason).toContain("HTTP 404");
			readable = true;
			return decideAll("the repository was renamed back")(req);
		};
		const result = await run(
			"unreadable",
			contract({
				loadGraph: async () => {
					if (!readable) throw new Error("gh: HTTP 404 Not Found");
					return graph;
				},
				assessItem: async () => merged,
				assessTransit: async () => ({ kind: "closed" }),
			}),
			host(seat),
		);
		expect(result.state.status).toBe("completed");
		expect(result.kinds.filter((k) => k === "graph_error")).toHaveLength(policy.maxRunsWithoutProgress);
	});

	test("items that wait for each other inside the tree become a problem instead of an exit", async () => {
		let repaired = false;
		const seat: Seat = async (req) => {
			if (req.role === "lead") {
				repaired = true;
				return decideAll("removed the wrong dependency")(req);
			}
			return handedOff;
		};
		const looped = (): TallyGraph =>
			treeGraph([child(2, { dependsOn: [ref(3)] }), child(3, { dependsOn: repaired ? [] : [ref(2)] })], null);
		const result = await run(
			"in-tree-loop",
			contract({
				loadGraph: async () => looped(),
				assessItem: async () => merged,
				assessTransit: async () => ({ kind: "closed" }),
			}),
			host(seat),
			ref(1),
		);
		expect(result.state.status).toBe("completed");
	});

	test("work that cannot be pushed keeps a finished tree open until the lead has dealt with it", async () => {
		let pushed = false;
		const kept = { folder: "/seats/a", path: "/seats/a/app", repo: "acme/app", branch: "tally/acme-app-7", reason: "hook rejected it" };
		const seat: Seat = async (req) => {
			expect((await problemsOf(req))[0]).toMatchObject({ targetKey: "transit:acme/app#7", reason: expect.stringContaining(kept.path) });
			pushed = true;
			return decideAll("pushed the leftover commit")(req);
		};
		const result = await run(
			"unpublished-at-end",
			contract({
				loadGraph: async () => graph,
				assessItem: async () => merged,
				assessTransit: async () => ({ kind: "closed" }),
			}),
			host(seat, () => (pushed ? clean : { unpublished: [kept], failures: [] })),
		);
		expect(result.state.status).toBe("completed");
		expect(result.kinds).toContain("seat_unpublished");
	});
});

describe("the lead settles the approach before an issue starts", () => {
	test("a single issue is not started while the lead decides or after it crashed, and its seat then gets the body the lead wrote", async () => {
		const roles: string[] = [];
		const bodies: string[] = [];
		let body = "keep the setting somewhere";
		let delivered = false;
		const seat: Seat = async (req) => {
			roles.push(req.role);
			if (req.role === "lead") {
				expect(await req.brief("/lead", {})).toContain("请确认每个 issue 的做法已经确定");
				await Bun.sleep(100);
				expect(roles).not.toContain("deliver");
				if (roles.length === 1) return escalated("process exited");
				body = "keep the setting in the project table";
				return handedOff;
			}
			bodies.push(await req.brief("/deliver", {}));
			delivered = true;
			return handedOff;
		};
		const result = await run(
			"approach",
			contract({
				loadGraph: async () => standaloneGraph(node(7, { body })),
				assessItem: async () => (delivered ? merged : { kind: "needs_implementation", pr: null, reason: "no PR" }),
				assessTransit: async () => ({ kind: "closed" }),
			}),
			host(seat),
		);
		expect(result.state.status).toBe("completed");
		expect(roles).toEqual(["lead", "lead", "deliver"]);
		expect(bodies[0]).toContain("keep the setting in the project table");
	});

	test("no seat starts from the old body when the issues cannot be read right after the lead handed off", async () => {
		const bodies: string[] = [];
		let edited = false;
		let failed = false;
		const result = await run(
			"approach-unreadable",
			contract({
				loadGraph: async () => {
					if (edited && !failed) {
						failed = true;
						throw new Error("gh: HTTP 502 Bad Gateway");
					}
					return standaloneGraph(node(7, { body: edited ? "new body" : "old body" }));
				},
				assessItem: async () => (bodies.length > 0 ? merged : { kind: "needs_implementation", pr: null, reason: "no PR" }),
				assessTransit: async () => ({ kind: "closed" }),
			}),
			host(async (req) => {
				const brief = await req.brief("/seat", {});
				if (req.role === "lead") edited = true;
				else bodies.push(brief);
				return handedOff;
			}),
		);
		expect(result.state.status).toBe("completed");
		expect(failed).toBe(true);
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toContain("new body");
	});

	test("a single issue that already has a PR goes on without a lead round", async () => {
		const roles: string[] = [];
		const result = await run(
			"approach-has-pr",
			contract({
				loadGraph: async () => graph,
				assessItem: async () => (roles.length > 0 ? merged : { kind: "needs_implementation", pr: prSnap(12), reason: "fix the review" }),
				assessTransit: async () => ({ kind: "closed" }),
			}),
			host(async (req) => {
				roles.push(req.role);
				return handedOff;
			}),
		);
		expect(result.state.status).toBe("completed");
		expect(roles).toEqual(["deliver"]);
	});
});

describe("after a bug fix has landed", () => {
	const rounds = async (
		name: string,
		body: string,
	): Promise<{ readonly status: string; readonly notices: readonly string[]; readonly left: number }> => {
		const notices: string[] = [];
		let leads = 0;
		let landed = false;
		const result = await run(
			name,
			contract({
				loadGraph: async () => ({
					...graph,
					rootBody: body,
					rootState: landed ? "CLOSED" : "OPEN",
					nodes: [node(7, { state: landed ? "CLOSED" : "OPEN" })],
				}),
				assessItem: async () => merged,
				assessTransit: async () =>
					landed ? { kind: "closed" } : { kind: "ready_to_land", treePrs: [{ repo, pr: ref(30) }], repos: [repo] },
				landTree: async () => {
					landed = true;
					return { kind: "merged", landedPrs: [ref(30)] };
				},
				leaveTransitQueue: async () => {
					expect(leads).toBe(notices.length);
				},
			}),
			host(async (req) => {
				leads += 1;
				notices.push(JSON.parse(await req.seatContext()).notices);
				return handedOff;
			}),
		);
		return { status: result.state.status, notices, left: result.state.order.notices.length };
	};

	test("the tree stays open until the lead has been told to amend the issues the fix made wrong", async () => {
		const { status, notices, left } = await rounds("bug-landed", "类型：bug\n场景：工具行为\n");
		expect(status).toBe("completed");
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("ghc amend <issue> --because acme/app#7");
		expect(left).toBe(0);
	});

	test("an ordinary issue completes without that round", async () => {
		expect(await rounds("ordinary-landed", "场景：工具行为\n")).toEqual({ status: "completed", notices: [], left: 0 });
	});
});

describe("waiting for other trees", () => {
	const upstream = ref(90);
	const waiting = node(7, { dependsOn: [upstream] });
	const noticesOf = async (req: SeatLaunchRequest): Promise<string> => JSON.parse(await req.seatContext()).notices;
	const idsIn = (notices: string): readonly string[] => [...notices.matchAll(/^- \[(n\d+)\]/gm)].map((match) => match[1]!);
	const order = async (req: SeatLaunchRequest, input: Partial<OrderInput>): Promise<void> => {
		const ordered = await req.onOrder!({ sequence: null, waits: [], drop: [], ...input });
		if (!ordered.ok) throw new Error(ordered.error);
	};

	test("the lead is told who it waits for, and a wait it places holds the whole issue until the prerequisite closes", async () => {
		const roles: string[] = [];
		let delivered = false;
		const seat: Seat = async (req) => {
			roles.push(req.role);
			if (req.role === "lead") {
				const brief = await req.brief("/lead", {});
				if (!closed) {
					expect(brief).toContain(`\`${spec.key}\` 等 \`acme/app#90\``);
					expect(brief).toContain("GitHub 上为 OPEN");
					await order(req, {
						waits: [{ issue: spec.ref, waitsFor: [upstream], note: "write the code against the draft API" }],
					});
				} else {
					expect(brief).toContain("前置已关闭");
				}
				return handedOff;
			}
			delivered = true;
			return handedOff;
		};
		let closed = false;
		const port = contract({
			loadGraph: async () => standaloneGraph(waiting),
			issueState: async () => (closed ? "CLOSED" : "OPEN"),
			getIssue: async (r) => issueData(r, { labels: [] }),
			assessItem: async () => (delivered ? merged : { kind: "needs_implementation", pr: null, reason: "no PR" }),
			assessTransit: async () =>
				closed ? { kind: "closed" } : { kind: "needs_evidence", target: spec.ref, reasons: ["none"], nextActions: [], check: check(false) },
		});
		const first = await run("later-step", port, host(seat));
		expect(first.state.status).toBe("waiting_external_deps");
		expect(roles).toEqual(["lead"]);
		expect(first.state.items[spec.key]?.stage).toMatchObject({
			kind: "waiting_external_deps",
			waitingOn: ["acme/app#90"],
			reason: expect.stringContaining("write the code against the draft API"),
		});
		const pool = await loadPoolState(first.dataDir);
		expect(pool.ok && pool.value.entries.map(({ rootKey }) => rootKey)).toEqual([spec.key]);

		closed = true;
		const second = await run("later-step", port, host(seat));
		expect(second.state.status).toBe("completed");
		expect(delivered).toBe(true);
	});

	test("a wait the lead inserts while a seat works holds the issue it names, and the running seat finishes", async () => {
		const launched: string[] = [];
		const delivered = new Set<string>();
		const inserted = Promise.withResolvers<void>();
		const tree = treeGraph([child(2), child(3), child(4)], null);
		const seat: Seat = async (req) => {
			launched.push(`${req.role}:${req.targetKey}`);
			if (req.role === "lead") {
				expect(idsIn(await noticesOf(req))).toHaveLength(1);
				await order(req, {
					sequence: [ref(4), ref(3), ref(2)],
					waits: [{ issue: ref(3), waitsFor: [upstream], note: "needs its schema" }],
				});
				inserted.resolve();
				return handedOff;
			}
			await inserted.promise;
			delivered.add(req.targetKey);
			return handedOff;
		};
		const result = await run(
			"inserted",
			contract({
				loadGraph: async () => tree,
				getIssue: async (r) => issueData(r, { labels: [] }),
				assessItem: async (item) =>
					delivered.has(refKey(item.ref))
						? merged
						: { kind: "needs_implementation", pr: item.key === "acme/app#2" ? prSnap(12) : null, reason: "unfinished" },
			}),
			host(seat),
			tree.root,
			{ ...policy, maxConcurrentSeats: 1 },
		);
		expect(result.state.status).toBe("waiting_external_deps");
		expect(launched.filter((seat) => seat.startsWith("deliver"))).toEqual(["deliver:acme/app#2", "deliver:acme/app#4"]);
		expect(result.state.items["acme/app#3"]?.stage).toMatchObject({
			kind: "waiting_external_deps",
			waitingOn: ["acme/app#90"],
			reason: expect.stringContaining("needs its schema"),
		});
	});

	test("two trees that wait for each other reach the lead, which cannot answer with a wait that closes the ring again", async () => {
		const dataDir = join(root, "cycle");
		await enqueuePoolEntry({ dataDir, reference: "acme/app#90", after: [spec.key] });
		let refused = "";
		let broken = false;
		const seat: Seat = async (req) => {
			const [problem] = await problemsOf(req);
			expect(problem?.targetKey).toBe("order:acme/app#7");
			expect(problem?.reason).toContain("acme/app#7 -> acme/app#90 -> acme/app#7");
			broken = true;
			const outcome = await decideAll("verify against the other tree's branch")(req);
			return outcome;
		};
		const port = contract({
			loadGraph: async () => standaloneGraph(broken ? node(7) : waiting),
			assessItem: async () => merged,
			assessTransit: async () => ({ kind: "closed" }),
		});
		const result = await run("cycle", port, host(seat));
		expect(result.state.status).toBe("completed");

		const again = await run(
			"cycle-refused",
			contract({
				loadGraph: async () => treeGraph([child(2)], null),
				getIssue: async (r) => issueData(r, { labels: [], body: "## 依赖关系\n- Depends on: acme/app#1\n" }),
				assessItem: async () => (refused === "" ? { kind: "needs_implementation", pr: null, reason: "no PR" } : merged),
				assessTransit: async () => ({ kind: "closed" }),
			}),
			host(async (req) => {
				if (req.role !== "lead") return refused === "" ? escalated("needs #90") : handedOff;
				const answer = await req.onOrder!({
					sequence: null,
					waits: [{ issue: ref(2), waitsFor: [upstream], note: "wait" }],
					drop: [],
				});
				refused = answer.ok ? "" : answer.error;
				return decideAll("do it here")(req);
			}),
			ref(1),
		);
		expect(refused).toContain("acme/app#90 -> acme/app#1");
		expect(again.state.status).toBe("completed");
		expect(again.state.order.plan).toEqual([]);
	});

	test("a crash before the lead hands off repeats the same notice; after the handoff it is gone for good", async () => {
		const told: (readonly string[])[] = [];
		const seat: Seat = async (req) => {
			told.push(idsIn(await noticesOf(req)));
			return told.length === 1 ? escalated("process exited") : handedOff;
		};
		const port = contract({ loadGraph: async () => standaloneGraph(waiting), assessItem: async () => merged });
		await saveArranged(join(root, "notice-once"), standaloneGraph(waiting));
		const first = await run("notice-once", port, host(seat));
		expect(first.state.status).toBe("waiting_external_deps");
		expect(told).toEqual([["n1"], ["n1"]]);
		const second = await run("notice-once", port, host(seat));
		expect(second.state.status).toBe("waiting_external_deps");
		expect(told).toHaveLength(2);
	});

	test("the end of the first of two prerequisites is not announced; the end of the last one is, once, across a restart", async () => {
		const both = node(7, { dependsOn: [upstream, ref(91)] });
		const closed = new Set<string>();
		const kinds: string[] = [];
		const announced = Promise.withResolvers<void>();
		let accepted = false;
		const seat: Seat = async (req) => {
			if (req.role !== "lead") {
				await announced.promise;
				accepted = true;
				return handedOff;
			}
			const notices = await noticesOf(req);
			expect(idsIn(notices)).toHaveLength(1);
			kinds.push(notices.includes("前置已关闭") ? "unblocked" : "must_wait");
			if (kinds.length === 2) announced.resolve();
			return handedOff;
		};
		const port = contract({
			loadGraph: async () => standaloneGraph(both),
			issueState: async (r) => (closed.has(refKey(r)) ? "CLOSED" : "OPEN"),
			assessItem: async () => merged,
			assessTransit: async () =>
				accepted
					? { kind: "closed" }
					: { kind: "needs_evidence", target: spec.ref, reasons: ["none"], nextActions: [], check: check(false) },
		});
		await saveArranged(join(root, "two-prerequisites"), standaloneGraph(both));
		await run("two-prerequisites", port, host(seat));
		expect(kinds).toEqual(["must_wait"]);
		closed.add("acme/app#90");
		const partial = await run("two-prerequisites", port, host(seat));
		expect(partial.state.status).toBe("waiting_external_deps");
		expect(kinds).toEqual(["must_wait"]);
		closed.add("acme/app#91");
		const done = await run("two-prerequisites", port, host(seat));
		expect(done.state.status).toBe("completed");
		expect(kinds).toEqual(["must_wait", "unblocked"]);
	});

	test("a wait on a child issue follows the tree that owns it: the lead reads how far that tree is", async () => {
		const extChild: Ref = { repo: { owner: "acme", name: "other" }, number: 79 };
		const extRoot: Ref = { repo: { owner: "acme", name: "upstream" }, number: 74 };
		const tree = treeGraph([child(120, { dependsOn: [extChild] })], null);
		await enqueuePoolEntry({ dataDir: join(root, "pooled-child-wait"), reference: refKey(extRoot) });
		let childClosed = false;
		let brief = "";
		const port = contract({
			loadGraph: async () => tree,
			issueState: async (r) => (refKey(r) === refKey(extChild) && childClosed ? "CLOSED" : "OPEN"),
			getIssue: async (r) => issueData(r, { parent: refKey(r) === refKey(extChild) ? extRoot : null }),
			assessItem: async () => merged,
			assessTransit: async () => ({ kind: "closed" }),
		});
		const seatHost = host(async (req) => {
			if (brief === "") brief = await req.brief("/lead", {});
			return handedOff;
		});
		const waits = await run("pooled-child-wait", port, seatHost, tree.root);
		expect(waits.state.status).toBe("waiting_external_deps");
		expect(parkedOn(waits.state)).toEqual([refKey(extChild)]);
		expect(waits.kinds).not.toContain("problem_opened");
		expect(brief).toContain("acme/upstream#74 在池中");
		childClosed = true;
		expect((await run("pooled-child-wait", port, seatHost, tree.root)).state.status).toBe("completed");
	});

	test("a ring through the child of another tree is found by its root", async () => {
		const extChild: Ref = { repo: { owner: "acme", name: "other" }, number: 79 };
		const extRoot: Ref = { repo: { owner: "acme", name: "upstream" }, number: 74 };
		const tree = treeGraph([child(120, { dependsOn: [extChild] })], null);
		await enqueuePoolEntry({ dataDir: join(root, "child-cycle"), reference: refKey(extRoot), after: [tree.rootKey] });
		let broken = false;
		const seatHost = host(async (req) => {
			const [problem] = await problemsOf(req);
			expect(problem?.targetKey).toBe(`order:${tree.rootKey}`);
			expect(problem?.reason).toContain(refKey(extRoot));
			broken = true;
			return decideAll("drop cyclic dependency")(req);
		});
		const result = await run(
			"child-cycle",
			contract({
				loadGraph: async () => (broken ? treeGraph([child(120)], null) : tree),
				getIssue: async (r) => issueData(r, { parent: refKey(r) === refKey(extChild) ? extRoot : null }),
				assessItem: async () => merged,
				assessTransit: async () => ({ kind: "closed" }),
			}),
			seatHost,
			tree.root,
		);
		expect(result.state.status).toBe("completed");
	});

	const seatsWith = (
		lead: Seat,
		worked: (role: string) => SeatOutcome = () => handedOff,
	): { readonly seat: Seat; readonly roles: string[] } => {
		const roles: string[] = [];
		return {
			roles,
			seat: async (req) => {
				roles.push(req.role);
				if (req.role !== "lead") return worked(req.role);
				await req.brief("/lead", {});
				return lead(req);
			},
		};
	};
	const pausedIfStuck = async <T>(work: Promise<T>): Promise<T> => {
		const stuck = setTimeout(() => process.emit("SIGUSR1"), 3_000);
		return work.finally(() => clearTimeout(stuck));
	};
	const untilStage = async (req: SeatLaunchRequest, kind: string): Promise<void> => {
		while (JSON.parse(await req.seatContext()).transit.stage.kind !== kind) await Bun.sleep(5);
	};

	test("a wait holds the whole issue until the prerequisite closes, then it is written, reviewed, and landed", async () => {
		let closed = false;
		let delivered = false;
		let reviewed = false;
		let landed = 0;
		const { seat, roles } = seatsWith(
			async (req) => {
				if (!closed) {
					await order(req, { waits: [{ issue: spec.ref, waitsFor: [upstream], note: "its schema ships first" }] });
				}
				return handedOff;
			},
			(role) => {
				if (role === "deliver") delivered = true;
				if (role === "review") reviewed = true;
				return handedOff;
			},
		);
		const port = contract({
			loadGraph: async () => standaloneGraph(waiting),
			issueState: async () => (closed ? "CLOSED" : "OPEN"),
			assessItem: async () => {
				if (landed > 0) return merged;
				if (reviewed) return { kind: "ready_to_land", pr: prSnap(12) };
				return delivered
					? { kind: "needs_review", pr: prSnap(12), review: { kind: "missing", reason: "none" }, mode: "full" }
					: { kind: "needs_implementation", pr: null, reason: "no PR" };
			},
			landPr: async () => {
				landed += 1;
				return { kind: "merged", head: "abc", rebased: false, patchId: "p" };
			},
			assessTransit: async () => ({ kind: "closed" }),
		});
		const first = await run("wait-before-merge", port, host(seat));
		expect(first.state.status).toBe("waiting_external_deps");
		expect(roles).toEqual(["lead"]);
		expect(first.state.items[spec.key]?.stage).toMatchObject({
			kind: "waiting_external_deps",
			waitingOn: ["acme/app#90"],
			reason: expect.stringContaining("its schema ships first"),
		});
		expect(landed).toBe(0);

		closed = true;
		const second = await run("wait-before-merge", port, host(seat));
		expect(second.state.status).toBe("completed");
		expect(landed).toBe(1);
		expect(roles.filter((role) => role !== "lead")).toEqual(["deliver", "review"]);
	});

	test("a wait holds the whole tree until the prerequisite closes, then evidence is captured and it is landed", async () => {
		let closed = false;
		let accepted = false;
		let landed = 0;
		const { seat, roles } = seatsWith(
			async (req) => {
				if (!closed) {
					await order(req, { waits: [{ issue: spec.ref, waitsFor: [upstream], note: "released together" }] });
				}
				return handedOff;
			},
			(role) => {
				if (role === "acceptance") accepted = true;
				return handedOff;
			},
		);
		const port = contract({
			loadGraph: async () => ({ ...standaloneGraph(waiting), rootState: landed > 0 ? "CLOSED" : "OPEN" }),
			issueState: async () => (closed ? "CLOSED" : "OPEN"),
			assessItem: async () => merged,
			assessTransit: async () => {
				if (landed > 0) return { kind: "closed" };
				return accepted
					? { kind: "ready_to_land", treePrs: [{ repo: spec.codeRepo, pr: ref(30) }], repos: [spec.codeRepo] }
					: { kind: "needs_evidence", target: spec.ref, reasons: ["none"], nextActions: [], check: check(false) };
			},
			landTree: async () => {
				landed += 1;
				return { kind: "merged", landedPrs: [ref(30)] };
			},
		});
		const first = await run("wait-before-land", port, host(seat));
		expect(first.state.status).toBe("waiting_external_deps");
		expect(roles).toEqual(["lead"]);
		expect(first.state.items[spec.key]?.stage).toMatchObject({
			kind: "waiting_external_deps",
			waitingOn: ["acme/app#90"],
			reason: expect.stringContaining("released together"),
		});
		expect(landed).toBe(0);

		closed = true;
		const second = await run("wait-before-land", port, host(seat));
		expect(second.state.status).toBe("completed");
		expect(landed).toBe(1);
		expect(roles.filter((role) => role !== "lead")).toEqual(["env_prep", "acceptance"]);
	});

	test("once the transit PRs are in the merge queue, a new wait is refused, and one that arrives anyway is reported as too late", async () => {
		const tree = treeGraph([child(2), child(3)], null);
		const dataDir = join(root, "too-late");
		let landed = false;
		const answers: unknown[] = [];
		const told: string[] = [];
		const { seat } = seatsWith(async (req) => {
			if (told.length === 0) await untilStage(req, "waiting_merge_queue");
			told.push(await noticesOf(req));
			if (told.length > 1) {
				landed = true;
				return handedOff;
			}
			answers.push(
				await req.onOrder!({
					sequence: null,
					waits: [{ issue: tree.root, waitsFor: [upstream], note: "released together" }],
					drop: [],
				}),
			);
			await enqueuePoolEntry({ dataDir, reference: tree.rootKey, after: [refKey(upstream)] });
			return handedOff;
		});
		const result = await pausedIfStuck(
			run(
				"too-late",
				contract({
					loadGraph: async () => tree,
					assessItem: async () => merged,
					assessTransit: async () =>
						landed ? { kind: "closed" } : { kind: "waiting_merge_queue", prs: [{ pr: ref(30), mode: "native", state: "QUEUED" }] },
				}),
				host(seat),
				tree.root,
			),
		);
		expect(answers).toEqual([{ ok: false, error: expect.stringContaining("merge queue") }]);
		expect(told).toHaveLength(2);
		expect(told[1]).toContain("已提交合并队列");
		expect(result.state.status).toBe("completed");
	});

	test("a wait before land that is inserted while the tree queues for the merge lock still stops it before it lands", async () => {
		const tree = treeGraph([child(2), child(3)], null);
		let ordered = false;
		const { seat } = seatsWith(async (req) => {
			if (ordered) return handedOff;
			await untilStage(req, "waiting_merge_queue");
			await order(req, { waits: [{ issue: tree.root, waitsFor: [upstream], note: "released together" }] });
			ordered = true;
			return handedOff;
		});
		const result = await run(
			"in-time",
			contract({
				loadGraph: async () => tree,
				assessItem: async () => merged,
				assessTransit: async () =>
					ordered
						? { kind: "ready_to_land", treePrs: [{ repo: spec.codeRepo, pr: ref(30) }], repos: [spec.codeRepo] }
						: { kind: "waiting_merge_queue", prs: [{ pr: ref(30), mode: "label", state: "queued_for_turn" }] },
			}),
			host(seat),
			tree.root,
		);
		expect(result.state.status).toBe("waiting_external_deps");
		expect(result.state.transit.stage).toMatchObject({ kind: "waiting_external_deps", waitingOn: ["acme/app#90"] });
	});

	test.each([
		{ name: "partly-landed", unreadable: 0 },
		{ name: "partly-landed-unreadable", unreadable: 1 },
	])(
		"a prerequisite that appears after some transit PRs merged does not stop the rest from landing ($name)",
		async ({ name, unreadable }) => {
			const tree = treeGraph([child(2), child(3)], null);
			const dataDir = join(root, name);
			let attempts = 0;
			let failures = unreadable;
			const released: string[] = [];
			const { seat } = seatsWith(async () => handedOff);
			const result = await run(
				name,
				contract({
					landingStarted: async () => {
						if (failures > 0) {
							failures -= 1;
							throw new Error("gh: HTTP 502 Bad Gateway");
						}
						return attempts > 0;
					},
					openHeldTransitPrs: async () => [ref(31)],
					releaseTransitTransaction: async (_root, prs) => {
						released.push(...prs.map(refKey));
					},
					loadGraph: async () => tree,
					assessItem: async () => merged,
					assessTransit: async () =>
						attempts > 1
							? { kind: "closed" }
							: { kind: "ready_to_land", treePrs: [{ repo: spec.codeRepo, pr: ref(31) }], repos: [spec.codeRepo] },
					landTree: async () => {
						attempts += 1;
						if (attempts > 1) return { kind: "merged", landedPrs: [ref(31)] };
						await enqueuePoolEntry({ dataDir, reference: tree.rootKey, after: [refKey(upstream)] });
						return { kind: "pr_blocked", pr: ref(31), outcome: { kind: "merge_refused", detail: "HEAD moved" } };
					},
				}),
				host(seat),
				tree.root,
			);
			expect(attempts).toBe(2);
			expect(released).toEqual([]);
			expect(result.state.status).toBe("completed");
		},
	);

	test("a prerequisite that an acceptance seat found is named by keys the lead can move and drop", async () => {
		const named: string[] = [];
		const seen: { readonly issue: string; readonly waitsFor: string; readonly decidedByLead: boolean; readonly note: string | null }[][] =
			[];
		let acceptances = 0;
		const { seat } = seatsWith(
			async (req) => {
				const [, issue = "", on = ""] = /`([^`]+)` 等 `([^`]+)`/.exec(await noticesOf(req)) ?? [];
				named.push(issue, on);
				const [waits, waitsFor] = [parseRef(issue), parseRef(on)];
				if (waits === null || waitsFor === null) return handedOff;
				const pair = { issue: waits, waitsFor: [waitsFor] };
				await order(req, { waits: [{ ...pair, note: "capture against the old image" }] });
				seen.push(JSON.parse(await req.seatContext()).order.waits);
				await order(req, { drop: [pair] });
				seen.push(JSON.parse(await req.seatContext()).order.waits);
				return handedOff;
			},
			(role) => {
				if (role !== "acceptance") return handedOff;
				acceptances += 1;
				return acceptances > 1
					? handedOff
					: { kind: "handed_off", handoff: { kind: "wait_upstream", issues: [upstream], reason: "the image is broken" }, sessionId: null };
			},
		);
		const result = await run(
			"seat-wait",
			contract({
				loadGraph: async () => graph,
				assessItem: async () => merged,
				assessTransit: async () =>
					acceptances > 1
						? { kind: "closed" }
						: { kind: "needs_evidence", target: spec.ref, reasons: ["none"], nextActions: [], check: check(false) },
			}),
			host(seat),
		);
		expect(named).toEqual([spec.key, "acme/app#90"]);
		expect(seen[0]).toHaveLength(1);
		expect(seen[0]?.[0]).toMatchObject({
			issue: spec.key,
			waitsFor: "acme/app#90",
			decidedByLead: true,
			note: "capture against the old image",
		});
		expect(seen[1]).toEqual([]);
		expect(result.state.status).toBe("completed");
	});

	test("a prerequisite queued for the whole tree holds every issue, also when one of them already waits for the same one", async () => {
		const tree = treeGraph([child(2, { dependsOn: [upstream] }), child(3)], null);
		await enqueuePoolEntry({ dataDir: join(root, "queued-for-tree"), reference: tree.rootKey, after: [refKey(upstream)] });
		let delivered = false;
		const { seat, roles } = seatsWith(
			async () => handedOff,
			() => {
				delivered = true;
				return handedOff;
			},
		);
		const result = await run(
			"queued-for-tree",
			contract({
				loadGraph: async () => tree,
				assessItem: async () => (delivered ? merged : { kind: "needs_implementation", pr: null, reason: "no PR" }),
			}),
			host(seat),
			tree.root,
		);
		expect(roles).toEqual(["lead"]);
		expect(result.state.status).toBe("waiting_external_deps");
		expect(result.state.items["acme/app#3"]?.stage).toMatchObject({ kind: "waiting_external_deps", waitingOn: ["acme/app#90"] });
	});

	test("prerequisites that an older pool entry collected from single issues do not hold the other issues after the upgrade", async () => {
		const dataDir = join(root, "older-entry");
		const other = ref(91);
		const tree = treeGraph([child(2, { dependsOn: [upstream] }), child(3, { dependsOn: [other] })], null);
		await enqueuePoolEntry({ dataDir, reference: tree.rootKey, after: [refKey(upstream), refKey(other)] });
		const agendaId = agendaIdForRef(tree.root);
		const waits = parked(parked(initAgenda(agendaId, tree, 1), [refKey(upstream)], 2, "acme/app#2"), [refKey(other)], 3, "acme/app#3");
		const { order: _, ...older } = waits;
		await Bun.write(join(agendaDir(dataDir, agendaId), "state.json"), JSON.stringify(older));
		const { seat, roles } = seatsWith(async () => handedOff);
		const result = await run(
			"older-entry",
			contract({
				loadGraph: async () => tree,
				issueState: async (r) => (refKey(r) === refKey(upstream) ? "CLOSED" : "OPEN"),
				assessItem: async () => (roles.includes("deliver") ? merged : { kind: "needs_implementation", pr: null, reason: "no PR" }),
			}),
			host(seat),
			tree.root,
		);
		expect(roles).toContain("deliver");
		expect(result.state.items["acme/app#2"]?.stage.kind).toBe("merged_to_transit");
		expect(result.state.items["acme/app#3"]?.stage).toMatchObject({ kind: "waiting_external_deps", waitingOn: ["acme/app#91"] });
		expect(result.state.order.waits.map(({ issue }) => issue)).toEqual(["acme/app#2", "acme/app#3"]);
	});

	test("a parked tree whose lead keeps failing gives its slot back until the next round is due and keeps the notice", async () => {
		await saveArranged(join(root, "lead-backoff"), standaloneGraph(waiting));
		const { seat, roles } = seatsWith(async () => escalated("gateway down"));
		const result = await pausedIfStuck(
			run("lead-backoff", contract({ loadGraph: async () => standaloneGraph(waiting), assessItem: async () => merged }), host(seat)),
		);
		expect(roles).toEqual(["lead", "lead"]);
		expect(result.state.status).toBe("waiting_external_deps");
		expect(result.state.lead.retryAt).toBeGreaterThan(Date.now());
		expect(result.state.order.notices.map(({ id }) => id)).toEqual(["n1"]);
	});

	test("another tree's wait on an issue of this tree that has closed makes no ring and refuses no order", async () => {
		const tree = treeGraph([child(2, { state: "CLOSED" }), child(3, { dependsOn: [upstream] })], null);
		const dataDir = join(root, "closed-child");
		await enqueuePoolEntry({ dataDir, reference: refKey(upstream) });
		const other = initAgenda(agendaIdForRef(upstream), standaloneGraph(node(90)), 1);
		await saveAgendaState(dataDir, parked(other, ["acme/app#2", "acme/ext#5"], 2));
		const reads: string[] = [];
		let delivered = false;
		const { seat, roles } = seatsWith(
			async (req) => {
				await order(req, { waits: [{ issue: ref(3), waitsFor: [upstream], note: "write it now" }] });
				return handedOff;
			},
			() => {
				delivered = true;
				return handedOff;
			},
		);
		const result = await run(
			"closed-child",
			contract({
				loadGraph: async () => tree,
				issueState: async (r) => {
					reads.push(refKey(r));
					return refKey(r) === "acme/app#2" ? "CLOSED" : "OPEN";
				},
				assessItem: async ({ key }) => {
					if (key === "acme/app#2") return { kind: "closed" };
					return delivered ? { kind: "ready_to_land", pr: prSnap(12) } : { kind: "needs_implementation", pr: null, reason: "no PR" };
				},
			}),
			host(seat),
			tree.root,
		);
		expect(result.kinds).not.toContain("problem_opened");
		expect(roles).toEqual(["lead"]);
		expect(result.state.status).toBe("waiting_external_deps");
		expect(result.state.items["acme/app#3"]?.stage).toMatchObject({
			kind: "waiting_external_deps",
			waitingOn: ["acme/app#90"],
		});
		expect(reads.filter((key) => key === "acme/app#2")).toHaveLength(1);
		expect(reads).not.toContain("acme/ext#5");
	});
});

describe("a root that somebody else holds", () => {
	const holder = { kind: "agent", host: "h", harness: "omp", session: "other-session" } as const;
	const claim: Claim = { root: spec.ref, id: "c".repeat(40), holder, claimedAt: "2026-12-01T00:00:00Z" };
	const heldPort = (current: () => Claim | null, over: Partial<TallyContractPort> = {}): TallyContractPort =>
		contract({
			loadGraph: async () => graph,
			readClaim: async () => current(),
			acquireClaim: async (_root, own) => {
				const now = current();
				return now === null || sameHolder(now.holder, own)
					? { kind: "acquired", claim: { ...claim, holder: own } }
					: { kind: "held", claim: now };
			},
			assessItem: async () => merged,
			assessTransit: async () => ({ kind: "closed" }),
			...over,
		});

	test("is waited for without another lead round once the lead found the holder working, and work starts by itself after the release", async () => {
		let checksAfterDecision: number | null = null;
		let leadRounds = 0;
		const current = (): Claim | null => (checksAfterDecision === null || checksAfterDecision < 5 ? claim : null);
		const result = await run(
			"held-released",
			heldPort(current, {
				readClaim: async () => {
					if (checksAfterDecision !== null) checksAfterDecision += 1;
					return current();
				},
			}),
			host(async (req) => {
				leadRounds += 1;
				const outcome = await decideAll("the holder pushed two minutes ago")(req);
				checksAfterDecision = 0;
				return outcome;
			}),
		);
		expect(result.state.status).toBe("completed");
		expect(leadRounds).toBe(1);
		expect(result.kinds.filter((k) => k === "claim_held")).toHaveLength(1);
		expect(result.kinds).not.toContain("claim_taken_over");
	});

	test("goes to the lead at once, and is taken over when the lead found that the holder ended", async () => {
		let current: Claim | null = claim;
		const taken: string[] = [];
		const seat: Seat = async (req) => {
			expect(req.role).toBe("lead");
			expect((await problemsOf(req))[0]).toMatchObject({ targetKey: "graph:acme/app#7", reason: expect.stringContaining("other-session") });
			const directed = await req.onDirect!({
				target: "graph:acme/app#7",
				instruction: "its process is gone",
				takeOverClaim: true,
			});
			expect(directed.ok).toBe(true);
			return handedOff;
		};
		const result = await run(
			"held-stale",
			heldPort(() => current, {
				takeOverClaim: async (_root, own, expected) => {
					taken.push(expected);
					current = { ...claim, id: "d".repeat(40), holder: own };
					return { kind: "acquired", claim: current };
				},
			}),
			host(seat),
		);
		expect(result.state.status).toBe("completed");
		expect(taken).toEqual([claim.id]);
	});

	test("goes to the lead again when the holder still has it after the wait limit", async () => {
		let current: Claim | null = claim;
		let leadRounds = 0;
		const seat: Seat = async (req) => {
			leadRounds += 1;
			const refused = await req.onDirect!({ target: spec.key, instruction: "x", takeOverClaim: true });
			expect(refused.ok).toBe(false);
			const outcome = await decideAll("the holder pushed two minutes ago")(req);
			if (leadRounds === 2) current = null;
			return outcome;
		};
		const result = await run(
			"held-active",
			heldPort(() => current),
			host(seat),
			spec.ref,
			{ ...policy, queueWaitStallTimeoutSeconds: 0 },
		);
		expect(result.state.status).toBe("completed");
		expect(leadRounds).toBe(2);
		expect(result.kinds).not.toContain("claim_taken_over");
	});
});

describe("lead rounds", () => {
	const problem = (state: AgendaState): AgendaState =>
		applyResult(state, { kind: "action_blocked", targetKey: spec.key, reason: "stuck" }, 1);
	const endRound = (state: AgendaState, at: number): AgendaState => {
		const [effect] = planEffects(state, graph, policy, new Map());
		if (effect?.kind !== "launch_seat" || effect.role !== "lead") throw new Error("no lead planned");
		return applyResult(state, { kind: "launch_failed", targetKey: leadTarget, role: "lead", mark: effect.mark, error: "gateway down" }, at);
	};

	test("rounds on an unchanged problem back off up to 30 minutes and never stop, and a new head starts over", () => {
		let state = problem(initAgenda("a", graph, 0));
		const delays: (number | null)[] = [];
		for (let round = 0; round < 8; round += 1) {
			state = endRound(state, 1_000);
			delays.push(state.lead.retryAt === null ? null : state.lead.retryAt - 1_000);
			expect(planEffects(state, graph, policy, new Map())).toHaveLength(state.lead.retryAt === null ? 1 : 0);
			state = { ...state, lead: { ...state.lead, retryAt: null } };
		}
		expect(delays).toEqual([null, 60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000]);

		const moved = { ...state, items: { ...state.items, [spec.key]: { ...state.items[spec.key]!, prHead: "f".repeat(40) } } };
		expect(endRound(moved, 2_000).lead).toMatchObject({ rounds: 1, retryAt: null });
	});

	test("the lead has its own seat and does not take one from the issues", () => {
		const a = node(7);
		const b = node(8);
		const two = { ...graph, nodes: [a, b] };
		let state = problem(initAgenda("a", two, 0));
		state = {
			...state,
			items: { ...state.items, [b.key]: { ...state.items[b.key]!, stage: { kind: "implementing", prKey: null, reason: "x" } } },
		};
		const roles = planEffects(state, two, { ...policy, maxConcurrentSeats: 1 }, new Map()).map((e) =>
			e.kind === "launch_seat" ? e.role : e.kind,
		);
		expect(roles).toEqual(["lead", "deliver"]);
		const busy = planEffects(state, two, { ...policy, maxConcurrentSeats: 1 }, new Map([[leadTarget, "launch_seat" as const]]));
		expect(busy.map((e) => e.targetKey)).toEqual([refKey(b.ref)]);
	});

	test("a decision clears the exhausted limits of its target only", () => {
		let state = problem(initAgenda("a", graph, 0));
		state = {
			...state,
			items: { ...state.items, [spec.key]: { ...state.items[spec.key]!, reviewCycles: 4, runs: { mark: "m", count: 3 } } },
			transit: { ...state.transit, ciFixCycles: 2 },
		};
		const directed = applyDirection(state, { targetKey: spec.key, instruction: "go" }, 5);
		expect(directed.items[spec.key]).toMatchObject({ stage: { kind: "pending_deps" }, reviewCycles: 0, runs: null, guidance: "go" });
		expect(directed.transit.ciFixCycles).toBe(2);
	});
});
