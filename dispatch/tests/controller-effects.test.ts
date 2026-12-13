import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { YAML } from "bun";
import { belongsTo, createAgenda } from "../src/domain/engine.ts";
import { bodyHash, sameRepo } from "../src/domain/identity.ts";
import type { Agenda, Caller, Facts, IssueRef, PortError, PrSnapshot, Repo, Result } from "../src/domain/model.ts";
import { parseWorkflow } from "../src/domain/workflow.ts";
import type { GitHubPort, HostPort } from "../src/ports/contracts.ts";
import { createAgendaFiles } from "../src/ports/state.ts";
import { DispatchController } from "../src/runtime/controller.ts";
import { coordinatorBriefing } from "../src/runtime/coordinator.ts";
import { ProcessTable } from "./process-fixture.ts";

const parsedWorkflow = parseWorkflow(YAML.parse(await Bun.file(new URL("../src/default-workflow.yml", import.meta.url)).text()));
if (!parsedWorkflow.ok) throw new Error(parsedWorkflow.error.reason);
const defaultWorkflow = parsedWorkflow.value;
const workflow = async () => ({ ok: true as const, value: defaultWorkflow });

const repository = { owner: "test", name: "dispatch" };
const issue = { repo: repository, number: 1 };
const head = "1".repeat(40),
	base = "2".repeat(40);
const facts: Facts = {
	viewer: "test",
	issues: [
		{
			ref: issue,
			body: "Deliver the ticket.",
			bodyHash: bodyHash("Deliver the ticket."),
			updatedAt: 1,
			state: "open",
			lastClose: null,
			lastReopen: null,
			children: [],
			meerkat: null,
		},
	],
	prs: [],
	links: [],
	repos: [
		{
			repo: repository,
			defaultBranch: "main",
			defaultHead: base,
			bases: [
				{ name: "main", state: { kind: "present", head: base, isDefault: true, rules: { required: [], strict: false, constraints: [] } } },
			],
		},
	],
	branches: [{ repo: repository, name: "feature", state: { kind: "present", head } }],
	maintenance: [],
	commits: [],
	checkAttempts: [],
	createdIssues: [],
};
function unexpected(): never {
	throw new Error("Unexpected port call");
}
const host: HostPort = {
	agents: async () => ({ ok: true, value: null }),
	bind: unexpected,
	launch: unexpected,
	active: () => false,
	seated: () => false,
	finish: async () => ({ ok: true, value: null }),
	dispose: async () => {},
};
function success<T>(value: T): Result<T, PortError> {
	return { ok: true, value };
}

