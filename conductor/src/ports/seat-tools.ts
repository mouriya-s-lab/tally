import {
	parseRef,
	parseRepo,
	parseVerdict,
	type Ref,
	type Repo,
	refKey,
	type Verdict,
} from "../../../skills/gh-contract/src/contract/index.ts";
import { parseResourceSpec } from "../domain/dsl.ts";
import type { Result, SeatRole } from "../domain/types.ts";

export type SeatToolName =
	| "tally_seat"
	| "tally_open_pr"
	| "tally_file_issue"
	| "tally_file_upstream_issue"
	| "tally_submit"
	| "tally_verdict"
	| "tally_record_evidence"
	| "tally_ask"
	| "tally_wait_upstream"
	| "tally_acquire_resource"
	| "tally_escalate";

export type SeatToolDefinition = {
	readonly name: SeatToolName;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
};

export type SeatHandoff =
	| { readonly kind: "submit"; readonly prRef: Ref | null; readonly summary: string }
	| { readonly kind: "verdict"; readonly verdict: Verdict; readonly body: string; readonly design: string | null }
	| { readonly kind: "wait_upstream"; readonly issues: readonly Ref[]; readonly reason: string; readonly resources?: readonly string[] }
	| { readonly kind: "acquire_resource_wait"; readonly resources: readonly string[]; readonly reason: string }
	| { readonly kind: "escalate"; readonly reason: string };

export type SeatToolHandlers = {
	seat(): Promise<Result<string, string>>;
	openPr(input: { readonly title: string; readonly body: string }): Promise<Result<string, string>>;
	fileIssue(input: { readonly repo: Repo | null; readonly title: string; readonly body: string }): Promise<Result<string, string>>;
	readonly fileUpstreamIssue?: (input: {
		readonly repo: Repo;
		readonly title: string;
		readonly body: string;
		readonly resources: readonly string[];
	}) => Promise<Result<string, string>>;
	submit(input: { readonly prRef: Ref | null; readonly summary: string }): Promise<Result<string, string>>;
	verdict(input: { readonly verdict: Verdict; readonly body: string; readonly design: string | null }): Promise<Result<string, string>>;
	recordEvidence(input: {
		readonly results: readonly number[];
		readonly shows: string;
		readonly quotes: readonly string[];
		readonly command: string;
		readonly face: string | null;
		readonly kind: string | null;
		readonly step: string | null;
		readonly timeoutSeconds: number | null;
	}): Promise<Result<string, string>>;
	ask(input: { readonly question: string }): Promise<Result<string, string>>;
	waitUpstream(input: {
		readonly issues: readonly Ref[];
		readonly reason: string;
		readonly resources?: readonly string[];
	}): Promise<Result<string, string>>;
	readonly acquireResource?: (input: { readonly resources: readonly string[]; readonly reason: string }) => Promise<Result<string, string>>;
	escalate(input: { readonly reason: string }): Promise<Result<string, string>>;
};

