import { refKey } from "../../../skills/gh-contract/src/contract/index.ts";
import type { ItemRecord, ItemStage, SeatRole, StepAttempt, StuckSteps, TransitRecord, TransitStage } from "./types.ts";

export const STUCK_BEFORE_TAKEOVER = 3;
const STUCK_REASONS_KEPT = 5;

type StepRecord = Pick<ItemRecord | TransitRecord, "stuck" | "unpublished" | "takeover">;

export function stepOf(stage: ItemStage | TransitStage): StepAttempt | null {
	switch (stage.kind) {
		case "implementing":
		case "publishing":
			return { role: "deliver", subject: "" };
		case "reviewing":
		case "reviewing_evidence":
			return { role: "review", subject: "" };
		case "resolving_conflicts":
			return { role: "conflict_fix", subject: refKey(stage.pr) };
		case "fixing_ci":
			return { role: "ci_fix", subject: "" };
		case "preparing_environment":
			return { role: "env_prep", subject: "" };
		case "collecting_evidence":
			return { role: "acceptance", subject: "" };
		case "pending_deps":
		case "waiting_mergeable":
		case "waiting_external_deps":
		case "landing":
		case "merged_to_transit":
		case "waiting_items":
		case "opening_transit_prs":
		case "syncing_transit_prs":
		case "beginning_queue_transaction":
		case "releasing_queue_transaction":
		case "waiting_ci":
		case "replaying_evidence":
		case "publishing_evidence":
		case "waiting_merge_queue":
		case "done":
		case "blocked":
			return null;
	}
}

export function stuckCount(stuck: StuckSteps, role: SeatRole): number {
	return stuck[role]?.count ?? 0;
}

export function addStuck(stuck: StuckSteps, role: SeatRole, reason: string): StuckSteps {
	const reasons = [...(stuck[role]?.reasons ?? []), reason].slice(-STUCK_REASONS_KEPT);
	return { ...stuck, [role]: { count: stuckCount(stuck, role) + 1, reasons } };
}

export function clearStuck(stuck: StuckSteps, roles: readonly SeatRole[]): StuckSteps {
	if (!roles.some((role) => role in stuck)) return stuck;
	return Object.fromEntries(Object.entries(stuck).filter(([role]) => !roles.some((cleared) => cleared === role)));
}

export function leadTakesOver(record: StepRecord, role: SeatRole): boolean {
	const canContinue = record.unpublished === undefined || record.takeover?.role === role;
	return canContinue && stuckCount(record.stuck, role) >= STUCK_BEFORE_TAKEOVER;
}

export function takeoverFailed(stuck: StuckSteps, role: SeatRole, reason: string): string {
	return `${role} 已被卡 ${stuckCount(stuck, role)} 次，主席位接手后仍未完成：${reason}`;
}

export type Successor = { readonly when: string; readonly to: SeatRole | "conductor"; readonly does: string };

type StepScope = { readonly work: string; readonly doneWhen: string; readonly next: readonly Successor[] };

export type TakeoverStep =
	{ readonly role: Exclude<SeatRole, "lead" | "review"> } | { readonly role: "review"; readonly of: "pull_request" | "evidence" };

