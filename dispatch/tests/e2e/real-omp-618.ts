import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import type { Subprocess } from "bun";
import {
	type JsonObject,
	type JsonValue,
	modelsYaml,
	type ProviderRequest,
	type ScriptedCall,
	type ScriptedTurn,
	startScriptedProvider,
} from "../../omomp-shared/omp-trace.ts";
import { belongsTo } from "../../src/domain/engine.ts";
import type { Agenda } from "../../src/domain/model.ts";
import { createAgendaFiles } from "../../src/ports/state.ts";
import { branchHead, ciStateOf, git, readState, remotePath, seedGitHub } from "../sim/github-sim.ts";

const ROOT = resolve(import.meta.dir, "../..");
const ROOT_REPO = { owner: "oh-my-omp", name: "omp-config" };
const ROOT_ISSUE = 618;
const ROOT_REF = `${ROOT_REPO.owner}/${ROOT_REPO.name}#${ROOT_ISSUE}`;
const INTERMEDIATE_BRANCH = "integration/epic-618";
const CI_FAIL_MARKER = ".ci-fail";
const MODEL_ID = "sim";
const MODEL_SPEC = `scripted/${MODEL_ID}`;
const DEADLINE_MS = 240_000;
const EXIT_GRACE_MS = 30_000;

const REPO_SHARED = "oh-my-omp/shared";
const REPO_ASK = "oh-my-omp/omp-ask-ng";
const REPO_DISPATCH = "oh-my-omp/omp-dispatch";
const REPO_CONFIG = "oh-my-omp/omp-config";
const TOUCHED_REPOS = [REPO_SHARED, REPO_ASK, REPO_DISPATCH, REPO_CONFIG] as const;

const SHARED_DELIVERED = "export const SHARED_VERSION = 2;\n";
const ASK_ROUND1 = "export const ASK_READY = true;\n";
const ASK_DELIVERED = "export const ASK_READY = true;\nexport const ASK_FIXED = true;\n";
const DISPATCH_DELIVERED = "export const DISPATCH_READY = true;\n";
const CONFIG_BASELINE = "omp-config baseline\n";
const CONFIG_DELIVERED = '{"version":2}\n';

const wireContentSchema = z.union([
	z.string(),
	z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()),
	z.null(),
]);
const wireToolCallSchema = z.object({
	id: z.string(),
	function: z.object({ name: z.string(), arguments: z.string() }),
});
const wireMessageSchema = z
	.object({
		role: z.string(),
		content: wireContentSchema.optional(),
		tool_calls: z.array(wireToolCallSchema).optional(),
		tool_call_id: z.string().optional(),
	})
	.passthrough();
type ParsedWireMessage = z.infer<typeof wireMessageSchema>;

const toolDefSchema = z
	.object({
		function: z.object({
			name: z.string(),
			parameters: z
				.object({ required: z.array(z.string()).optional() })
				.passthrough()
				.optional(),
		}),
	})
	.passthrough();

const replyTicketSchema = z.object({
	state: z.string(),
	revision: z.number(),
	notes: z.array(z.union([z.string(), z.object({ kind: z.string() }).passthrough()])).optional(),
});
const replySchema = z
	.object({
		ok: z.boolean().optional(),
		value: z
			.object({ launchable: z.array(z.string()).optional(), ticket: replyTicketSchema.optional() })
			.passthrough()
			.optional(),
		ticket: replyTicketSchema.optional(),
	})
	.passthrough();
type ToolReply = z.infer<typeof replySchema>;

const briefTicketSchema = z
	.object({
		id: z.string(),
		revision: z.number(),
		pr: z.object({ head: z.string() }).passthrough().nullable().optional(),
		gates: z
			.record(z.string(), z.object({ stamp: z.object({ head: z.string().optional() }).passthrough().optional() }).passthrough())
			.optional(),
		notes: z.array(z.unknown()).optional(),
	})
	.passthrough();

const sessionHeaderSchema = z
	.object({
		type: z.literal("session"),
		id: z.string(),
		parentSession: z.string().optional(),
	})
	.passthrough();

type CallerRole =
	| { readonly kind: "main" }
	| { readonly kind: "owner"; readonly ticketId: string; readonly brief: string }
	| { readonly kind: "judge"; readonly role: string; readonly ticketId: string; readonly brief: string };

type ObservedTurn = {
	readonly index: number;
	readonly caller: CallerRole;
	readonly toolNames: readonly string[];
	readonly summary: string;
	readonly headInBrief: string | null;
	readonly atMs: number;
};

type PlayedCall = {
	readonly name: string;
	readonly arguments: string;
	readonly result: string;
};

export type RealOmp618Result = {
	readonly ok: boolean;
	readonly failures: readonly string[];
	readonly durationMs: number;
	readonly requestCount: number;
	readonly exitCode: number | null;
	readonly gitHeads: Readonly<Record<string, string | null>>;
	readonly timeline: readonly string[];
	readonly scratchDir: string;
	readonly cleanedUp: boolean;
};

function resolveOmpBinary(): string {
	const local = join(ROOT, "node_modules", ".bin", "omp");
	if (existsSync(local)) return local;
	const found = Bun.which("omp");
	if (found) return found;
	throw new Error("Unable to locate omp binary in node_modules/.bin/omp or PATH");
}

function quoteShell(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}

function textOf(message: ParsedWireMessage): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => part.text ?? "").join("");
}

function parseWireMessages(raw: readonly unknown[]): ParsedWireMessage[] {
	return raw.flatMap((entry) => {
		const parsed = wireMessageSchema.safeParse(entry);
		return parsed.success ? [parsed.data] : [];
	});
}

function playedCalls(messages: readonly ParsedWireMessage[], fromIndex: number): PlayedCall[] {
	const out: PlayedCall[] = [];
	for (let index = fromIndex; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role !== "assistant" || !message.tool_calls?.length) continue;
		for (const call of message.tool_calls) {
			const toolReply = messages.slice(index + 1).find((item) => item.role === "tool" && item.tool_call_id === call.id);
			out.push({ name: call.function.name, arguments: call.function.arguments, result: toolReply ? textOf(toolReply) : "" });
		}
	}
	return out;
}

function parseToolReply(result: string): ToolReply {
	const trimmed = result.trim();
	const jsonStart = trimmed.indexOf("{");
	if (jsonStart < 0) return { ok: false };
	try {
		const parsed = replySchema.safeParse(JSON.parse(trimmed.slice(jsonStart)));
		return parsed.success ? parsed.data : { ok: false };
	} catch {
		return { ok: false };
	}
}

