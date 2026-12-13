import { createHash } from "node:crypto";
import { join } from "node:path";
import {
	type AgendaIssue,
	agendaConvene,
	compileAgendaDAG,
	describeGraphDiagnostic,
	issueKey,
	type OutsideIssue,
	proseDependencies,
	proseTargetRepo,
} from "../domain/dag.ts";
import { refKey } from "../domain/identity.ts";
import { parseDispatchMeta } from "../domain/meta.ts";
import type { Caller, DeliveryMode, IssueRef, IssueSnapshot, PortError, ReadonlyAgenda, Repo, Result } from "../domain/model.ts";
import type { CollisionEvidence } from "../ports/collision.ts";
import { captureSuspendedOverlay, describeCollisionError, scanActiveWorktreeCollisions } from "../ports/collision.ts";
import type { GitHubPort, HostPort, SeatMonitor } from "../ports/contracts.ts";
import { attentionItems, type HubItem, hubAttention } from "./attention.ts";
import type { DispatchController } from "./controller.ts";
import { runtimeErrorText } from "./error-text.ts";

export type AgendaRead = {
	readonly parent: IssueRef | null;
	readonly children: readonly AgendaIssue[];
	readonly outside: readonly OutsideIssue[];
	readonly defaultBranches: ReadonlyMap<string, string>;
};
export type AgendaReader = (issue: IssueRef) => Promise<Result<AgendaRead, string>>;
export type DriverPhase =
	| { readonly kind: "starting" }
	| { readonly kind: "ConveneEscalated"; readonly digest: string; readonly diagnostics: readonly string[] }
	| { readonly kind: "running"; readonly agenda: string }
	| { readonly kind: "finished"; readonly agenda: string };
export type DriverOptions = {
	readonly controller: DispatchController;
	readonly issue: IssueRef;
	readonly caller: Extract<Caller, { kind: "main" }>;
	readonly read: AgendaReader;
	readonly host: HostPort & SeatMonitor;
	readonly suspendedDir: string;
	readonly collisions: CollisionEvidence;
	readonly onTransition: (text: string) => void;
	readonly deliveryMode?: DeliveryMode;
	readonly now?: () => number;
};

function portText(error: PortError): string {
	return `${error.kind}: ${error.message}`;
}

function repoKey(repo: Repo): string {
	return `${repo.owner}/${repo.name}`.toLowerCase();
}

export function digestOf(lines: readonly string[]): string {
	return createHash("sha256")
		.update([...lines].sort().join("\n"))
		.digest("hex")
		.slice(0, 16);
}

export function githubAgendaReader(github: GitHubPort): AgendaReader {
	return async (issue) => {
		const root = await github.issue(issue);
		if (!root.ok) return { ok: false, error: `${refKey(issue)} is unreadable: ${portText(root.error)}` };
		const parent = root.value.children.length ? issue : null;
		const snapshots: IssueSnapshot[] = [];
		if (parent === null) snapshots.push(root.value);
		else
			for (const child of root.value.children) {
				const read = await github.issue(child);
				if (!read.ok) return { ok: false, error: `${refKey(child)} is unreadable: ${portText(read.error)}` };
				snapshots.push(read.value);
			}
		const children: AgendaIssue[] = snapshots.map((snapshot) => ({ ref: snapshot.ref, body: snapshot.body, state: snapshot.state }));
		const inTree = new Set(children.map((child) => issueKey(child.ref)));
		const wanted = new Map<string, IssueRef>();
		const repos = new Map<string, Repo>();
		const addRepo = (repo: Repo | null | undefined) => {
			if (repo && !repos.has(repoKey(repo))) repos.set(repoKey(repo), repo);
		};
		addRepo(parent?.repo);
		for (const child of children) {
			addRepo(child.ref.repo);
			addRepo(proseTargetRepo(child.body));
			const meta = parseDispatchMeta(child.body);
			if (meta.ok) addRepo(meta.value?.target?.repo);
			const declared = meta.ok && meta.value?.dependsOn ? meta.value.dependsOn.map((number) => ({ repo: child.ref.repo, number })) : [];
			for (const dependency of [...proseDependencies(child.body, child.ref.repo), ...declared])
				if (!inTree.has(issueKey(dependency))) wanted.set(issueKey(dependency), dependency);
		}
		const outside: OutsideIssue[] = [];
		for (const dependency of wanted.values()) {
			const read = await github.issue(dependency);
			if (read.ok) outside.push({ ref: read.value.ref, state: read.value.state });
		}
		const facts = await github.facts(
			{
				issues: [],
				prs: [],
				repos: [...repos.values()].map((repo) => ({ repo, bases: [] })),
				branches: [],
				commits: [],
				checkRuns: [],
				creations: [],
			},
			"agenda",
		);
		if (!facts.ok) return { ok: false, error: `repository defaults are unreadable: ${portText(facts.error)}` };
		return {
			ok: true,
			value: {
				parent,
				children,
				outside,
				defaultBranches: new Map(facts.value.repos.map((repo) => [repoKey(repo.repo), repo.defaultBranch] as const)),
			},
		};
	};
}