const ALL_DEFINITIONS: Readonly<Record<SeatToolName, SeatToolDefinition>> = {
	tally_seat: {
		name: "tally_seat",
		description: "Read the current bound tally seat context, issue/PR snapshot, target base branch, and worktree.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
	},
	tally_open_pr: {
		name: "tally_open_pr",
		description:
			"Create or update the managed delivery PR for this issue via ghc (validates Closes line and body sections, applies ghc label, targets the transit branch).",
		parameters: {
			type: "object",
			properties: {
				title: { type: "string", description: "Pull request title." },
				body: { type: "string", description: "Pull request markdown body starting with Closes owner/repo#N and required sections." },
			},
			required: ["title", "body"],
			additionalProperties: false,
		},
	},
	tally_file_issue: {
		name: "tally_file_issue",
		description:
			"Validate and create a managed `角色：发现` child issue via ghc (with ghc label), attach it under the root issue, and register it immediately in tally-conductor. Strictly limited to the current seat repository (or planned repositories of a multi-repo tree for transit seats); NEVER attach a bug from another repository under the current root (use tally_file_upstream_issue instead).",
		parameters: {
			type: "object",
			properties: {
				repo: {
					type: "string",
					description:
						"Optional repository in owner/repo format (defaults to current issue/root repo; must be the seat repo or a planned repo of this tree).",
				},
				title: { type: "string", description: "Issue title." },
				body: { type: "string", description: "Full `角色：发现` child issue markdown body passing ghc lint." },
			},
			required: ["title", "body"],
			additionalProperties: false,
		},
	},
	tally_file_upstream_issue: {
		name: "tally_file_upstream_issue",
		description:
			"Validate and create a standalone top-level (parent = null) managed bug issue with `--label ghc` in another deliverable repository and auto-enqueue it for independent pool scheduling. Match the upstream issue's `## 预期结果` and `resources` to the upstream repository's own contract boundary: when the root cause lies inside a single repository/service's internal logic, locking, or protocol handling (for example `soroi-store` or `omp-pepgent` local defects), require deterministic real integration/concurrency tests inside that repository and pass `resources: []` — NEVER duplicate the discovering task's full-cluster 22-scenario `Pepgent/e2e` regression into the upstream bug (full-cluster E2E runs in full on `soroic` once the parked discovering agenda resumes). Pass `resources: [\"soroic:acceptance\"]` ONLY when the upstream fix itself cannot be verified without deploying to the multi-node `soroic` environment (PEPGENT_*_REF, Komodo, live gui or iac face). NEVER poll or sleep in the shell waiting for the newly filed upstream issue to close — follow up with tally_wait_upstream to release held locks and park until it lands.",
		parameters: {
			type: "object",
			properties: {
				repo: {
					type: "string",
					description:
						"Target repository in owner/repo format (must be another deliverable repository outside the current seat/tree scope).",
				},
				title: { type: "string", description: "Standalone upstream issue title." },
				body: {
					type: "string",
					description:
						"Standalone top-level managed issue markdown body drafted with `ghc template --scene <场景>` (no `角色：` line, `测试形态：e2e`, `## 上下文` `**Repo**` equal to `repo`, and `## 依赖关系` must not reverse-depend on the current task or tree). Scope `## 预期结果` to `repo`'s own contract boundary: require deterministic real integration/concurrency tests in `repo` for single-repo/service defects, and NEVER copy the discovering task's full-cluster 22-scenario `Pepgent/e2e` regression into the upstream bug.",
				},
				resources: {
					type: "array",
					items: { type: "string" },
					description:
						'Required shared resource specs matching `repo`\'s own verification boundary: pass `[]` for single-repo/service defects verified by deterministic real integration/concurrency tests inside `repo`; pass `["soroic:acceptance"]` ONLY when verifying the upstream fix itself requires deploying to the multi-node `soroic` environment (PEPGENT_*_REF, Komodo, live gui or iac face).',
				},
			},
			required: ["repo", "title", "body", "resources"],
			additionalProperties: false,
		},
	},
	tally_submit: {
		name: "tally_submit",
		description: "Hand off completed implementation, fixes, or evidence collection back to tally-conductor for verification/review.",
		parameters: {
			type: "object",
			properties: {
				pr: { type: "string", description: "Optional PR reference in owner/repo#N format if opened or updated." },
				summary: { type: "string", description: "Concise summary of what was implemented, verified, or fixed." },
			},
			required: ["summary"],
			additionalProperties: false,
		},
	},
	tally_verdict: {
		name: "tally_verdict",
		description: "Submit the independent review verdict; tally-conductor generates ghc gate header and posts the GitHub comment.",
		parameters: {
			type: "object",
			properties: {
				result: { type: "string", description: "Verdict token: PASS, FAIL, or FAIL@Gate1..FAIL@Gate6." },
				body: { type: "string", description: "Detailed review findings and rationale." },
				design: { type: "string", description: "Optional design reference for the Gate header." },
			},
			required: ["result", "body"],
			additionalProperties: false,
		},
	},
	tally_record_evidence: {
		name: "tally_record_evidence",
		description: "Run a verification command through ghc ev run automatically bound to this seat worktree.",
		parameters: {
			type: "object",
			properties: {
				results: { type: "array", items: { type: "integer" }, description: "Result numbers covered by this command." },
				shows: { type: "string", description: "One sentence explaining what a reviewer can read from the output." },
				quotes: { type: "array", items: { type: "string" }, description: "Verbatim quotes expected in command output." },
				command: { type: "string", description: "Shell command to execute and observe." },
				face: { type: "string", description: "Optional scope face when the issue declares multiple faces." },
				kind: { type: "string", description: "Optional evidence kind: 改, 新, 删, or 保持." },
				step: { type: "string", description: "Optional step name when the face requires multiple steps." },
				timeoutSeconds: { type: "number", description: "Optional timeout in seconds." },
			},
			required: ["results", "shows", "quotes", "command"],
			additionalProperties: false,
		},
	},
	tally_ask: {
		name: "tally_ask",
		description: "Ask tally-conductor a clarifying question when running unattended.",
		parameters: {
			type: "object",
			properties: {
				question: { type: "string", description: "The concise question needing clarification." },
			},
			required: ["question"],
			additionalProperties: false,
		},
	},
	tally_wait_upstream: {
		name: "tally_wait_upstream",
		description:
			"Park this seat cleanly and release held locks when blocked on one or more already-open external GitHub issues outside the current issue tree. Optionally pass resources to monotonically union shared resource requirements onto the waited external issue(s).",
		parameters: {
			type: "object",
			properties: {
				issues: {
					type: "array",
					items: { type: "string" },
					description: "Nonempty list of open external GitHub issue references in owner/repo#N format.",
				},
				reason: { type: "string", description: "Concise explanation of why this seat must wait on those upstream issues." },
				resources: {
					type: "array",
					items: { type: "string" },
					description:
						'Optional shared resource specs (for example ["soroic:acceptance"]) to monotonically union onto the waited external issue(s) when promoting/enqueuing them.',
				},
			},
			required: ["issues", "reason"],
			additionalProperties: false,
		},
	},
	tally_acquire_resource: {
		name: "tally_acquire_resource",
		description:
			'Dynamically claim one or more shared resources (such as ["soroic:acceptance"]) before touching a shared testbed when this seat does not already hold them in $TALLY_HELD_RESOURCES. If free, conductor grants ownership and this seat may continue; if held by another agenda, conductor cleanly parks this seat in paused_for_resource until the resource is free.',
		parameters: {
			type: "object",
			properties: {
				resources: {
					type: "array",
					items: { type: "string" },
					description: 'Nonempty list of shared resource specs to acquire (for example ["soroic:acceptance"]).',
				},
				reason: {
					type: "string",
					description: "Concise explanation of why this seat needs exclusive access to the shared resource(s).",
				},
			},
			required: ["resources", "reason"],
			additionalProperties: false,
		},
	},
	tally_escalate: {
		name: "tally_escalate",
		description: "Escalate an unresolvable blocker or ambiguity to stop automated retries and surface it cleanly.",
		parameters: {
			type: "object",
			properties: {
				reason: { type: "string", description: "Exact blocker reason and what human input or fix is required." },
			},
			required: ["reason"],
			additionalProperties: false,
		},
	},
};

