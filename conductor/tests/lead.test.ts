import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Claim, type IssueData, type Ref, refKey, sameHolder, type TallyGraph } from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY } from "../src/domain/dsl.ts";
import { applyDirection, applyResult, initAgenda, planEffects } from "../src/domain/machine.ts";
import type { ActiveSeat, AgendaState, ConductorPolicy } from "../src/domain/types.ts";
import type { FolderReport } from "../src/ports/kept-seats.ts";
import type { SeatHost, SeatLaunchRequest, SeatOutcome } from "../src/ports/seat-host.ts";
import type { TallyContractPort } from "../src/ports/tally-contract.ts";
import { runAgendaDaemon } from "../src/runtime/daemon.ts";
import { enqueuePoolEntry, loadPoolState } from "../src/runtime/pool.ts";
import type { AgendaEvent } from "../src/runtime/store.ts";
import { child, contract, issueData, node, prSnap, ref, standaloneGraph, treeGraph } from "./fixtures.ts";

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
			const directed = await req.onDirect!({ target: targetKey, instruction, waitFor: [], takeOverClaim: false });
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

describe("waiting for other trees", () => {
	const waiting = node(7, { dependsOn: [ref(90)] });
	const other = (r: Ref): IssueData => issueData(r);
	const port = (): TallyContractPort =>
		contract({ loadGraph: async () => standaloneGraph(waiting), assessItem: async () => merged, getIssue: async (r) => other(r) });

	test("an issue nobody works on is a problem; a wait the lead decides on parks the agenda in the pool", async () => {
		const seat: Seat = async (req) => {
			const [problem] = await problemsOf(req);
			expect(problem).toMatchObject({ targetKey: spec.key, reason: expect.stringContaining("acme/app#90") });
			const directed = await req.onDirect!({
				target: spec.key,
				instruction: "another team lands #90 today",
				waitFor: [ref(90)],
				takeOverClaim: false,
			});
			expect(directed.ok).toBe(true);
			return handedOff;
		};
		const result = await run("stranded", port(), host(seat));
		expect(result.state.status).toBe("waiting_external_deps");
		expect(result.state.lead.acceptedWaits).toEqual(["acme/app#90"]);
		const pool = await loadPoolState(result.dataDir);
		expect(pool.ok && pool.value.entries.map(({ rootKey, after }) => ({ rootKey, after }))).toEqual([
			{ rootKey: spec.key, after: ["acme/app#90"] },
		]);
	});

	test("two trees that wait for each other reach the lead, which cannot answer with the same wait", async () => {
		await enqueuePoolEntry({ dataDir: join(root, "cycle"), reference: "acme/app#90", after: [spec.key] });
		let refused = "";
		let broken = false;
		const seat: Seat = async (req) => {
			expect((await problemsOf(req))[0]?.reason).toContain("acme/app#7 -> acme/app#90");
			const again = await req.onDirect!({ target: spec.key, instruction: "wait", waitFor: [ref(90)], takeOverClaim: false });
			refused = again.ok ? "" : again.error;
			broken = true;
			return decideAll("verify against the other tree's branch")(req);
		};
		const result = await run(
			"cycle",
			contract({
				loadGraph: async () => standaloneGraph(broken ? node(7) : waiting),
				assessItem: async () => merged,
				assessTransit: async () => ({ kind: "closed" }),
			}),
			host(seat),
		);
		expect(refused).toContain("Circular upstream dependency");
		expect(result.state.status).toBe("completed");
	});

	test("a prerequisite that closed while the tree was busy does not cost a lead round", async () => {
		let reads = 0;
		const result = await run(
			"closed-meanwhile",
			contract({
				loadGraph: async () => standaloneGraph(waiting),
				issueState: async () => {
					reads += 1;
					return reads === 1 ? "OPEN" : "CLOSED";
				},
				assessItem: async () => merged,
				assessTransit: async () => ({ kind: "closed" }),
			}),
			host(async () => {
				throw new Error("no seat is needed");
			}),
		);
		expect(result.state.status).toBe("completed");
	});

	test("waiting on a child issue whose root is in the pool parks in waiting_external_deps without problem_opened or lead, and resumes once closed", async () => {
		const extChild: Ref = { repo: { owner: "acme", name: "other" }, number: 79 };
		const extRoot: Ref = { repo: { owner: "acme", name: "upstream" }, number: 74 };
		const childItem = child(120, { dependsOn: [extChild] });
		const tree = treeGraph([childItem], null);
		await enqueuePoolEntry({ dataDir: join(root, "pooled-child-wait"), reference: refKey(extRoot) });

		let childClosed = false;
		let leadCalls = 0;
		const port = contract({
			loadGraph: async () => tree,
			issueState: async (r) => (refKey(r) === refKey(extChild) && childClosed ? "CLOSED" : "OPEN"),
			getIssue: async (r) => {
				if (refKey(r) === refKey(extChild)) {
					return issueData(r, { state: childClosed ? "CLOSED" : "OPEN", parent: extRoot });
				}
				if (refKey(r) === refKey(extRoot)) {
					return issueData(r, { state: "OPEN", parent: null });
				}
				return issueData(r);
			},
			assessItem: async () => merged,
			assessTransit: async () => ({ kind: "closed" }),
		});
		const seatHost = host(async (req) => {
			if (req.role === "lead") leadCalls += 1;
			throw new Error(`unexpected seat ${req.role}`);
		});

		const parked = await run("pooled-child-wait", port, seatHost, tree.root);
		expect(parked.state.status).toBe("waiting_external_deps");
		expect(parked.state.waitingOn).toEqual([refKey(extChild)]);
		expect(parked.kinds).not.toContain("problem_opened");
		expect(leadCalls).toBe(0);

		childClosed = true;
		const resumed = await run("pooled-child-wait", port, seatHost, tree.root);
		expect(resumed.state.status).toBe("completed");
		expect(leadCalls).toBe(0);
	});

	test("lead direction for an unpooled child issue covers the raw child across graph reloads and daemon restarts without reopening on child or transit", async () => {
		const extChild: Ref = { repo: { owner: "acme", name: "other" }, number: 79 };
		const extRoot: Ref = { repo: { owner: "acme", name: "upstream" }, number: 74 };
		const childItem = child(120, { dependsOn: [extChild] });
		const tree = treeGraph([childItem], null);

		let closed = false;
		let leadRounds = 0;
		const port = contract({
			loadGraph: async () => tree,
			issueState: async () => (closed ? "CLOSED" : "OPEN"),
			getIssue: async (r) => {
				if (refKey(r) === refKey(extChild)) {
					return issueData(r, { state: closed ? "CLOSED" : "OPEN", parent: extRoot });
				}
				if (refKey(r) === refKey(extRoot)) {
					return issueData(r, { state: closed ? "CLOSED" : "OPEN", parent: null, labels: [] });
				}
				return issueData(r);
			},
			assessItem: async () => merged,
			assessTransit: async () => ({ kind: "closed" }),
		});
		const seatHost = host(async (req) => {
			if (req.role !== "lead") throw new Error(`unexpected seat ${req.role}`);
			leadRounds += 1;
			const problems = await problemsOf(req);
			expect(problems).toEqual([
				{
					targetKey: childItem.key,
					reason: `等待外部 issue ${refKey(extChild)} 关闭，但调度池中没有任务在处理它`,
				},
			]);
			const directed = await req.onDirect!({
				target: childItem.key,
				instruction: "wait for upstream tree",
				waitFor: [extChild],
				takeOverClaim: false,
			});
			expect(directed.ok).toBe(true);
			return handedOff;
		});

		const first = await run("unpooled-child-lead", port, seatHost, tree.root);
		expect(first.state.status).toBe("waiting_external_deps");
		expect(first.state.waitingOn).toEqual([refKey(extRoot)]);
		expect(first.state.lead.acceptedWaits).toEqual([refKey(extRoot), refKey(extChild)]);
		expect(first.events.filter((e) => e.kind === "problem_opened")).toHaveLength(1);
		expect(leadRounds).toBe(1);

		const second = await run("unpooled-child-lead", port, seatHost, tree.root);
		expect(second.state.status).toBe("waiting_external_deps");
		expect(second.state.waitingOn).toEqual([refKey(extRoot)]);
		expect(second.kinds).not.toContain("problem_opened");
		expect(leadRounds).toBe(1);

		closed = true;
		const third = await run("unpooled-child-lead", port, seatHost, tree.root);
		expect(third.state.status).toBe("completed");
		expect(leadRounds).toBe(1);
	});

	test("lead direction passing root directly also covers the child issue in body across reloads", async () => {
		const extChild: Ref = { repo: { owner: "acme", name: "other" }, number: 79 };
		const extRoot: Ref = { repo: { owner: "acme", name: "upstream" }, number: 74 };
		const childItem = child(120, { dependsOn: [extChild] });
		const tree = treeGraph([childItem], null);

		let closed = false;
		let leadRounds = 0;
		const port = contract({
			loadGraph: async () => tree,
			issueState: async () => (closed ? "CLOSED" : "OPEN"),
			getIssue: async (r) => {
				if (refKey(r) === refKey(extChild)) {
					return issueData(r, { state: closed ? "CLOSED" : "OPEN", parent: extRoot });
				}
				if (refKey(r) === refKey(extRoot)) {
					return issueData(r, { state: closed ? "CLOSED" : "OPEN", parent: null, labels: [] });
				}
				return issueData(r);
			},
			assessItem: async () => merged,
			assessTransit: async () => ({ kind: "closed" }),
		});
		const seatHost = host(async (req) => {
			if (req.role !== "lead") throw new Error(`unexpected seat ${req.role}`);
			leadRounds += 1;
			const directed = await req.onDirect!({
				target: childItem.key,
				instruction: "wait for upstream root",
				waitFor: [extRoot],
				takeOverClaim: false,
			});
			expect(directed.ok).toBe(true);
			return handedOff;
		});

		const first = await run("unpooled-child-lead-root", port, seatHost, tree.root);
		expect(first.state.status).toBe("waiting_external_deps");
		expect(first.state.waitingOn).toEqual([refKey(extRoot)]);
		expect(first.events.filter((e) => e.kind === "problem_opened")).toHaveLength(1);
		expect(leadRounds).toBe(1);

		const second = await run("unpooled-child-lead-root", port, seatHost, tree.root);
		expect(second.state.status).toBe("waiting_external_deps");
		expect(second.state.waitingOn).toEqual([refKey(extRoot)]);
		expect(second.kinds).not.toContain("problem_opened");
		expect(leadRounds).toBe(1);

		closed = true;
		const third = await run("unpooled-child-lead-root", port, seatHost, tree.root);
		expect(third.state.status).toBe("completed");
	});

	test("waiting on a child issue whose root forms a pool dependency cycle still reports a cycle", async () => {
		const extChild: Ref = { repo: { owner: "acme", name: "other" }, number: 79 };
		const extRoot: Ref = { repo: { owner: "acme", name: "upstream" }, number: 74 };
		const childItem = child(120, { dependsOn: [extChild] });
		const tree = treeGraph([childItem], null);
		await enqueuePoolEntry({ dataDir: join(root, "child-cycle"), reference: refKey(extRoot), after: [tree.rootKey] });

		let broken = false;
		const seatHost = host(async (req) => {
			const [problem] = await problemsOf(req);
			expect(problem?.targetKey).toBe(childItem.key);
			expect(problem?.reason).toContain("依赖成环");
			expect(problem?.reason).toContain(`${tree.rootKey} -> ${refKey(extRoot)} -> ${tree.rootKey}`);
			broken = true;
			return decideAll("drop cyclic dependency")(req);
		});
		const result = await run(
			"child-cycle",
			contract({
				loadGraph: async () => (broken ? treeGraph([child(120)], null) : tree),
				getIssue: async (r) => {
					if (refKey(r) === refKey(extChild)) return issueData(r, { state: "OPEN", parent: extRoot });
					if (refKey(r) === refKey(extRoot)) return issueData(r, { state: "OPEN", parent: null });
					return issueData(r);
				},
				assessItem: async () => merged,
				assessTransit: async () => ({ kind: "closed" }),
			}),
			seatHost,
			tree.root,
		);
		expect(result.state.status).toBe("completed");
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
				waitFor: [],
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
			const refused = await req.onDirect!({ target: spec.key, instruction: "x", waitFor: [], takeOverClaim: true });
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
		const directed = applyDirection(state, { targetKey: spec.key, instruction: "go", waitingOn: null }, 5);
		expect(directed.items[spec.key]).toMatchObject({ stage: { kind: "pending_deps" }, reviewCycles: 0, runs: null, guidance: "go" });
		expect(directed.transit.ciFixCycles).toBe(2);
	});
});
