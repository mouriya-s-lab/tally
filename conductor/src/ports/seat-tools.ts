import {
	parseRef,
	parseRepo,
	parseVerdict,
	type Ref,
	type Repo,
	refKey,
	type Verdict,
} from "../../../skills/gh-contract/src/contract/index.ts";
import { parseResourceSpec } from "../domain/resources.ts";
import { type Result, type SeatRole, WAIT_STEPS, type WaitStep } from "../domain/types.ts";

export type SeatToolName =
	| "tally_seat"
	| "tally_direct"
	| "tally_order"
	| "tally_open_pr"
	| "tally_file_issue"
	| "tally_file_upstream_issue"
	| "tally_submit"
	| "tally_verdict"
	| "tally_record_evidence"
	| "tally_wait_upstream"
	| "tally_acquire_resource"
	| "tally_request_environment"
	| "tally_share"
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
	| { readonly kind: "request_environment"; readonly reason: string }
	| { readonly kind: "escalate"; readonly reason: string };

export type DirectInput = {
	readonly target: string;
	readonly instruction: string;
	readonly takeOverClaim: boolean;
};

export type OrderInput = {
	readonly sequence: readonly Ref[] | null;
	readonly waits: readonly {
		readonly issue: Ref;
		readonly waitsFor: readonly Ref[];
		readonly fromStep: WaitStep;
		readonly note: string;
	}[];
	readonly drop: readonly { readonly issue: Ref; readonly waitsFor: readonly Ref[] }[];
};

export type SeatToolHandlers = {
	seat(): Promise<Result<string, string>>;
	readonly direct?: (input: DirectInput) => Promise<Result<string, string>>;
	readonly order?: (input: OrderInput) => Promise<Result<string, string>>;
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
		readonly accept: number | null;
		readonly shows: string;
		readonly operated: string;
		readonly quotes: readonly string[];
		readonly command: string;
		readonly face: string | null;
		readonly kind: string | null;
		readonly step: string | null;
		readonly timeoutSeconds: number | null;
	}): Promise<Result<string, string>>;
	waitUpstream(input: {
		readonly issues: readonly Ref[];
		readonly reason: string;
		readonly resources?: readonly string[];
	}): Promise<Result<string, string>>;
	readonly acquireResource?: (input: { readonly resources: readonly string[]; readonly reason: string }) => Promise<Result<string, string>>;
	readonly requestEnvironment?: (input: { readonly reason: string }) => Promise<Result<string, string>>;
	readonly share?: (input: { readonly text: string }) => Promise<Result<string, string>>;
	escalate(input: { readonly reason: string }): Promise<Result<string, string>>;
};

