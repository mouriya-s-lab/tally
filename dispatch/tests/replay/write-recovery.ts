import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { YAML } from "bun";
import { bodyHash } from "../../src/domain/identity.ts";
import type { Action, Caller, CreatedIssueObservation, Facts, IssueRef, PortError, PortInput, Result } from "../../src/domain/model.ts";
import { parseWorkflow } from "../../src/domain/workflow.ts";
import type { GitHubPort, HostPort } from "../../src/ports/contracts.ts";
import { createAgendaFiles } from "../../src/ports/state.ts";
import { DispatchController } from "../../src/runtime/controller.ts";
import { ProcessTable } from "../process-fixture.ts";

export const EFFECTS = ["e1", "e2"] as const;
export type EffectName = (typeof EFFECTS)[number];
export type Outcome = "confirmed" | "failed" | "uncertain";
export type Request = { readonly effect: EffectName; readonly epoch: number };
export type ModelState = {
	readonly epoch: number;
	readonly executing: readonly EffectName[];
	readonly outcomes: Readonly<Partial<Record<EffectName, Outcome>>>;
	readonly toMark: readonly EffectName[];
	readonly toPerform: readonly EffectName[];
	readonly awaiting: readonly EffectName[];
	readonly inflight: readonly Request[];
	readonly replies: readonly Request[];
	readonly applied: Readonly<Record<EffectName, number>>;
};
const EFFECT_STEPS = ["requestWrite", "markExecuting", "performWrite", "confirmWrite", "giveUpWaiting", "reconcile"] as const;
export type Step =
	| { readonly kind: (typeof EFFECT_STEPS)[number]; readonly effect: EffectName }
	| { readonly kind: "githubHandle"; readonly request: Request; readonly takesEffect: boolean; readonly answered: boolean }
	| { readonly kind: "crash" };
export type CompiledStep = { readonly step: Step; readonly expected: ModelState };
export type WriteTrace = { readonly name: string; readonly initial: ModelState; readonly steps: readonly CompiledStep[] };

export class ItfShapeError extends Error {
	override readonly name = "ItfShapeError";
}

export class TraceCompileError extends Error {
	override readonly name = "TraceCompileError";
}

function field(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) throw new ItfShapeError(`ITF value has no ${key}`);
	return Reflect.get(value, key);
}

function itfString(value: unknown): string {
	if (typeof value !== "string") throw new ItfShapeError(`Expected an ITF string, got ${JSON.stringify(value)}`);
	return value;
}

function itfBool(value: unknown): boolean {
	if (typeof value !== "boolean") throw new ItfShapeError(`Expected an ITF boolean, got ${JSON.stringify(value)}`);
	return value;
}

function itfList(value: unknown): readonly unknown[] {
	if (!Array.isArray(value)) throw new ItfShapeError(`Expected an ITF list, got ${JSON.stringify(value)}`);
	return value;
}

function itfInt(value: unknown): number {
	const parsed = Number(itfString(field(value, "#bigint")));
	if (!Number.isSafeInteger(parsed)) throw new ItfShapeError(`ITF integer ${JSON.stringify(value)} is out of range`);
	return parsed;
}

function itfPair(value: unknown): readonly [unknown, unknown] {
	const items = Array.isArray(value) ? value : itfList(field(value, "#tup"));
	if (items.length !== 2) throw new ItfShapeError(`Expected a pair, got ${JSON.stringify(value)}`);
	return [items[0], items[1]];
}

function effectName(value: unknown): EffectName {
	const name = itfString(value);
	const known = EFFECTS.find((effect) => effect === name);
	if (!known) throw new ItfShapeError(`Unknown effect ${name}`);
	return known;
}

const OUTCOMES = new Map<string, Outcome>([
	["Outcome_Confirmed", "confirmed"],
	["Outcome_Failed", "failed"],
	["Outcome_Uncertain", "uncertain"],
]);

function outcome(value: unknown): Outcome {
	const tag = itfString(field(value, "tag"));
	const known = OUTCOMES.get(tag);
	if (!known) throw new ItfShapeError(`Unknown outcome ${tag}`);
	return known;
}

function request(value: unknown): Request {
	const [effect, epoch] = itfPair(value);
	return { effect: effectName(effect), epoch: itfInt(epoch) };
}

function effects(value: unknown): EffectName[] {
	return itfList(field(value, "#set")).map(effectName).sort();
}