function withIntent(request: ProviderRequest, name: string, args: JsonObject): ScriptedCall {
	for (const raw of request.tools) {
		const parsed = toolDefSchema.safeParse(raw);
		if (parsed.success && parsed.data.function.name === name) {
			const required = parsed.data.function.parameters?.required ?? [];
			return required.includes("i") ? { name, arguments: { i: "E2E step", ...args } } : { name, arguments: args };
		}
	}
	return { name, arguments: args };
}

function classifyCaller(messages: readonly ParsedWireMessage[]): CallerRole | null {
	const userMessages = messages.filter((message) => message.role === "user");
	if (
		userMessages.some((message) => {
			const body = textOf(message);
			return body.includes("You are the persistent Dispatch Main coordinator for ") || body.includes("Dispatch needs Main:");
		})
	)
		return { kind: "main" };
	const firstUser = userMessages[0];
	if (!firstUser) return null;
	const brief = textOf(firstUser);
	const seat = /You are the ([\w-]+) seat for dispatch ticket (\S+?)\. /.exec(brief);
	if (!seat) return null;
	const role = seat[1]!;
	const ticketId = seat[2]!;
	return role === "owner" ? { kind: "owner", ticketId, brief } : { kind: "judge", role, ticketId, brief };
}

function ticketFromBrief(brief: string): z.infer<typeof briefTicketSchema> {
	return briefTicketSchema.parse(JSON.parse(brief.slice(brief.lastIndexOf("\n\n") + 2)));
}

function lastUserIndex(messages: readonly ParsedWireMessage[], marker?: RegExp): number {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === "user" && (!marker || marker.test(textOf(message)))) return index;
	}
	return -1;
}

function createIntermediateBranchesScript(): string {
	const bunBin = quoteShell(process.execPath);
	const lines = ["set -e"];
	for (const repo of TOUCHED_REPOS) {
		lines.push(
			`sha=$(gh api ${quoteShell(`repos/${repo}/git/ref/heads/main`)} | ${bunBin} -e 'const raw = await Bun.stdin.text(); console.log(JSON.parse(raw.slice(raw.indexOf("{"))).object.sha);')`,
			`printf '{"ref":"refs/heads/${INTERMEDIATE_BRANCH}","sha":"%s"}' "$sha" | gh api --method POST ${quoteShell(`repos/${repo}/git/refs`)} --input - >/dev/null`,
		);
	}
	return lines.join("\n");
}

function landIntermediateBranchesScript(): string {
	const bunBin = quoteShell(process.execPath);
	const steps: readonly { readonly repo: string; readonly closes: readonly string[] }[] = [
		{ repo: REPO_SHARED, closes: [] },
		{ repo: REPO_ASK, closes: ["Closes oh-my-omp/omp-ask-ng#74"] },
		{ repo: REPO_DISPATCH, closes: ["Closes oh-my-omp/omp-dispatch#284"] },
		{
			repo: REPO_CONFIG,
			closes: [
				"Closes oh-my-omp/omp-config#618",
				"Closes oh-my-omp/omp-config#619",
				"Closes oh-my-omp/omp-config#620",
				"Closes oh-my-omp/omp-config#621",
			],
		},
	];
	const lines = ["set -e"];
	for (const step of steps) {
		const payload = JSON.stringify({
			title: `Land ${INTERMEDIATE_BRANCH} (${ROOT_REF})`,
			body: [`Land ${INTERMEDIATE_BRANCH} for ${ROOT_REF} onto main.`, ...(step.closes.length > 0 ? ["", ...step.closes] : [])].join("\n"),
			head: INTERMEDIATE_BRANCH,
			base: "main",
		});
		lines.push(
			`pr_num=$(printf '%s' ${quoteShell(payload)} | gh api --method POST ${quoteShell(`repos/${step.repo}/pulls`)} --input - | ${bunBin} -e 'const raw = await Bun.stdin.text(); console.log(JSON.parse(raw.slice(raw.indexOf("{"))).number);')`,
			`gh pr merge "$pr_num" --repo ${quoteShell(step.repo)} --squash --delete-branch`,
		);
	}
	return lines.join("\n");
}

type MainAction = { readonly name: string; readonly args: JsonObject };
type MainPlan = Generator<MainAction, void, ToolReply>;

function* mainStartPlan(): MainPlan {
	yield {
		name: "bash",
		args: { command: createIntermediateBranchesScript() },
	};
	const opened = yield {
		name: "dispatch_ticket",
		args: {
			convene: {
				parent: { owner: ROOT_REPO.owner, repo: ROOT_REPO.name, number: ROOT_ISSUE },
				tickets: [
					{
						id: "T619",
						issue: { owner: "oh-my-omp", repo: "omp-config", number: 619 },
						target: { owner: "oh-my-omp", repo: "shared", branch: INTERMEDIATE_BRANCH },
						independent: true,
					},
					{
						id: "T74",
						issue: { owner: "oh-my-omp", repo: "omp-ask-ng", number: 74 },
						target: { owner: "oh-my-omp", repo: "omp-ask-ng", branch: INTERMEDIATE_BRANCH },
						dependsOn: ["T619"],
					},
					{
						id: "T284",
						issue: { owner: "oh-my-omp", repo: "omp-dispatch", number: 284 },
						target: { owner: "oh-my-omp", repo: "omp-dispatch", branch: INTERMEDIATE_BRANCH },
						dependsOn: ["T619"],
					},
					{
						id: "T620",
						issue: { owner: "oh-my-omp", repo: "omp-config", number: 620 },
						target: { owner: "oh-my-omp", repo: "omp-config", branch: INTERMEDIATE_BRANCH },
						dependsOn: ["T619"],
					},
					{
						id: "T621",
						issue: { owner: "oh-my-omp", repo: "omp-config", number: 621 },
						target: { owner: "oh-my-omp", repo: "omp-config", branch: INTERMEDIATE_BRANCH },
						dependsOn: ["T619", "T74", "T284", "T620"],
					},
				],
			},
		},
	};
	for (const id of opened.value?.launchable ?? []) yield { name: "dispatch_step", args: { ticketId: id, launch: true } };
}