for (const operation of ["publishPr", "merge"] as const)
	test(`an unknown ${operation} stays uncertain and is not resent on refresh or resume`, async () => {
		const root = await mkdtemp(join(tmpdir(), "dispatch-effect-"));
		const files = createAgendaFiles(root),
			source = structuredClone(facts);
		const prRef = { repo: repository, number: 2 };
		if (operation === "merge")
			source.prs.push({
				ref: prRef,
				headRepo: repository,
				headBranch: "feature",
				head,
				target: { repo: repository, base: "main" },
				title: "Deliver one",
				body: "Closes test/dispatch#1",
				bodyHash: bodyHash("Closes test/dispatch#1"),
				updatedAt: 1,
				state: { kind: "open" },
				closes: [issue],
				mergeable: "yes",
				checks: { kind: "passing", required: [] },
			});
		let calls = 0;
		let controller: DispatchController;
		async function unknownWrite(): Promise<Result<never, PortError>> {
			calls++;
			return { ok: false, error: { kind: "uncertainOutcome", message: "Connection ended without an outcome" } };
		}
		const github: GitHubPort = {
			facts: async () => success(structuredClone(source)),
			openPrsByHead: async () => success([]),
			contains: unexpected,
			branchHead: unexpected,
			issue: unexpected,
			pr: unexpected,
			issuesCreatedSince: unexpected,
			checkAttempt: unexpected,
			createIssue: unexpected,
			addSubIssue: unexpected,
			editIssueBody: unexpected,
			setIssueOpen: unexpected,
			editPr: unexpected,
			rerunCheck: unexpected,
			comment: unexpected,
			setProjectField: unexpected,
			createPr: operation === "publishPr" ? unknownWrite : unexpected,
			mergePr: operation === "merge" ? unknownWrite : unexpected,
		};
		const errors: unknown[] = [];
		const processes = new ProcessTable();
		controller = new DispatchController({
			issue,
			files,
			github,
			host,
			process: processes.spawn(101, "Sat Nov 7 06:00:00 2026"),
			cwd: root,
			workflow,
			intervalSeconds: 3600,
			meerkat: null,
			onChange: () => {},
			onError: (error) => errors.push(error),
		});
		const main: Caller = { kind: "main", agentId: "Main", sessionId: "first-main", sessionFile: null };
		controller.setMain(main);
		try {
			const convened = await controller.execute(main, {
				op: "convene",
				parent: null,
				tickets: [
					{ id: "one", issue, target: { repo: repository, base: "main" }, dependsOn: [], adoptPr: operation === "merge" ? prRef : null },
				],
			});
			expect(convened.ok).toBe(true);
			const owner: Caller = {
				kind: "seat",
				agentId: "Owner",
				sessionId: "first-owner",
				sessionFile: join(root, "owner.jsonl"),
				ticketId: "one",
				revision: 1,
				role: "owner",
			};
			if (operation === "publishPr")
				expect(
					(
						await controller.execute(owner, {
							op: "submit",
							ticketId: "one",
							revision: 1,
							branch: "feature",
							head,
							title: "Deliver one",
							body: "Closes test/dispatch#1",
						})
					).ok,
				).toBe(true);
			else
				for (const role of ["review", "accept"] as const) {
					const revision = controller.snapshot()!.tickets[0]!.revision;
					const gate: Caller = {
						kind: "seat",
						agentId: role,
						sessionId: role,
						sessionFile: join(root, `${role}.jsonl`),
						ticketId: "one",
						revision,
						role,
					};
					expect(
						(
							await controller.execute(gate, {
								op: "verdict",
								ticketId: "one",
								revision,
								role,
								ok: true,
								note: "Verified the exact contract and head.",
							})
						).ok,
					).toBe(true);
				}
			if (operation === "merge") {
				source.prs[0]!.mergeable = "unknown";
				await controller.run();
				expect(calls).toBe(0);
				expect(controller.snapshot()?.effects[0]?.state.kind).toBe("ready");
				expect(controller.snapshot()?.tickets[0]?.state).toBe("Merging");
				source.prs[0]!.mergeable = "yes";
			}
			await controller.run();
			await controller.run();
			const failed = controller.snapshot();
			if (!failed) throw new Error("Missing agenda");
			expect(calls).toBe(1);
			expect(failed.effects[0]?.state.kind).toBe("uncertain");
			expect(failed.tickets[0]?.state).toBe("Escalated");
			if (operation === "publishPr") expect(failed.tickets[0]?.sessions.owner).toBe(owner.sessionFile);
			await controller.shutdown();
			controller = new DispatchController({
				issue,
				files,
				github,
				host,
				process: processes.spawn(102, "Sat Nov 7 06:05:00 2026"),
				cwd: root,
				workflow: async () => {
					throw new Error("Resume must use the frozen workflow");
				},
				intervalSeconds: 3600,
				meerkat: null,
				onChange: () => {},
				onError: (error) => errors.push(error),
			});
			const successor: Caller = { kind: "main", agentId: "Main", sessionId: "second-main", sessionFile: null };
			controller.setMain(successor);
			expect((await controller.execute(successor, { op: "resume", agenda: failed.id })).ok).toBe(true);
			await controller.run();
			await controller.run();
			expect(calls).toBe(1);
			expect(controller.snapshot()?.effects[0]?.state.kind).toBe("uncertain");
			if (operation === "publishPr") expect(controller.snapshot()?.tickets[0]?.sessions.owner).toBe(owner.sessionFile);
			expect(errors).toEqual([]);
		} finally {
			await controller.shutdown();
			await rm(root, { recursive: true, force: true });
		}
	});