const ROLE_TOOLS: Readonly<Record<SeatRole, readonly SeatToolName[]>> = {
	deliver: [
		"tally_seat",
		"tally_open_pr",
		"tally_file_issue",
		"tally_file_upstream_issue",
		"tally_submit",
		"tally_wait_upstream",
		"tally_acquire_resource",
		"tally_ask",
		"tally_escalate",
	],
	review: ["tally_seat", "tally_verdict", "tally_ask", "tally_escalate"],
	ci_fix: [
		"tally_seat",
		"tally_file_issue",
		"tally_file_upstream_issue",
		"tally_submit",
		"tally_wait_upstream",
		"tally_acquire_resource",
		"tally_ask",
		"tally_escalate",
	],
	conflict_fix: [
		"tally_seat",
		"tally_file_issue",
		"tally_file_upstream_issue",
		"tally_submit",
		"tally_wait_upstream",
		"tally_acquire_resource",
		"tally_ask",
		"tally_escalate",
	],
	acceptance: [
		"tally_seat",
		"tally_file_issue",
		"tally_file_upstream_issue",
		"tally_submit",
		"tally_record_evidence",
		"tally_wait_upstream",
		"tally_acquire_resource",
		"tally_ask",
		"tally_escalate",
	],
};

export function seatToolDefinitions(role: SeatRole): readonly SeatToolDefinition[] {
	return ROLE_TOOLS[role].map((name) => ALL_DEFINITIONS[name]);
}