function* mainAttentionPlan(trigger: string, onClosureEscalation: (reason: string) => void): MainPlan {
	const keys = /Dispatch needs Main: (.*?)\. launch:/.exec(trigger)?.[1]?.split(", ") ?? [];
	for (const key of keys) {
		const [kind = "", id = ""] = key.split(":");
		if (kind === "launch") {
			yield { name: "dispatch_step", args: { ticketId: id, launch: true } };
		} else if (kind === "escalated") {
			const read = yield { name: "read", args: { path: `dispatch://${id}:raw` } };
			const ticket = read.ticket ?? read.value?.ticket;
			if (id === "T621" && ticket?.state === "Escalated") {
				yield {
					name: "dispatch_step",
					args: {
						ticketId: id,
						resolve: {
							revision: ticket.revision,
							kind: "operational",
							ruling:
								"Acceptance verified across oh-my-omp/shared, oh-my-omp/omp-ask-ng, oh-my-omp/omp-dispatch, and oh-my-omp/omp-config; resolve to Done so the root landing PR closes it.",
							to: "Done",
							noCode: "Acceptance ticket #621 verified without repository code edits.",
						},
					},
				};
			} else if (id.endsWith("/closure") && ticket?.state === "Escalated") {
				const lastNote = ticket.notes?.at(-1);
				onClosureEscalation(typeof lastNote === "string" ? lastNote : JSON.stringify(lastNote ?? ""));
				yield {
					name: "bash",
					args: { command: landIntermediateBranchesScript() },
				};
				yield {
					name: "dispatch_step",
					args: {
						ticketId: id,
						resolve: {
							revision: ticket.revision,
							kind: "operational",
							ruling: `Landed ${INTERMEDIATE_BRANCH} onto main across shared, omp-ask-ng, omp-dispatch, and omp-config (root last) and closed all tree issues.`,
							to: "Done",
						},
					},
				};
			}
		} else if (kind === "finish") {
			yield {
				name: "dispatch_ticket",
				args: {
					finish: {
						summary:
							"Delivered #618 across shared (#619), omp-ask-ng (#74), omp-dispatch (#284), omp-config (#620), and acceptance (#621).",
					},
				},
			};
		}
	}
}

function decideMain(
	request: ProviderRequest,
	messages: readonly ParsedWireMessage[],
	onClosureEscalation: (reason: string) => void,
): { turn: ScriptedTurn; summary: string } {
	const triggerIndex = lastUserIndex(messages, /persistent Dispatch Main coordinator|Dispatch needs Main:/);
	if (triggerIndex < 0) return { turn: { text: "No pending dispatch coordinator action." }, summary: "main:idle" };
	const trigger = textOf(messages[triggerIndex]!);
	const attentionMatch = /Dispatch needs Main: (.*?)\. launch:/.exec(trigger);
	const label = attentionMatch ? attentionMatch[1]! : "start";
	const plan = attentionMatch ? mainAttentionPlan(trigger, onClosureEscalation) : mainStartPlan();
	const history = playedCalls(messages, triggerIndex + 1);
	let next = plan.next(parseToolReply(""));
	for (const item of history) {
		if (next.done) break;
		next = plan.next(parseToolReply(item.result));
	}
	if (next.done) return { turn: { text: "Waiting for next dispatch attention." }, summary: `main:${label}:done` };
	const action = next.value;
	return {
		turn: { calls: [withIntent(request, action.name, action.args)] },
		summary: `main:${label}:${action.name}`,
	};
}

function commitScript(branch: string, writes: Readonly<Record<string, string>>, removes: readonly string[], message: string): string {
	const writeLines = Object.entries(writes).map(
		([filePath, content]) =>
			`mkdir -p "$(dirname ${quoteShell(filePath)})" && printf '%s' ${quoteShell(content)} > ${quoteShell(filePath)}`,
	);
	const removeLines = removes.map((filePath) => `git rm -q --ignore-unmatch ${quoteShell(filePath)}`);
	return [
		"set -e",
		`git switch -q -C ${quoteShell(branch)}`,
		...writeLines,
		...removeLines,
		"git add -A",
		`git -c user.name=e2e -c user.email=e2e@local commit -q --allow-empty -m ${quoteShell(message)}`,
		`git push -q --force origin HEAD:refs/heads/${branch}`,
		"git rev-parse HEAD",
	].join("\n");
}

type OwnerSpec = {
	readonly branch: string;
	readonly title: string;
	readonly closingRef: string;
	readonly rounds: readonly {
		readonly write: Readonly<Record<string, string>>;
		readonly remove?: readonly string[];
		readonly commitMessage: string;
	}[];
};

const OWNER_SPECS: Readonly<Record<string, OwnerSpec>> = {
	T619: {
		branch: "e2e-T619",
		title: "T619: Deliver shared contract v2",
		closingRef: "oh-my-omp/omp-config#619",
		rounds: [{ write: { "src/shared.ts": SHARED_DELIVERED }, commitMessage: "T619 deliver shared v2" }],
	},
	T74: {
		branch: "e2e-T74",
		title: "T74: Adopt shared contract in omp-ask-ng",
		closingRef: "oh-my-omp/omp-ask-ng#74",
		rounds: [
			{
				write: { "src/ask.ts": ASK_ROUND1, [CI_FAIL_MARKER]: "fail round 1\n" },
				commitMessage: "T74 round 1 with CI fail marker",
			},
			{
				write: { "src/ask.ts": ASK_DELIVERED },
				remove: [CI_FAIL_MARKER],
				commitMessage: "T74 round 2 remove CI fail marker",
			},
		],
	},
	T284: {
		branch: "e2e-T284",
		title: "T284: Adopt shared contract in omp-dispatch",
		closingRef: "oh-my-omp/omp-dispatch#284",
		rounds: [{ write: { "src/dispatch.ts": DISPATCH_DELIVERED }, commitMessage: "T284 adopt shared contract" }],
	},
	T620: {
		branch: "e2e-T620",
		title: "T620: Adopt shared contract in omp-config",
		closingRef: "oh-my-omp/omp-config#620",
		rounds: [{ write: { "config.json": CONFIG_DELIVERED }, commitMessage: "T620 adopt shared contract in omp-config" }],
	},
};