test("Main can adopt a source-confirmed external merge below the target head in one resolution", async () => {
	const root = await mkdtemp(join(tmpdir(), "dispatch-adopt-"));
	const source = structuredClone(facts),
		merge = "3".repeat(40),
		prRef = { repo: repository, number: 7 };
	source.issues[0]!.state = "closed";
	source.issues[0]!.lastClose = { id: "closed", at: 3 };
	source.prs.push({
		ref: prRef,
		headRepo: repository,
		headBranch: "feature",
		head,
		target: { repo: repository, base: "main" },
		title: "Externally merged",
		body: "Closes test/dispatch#1",
		bodyHash: bodyHash("Closes test/dispatch#1"),
		updatedAt: 3,
		state: { kind: "merged", sha: merge, at: 3 },
		closes: [issue],
		mergeable: "unknown",
		checks: { kind: "passing", required: [] },
	});
	const comparisons: string[] = [];
	const github: GitHubPort = {
		facts: async (scope) =>
			success({ ...structuredClone(source), prs: source.prs.filter((pr) => scope.prs.some((wanted) => wanted.number === pr.ref.number)) }),
		contains: async (_repo, ancestor, descendant) => {
			comparisons.push(`${ancestor}:${descendant}`);
			return success("contains");
		},
		openPrsByHead: async () => success([]),
		branchHead: unexpected,
		issue: unexpected,
		pr: unexpected,
		issuesCreatedSince: unexpected,
		checkAttempt: unexpected,
		createIssue: unexpected,
		addSubIssue: unexpected,
		editIssueBody: unexpected,
		setIssueOpen: unexpected,
		editPr: unexpected,
		rerunCheck: unexpected,
		createPr: unexpected,
		mergePr: unexpected,
		comment: unexpected,
		setProjectField: unexpected,
	};
	const controller = new DispatchController({
		issue,
		files: createAgendaFiles(root),
		github,
		host,
		process: new ProcessTable().spawn(101, "Sat Nov 7 06:00:00 2026"),
		cwd: root,
		workflow,
		intervalSeconds: 3600,
		meerkat: null,
		onChange: () => {},
		onError: unexpected,
	});
	const main: Caller = { kind: "main", agentId: "Main", sessionId: "external-main", sessionFile: null };
	controller.setMain(main);
	try {
		expect(
			(
				await controller.execute(main, {
					op: "convene",
					parent: null,
					tickets: [{ id: "one", issue, target: { repo: repository, base: "main" }, dependsOn: [], adoptPr: null }],
				})
			).ok,
		).toBe(true);
		const adopted = await controller.execute(main, {
			op: "resolve",
			kind: "normative",
			ticketId: "one",
			revision: controller.snapshot()!.tickets[0]!.revision,
			ruling: "The author merged this change externally; verify the contained merge.",
			to: "Verifying",
			adoptPr: prRef,
		});
		expect(adopted).toMatchObject({ ok: true });
		expect(comparisons).toContain(`${merge}:${base}`);
		expect(controller.snapshot()?.tickets[0]).toMatchObject({ state: "Verifying", terminal: { kind: "merged", mergeSha: merge } });
	} finally {
		await controller.shutdown();
		await rm(root, { recursive: true, force: true });
	}
});

test("convene checks every configured agent and refuses the agenda when one cannot host a seat", async () => {
	const root = await mkdtemp(join(tmpdir(), "dispatch-agents-"));
	const custom = structuredClone(defaultWorkflow);
	custom.ticket.states.Coding = {
		...custom.ticket.states.Coding!,
		kind: "work",
		role: "owner",
		guard: null,
		on: { submitted: { branches: [], otherwise: "Publishing" }, escalated: { branches: [], otherwise: "escalate" } },
		agent: "builder",
		brief: "Deliver.",
	};
	custom.ticket.states.Reviewing = {
		kind: "judge",
		subject: "pullRequest",
		guard: null,
		observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "AwaitingChecks" },
		on: {
			passed: { branches: [], otherwise: "Merging" },
			rejected: { branches: [], otherwise: "Coding" },
			escalated: { branches: [], otherwise: "escalate" },
		},
		judges: [
			{ role: "quality", agent: "checker", brief: "Check." },
			{ role: "security", agent: "missing-agent", brief: "Audit." },
		],
	};
	const verifying = custom.ticket.states.Verifying!,
		contract = custom.ticket.states.ContractVerifying!,
		parent = custom.parent.states.Reviewing!;
	if (verifying.kind !== "judge" || contract.kind !== "judge" || parent.kind !== "judge") throw new Error("Expected judge states");
	verifying.judges = [{ role: "deploy", agent: "deployer", brief: "Verify." }];
	contract.judges = [{ role: "narrow", agent: "verifier", brief: "Verify the narrow contract." }];
	parent.judges = [{ role: "release", agent: "parent-agent", brief: "Release." }];
	const checked: string[][] = [];
	const refusing: HostPort = {
		...host,
		agents: async (_cwd, names) => {
			checked.push([...names]);
			return { ok: false, error: { kind: "precondition", message: "Configured seat agent is unavailable: missing-agent" } };
		},
	};
	const github: GitHubPort = {
		facts: unexpected,
		contains: unexpected,
		openPrsByHead: unexpected,
		branchHead: unexpected,
		issue: unexpected,
		pr: unexpected,
		issuesCreatedSince: unexpected,
		checkAttempt: unexpected,
		createIssue: unexpected,
		addSubIssue: unexpected,
		editIssueBody: unexpected,
		setIssueOpen: unexpected,
		editPr: unexpected,
		rerunCheck: unexpected,
		createPr: unexpected,
		mergePr: unexpected,
		comment: unexpected,
		setProjectField: unexpected,
	};
	const files = createAgendaFiles(root);
	const controller = new DispatchController({
		issue,
		files,
		github,
		host: refusing,
		process: new ProcessTable().spawn(101, "Sat Nov 7 06:00:00 2026"),
		cwd: root,
		workflow: async () => ({ ok: true, value: custom }),
		intervalSeconds: 3600,
		meerkat: null,
		onChange: () => {},
		onError: unexpected,
	});
	const main: Caller = { kind: "main", agentId: "Main", sessionId: "agents-main", sessionFile: null };
	controller.setMain(main);
	try {
		const convened = await controller.execute(main, {
			op: "convene",
			parent: null,
			tickets: [{ id: "one", issue, target: { repo: repository, base: "main" }, dependsOn: [], adoptPr: null }],
		});
		expect(convened).toMatchObject({ ok: false, error: { kind: "host", error: { kind: "precondition" } } });
		expect(new Set(checked.flat())).toEqual(new Set(["builder", "checker", "missing-agent", "verifier", "deployer", "parent-agent"]));
		expect(controller.snapshot()).toBeNull();
		expect(await files.list()).toEqual({ ok: true, value: [] });
	} finally {
		await controller.shutdown();
		await rm(root, { recursive: true, force: true });
	}
});