function requests(value: unknown): Request[] {
	return itfList(field(value, "#set")).map(request).sort(byRequest);
}

function byRequest(left: Request, right: Request): number {
	return left.effect.localeCompare(right.effect) || left.epoch - right.epoch;
}

function modelState(state: unknown): ModelState {
	const agenda = field(state, "agenda");
	const outcomes: Partial<Record<EffectName, Outcome>> = {};
	for (const entry of itfList(field(field(agenda, "outcomes"), "#map"))) {
		const [key, value] = itfPair(entry);
		outcomes[effectName(key)] = outcome(value);
	}
	const applied: Record<EffectName, number> = { e1: 0, e2: 0 };
	for (const entry of itfList(field(field(state, "applied"), "#map"))) {
		const [key, value] = itfPair(entry);
		applied[effectName(key)] = itfInt(value);
	}
	return {
		epoch: itfInt(field(state, "epoch")),
		executing: effects(field(agenda, "executing")),
		outcomes,
		toMark: effects(field(state, "toMark")),
		toPerform: effects(field(state, "toPerform")),
		awaiting: effects(field(state, "awaiting")),
		inflight: requests(field(state, "inflight")),
		replies: requests(field(state, "replies")),
		applied,
	};
}

function pick(state: unknown, name: string): unknown {
	const option = field(field(state, "mbt::nondetPicks"), name);
	if (itfString(field(option, "tag")) !== "Some") throw new ItfShapeError(`The step did not pick ${name}`);
	return field(option, "value");
}

function stepOf(state: unknown): Step {
	const action = itfString(field(state, "mbt::actionTaken"));
	const effectStep = EFFECT_STEPS.find((kind) => kind === action);
	if (effectStep) return { kind: effectStep, effect: effectName(pick(state, "e")) };
	if (action === "githubHandle")
		return {
			kind: "githubHandle",
			request: request(pick(state, "req")),
			takesEffect: itfBool(pick(state, "takesEffect")),
			answered: itfBool(pick(state, "reply")),
		};
	if (action === "crash") return { kind: "crash" };
	throw new ItfShapeError(`Unknown writeRecovery action ${action}`);
}

function misalignment(before: ModelState, step: Step): string | null {
	const idle = before.toPerform.length === 0 && before.awaiting.length === 0;
	const interrupted = before.executing.some((effect) => !before.toPerform.includes(effect) && !before.awaiting.includes(effect));
	const lateShown = EFFECTS.some((effect) => before.outcomes[effect] === "uncertain" && before.applied[effect] > 0);
	switch (step.kind) {
		case "requestWrite":
			if (!idle || before.toMark.length) return "Main's resolve waits behind the write the serial executor is running or about to run";
			if (interrupted) return "attaching to the agenda settles the interrupted write first";
			return lateShown ? "the next refresh confirms the shown uncertain write first" : null;
		case "markExecuting":
			if (!idle) return "the serial executor runs one write at a time";
			if (interrupted) return "attaching to the agenda settles the interrupted write first";
			return lateShown ? "the next refresh confirms the shown uncertain write first" : null;
		case "reconcile":
			return idle && before.toMark.length === 0 ? null : "takeover settles interrupted writes before any other executor step";
		case "crash":
			return before.toMark.length === 0 ? null : "a queued write survives a crash in the saved agenda";
		case "performWrite":
		case "confirmWrite":
		case "giveUpWaiting":
		case "githubHandle":
			return null;
	}
}

export function compileWriteRecovery(name: string, document: unknown): WriteTrace {
	const [first, ...rest] = itfList(field(document, "states"));
	if (first === undefined || itfString(field(first, "mbt::actionTaken")) !== "init")
		throw new ItfShapeError(`${name} does not start at init`);
	const initial = modelState(first);
	let before = initial;
	const steps: CompiledStep[] = [];
	for (const [index, state] of rest.entries()) {
		const step = stepOf(state);
		const reason = misalignment(before, step);
		if (reason) throw new TraceCompileError(`${name} state ${index + 1}: ${step.kind} is outside the serial executor schedule: ${reason}`);
		const expected = modelState(state);
		steps.push({ step, expected });
		before = expected;
	}
	return { name, initial, steps };
}