function decideOwner(
	request: ProviderRequest,
	messages: readonly ParsedWireMessage[],
	ticketId: string,
	brief: string,
	onSubmitHead: (ticketId: string, round: number, head: string) => void,
): { turn: ScriptedTurn; summary: string } {
	const latest = lastUserIndex(messages);
	const prompt = textOf(messages[latest]!);
	const continued = /Continue ticket \S+ at revision (\d+)/.exec(prompt);
	const ticket = ticketFromBrief(brief);
	const revision = continued ? Number(continued[1]) : ticket.revision;
	const priorHandoffs = playedCalls(messages.slice(0, latest), 0).filter(
		(call) => (call.name === "dispatch_submit" || call.name === "dispatch_escalate") && parseToolReply(call.result).ok === true,
	).length;
	const round = priorHandoffs;
	const step = messages.slice(latest + 1).filter((message) => message.role === "assistant").length;
	if (ticketId === "T621") {
		if (step === 0) {
			const payload = JSON.stringify({
				body: `Verified all deliveries on ${INTERMEDIATE_BRANCH}.\n`,
			});
			return {
				turn: {
					calls: [
						withIntent(request, "bash", {
							command: `printf '%s' ${quoteShell(payload)} | gh api --include --method POST repos/oh-my-omp/omp-config/issues/621/comments --input -`,
						}),
					],
				},
				summary: `owner:T621:r${round}:comment`,
			};
		}
		if (step === 1) {
			return {
				turn: {
					calls: [
						withIntent(request, "dispatch_escalate", {
							revision,
							kind: "noCode",
							reason: `All Wave 1 and Wave 2 deliverables landed cleanly on ${INTERMEDIATE_BRANCH}; #621 is acceptance-only with no code changes.`,
						}),
					],
				},
				summary: `owner:T621:r${round}:escalate(noCode)`,
			};
		}
		return { turn: { text: "Escalated T621 as noCode after posting verification summary." }, summary: `owner:T621:r${round}:done` };
	}
	const spec = OWNER_SPECS[ticketId];
	if (!spec) return { turn: { text: `Unknown owner ticket ${ticketId}` }, summary: `owner:${ticketId}:unknown` };
	const roundSpec = spec.rounds[Math.min(round, spec.rounds.length - 1)]!;
	if (step === 0) {
		return {
			turn: {
				calls: [
					withIntent(request, "bash", {
						command: commitScript(spec.branch, roundSpec.write, roundSpec.remove ?? [], roundSpec.commitMessage),
					}),
				],
			},
			summary: `owner:${ticketId}:r${round}:commit`,
		};
	}
	if (step === 1) {
		const commitOutput = playedCalls(messages, latest + 1)[0]?.result ?? "";
		const head = [...commitOutput.matchAll(/\b([0-9a-f]{40})\b/g)].at(-1)?.[1];
		if (!head) return { turn: { text: `Commit did not emit SHA: ${commitOutput}` }, summary: `owner:${ticketId}:r${round}:missing-sha` };
		onSubmitHead(ticketId, round, head);
		return {
			turn: {
				calls: [
					withIntent(request, "dispatch_submit", {
						revision,
						branch: spec.branch,
						head,
						title: spec.title,
						body: `${roundSpec.commitMessage}.\n\nCloses ${spec.closingRef}`,
					}),
				],
			},
			summary: `owner:${ticketId}:r${round}:submit(${head.slice(0, 7)})`,
		};
	}
	return { turn: { text: `Submitted ${ticketId} round ${round}.` }, summary: `owner:${ticketId}:r${round}:done` };
}

type FileExpectation = {
	readonly present: Readonly<Record<string, string>>;
	readonly absent?: readonly string[];
};

const JUDGE_EXPECTATIONS: Readonly<Record<string, FileExpectation>> = {
	T619: { present: { "src/shared.ts": SHARED_DELIVERED } },
	T74: { present: { "src/ask.ts": ASK_DELIVERED }, absent: [CI_FAIL_MARKER] },
	T284: { present: { "src/dispatch.ts": DISPATCH_DELIVERED } },
	T620: { present: { "config.json": CONFIG_DELIVERED } },
	closure: { present: { "README.md": CONFIG_BASELINE, "config.json": CONFIG_DELIVERED } },
};

function inspectCommand(expectation: FileExpectation): string {
	const paths = [...Object.keys(expectation.present), ...(expectation.absent ?? [])];
	const checks = paths.map(
		(filePath) =>
			`printf 'FILE %s ' ${quoteShell(filePath)}; if [ -f ${quoteShell(filePath)} ]; then base64 < ${quoteShell(filePath)} | tr -d '\\n'; else printf MISSING; fi; echo`,
	);
	return ["printf 'HEAD '; git rev-parse HEAD", ...checks].join("; ");
}

function evaluateInspection(expectation: FileExpectation, output: string): { ok: boolean; note: string } {
	const head = /HEAD ([0-9a-f]{40})/.exec(output)?.[1] ?? "unknown";
	const parts: string[] = [];
	let ok = head !== "unknown";
	const extract = (filePath: string): string | null => {
		const escaped = filePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		const encoded = new RegExp(`FILE ${escaped} (\\S+)`).exec(output)?.[1];
		return encoded === undefined || encoded === "MISSING" ? null : Buffer.from(encoded, "base64").toString("utf8");
	};
	for (const [filePath, expected] of Object.entries(expectation.present)) {
		const actual = extract(filePath);
		const matched = actual === expected;
		if (!matched) ok = false;
		parts.push(`${filePath}=${matched ? "ok" : JSON.stringify(actual)}`);
	}
	for (const filePath of expectation.absent ?? []) {
		const actual = extract(filePath);
		const matched = actual === null;
		if (!matched) ok = false;
		parts.push(`${filePath}=${matched ? "absent" : "present"}`);
	}
	return { ok, note: `HEAD ${head}; ${parts.join("; ")}` };
}

function decideJudge(
	request: ProviderRequest,
	messages: readonly ParsedWireMessage[],
	role: string,
	ticketId: string,
	brief: string,
): { turn: ScriptedTurn; summary: string } {
	const ticket = ticketFromBrief(brief);
	const expectation = role === "closure" ? JUDGE_EXPECTATIONS.closure! : JUDGE_EXPECTATIONS[ticketId];
	if (!expectation)
		return { turn: { text: `Unknown judge expectation for ${ticketId}/${role}` }, summary: `judge:${ticketId}:${role}:unknown` };
	const step = messages.filter((message) => message.role === "assistant").length;
	if (step === 0) {
		return {
			turn: { calls: [withIntent(request, "bash", { command: inspectCommand(expectation) })] },
			summary: `judge:${ticketId}:${role}:inspect`,
		};
	}
	if (step === 1) {
		const output = playedCalls(messages, 0).find((call) => call.name === "bash")?.result ?? "";
		const verdict = evaluateInspection(expectation, output);
		return {
			turn: {
				calls: [
					withIntent(request, "dispatch_verdict", {
						revision: ticket.revision,
						ok: verdict.ok,
						note: verdict.note,
					}),
				],
			},
			summary: `judge:${ticketId}:${role}:verdict(${verdict.ok ? "pass" : "fail"})`,
		};
	}
	return { turn: { text: `Verdict recorded for ${ticketId} ${role}.` }, summary: `judge:${ticketId}:${role}:done` };
}

async function loadRootAgenda(dataDir: string): Promise<Agenda | null> {
	const files = createAgendaFiles(dataDir);
	const list = await files.list();
	if (!list.ok) throw new Error(`Cannot list agendas: ${list.error.message}`);
	for (const entry of list.value) {
		const loaded = await files.load(entry.id);
		if (!loaded.ok) throw new Error(`Cannot load agenda ${entry.id}: ${loaded.error.message}`);
		if (belongsTo(loaded.value, { repo: ROOT_REPO, number: ROOT_ISSUE })) return loaded.value;
	}
	return null;
}

