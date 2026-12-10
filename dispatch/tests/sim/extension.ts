import { appendFileSync, readFileSync } from "node:fs";
import { z } from "@oh-my-pi/omptype/zod";
import {
	type Api,
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	type Model,
	type SimpleStreamOptions,
	type ToolCall,
} from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { type Expect, type OwnerRound, scenarioSchema, type TicketSpec } from "./scenario.ts";

const scenarioPath = process.env.SIM_SCENARIO;
if (!scenarioPath) throw new Error("SIM_SCENARIO must name the scenario JSON");
const scenario = scenarioSchema.parse(JSON.parse(readFileSync(scenarioPath, "utf8")));
const repo = scenario.repo;
let callCounter = 0;

type Message = Context["messages"][number];
type Step = { call: { name: string; args: Record<string, unknown> } } | { text: string } | { fail: string };
type Played = { name: string; result: string };
const replyTicketSchema = z.object({
	state: z.string(),
	revision: z.number(),
	notes: z.array(z.object({ kind: z.string() }).passthrough()).optional(),
});
const replySchema = z
	.object({
		ok: z.boolean().optional(),
		value: z
			.object({ launchable: z.array(z.string()).optional(), ticket: replyTicketSchema.optional() })
			.passthrough()
			.optional(),
		ticket: replyTicketSchema.optional(),
		agenda: z
			.object({
				effects: z.array(z.object({ id: z.string(), ticketId: z.string(), state: z.object({ kind: z.string() }) }).passthrough()),
			})
			.passthrough()
			.optional(),
		error: z
			.object({ kind: z.string(), error: z.object({ kind: z.string() }).passthrough().optional() })
			.passthrough()
			.optional(),
	})
	.passthrough();
type Reply = z.infer<typeof replySchema>;
const briefTicketSchema = z.object({ id: z.string(), revision: z.number(), notes: z.array(z.unknown()).optional() }).passthrough();
const intentSchema = z.object({ required: z.array(z.string()).optional() }).passthrough();

const text = (message: Message): string =>
	typeof message.content === "string"
		? message.content
		: message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const REMINDER = /^Dispatch kept this \S+ seat running/;

function played(messages: Message[], from: number, tool: string | null): Played[] {
	const out: Played[] = [];
	for (let index = from; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall" || (tool !== null && block.name !== tool)) continue;
			const result = messages.slice(index + 1).find((item) => item.role === "toolResult" && item.toolCallId === block.id);
			out.push({ name: block.name, result: result ? text(result) : "" });
		}
	}
	return out;
}

function lastUser(messages: Message[], marker?: RegExp): number {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "assistant" && message.role !== "toolResult" && (!marker || marker.test(text(message)))) return index;
	}
	return -1;
}