export type Observation = {
	readonly executing: readonly EffectName[];
	readonly outcomes: Readonly<Partial<Record<EffectName, Outcome>>>;
	readonly ready: readonly EffectName[];
	readonly toPerform: readonly EffectName[];
	readonly awaiting: readonly EffectName[];
	readonly inflight: readonly Request[];
	readonly replies: readonly Request[];
	readonly applied: Readonly<Record<EffectName, number>>;
	readonly foreign: readonly string[];
};
export type SafetyProperty = "atMostOnce" | "confirmedIsShown" | "failedIsNotShown";
export type ProjectionField =
	| "executing"
	| "outcomes"
	| "ready"
	| "toPerform"
	| "awaiting"
	| "inflight"
	| "replies"
	| "applied"
	| "foreign";
export type ReplayFinding =
	| {
			readonly kind: "projection";
			readonly step: number;
			readonly field: ProjectionField;
			readonly expected: string;
			readonly actual: string;
	  }
	| { readonly kind: "safety"; readonly step: number; readonly property: SafetyProperty; readonly effect: EffectName }
	| { readonly kind: "port"; readonly step: number; readonly expected: string; readonly actual: string }
	| { readonly kind: "rejected"; readonly step: number; readonly operation: string; readonly message: string }
	| { readonly kind: "error"; readonly step: number; readonly message: string };
export type ReplayReport = {
	readonly name: string;
	readonly replayed: number;
	readonly findings: readonly ReplayFinding[];
	readonly observed: Observation | null;
};

export const WITNESS_NAMES = [
	"witnessConfirmed",
	"witnessFailed",
	"witnessCrashAfterApply",
	"witnessLateApplyAfterUncertain",
	"witnessReconciledAfterCrash",
] as const;
export type WitnessName = (typeof WITNESS_NAMES)[number];
export const WITNESSES: Readonly<Record<WitnessName, (seen: Observation) => boolean>> = {
	witnessConfirmed: (seen: Observation) => EFFECTS.some((effect) => seen.outcomes[effect] === "confirmed"),
	witnessFailed: (seen: Observation) => EFFECTS.some((effect) => seen.outcomes[effect] === "failed"),
	witnessCrashAfterApply: (seen: Observation) =>
		seen.executing.some((effect) => seen.applied[effect] > 0 && !seen.awaiting.includes(effect)),
	witnessLateApplyAfterUncertain: (seen: Observation) =>
		EFFECTS.some((effect) => seen.outcomes[effect] === "uncertain" && seen.applied[effect] > 0),
	witnessReconciledAfterCrash: (seen: Observation) =>
		EFFECTS.some((effect) => seen.outcomes[effect] === "confirmed" && seen.replies.some((reply) => reply.effect === effect)),
};

const sampled = { file: z.string(), seed: z.string(), maxSteps: z.number().int(), states: z.number().int() };
export const manifestSchema = z.object({
	quint: z.string(),
	module: z.string(),
	main: z.string(),
	step: z.string(),
	traces: z.array(
		z.union([
			z.object({ ...sampled, kind: z.literal("witness"), witness: z.enum(WITNESS_NAMES) }),
			z.object({ ...sampled, kind: z.literal("random") }),
		]),
	),
});
export type TraceManifest = z.infer<typeof manifestSchema>;

const REPOSITORY = { owner: "test", name: "dispatch" };
const VIEWER = "replay-bot";
const BASE = "2".repeat(40);
const PID = 101;
const TICKETS: Readonly<Record<EffectName, { readonly id: string; readonly issue: IssueRef }>> = {
	e1: { id: "one", issue: { repo: REPOSITORY, number: 1 } },
	e2: { id: "two", issue: { repo: REPOSITORY, number: 2 } },
};
const WRITES: Readonly<Record<EffectName, Extract<Action, { kind: "createIssue" }>>> = {
	e1: { kind: "createIssue", repo: REPOSITORY, title: "Follow-up e1", body: "Recovered write e1." },
	e2: { kind: "createIssue", repo: REPOSITORY, title: "Follow-up e2", body: "Recovered write e2." },
};
const GAVE_UP: Result<IssueRef, PortError> = {
	ok: false,
	error: { kind: "uncertainOutcome", message: "GitHub did not answer before the client deadline" },
};

const parsedWorkflow = parseWorkflow(YAML.parse(await Bun.file(new URL("../../src/default-workflow.yml", import.meta.url)).text()));
if (!parsedWorkflow.ok) throw new Error(parsedWorkflow.error.reason);
const defaultWorkflow = parsedWorkflow.value;

function refused(): never {
	throw new Error("The write recovery replay serves only facts, created issues and createIssue");
}