const quietGithub: GitHubPort = {
	facts: async () => success(structuredClone(facts)),
	openPrsByHead: async () => success([]),
	contains: unexpected,
	branchHead: unexpected,
	issue: unexpected,
	pr: unexpected,
	issuesCreatedSince: unexpected,
	checkAttempt: unexpected,
	createIssue: unexpected,
	addSubIssue: unexpected,
	editIssueBody: unexpected,
	setIssueOpen: unexpected,
	editPr: unexpected,
	rerunCheck: unexpected,
	createPr: unexpected,
	mergePr: unexpected,
	comment: unexpected,
	setProjectField: unexpected,
};
const ORIGINAL_START = "Sat Nov 7 06:00:00 2026",
	SUCCESSOR_START = "Sat Nov 7 06:05:00 2026";
type Coordinator = { controller: DispatchController; main: Extract<Caller, { kind: "main" }> };
function coordinator(root: string, processes: ProcessTable, pid: number, startedAt: string, launch: IssueRef = issue): Coordinator {
	const controller = new DispatchController({
		issue: launch,
		files: createAgendaFiles(root),
		github: quietGithub,
		host,
		process: processes.spawn(pid, startedAt),
		cwd: root,
		workflow,
		intervalSeconds: 3600,
		meerkat: null,
		onChange: () => {},
		onError: unexpected,
	});
	const main = { kind: "main" as const, agentId: "Main", sessionId: `main-${pid}`, sessionFile: null };
	controller.setMain(main);
	return { controller, main };
}
async function convened(root: string, processes: ProcessTable): Promise<{ controller: DispatchController; id: string }> {
	const { controller, main } = coordinator(root, processes, 201, ORIGINAL_START);
	const result = await controller.execute(main, {
		op: "convene",
		parent: null,
		tickets: [{ id: "one", issue, target: { repo: repository, base: "main" }, dependsOn: [], adoptPr: null }],
	});
	if (!result.ok) throw new Error(JSON.stringify(result.error));
	const id = controller.snapshot()!.id;
	expect(await createAgendaFiles(root).load(id)).toMatchObject({
		ok: true,
		value: { run: { kind: "attached", pid: 201, startedAt: ORIGINAL_START } },
	});
	return { controller, id };
}

test("resume takes over an agenda whose coordinator process was killed", async () => {
	const root = await mkdtemp(join(tmpdir(), "dispatch-resume-killed-"));
	const processes = new ProcessTable();
	const { id } = await convened(root, processes);
	processes.kill(201);
	const successor = coordinator(root, processes, 202, SUCCESSOR_START);
	try {
		expect((await successor.controller.execute(successor.main, { op: "resume", agenda: id })).ok).toBe(true);
		expect(await createAgendaFiles(root).load(id)).toMatchObject({
			ok: true,
			value: { run: { kind: "attached", pid: 202, startedAt: SUCCESSOR_START, mainSessionId: "main-202" } },
		});
	} finally {
		await successor.controller.shutdown();
		await rm(root, { recursive: true, force: true });
	}
});

test("resume refuses with agenda_attached while the coordinator process still runs, and the run stays with it", async () => {
	const root = await mkdtemp(join(tmpdir(), "dispatch-resume-live-"));
	const processes = new ProcessTable();
	const original = await convened(root, processes);
	const rival = coordinator(root, processes, 203, SUCCESSOR_START);
	try {
		const refused = await rival.controller.execute(rival.main, { op: "resume", agenda: original.id });
		expect(refused).toMatchObject({ ok: false, error: { kind: "domain", error: { kind: "agenda_attached" } } });
		if (refused.ok || refused.error.kind !== "domain") throw new Error("Expected a domain refusal");
		expect(refused.error.error.message).toContain("pid 201");
		expect(refused.error.error.message).toContain(ORIGINAL_START);
		expect(rival.controller.snapshot()).toBeNull();
		expect(await createAgendaFiles(root).load(original.id)).toMatchObject({
			ok: true,
			value: { run: { kind: "attached", pid: 201, startedAt: ORIGINAL_START } },
		});
		expect(
			(await original.controller.execute({ kind: "main", agentId: "Main", sessionId: "main-201", sessionFile: null }, { op: "status" })).ok,
		).toBe(true);
	} finally {
		await rival.controller.shutdown();
		await original.controller.shutdown();
		await rm(root, { recursive: true, force: true });
	}
});

