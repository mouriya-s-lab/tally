import { afterEach, describe, expect, test } from "bun:test";
import type { MessageRenderer } from "@oh-my-pi/pi-coding-agent";
import { type JSXNode, UiNode } from "@oh-my-pi/pi-tui";
import { YAML } from "bun";
import { createAgenda } from "../src/domain/engine.ts";
import { bodyHash } from "../src/domain/identity.ts";
import type { Agenda, Facts } from "../src/domain/model.ts";
import { ESCALATED, parseWorkflow } from "../src/domain/workflow.ts";
import { Attention, type AttentionItem, attentionKey } from "../src/runtime/attention.ts";
import type { RuntimeError } from "../src/runtime/controller.ts";
import { coordinatorBriefing, type StartupCheck, startupDetails } from "../src/runtime/coordinator.ts";
import { ATTENTION_MESSAGE, renderAttentionMessage, renderStartMessage, START_MESSAGE } from "../src/view/messages.ts";

type Message = Parameters<MessageRenderer>[0];

const repo = { owner: "oh-my-omp", name: "omp-dispatch" };
const issueA = { repo, number: 1 };
const issueB = { repo, number: 2 };
const sha = "1".repeat(40);
const parsedWorkflow = parseWorkflow(YAML.parse(await Bun.file(new URL("../src/default-workflow.yml", import.meta.url)).text()));
if (!parsedWorkflow.ok) throw new Error(parsedWorkflow.error.reason);
const workflow = parsedWorkflow.value;

const previousLanguage = process.env.OMOMP_LANG;
afterEach(() => {
	if (previousLanguage === undefined) delete process.env.OMOMP_LANG;
	else process.env.OMOMP_LANG = previousLanguage;
});

function openIssue(ref: typeof issueA, body: string): Facts["issues"][number] {
	return {
		ref,
		body,
		bodyHash: bodyHash(body),
		updatedAt: 1,
		state: "open",
		lastClose: null,
		lastReopen: null,
		children: [],
		meerkat: null,
	};
}

function agenda(): Agenda {
	const facts: Facts = {
		viewer: "tester",
		issues: [openIssue(issueA, "A"), openIssue(issueB, "B")],
		prs: [],
		links: [],
		repos: [
			{
				repo,
				defaultBranch: "main",
				defaultHead: sha,
				bases: [
					{ name: "main", state: { kind: "present", head: sha, isDefault: true, rules: { required: [], strict: false, constraints: [] } } },
				],
			},
		],
		branches: [],
		maintenance: [],
		commits: [],
		checkAttempts: [],
		createdIssues: [],
	};
	const created = createAgenda(
		{
			op: "convene",
			parent: null,
			tickets: [
				{ id: "A", issue: issueA, target: { repo, base: "main" }, dependsOn: [], adoptPr: null },
				{ id: "B", issue: issueB, target: { repo, base: "main" }, dependsOn: ["A"], adoptPr: null },
			],
		},
		workflow,
		facts,
		1,
		"00000000-0000-4000-8000-000000000042",
	);
	if (!created.ok) throw new Error(created.error.message);
	return created.value;
}

function message(customType: string, details: unknown): Message {
	return { role: "custom", customType, content: "model text", display: true, details, timestamp: 1 };
}

function asNode(value: JSXNode): UiNode {
	if (!(value instanceof UiNode)) throw new Error(`expected one node, got ${String(value)}`);
	return value;
}

function shape(value: JSXNode): unknown {
	const node = asNode(value);
	const { children: _children, ...props } = node.props() as Readonly<Record<string, unknown>>;
	const children = node.children();
	return children.length ? { kind: node.kind, props, children: children.map(shape) } : { kind: node.kind, props };
}

