import { z } from "@oh-my-pi/omptype/zod";
import type { MessageRenderer } from "@oh-my-pi/pi-coding-agent";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { tr } from "../../omomp-shared/i18n.ts";
import type { AttentionDetails, AttentionItem } from "../runtime/attention.ts";
import type { RuntimeError } from "../runtime/controller.ts";
import type { StartupDetails } from "../runtime/coordinator.ts";
import { clean, node } from "./nodes.ts";

type RenderedMessage = Parameters<MessageRenderer>[0];

export const ATTENTION_MESSAGE = "dispatch-attention";
export const START_MESSAGE = "dispatch-start";

const actionKind = z.enum([
	"publishPr",
	"merge",
	"setIssueState",
	"replaceBody",
	"createIssue",
	"attachChild",
	"rerunChecks",
	"comment",
	"setProjectField",
	"requestAnswer",
	"ensureBranch",
	"publishTreePr",
	"mergeTreePr",
]);

const attentionSchema = z.object({
	items: z.array(
		z.union([
			z.object({ kind: z.literal("launch"), ticket: z.string() }),
			z.object({ kind: z.literal("escalated"), ticket: z.string(), revision: z.number() }),
			z.object({ kind: z.literal("failed"), ticket: z.string(), effect: z.string(), action: actionKind }),
			z.object({ kind: z.literal("suspended"), ticket: z.string(), revision: z.number(), leader: z.string() }),
			z.object({ kind: z.literal("finish") }),
		]),
	),
});

const startSchema = z.object({
	reference: z.string(),
	saved: z.union([
		z.object({ kind: z.literal("listed"), active: z.array(z.string()) }),
		z.object({
			kind: z.literal("unreadable"),
			category: z.enum(["domain", "storage", "source", "host", "process", "workflow"]),
			code: z.string(),
		}),
	]),
});

export function parseAttentionDetails(value: unknown): AttentionDetails | undefined {
	const parsed = attentionSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

export function parseStartupDetails(value: unknown): StartupDetails | undefined {
	const parsed = startSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

function attentionRow(item: AttentionItem, index: number): JSXNode {
	const key = `${index}`;
	switch (item.kind) {
		case "launch":
			return node("item", { label: tr("Ready to launch", "可启动"), detail: [{ t: clean(item.ticket), s: "code" }], tone: "accent" }, key);
		case "escalated":
			return node(
				"item",
				{
					label: tr("Awaits your ruling", "待裁决"),
					detail: [
						{ t: clean(item.ticket), s: "code" },
						{ t: ` · ${tr("revision", "修订")} ${item.revision}`, s: "muted" },
					],
					tone: "warning",
				},
				key,
			);
		case "failed":
			return node(
				"item",
				{
					label: tr("Effect failed", "效果失败"),
					detail: [
						{ t: clean(item.ticket), s: "code" },
						{ t: " · ", s: "muted" },
						{ t: item.action, s: "code" },
						{ t: ` · ${clean(item.effect)}`, s: "muted" },
					],
					tone: "error",
				},
				key,
			);
		case "suspended":
			return node(
				"item",
				{
					label: tr("Suspended on the graph", "因冲突挂起"),
					detail: [
						{ t: clean(item.ticket), s: "code" },
						{ t: ` · ${tr("behind", "让位于")} `, s: "muted" },
						{ t: clean(item.leader), s: "code" },
						{ t: ` · ${tr("revision", "修订")} ${item.revision}`, s: "muted" },
					],
					tone: "warning",
				},
				key,
			);
		case "finish":
			return node(
				"item",
				{
					label: tr("Ready to finish", "可以收尾"),
					detail: tr("Every ticket and the closure are done", "全部工单与收尾均已完成"),
					tone: "success",
				},
				key,
			);
	}
}

export function attentionView(details: AttentionDetails): JSXNode {
	return node("section", {
		head: [{ t: tr("Dispatch needs Main", "调度需要 Main"), s: "strong" }],
		children: [node("list", { children: details.items.map(attentionRow) })],
	});
}

function categoryText(category: RuntimeError["kind"]): string {
	switch (category) {
		case "domain":
			return tr("ticket operation failed", "工单操作失败");
		case "storage":
			return tr("durable state failed", "持久状态操作失败");
		case "source":
			return tr("source request failed", "源头请求失败");
		case "host":
			return tr("seat host failed", "席位宿主操作失败");
		case "process":
			return tr("process lookup failed", "进程查询失败");
		case "workflow":
			return tr("workflow could not be loaded", "无法加载工作流");
	}
}

function savedValue(saved: StartupDetails["saved"]): readonly { readonly t: string; readonly s: string }[] {
	switch (saved.kind) {
		case "listed":
			return saved.active.length > 0
				? saved.active.map((id, index) => ({ t: `${index > 0 ? ", " : ""}${clean(id)}`, s: "code" }))
				: [{ t: tr("none", "无"), s: "muted" }];
		case "unreadable":
			return [
				{ t: categoryText(saved.category), s: "error" },
				{ t: ` (${clean(saved.code)})`, s: "muted" },
			];
	}
}

export function startView(details: StartupDetails): JSXNode {
	return node("section", {
		head: [{ t: tr("Dispatch coordinator ready", "调度协调者已就绪"), s: "strong" }],
		children: [
			node("kv", {
				items: [
					{ k: tr("Issue", "Issue"), v: [{ t: clean(details.reference), s: "code" }] },
					{ k: tr("Saved agendas", "可接续的议程"), v: savedValue(details.saved) },
				],
			}),
		],
	});
}

export function renderAttentionMessage(message: RenderedMessage): JSXNode | undefined {
	const details = parseAttentionDetails(message.details);
	return details === undefined ? undefined : attentionView(details);
}

export function renderStartMessage(message: RenderedMessage): JSXNode | undefined {
	const details = parseStartupDetails(message.details);
	return details === undefined ? undefined : startView(details);
}