function asString(value: unknown, field: string): Result<string, string> {
	if (typeof value !== "string" || value.trim() === "") return { ok: false, error: `${field} must be a nonempty string` };
	return { ok: true, value: value.trim() };
}

function asOptionalString(value: unknown, field: string): Result<string | null, string> {
	if (value === undefined || value === null || value === "") return { ok: true, value: null };
	if (typeof value !== "string") return { ok: false, error: `${field} must be a string` };
	return { ok: true, value: value.trim() };
}

function parseResources(value: unknown, field: string, opts: { readonly allowEmpty: boolean }): Result<readonly string[], string> {
	if (!Array.isArray(value)) {
		return { ok: false, error: `${field} must be an array of resource specs` };
	}
	if (!opts.allowEmpty && value.length === 0) {
		return { ok: false, error: `${field} must be a nonempty array of resource specs` };
	}
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of value) {
		if (typeof raw !== "string" || raw.trim() === "") {
			return { ok: false, error: `${field} must contain only nonempty resource strings` };
		}
		const parsed = parseResourceSpec(raw);
		if (!parsed.ok) {
			return { ok: false, error: `${field}: ${parsed.error}` };
		}
		if (seen.has(parsed.value.raw)) continue;
		seen.add(parsed.value.raw);
		out.push(parsed.value.raw);
	}
	return { ok: true, value: out };
}