const HOST: HostPort = {
	agents: async () => ({ ok: true, value: null }),
	bind: refused,
	launch: refused,
	active: () => false,
	seated: () => false,
	finish: async () => ({ ok: true, value: null }),
	dispose: async () => {},
};

function success<T>(value: T): Result<T, PortError> {
	return { ok: true, value };
}

function never<T>(): Promise<T> {
	return Promise.withResolvers<T>().promise;
}

function sameRequest(left: Request, right: Request): boolean {
	return left.effect === right.effect && left.epoch === right.epoch;
}

type Answer = (reply: Result<IssueRef, PortError>) => void;
type Arrival =
	| { readonly kind: "refresh"; readonly release: () => void }
	| { readonly kind: "write"; readonly effect: EffectName; readonly answer: Answer };

class GitHubRecord {
	readonly created: { readonly effect: EffectName; readonly issue: IssueRef; readonly createdAt: number }[] = [];
	readonly inflight: Request[] = [];
	readonly replies: { readonly request: Request; readonly reply: Result<IssueRef, PortError> }[] = [];
	facts(): Facts {
		return {
			viewer: VIEWER,
			issues: EFFECTS.map((effect) => ({
				ref: TICKETS[effect].issue,
				body: `Ticket ${effect}.`,
				bodyHash: bodyHash(`Ticket ${effect}.`),
				updatedAt: 1,
				state: "open",
				lastClose: null,
				lastReopen: null,
				children: [],
				meerkat: null,
			})),
			prs: [],
			links: [],
			repos: [
				{
					repo: REPOSITORY,
					defaultBranch: "main",
					defaultHead: BASE,
					bases: [
						{
							name: "main",
							state: { kind: "present", head: BASE, isDefault: true, rules: { required: [], strict: false, constraints: [] } },
						},
					],
				},
			],
			branches: [],
			maintenance: [],
			commits: [],
			checkAttempts: [],
			createdIssues: [],
		};
	}
	createdSince(since: number): CreatedIssueObservation[] {
		return this.created
			.filter((item) => item.createdAt >= since)
			.map((item) => ({
				issue: item.issue,
				title: WRITES[item.effect].title,
				body: WRITES[item.effect].body,
				actor: VIEWER,
				createdAt: item.createdAt,
			}));
	}
	applied(effect: EffectName): number {
		return this.created.filter((item) => item.effect === effect).length;
	}
	handle(sent: Request, takesEffect: boolean, answered: boolean): boolean {
		const index = this.inflight.findIndex((item) => sameRequest(item, sent));
		if (index < 0) return false;
		this.inflight.splice(index, 1);
		const issue = { repo: REPOSITORY, number: 100 + this.created.length };
		if (takesEffect) this.created.push({ effect: sent.effect, issue, createdAt: Date.now() });
		if (answered)
			this.replies.push({
				request: sent,
				reply: takesEffect
					? success(issue)
					: { ok: false, error: { kind: "precondition", message: "GitHub rejected the issue before creating it" } },
			});
		return true;
	}
	takeReply(sent: Request): Result<IssueRef, PortError> | null {
		const index = this.replies.findIndex((item) => sameRequest(item.request, sent));
		if (index < 0) return null;
		return this.replies.splice(index, 1)[0]?.reply ?? null;
	}
}

class GitHubLink {
	alive = true;
	readonly awaiting = new Map<EffectName, Answer>();
	private readonly arrivals: Arrival[] = [];
	private waiter: ((arrival: Arrival) => void) | null = null;
	constructor(private readonly record: GitHubRecord) {}
	private arrive(arrival: Arrival): void {
		const waiter = this.waiter;
		this.waiter = null;
		if (waiter) waiter(arrival);
		else this.arrivals.push(arrival);
	}
	next(): { readonly arrival: Promise<Arrival>; readonly cancel: () => void } {
		const queued = this.arrivals.shift();
		if (queued) return { arrival: Promise.resolve(queued), cancel: () => {} };
		const { promise, resolve } = Promise.withResolvers<Arrival>();
		this.waiter = resolve;
		return {
			arrival: promise,
			cancel: () => {
				if (this.waiter === resolve) this.waiter = null;
			},
		};
	}
	port(): GitHubPort {
		return {
			facts: (_scope, cause) => {
				if (!this.alive) return never();
				if (cause !== "refresh") return Promise.resolve(success(this.record.facts()));
				const read = Promise.withResolvers<Result<Facts, PortError>>();
				this.arrive({ kind: "refresh", release: () => read.resolve(success(this.record.facts())) });
				return read.promise;
			},
			issuesCreatedSince: (_repo, since) => (this.alive ? Promise.resolve(success(this.record.createdSince(since))) : never()),
			createIssue: (input) => {
				if (!this.alive) return never();
				const effect = EFFECTS.find((name) => WRITES[name].title === input.title);
				if (!effect) refused();
				const call = Promise.withResolvers<Result<IssueRef, PortError>>();
				this.arrive({ kind: "write", effect, answer: call.resolve });
				return call.promise;
			},
			contains: refused,
			branchHead: refused,
			issue: refused,
			pr: refused,
			openPrsByHead: refused,
			checkAttempt: refused,
			addSubIssue: refused,
			editIssueBody: refused,
			setIssueOpen: refused,
			createPr: refused,
			editPr: refused,
			mergePr: refused,
			rerunCheck: refused,
			comment: refused,
			setProjectField: refused,
		};
	}
}