test("resume takes over when the recorded pid now belongs to a process with another start time", async () => {
	const root = await mkdtemp(join(tmpdir(), "dispatch-resume-reused-"));
	const processes = new ProcessTable();
	const { id } = await convened(root, processes);
	processes.kill(201);
	processes.spawn(201, "Sat Nov 7 07:00:00 2026");
	const successor = coordinator(root, processes, 204, SUCCESSOR_START);
	try {
		expect((await successor.controller.execute(successor.main, { op: "resume", agenda: id })).ok).toBe(true);
		expect(await createAgendaFiles(root).load(id)).toMatchObject({ ok: true, value: { run: { kind: "attached", pid: 204 } } });
	} finally {
		await successor.controller.shutdown();
		await rm(root, { recursive: true, force: true });
	}
});

test("a coordinator that shuts down detaches its agenda, and resume then needs no process lookup of it", async () => {
	const root = await mkdtemp(join(tmpdir(), "dispatch-resume-detached-"));
	const processes = new ProcessTable();
	const original = await convened(root, processes);
	await original.controller.shutdown();
	expect(await createAgendaFiles(root).load(original.id)).toMatchObject({ ok: true, value: { run: { kind: "detached" } } });
	const successor = coordinator(root, processes, 205, SUCCESSOR_START);
	try {
		expect((await successor.controller.execute(successor.main, { op: "resume", agenda: original.id })).ok).toBe(true);
		expect(await createAgendaFiles(root).load(original.id)).toMatchObject({ ok: true, value: { run: { kind: "attached", pid: 205 } } });
	} finally {
		await successor.controller.shutdown();
		await rm(root, { recursive: true, force: true });
	}
});

const otherIssue = { repo: repository, number: 2 };
const otherFacts: Facts = {
	...structuredClone(facts),
	issues: [
		...structuredClone(facts).issues,
		{
			ref: otherIssue,
			body: "Another delivery.",
			bodyHash: bodyHash("Another delivery."),
			updatedAt: 1,
			state: "open",
			lastClose: null,
			lastReopen: null,
			children: [],
			meerkat: null,
		},
	],
};
function foreignAgenda(): Agenda {
	const created = createAgenda(
		{
			op: "convene",
			parent: null,
			tickets: [{ id: "C16-chaos", issue: otherIssue, target: { repo: repository, base: "main" }, dependsOn: [], adoptPr: null }],
		},
		defaultWorkflow,
		otherFacts,
		1,
		"9c825bdb-049d-4098-8836-0559bfd96760",
	);
	if (!created.ok) throw new Error(created.error.message);
	const agenda = created.value;
	agenda.tickets[0]!.state = "Escalated";
	agenda.run = {
		kind: "attached",
		id: "gone",
		mainAgentId: "Main",
		mainSessionId: "gone-main",
		pid: 9,
		startedAt: "Sat Nov 7 04:48:00 2026",
	};
	return agenda;
}

test("an agenda belongs to an issue that is its parent or the issue of any of its tickets", () => {
	const agenda = foreignAgenda();
	expect(belongsTo(agenda, otherIssue)).toBe(true);
	expect(belongsTo(agenda, { repo: { owner: "TEST", name: "Dispatch" }, number: 2 })).toBe(true);
	expect(belongsTo(agenda, issue)).toBe(false);
	agenda.parent = issue;
	expect(belongsTo(agenda, issue)).toBe(true);
	expect(belongsTo(agenda, { repo: repository, number: 3 })).toBe(false);
});