export async function dispatchSeatTool(
	name: string,
	args: Readonly<Record<string, unknown>>,
	role: SeatRole,
	handlers: SeatToolHandlers,
): Promise<Result<string, string>> {
	if (!ROLE_TOOLS[role].includes(name as SeatToolName)) {
		return { ok: false, error: `Tool ${name} is not available for ${role} seat` };
	}
	switch (name as SeatToolName) {
		case "tally_seat":
			return handlers.seat();
		case "tally_open_pr": {
			const title = asString(args.title, "title");
			if (!title.ok) return title;
			const body = asString(args.body, "body");
			if (!body.ok) return body;
			return handlers.openPr({ title: title.value, body: body.value });
		}
		case "tally_file_issue": {
			const title = asString(args.title, "title");
			if (!title.ok) return title;
			const body = asString(args.body, "body");
			if (!body.ok) return body;
			const repoText = asOptionalString(args.repo, "repo");
			if (!repoText.ok) return repoText;
			let repo: Repo | null = null;
			if (repoText.value !== null) {
				repo = parseRepo(repoText.value);
				if (repo === null) return { ok: false, error: `repo "${repoText.value}" is not a valid owner/repo reference` };
			}
			return handlers.fileIssue({ repo, title: title.value, body: body.value });
		}
		case "tally_file_upstream_issue": {
			const repoText = asString(args.repo, "repo");
			if (!repoText.ok) return repoText;
			const repo = parseRepo(repoText.value);
			if (repo === null) return { ok: false, error: `repo "${repoText.value}" is not a valid owner/repo reference` };
			const title = asString(args.title, "title");
			if (!title.ok) return title;
			const body = asString(args.body, "body");
			if (!body.ok) return body;
			const resources = parseResources(args.resources, "resources", { allowEmpty: true });
			if (!resources.ok) return resources;
			if (handlers.fileUpstreamIssue === undefined) {
				return { ok: false, error: "tally_file_upstream_issue is not available for this seat" };
			}
			return handlers.fileUpstreamIssue({ repo, title: title.value, body: body.value, resources: resources.value });
		}
		case "tally_submit": {
			const summary = asString(args.summary, "summary");
			if (!summary.ok) return summary;
			const prText = asOptionalString(args.pr, "pr");
			if (!prText.ok) return prText;
			let prRef: Ref | null = null;
			if (prText.value !== null) {
				prRef = parseRef(prText.value);
				if (prRef === null) return { ok: false, error: `pr "${prText.value}" is not a valid owner/repo#N reference` };
			}
			return handlers.submit({ prRef, summary: summary.value });
		}
		case "tally_verdict": {
			const rawResult = asString(args.result, "result");
			if (!rawResult.ok) return rawResult;
			const verdict = parseVerdict(rawResult.value);
			if (verdict === null) return { ok: false, error: `result "${rawResult.value}" must be PASS, FAIL, or FAIL@Gate1..FAIL@Gate6` };
			const body = asString(args.body, "body");
			if (!body.ok) return body;
			const design = asOptionalString(args.design, "design");
			if (!design.ok) return design;
			return handlers.verdict({ verdict, body: body.value, design: design.value });
		}
		case "tally_record_evidence": {
			if (
				!Array.isArray(args.results) ||
				args.results.length === 0 ||
				!args.results.every((n) => typeof n === "number" && Number.isInteger(n) && n > 0)
			) {
				return { ok: false, error: "results must be a nonempty array of positive integers" };
			}
			const shows = asString(args.shows, "shows");
			if (!shows.ok) return shows;
			if (!Array.isArray(args.quotes) || args.quotes.length === 0 || !args.quotes.every((q) => typeof q === "string" && q.trim() !== "")) {
				return { ok: false, error: "quotes must be a nonempty array of nonempty strings" };
			}
			const command = asString(args.command, "command");
			if (!command.ok) return command;
			const face = asOptionalString(args.face, "face");
			if (!face.ok) return face;
			const kind = asOptionalString(args.kind, "kind");
			if (!kind.ok) return kind;
			const step = asOptionalString(args.step, "step");
			if (!step.ok) return step;
			const timeoutRaw = args.timeoutSeconds;
			const timeoutSeconds =
				timeoutRaw === undefined || timeoutRaw === null ? null : typeof timeoutRaw === "number" && timeoutRaw > 0 ? timeoutRaw : Number.NaN;
			if (timeoutSeconds !== null && Number.isNaN(timeoutSeconds)) {
				return { ok: false, error: "timeoutSeconds must be a positive number" };
			}
			return handlers.recordEvidence({
				results: args.results as number[],
				shows: shows.value,
				quotes: args.quotes as string[],
				command: command.value,
				face: face.value,
				kind: kind.value,
				step: step.value,
				timeoutSeconds,
			});
		}
		case "tally_ask": {
			const question = asString(args.question, "question");
			if (!question.ok) return question;
			return handlers.ask({ question: question.value });
		}
		case "tally_wait_upstream": {
			if (!Array.isArray(args.issues) || args.issues.length === 0) {
				return { ok: false, error: "issues must be a nonempty array of owner/repo#N references" };
			}
			const seen = new Set<string>();
			const issues: Ref[] = [];
			for (const raw of args.issues) {
				if (typeof raw !== "string" || raw.trim() === "") {
					return { ok: false, error: "issues must contain only nonempty owner/repo#N references" };
				}
				const parsed = parseRef(raw.trim());
				if (parsed === null) {
					return { ok: false, error: `issue "${raw.trim()}" is not a valid owner/repo#N reference` };
				}
				const key = refKey(parsed);
				if (seen.has(key)) continue;
				seen.add(key);
				issues.push(parsed);
			}
			const reason = asString(args.reason, "reason");
			if (!reason.ok) return reason;
			let resources: readonly string[] | undefined;
			if (args.resources !== undefined) {
				const parsedResources = parseResources(args.resources, "resources", { allowEmpty: true });
				if (!parsedResources.ok) return parsedResources;
				resources = parsedResources.value;
			}
			return handlers.waitUpstream({ issues, reason: reason.value, ...(resources !== undefined ? { resources } : {}) });
		}
		case "tally_acquire_resource": {
			const resources = parseResources(args.resources, "resources", { allowEmpty: false });
			if (!resources.ok) return resources;
			const reason = asString(args.reason, "reason");
			if (!reason.ok) return reason;
			if (handlers.acquireResource === undefined) {
				return { ok: false, error: "tally_acquire_resource is not available for this seat" };
			}
			return handlers.acquireResource({ resources: resources.value, reason: reason.value });
		}
		case "tally_escalate": {
			const reason = asString(args.reason, "reason");
			if (!reason.ok) return reason;
			return handlers.escalate({ reason: reason.value });
		}
	}
}