type MainCaller = Extract<Caller, { kind: "main" }>;
type Live = { readonly controller: DispatchController; readonly main: MainCaller; readonly link: GitHubLink };

function names(list: readonly EffectName[]): string {
	return `[${[...list].sort().join(",")}]`;
}

function sent(list: readonly Request[]): string {
	return `[${[...list]
		.sort(byRequest)
		.map((item) => `${item.effect}@${item.epoch}`)
		.join(",")}]`;
}

function settled(outcomes: Readonly<Partial<Record<EffectName, Outcome>>>): string {
	return `{${EFFECTS.flatMap((effect) => (outcomes[effect] ? [`${effect}:${outcomes[effect]}`] : [])).join(",")}}`;
}

function counts(applied: Readonly<Record<EffectName, number>>): string {
	return `{${EFFECTS.map((effect) => `${effect}:${applied[effect]}`).join(",")}}`;
}

class Replay {
	private readonly record = new GitHubRecord();
	private readonly processes = new ProcessTable();
	private readonly links: GitHubLink[] = [];
	private readonly findings: ReplayFinding[] = [];
	private epoch = 0;
	private step = 0;
	private agenda: string | null = null;
	private live: Live | null = null;
	private parked: (() => void) | null = null;
	private captured: { readonly effect: EffectName; readonly answer: Answer } | null = null;
	constructor(private readonly root: string) {}
	async run(trace: WriteTrace): Promise<ReplayReport> {
		let replayed = 0;
		if (await this.attach("convene")) {
			await this.check(trace.initial);
			for (const [index, { step, expected }] of trace.steps.entries()) {
				this.step = index + 1;
				if (!(await this.apply(step))) break;
				await this.check(expected);
				replayed = this.step;
			}
		}
		return { name: trace.name, replayed, findings: this.findings, observed: await this.observe() };
	}
	abandon(): void {
		for (const link of this.links) link.alive = false;
	}
	private async apply(step: Step): Promise<boolean> {
		switch (step.kind) {
			case "requestWrite":
				return this.requestWrite(step.effect);
			case "markExecuting":
				return this.markExecuting(step.effect);
			case "performWrite":
				return this.performWrite(step.effect);
			case "githubHandle":
				if (this.record.handle(step.request, step.takesEffect, step.answered)) return true;
				this.findings.push({
					kind: "port",
					step: this.step,
					expected: `in-flight ${sent([step.request])}`,
					actual: sent(this.record.inflight),
				});
				return false;
			case "confirmWrite":
				return this.answer(step.effect, this.record.takeReply({ effect: step.effect, epoch: this.epoch }));
			case "giveUpWaiting":
				return this.answer(step.effect, GAVE_UP);
			case "crash":
				this.processes.kill(PID + this.epoch);
				if (this.live) this.live.link.alive = false;
				this.live = null;
				this.parked = null;
				this.captured = null;
				this.epoch++;
				return true;
			case "reconcile":
				if (!this.live) return (await this.attach("resume")) !== null;
				this.findings.push({
					kind: "port",
					step: this.step,
					expected: "a coordinator process that has not attached yet",
					actual: "attached",
				});
				return false;
		}
	}
	private async attach(operation: "convene" | "resume"): Promise<Live | null> {
		const link = new GitHubLink(this.record);
		this.links.push(link);
		const controller = new DispatchController({
			issue: TICKETS.e1.issue,
			files: createAgendaFiles(this.root),
			github: link.port(),
			host: HOST,
			process: this.processes.spawn(PID + this.epoch, `epoch ${this.epoch}`),
			cwd: this.root,
			workflow: async () => ({ ok: true, value: defaultWorkflow }),
			intervalSeconds: 3600,
			meerkat: null,
			onChange: () => {},
			onError: (error) => this.findings.push({ kind: "error", step: this.step, message: JSON.stringify(error) }),
		});
		const main: MainCaller = { kind: "main", agentId: "Main", sessionId: `main-${this.epoch}`, sessionFile: null };
		controller.setMain(main);
		const live: Live = { controller, main, link };
		this.live = live;
		const input: PortInput =
			operation === "resume" && this.agenda
				? { op: "resume", agenda: this.agenda }
				: {
						op: "convene",
						parent: null,
						tickets: EFFECTS.map((effect) => ({
							id: TICKETS[effect].id,
							issue: TICKETS[effect].issue,
							target: { repo: REPOSITORY, base: "main" },
							dependsOn: [],
							adoptPr: null,
						})),
					};
		const attached = await controller.execute(main, input);
		if (!attached.ok) {
			this.findings.push({ kind: "rejected", step: this.step, operation: input.op, message: JSON.stringify(attached.error) });
			return null;
		}
		this.agenda = controller.snapshot()?.id ?? null;
		const release = await this.expectRefresh(live);
		if (!release) return null;
		release();
		return (await this.expectIdle(live)) ? live : null;
	}
	private async requestWrite(effect: EffectName): Promise<boolean> {
		const live = this.live ?? (await this.attach("resume"));
		if (!live) return false;
		const ticket = live.controller.snapshot()?.tickets.find((item) => item.id === TICKETS[effect].id);
		if (!ticket) {
			this.findings.push({ kind: "rejected", step: this.step, operation: "resolve", message: `ticket ${TICKETS[effect].id} is gone` });
			return false;
		}
		const resolved = await live.controller.execute(live.main, {
			op: "resolve",
			ticketId: ticket.id,
			revision: ticket.revision,
			ruling: `Create the follow-up issue for ${effect}.`,
			to: ticket.state,
			actions: [WRITES[effect]],
		});
		if (!resolved.ok) {
			this.findings.push({ kind: "rejected", step: this.step, operation: "resolve", message: JSON.stringify(resolved.error) });
			return false;
		}
		this.parked = await this.expectRefresh(live);
		return this.parked !== null;
	}
	private async markExecuting(effect: EffectName): Promise<boolean> {
		const live = this.live,
			release = this.parked;
		this.parked = null;
		if (!live || !release) {
			this.findings.push({ kind: "port", step: this.step, expected: "a refresh parked behind Main's resolve", actual: "none" });
			return false;
		}
		release();
		const answer = await this.expectWrite(live, effect);
		this.captured = answer ? { effect, answer } : null;
		return answer !== null;
	}
	private performWrite(effect: EffectName): boolean {
		const live = this.live,
			captured = this.captured;
		this.captured = null;
		if (!live || captured?.effect !== effect) {
			this.findings.push({
				kind: "port",
				step: this.step,
				expected: `write ${effect} leaving the client`,
				actual: captured ? `write ${captured.effect}` : "none",
			});
			return false;
		}
		live.link.awaiting.set(effect, captured.answer);
		this.record.inflight.push({ effect, epoch: this.epoch });
		return true;
	}
	private async answer(effect: EffectName, reply: Result<IssueRef, PortError> | null): Promise<boolean> {
		const live = this.live,
			answer = live?.link.awaiting.get(effect);
		if (!live || !answer || !reply) {
			this.findings.push({ kind: "port", step: this.step, expected: `an answer for the awaited write ${effect}`, actual: "none" });
			return false;
		}
		live.link.awaiting.delete(effect);
		answer(reply);
		return this.expectIdle(live);
	}
	private async next(live: Live): Promise<Arrival | null> {
		const tick = Promise.withResolvers<void>();
		setTimeout(tick.resolve, 0);
		await tick.promise;
		const pending = live.link.next();
		const drained = live.controller.execute(live.main, { op: "status" }).then(() => null);
		const first = await Promise.race([pending.arrival, drained]);
		if (first === null) pending.cancel();
		return first;
	}
	private unexpected(expected: string, arrival: Arrival | null): void {
		const actual = arrival === null ? "the executor went idle" : arrival.kind === "refresh" ? "a refresh read" : `write ${arrival.effect}`;
		this.findings.push({ kind: "port", step: this.step, expected, actual });
	}
	private async expectRefresh(live: Live): Promise<(() => void) | null> {
		const arrival = await this.next(live);
		if (arrival?.kind === "refresh") return arrival.release;
		this.unexpected("a refresh read", arrival);
		return null;
	}
	private async expectWrite(live: Live, effect: EffectName): Promise<Answer | null> {
		const arrival = await this.next(live);
		if (arrival?.kind === "write" && arrival.effect === effect) return arrival.answer;
		this.unexpected(`write ${effect}`, arrival);
		return null;
	}
	private async expectIdle(live: Live): Promise<boolean> {
		const arrival = await this.next(live);
		if (arrival === null) return true;
		this.unexpected("the executor went idle", arrival);
		return false;
	}
	private async observe(): Promise<Observation | null> {
		if (!this.agenda) return null;
		const loaded = await createAgendaFiles(this.root).load(this.agenda);
		if (!loaded.ok) {
			this.findings.push({ kind: "error", step: this.step, message: `saved agenda: ${loaded.error.message}` });
			return null;
		}
		const executing: EffectName[] = [],
			ready: EffectName[] = [],
			foreign: string[] = [];
		const outcomes: Partial<Record<EffectName, Outcome>> = {};
		for (const effect of loaded.value.effects) {
			const action = effect.action;
			const name = action.kind === "createIssue" ? EFFECTS.find((item) => WRITES[item].title === action.title) : undefined;
			if (!name) {
				foreign.push(`${action.kind}:${effect.state.kind}`);
				continue;
			}
			switch (effect.state.kind) {
				case "ready":
					ready.push(name);
					break;
				case "executing":
					executing.push(name);
					break;
				case "confirmed":
				case "failed":
				case "uncertain":
					outcomes[name] = effect.state.kind;
					break;
				case "cancelled":
					foreign.push(`${name}:cancelled`);
					break;
			}
		}
		return {
			executing: executing.sort(),
			outcomes,
			ready: ready.sort(),
			toPerform: this.captured ? [this.captured.effect] : [],
			awaiting: [...(this.live?.link.awaiting.keys() ?? [])].sort(),
			inflight: [...this.record.inflight].sort(byRequest),
			replies: this.record.replies.map((item) => item.request).sort(byRequest),
			applied: { e1: this.record.applied("e1"), e2: this.record.applied("e2") },
			foreign,
		};
	}
	private async check(expected: ModelState): Promise<void> {
		const seen = await this.observe();
		if (!seen) return;
		const compare = (field: ProjectionField, want: string, got: string): void => {
			if (want !== got) this.findings.push({ kind: "projection", step: this.step, field, expected: want, actual: got });
		};
		compare("executing", names(expected.executing), names(seen.executing));
		compare("outcomes", settled(expected.outcomes), settled(seen.outcomes));
		compare("ready", names(expected.toMark), names(seen.ready));
		compare("toPerform", names(expected.toPerform), names(seen.toPerform));
		compare("awaiting", names(expected.awaiting), names(seen.awaiting));
		compare("inflight", sent(expected.inflight), sent(seen.inflight));
		compare("replies", sent(expected.replies), sent(seen.replies));
		compare("applied", counts(expected.applied), counts(seen.applied));
		compare("foreign", "[]", `[${seen.foreign.join(",")}]`);
		for (const effect of EFFECTS) {
			if (seen.applied[effect] > 1) this.findings.push({ kind: "safety", step: this.step, property: "atMostOnce", effect });
			if (seen.outcomes[effect] === "confirmed" && seen.applied[effect] === 0)
				this.findings.push({ kind: "safety", step: this.step, property: "confirmedIsShown", effect });
			if (seen.outcomes[effect] === "failed" && seen.applied[effect] > 0)
				this.findings.push({ kind: "safety", step: this.step, property: "failedIsNotShown", effect });
		}
	}
}

export async function replayWriteRecovery(trace: WriteTrace): Promise<ReplayReport> {
	const root = await mkdtemp(join(tmpdir(), "dispatch-write-recovery-"));
	const replay = new Replay(root);
	try {
		return await replay.run(trace);
	} finally {
		replay.abandon();
		await rm(root, { recursive: true, force: true });
	}
}