describe("dispatch-attention", () => {
	test("details carry the typed items the agenda raised, and the content keeps the same keys", () => {
		const state = agenda();
		const b = state.tickets.find((ticket) => ticket.id === "B");
		if (!b) throw new Error("ticket B missing");
		b.state = ESCALATED;
		b.revision = 3;
		state.effects.push({
			id: "eff-1",
			ticketId: "A",
			action: { kind: "setProjectField", issue: issueA, field: "status", option: "Done" },
			origin: null,
			attempt: 1,
			state: { kind: "failed", startedAt: 2, error: { kind: "unavailable", message: "down" } },
		});
		const fresh = new Attention().observe(state, () => false);
		expect(fresh).toEqual([
			{ kind: "launch", ticket: "A" },
			{ kind: "escalated", ticket: "B", revision: 3 },
			{ kind: "failed", ticket: "A", effect: "eff-1", action: "setProjectField" },
		]);
		expect(fresh.map(attentionKey)).toEqual(["launch:A", "escalated:B:3", "failed:A:eff-1"]);
	});

	test("the renderer lists each item as a list row with its category, ticket span and tone", () => {
		process.env.OMOMP_LANG = "en";
		const items: AttentionItem[] = [
			{ kind: "launch", ticket: "A" },
			{ kind: "escalated", ticket: "B", revision: 3 },
			{ kind: "failed", ticket: "A", effect: "eff-1", action: "comment" },
			{ kind: "finish" },
		];
		const view = renderAttentionMessage(message(ATTENTION_MESSAGE, { items }));
		expect(shape(view)).toEqual({
			kind: "section",
			props: { head: [{ t: "Dispatch needs Main", s: "strong" }] },
			children: [
				{
					kind: "list",
					props: {},
					children: [
						{ kind: "item", props: { label: "Ready to launch", detail: [{ t: "A", s: "code" }], tone: "accent" } },
						{
							kind: "item",
							props: {
								label: "Awaits your ruling",
								detail: [
									{ t: "B", s: "code" },
									{ t: " · revision 3", s: "muted" },
								],
								tone: "warning",
							},
						},
						{
							kind: "item",
							props: {
								label: "Effect failed",
								detail: [
									{ t: "A", s: "code" },
									{ t: " · ", s: "muted" },
									{ t: "comment", s: "code" },
									{ t: " · eff-1", s: "muted" },
								],
								tone: "error",
							},
						},
						{
							kind: "item",
							props: { label: "Ready to finish", detail: "Every ticket and the closure are done", tone: "success" },
						},
					],
				},
			],
		});
	});

	test("labels follow the omomp language at render time", () => {
		const details = { items: [{ kind: "launch", ticket: "A" }] };
		process.env.OMOMP_LANG = "zh";
		expect(shape(renderAttentionMessage(message(ATTENTION_MESSAGE, details)))).toMatchObject({
			props: { head: [{ t: "调度需要 Main", s: "strong" }] },
			children: [{ children: [{ props: { label: "可启动" } }] }],
		});
		process.env.OMOMP_LANG = "en";
		expect(shape(renderAttentionMessage(message(ATTENTION_MESSAGE, details)))).toMatchObject({
			props: { head: [{ t: "Dispatch needs Main", s: "strong" }] },
			children: [{ children: [{ props: { label: "Ready to launch" } }] }],
		});
	});

	test("ticket text from outside is sanitized before it enters a node", () => {
		const view = shape(renderAttentionMessage(message(ATTENTION_MESSAGE, { items: [{ kind: "launch", ticket: "A\tB\u001b[31m" }] })));
		expect(JSON.stringify(view)).not.toContain("\t");
		expect(JSON.stringify(view)).not.toContain("\u001b");
	});

	test("a message without parseable details keeps the host's default card", () => {
		expect(renderAttentionMessage(message(ATTENTION_MESSAGE, undefined))).toBeUndefined();
		expect(renderAttentionMessage(message(ATTENTION_MESSAGE, { items: [{ kind: "launch" }] }))).toBeUndefined();
	});
});

describe("dispatch-start", () => {
	test("listed saved agendas render as kv: the issue and each resumable agenda", () => {
		process.env.OMOMP_LANG = "en";
		const check: StartupCheck = { reference: "oh-my-omp/omp-dispatch#1", saved: { kind: "listed", active: ["agenda-1", "agenda-2"] } };
		expect(shape(renderStartMessage(message(START_MESSAGE, startupDetails(check))))).toEqual({
			kind: "section",
			props: { head: [{ t: "Dispatch coordinator ready", s: "strong" }] },
			children: [
				{
					kind: "kv",
					props: {
						items: [
							{ k: "Issue", v: [{ t: "oh-my-omp/omp-dispatch#1", s: "code" }] },
							{
								k: "Saved agendas",
								v: [
									{ t: "agenda-1", s: "code" },
									{ t: ", agenda-2", s: "code" },
								],
							},
						],
					},
				},
			],
		});
	});

	test("no saved agenda renders a muted none", () => {
		process.env.OMOMP_LANG = "zh";
		const check: StartupCheck = { reference: "o/r#1", saved: { kind: "listed", active: [] } };
		const kv = asNode(asNode(renderStartMessage(message(START_MESSAGE, startupDetails(check)))).children()[0]);
		expect(kv.props()).toEqual({
			items: [
				{ k: "Issue", v: [{ t: "o/r#1", s: "code" }] },
				{ k: "可接续的议程", v: [{ t: "无", s: "muted" }] },
			],
		});
	});

	test("an unreadable saved list renders the error category and code, while the content keeps the error JSON", () => {
		process.env.OMOMP_LANG = "en";
		const error: RuntimeError = { kind: "storage", error: { kind: "corruptState", message: "bad" } };
		const check: StartupCheck = { reference: "o/r#1", saved: { kind: "unreadable", error } };
		const details = startupDetails(check);
		expect(details).toEqual({ reference: "o/r#1", saved: { kind: "unreadable", category: "storage", code: "corruptState" } });
		const kv = asNode(asNode(renderStartMessage(message(START_MESSAGE, details))).children()[0]);
		expect(shape(kv)).toEqual({
			kind: "kv",
			props: {
				items: [
					{ k: "Issue", v: [{ t: "o/r#1", s: "code" }] },
					{
						k: "Saved agendas",
						v: [
							{ t: "durable state failed", s: "error" },
							{ t: " (corruptState)", s: "muted" },
						],
					},
				],
			},
		});
		expect(coordinatorBriefing(check)).toContain(`Saved agendas: ${JSON.stringify(error)}.`);
	});
});
