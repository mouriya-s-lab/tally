import { parseRepoReference, refKey, treeBufferBranch } from "./identity.ts";
import {
	DEFAULT_RISK_TIER,
	type DispatchMeta,
	describeMetaError,
	type ForkMode,
	type MetaError,
	parseDispatchMeta,
	type RiskTier,
} from "./meta.ts";
import type { ConveneInput, DeliveryMode, Entry, IssueRef, Repo, Result } from "./model.ts";

export type IssueState = "open" | "closed";
export type AgendaIssue = { readonly ref: IssueRef; readonly body: string; readonly state: IssueState };
export type OutsideIssue = { readonly ref: IssueRef; readonly state: IssueState };
export type AgendaSource = { readonly children: readonly AgendaIssue[]; readonly outside: readonly OutsideIssue[] };

export type DependencySource = "none" | "prose" | "meta" | "agreed";
export type AgendaNode = {
	readonly issue: IssueRef;
	readonly targetRepo: Repo;
	readonly state: IssueState;
	readonly meta: DispatchMeta | null;
	readonly tier: RiskTier;
	readonly dependsOn: readonly IssueRef[];
	readonly satisfiedOutside: readonly IssueRef[];
	readonly dependencySource: DependencySource;
	readonly level: number;
};
export type CompiledAgendaGraph = {
	readonly nodes: ReadonlyMap<string, AgendaNode>;
	readonly edges: ReadonlyMap<string, readonly string[]>;
	readonly order: readonly IssueRef[];
	readonly levels: readonly (readonly IssueRef[])[];
	readonly ready: readonly IssueRef[];
};
export type GraphDiagnostic =
	| { readonly kind: "duplicateIssue"; readonly issue: IssueRef }
	| { readonly kind: "invalidMeta"; readonly issue: IssueRef; readonly error: Exclude<MetaError, { kind: "stanceViolation" }> }
	| { readonly kind: "stanceViolation"; readonly issue: IssueRef; readonly path: string; readonly forkMode: ForkMode }
	| {
			readonly kind: "dependencyConflict";
			readonly issue: IssueRef;
			readonly prose: readonly IssueRef[];
			readonly meta: readonly IssueRef[];
	  }
	| { readonly kind: "danglingDependency"; readonly issue: IssueRef; readonly dependency: IssueRef }
	| { readonly kind: "openOutsideDependency"; readonly issue: IssueRef; readonly dependency: IssueRef }
	| { readonly kind: "cycle"; readonly members: readonly IssueRef[]; readonly path: readonly IssueRef[] };
export type ConveneOutcome =
	| { readonly kind: "ConveneReady"; readonly graph: CompiledAgendaGraph; readonly launch: readonly IssueRef[] }
	| { readonly kind: "ConveneEscalated"; readonly diagnostics: readonly GraphDiagnostic[]; readonly launch: readonly [] };

const REFERENCE = String.raw`(?:\`(?:[\w.-]+\/[\w.-]+)?#\d+\b\`|(?:[\w.-]+\/[\w.-]+)?#\d+\b)`;
const SEPARATOR = String.raw`(?:[ \t]*[,，、;；&][ \t]*(?:and[ \t]+)?|[ \t]+and[ \t]+|[ \t]+)`;
const DEPENDS_ON = new RegExp(
	String.raw`\bdepends[ \t]+on(?:\*\*)?(?:[ \t]*[:：](?:\*\*)?[ \t]*|[ \t]+)(${REFERENCE}(?:${SEPARATOR}${REFERENCE})*)`,
	"gi",
);
const ISSUE_REFERENCE = /(?:([\w.-]+)\/([\w.-]+))?#(\d+)\b/g;
const TARGET_REPO_LINE =
	/^[ \t]*(?:[-*][ \t]+)?(?:\*\*)?repo(?:\*\*)?[ \t]*(?:[:：](?:\*\*)?[ \t]*|[ \t]+)(?:`([^`\r\n]+)`|([^\s`\r\n]+))[ \t]*$/i;

