import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import type { AgentToolResult, ExtensionRender, ToolDefinition, ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { isUiNode, setNativeRenderingForTest, type UiNode } from "@oh-my-pi/pi-tui";
import dispatch from "../index.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { type ToolResponse, toolCard } from "../src/view/tool-cards.ts";

type RenderCall = NonNullable<ToolDefinition["renderCall"]>;
type RenderResult = NonNullable<ToolDefinition["renderResult"]>;
type Registered = Pick<ToolDefinition, "name" | "parameters" | "execute"> & {
	renderCall?(...args: Parameters<RenderCall>): ReturnType<RenderCall>;
	renderResult?(...args: Parameters<RenderResult>): ReturnType<RenderResult>;
};

const tools = new Map<string, Registered>();
const theme = createNoOpUIContext(() => false).theme;
const collapsed = { expanded: false, isPartial: false };
const expanded = { expanded: true, isPartial: false };
const language = process.env.OMOMP_LANG;

beforeAll(() => {
	dispatch(
		stubExtensionApi({
			registerFlag() {},
			registerCommand() {},
			registerMessageRenderer() {},
			on() {},
			registerTool(definition) {
				tools.set(definition.name, definition);
			},
		}),
	);
});

beforeEach(() => {
	process.env.OMOMP_LANG = "en";
});

afterEach(() => {
	setNativeRenderingForTest(false);
	if (language === undefined) delete process.env.OMOMP_LANG;
	else process.env.OMOMP_LANG = language;
});

function tool(name: string): Registered {
	const found = tools.get(name);
	if (!found) throw new Error(`${name} is not registered`);
	return found;
}

function drawCall(name: string, args: unknown, options: ToolRenderResultOptions): ExtensionRender | undefined {
	const render = tool(name).renderCall;
	if (!render) throw new Error(`${name} registered no call renderer`);
	return render(args, options, theme);
}

function drawResult(name: string, result: AgentToolResult, options: ToolRenderResultOptions): ExtensionRender | undefined {
	const render = tool(name).renderResult;
	if (!render) throw new Error(`${name} registered no result renderer`);
	return render(result, options, theme);
}

function single(rendered: ExtensionRender | undefined): UiNode {
	if (!isUiNode(rendered)) throw new Error("expected one node");
	return rendered;
}

function children(node: UiNode): readonly UiNode[] {
	return node.children();
}

type Shape = { kind: string; props: unknown; children: Shape[] };

function shape(node: UiNode): Shape {
	return { kind: node.kind, props: node.props(), children: children(node).map(shape) };
}

function texts(node: UiNode): string[] {
	const own = JSON.stringify(node.props());
	return [own, ...children(node).flatMap(texts)];
}

const agenda: unknown = {
	ok: true,
	value: {
		agenda: {
			id: "a6fd2e55-1111-4222-8333-444455556666",
			version: 3,
			lifecycle: "active",
			parent: { repo: { owner: "oh-my-omp", name: "omp-dispatch" }, number: 276 },
			tickets: [
				{ id: "renderers", issue: { repo: { owner: "oh-my-omp", name: "omp-dispatch" }, number: 277 }, state: "Review" },
				{ id: "evil\t\u001b[31mid", issue: { repo: { owner: "oh-my-omp", name: "omp-dispatch" }, number: 278 }, state: "Ready" },
			],
			closure: { id: "closure", state: "Open", stamp: { parent: { repo: { owner: "oh-my-omp", name: "omp-dispatch" }, number: 276 } } },
		},
		launchable: ["renderers"],
		asking: [{ ticketId: "renderers", question: "Which\nlayout?", comment: null, agenda: null }],
		seated: [{ ticketId: "renderers", roles: ["owner"] }],
	},
};

describe("dispatch tool cards", () => {
	test("in the terminal the call hook draws the head row: tr label first, then the most informative argument", () => {
		setNativeRenderingForTest(false);
		process.env.OMOMP_LANG = "zh";
		const head = shape(single(drawCall("dispatch_step", { ticketId: "post-merge-note", launch: true, role: "owner" }, collapsed)));
		expect(head).toEqual({
			kind: "row",
			props: { gap: "sm" },
			children: [
				{ kind: "text", props: { spans: [{ t: "调度步骤", s: "toolTitle strong" }], wrap: "none" }, children: [] },
				{
					kind: "text",
					props: { text: "post-merge-note · 启动 · owner", tone: "muted", wrap: "none", truncate: "end" },
					children: [],
				},
			],
		});
		process.env.OMOMP_LANG = "en";
		const ticket = shape(single(drawCall("dispatch_ticket", { resume: { agenda: "a6fd2e55" } }, collapsed)));
		expect(ticket.children).toEqual([
			{ kind: "text", props: { spans: [{ t: "Dispatch Ticket", s: "toolTitle strong" }], wrap: "none" }, children: [] },
			{ kind: "text", props: { text: "resume · a6fd2e55", tone: "muted", wrap: "none", truncate: "end" }, children: [] },
		]);
	});

	test("in Tern the call hook draws nothing, so the native tool head stays", () => {
		setNativeRenderingForTest(true);
		expect(drawCall("dispatch_ticket", { finish: { summary: "done" } }, collapsed)).toBeUndefined();
		expect(toolCard("dispatch_verdict").renderCall({ ok: true, note: "ok" }, collapsed)).toBeUndefined();
	});

	test("a refused dispatch_step result shows the error kind and reason from its details, not the JSON content", async () => {
		const result = await tool("dispatch_step").execute(
			"call-1",
			{ ticketId: "post-merge-note" },
			undefined,
			undefined,
			stubExtensionContext({}),
		);
		expect(result.isError).toBe(true);
		const card = single(drawResult("dispatch_step", result, collapsed));
		expect(shape(card)).toEqual({
			kind: "col",
			props: { gap: "xs" },
			children: [
				{
					kind: "kv",
					props: {
						items: [
							{ k: "Error", v: [{ t: "parse", s: "error" }] },
							{ k: "Reason", v: "Specify exactly one of launch, resolve, or unimplemented" },
						],
					},
					children: [],
				},
			],
		});
		const inactive = await tool("dispatch_ticket").execute(
			"call-2",
			{ finish: { summary: "done" } },
			undefined,
			undefined,
			stubExtensionContext({}),
		);
		const items = shape(single(drawResult("dispatch_ticket", inactive, collapsed))).children[0];
		expect(items).toEqual({
			kind: "kv",
			props: {
				items: [
					{ k: "Error", v: [{ t: "inactive", s: "error" }] },
					{ k: "Reason", v: "This process is not a Dispatch coordinator" },
				],
			},
			children: [],
		});
	});

	test("an agenda folds to key-values and expands to the ticket table and the open questions", () => {
		const folded = shape(single(drawResult("dispatch_ticket", { content: [], details: agenda }, collapsed)));
		expect(folded.children.map((child) => child.kind)).toEqual(["kv"]);
		expect(folded.children[0]?.props).toEqual({
			items: [
				{ k: "Agenda", v: [{ t: "a6fd2e55-1111-4222-8333-444455556666", s: "code" }] },
				{ k: "Lifecycle", v: [{ t: "active", s: "code" }] },
				{ k: "Version", v: [{ t: "3", s: "code" }] },
				{ k: "Parent", v: [{ t: "oh-my-omp/omp-dispatch#276", s: "code" }] },
				{ k: "Tickets", v: [{ t: "2", s: "code" }] },
				{ k: "Launchable", v: [{ t: "renderers", s: "code" }] },
			],
		});
		const open = single(drawResult("dispatch_ticket", { content: [], details: agenda }, expanded));
		const [summary, table, asking] = children(open);
		expect(summary?.kind).toBe("kv");
		expect(table?.kind).toBe("table");
		expect(table?.props()).toEqual({
			cols: [
				{ id: "ticket", head: "Ticket" },
				{ id: "issue", head: "Issue" },
				{ id: "state", head: "State" },
				{ id: "seats", head: "Seats", priority: 1 },
			],
			rows: [
				{ id: "renderers", cells: { ticket: "renderers", issue: "oh-my-omp/omp-dispatch#277", state: "Review", seats: "owner" } },
				{ id: expect.any(String), cells: { ticket: expect.any(String), issue: "oh-my-omp/omp-dispatch#278", state: "Ready", seats: "—" } },
				{ id: "closure", cells: { ticket: "closure", issue: "oh-my-omp/omp-dispatch#276", state: "Open", seats: "—" } },
			],
		});
		expect(asking?.kind).toBe("list");
		expect(asking && shape(asking).children).toEqual([
			{ kind: "item", props: { label: "renderers", detail: "Which layout?", icon: "?" }, children: [] },
		]);
		const drawn = texts(open).join("");
		expect(drawn.includes("evil")).toBe(true);
		expect(drawn.includes("\\u001b")).toBe(false);
		expect(drawn.includes("\\t")).toBe(false);
	});

	test("a launch lists the started seats and a ticket shows its fields", () => {
		const launched = shape(
			single(
				drawResult(
					"dispatch_step",
					{
						content: [],
						details: {
							ok: true,
							value: { launched: [{ agentId: "Rt98e8", sessionId: "s", sessionFile: "/f", jobId: "bg_1" }] },
						} satisfies ToolResponse,
					},
					collapsed,
				),
			),
		);
		expect(launched.children).toEqual([
			{
				kind: "list",
				props: { empty: "No seat was launched" },
				children: [{ kind: "item", props: { label: "Rt98e8", detail: "job bg_1" }, children: [] }],
			},
		]);
		const ticket = shape(
			single(
				toolCard("dispatch_submit").renderResult(
					{
						details: {
							ok: true,
							value: {
								ticket: {
									id: "renderers",
									revision: 2,
									issue: { repo: { owner: "oh-my-omp", name: "omp-dispatch" }, number: 277 },
									state: "Review",
									pr: { ref: { repo: { owner: "oh-my-omp", name: "omp-dispatch" }, number: 300 }, branch: "feat" },
									terminal: null,
									rulings: [{ at: 1, summary: "Ship\nit" }],
								},
							},
						},
					},
					expanded,
				),
			),
		);
		expect(ticket.children).toEqual([
			{
				kind: "kv",
				props: {
					items: [
						{ k: "Ticket", v: [{ t: "renderers", s: "code" }] },
						{ k: "Issue", v: [{ t: "oh-my-omp/omp-dispatch#277", s: "code" }] },
						{ k: "State", v: [{ t: "Review", s: "code" }] },
						{ k: "Revision", v: [{ t: "2", s: "code" }] },
						{ k: "Pull request", v: [{ t: "oh-my-omp/omp-dispatch#300", s: "code" }] },
						{ k: "Last ruling", v: [{ t: "Ship it", s: "code" }] },
					],
				},
				children: [],
			},
		]);
	});

	test("seat cards summarise their handoff and show a seat refusal", () => {
		setNativeRenderingForTest(false);
		const submit = shape(
			single(toolCard("dispatch_submit").renderCall({ branch: "feat", head: "abcdef1234567890", title: "Render cards" }, collapsed)),
		);
		expect(submit.children[1]?.props).toMatchObject({ text: "feat @ abcdef1 · Render cards", tone: "muted" });
		const escalate = shape(single(toolCard("dispatch_escalate").renderCall({ kind: "blocked", reason: "needs\ninput" }, collapsed)));
		expect(escalate.children[1]?.props).toMatchObject({ text: "blocked · needs input", tone: "muted" });
		const refused = shape(
			single(
				toolCard("dispatch_verdict").renderResult({ details: { ok: false, error: { kind: "seat", reason: "handedOff" } } }, collapsed),
			),
		);
		expect(refused.children).toEqual([
			{
				kind: "kv",
				props: {
					items: [
						{ k: "Error", v: [{ t: "seat · handedOff", s: "error" }] },
						{ k: "Reason", v: "This seat has already handed off." },
					],
				},
				children: [],
			},
		]);
	});

	test("unreadable details on a result that is not an error render a muted note instead of the content", () => {
		const card = shape(single(toolCard("dispatch_escalate").renderResult({ details: null }, collapsed)));
		expect(card.children).toEqual([{ kind: "text", props: { text: "The result details are unreadable", tone: "muted" }, children: [] }]);
	});

	describe("a call the host rejects before it runs", () => {
		function kvItems(card: Shape): { k: string; v: unknown }[] {
			const props = card.children[0]?.props;
			if (!props || typeof props !== "object" || !("items" in props) || !Array.isArray(props.items)) throw new Error("expected a kv body");
			return props.items;
		}
		function rejection(): { content: { type: "text"; text: string }[]; details: unknown; isError: true } {
			try {
				validateToolArguments(
					{ name: "dispatch_step", description: "", parameters: tool("dispatch_step").parameters },
					{ type: "toolCall", id: "call-1", name: "dispatch_step", arguments: { launch: "True" } },
				);
			} catch (error) {
				return { content: [{ type: "text", text: (error as Error).message }], details: {}, isError: true };
			}
			throw new Error('the host accepted launch: "True"');
		}

		test("folded, it shows the rejection and the first paragraph of the host reason, not the received-arguments JSON", () => {
			const result = rejection();
			const reason = result.content[0]?.text ?? "";
			const head = reason.split("\n\n")[0] ?? "";
			expect(head).toStartWith('Validation failed for tool "dispatch_step":');
			const card = shape(single(drawResult("dispatch_step", result, collapsed)));
			expect(card.children).toEqual([
				{
					kind: "kv",
					props: {
						items: [
							{ k: "Error", v: [{ t: "rejected", s: "error" }] },
							{ k: "Reason", v: head },
						],
					},
					children: [],
				},
			]);
		});

		test("expanded, it shows the whole sanitized host text", () => {
			const result = rejection();
			result.content[0] = { type: "text", text: `${result.content[0]?.text}\n\tbell\u0007` };
			const items = kvItems(shape(single(drawResult("dispatch_step", result, expanded))));
			expect(items[1]?.k).toBe("Reason");
			expect(items[1]?.v).toContain("Received arguments:");
			expect(items[1]?.v).toContain("   bell");
			expect(items[1]?.v).not.toContain("\u0007");
			expect(items[1]?.v).not.toContain("\t");
		});

		test("labels follow the omomp language", () => {
			process.env.OMOMP_LANG = "zh";
			const items = kvItems(shape(single(drawResult("dispatch_step", rejection(), collapsed))));
			expect(items.map((item) => item.k)).toEqual(["错误", "原因"]);
			expect(items[0]?.v).toEqual([{ t: "已拒绝", s: "error" }]);
		});

		test("an error result with no text shows the rejection alone", () => {
			const card = shape(single(toolCard("dispatch_submit").renderResult({ content: [], details: {}, isError: true }, collapsed)));
			expect(card.children).toEqual([{ kind: "kv", props: { items: [{ k: "Error", v: [{ t: "rejected", s: "error" }] }] }, children: [] }]);
		});
	});
});