function stepScope(step: TakeoverStep): StepScope {
	switch (step.role) {
		case "deliver":
			return {
				work: "Implement this one issue, or fix what the last review or rebase found, and deliver it on its PR.",
				doneWhen: "The work is on the PR of this issue and `tally_submit` is accepted.",
				next: [{ when: "after `tally_submit`", to: "review", does: "reviews the diff of the PR" }],
			};
		case "review":
			return step.of === "pull_request"
				? {
						work: "Review the diff of this one PR. Judge it from the diff and the issue, whoever wrote it.",
						doneWhen: "`tally_verdict` is accepted.",
						next: [
							{ when: "on PASS", to: "conductor", does: "lands the PR on the transit branch" },
							{ when: "on FAIL", to: "deliver", does: "fixes the findings" },
						],
					}
				: {
						work: "Review this one published evidence pack. Judge it from the pack and the issue, whoever captured it.",
						doneWhen: "`tally_verdict` is accepted.",
						next: [
							{ when: "on PASS", to: "conductor", does: "lands the transit branch" },
							{ when: "on FAIL", to: "acceptance", does: "captures the rejected results again" },
						],
					};
		case "ci_fix":
			return {
				work: "Find the cause of this CI failure and file one fix issue per independent cause.",
				doneWhen: "Every cause has a fix issue and `tally_submit` is accepted.",
				next: [{ when: "after `tally_submit`", to: "deliver", does: "implements each filed fix issue" }],
			};
		case "conflict_fix":
			return {
				work: "Resolve the merge conflict of this one transit PR on its own branch.",
				doneWhen: "The rebased branch is pushed and `tally_submit` is accepted.",
				next: [
					{ when: "when CI passes", to: "env_prep", does: "prepares the test environment" },
					{ when: "when CI fails", to: "ci_fix", does: "files the fix issues" },
				],
			};
		case "env_prep":
			return {
				work: "Make the test environment usable for the current transit HEAD.",
				doneWhen: "Every entry the evidence needs answers on this HEAD and `tally_submit` is accepted.",
				next: [{ when: "after `tally_submit`", to: "acceptance", does: "captures the evidence" }],
			};
		case "acceptance":
			return {
				work: "Capture the missing evidence on the current transit HEAD.",
				doneWhen: "The evidence is complete and `tally_submit` is accepted.",
				next: [{ when: "after conductor publishes the evidence pack", to: "review", does: "reviews the evidence pack" }],
			};
	}
}

export type Takeover = {
	readonly step: TakeoverStep;
	readonly targetKey: string;
	readonly writableBranch: string | null;
	readonly tools: readonly string[];
	readonly stuck: readonly string[];
	readonly work: string;
	readonly doneWhen: string;
	readonly next: readonly (Successor & { readonly executor: string })[];
};

export function planTakeover(input: {
	readonly step: TakeoverStep;
	readonly targetKey: string;
	readonly writableBranch: string | null;
	readonly tools: readonly string[];
	readonly stuck: StuckSteps;
	readonly executorOf: (role: SeatRole) => string;
}): Takeover {
	const { step, targetKey, writableBranch, tools, stuck, executorOf } = input;
	const { work, doneWhen, next } = stepScope(step);
	return {
		step,
		targetKey,
		writableBranch,
		tools,
		stuck: stuck[step.role]?.reasons ?? [],
		work,
		doneWhen,
		next: next.map((successor) => ({
			...successor,
			executor: successor.to === "conductor" ? "conductor" : executorOf(successor.to),
		})),
	};
}

export function describeTakeover(takeover: Takeover): string {
	const { step, targetKey, writableBranch, tools, stuck, work, doneWhen, next } = takeover;
	return [
		"## Lead Takeover",
		"",
		`You are the lead agent of this tree. The \`${step.role}\` seats got stuck on this step, so conductor gives you this one step. Do it yourself under the protocol above; its rules and limits apply to you unchanged.`,
		"",
		"### Scope",
		"",
		`- Target: \`${targetKey}\``,
		`- Work: ${work}`,
		`- Branch you may change: ${writableBranch === null ? "none, the checkout is read-only" : `\`${writableBranch}\``}`,
		`- Tools: ${tools.map((tool) => `\`${tool}\``).join(", ")}`,
		`- Done when: ${doneWhen}`,
		"- Everything else is outside this scope: other issues, other branches, and the steps before and after this one.",
		"",
		"### Next",
		"",
		...next.map(({ when, to, does, executor }) => `- ${when}: ${to === "conductor" ? "conductor" : `\`${to}\` (${executor})`} ${does}`),
		"",
		"Write your handoff for that next party. Do not do its step.",
		"",
		"### Why the earlier seats got stuck",
		"",
		...stuck.map((reason) => `- ${reason.replaceAll("\n", "\n  ")}`),
		"",
		"Find the cause before you repeat what they tried. When the step cannot be done here, call `tally_escalate` where it is offered: the problem then returns to your problem list.",
	].join("\n");
}