export function issueKey(ref: IssueRef): string {
	return refKey(ref).toLowerCase();
}

function compareRefs(a: IssueRef, b: IssueRef): number {
	const left = `${a.repo.owner}/${a.repo.name}`.toLowerCase(),
		right = `${b.repo.owner}/${b.repo.name}`.toLowerCase();
	return left < right ? -1 : left > right ? 1 : a.number - b.number;
}

function unique(refs: readonly IssueRef[]): IssueRef[] {
	const seen = new Map<string, IssueRef>();
	for (const ref of refs) if (!seen.has(issueKey(ref))) seen.set(issueKey(ref), ref);
	return [...seen.values()].sort(compareRefs);
}

export function proseDependencies(body: string, repo: Repo): IssueRef[] {
	const refs: IssueRef[] = [];
	for (const clause of body.matchAll(DEPENDS_ON))
		for (const match of clause[1]!.matchAll(ISSUE_REFERENCE)) {
			const number = Number(match[3]);
			if (number >= 1) refs.push({ repo: match[1] && match[2] ? { owner: match[1], name: match[2] } : repo, number });
		}
	return unique(refs);
}

export function proseTargetRepo(body: string): Repo | null {
	for (const line of body.split(/\r?\n/)) {
		const match = TARGET_REPO_LINE.exec(line);
		const raw = match?.[1] ?? match?.[2];
		if (!raw) continue;
		const parsed = parseRepoReference(raw.trim());
		if (parsed.ok) return parsed.value;
	}
	return null;
}

function stronglyConnected(keys: readonly string[], edges: ReadonlyMap<string, readonly string[]>): string[][] {
	const index = new Map<string, number>(),
		low = new Map<string, number>(),
		stack: string[] = [],
		onStack = new Set<string>(),
		components: string[][] = [];
	const visit = (node: string): void => {
		index.set(node, index.size);
		low.set(node, index.get(node)!);
		stack.push(node);
		onStack.add(node);
		for (const next of edges.get(node) ?? []) {
			if (!index.has(next)) {
				visit(next);
				low.set(node, Math.min(low.get(node)!, low.get(next)!));
			} else if (onStack.has(next)) low.set(node, Math.min(low.get(node)!, index.get(next)!));
		}
		if (low.get(node) !== index.get(node)) return;
		const component: string[] = [];
		for (let member = stack.pop()!; ; member = stack.pop()!) {
			onStack.delete(member);
			component.push(member);
			if (member === node) break;
		}
		components.push(component);
	};
	for (const key of keys) if (!index.has(key)) visit(key);
	return components;
}

function cyclePath(start: string, members: ReadonlySet<string>, edges: ReadonlyMap<string, readonly string[]>): string[] {
	const previous = new Map<string, string>(),
		queue = [start];
	for (const current of queue)
		for (const next of edges.get(current) ?? []) {
			if (next === start) {
				const inner: string[] = [];
				for (let node = current; node !== start; node = previous.get(node)!) inner.push(node);
				return [start, ...inner.reverse(), start];
			}
			if (members.has(next) && !previous.has(next)) {
				previous.set(next, current);
				queue.push(next);
			}
		}
	throw new Error("A strongly connected component must lead back to its start");
}

