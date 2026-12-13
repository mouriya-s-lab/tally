import { z } from "@oh-my-pi/omptype/zod";
import { refKey } from "../domain/identity.ts";
import type { GhcCheck, GhcDiagnostic, GhcGateFacts, GhcProbe, IssueRef, PrRef, Sha, TreeGhcGateFacts } from "../domain/model.ts";
import { type CommandOutput, type CommandRunner, spawnCommand } from "./tern-omp-host.ts";

export type GhcOutcome =
	| { readonly kind: "passing" }
	| { readonly kind: "failing"; readonly diagnostics: readonly GhcDiagnostic[] }
	| { readonly kind: "unknown"; readonly reason: string };
export type GhcGatePort = {
	probe(probe: GhcProbe): Promise<GhcGateFacts>;
	probeTreePrLint?(pr: PrRef, head: Sha): Promise<GhcGateFacts>;
	probeTree?(root: IssueRef): Promise<TreeGhcGateFacts>;
};
export type GhcGateOptions = { readonly exec?: CommandRunner; readonly ghc?: string };

export const MERGE_READY_WHERE_JUDGED_ELSEWHERE: readonly string[] = ["review", "checks", "pr", "evidence"];

const envelopeSchema = z.object({
	ok: z.boolean(),
	summary: z.string(),
	reasons: z.array(z.string()),
	data: z
		.object({ diagnostics: z.array(z.object({ severity: z.string(), where: z.string(), message: z.string() })).optional() })
		.optional(),
});

function parseGhcOutput(check: GhcCheck, output: CommandOutput, stripJudgedElsewhere: boolean): GhcOutcome {
	let json: unknown = null;
	try {
		json = JSON.parse(output.stdout);
	} catch {
		json = null;
	}
	const envelope = envelopeSchema.safeParse(json);
	const detail = envelope.success ? envelope.data.summary : (output.stderr || output.stdout).trim().split("\n", 1)[0] || "no output";
	if (check === "evidence" && output.exitCode === 2) {
		const rawText = [envelope.success ? envelope.data.summary : "", output.stderr, output.stdout].join("\n");
		if (rawText.includes("无代码变更")) return { kind: "passing" };
	}
	if (output.exitCode !== 0 && output.exitCode !== 1)
		return { kind: "unknown", reason: `ghc ${check} exited ${output.exitCode}: ${detail}` };
	if (!envelope.success) return { kind: "unknown", reason: `ghc ${check} printed no JSON envelope: ${detail}` };
	if (output.exitCode === 0) return { kind: "passing" };
	const errors: GhcDiagnostic[] = (envelope.data.data?.diagnostics ?? [])
		.filter((item) => item.severity === "error")
		.map((item) => ({ check, where: item.where || check, message: item.message || envelope.data.summary || check }));
	const blocking =
		stripJudgedElsewhere && check === "mergeReady"
			? errors.filter((item) => !MERGE_READY_WHERE_JUDGED_ELSEWHERE.includes(item.where))
			: errors;
	if (blocking.length) return { kind: "failing", diagnostics: blocking };
	if (errors.length && stripJudgedElsewhere) return { kind: "passing" };
	const reasons = envelope.data.reasons.filter((reason) => reason.trim()).map((reason) => ({ check, where: check, message: reason }));
	return {
		kind: "failing",
		diagnostics: reasons.length ? reasons : [{ check, where: check, message: envelope.data.summary || `ghc ${check} failed` }],
	};
}

export function ghcOutcome(check: GhcCheck, output: CommandOutput): GhcOutcome {
	return parseGhcOutput(check, output, true);
}

export function ghcTreeOutcome(output: CommandOutput): GhcOutcome {
	return parseGhcOutput("mergeReady", output, false);
}

function combineOutcomes(outcomes: readonly GhcOutcome[]): GhcGateFacts["result"] {
	const diagnostics = outcomes.flatMap((outcome) => (outcome.kind === "failing" ? outcome.diagnostics : []));
	const unknown = outcomes.flatMap((outcome) => (outcome.kind === "unknown" ? [outcome.reason] : []));
	return diagnostics.length
		? { kind: "failing", diagnostics }
		: unknown.length
			? { kind: "unknown", reason: unknown.join("; ") }
			: { kind: "passing" };
}

export function ghcGate(probe: GhcProbe, outcomes: readonly GhcOutcome[]): GhcGateFacts {
	return {
		pr: probe.pr,
		head: probe.head,
		result: combineOutcomes(outcomes),
	};
}

export function createGhcGate(options: GhcGateOptions = {}): GhcGatePort {
	const exec = options.exec ?? spawnCommand;
	const ghc = options.ghc ?? "ghc";
	return {
		async probe(probe) {
			const pr = refKey(probe.pr);
			const commands: readonly (readonly [GhcCheck, readonly string[]])[] = [
				["lint", [ghc, "lint", pr, "--json"]],
				["evidence", [ghc, "ev", "check", pr, "--json"]],
				["mergeReady", [ghc, "merge-ready", pr, "--issue", refKey(probe.issue), "--head", probe.head, "--json"]],
			];
			return ghcGate(probe, await Promise.all(commands.map(async ([check, argv]) => ghcOutcome(check, await exec(argv)))));
		},
		async probeTreePrLint(pr, head) {
			const outcome = ghcOutcome("lint", await exec([ghc, "lint", refKey(pr), "--json"]));
			return { pr, head, result: combineOutcomes([outcome]) };
		},
		async probeTree(root) {
			const outcome = ghcTreeOutcome(await exec([ghc, "merge-ready", refKey(root), "--tree", "--json"]));
			return { root, result: combineOutcomes([outcome]) };
		},
	};
}