test("a coordinator lists, resumes and is blocked only by the active agendas of its launch issue", async () => {
	const root = await mkdtemp(join(tmpdir(), "dispatch-ownership-"));
	const processes = new ProcessTable();
	const foreign = foreignAgenda();
	expect(await createAgendaFiles(root).save(null, foreign)).toEqual({ ok: true, value: null });
	const foreignFile = join(root, "state", `${foreign.id}.json`),
		foreignBytes = await readFile(foreignFile, "utf8");
	const first = coordinator(root, processes, 301, ORIGINAL_START);
	let successor: Coordinator | null = null;
	try {
		expect(await first.controller.startup(first.main)).toEqual({ ok: true, value: [] });
		const refused = await first.controller.execute(first.main, { op: "resume", agenda: foreign.id });
		expect(refused).toMatchObject({ ok: false, error: { kind: "domain", error: { kind: "ownershipBlocked" } } });
		expect(first.controller.snapshot()).toBeNull();
		expect(await readFile(foreignFile, "utf8")).toBe(foreignBytes);
		expect(
			(
				await first.controller.execute(first.main, {
					op: "convene",
					parent: null,
					tickets: [{ id: "one", issue, target: { repo: repository, base: "main" }, dependsOn: [], adoptPr: null }],
				})
			).ok,
		).toBe(true);
		const own = first.controller.snapshot()!.id;
		await first.controller.shutdown();
		successor = coordinator(root, processes, 302, SUCCESSOR_START);
		expect(await successor.controller.startup(successor.main)).toEqual({ ok: true, value: [own] });
		expect((await successor.controller.execute(successor.main, { op: "resume", agenda: own })).ok).toBe(true);
		expect(await readFile(foreignFile, "utf8")).toBe(foreignBytes);
	} finally {
		await successor?.controller.shutdown();
		await first.controller.shutdown();
		await rm(root, { recursive: true, force: true });
	}
});

test("the coordinator of the leftover agenda's own issue is still offered it", async () => {
	const root = await mkdtemp(join(tmpdir(), "dispatch-ownership-own-"));
	const foreign = foreignAgenda();
	expect(await createAgendaFiles(root).save(null, foreign)).toEqual({ ok: true, value: null });
	const { controller, main } = coordinator(root, new ProcessTable(), 303, ORIGINAL_START, otherIssue);
	try {
		expect(await controller.startup(main)).toEqual({ ok: true, value: [foreign.id] });
		const blocked = await controller.execute(main, {
			op: "convene",
			parent: null,
			tickets: [{ id: "again", issue: otherIssue, target: { repo: repository, base: "main" }, dependsOn: [], adoptPr: null }],
		});
		expect(blocked).toMatchObject({ ok: false, error: { kind: "domain", error: { kind: "ownershipBlocked" } } });
	} finally {
		await controller.shutdown();
		await rm(root, { recursive: true, force: true });
	}
});

test("the startup message asks for resume only when the launch issue has a saved active agenda", () => {
	const none = coordinatorBriefing({ reference: "test/dispatch#1", saved: { kind: "listed", active: [] } });
	expect(none).toContain("Saved agendas: no saved active agenda.");
	expect(none).toContain('{"convene":');
	expect(none).not.toContain('{"resume":');
	const saved = coordinatorBriefing({
		reference: "test/dispatch#1",
		saved: { kind: "listed", active: ["9c825bdb-049d-4098-8836-0559bfd96760"] },
	});
	expect(saved).toContain("Saved agendas: active: 9c825bdb-049d-4098-8836-0559bfd96760.");
	expect(saved).toContain('{"resume":');
});