export function compileAgendaDAG(source: AgendaSource): Result<CompiledAgendaGraph, GraphDiagnostic[]> {
	const diagnostics: GraphDiagnostic[] = [];
	const issues = new Map<string, AgendaIssue>();
	for (const child of source.children) {
		const key = issueKey(child.ref);
		if (issues.has(key)) diagnostics.push({ kind: "duplicateIssue", issue: child.ref });
		else issues.set(key, child);
	}
	const outside = new Map(source.outside.map((item) => [issueKey(item.ref), item] as const));
	const keys = [...issues.keys()].sort((a, b) => compareRefs(issues.get(a)!.ref, issues.get(b)!.ref));
	const position = new Map(keys.map((key, index) => [key, index] as const));
	const byPosition = (a: string, b: string) => position.get(a)! - position.get(b)!;
	const edges = new Map<string, string[]>();
	const drafts = new Map<string, Omit<AgendaNode, "level">>();
	for (const key of keys) {
		const issue = issues.get(key)!;
		const parsed = parseDispatchMeta(issue.body);
		if (!parsed.ok)
			for (const error of parsed.error)
				diagnostics.push(
					error.kind === "stanceViolation"
						? { kind: "stanceViolation", issue: issue.ref, path: error.path, forkMode: error.forkMode }
						: { kind: "invalidMeta", issue: issue.ref, error },
				);
		const meta = parsed.ok ? parsed.value : null;
		const prose = proseDependencies(issue.body, issue.ref.repo);
		const declared = meta?.dependsOn === undefined ? null : unique(meta.dependsOn.map((number) => ({ repo: issue.ref.repo, number })));
		if (
			declared &&
			prose.length &&
			(prose.length !== declared.length || prose.some((ref, index) => issueKey(ref) !== issueKey(declared[index]!)))
		)
			diagnostics.push({ kind: "dependencyConflict", issue: issue.ref, prose, meta: declared });
		const dependencySource: DependencySource = declared ? (prose.length ? "agreed" : "meta") : prose.length ? "prose" : "none";
		const inTree: IssueRef[] = [],
			satisfiedOutside: IssueRef[] = [];
		for (const dependency of unique([...prose, ...(declared ?? [])])) {
			const target = issues.get(issueKey(dependency)),
				external = outside.get(issueKey(dependency));
			if (target) inTree.push(target.ref);
			else if (!external) diagnostics.push({ kind: "danglingDependency", issue: issue.ref, dependency });
			else if (external.state === "open") diagnostics.push({ kind: "openOutsideDependency", issue: issue.ref, dependency });
			else satisfiedOutside.push(external.ref);
		}
		const targetRepo = meta?.target?.repo ?? proseTargetRepo(issue.body) ?? issue.ref.repo;
		edges.set(key, inTree.map(issueKey));
		drafts.set(key, {
			issue: issue.ref,
			targetRepo,
			state: issue.state,
			meta,
			tier: meta?.tier ?? DEFAULT_RISK_TIER,
			dependsOn: inTree,
			satisfiedOutside,
			dependencySource,
		});
	}
	const cycles = stronglyConnected(keys, edges)
		.filter((component) => component.length > 1 || edges.get(component[0]!)!.includes(component[0]!))
		.map((component) => {
			const members = [...component].sort(byPosition);
			return { members, path: cyclePath(members[0]!, new Set(members), edges) };
		})
		.sort((a, b) => byPosition(a.members[0]!, b.members[0]!));
	for (const cycle of cycles)
		diagnostics.push({
			kind: "cycle",
			members: cycle.members.map((key) => issues.get(key)!.ref),
			path: cycle.path.map((key) => issues.get(key)!.ref),
		});
	if (diagnostics.length) return { ok: false, error: diagnostics };
	const levels = new Map<string, number>(),
		order: string[] = [];
	const waiting = new Map(keys.map((key) => [key, edges.get(key)!.length] as const));
	const dependents = new Map<string, string[]>(keys.map((key) => [key, []]));
	for (const key of keys) for (const dependency of edges.get(key)!) dependents.get(dependency)!.push(key);
	const available = keys.filter((key) => waiting.get(key) === 0);
	while (available.length) {
		available.sort(byPosition);
		const key = available.shift()!;
		order.push(key);
		levels.set(key, Math.max(-1, ...edges.get(key)!.map((dependency) => levels.get(dependency)!)) + 1);
		for (const dependent of dependents.get(key)!) {
			waiting.set(dependent, waiting.get(dependent)! - 1);
			if (waiting.get(dependent) === 0) available.push(dependent);
		}
	}
	const nodes = new Map(keys.map((key) => [key, { ...drafts.get(key)!, level: levels.get(key)! }] as const));
	const depth = Math.max(-1, ...levels.values()) + 1;
	return {
		ok: true,
		value: {
			nodes,
			edges,
			order: order.map((key) => nodes.get(key)!.issue),
			levels: Array.from({ length: depth }, (_, level) =>
				order.filter((key) => levels.get(key) === level).map((key) => nodes.get(key)!.issue),
			),
			ready: order
				.map((key) => nodes.get(key)!)
				.filter((node) => node.state === "open" && node.dependsOn.every((ref) => nodes.get(issueKey(ref))!.state === "closed"))
				.map((node) => node.issue),
		},
	};
}