function readSeatSessions(
	dataDir: string,
	agendaId: string,
): { file: string; id: string; parent: string | null; role: string; ticket: string }[] {
	const dir = join(dataDir, "sessions", agendaId);
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith(".jsonl"))
		.sort()
		.map((name) => {
			const file = join(dir, name);
			const raw = readFileSync(file, "utf8");
			let header: z.infer<typeof sessionHeaderSchema> | null = null;
			for (const line of raw.split("\n")) {
				if (!line) continue;
				const parsed = sessionHeaderSchema.safeParse(JSON.parse(line));
				if (parsed.success) {
					header = parsed.data;
					break;
				}
			}
			const seat = /You are the ([\w-]+) seat for dispatch ticket (\S+?)\. /.exec(raw);
			return {
				file,
				id: header?.id ?? "",
				parent: header?.parentSession ?? null,
				role: seat?.[1] ?? "?",
				ticket: seat?.[2] ?? "?",
			};
		});
}

function showFileOnMain(githubDir: string, repo: string, filePath: string): string | null {
	const result = git(remotePath(githubDir, repo), ["show", `main:${filePath}`], true);
	return result.code === 0 ? `${result.stdout}\n` : null;
}

function isolatedEnv(paths: {
	binDir: string;
	home: string;
	agentDir: string;
	daemonDir: string;
	xdgConfig: string;
	xdgData: string;
	xdgState: string;
	xdgCache: string;
	tmpDir: string;
	dataDir: string;
	githubDir: string;
}): Record<string, string> {
	const env: Record<string, string> = {
		PATH: `${paths.binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: paths.home,
		PI_CODING_AGENT_DIR: paths.agentDir,
		OMP_DAEMON_DIR: paths.daemonDir,
		XDG_CONFIG_HOME: paths.xdgConfig,
		XDG_DATA_HOME: paths.xdgData,
		XDG_STATE_HOME: paths.xdgState,
		XDG_CACHE_HOME: paths.xdgCache,
		TMPDIR: paths.tmpDir,
		TERM: "dumb",
		OMOMP_LANG: "en",
		OMP_AUTH_ENCRYPT: "0",
		OMP_DISPATCH_WORKFLOW_PRESET: "role-split",
		OMP_DISPATCH_DIR: paths.dataDir,
		OMP_DISPATCH_RECOMPUTE_SECONDS: "2",
		OMP_DISPATCH_MEERKAT_CONFIG: "",
		SIM_GITHUB_DIR: paths.githubDir,
	};
	for (const key of ["USER", "LOGNAME", "LANG", "LC_ALL", "SHELL"]) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	return env;
}

function buildConfigJson(): JsonObject {
	const config: Record<string, JsonValue> = {
		auth: { encrypt: false },
		skills: { enabled: false },
		startup: { showSplash: false, setupWizard: false },
		models: { noSpotlight: true },
		retry: { enabled: false },
		enabledModels: [MODEL_SPEC],
		modelRoles: {
			default: MODEL_SPEC,
			task: MODEL_SPEC,
			smol: MODEL_SPEC,
			slow: MODEL_SPEC,
		},
		task: {
			maxRecursionDepth: 1,
			agentModelOverrides: {
				"dispatch-owner": MODEL_SPEC,
				"dispatch-reviewer": MODEL_SPEC,
			},
		},
	};
	return config;
}

export async function runRealOmp618E2e(options?: {
	readonly deadlineMs?: number;
	readonly keepScratch?: boolean;
}): Promise<RealOmp618Result> {
	const began = Date.now();
	const deadlineMs = options?.deadlineMs ?? DEADLINE_MS;
	const ompBinary = resolveOmpBinary();
	const scratchDir = mkdtempSync("/tmp/dispatch-e2e-618-");
	const home = join(scratchDir, "home");
	const agentDir = join(home, ".omp", "agent");
	const agentsDir = join(agentDir, "agents");
	const daemonDir = join(agentDir, "daemon");
	const xdgConfig = join(scratchDir, "xdg", "config");
	const xdgData = join(scratchDir, "xdg", "data");
	const xdgState = join(scratchDir, "xdg", "state");
	const xdgCache = join(scratchDir, "xdg", "cache");
	const tmpDir = join(scratchDir, "tmp");
	const workDir = join(scratchDir, "work");
	const dataDir = join(scratchDir, "data");
	const mainSessions = join(scratchDir, "main-sessions");
	const githubDir = join(scratchDir, "github");

	for (const dir of [
		agentDir,
		agentsDir,
		daemonDir,
		xdgConfig,
		xdgData,
		xdgState,
		xdgCache,
		tmpDir,
		workDir,
		dataDir,
		mainSessions,
		githubDir,
	]) {
		mkdirSync(dir, { recursive: true });
	}
	for (const agent of ["dispatch-owner", "dispatch-reviewer"]) {
		cpSync(join(ROOT, "agents", `${agent}.md`), join(agentsDir, `${agent}.md`));
	}

	const binDir = seedGitHub(githubDir, {
		viewer: "e2e-bot",
		ciDefault: "SUCCESS",
		repos: {
			[REPO_CONFIG]: {
				defaultBranch: "main",
				requiredChecks: ["ci"],
				files: { "README.md": CONFIG_BASELINE, "config.json": '{"version":1}\n' },
			},
			[REPO_SHARED]: {
				defaultBranch: "main",
				requiredChecks: ["ci"],
				files: { "README.md": "shared baseline\n", "src/shared.ts": "export const SHARED_VERSION = 1;\n" },
			},
			[REPO_ASK]: {
				defaultBranch: "main",
				requiredChecks: ["ci"],
				ciFailMarker: CI_FAIL_MARKER,
				files: { "README.md": "omp-ask-ng baseline\n", "src/ask.ts": "export const ASK_READY = false;\n" },
			},
			[REPO_DISPATCH]: {
				defaultBranch: "main",
				requiredChecks: ["ci"],
				files: { "README.md": "omp-dispatch baseline\n", "src/dispatch.ts": "export const DISPATCH_READY = false;\n" },
			},
		},
		issues: [
			{
				repo: REPO_CONFIG,
				number: 618,
				title: "Delivery train #618: shared contract + ask-ng, dispatch & config adoption + acceptance",
				body: "Coordinate Wave 1 (#619 in oh-my-omp/shared), Wave 2 (#74 in oh-my-omp/omp-ask-ng, #284 in oh-my-omp/omp-dispatch, #620 in oh-my-omp/omp-config), and Wave 3 (#621 acceptance).",
				children: [
					{ owner: "oh-my-omp", name: "omp-config", number: 619 },
					{ owner: "oh-my-omp", name: "omp-ask-ng", number: 74 },
					{ owner: "oh-my-omp", name: "omp-dispatch", number: 284 },
					{ owner: "oh-my-omp", name: "omp-config", number: 620 },
					{ owner: "oh-my-omp", name: "omp-config", number: 621 },
				],
			},
			{
				repo: REPO_CONFIG,
				number: 619,
				title: "Deliver shared contract v2",
				body: "- **Repo**: `oh-my-omp/shared`\n- Depends on: 无\n\nDeliver `src/shared.ts` v2 in `oh-my-omp/shared`.",
			},
			{
				repo: REPO_ASK,
				number: 74,
				title: "Adopt shared contract in omp-ask-ng",
				body: "- **Repo**: `oh-my-omp/omp-ask-ng`\n- Depends on: oh-my-omp/omp-config#619：requires shared contract v2\n\nDeliver `src/ask.ts`.",
			},
			{
				repo: REPO_DISPATCH,
				number: 284,
				title: "Adopt shared contract in omp-dispatch",
				body: "- **Repo**: `oh-my-omp/omp-dispatch`\n- Depends on: oh-my-omp/omp-config#619：requires shared contract v2\n\nDeliver `src/dispatch.ts`.",
			},
			{
				repo: REPO_CONFIG,
				number: 620,
				title: "Adopt shared contract in omp-config",
				body: "- **Repo**: `oh-my-omp/omp-config`\n- Depends on: oh-my-omp/omp-config#619：requires shared contract v2\n\nDeliver updated `config.json` in `oh-my-omp/omp-config`.",
			},
			{
				repo: REPO_CONFIG,
				number: 621,
				title: "End-to-end integration acceptance verification",
				body: "类型：总体验收\n- **Repo**: `oh-my-omp/omp-config`\n- Depends on: oh-my-omp/omp-config#619 oh-my-omp/omp-ask-ng#74 oh-my-omp/omp-dispatch#284 oh-my-omp/omp-config#620\n\nIntegration acceptance verification; no repository code change required.",
			},
		],
	});

	const observedTurns: ObservedTurn[] = [];
	const submittedHeads = new Map<string, string[]>();
	let failedHeadT74: string | null = null;
	let fixedHeadT74: string | null = null;
	let closureEscalationReason: string | null = null;
	let fatalToolError: string | null = null;

	const provider = startScriptedProvider({
		kind: "dynamic",
		reply(request) {
			const messages = parseWireMessages(request.messages);
			for (const call of playedCalls(messages, 0)) {
				if (call.name.startsWith("dispatch_") && parseToolReply(call.result).ok === false) {
					fatalToolError ??= `${call.name} failed: ${call.result.slice(0, 300)}`;
				}
			}
			const caller = classifyCaller(messages);
			if (!caller) return undefined;
			const onSubmitHead = (ticketId: string, round: number, head: string) => {
				const heads = submittedHeads.get(ticketId) ?? [];
				heads[round] = head;
				submittedHeads.set(ticketId, heads);
				if (ticketId === "T74" && round === 0) failedHeadT74 = head;
				if (ticketId === "T74" && round === 1) fixedHeadT74 = head;
			};
			let decided: { turn: ScriptedTurn; summary: string };
			let headInBrief: string | null = null;
			if (caller.kind === "main") {
				decided = decideMain(request, messages, (reason) => {
					closureEscalationReason ??= reason;
				});
			} else if (caller.kind === "owner") {
				decided = decideOwner(request, messages, caller.ticketId, caller.brief, onSubmitHead);
			} else {
				const parsed = ticketFromBrief(caller.brief);
				headInBrief = parsed.pr?.head ?? null;
				decided = decideJudge(request, messages, caller.role, caller.ticketId, caller.brief);
			}
			observedTurns.push({
				index: request.index,
				caller,
				toolNames: [...request.toolNames],
				summary: decided.summary,
				headInBrief,
				atMs: Date.now() - began,
			});
			return decided.turn;
		},
	});

	writeFileSync(join(agentDir, "models.yml"), modelsYaml(provider.baseUrl, [{ id: MODEL_ID }]));
	writeFileSync(join(agentDir, "config.yml"), `${JSON.stringify(buildConfigJson(), null, 2)}\n`);

	const stdoutFile = join(scratchDir, "omp.stdout.jsonl");
	const stderrFile = join(scratchDir, "omp.stderr.log");
	const stdoutFd = openSync(stdoutFile, "a");
	const stderrFd = openSync(stderrFile, "a");

	let proc: Subprocess<"pipe", number, number> | null = null;
	const failures: string[] = [];
	let exitCode: number | null = null;

	try {
		proc = Bun.spawn(
			[
				ompBinary,
				"--mode",
				"rpc",
				"--no-ui",
				"--no-title",
				"--no-extensions",
				"-e",
				join(ROOT, "index.ts"),
				"--model",
				MODEL_SPEC,
				"--session-dir",
				mainSessions,
				"--dispatch",
				ROOT_REF,
			],
			{
				cwd: workDir,
				stdin: "pipe",
				stdout: stdoutFd,
				stderr: stderrFd,
				env: isolatedEnv({
					binDir,
					home,
					agentDir,
					daemonDir,
					xdgConfig,
					xdgData,
					xdgState,
					xdgCache,
					tmpDir,
					dataDir,
					githubDir,
				}),
			},
		);
		closeSync(stdoutFd);
		closeSync(stderrFd);

		const deadline = Date.now() + deadlineMs;
		let agenda: Agenda | null = null;
		for (;;) {
			agenda = await loadRootAgenda(dataDir);
			if (agenda?.lifecycle === "completed") break;
			if (fatalToolError !== null) {
				failures.push(fatalToolError);
				break;
			}
			if (proc.exitCode !== null) {
				failures.push(`omp exited early with code ${proc.exitCode} before agenda completion`);
				break;
			}
			if (Date.now() > deadline) {
				failures.push(
					`timed out after ${deadlineMs}ms waiting for completion; agenda=${JSON.stringify(
						agenda?.tickets.map((ticket) => ({ id: ticket.id, state: ticket.state, revision: ticket.revision })),
					)}`,
				);
				break;
			}
			await Bun.sleep(250);
		}

		proc.stdin.end();
		const waited = await Promise.race([proc.exited, Bun.sleep(EXIT_GRACE_MS).then(() => null)]);
		if (waited === null) {
			proc.kill("SIGKILL");
			await proc.exited;
			failures.push(`omp did not exit within ${EXIT_GRACE_MS}ms after completion`);
		} else {
			exitCode = waited;
			if (exitCode !== 0) failures.push(`omp exited with code ${exitCode}, expected 0`);
		}

		const finalAgenda = await loadRootAgenda(dataDir);
		if (finalAgenda?.lifecycle !== "completed") {
			failures.push(`final agenda lifecycle is ${finalAgenda?.lifecycle ?? "missing"}, expected completed`);
		}

		if (provider.requests.length === 0) {
			failures.push("scripted provider received 0 HTTP requests");
		}
		const unscripted = provider.requests.filter((request) => request.reply.kind === "unscripted");
		if (unscripted.length > 0) {
			failures.push(`scripted provider served ${unscripted.length} unscripted replies (first request #${unscripted[0]!.index})`);
		}

		const mainTurns = observedTurns.filter((turn) => turn.caller.kind === "main");
		const ownerTurns = observedTurns.filter((turn) => turn.caller.kind === "owner");
		const judgeTurns = observedTurns.filter((turn) => turn.caller.kind === "judge");
		if (mainTurns.length === 0) failures.push("observed 0 Main wire requests");
		if (ownerTurns.length === 0) failures.push("observed 0 Owner wire requests");
		if (judgeTurns.length === 0) failures.push("observed 0 Judge wire requests");

		for (const turn of mainTurns) {
			if (!turn.toolNames.includes("dispatch_ticket") || !turn.toolNames.includes("dispatch_step")) {
				failures.push(`Main request #${turn.index} missing dispatch_ticket/dispatch_step: [${turn.toolNames.join(", ")}]`);
			}
			if (turn.toolNames.includes("dispatch_submit") || turn.toolNames.includes("dispatch_verdict")) {
				failures.push(`Main request #${turn.index} exposed seat handoff tool: [${turn.toolNames.join(", ")}]`);
			}
		}
		for (const turn of ownerTurns) {
			if (!turn.toolNames.includes("dispatch_submit") || !turn.toolNames.includes("dispatch_escalate")) {
				failures.push(`Owner request #${turn.index} missing dispatch_submit/dispatch_escalate: [${turn.toolNames.join(", ")}]`);
			}
			if (turn.toolNames.includes("dispatch_step") || turn.toolNames.includes("dispatch_verdict")) {
				failures.push(`Owner request #${turn.index} exposed forbidden tool: [${turn.toolNames.join(", ")}]`);
			}
		}
		for (const turn of judgeTurns) {
			if (!turn.toolNames.includes("dispatch_verdict") || !turn.toolNames.includes("dispatch_escalate")) {
				failures.push(`Judge request #${turn.index} missing dispatch_verdict/dispatch_escalate: [${turn.toolNames.join(", ")}]`);
			}
			if (turn.toolNames.includes("dispatch_submit") || turn.toolNames.includes("dispatch_step")) {
				failures.push(`Judge request #${turn.index} exposed forbidden tool: [${turn.toolNames.join(", ")}]`);
			}
		}

		for (const ticketId of ["T619", "T74", "T284", "T620", "T621"]) {
			if (!ownerTurns.some((turn) => turn.caller.kind === "owner" && turn.caller.ticketId === ticketId)) {
				failures.push(`missing Owner wire turn for ${ticketId}`);
			}
		}
		for (const ticketId of ["T619", "T74", "T284", "T620"]) {
			for (const role of ["review", "accept", "postMerge"]) {
				if (!judgeTurns.some((turn) => turn.caller.kind === "judge" && turn.caller.ticketId === ticketId && turn.caller.role === role)) {
					failures.push(`missing ${role} judge wire turn for ${ticketId}`);
				}
			}
		}
		if (!judgeTurns.some((turn) => turn.caller.kind === "judge" && turn.caller.role === "closure")) {
			failures.push("missing closure judge wire turn for root #618");
		}
		if (!closureEscalationReason) {
			failures.push("state machine did not escalate parent closure before landing intermediate branches");
		} else if (!closureEscalationReason.includes("has not landed on default branch")) {
			failures.push(`closure escalation reason did not cite default branch landing invariant: ${closureEscalationReason}`);
		}

		const ghState = readState(githubDir);
		if (!failedHeadT74 || !fixedHeadT74 || failedHeadT74 === fixedHeadT74) {
			failures.push(`T74 did not submit two distinct heads (round1=${failedHeadT74}, round2=${fixedHeadT74})`);
		} else {
			const round1Ci = ciStateOf(githubDir, ghState, REPO_ASK, failedHeadT74);
			if (round1Ci !== "FAILURE") {
				failures.push(`T74 round 1 head ${failedHeadT74} CI state is ${round1Ci}, expected FAILURE`);
			}
			const round2Ci = ciStateOf(githubDir, ghState, REPO_ASK, fixedHeadT74);
			if (round2Ci !== "SUCCESS") {
				failures.push(`T74 round 2 head ${fixedHeadT74} CI state is ${round2Ci}, expected SUCCESS`);
			}
			const judgeOnFailed = judgeTurns.filter(
				(turn) => turn.caller.kind === "judge" && turn.caller.ticketId === "T74" && turn.headInBrief === failedHeadT74,
			);
			if (judgeOnFailed.length > 0) {
				failures.push(`judge seat ran on T74 failed CI head ${failedHeadT74} (${judgeOnFailed.length} requests)`);
			}
		}

		if (finalAgenda) {
			const t74Owners = readSeatSessions(dataDir, finalAgenda.id).filter((session) => session.ticket === "T74" && session.role === "owner");
			if (t74Owners.length < 2) {
				failures.push(`expected at least 2 owner session files for T74 fork-resume, found ${t74Owners.length}`);
			} else if (t74Owners[1]!.parent !== t74Owners[0]!.id) {
				failures.push(
					`second T74 owner session ${t74Owners[1]!.file} has parentSession=${JSON.stringify(t74Owners[1]!.parent)}, expected ${JSON.stringify(t74Owners[0]!.id)}`,
				);
			}
		}

		const ghRequests = readFileSync(join(githubDir, "requests.jsonl"), "utf8").split("\n").filter(Boolean);
		const unhandledGh = ghRequests.filter((line) => line.includes('"unhandled":true'));
		if (unhandledGh.length > 0) {
			failures.push(`simulated GitHub received ${unhandledGh.length} unhandled requests: ${unhandledGh[0]!.slice(0, 300)}`);
		}

		const childPrs = ghState.prs.filter((pr) => !(pr.headBranch === INTERMEDIATE_BRANCH && pr.base === "main"));
		if (childPrs.length !== 4) {
			failures.push(`expected 4 child PRs, found ${childPrs.length}`);
		}
		for (const pr of childPrs) {
			if (pr.base !== INTERMEDIATE_BRANCH) {
				failures.push(`child PR ${pr.repo}#${pr.number} targeted ${pr.base}, expected ${INTERMEDIATE_BRANCH}`);
			}
			if (pr.state !== "MERGED") {
				failures.push(`child PR ${pr.repo}#${pr.number} is ${pr.state}, expected MERGED`);
			}
		}

		const landingPrByRepo = new Map<string, (typeof ghState.prs)[number]>();
		for (const repo of TOUCHED_REPOS) {
			const landingPr = ghState.prs.find(
				(pr) => pr.repo === repo && pr.headBranch === INTERMEDIATE_BRANCH && pr.base === "main" && pr.state === "MERGED",
			);
			if (!landingPr?.mergedAt) {
				failures.push(`missing merged landing PR from ${INTERMEDIATE_BRANCH} to main in ${repo}`);
			} else {
				landingPrByRepo.set(repo, landingPr);
			}
			const remainingIntermediate = branchHead(githubDir, repo, INTERMEDIATE_BRANCH);
			if (remainingIntermediate !== null) {
				failures.push(`${repo} still retains intermediate branch ${INTERMEDIATE_BRANCH} (${remainingIntermediate})`);
			}
		}
		const rootLandingPr = landingPrByRepo.get(REPO_CONFIG);
		if (rootLandingPr?.mergedAt) {
			const rootMergedMs = Date.parse(rootLandingPr.mergedAt);
			for (const repo of [REPO_SHARED, REPO_ASK, REPO_DISPATCH] as const) {
				const nonRoot = landingPrByRepo.get(repo);
				if (nonRoot?.mergedAt && Date.parse(nonRoot.mergedAt) > rootMergedMs) {
					failures.push(
						`non-root landing PR ${nonRoot.repo}#${nonRoot.number} merged (${nonRoot.mergedAt}) after root landing PR (${rootLandingPr.mergedAt})`,
					);
				}
			}
		}

		const expectedClosed: readonly [string, number][] = [
			[REPO_CONFIG, 618],
			[REPO_CONFIG, 619],
			[REPO_ASK, 74],
			[REPO_DISPATCH, 284],
			[REPO_CONFIG, 620],
			[REPO_CONFIG, 621],
		];
		for (const [repo, number] of expectedClosed) {
			const issue = ghState.issues.find((item) => item.repo === repo && item.number === number);
			if (!issue) failures.push(`missing issue ${repo}#${number} in GitHub state`);
			else if (issue.state !== "CLOSED") failures.push(`issue ${repo}#${number} is ${issue.state}, expected CLOSED`);
		}

		const sharedActual = showFileOnMain(githubDir, REPO_SHARED, "src/shared.ts");
		if (sharedActual !== SHARED_DELIVERED) {
			failures.push(`${REPO_SHARED}@main:src/shared.ts is ${JSON.stringify(sharedActual)}, expected ${JSON.stringify(SHARED_DELIVERED)}`);
		}
		const askActual = showFileOnMain(githubDir, REPO_ASK, "src/ask.ts");
		if (askActual !== ASK_DELIVERED) {
			failures.push(`${REPO_ASK}@main:src/ask.ts is ${JSON.stringify(askActual)}, expected ${JSON.stringify(ASK_DELIVERED)}`);
		}
		const askMarker = showFileOnMain(githubDir, REPO_ASK, CI_FAIL_MARKER);
		if (askMarker !== null) {
			failures.push(`${REPO_ASK}@main still contains ${CI_FAIL_MARKER}`);
		}
		const dispatchActual = showFileOnMain(githubDir, REPO_DISPATCH, "src/dispatch.ts");
		if (dispatchActual !== DISPATCH_DELIVERED) {
			failures.push(
				`${REPO_DISPATCH}@main:src/dispatch.ts is ${JSON.stringify(dispatchActual)}, expected ${JSON.stringify(DISPATCH_DELIVERED)}`,
			);
		}
		const configActual = showFileOnMain(githubDir, REPO_CONFIG, "config.json");
		if (configActual !== CONFIG_DELIVERED) {
			failures.push(`${REPO_CONFIG}@main:config.json is ${JSON.stringify(configActual)}, expected ${JSON.stringify(CONFIG_DELIVERED)}`);
		}

		const gitHeads: Record<string, string | null> = {
			[REPO_SHARED]: branchHead(githubDir, REPO_SHARED, "main"),
			[REPO_ASK]: branchHead(githubDir, REPO_ASK, "main"),
			[REPO_DISPATCH]: branchHead(githubDir, REPO_DISPATCH, "main"),
			[REPO_CONFIG]: branchHead(githubDir, REPO_CONFIG, "main"),
		};

		const timeline = observedTurns.map((turn) => `[+${(turn.atMs / 1000).toFixed(2)}s] #${turn.index} ${turn.summary}`);
		const ok = failures.length === 0;
		const cleanedUp = ok && !options?.keepScratch;
		if (cleanedUp) rmSync(scratchDir, { recursive: true, force: true });

		return {
			ok,
			failures,
			durationMs: Date.now() - began,
			requestCount: provider.requests.length,
			exitCode,
			gitHeads,
			timeline,
			scratchDir,
			cleanedUp,
		};
	} catch (error) {
		proc?.kill("SIGKILL");
		await proc?.exited;
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			failures: [...failures, message],
			durationMs: Date.now() - began,
			requestCount: provider.requests.length,
			exitCode,
			gitHeads: {},
			timeline: observedTurns.map((turn) => `[+${(turn.atMs / 1000).toFixed(2)}s] #${turn.index} ${turn.summary}`),
			scratchDir,
			cleanedUp: false,
		};
	} finally {
		await provider.stop();
	}
}