const ALL_DEFINITIONS: Readonly<Record<SeatToolName, SeatToolDefinition>> = {
	tally_seat: {
		name: "tally_seat",
		description: "Read the current bound tally seat context, issue/PR snapshot, target base branch, and worktree.",
		parameters: { type: "object", properties: {}, additionalProperties: false },
	},
	tally_direct: {
		name: "tally_direct",
		description:
			"Decide one open problem as the lead of this tree. Clears the block and every exhausted retry limit of the target; tally-conductor then sends out the next seat for it with your instruction. When the target has to wait for another issue, submit that with tally_order first.",
		parameters: {
			type: "object",
			properties: {
				target: { type: "string", description: "Target key exactly as listed in the open problems." },
				instruction: {
					type: "string",
					description:
						"What the next seat must do differently: the cause you found, the decision you made, and the concrete steps. The seat sees none of your conversation.",
				},
				take_over_claim: {
					type: "boolean",
					description:
						"Only for the graph target while somebody else holds the claim on this root: true takes the claim over, and is allowed only after you verified that the holder has ended. Without it tally-conductor keeps waiting for the holder.",
				},
			},
			required: ["target", "instruction"],
			additionalProperties: false,
		},
	},
	tally_order: {
		name: "tally_order",
		description:
			"Submit or change the order of this tree's issues: which come first, what each has to wait for, and from which step. Prerequisites may be issues of this tree or open issues of any other tree or repository; managed ones among them are scheduled. Only the entries you pass change, and they apply at once: a running seat finishes its step first. tally-conductor merges the orders of all trees into one graph, gives a shared resource or free slot to the tree with the longest chain behind it, and tells the lead of every waiting tree when its prerequisites have closed. A wait that would close a dependency cycle is refused with the cycle.",
		parameters: {
			type: "object",
			properties: {
				sequence: {
					type: "array",
					items: { type: "string" },
					description:
						"Issues of this tree in owner/repo#N format, first to last: seats go to them in this order when not all can run at once. Replaces the earlier sequence. It does not make an issue wait; use waits for that.",
				},
				waits: {
					type: "array",
					items: {
						type: "object",
						properties: {
							issue: {
								type: "string",
								description: "The issue of this tree that waits, in owner/repo#N format; the root issue stands for the whole tree.",
							},
							waits_for: { type: "array", items: { type: "string" }, description: "Its prerequisites in owner/repo#N format." },
							from_step: {
								type: "string",
								enum: [...WAIT_STEPS],
								description:
									"The first step that must not start before the prerequisites are done: implement (any work on the issue), merge (its delivery PR into the transit branch), evidence (merge queue locks and evidence), land (the transit branch into the default branch). Every earlier step goes on. An issue of this tree counts as done once it is merged into the transit branch, any other issue once it is closed.",
							},
							note: {
								type: "string",
								description:
									"Why it waits, and what its seats have to do or avoid while the prerequisite is still open. They read it in their first prompt.",
							},
						},
						required: ["issue", "waits_for", "from_step", "note"],
						additionalProperties: false,
					},
					description: "Waits to add, or to change when the same issue already waits for the same prerequisite.",
				},
				drop_waits: {
					type: "array",
					items: {
						type: "object",
						properties: {
							issue: { type: "string", description: "The waiting issue in owner/repo#N format." },
							waits_for: { type: "array", items: { type: "string" }, description: "The prerequisites it no longer waits for." },
						},
						required: ["issue", "waits_for"],
						additionalProperties: false,
					},
					description: "Waits to remove. One that comes from a `Depends on` line in an issue is removed by editing that issue.",
				},
			},
			additionalProperties: false,
		},
	},
	tally_open_pr: {
		name: "tally_open_pr",
		description:
			"Commit and push all work in the seat worktree, then create or update the managed delivery PR for this issue via ghc (validates Closes line and body sections, applies ghc label, targets the transit branch). Refused with the reason when the work cannot be committed or pushed.",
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
			'Validate and create a standalone top-level (parent = null) managed bug issue with `--label ghc` in another deliverable repository and auto-enqueue it for independent pool scheduling. The resources configured for the target repository are added on their own; pass `resources` (for example `["<resource>:acceptance"]`) only when verification has to change what other trees also use, because that tree then uses the resource alone. NEVER poll or sleep in the shell waiting for the newly filed upstream issue to close — follow up with tally_wait_upstream to release held locks and park until it lands.',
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
						"Standalone top-level managed issue markdown body drafted with `ghc template --scene <场景>` (no `角色：` line, `测试形态：e2e`, `## 上下文` `**Repo**` equal to `repo`, and `## 依赖关系` must not reverse-depend on the current task or tree). Define real verification steps in `## 预期结果` matching the target repository's contract and documentation — never substitute `--dry-run` or fake mocks.",
				},
				resources: {
					type: "array",
					items: { type: "string" },
					description:
						'Optional resource specs for exclusive use (for example `["<resource>:acceptance"]`): pass them only when verification has to change what other trees also use. The resources configured for the target repository are added on their own.',
				},
			},
			required: ["repo", "title", "body"],
			additionalProperties: false,
		},
	},
	tally_submit: {
		name: "tally_submit",
		description:
			"Hand off completed implementation, fixes, or evidence collection back to tally-conductor for verification/review. On a seat that works on a branch it first commits everything left in the worktree (with the summary as commit message) and pushes the branch; when that fails the call is refused with the reason: fix it and call again.",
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
		description:
			"Submit the independent review verdict (delivery PR diff review or transit evidence review); tally-conductor generates the ghc gate header and posts the GitHub comment.",
		parameters: {
			type: "object",
			properties: {
				result: {
					type: "string",
					description: "Verdict token: PASS, FAIL, or FAIL@Gate1..FAIL@Gate6 for a delivery PR; PASS or FAIL for an evidence review.",
				},
				body: { type: "string", description: "Detailed review findings and rationale." },
				design: {
					type: "string",
					description: "Optional design reference for a delivery PR Gate header; not accepted for an evidence review.",
				},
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
				results: {
					type: "array",
					items: { type: "integer" },
					description: "Expected result (结果 N) numbers covered by this command. Pass either results or accept.",
				},
				accept: {
					type: "integer",
					description:
						"The one service acceptance (验收 N) this command demonstrates, captured after the latest apply. Pass instead of results, without face, kind or step.",
				},
				shows: { type: "string", description: "One sentence explaining what a reviewer can read from the output." },
				operated: {
					type: "string",
					description:
						"Your proof that this is real operation: who did what through which real user entry of the running system, what was observed, and where this record shows it.",
				},
				quotes: { type: "array", items: { type: "string" }, description: "Verbatim quotes expected in command output." },
				command: { type: "string", description: "Shell command to execute and observe." },
				face: { type: "string", description: "Optional scope face when the issue declares multiple faces." },
				kind: { type: "string", description: "Optional evidence kind: 改, 新, 删, or 保持." },
				step: { type: "string", description: "Optional step name when the face requires multiple steps." },
				timeoutSeconds: { type: "number", description: "Optional timeout in seconds." },
			},
			required: ["shows", "operated", "quotes", "command"],
			additionalProperties: false,
		},
	},
	tally_wait_upstream: {
		name: "tally_wait_upstream",
		description:
			"Park this seat cleanly and release held locks when blocked on one or more already-open external GitHub issues outside the current issue tree. On a seat that works on a branch it first commits and pushes the work and is refused with the reason when that fails. Optionally pass resources to monotonically union shared resource requirements onto the waited external issue(s).",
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
						'Optional shared resource specs (for example ["<resource>:acceptance"]) to monotonically union onto the waited external issue(s) when promoting/enqueuing them.',
				},
			},
			required: ["issues", "reason"],
			additionalProperties: false,
		},
	},
	tally_acquire_resource: {
		name: "tally_acquire_resource",
		description:
			'Dynamically claim one or more shared resources (such as ["<resource>:acceptance"]) before touching a shared testbed or execution resource when this seat does not already hold them in $TALLY_HELD_RESOURCES. If free, conductor grants ownership and this seat may continue; if held by another agenda, conductor commits and pushes the work of a seat that works on a branch (refusing the call with the reason when that fails) and cleanly parks this seat in paused_for_resource until the resource is free.',
		parameters: {
			type: "object",
			properties: {
				resources: {
					type: "array",
					items: { type: "string" },
					description: 'Nonempty list of shared resource specs to acquire (for example ["<resource>:acceptance"]).',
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
	tally_request_environment: {
		name: "tally_request_environment",
		description:
			"Return the test environment to an environment preparation seat when it is broken or not in the state the evidence needs, and end this seat. Evidence recorded so far is kept; a new acceptance seat continues once the environment is ready again. Not for defects of the product under test.",
		parameters: {
			type: "object",
			properties: {
				reason: {
					type: "string",
					description: "What is unusable, the command and output that show it, and the state the evidence needs.",
				},
			},
			required: ["reason"],
			additionalProperties: false,
		},
	},
	tally_share: {
		name: "tally_share",
		description:
			"Leave a note for later seats of the same role anywhere in this issue tree; environment preparation and acceptance seats read each other's notes too. Use it for facts worth reusing: a working route, a trap, the state of the environment. Published on the root issue when the tree completes, so never write secrets.",
		parameters: {
			type: "object",
			properties: { text: { type: "string", description: "The fact, how you know it, and when it applies. At most 4000 characters." } },
			required: ["text"],
			additionalProperties: false,
		},
	},
	tally_escalate: {
		name: "tally_escalate",
		description:
			"Hand a problem you cannot solve in this seat to the lead agent of this tree, which decides it and sends out the next seat. No human reads it.",
		parameters: {
			type: "object",
			properties: {
				reason: { type: "string", description: "The exact problem, the evidence, what you tried, and the state you leave behind." },
			},
			required: ["reason"],
			additionalProperties: false,
		},
	},
};

const ROLE_TOOLS: Readonly<Record<SeatRole, readonly SeatToolName[]>> = {
	lead: [
		"tally_seat",
		"tally_direct",
		"tally_order",
		"tally_file_issue",
		"tally_file_upstream_issue",
		"tally_acquire_resource",
		"tally_share",
		"tally_submit",
	],
	deliver: [
		"tally_seat",
		"tally_open_pr",
		"tally_file_issue",
		"tally_file_upstream_issue",
		"tally_submit",
		"tally_wait_upstream",
		"tally_acquire_resource",
		"tally_share",
		"tally_escalate",
	],
	review: ["tally_seat", "tally_verdict", "tally_share", "tally_escalate"],
	ci_fix: [
		"tally_seat",
		"tally_file_issue",
		"tally_file_upstream_issue",
		"tally_submit",
		"tally_wait_upstream",
		"tally_acquire_resource",
		"tally_share",
		"tally_escalate",
	],
	conflict_fix: [
		"tally_seat",
		"tally_file_issue",
		"tally_file_upstream_issue",
		"tally_submit",
		"tally_wait_upstream",
		"tally_acquire_resource",
		"tally_share",
		"tally_escalate",
	],
	env_prep: [
		"tally_seat",
		"tally_file_issue",
		"tally_file_upstream_issue",
		"tally_submit",
		"tally_wait_upstream",
		"tally_acquire_resource",
		"tally_share",
		"tally_escalate",
	],
	acceptance: [
		"tally_seat",
		"tally_file_issue",
		"tally_file_upstream_issue",
		"tally_submit",
		"tally_record_evidence",
		"tally_request_environment",
		"tally_wait_upstream",
		"tally_acquire_resource",
		"tally_share",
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

function parseIssueRefs(value: unknown, field: string): Result<readonly Ref[], string> {
	if (!Array.isArray(value)) return { ok: false, error: `${field} must be an array of owner/repo#N references` };
	const refs = new Map<string, Ref>();
	for (const raw of value) {
		if (typeof raw !== "string" || raw.trim() === "") {
			return { ok: false, error: `${field} must contain only nonempty owner/repo#N references` };
		}
		const parsed = parseRef(raw.trim());
		if (parsed === null) return { ok: false, error: `issue "${raw.trim()}" is not a valid owner/repo#N reference` };
		refs.set(refKey(parsed), parsed);
	}
	return { ok: true, value: [...refs.values()] };
}

function parseWaits(
	value: unknown,
	field: string,
): Result<readonly { readonly issue: Ref; readonly waitsFor: readonly Ref[]; readonly raw: Readonly<Record<string, unknown>> }[], string> {
	if (value === undefined) return { ok: true, value: [] };
	if (!Array.isArray(value)) return { ok: false, error: `${field} must be an array` };
	const out: { readonly issue: Ref; readonly waitsFor: readonly Ref[]; readonly raw: Readonly<Record<string, unknown>> }[] = [];
	for (const [i, entry] of value.entries()) {
		if (typeof entry !== "object" || entry === null) return { ok: false, error: `${field}[${i}] must be an object` };
		const raw = entry as Readonly<Record<string, unknown>>;
		const issue = parseIssueRefs([raw.issue], `${field}[${i}].issue`);
		if (!issue.ok) return issue;
		const waitsFor = parseIssueRefs(raw.waits_for, `${field}[${i}].waits_for`);
		if (!waitsFor.ok) return waitsFor;
		if (waitsFor.value.length === 0) return { ok: false, error: `${field}[${i}].waits_for must not be empty` };
		out.push({ issue: issue.value[0]!, waitsFor: waitsFor.value, raw });
	}
	return { ok: true, value: out };
}

function parseOrder(args: Readonly<Record<string, unknown>>): Result<OrderInput, string> {
	const sequence = args.sequence === undefined ? ({ ok: true, value: null } as const) : parseIssueRefs(args.sequence, "sequence");
	if (!sequence.ok) return sequence;
	const parsedWaits = parseWaits(args.waits, "waits");
	if (!parsedWaits.ok) return parsedWaits;
	const drop = parseWaits(args.drop_waits, "drop_waits");
	if (!drop.ok) return drop;
	const waits: OrderInput["waits"][number][] = [];
	for (const [i, { issue, waitsFor, raw }] of parsedWaits.value.entries()) {
		const fromStep = WAIT_STEPS.find((step) => step === raw.from_step);
		if (fromStep === undefined) return { ok: false, error: `waits[${i}].from_step must be one of ${WAIT_STEPS.join(", ")}` };
		const note = asString(raw.note, `waits[${i}].note`);
		if (!note.ok) return note;
		waits.push({ issue, waitsFor, fromStep, note: note.value });
	}
	if (sequence.value === null && waits.length === 0 && drop.value.length === 0) {
		return { ok: false, error: "pass at least one of sequence, waits and drop_waits" };
	}
	return { ok: true, value: { sequence: sequence.value, waits, drop: drop.value.map(({ issue, waitsFor }) => ({ issue, waitsFor })) } };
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
		case "tally_direct": {
			const target = asString(args.target, "target");
			if (!target.ok) return target;
			const instruction = asString(args.instruction, "instruction");
			if (!instruction.ok) return instruction;
			const takeOverClaim = args.take_over_claim ?? false;
			if (typeof takeOverClaim !== "boolean") return { ok: false, error: "take_over_claim must be a boolean" };
			if (handlers.direct === undefined) return { ok: false, error: "tally_direct is not available for this seat" };
			return handlers.direct({ target: target.value, instruction: instruction.value, takeOverClaim });
		}
		case "tally_order": {
			const order = parseOrder(args);
			if (!order.ok) return order;
			if (handlers.order === undefined) return { ok: false, error: "tally_order is not available for this seat" };
			return handlers.order(order.value);
		}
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
			const resources =
				args.resources === undefined
					? ({ ok: true, value: [] } as const)
					: parseResources(args.resources, "resources", { allowEmpty: true });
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
			const accept = args.accept ?? null;
			if (accept !== null && !(typeof accept === "number" && Number.isInteger(accept) && accept > 0)) {
				return { ok: false, error: "accept must be a positive integer" };
			}
			if (accept !== null && args.results !== undefined) return { ok: false, error: "pass either results or accept, not both" };
			const results = accept === null ? args.results : [];
			if (
				!Array.isArray(results) ||
				(accept === null && results.length === 0) ||
				!results.every((n) => typeof n === "number" && Number.isInteger(n) && n > 0)
			) {
				return { ok: false, error: "results must be a nonempty array of positive integers" };
			}
			const shows = asString(args.shows, "shows");
			if (!shows.ok) return shows;
			const operated = asString(args.operated, "operated");
			if (!operated.ok) return operated;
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
				results,
				accept,
				shows: shows.value,
				operated: operated.value,
				quotes: args.quotes as string[],
				command: command.value,
				face: face.value,
				kind: kind.value,
				step: step.value,
				timeoutSeconds,
			});
		}
		case "tally_wait_upstream": {
			if (!Array.isArray(args.issues) || args.issues.length === 0) {
				return { ok: false, error: "issues must be a nonempty array of owner/repo#N references" };
			}
			const issues = parseIssueRefs(args.issues, "issues");
			if (!issues.ok) return issues;
			const reason = asString(args.reason, "reason");
			if (!reason.ok) return reason;
			let resources: readonly string[] | undefined;
			if (args.resources !== undefined) {
				const parsedResources = parseResources(args.resources, "resources", { allowEmpty: true });
				if (!parsedResources.ok) return parsedResources;
				resources = parsedResources.value;
			}
			return handlers.waitUpstream({ issues: issues.value, reason: reason.value, ...(resources !== undefined ? { resources } : {}) });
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
		case "tally_request_environment": {
			const reason = asString(args.reason, "reason");
			if (!reason.ok) return reason;
			if (handlers.requestEnvironment === undefined) {
				return { ok: false, error: "tally_request_environment is not available for this seat" };
			}
			return handlers.requestEnvironment({ reason: reason.value });
		}
		case "tally_share": {
			const text = asString(args.text, "text");
			if (!text.ok) return text;
			if (handlers.share === undefined) return { ok: false, error: "tally_share is not available for this seat" };
			return handlers.share({ text: text.value });
		}
		case "tally_escalate": {
			const reason = asString(args.reason, "reason");
			if (!reason.ok) return reason;
			return handlers.escalate({ reason: reason.value });
		}
	}
}