export class ProgrammaticDriver {
	private phase: DriverPhase = { kind: "starting" };
	private readonly suspending = new Set<string>();
	constructor(private readonly options: DriverOptions) {}
	current(): DriverPhase {
		return this.phase;
	}
	private enter(phase: DriverPhase, text: string): void {
		const changed = JSON.stringify(phase) !== JSON.stringify(this.phase);
		this.phase = phase;
		if (changed) this.options.onTransition(text);
	}
	hubItems(): HubItem[] {
		const items: HubItem[] =
			this.phase.kind === "ConveneEscalated" ? [{ kind: "convene", digest: this.phase.digest, diagnostics: this.phase.diagnostics }] : [];
		const agenda = this.options.controller.snapshot();
		if (agenda) items.push(...hubAttention(attentionItems(agenda, (ticketId, role) => this.options.host.active(ticketId, role))));
		return items;
	}
	async tick(): Promise<DriverPhase> {
		const agenda = this.options.controller.snapshot();
		if (agenda?.lifecycle === "completed") {
			this.enter({ kind: "finished", agenda: agenda.id }, `agenda ${agenda.id} finished`);
			return this.phase;
		}
		if (agenda?.lifecycle !== "active") {
			await this.attach();
			return this.phase;
		}
		this.enter({ kind: "running", agenda: agenda.id }, `agenda ${agenda.id} running`);
		await this.launchReady(agenda);
		await this.scanCollisions(agenda);
		await this.finishIfSettled();
		return this.phase;
	}
	private escalate(diagnostics: readonly string[]): void {
		const digest = digestOf(diagnostics);
		this.enter(
			{ kind: "ConveneEscalated", digest, diagnostics },
			`ConveneEscalated ${digest}: ${diagnostics.length} graph diagnostic(s), no seat started`,
		);
	}
	private async attach(): Promise<void> {
		const { controller, caller } = this.options;
		const saved = await controller.startup(caller);
		if (!saved.ok) return this.escalate([runtimeErrorText(saved.error)]);
		if (saved.value.length === 1) {
			const resumed = await controller.execute(caller, { op: "resume", agenda: saved.value[0]! });
			if (!resumed.ok) return this.escalate([runtimeErrorText(resumed.error)]);
			this.enter({ kind: "running", agenda: saved.value[0]! }, `resumed agenda ${saved.value[0]!}`);
			return;
		}
		if (saved.value.length > 1) return this.escalate([`${saved.value.length} saved active agendas claim ${refKey(this.options.issue)}`]);
		const read = await this.options.read(this.options.issue);
		if (!read.ok) return this.escalate([read.error]);
		const compiled = compileAgendaDAG({ children: read.value.children, outside: read.value.outside });
		if (!compiled.ok) return this.escalate(compiled.error.map(describeGraphDiagnostic));
		const defaults = read.value.defaultBranches;
		let deliveryMode: DeliveryMode = this.options.deliveryMode ?? "direct";
		if (this.options.deliveryMode === undefined && typeof controller.workflowDeliveryMode === "function") {
			const mode = await controller.workflowDeliveryMode();
			if (!mode.ok) return this.escalate([runtimeErrorText(mode.error)]);
			deliveryMode = mode.value;
		}
		const convene = agendaConvene(read.value.parent, compiled.value, (repo) => defaults.get(repoKey(repo)) ?? null, deliveryMode);
		if (!convene.ok)
			return this.escalate([
				`${refKey(convene.error.issue)} has no target branch: add a dispatch:meta target or make the repository readable`,
			]);
		const convened = await controller.execute(caller, convene.value);
		if (!convened.ok) return this.escalate([runtimeErrorText(convened.error)]);
		const attached = controller.snapshot();
		if (attached)
			this.enter({ kind: "running", agenda: attached.id }, `convened agenda ${attached.id} with ${convene.value.tickets.length} ticket(s)`);
		if (attached) await this.launchReady(attached);
	}
	private async launchReady(agenda: ReadonlyAgenda): Promise<void> {
		const { controller, caller, host } = this.options;
		for (const item of attentionItems(agenda, (ticketId, role) => host.active(ticketId, role))) {
			if (item.kind !== "launch") continue;
			const launched = await controller.execute(caller, { op: "launch", ticketId: item.ticket });
			this.options.onTransition(
				launched.ok ? `launched ${item.ticket}` : `launch ${item.ticket} refused: ${runtimeErrorText(launched.error)}`,
			);
		}
	}
	private async finishIfSettled(): Promise<void> {
		const { controller, caller, host } = this.options;
		const agenda = controller.snapshot();
		if (!agenda || !attentionItems(agenda, (ticketId, role) => host.active(ticketId, role)).some((item) => item.kind === "finish")) return;
		const summary = `Dispatch finished ${refKey(this.options.issue)} without a model turn: ${agenda.tickets
			.map((ticket) => `${ticket.id} ${ticket.terminal?.kind ?? ticket.state}`)
			.join(", ")}.`;
		const finished = await controller.execute(caller, { op: "finish", summary });
		if (!finished.ok) {
			this.options.onTransition(`finish refused: ${runtimeErrorText(finished.error)}`);
			return;
		}
		this.enter({ kind: "finished", agenda: agenda.id }, `agenda ${agenda.id} finished`);
	}
	private async scanCollisions(agenda: ReadonlyAgenda): Promise<void> {
		const now = (this.options.now ?? Date.now)();
		const work = this.options.host
			.seats()
			.filter(
				(seat) =>
					seat.seat === "work" && seat.worktree !== null && seat.base !== null && !this.suspending.has(`${seat.ticketId}:${seat.revision}`),
			);
		if (work.length < 2) return;
		const scan = await scanActiveWorktreeCollisions(
			work.map((seat) => ({
				ticketId: seat.ticketId,
				role: seat.role,
				revision: seat.revision,
				state: seat.state,
				startedAt: seat.startedAt,
				worktree: seat.worktree!,
				base: seat.base!,
			})),
			{ at: now, evidence: this.options.collisions },
		);
		if (!scan.ok) {
			this.options.onTransition(`collision scan failed: ${describeCollisionError(scan.error)}`);
			return;
		}
		const conflicts =
			this.options.collisions === "merge-probes"
				? scan.value.merges.flatMap((merge) =>
						merge.probe.kind === "conflict" ? [{ leader: merge.leader, follower: merge.follower, paths: merge.probe.paths }] : [],
					)
				: scan.value.report.collisions;
		for (const conflict of conflicts) {
			const seat = work.find((item) => item.ticketId === conflict.follower);
			const manifest = scan.value.report.suspended.find((item) => item.ticketId === conflict.follower);
			if (!seat || !manifest || this.suspending.has(`${seat.ticketId}:${seat.revision}`)) continue;
			this.suspending.add(`${seat.ticketId}:${seat.revision}`);
			const overlay = join(this.options.suspendedDir, agenda.id, `${seat.ticketId}-r${seat.revision}`);
			const captured = await captureSuspendedOverlay(seat.worktree!, overlay, {
				ticketId: seat.ticketId,
				role: seat.role,
				revision: seat.revision,
				resumeState: seat.state,
				base: manifest.base,
				leader: conflict.leader,
				conflictPaths: [...conflict.paths],
				suspendedAt: now,
			});
			if (!captured.ok) {
				this.options.onTransition(`overlay capture for ${seat.ticketId} failed: ${describeCollisionError(captured.error)}`);
				continue;
			}
			const suspended = await this.options.controller.suspend({
				ticketId: seat.ticketId,
				revision: seat.revision,
				role: seat.role,
				leader: conflict.leader,
				conflictPaths: [...conflict.paths],
				overlay,
			});
			this.options.onTransition(
				suspended.ok
					? `${seat.ticketId} SuspendedOnGraph behind ${conflict.leader} on ${conflict.paths.join(", ")}`
					: `suspending ${seat.ticketId} refused: ${runtimeErrorText(suspended.error)}`,
			);
		}
	}
}
