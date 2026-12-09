import { type ZodLikeSchema, z } from "@oh-my-pi/omptype/zod";
import type { ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { type JSXNode, nativeRendering } from "@oh-my-pi/pi-tui";
import { tr } from "../../omomp-shared/i18n.ts";
import type { ParseError, Result } from "../domain/model.ts";
import type { ControllerOutput, RuntimeError } from "../runtime/controller.ts";
import { clean, node, oneLine } from "./nodes.ts";

export type SeatRefusal = "handedOff" | "identityChanged";

export type ToolError =
	| RuntimeError
	| { kind: "parse"; error: ParseError }
	| { kind: "inactive"; message: string }
	| { kind: "seat"; reason: SeatRefusal };

export type ToolResponse = Result<ControllerOutput, ToolError>;

export type DispatchToolName = "dispatch_ticket" | "dispatch_step" | "dispatch_escalate" | "dispatch_submit" | "dispatch_verdict";

export type ToolCardResult = {
	readonly content?: readonly { readonly type: string; readonly text?: string }[];
	readonly details?: unknown;
	readonly isError?: boolean;
};

export type ToolCard = {
	renderCall(args: unknown, options: ToolRenderResultOptions): JSXNode | undefined;
	renderResult(result: ToolCardResult, options: ToolRenderResultOptions): JSXNode | undefined;
};

export function toolLabel(name: DispatchToolName): string {
	switch (name) {
		case "dispatch_ticket":
			return tr("Dispatch Ticket", "调度工单");
		case "dispatch_step":
			return tr("Dispatch Step", "调度步骤");
		case "dispatch_escalate":
			return tr("Dispatch Escalate", "调度升级");
		case "dispatch_submit":
			return tr("Dispatch Submit", "调度提交");
		case "dispatch_verdict":
			return tr("Dispatch Verdict", "调度裁决");
	}
}

const repoView = z.object({ owner: z.string(), name: z.string() });
const issueView = z.object({ repo: repoView, number: z.number() });
type IssueView = z.infer<typeof issueView>;
const rulingsView = z.array(z.object({ summary: z.string() }));

const ticketOutput = z.object({
	ticket: z.object({
		id: z.string(),
		revision: z.number(),
		issue: issueView,
		state: z.string(),
		pr: z.object({ ref: issueView.nullable(), branch: z.string() }).nullable(),
		terminal: z.object({ kind: z.string() }).nullable(),
		rulings: rulingsView,
	}),
});
const closureOutput = z.object({
	ticket: z.object({
		id: z.string(),
		revision: z.number(),
		state: z.string(),
		stamp: z.object({ parent: issueView }),
		rulings: rulingsView,
	}),
});
const launchedOutput = z.object({ launched: z.array(z.object({ agentId: z.string(), jobId: z.string() })) });
const agendaOutput = z.object({
	agenda: z.object({
		id: z.string(),
		version: z.number(),
		lifecycle: z.string(),
		parent: issueView.nullable(),
		tickets: z.array(z.object({ id: z.string(), state: z.string(), issue: issueView })),
		closure: z.object({ id: z.string(), state: z.string(), stamp: z.object({ parent: issueView }) }).nullable(),
	}),
	launchable: z.array(z.string()),
	asking: z.array(z.object({ ticketId: z.string(), question: z.string() })),
	seated: z.array(z.object({ ticketId: z.string(), roles: z.array(z.string()) })),
});

type Output =
	| { kind: "launched"; view: z.infer<typeof launchedOutput> }
	| { kind: "ticket"; view: z.infer<typeof ticketOutput>["ticket"] }
	| { kind: "closure"; view: z.infer<typeof closureOutput>["ticket"] }
	| { kind: "agenda"; view: z.infer<typeof agendaOutput> };

const codedError = z.object({
	kind: z.enum(["domain", "storage", "source", "host", "process"]),
	error: z.object({ kind: z.string(), message: z.string() }),
});
const workflowError = z.object({ kind: z.literal("workflow"), error: z.object({ source: z.string(), reason: z.string() }) });
const parseError = z.object({ kind: z.literal("parse"), error: z.object({ path: z.string(), reason: z.string() }) });
const inactiveError = z.object({ kind: z.literal("inactive"), message: z.string() });
const seatError = z.object({ kind: z.literal("seat"), reason: z.enum(["handedOff", "identityChanged"]) });

type ErrorView =
	| { kind: "coded"; view: z.infer<typeof codedError> }
	| { kind: "workflow"; view: z.infer<typeof workflowError> }
	| { kind: "parse"; view: z.infer<typeof parseError> }
	| { kind: "inactive"; view: z.infer<typeof inactiveError> }
	| { kind: "seat"; view: z.infer<typeof seatError> };

const succeeded = z.object({ ok: z.literal(true), value: z.unknown() });
const failed = z.object({ ok: z.literal(false), error: z.unknown() });

type Outcome =
	| { kind: "succeeded"; output: Output }
	| { kind: "failed"; error: ErrorView }
	| { kind: "rejected"; reason: string }
	| { kind: "unreadable" };

function read<T>(schema: ZodLikeSchema<T>, value: unknown): T | undefined {
	const parsed = schema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

function readOutput(value: unknown): Output | undefined {
	const launched = read(launchedOutput, value);
	if (launched) return { kind: "launched", view: launched };
	const ticket = read(ticketOutput, value);
	if (ticket) return { kind: "ticket", view: ticket.ticket };
	const closure = read(closureOutput, value);
	if (closure) return { kind: "closure", view: closure.ticket };
	const agenda = read(agendaOutput, value);
	return agenda ? { kind: "agenda", view: agenda } : undefined;
}

function readError(value: unknown): ErrorView | undefined {
	const coded = read(codedError, value);
	if (coded) return { kind: "coded", view: coded };
	const workflow = read(workflowError, value);
	if (workflow) return { kind: "workflow", view: workflow };
	const parse = read(parseError, value);
	if (parse) return { kind: "parse", view: parse };
	const inactive = read(inactiveError, value);
	if (inactive) return { kind: "inactive", view: inactive };
	const seat = read(seatError, value);
	return seat ? { kind: "seat", view: seat } : undefined;
}

function contentText(result: ToolCardResult): string {
	return (result.content ?? []).flatMap((block) => (block.type === "text" && block.text !== undefined ? [block.text] : [])).join("\n");
}

function readOutcome(result: ToolCardResult): Outcome {
	const success = read(succeeded, result.details);
	const output = success ? readOutput(success.value) : undefined;
	if (output) return { kind: "succeeded", output };
	const failure = read(failed, result.details);
	const error = failure ? readError(failure.error) : undefined;
	if (error) return { kind: "failed", error };
	return result.isError === true ? { kind: "rejected", reason: clean(contentText(result)).trim() } : { kind: "unreadable" };
}

const ticketArgs = z.object({
	convene: z
		.object({
			parent: z.object({ owner: z.string(), repo: z.string(), number: z.number() }).optional(),
			tickets: z.array(z.unknown()).optional(),
		})
		.optional(),
	resume: z.object({ agenda: z.string().optional() }).optional(),
	finish: z.object({ summary: z.string().optional() }).optional(),
});
const stepArgs = z.object({
	ticketId: z.string().optional(),
	launch: z.boolean().optional(),
	role: z.string().optional(),
	resolve: z.object({ revision: z.number().optional(), kind: z.string().optional(), to: z.string().optional() }).optional(),
	unimplemented: z.object({ revision: z.number().optional(), cause: z.string().optional() }).optional(),
});
const escalateArgs = z.object({ kind: z.string().optional(), cause: z.string().optional(), reason: z.string().optional() });
const submitArgs = z.object({ branch: z.string().optional(), head: z.string().optional(), title: z.string().optional() });
const verdictArgs = z.object({ ok: z.boolean().optional(), note: z.string().optional() });

function issueText(issue: IssueView): string {
	return clean(`${issue.repo.owner}/${issue.repo.name}#${issue.number}`);
}

function joined(parts: readonly (string | undefined)[]): string {
	return parts.filter((part): part is string => part !== undefined && part.length > 0).join(" · ");
}

function ticketSummary(args: unknown): string {
	const parsed = ticketArgs.safeParse(args);
	if (!parsed.success) return "";
	const { convene, resume, finish } = parsed.data;
	if (convene) {
		const parent = convene.parent ? `${convene.parent.owner}/${convene.parent.repo}#${convene.parent.number}` : undefined;
		const count = convene.tickets?.length ?? 0;
		return joined([tr("convene", "召集"), parent, tr(count === 1 ? "1 ticket" : `${count} tickets`, `${count} 个工单`)]);
	}
	if (resume) return joined([tr("resume", "接续"), resume.agenda]);
	if (finish) return joined([tr("finish", "收尾"), finish.summary]);
	return "";
}

function stepSummary(args: unknown): string {
	const parsed = stepArgs.safeParse(args);
	if (!parsed.success) return "";
	const { ticketId, launch, role, resolve, unimplemented } = parsed.data;
	if (resolve)
		return joined([
			ticketId,
			tr("resolve", "裁决"),
			resolve.kind,
			resolve.to === undefined ? undefined : `→ ${resolve.to}`,
			resolve.revision === undefined ? undefined : `r${resolve.revision}`,
		]);
	if (unimplemented)
		return joined([
			ticketId,
			tr("unimplemented", "判定无法实现"),
			unimplemented.cause,
			unimplemented.revision === undefined ? undefined : `r${unimplemented.revision}`,
		]);
	if (launch) return joined([ticketId, tr("launch", "启动"), role]);
	return joined([ticketId]);
}

function escalateSummary(args: unknown): string {
	const parsed = escalateArgs.safeParse(args);
	return parsed.success ? joined([parsed.data.kind, parsed.data.cause, parsed.data.reason]) : "";
}

function submitSummary(args: unknown): string {
	const parsed = submitArgs.safeParse(args);
	if (!parsed.success) return "";
	const { branch, head, title } = parsed.data;
	return joined([branch === undefined ? undefined : head === undefined ? branch : `${branch} @ ${head.slice(0, 7)}`, title]);
}

function verdictSummary(args: unknown): string {
	const parsed = verdictArgs.safeParse(args);
	if (!parsed.success) return "";
	const { ok, note } = parsed.data;
	return joined([ok === undefined ? undefined : ok ? tr("pass", "通过") : tr("reject", "驳回"), note]);
}

function argsSummary(name: DispatchToolName, args: unknown): string {
	switch (name) {
		case "dispatch_ticket":
			return oneLine(ticketSummary(args));
		case "dispatch_step":
			return oneLine(stepSummary(args));
		case "dispatch_escalate":
			return oneLine(escalateSummary(args));
		case "dispatch_submit":
			return oneLine(submitSummary(args));
		case "dispatch_verdict":
			return oneLine(verdictSummary(args));
	}
}

function headRow(name: DispatchToolName, args: unknown): JSXNode {
	const summary = argsSummary(name, args);
	return node("row", {
		gap: "sm",
		children: [
			node("text", { spans: [{ t: toolLabel(name), s: "toolTitle strong" }], wrap: "none" }),
			summary.length > 0 ? node("text", { text: summary, tone: "muted", wrap: "none", truncate: "end" }) : null,
		],
	});
}

type Pair = readonly [string, string] | readonly [string, string, "error" | "prose"];

function kv(pairs: readonly Pair[]): JSXNode {
	return node("kv", {
		items: pairs.map(([k, v, look]) => ({ k, v: look === "prose" ? v : [{ t: v, s: look ?? "code" }] })),
	});
}

function errorPairs(error: ErrorView): Pair[] {
	const kind = tr("Error", "错误"),
		reason = tr("Reason", "原因");
	switch (error.kind) {
		case "coded":
			return [
				[kind, `${error.view.kind} · ${clean(error.view.error.kind)}`, "error"],
				[reason, clean(error.view.error.message), "prose"],
			];
		case "workflow":
			return [
				[kind, `${error.view.kind} · ${clean(error.view.error.source)}`, "error"],
				[reason, clean(error.view.error.reason), "prose"],
			];
		case "parse":
			return [
				[kind, error.view.error.path.length > 0 ? `${error.view.kind} · ${clean(error.view.error.path)}` : error.view.kind, "error"],
				[reason, clean(error.view.error.reason), "prose"],
			];
		case "inactive":
			return [
				[kind, error.view.kind, "error"],
				[reason, clean(error.view.message), "prose"],
			];
		case "seat":
			return [
				[kind, `${error.view.kind} · ${error.view.reason}`, "error"],
				[
					reason,
					error.view.reason === "handedOff"
						? tr("This seat has already handed off.", "此席位已经交接。")
						: tr("The native seat identity changed.", "原生席位的身份已经变化。"),
					"prose",
				],
			];
	}
}

const NONE = "—";

function agendaBody(view: Extract<Output, { kind: "agenda" }>["view"], expanded: boolean): JSXNode[] {
	const { agenda } = view;
	const summary = kv([
		[tr("Agenda", "议程"), clean(agenda.id)],
		[tr("Lifecycle", "生命周期"), clean(agenda.lifecycle)],
		[tr("Version", "版本"), String(agenda.version)],
		[tr("Parent", "父 issue"), agenda.parent ? issueText(agenda.parent) : NONE],
		[tr("Tickets", "工单"), String(agenda.tickets.length)],
		[tr("Launchable", "可启动"), view.launchable.length > 0 ? view.launchable.map(clean).join(", ") : NONE],
	]);
	if (!expanded) return [summary];
	const seats = new Map(view.seated.map((entry) => [entry.ticketId, entry.roles.map(clean).join(", ")]));
	const rows = [
		...agenda.tickets.map((ticket) => ({ id: ticket.id, issue: ticket.issue, state: ticket.state })),
		...(agenda.closure ? [{ id: agenda.closure.id, issue: agenda.closure.stamp.parent, state: agenda.closure.state }] : []),
	];
	const table = node("table", {
		cols: [
			{ id: "ticket", head: tr("Ticket", "工单") },
			{ id: "issue", head: tr("Issue", "Issue") },
			{ id: "state", head: tr("State", "状态") },
			{ id: "seats", head: tr("Seats", "席位"), priority: 1 },
		],
		rows: rows.map((row) => ({
			id: clean(row.id),
			cells: { ticket: clean(row.id), issue: issueText(row.issue), state: clean(row.state), seats: seats.get(row.id) ?? NONE },
		})),
	});
	const asking =
		view.asking.length > 0
			? node("list", {
					children: view.asking.map((entry) => node("item", { label: clean(entry.ticketId), detail: oneLine(entry.question), icon: "?" })),
				})
			: null;
	return [summary, table, asking];
}

function lastRuling(rulings: readonly { readonly summary: string }[], expanded: boolean): Pair[] {
	const last = rulings.at(-1);
	return expanded && last ? [[tr("Last ruling", "最近裁决"), oneLine(last.summary)]] : [];
}

function ticketBody(ticket: Extract<Output, { kind: "ticket" }>["view"], expanded: boolean): JSXNode[] {
	const pr = ticket.pr?.ref ? issueText(ticket.pr.ref) : ticket.pr ? clean(ticket.pr.branch) : NONE;
	return [
		kv([
			[tr("Ticket", "工单"), clean(ticket.id)],
			[tr("Issue", "Issue"), issueText(ticket.issue)],
			[tr("State", "状态"), clean(ticket.state)],
			[tr("Revision", "修订"), String(ticket.revision)],
			[tr("Pull request", "PR"), pr],
			...(ticket.terminal ? [[tr("Terminal", "终态"), clean(ticket.terminal.kind)] as const] : []),
			...lastRuling(ticket.rulings, expanded),
		]),
	];
}

function closureBody(closure: Extract<Output, { kind: "closure" }>["view"], expanded: boolean): JSXNode[] {
	return [
		kv([
			[tr("Closure", "收尾"), clean(closure.id)],
			[tr("Parent", "父 issue"), issueText(closure.stamp.parent)],
			[tr("State", "状态"), clean(closure.state)],
			[tr("Revision", "修订"), String(closure.revision)],
			...lastRuling(closure.rulings, expanded),
		]),
	];
}

function launchedBody(view: Extract<Output, { kind: "launched" }>["view"]): JSXNode[] {
	return [
		node("list", {
			empty: tr("No seat was launched", "没有起出席位"),
			children: view.launched.map((seat) =>
				node("item", { label: clean(seat.agentId), detail: tr(`job ${clean(seat.jobId)}`, `作业 ${clean(seat.jobId)}`) }),
			),
		}),
	];
}

function outputBody(output: Output, expanded: boolean): JSXNode[] {
	switch (output.kind) {
		case "launched":
			return launchedBody(output.view);
		case "ticket":
			return ticketBody(output.view, expanded);
		case "closure":
			return closureBody(output.view, expanded);
		case "agenda":
			return agendaBody(output.view, expanded);
	}
}

function rejectedPairs(reason: string, expanded: boolean): Pair[] {
	const shown = expanded ? reason : (reason.split(/\n\s*\n/)[0] ?? "").trim();
	return [
		[tr("Error", "错误"), tr("rejected", "已拒绝"), "error"],
		...(shown.length > 0 ? [[tr("Reason", "原因"), shown, "prose"] as const] : []),
	];
}

function resultBody(result: ToolCardResult, expanded: boolean): JSXNode[] {
	const outcome = readOutcome(result);
	switch (outcome.kind) {
		case "succeeded":
			return outputBody(outcome.output, expanded);
		case "failed":
			return [kv(errorPairs(outcome.error))];
		case "rejected":
			return [kv(rejectedPairs(outcome.reason, expanded))];
		case "unreadable":
			return [node("text", { text: tr("The result details are unreadable", "结果详情无法读取"), tone: "muted" })];
	}
}

export function toolCard(name: DispatchToolName): ToolCard {
	return {
		renderCall(args) {
			return nativeRendering() ? undefined : headRow(name, args);
		},
		renderResult(result, options) {
			return node("col", { gap: "xs", children: resultBody(result, options.expanded) });
		},
	};
}
