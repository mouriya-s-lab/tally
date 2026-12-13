import { contains, repoKey, sameRef, sameRepo, targetHead } from "../domain/identity.ts";
import type {
	ConveneInput,
	DeepReadonly,
	EffectAction,
	EffectResult,
	Facts,
	IssueRef,
	PortError,
	PortInput,
	PrRef,
	ReadonlyAgenda,
	Repo,
	Result,
	SourceScope,
	Target,
} from "../domain/model.ts";
import type { GitHubPort } from "../ports/contracts.ts";

export type SourceReceipt = { effectId: string; result: EffectResult };
export function createSourceReader(github: GitHubPort) {
	return {
		async read(
			state: ReadonlyAgenda | null,
			operation: PortInput | null,
			cause: string,
			receipt?: SourceReceipt,
		): Promise<Result<Facts, PortError>> {
			const scope: SourceScope = {
				issues: [],
				prs: [],
				repos: [],
				branches: [],
				commits: [],
				checkRuns: [],
				creations: [],
				maintenanceIntents: [],
			};
			function repo(value: Repo): void {
				if (!scope.repos.some((item) => sameRepo(item.repo, value))) scope.repos.push({ repo: value, bases: [] });
			}
			function target(value: Target): void {
				repo(value.repo);
				const item = scope.repos.find((item) => sameRepo(item.repo, value.repo));
				if (item && !item.bases.includes(value.base)) item.bases.push(value.base);
			}
			function issue(value: IssueRef): void {
				repo(value.repo);
				if (!scope.issues.some((item) => sameRef(item, value))) scope.issues.push(value);
			}
			function pr(value: PrRef): void {
				repo(value.repo);
				if (!scope.prs.some((item) => sameRef(item, value))) scope.prs.push(value);
			}
			function branch(value: Repo, name: string): void {
				repo(value);
				if (!scope.branches.some((item) => sameRepo(item.repo, value) && item.name === name)) scope.branches.push({ repo: value, name });
			}
			function action(value: DeepReadonly<EffectAction>): void {
				switch (value.kind) {
					case "publishPr":
						issue(value.issue);
						target(value.target);
						branch(value.headRepo, value.branch);
						if (value.pr) pr(value.pr);
						break;
					case "merge":
						issue(value.issue);
						target(value.target);
						pr(value.pr);
						break;
					case "setIssueState":
					case "replaceBody":
					case "comment":
					case "setProjectField":
					case "requestAnswer":
						issue(value.issue);
						break;
					case "createIssue":
						repo(value.repo);
						break;
					case "attachChild":
						issue(value.parent);
						issue(value.child);
						break;
					case "rerunChecks":
						pr(value.pr);
						scope.checkRuns.push({ repo: value.repo, runId: value.workflowRunId });
						break;
					case "runCheck":
						if (value.workspace.kind === "base") target(value.workspace.target);
						else if (value.workspace.kind === "commit") repo(value.workspace.repo);
						break;
					case "runCommand":
						if (value.issue) issue(value.issue);
						if (value.pr) pr(value.pr);
						if (value.target) target(value.target);
						if (value.workspace.kind === "base") target(value.workspace.target);
						else if (value.workspace.kind === "commit") repo(value.workspace.repo);
						break;
				}
			}
			function result(value: EffectResult): void {
				switch (value.kind) {
					case "published":
					case "merged":
						pr(value.pr);
						break;
					case "created":
					case "bodyReplaced":
					case "issueState":
					case "commented":
					case "projectFieldSet":
					case "answerRequested":
						issue(value.issue);
						break;
					case "attached":
						issue(value.parent);
						issue(value.child);
						break;
					case "rerun":
						repo(value.repo);
						break;
					case "checked":
					case "command":
						break;
				}
			}
			if (state) {
				if (state.parent) issue(state.parent);
				for (const ticket of state.tickets) {
					issue(ticket.issue);
					target(ticket.target);
					if (ticket.pr) {
						branch(ticket.pr.headRepo, ticket.pr.branch);
						if (ticket.pr.ref) pr(ticket.pr.ref);
					}
					if (ticket.terminal?.kind === "merged") pr(ticket.terminal.pr);
				}
				for (const effect of state.effects) {
					if (effect.state.kind === "cancelled") continue;
					action(effect.action);
					if (effect.state.kind === "confirmed") {
						result(effect.state.result);
						if (effect.action.kind === "publishPr" && effect.action.pr === null && effect.state.result.kind === "published")
							scope.maintenanceIntents?.push({ kind: "systemCreated", pr: effect.state.result.pr, effectId: effect.id });
					}
				}
			}
			if (operation?.op === "convene") {
				const input: ConveneInput = operation;
				if (input.parent) issue(input.parent);
				for (const entry of input.tickets) {
					issue(entry.issue);
					target(entry.target);
					if (entry.adoptPr) pr(entry.adoptPr);
				}
			}
			if (operation?.op === "submit") {
				const ticket = state?.tickets.find((ticket) => ticket.id === operation.ticketId);
				if (ticket) branch(ticket.pr?.headRepo ?? ticket.target.repo, operation.branch);
			}
			if (operation?.op === "resolve") {
				if (operation.adoptPr) pr(operation.adoptPr);
				if (operation.target) target(operation.target);
				for (const entry of operation.add ?? []) {
					issue(entry.issue);
					target(entry.target);
					if (entry.adoptPr) pr(entry.adoptPr);
				}
				for (const value of operation.actions ?? []) action(value);
			}
			if (receipt) {
				result(receipt.result);
				const effect = state?.effects.find((effect) => effect.id === receipt.effectId);
				if (effect?.action.kind === "publishPr" && effect.action.pr === null && receipt.result.kind === "published")
					scope.maintenanceIntents?.push({ kind: "systemCreated", pr: receipt.result.pr, effectId: effect.id });
			}
			if (state)
				for (const effect of state.effects) {
					if (
						effect.action.kind === "publishPr" &&
						effect.action.pr === null &&
						effect.state.kind !== "confirmed" &&
						effect.state.kind !== "cancelled"
					) {
						const candidates = await github.openPrsByHead(effect.action.headRepo, effect.action.branch, effect.action.target);
						if (!candidates.ok) return candidates;
						for (const candidate of candidates.value) pr(candidate.ref);
					}
				}
			const initial = await github.facts(scope, cause);
			if (!initial.ok) return initial;
			let facts = initial.value;
			const parent = state?.parent ?? (operation?.op === "convene" ? operation.parent : null);
			const children = parent ? (facts.issues.find((item) => sameRef(item.ref, parent))?.children ?? []) : [];
			if (children.some((child) => !scope.issues.some((item) => sameRef(item, child)))) {
				for (const child of children) issue(child);
				const expanded = await github.facts(scope, `${cause}:children`);
				if (!expanded.ok) return expanded;
				facts = expanded.value;
				if (
					parent &&
					facts.issues
						.find((item) => sameRef(item.ref, parent))
						?.children.some((child) => !facts.issues.some((item) => sameRef(item.ref, child)))
				)
					return { ok: false, error: { kind: "unavailable", message: "Parent children changed during the complete read" } };
			}
			async function observeCommit(repository: Repo, ancestor: string | null, descendant: string | null): Promise<Result<null, PortError>> {
				if (
					ancestor &&
					descendant &&
					!facts.commits.some((item) => sameRepo(item.repo, repository) && item.ancestor === ancestor && item.descendant === descendant)
				) {
					const contained = await github.contains(repository, ancestor, descendant);
					if (!contained.ok) return contained;
					facts.commits.push({ repo: repository, ancestor, descendant, result: contained.value });
				}
				return { ok: true, value: null };
			}
			const mayEvaluateParentLanding =
				parent !== null &&
				(state === null ||
					state.closure !== null ||
					operation?.op === "convene" ||
					state.tickets.every((ticket) => {
						if (ticket.state === "Unimplemented" || ticket.state === "Replaced") return true;
						if (state.workflow.ticket.states[ticket.state]?.kind === "final") return true;
						if (operation && "ticketId" in operation && operation.ticketId === ticket.id) return true;
						if (operation?.op === "resolve" && operation.remove?.includes(ticket.id)) return true;
						if (ticket.state === "Escalated") return false;
						return state.workflow.ticket.states[ticket.state]?.kind !== "work";
					}));
			const queriedLanding = new Set<string>();
			async function observeMerge(target: Target, merge: string | null): Promise<Result<null, PortError>> {
				const head = targetHead(facts, target);
				const compared = await observeCommit(target.repo, merge, head);
				if (!compared.ok || !merge) return compared;
				const repoSnap = facts.repos.find((item) => sameRepo(item.repo, target.repo));
				if (!repoSnap || target.base === repoSnap.defaultBranch) return { ok: true, value: null };
				const inTarget = head !== null && contains(facts, target.repo, merge, head);
				if (inTarget && !mayEvaluateParentLanding) return { ok: true, value: null };
				const direct = await observeCommit(target.repo, merge, repoSnap.defaultHead);
				if (!direct.ok) return direct;
				if (!contains(facts, target.repo, merge, repoSnap.defaultHead)) {
					if (github.mergedPrsByHead) {
						const key = `${repoKey(target.repo).toLowerCase()}:${target.base}:${repoSnap.defaultBranch}`;
						if (!queriedLanding.has(key)) {
							const fetched = await github.mergedPrsByHead(target.repo, target.base, {
								repo: target.repo,
								base: repoSnap.defaultBranch,
							});
							if (!fetched.ok) return fetched;
							queriedLanding.add(key);
							for (const landingPr of fetched.value)
								if (!facts.prs.some((item) => sameRef(item.ref, landingPr.ref))) facts.prs.push(landingPr);
						}
					}
					for (const landingPr of facts.prs) {
						if (
							landingPr.state.kind === "merged" &&
							sameRepo(landingPr.headRepo, target.repo) &&
							landingPr.headBranch === target.base &&
							sameRepo(landingPr.target.repo, target.repo) &&
							landingPr.target.base === repoSnap.defaultBranch
						) {
							const inLanding = await observeCommit(target.repo, merge, landingPr.head);
							if (!inLanding.ok) return inLanding;
							const inDefault = await observeCommit(target.repo, landingPr.state.sha, repoSnap.defaultHead);
							if (!inDefault.ok) return inDefault;
						}
					}
				}
				return { ok: true, value: null };
			}
			if (state)
				for (const ticket of state.tickets) {
					const resolution = operation?.op === "resolve" && operation.ticketId === ticket.id ? operation : null;
					const reference = resolution?.adoptPr !== undefined ? resolution.adoptPr : ticket.pr?.ref;
					const observed = reference ? facts.prs.find((pr) => sameRef(pr.ref, reference)) : undefined;
					const merge =
						observed?.state.kind === "merged"
							? observed.state.sha
							: resolution?.adoptPr === null
								? null
								: ticket.terminal?.kind === "merged"
									? ticket.terminal.mergeSha
									: null;
					const effectiveTarget = resolution?.target ?? ticket.target;
					const compared = await observeMerge(effectiveTarget, merge);
					if (!compared.ok) return compared;
				}
			const entries = operation?.op === "convene" ? operation.tickets : operation?.op === "resolve" ? (operation.add ?? []) : [];
			for (const entry of entries) {
				const observed = entry.adoptPr ? facts.prs.find((pr) => sameRef(pr.ref, entry.adoptPr!)) : undefined;
				const compared = await observeMerge(entry.target, observed?.state.kind === "merged" ? observed.state.sha : null);
				if (!compared.ok) return compared;
			}
			if (state)
				for (const effect of state.effects) {
					if (effect.action.kind !== "createIssue" || effect.state.kind === "cancelled") continue;
					const created = await github.issuesCreatedSince(effect.action.repo, state.convenedAt);
					if (!created.ok) return created;
					for (const candidate of created.value)
						if (
							candidate.actor.toLowerCase() === facts.viewer.toLowerCase() &&
							candidate.title === effect.action.title &&
							candidate.body === effect.action.body &&
							!facts.createdIssues.some((item) => sameRef(item.issue, candidate.issue))
						)
							facts.createdIssues.push(candidate);
				}
			return { ok: true, value: facts };
		},
	};
}
