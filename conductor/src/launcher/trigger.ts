import { stat } from "node:fs/promises";
import { type Ref, refKey, sameRef } from "../../../skills/gh-contract/src/contract/index.ts";
import { type RepoWorkspace, workspaceForRepo } from "../runtime/config.ts";
import { type LaunchTarget, launcherLinks, resolveTarget } from "./link.ts";

export type TriggerSettings = {
	readonly mode: "link" | "label";
	readonly labels: readonly string[];
	readonly associations: readonly string[];
	readonly workspaces: readonly RepoWorkspace[];
};

export type TriggerDecision =
	{ readonly kind: "launch"; readonly target: LaunchTarget } | { readonly kind: "ignored"; readonly reason: string };

type Snapshot = { readonly body: string; readonly labels: readonly string[] };
type Holds = { readonly kind: "holds"; readonly target: LaunchTarget } | { readonly kind: "missing"; readonly reason: string };

const ignored = (reason: string): TriggerDecision => ({ kind: "ignored", reason });

function labelMatches(snapshot: Snapshot, settings: TriggerSettings): boolean {
	if (settings.labels.length === 0) return snapshot.labels.length > 0;
	const wanted = new Set(settings.labels.map((l) => l.toLowerCase()));
	return snapshot.labels.some((l) => wanted.has(l.toLowerCase()));
}

async function linkedTarget(body: string, issue: Ref): Promise<Holds> {
	const reasons: string[] = [];
	for (const link of launcherLinks(body)) {
		const target = await resolveTarget({ pathname: link.pathname, search: link.search });
		if (!target.ok) {
			reasons.push(target.error.reason);
			continue;
		}
		if (!sameRef(target.value.issue, issue)) {
			reasons.push(`link targets ${target.value.reference}, not ${refKey(issue)}`);
			continue;
		}
		return { kind: "holds", target: target.value };
	}
	return { kind: "missing", reason: reasons.length > 0 ? reasons.join("; ") : `no launcher link for ${refKey(issue)}` };
}

async function workspaceTarget(issue: Ref, workspaces: readonly RepoWorkspace[]): Promise<Holds> {
	const cwd = workspaceForRepo(workspaces, issue.repo);
	if (cwd === null) return { kind: "missing", reason: `no repoWorkspaces mapping for ${issue.repo.owner}/${issue.repo.name}` };
	const info = await stat(cwd).catch(() => null);
	if (!info?.isDirectory()) return { kind: "missing", reason: `mapped workspace is not a directory: ${cwd}` };
	return { kind: "holds", target: { issue, reference: refKey(issue), cwd } };
}

async function holds(snapshot: Snapshot, issue: Ref, settings: TriggerSettings): Promise<Holds> {
	if (settings.mode === "link") return linkedTarget(snapshot.body, issue);
	if (!labelMatches(snapshot, settings)) {
		return { kind: "missing", reason: settings.labels.length > 0 ? `missing label in [${settings.labels.join(", ")}]` : "no label" };
	}
	const linked = await linkedTarget(snapshot.body, issue);
	if (linked.kind === "holds") return linked;
	const mapped = await workspaceTarget(issue, settings.workspaces);
	return mapped.kind === "holds" ? mapped : { kind: "missing", reason: `${linked.reason}; ${mapped.reason}` };
}

export async function decideIssuesEvent(payload: unknown, settings: TriggerSettings): Promise<TriggerDecision> {
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return ignored("payload must be an object");
	const ev = payload as Record<string, unknown>;
	const action = typeof ev.action === "string" ? ev.action : "";
	const rawIssue = typeof ev.issue === "object" && ev.issue !== null ? (ev.issue as Record<string, unknown>) : null;
	const rawRepo = typeof ev.repository === "object" && ev.repository !== null ? (ev.repository as Record<string, unknown>) : null;
	const rawOwner =
		rawRepo && typeof rawRepo.owner === "object" && rawRepo.owner !== null ? (rawRepo.owner as Record<string, unknown>) : null;
	if (
		rawIssue === null ||
		rawRepo === null ||
		rawOwner === null ||
		typeof rawIssue.number !== "number" ||
		typeof rawIssue.state !== "string" ||
		typeof rawIssue.author_association !== "string" ||
		typeof rawRepo.name !== "string" ||
		typeof rawOwner.login !== "string"
	) {
		return ignored("malformed GitHub issues payload");
	}
	const issue: Ref = { repo: { owner: rawOwner.login, name: rawRepo.name }, number: rawIssue.number };
	const labels = Array.isArray(rawIssue.labels)
		? rawIssue.labels
				.map((l) =>
					typeof l === "object" && l !== null && typeof (l as Record<string, unknown>).name === "string"
						? ((l as Record<string, unknown>).name as string)
						: "",
				)
				.filter((s) => s !== "")
		: [];
	const nowSnap: Snapshot = { body: typeof rawIssue.body === "string" ? rawIssue.body : "", labels };
	let before: Snapshot | null;
	switch (action) {
		case "opened":
		case "reopened":
			before = null;
			break;
		case "edited": {
			const changes = typeof ev.changes === "object" && ev.changes !== null ? (ev.changes as Record<string, unknown>) : null;
			const bodyChange =
				changes && typeof changes.body === "object" && changes.body !== null ? (changes.body as Record<string, unknown>) : null;
			before = { body: typeof bodyChange?.from === "string" ? bodyChange.from : nowSnap.body, labels };
			break;
		}
		case "labeled": {
			const added =
				typeof ev.label === "object" && ev.label !== null && typeof (ev.label as Record<string, unknown>).name === "string"
					? ((ev.label as Record<string, unknown>).name as string)
					: "";
			before = { body: nowSnap.body, labels: labels.filter((l) => l !== added) };
			break;
		}
		default:
			return ignored(`action ${action} does not start conductor`);
	}
	if (rawIssue.state !== "open") return ignored(`${refKey(issue)} is ${rawIssue.state}`);
	const assoc = rawIssue.author_association.toUpperCase();
	if (!settings.associations.some((a) => a.toUpperCase() === assoc)) {
		return ignored(`author association ${assoc} not allowed`);
	}
	const after = await holds(nowSnap, issue, settings);
	if (after.kind === "missing") return ignored(after.reason);
	if (before !== null && (await holds(before, issue, settings)).kind === "holds") {
		return ignored(`trigger already held before ${action}`);
	}
	return { kind: "launch", target: after.target };
}