test("controller reconciles non-default closure refusal through AI squash-PR landing to Done and finish", async () => {
	const rootRepo: Repo = { owner: "oh-my-omp", name: "omp-config" };
	const nonRootRepo: Repo = { owner: "oh-my-omp", name: "omp-ask-ng" };
	const parent: IssueRef = { repo: rootRepo, number: 618 };
	const rootChild: IssueRef = { repo: rootRepo, number: 620 };
	const nonRootChild: IssueRef = { repo: nonRootRepo, number: 74 };
	const staging = "integration/epic-618";

	const rootBase = "1".repeat(40);
	const nonRootBase = "2".repeat(40);
	const rootChildMerge = "3".repeat(40);
	const nonRootChildMerge = "4".repeat(40);
	const nonRootLandingSquash = "5".repeat(40);
	const rootLandingSquash = "6".repeat(40);

	const source: Facts = {
		viewer: "test",
		issues: [
			{
				ref: parent,
				body: "Parent 618",
				bodyHash: bodyHash("Parent 618"),
				updatedAt: 1,
				state: "open",
				lastClose: null,
				lastReopen: null,
				children: [nonRootChild, rootChild],
				meerkat: null,
			},
			{
				ref: nonRootChild,
				body: "Non-root child 74",
				bodyHash: bodyHash("Non-root child 74"),
				updatedAt: 1,
				state: "open",
				lastClose: null,
				lastReopen: null,
				children: [],
				meerkat: null,
			},
			{
				ref: rootChild,
				body: "Root child 620",
				bodyHash: bodyHash("Root child 620"),
				updatedAt: 1,
				state: "open",
				lastClose: null,
				lastReopen: null,
				children: [],
				meerkat: null,
			},
		],
		prs: [
			{
				ref: { repo: nonRootRepo, number: 10 },
				headRepo: nonRootRepo,
				headBranch: "feat/74",
				head: "a".repeat(40),
				target: { repo: nonRootRepo, base: staging },
				title: "Child 74",
				body: "Closes oh-my-omp/omp-ask-ng#74",
				bodyHash: bodyHash("Closes oh-my-omp/omp-ask-ng#74"),
				updatedAt: 2,
				state: { kind: "merged", sha: nonRootChildMerge, at: 2_000 },
				closes: [],
				mergeable: "unknown",
				checks: { kind: "passing", required: [] },
			},
			{
				ref: { repo: rootRepo, number: 11 },
				headRepo: rootRepo,
				headBranch: "feat/620",
				head: "b".repeat(40),
				target: { repo: rootRepo, base: staging },
				title: "Child 620",
				body: "Closes oh-my-omp/omp-config#620",
				bodyHash: bodyHash("Closes oh-my-omp/omp-config#620"),
				updatedAt: 2,
				state: { kind: "merged", sha: rootChildMerge, at: 2_500 },
				closes: [],
				mergeable: "unknown",
				checks: { kind: "passing", required: [] },
			},
		],
		links: [],
		repos: [
			{
				repo: nonRootRepo,
				defaultBranch: "main",
				defaultHead: nonRootBase,
				bases: [
					{
						name: "main",
						state: { kind: "present", head: nonRootBase, isDefault: true, rules: { required: [], strict: false, constraints: [] } },
					},
					{
						name: staging,
						state: { kind: "present", head: nonRootChildMerge, isDefault: false, rules: { required: [], strict: false, constraints: [] } },
					},
				],
			},
			{
				repo: rootRepo,
				defaultBranch: "main",
				defaultHead: rootBase,
				bases: [
					{
						name: "main",
						state: { kind: "present", head: rootBase, isDefault: true, rules: { required: [], strict: false, constraints: [] } },
					},
					{
						name: staging,
						state: { kind: "present", head: rootChildMerge, isDefault: false, rules: { required: [], strict: false, constraints: [] } },
					},
				],
			},
		],
		branches: [
			{ repo: nonRootRepo, name: staging, state: { kind: "present", head: nonRootChildMerge } },
			{ repo: rootRepo, name: staging, state: { kind: "present", head: rootChildMerge } },
		],
		maintenance: [],
		commits: [],
		checkAttempts: [],
		createdIssues: [],
	};

	const mergedLandingPrs: PrSnapshot[] = [];
	const mergedByHeadQueries: string[] = [];
	const github: GitHubPort = {
		...quietGithub,
		facts: async () => success(structuredClone(source)),
		mergedPrsByHead: async (headRepo, branch, target) => {
			mergedByHeadQueries.push(`${headRepo.owner}/${headRepo.name}:${branch}->${target.base}`);
			return success(
				mergedLandingPrs
					.filter(
						(pr) =>
							sameRepo(pr.headRepo, headRepo) &&
							pr.headBranch === branch &&
							sameRepo(pr.target.repo, target.repo) &&
							pr.target.base === target.base,
					)
					.map((pr) => structuredClone(pr)),
			);
		},
		contains: async (_repo, ancestor, descendant) => success(ancestor === descendant ? "contains" : "notContained"),
	};

	const root = await mkdtemp(join(tmpdir(), "dispatch-ai-landing-"));
	const landingHost: HostPort = {
		...host,
		launch: async (input) => success({ agentId: input.agent, sessionId: `s-${input.ticketId}`, sessionFile: "/tmp/s.jsonl", jobId: "j1" }),
	};
	const controller = new DispatchController({
		issue: parent,
		files: createAgendaFiles(root),
		github,
		host: landingHost,
		process: new ProcessTable().spawn(521, ORIGINAL_START),
		cwd: root,
		workflow,
		intervalSeconds: 3600,
		meerkat: null,
		onChange: () => {},
		onError: unexpected,
	});
	const main: Caller = { kind: "main", agentId: "Main", sessionId: "ai-landing-main", sessionFile: null };
	controller.setMain(main);

	try {
		const convened = await controller.execute(main, {
			op: "convene",
			parent,
			tickets: [
				{
					id: "ask-74",
					issue: nonRootChild,
					target: { repo: nonRootRepo, base: staging },
					dependsOn: [],
					adoptPr: { repo: nonRootRepo, number: 10 },
				},
				{
					id: "cfg-620",
					issue: rootChild,
					target: { repo: rootRepo, base: staging },
					dependsOn: [],
					adoptPr: { repo: rootRepo, number: 11 },
				},
			],
		});
		expect(convened.ok).toBe(true);

		for (const ticketId of ["ask-74", "cfg-620"]) {
			const revision = controller.snapshot()!.tickets.find((ticket) => ticket.id === ticketId)!.revision;
			const verifier: Caller = {
				kind: "seat",
				agentId: "postMerge",
				sessionId: `pm-${ticketId}`,
				sessionFile: join(root, `${ticketId}.jsonl`),
				ticketId,
				revision,
				role: "postMerge",
			};
			expect(
				(
					await controller.execute(verifier, {
						op: "verdict",
						ticketId,
						revision,
						role: "postMerge",
						ok: true,
						note: "Verified on integration branch.",
					})
				).ok,
			).toBe(true);
		}
		expect(controller.snapshot()?.tickets.every((ticket) => ticket.state === "Done")).toBe(true);
		expect(controller.snapshot()?.effects).toEqual([]);

		const closure = controller.snapshot()!.closure;
		if (!closure) throw new Error("Expected closure gate");
		const closureJudge: Caller = {
			kind: "seat",
			agentId: "closure",
			sessionId: "closure-1",
			sessionFile: join(root, "closure.jsonl"),
			ticketId: closure.id,
			revision: closure.revision,
			role: "closure",
		};
		expect(
			(
				await controller.execute(closureJudge, {
					op: "verdict",
					ticketId: closure.id,
					revision: closure.revision,
					role: "closure",
					ok: true,
					note: "Children verified; ready to land.",
				})
			).ok,
		).toBe(true);

		expect(controller.snapshot()?.closure?.state).toBe("Escalated");
		expect(controller.snapshot()?.closure?.notes.at(-1)).toContain("has not landed on default branch main");
		expect(controller.snapshot()?.effects).toEqual([]);
		await controller.run();
		expect(controller.snapshot()?.closure?.state).toBe("Escalated");

		mergedLandingPrs.push(
			{
				ref: { repo: nonRootRepo, number: 101 },
				headRepo: nonRootRepo,
				headBranch: staging,
				head: nonRootChildMerge,
				target: { repo: nonRootRepo, base: "main" },
				title: "Land integration/epic-618 in omp-ask-ng",
				body: "Closes oh-my-omp/omp-ask-ng#74",
				bodyHash: bodyHash("Closes oh-my-omp/omp-ask-ng#74"),
				updatedAt: 5_000,
				state: { kind: "merged", sha: nonRootLandingSquash, at: 5_000 },
				closes: [nonRootChild],
				mergeable: "unknown",
				checks: { kind: "passing", required: [] },
			},
			{
				ref: { repo: rootRepo, number: 102 },
				headRepo: rootRepo,
				headBranch: staging,
				head: rootChildMerge,
				target: { repo: rootRepo, base: "main" },
				title: "Land integration/epic-618 in omp-config",
				body: "Closes oh-my-omp/omp-config#618\nCloses oh-my-omp/omp-config#620",
				bodyHash: bodyHash("Closes oh-my-omp/omp-config#618\nCloses oh-my-omp/omp-config#620"),
				updatedAt: 6_000,
				state: { kind: "merged", sha: rootLandingSquash, at: 6_000 },
				closes: [parent, rootChild],
				mergeable: "unknown",
				checks: { kind: "passing", required: [] },
			},
		);
		source.repos = [
			{
				repo: nonRootRepo,
				defaultBranch: "main",
				defaultHead: nonRootLandingSquash,
				bases: [
					{
						name: "main",
						state: {
							kind: "present",
							head: nonRootLandingSquash,
							isDefault: true,
							rules: { required: [], strict: false, constraints: [] },
						},
					},
					{ name: staging, state: { kind: "missing" } },
				],
			},
			{
				repo: rootRepo,
				defaultBranch: "main",
				defaultHead: rootLandingSquash,
				bases: [
					{
						name: "main",
						state: { kind: "present", head: rootLandingSquash, isDefault: true, rules: { required: [], strict: false, constraints: [] } },
					},
					{ name: staging, state: { kind: "missing" } },
				],
			},
		];
		source.branches = [];
		for (const item of source.issues) {
			item.state = "closed";
			item.lastClose = { id: `close-${item.ref.number}`, at: 6_000 };
		}

		mergedByHeadQueries.length = 0;
		const resolved = await controller.execute(main, {
			op: "resolve",
			kind: "operational",
			ticketId: closure.id,
			revision: controller.snapshot()!.closure!.revision,
			ruling: "Landed integration/epic-618 via squash PRs into main and closed all issues.",
			to: "Done",
		});
		expect(resolved.ok).toBe(true);
		expect(mergedByHeadQueries).toEqual([
			"oh-my-omp/omp-ask-ng:integration/epic-618->main",
			"oh-my-omp/omp-config:integration/epic-618->main",
		]);
		expect(controller.snapshot()?.closure?.state).toBe("Done");
		expect(controller.snapshot()?.tickets.every((ticket) => ticket.state === "Done")).toBe(true);

		const finished = await controller.execute(main, { op: "finish", summary: "All repos landed on main." });
		expect(finished.ok).toBe(true);
		expect(controller.snapshot()?.lifecycle).toBe("completed");
	} finally {
		await controller.shutdown();
		await rm(root, { recursive: true, force: true });
	}
});