if (import.meta.main) {
	const result = await runRealOmp618E2e();
	const seconds = (result.durationMs / 1000).toFixed(2);
	console.log(`=== Real-omp #618 role-split E2E (${result.ok ? "PASS" : "FAIL"} in ${seconds}s) ===`);
	console.log(`HTTP SSE requests: ${result.requestCount} | omp exit code: ${result.exitCode ?? "null"}`);
	console.log(
		`Waves completed: createBranch(${INTERMEDIATE_BRANCH}) -> Wave 1 (T619 -> shared) -> Wave 2 (T74 CI fail-then-fix + T284 + T620 parallel) -> Wave 3 (T621 noCode) -> Closure -> Escalated -> Main lands (${INTERMEDIATE_BRANCH} -> main, root last) -> Done (#618)`,
	);
	console.log("Git main heads:");
	for (const [repo, head] of Object.entries(result.gitHeads)) {
		console.log(`  ${repo}@main = ${head ?? "missing"}`);
	}
	console.log("Timeline:");
	for (const line of result.timeline) console.log(`  ${line}`);
	if (result.ok) {
		console.log(`Scratch cleaned up: ${result.cleanedUp}`);
		process.exit(0);
	}
	console.error(`Failures (${result.failures.length}):`);
	for (const failure of result.failures) console.error(`  - ${failure}`);
	console.error(`Scratch retained for debugging: ${result.scratchDir}`);
	process.exit(1);
}