function parseReply(result: string): Reply {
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

type Ask = { call: { name: string; args: Record<string, unknown> } } | { shell: string };
type MainPlan = Generator<Ask, void, Reply>;

function* startPlan(trigger: string): MainPlan {
	if (scenario.resumeFirst) yield { call: { name: "dispatch_ticket", args: { resume: { agenda: scenario.resumeFirst } } } };
	const saved = /Saved agendas: active: ([0-9a-f-]{36})/.exec(trigger);
	const issueRef = (number: number) => ({ owner: repo.owner, repo: repo.name, number });
	const target = { owner: repo.owner, repo: repo.name, branch: "main" };
	const opened = saved
		? yield { call: { name: "dispatch_ticket", args: { resume: { agenda: saved[1] } } } }
		: yield {
				call: {
					name: "dispatch_ticket",
					args: {
						convene: {
							...(scenario.parent === null ? {} : { parent: issueRef(scenario.parent) }),
							tickets: scenario.tickets.map((ticket) => ({
								id: ticket.id,
								issue: issueRef(ticket.issue),
								target,
								...(ticket.dependsOn.length > 0 ? { dependsOn: ticket.dependsOn } : { independent: true as const }),
							})),
						},
					},
				},
			};
	for (const id of opened.value?.launchable ?? [])
		yield {
			call: {
				name: "dispatch_step",
				args: { ticketId: id, launch: true, ...(scenario.launchRole === undefined ? {} : { role: scenario.launchRole }) },
			},
		};
}

function* attentionPlan(trigger: string): MainPlan {
	const keys = /Dispatch needs Main: (.*?)\. launch:/.exec(trigger)?.[1]?.split(", ") ?? [];
	const finish: Ask = {
		call: { name: "dispatch_ticket", args: { finish: { summary: `Simulation ${scenario.name} delivered every ticket.` } } },
	};
	for (const key of keys) {
		const [kind = "", id = "", effect = ""] = key.split(":");
		if (kind === "launch") yield { call: { name: "dispatch_step", args: { ticketId: id, launch: true } } };
		else if (kind === "finish") yield finish;
		else if (kind === "escalated") {
			const read = yield { call: { name: "read", args: { path: `dispatch://${id}:raw` } } };
			const ticket = read.ticket ?? read.value?.ticket;
			const ruled = ticket?.notes?.filter((note) => note.kind === "ruling").length ?? 0;
			const ruling = scenario.tickets.find((item) => item.id === id)?.rulings?.[ruled];
			if (ticket?.state !== "Escalated" || !ruling) continue;
			if (ruling.kind === "unimplemented") {
				yield {
					call: {
						name: "dispatch_step",
						args: { ticketId: id, unimplemented: { revision: ticket.revision, cause: ruling.cause, reason: ruling.reason } },
					},
				};
				continue;
			}
			const status = ruling.retryEffects ? yield { call: { name: "read", args: { path: "dispatch://status:raw" } } } : null;
			const effects = (status?.agenda?.effects ?? [])
				.filter((effect) => effect.ticketId === id && (effect.state.kind === "failed" || effect.state.kind === "uncertain"))
				.map((effect) => ({ effectId: effect.id, disposition: "retry" }));
			yield {
				call: {
					name: "dispatch_step",
					args: {
						ticketId: id,
						resolve: {
							revision: ticket.revision,
							kind: ruling.kind,
							ruling: ruling.ruling,
							to: ruling.to,
							...(ruling.noCode ? { noCode: ruling.noCode } : {}),
							...(effects.length ? { effects } : {}),
						},
					},
				},
			};
		} else if (kind === "failed" && scenario.retryFailed) {
			yield { shell: `while [ ! -f ${quote(scenario.retryFailed)} ]; do sleep 0.2; done` };
			let finished = yield finish;
			while (finished.error?.error?.kind === "ownershipBlocked") {
				yield { shell: "sleep 0.5" };
				finished = yield finish;
			}
			if (finished.ok) return;
			const read = yield { call: { name: "read", args: { path: `dispatch://${id}:raw` } } };
			const ticket = read.ticket ?? read.value?.ticket;
			if (ticket)
				yield {
					call: {
						name: "dispatch_step",
						args: {
							ticketId: id,
							resolve: {
								revision: ticket.revision,
								kind: "operational",
								ruling: `Retry the failed Meerkat record ${effect}.`,
								to: ticket.state,
								effects: [{ effectId: effect, disposition: "retry" }],
							},
						},
					},
				};
		}
	}
}

function mainStep(messages: Message[]): { step: Step; note: string } {
	const index = lastUser(messages, /persistent Dispatch Main coordinator|Dispatch needs Main:/);
	if (index < 0) return { step: { text: "Nothing for Main to decide." }, note: "no trigger" };
	const trigger = text(messages[index]!);
	const plan = /Dispatch needs Main:/.test(trigger) ? attentionPlan(trigger) : startPlan(trigger);
	const history = played(messages, index + 1, null);
	let next = plan.next(parseReply(""));
	for (const item of history) {
		if (next.done) break;
		next = plan.next(parseReply(item.result));
	}
	const note = `${index}:${/Dispatch needs Main: (.*?)\. launch:/.exec(trigger)?.[1] ?? "start"}`;
	if (next.done) return { step: { text: "Waiting for the next dispatch decision." }, note };
	const ask = next.value;
	return {
		step: { call: "call" in ask ? ask.call : { name: "bash", args: { command: ask.shell, timeout: 0 } } },
		note,
	};
}

function ticketOf(brief: string): z.infer<typeof briefTicketSchema> {
	return briefTicketSchema.parse(JSON.parse(brief.slice(brief.lastIndexOf("\n\n") + 2)));
}

function inspect(expect: Expect, hold: string | null): string {
	const wait = hold ? `while [ ! -f ${quote(hold)} ]; do sleep 0.2; done; ` : "";
	const files = Object.keys(expect)
		.map(
			(path) =>
				`printf 'FILE %s ' ${quote(path)}; if [ -f ${quote(path)} ]; then base64 < ${quote(path)} | tr -d '\\n'; else printf MISSING; fi; echo`,
		)
		.join("; ");
	return `${wait}printf 'HEAD '; git rev-parse HEAD; ${files}`;
}

function verdict(expect: Expect, output: string): { ok: boolean; note: string } {
	const head = /HEAD ([0-9a-f]{40})/.exec(output)?.[1] ?? "unknown";
	const findings = Object.entries(expect).map(([path, content]) => {
		const seen = new RegExp(`FILE ${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} (\\S+)`).exec(output)?.[1];
		const actual = seen === undefined || seen === "MISSING" ? null : Buffer.from(seen, "base64").toString("utf8");
		return { path, ok: actual === content, actual };
	});
	return {
		ok: findings.every((item) => item.ok),
		note: `HEAD ${head}; ${findings.map((item) => `${item.path}=${item.actual === null ? "missing" : JSON.stringify(item.actual)}${item.ok ? "" : " (expected different)"}`).join("; ")}`,
	};
}

function commitScript(spec: TicketSpec, write: Record<string, string>, remove: string[], label: string): string {
	const writes = Object.entries(write).map(([path, content]) => `printf '%s' ${quote(content)} | tee -- ${quote(path)} >/dev/null`);
	const removes = remove.map((path) => `git rm -q --ignore-unmatch ${quote(path)}`);
	return [
		"set -e",
		`git switch -q -C sim-${spec.id}`,
		...writes,
		...removes,
		"git add -A",
		`git -c user.name=sim -c user.email=sim@local commit -q --allow-empty -m ${quote(`${spec.id} ${label}`)}`,
		`git push -q --force origin HEAD:refs/heads/sim-${spec.id}`,
		"git rev-parse HEAD",
	].join("\n");
}

function ownerStep(messages: Message[], spec: TicketSpec, brief: string): { step: Step; note: string } {
	const latest = lastUser(messages);
	const prompt = text(messages[latest]!);
	const continued = /Continue ticket \S+ at revision (\d+)/.exec(prompt);
	const ticket = ticketOf(brief);
	const revision = continued ? Number(continued[1]) : ticket.revision;
	const handoffs = played(messages.slice(0, latest), 0, null).filter(
		(item) => (item.name === "dispatch_submit" || item.name === "dispatch_escalate") && parseReply(item.result).ok === true,
	).length;
	const abandoned = continued ? 0 : (ticket.notes ?? []).filter((note) => JSON.stringify(note).includes("ended without a handoff")).length;
	const round = handoffs + abandoned;
	const owner: OwnerRound = spec.owner[Math.min(round, spec.owner.length - 1)]!;
	const step = messages.slice(latest + 1).filter((message) => message.role === "assistant").length;
	const note = `round ${round} step ${step} revision ${revision}`;
	if (owner.kind === "quit") return { step: { text: "I cannot finish this ticket." }, note };
	if (owner.kind === "commit" && owner.stopFirst && !REMINDER.test(prompt))
		return { step: { text: "Stopping before the work is committed." }, note: `${note} stalled` };
	if (owner.kind === "escalate")
		return {
			step:
				step === 0
					? {
							call: {
								name: "dispatch_escalate",
								args: {
									revision,
									kind: owner.escalation,
									reason: owner.reason,
									...(owner.escalation === "blocked" ? { cause: owner.cause } : owner.tier ? { tier: owner.tier } : {}),
								},
							},
						}
					: { text: "Escalated." },
			note,
		};
	const before = owner.before ?? [];
	const pre = before[step];
	if (pre?.kind === "call") return { step: { call: { name: pre.name, args: pre.args } }, note };
	if (pre?.kind === "wait")
		return {
			step: { call: { name: "bash", args: { command: `while [ ! -f ${quote(pre.marker)} ]; do sleep 0.2; done`, timeout: 0 } } },
			note,
		};
	const at = step - before.length;
	if (at === 0)
		return {
			step: { call: { name: "bash", args: { command: commitScript(spec, owner.write, owner.remove ?? [], `round ${round}`) } } },
			note,
		};
	if (at === 1) {
		const committed = played(messages, latest + 1, null)[before.length]?.result;
		const head = [...(committed ?? "").matchAll(/\b([0-9a-f]{40})\b/g)].at(-1)?.[1];
		if (!head) return { step: { text: `Commit failed: ${committed ?? "no output"}` }, note };
		return {
			step: {
				call: {
					name: "dispatch_submit",
					args: {
						revision,
						branch: `sim-${spec.id}`,
						head,
						title: `Sim ${spec.id}`,
						body: `Closes #${spec.issue}`,
					},
				},
			},
			note,
		};
	}
	if (at === 2 && owner.after?.kind === "block")
		return {
			step: { call: { name: "bash", args: { command: `while [ ! -f ${quote(owner.after.marker)} ]; do sleep 0.2; done`, timeout: 0 } } },
			note,
		};
	if (at === 2 && owner.after?.kind === "push")
		return {
			step: {
				call: {
					name: "bash",
					args: {
						command: `while [ ! -f ${quote(owner.after.waitFor)} ]; do sleep 0.2; done\n${commitScript(spec, owner.after.write, [], `round ${round} follow-up`)}`,
						timeout: 0,
					},
				},
			},
			note,
		};
	return { step: { text: "Handed off." }, note };
}

function gateStep(messages: Message[], role: string, ticketId: string, brief: string): { step: Step; note: string } {
	const ticket = ticketOf(brief);
	const spec = scenario.tickets.find((item) => item.id === ticketId);
	const expect = scenario.parentRoles.includes(role) ? scenario.closure : (spec!.judgeExpect?.[role] ?? spec!.gate);
	const hold = spec?.hold?.roles.some((item) => item === role) ? spec.hold.marker : null;
	const step = messages.filter((message) => message.role === "assistant" && message.stopReason !== "error").length;
	if (spec?.judgeFailure?.role === role && step === 0) {
		const failedBefore = readFileSync(scenario.log, "utf8")
			.split("\n")
			.filter(Boolean)
			.some((line) => {
				const entry = JSON.parse(line) as { ticket?: string; role?: string; note?: string };
				return entry.ticket === ticketId && entry.role === role && entry.note === "provider error";
			});
		if (!failedBefore) return { step: { fail: spec.judgeFailure.message }, note: "provider error" };
	}
	if (step === 0) return { step: { call: { name: "bash", args: { command: inspect(expect, hold), timeout: 0 } } }, note: "inspect" };
	if (step === 1) {
		const judged = verdict(expect, played(messages, 0, "bash")[0]?.result ?? "");
		return {
			step: {
				call: {
					name: "dispatch_verdict",
					args: { revision: ticket.revision, ok: judged.ok, note: judged.note },
				},
			},
			note: judged.note,
		};
	}
	return { step: { text: "Verdict recorded." }, note: "done" };
}

function respond(model: Model<Api>, context: Context, options?: SimpleStreamOptions) {
	const messages = context.messages;
	let decided: { step: Step; note: string };
	let who: Record<string, string> = { kind: "main" };
	if (model.id === "main") decided = mainStep(messages);
	else {
		const brief = text(messages[messages.findIndex((message) => message.role === "user")]!);
		const seat = /You are the ([\w-]+) seat for dispatch ticket (\S+?)\. /.exec(brief);
		if (!seat) throw new Error(`Seat brief not recognised: ${brief.slice(0, 200)}`);
		const [role, ticketId] = [seat[1]!, seat[2]!];
		who = { kind: "seat", role, ticket: ticketId };
		const spec = scenario.tickets.find((item) => item.id === ticketId);
		decided = scenario.workRoles.includes(role) ? ownerStep(messages, spec!, brief) : gateStep(messages, role, ticketId, brief);
	}
	const withIntent = (name: string, args: Record<string, unknown>) => {
		const schema = intentSchema.safeParse(context.tools?.find((tool) => tool.name === name)?.parameters);
		return schema.success && schema.data.required?.includes("i") ? { i: "Simulated step", ...args } : args;
	};
	appendFileSync(
		scenario.log,
		`${JSON.stringify({
			at: Date.now(),
			session: options?.sessionId ?? null,
			...who,
			note: decided.note,
			tools: (context.tools ?? []).map((tool) => tool.name),
			step: "call" in decided.step ? decided.step.call : "fail" in decided.step ? { error: decided.step.fail } : decided.step,
		})}\n`,
	);
	const partial: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 100,
			output: 50,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 150,
			cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	const stream = createAssistantMessageEventStream();
	stream.push({ type: "start", partial });
	if ("fail" in decided.step) {
		const failure: AssistantMessage = { ...partial, stopReason: "error", errorMessage: decided.step.fail };
		stream.push({ type: "error", reason: "error", error: failure });
	} else if ("call" in decided.step) {
		const call: ToolCall = {
			type: "toolCall",
			id: `sim_${++callCounter}_${Date.now().toString(36)}`,
			name: decided.step.call.name,
			arguments: withIntent(decided.step.call.name, decided.step.call.args),
		};
		partial.content.push(call);
		stream.push({ type: "toolcall_start", contentIndex: 0, partial });
		stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(call.arguments), partial });
		stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial });
		partial.stopReason = "toolUse";
		stream.push({ type: "done", reason: "toolUse", message: partial });
	} else {
		partial.content.push({ type: "text", text: decided.step.text });
		stream.push({ type: "text_start", contentIndex: 0, partial });
		stream.push({ type: "text_delta", contentIndex: 0, delta: decided.step.text, partial });
		stream.push({ type: "text_end", contentIndex: 0, content: decided.step.text, partial });
		stream.push({ type: "done", reason: "stop", message: partial });
	}
	return stream;
}

export default function simulation(pi: ExtensionAPI): void {
	const model = (id: string, name: string) => ({
		id,
		name,
		reasoning: false,
		input: ["text" as const],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 32_768,
	});
	pi.registerProvider("sim", {
		api: "sim-script",
		baseUrl: "sim://local",
		apiKey: "sim-literal-key",
		models: [model("main", "Sim Main"), model("seat", "Sim Seat")],
		streamSimple: (model, context, options) => respond(model, context, options),
	});
}