export function conveneOutcome(compiled: Result<CompiledAgendaGraph, readonly GraphDiagnostic[]>): ConveneOutcome {
	return compiled.ok
		? { kind: "ConveneReady", graph: compiled.value, launch: compiled.value.ready }
		: { kind: "ConveneEscalated", diagnostics: compiled.error, launch: [] };
}

export type MissingTarget = { readonly kind: "missingTarget"; readonly issue: IssueRef };

export function agendaConvene(
	parent: IssueRef | null,
	graph: CompiledAgendaGraph,
	defaultBase: (repo: Repo) => string | null,
	deliveryMode: DeliveryMode = "direct",
): Result<ConveneInput, MissingTarget> {
	const nodes = graph.order.map((ref) => graph.nodes.get(issueKey(ref))!);
	const short = (ref: IssueRef) => `${ref.repo.name}-${ref.number}`;
	const qualified = new Set(nodes.map((node) => short(node.issue).toLowerCase())).size !== nodes.length;
	const id = (ref: IssueRef) => (qualified ? `${ref.repo.owner}-${short(ref)}` : short(ref));
	const treeBase = deliveryMode === "tree" && parent !== null ? treeBufferBranch(parent) : null;
	const tickets: Entry[] = [];
	for (const node of nodes) {
		const base = node.meta?.target ? null : defaultBase(node.targetRepo);
		const target = node.meta?.target ?? (base === null ? null : { repo: node.targetRepo, base: treeBase ?? base });
		if (!target) return { ok: false, error: { kind: "missingTarget", issue: node.issue } };
		tickets.push({ id: id(node.issue), issue: node.issue, target, dependsOn: node.dependsOn.map(id), adoptPr: null });
	}
	return { ok: true, value: { op: "convene", parent, tickets } };
}

export function describeGraphDiagnostic(diagnostic: GraphDiagnostic): string {
	const show = (refs: readonly IssueRef[]) => refs.map(refKey).join(", ");
	switch (diagnostic.kind) {
		case "duplicateIssue":
			return `${refKey(diagnostic.issue)} appears more than once in the agenda tree`;
		case "invalidMeta":
			return `${refKey(diagnostic.issue)} has invalid dispatch:meta: ${describeMetaError(diagnostic.error)}`;
		case "stanceViolation":
			return `${refKey(diagnostic.issue)} ${diagnostic.path}: fork mode ${diagnostic.forkMode} would carry work history into a judge seat`;
		case "dependencyConflict":
			return `${refKey(diagnostic.issue)} prose depends on [${show(diagnostic.prose)}] but dispatch:meta declares [${show(diagnostic.meta)}]`;
		case "danglingDependency":
			return `${refKey(diagnostic.issue)} depends on ${refKey(diagnostic.dependency)}, which is neither in the agenda tree nor a known issue`;
		case "openOutsideDependency":
			return `${refKey(diagnostic.issue)} depends on ${refKey(diagnostic.dependency)}, which is outside the agenda tree and still open`;
		case "cycle":
			return `dependency cycle ${diagnostic.path.map(refKey).join(" -> ")}`;
	}
}
