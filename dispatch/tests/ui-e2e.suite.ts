import assert from "node:assert/strict";
import { cp, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { wireMessage } from "../omomp-shared/omp-trace.ts";
import {
	type CommonVerifyContext,
	defineUiE2eSuite,
	type TernMatchedElement,
	type TernScreen,
	type TuiScreen,
	type TuiTextMatch,
	tuiStyleKey,
	tuiStylesDiffer,
	type UiE2eFixtureContext,
	type UiE2eRequest,
	type UiE2eTurn,
} from "../omomp-shared/ui-e2e.ts";
import type { GitHubSeed } from "./sim/github-sim.ts";

const GITHUB_SIM = fileURLToPath(new URL("./sim/github-sim.ts", import.meta.url));
const AGENTS = fileURLToPath(new URL("../agents", import.meta.url));
const OWNER = "acme";
const REPO = "widgets";
const ISSUE = `${OWNER}/${REPO}#1`;
const TICKET = "W1";

const START_HEAD = "Dispatch coordinator ready";
const ATTENTION_HEAD = "Dispatch needs Main";
const ATTENTION_PROMPT = `Dispatch needs Main: launch:${TICKET}.`;
const CONVENED_REPLY = "Agenda convened; waiting for Dispatch to call.";
const ATTENTION_REPLY = "Holding W1 until the operator approves the launch.";
const REFUSALS_REPLY = "Every refusal was reported.";
const NO_AGENDA = "Convene or resume an agenda first";
const EXACTLY_ONE = "Specify exactly one of convene, resume, or finish";
const VALIDATION = "Validation failed for tool";
const NOT_INSTALLED = "installed: no";
const NO_APP = "GitHub App: not registered";
const USAGE = "Usage: omp-dispatch-launcher";
/** Every `n`th Tern tool row (native mode draws each tool call as a collapsed work line). */
const TOOL_ROW = (n: number): string => `.sf-work-line:nth-child(${n} of .sf-work-line) .sf-work-row`;

/**
 * The plugin's own variables, pinned so a run started from inside a Dispatch seat (which carries `OMP_DISPATCH_MCP_URL`
 * and would load the plugin as an MCP bridge) or beside a configured coordinator behaves the same: no bridge, no
 * Meerkat, agenda state under the run's work directory.
 */
const DISPATCH_ENV = { OMP_DISPATCH_MCP_URL: "", OMP_DISPATCH_MEERKAT_CONFIG: "", OMP_DISPATCH_DIR: ".omp-dispatch" };

/**
 * The TUI backend draws into an xterm.js grid, so its `omp` must not inherit `TERM_PROGRAM=tern` from a host Tern pane:
 * omp then opens its native TSP surface optimistically and its first frames land on the grid as raw JSON before it
 * falls back to terminal rendering. An unrecognized program name makes omp detect the emulator from `TERM`/`COLORTERM`.
 * The Tern backend keeps the pane's own identity.
 */
function terminalEnv(context: UiE2eFixtureContext): Record<string, string> {
	return context.backend === "tui" ? { TERM_PROGRAM: "xterm" } : {};
}

/** Runs `command` in the run's work directory with the run's isolated environment. */
async function run(command: readonly string[], context: UiE2eFixtureContext, input: string): Promise<string> {
	const child = Bun.spawn([...command], { cwd: context.cwd, env: context.env, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (code !== 0) throw new Error(`${command.join(" ")} exited ${code}: ${stdout}${stderr}`);
	return stdout;
}

/**
 * Seeds the repository's simulated GitHub (`tests/sim/github-sim.ts`) beside the run's work directory and returns the
 * directory holding its `gh` shim. The seed runs in a child process with the run's isolated environment, so its `git`
 * never reads the host's configuration; that is why the simulator module is imported by the child, not here.
 */
async function seedGitHub(context: UiE2eFixtureContext): Promise<string> {
	const dir = path.join(path.dirname(context.cwd), "github");
	const seed: GitHubSeed = {
		viewer: "ui-e2e",
		repos: { [`${OWNER}/${REPO}`]: { defaultBranch: "main", files: { "README.md": "widgets\n" } } },
		issues: [{ repo: `${OWNER}/${REPO}`, number: 1, title: "Ship the widget catalogue", body: "Deliver the widget catalogue." }],
	};
	const script = `const { seedGitHub } = await import(${JSON.stringify(GITHUB_SIM)}); process.stdout.write(seedGitHub(${JSON.stringify(dir)}, await Bun.stdin.json()));`;
	return run([process.execPath, "-e", script], context, JSON.stringify(seed));
}

function messages(request: UiE2eRequest): { readonly role: string; readonly text: string }[] {
	return request.messages.flatMap((message) => {
		const read = wireMessage(message);
		return read === undefined ? [] : [read];
	});
}

function toolResults(request: UiE2eRequest): number {
	return messages(request).filter((message) => message.role === "tool").length;
}

function lastUserText(request: UiE2eRequest): string {
	return (
		messages(request)
			.filter((message) => message.role === "user")
			.at(-1)?.text ?? ""
	);
}

function first(screen: TuiScreen, text: string): TuiTextMatch {
	const match = screen.findText(text)[0];
	assert.ok(match, `${JSON.stringify(text)} is not on the TUI screen\n${screen.dumpAnnotated()}`);
	return match;
}

function assertStyledApart(screen: TuiScreen, left: TuiTextMatch, right: TuiTextMatch, what: string): void {
	assert.ok(
		tuiStylesDiffer(left.dominantStyle, right.dominantStyle),
		`${what}: ${tuiStyleKey(left.dominantStyle)} on both sides\n${screen.dumpAnnotated()}`,
	);
}

/** `label` and `value` on one TUI row, `value` after `label` (a key-value row, an item and its detail), styled apart. */
function assertPair(screen: TuiScreen, label: string, value: string): void {
	for (const left of screen.findText(label)) {
		const right = screen.findText(value).find((match) => match.row === left.row && match.col > left.col);
		if (right === undefined) continue;
		assertStyledApart(screen, left, right, `${JSON.stringify(label)} and its value ${JSON.stringify(value)}`);
		return;
	}
	assert.fail(`no TUI row shows ${JSON.stringify(label)} followed by ${JSON.stringify(value)}\n${screen.dumpAnnotated()}`);
}

/** The tool result JSON goes to the model only; the cards never show it. */
function assertNoRawJson(screen: TuiScreen): void {
	for (const leak of ['"ok":', '{"'])
		assert.equal(screen.findText(leak).length, 0, `raw JSON ${leak} is on the TUI screen\n${screen.dumpAnnotated()}`);
}

async function shown(screen: TernScreen, selector: string, needle: string): Promise<TernMatchedElement> {
	const match = await screen.findByText(selector, needle);
	assert.ok(match, `no ${selector} holds ${JSON.stringify(needle)} in Tern`);
	assert.ok(
		match.computed.visible && match.tree.rect[2] > 0 && match.tree.rect[3] > 0,
		`${selector} holding ${JSON.stringify(needle)} is not visible in Tern`,
	);
	return match;
}

function assertColoredApart(left: TernMatchedElement, right: TernMatchedElement, what: string): void {
	assert.notEqual(left.computed.color, right.computed.color, `${what}: both are ${left.computed.color} in Tern`);
}

async function assertNoRawJsonInTern(screen: TernScreen): Promise<void> {
	const leak = (await screen.tree()).find((node) => node.text.includes('"ok":') || node.text.includes('{"'));
	assert.equal(leak, undefined, `raw JSON is in Tern: ${leak?.text}`);
}

function assertToolsActive(ctx: CommonVerifyContext): void {
	const opening = ctx.requests[0];
	assert.ok(opening, "the coordinator start triggered no model turn");
	for (const name of ["dispatch_ticket", "dispatch_step"])
		assert.ok(opening.toolNames.includes(name), `${name} is not active for Main: ${opening.toolNames.join(", ")}`);
	assert.ok(opening.body.includes(`persistent Dispatch Main coordinator for ${ISSUE}`), "the start message did not reach the model");
}

const convene = {
	convene: {
		tickets: [
			{
				id: TICKET,
				issue: { owner: OWNER, repo: REPO, number: 1 },
				target: { owner: OWNER, repo: REPO, branch: "main" },
				independent: true,
			},
		],
	},
};

function coordinatorReply(request: UiE2eRequest): UiE2eTurn {
	if (lastUserText(request).includes(ATTENTION_PROMPT)) return { text: ATTENTION_REPLY };
	if (toolResults(request) === 0) return { calls: [{ name: "dispatch_ticket", arguments: convene }] };
	return { text: CONVENED_REPLY };
}

/** One refusal per turn, so the cards stack in a known order: domain, parse, domain, host validation. */
const refusals: readonly UiE2eTurn[] = [
	{ calls: [{ name: "dispatch_ticket", arguments: { finish: { summary: "Nothing was convened yet" } } }] },
	{ calls: [{ name: "dispatch_ticket", arguments: {} }] },
	{ calls: [{ name: "dispatch_step", arguments: { ticketId: TICKET, launch: true } }] },
	{ calls: [{ name: "dispatch_step", arguments: { launch: true } }] },
];

function refusalReply(request: UiE2eRequest): UiE2eTurn {
	return refusals[toolResults(request)] ?? { text: REFUSALS_REPLY };
}

const launcherStatus = [
	{ kind: "type", text: "/dispatch-launcher status" },
	{ kind: "key", combo: "Enter" },
	{ kind: "expect-text", text: NOT_INSTALLED },
] as const;

function assertNoModelTurn(ctx: CommonVerifyContext): void {
	assert.equal(ctx.requests.length, 0, "the launcher command reached the model");
}

export default defineUiE2eSuite({
	scenarios: [
		{
			id: "dispatch-coordinator-convene-attention",
			covers: [
				{ kind: "message-renderer", file: "index.ts", name: "dispatch-start" },
				{ kind: "message-renderer", file: "index.ts", name: "dispatch-attention" },
				{ kind: "tool-render", file: "src/view/tool-cards.ts" },
			],
			rows: 60,
			env: DISPATCH_ENV,
			async fixture(context) {
				// Convene checks the workflow's seat agents exist; the isolated agent directory starts with none.
				await mkdir(path.join(context.agentDir, "agents"), { recursive: true });
				for (const agent of ["dispatch-owner.md", "dispatch-reviewer.md"])
					await cp(path.join(AGENTS, agent), path.join(context.agentDir, "agents", agent));
				const bin = await seedGitHub(context);
				return {
					env: { ...terminalEnv(context), PATH: `${bin}:${context.env.PATH ?? "/usr/bin:/bin"}` },
					extraArgs: ["--dispatch", ISSUE],
				};
			},
			provider: { kind: "dynamic", reply: coordinatorReply },
			steps: [
				{ kind: "expect-text", text: START_HEAD },
				{ kind: "expect-text", text: CONVENED_REPLY },
				{ kind: "expect-text", text: ATTENTION_HEAD },
				{ kind: "expect-text", text: ATTENTION_REPLY },
				{ kind: "tern-click", selector: TOOL_ROW(1) },
				{ kind: "expect-text", text: "Lifecycle" },
			],
			activationMarkers: [START_HEAD, "Lifecycle", ATTENTION_HEAD, ATTENTION_REPLY],
			assertCommon(ctx) {
				assertToolsActive(ctx);
				const convened = ctx.requests.find((request) => toolResults(request) === 1);
				assert.ok(convened?.body.includes('\\"lifecycle\\":\\"active\\"'), "the model did not get an active agenda back from convene");
				assert.ok(
					ctx.requests.some((request) => lastUserText(request).includes(ATTENTION_PROMPT)),
					"the dispatch-attention message did not wake Main",
				);
			},
			assertTui({ screen }) {
				assertStyledApart(screen, first(screen, START_HEAD), first(screen, "Saved agendas"), "the start heading and its keys");
				assertPair(screen, "Issue", ISSUE);
				assert.match(first(screen, "Saved agendas").lineText, /Saved agendas\s+none/, "the start message lists saved agendas");
				assertStyledApart(screen, first(screen, "Dispatch Ticket"), first(screen, "convene · 1 ticket"), "the card title and its call");
				assertPair(screen, "Lifecycle", "active");
				assertPair(screen, "Tickets", "1");
				assertPair(screen, "Launchable", TICKET);
				assertStyledApart(screen, first(screen, ATTENTION_HEAD), first(screen, "Ready to launch"), "the attention heading and its item");
				assertPair(screen, "Ready to launch", TICKET);
				first(screen, ATTENTION_REPLY);
				assertNoRawJson(screen);
			},
			async assertTern({ screen }) {
				const start = await shown(screen, ".sf-t-strong", START_HEAD);
				assertColoredApart(await shown(screen, ".sf-t-code", ISSUE), await shown(screen, ".sf-kv-k", "Issue"), "the issue and its key");
				assertColoredApart(start, await shown(screen, ".sf-t-muted", "none"), "the start heading and the empty saved agendas");
				await shown(screen, ".sf-work-text", "Dispatch Ticket");
				const lifecycle = await shown(screen, ".sf-kv-k", "Lifecycle");
				assertColoredApart(await shown(screen, ".sf-t-code", "active"), lifecycle, "the agenda lifecycle and its key");
				await shown(screen, ".sf-kv-k", "Launchable");
				const attention = await shown(screen, ".sf-t-strong", ATTENTION_HEAD);
				const item = await shown(screen, ".sf-item-label", "Ready to launch");
				assert.notEqual(
					attention.computed.fontWeight,
					item.computed.fontWeight,
					"the Tern attention heading is not set apart from its item",
				);
				const [codes, chips] = await Promise.all([screen.tree(".sf-t-code"), screen.dump(".sf-t-code")]);
				const beside = (rect: readonly number[]): boolean =>
					Math.abs((rect[1] ?? 0) - item.tree.rect[1]) < item.tree.rect[3] && (rect[0] ?? 0) > item.tree.rect[0];
				assert.ok(
					codes.some((node) => node.text === TICKET && beside(node.rect)),
					"the attention item does not name W1 beside its label in Tern",
				);
				const chip = chips.find((node) => node.visible && beside(node.rect));
				assert.notEqual(chip?.color, item.computed.color, "the Tern attention ticket is not styled as code apart from its label");
				await shown(screen, "p", ATTENTION_REPLY);
				await assertNoRawJsonInTern(screen);
			},
		},
		{
			id: "dispatch-tool-card-refusals",
			covers: [{ kind: "tool-render", file: "src/view/tool-cards.ts" }],
			rows: 60,
			env: DISPATCH_ENV,
			extraArgs: ["--dispatch", ISSUE],
			fixture: (context) => ({ env: terminalEnv(context) }),
			provider: { kind: "dynamic", reply: refusalReply },
			steps: [
				{ kind: "expect-text", text: START_HEAD },
				{ kind: "expect-text", text: REFUSALS_REPLY },
				{ kind: "tern-click", selector: TOOL_ROW(1) },
				{ kind: "tern-click", selector: TOOL_ROW(2) },
				{ kind: "tern-click", selector: TOOL_ROW(3) },
				{ kind: "tern-click", selector: TOOL_ROW(4) },
				{ kind: "expect-text", text: VALIDATION },
			],
			activationMarkers: [NO_AGENDA, EXACTLY_ONE, VALIDATION, REFUSALS_REPLY],
			assertCommon(ctx) {
				assertToolsActive(ctx);
				const last = ctx.requests.at(-1);
				assert.equal(last && toolResults(last), refusals.length, "not every refusal reached the model");
				for (const text of ["notFound", EXACTLY_ONE, "Validation failed for tool"])
					assert.ok(last?.body.includes(text), `the model never saw ${JSON.stringify(text)}`);
			},
			assertTui({ screen }) {
				first(screen, "Dispatch Ticket finish · Nothing was convened yet");
				first(screen, "Dispatch Step W1 · launch");
				first(screen, "Dispatch Step launch");
				assertPair(screen, "Error", "domain · notFound");
				assertStyledApart(screen, first(screen, "domain · notFound"), first(screen, NO_AGENDA), "the error code and its reason");
				assertPair(screen, "Error", "parse");
				assertPair(screen, "Reason", EXACTLY_ONE);
				assertPair(screen, "Error", "rejected");
				assertStyledApart(screen, first(screen, "rejected"), first(screen, VALIDATION), "the refusal and its reason");
				assert.equal(
					screen.findText(NO_AGENDA).length,
					2,
					`both lookups without an agenda must show their reason\n${screen.dumpAnnotated()}`,
				);
				assertNoRawJson(screen);
			},
			async assertTern({ screen }) {
				const labels = (await screen.tree(".sf-work-text")).map((node) => node.text);
				assert.deepEqual(labels, ["Dispatch Ticket", "Dispatch Ticket", "Dispatch Step", "Dispatch Step"], "Tern tool rows");
				const codes = (await screen.tree(".sf-t-error")).filter((node) => node.rect[2] > 0 && node.rect[3] > 0).map((node) => node.text);
				for (const code of ["notFound", "parse", "rejected"])
					assert.ok(
						codes.some((text) => text.includes(code)),
						`no visible error code ${code} in Tern: ${codes.join(", ")}`,
					);
				const reason = await shown(screen, ".sf-kv-v", NO_AGENDA);
				assertColoredApart(await shown(screen, ".sf-t-error", "notFound"), reason, "the error code and its reason");
				await shown(screen, ".sf-kv-v", EXACTLY_ONE);
				assertColoredApart(
					await shown(screen, ".sf-t-error", "rejected"),
					await shown(screen, ".sf-kv-v", VALIDATION),
					"the refusal and its reason",
				);
				await assertNoRawJsonInTern(screen);
			},
		},
		{
			id: "dispatch-launcher-status",
			covers: [{ kind: "command", file: "index.ts", name: "dispatch-launcher" }],
			env: DISPATCH_ENV,
			fixture: (context) => ({ env: terminalEnv(context) }),
			provider: { kind: "by-model", turns: {} },
			steps: launcherStatus,
			activationMarkers: [NOT_INSTALLED, NO_APP],
			assertCommon: assertNoModelTurn,
			assertTui({ screen }) {
				// The paths prove the command read the run's isolated HOME, not the host's launch agent or credentials.
				first(screen, `${NOT_INSTALLED} (/tmp/omomp-ui-e2e-tui-`);
				first(screen, "launchd loaded: ");
				first(screen, `${NO_APP} (/tmp/omomp-ui-e2e-tui-`);
			},
			async assertTern({ screen }) {
				// `tern ctl tree` caps node text, so the notice's later lines are held by the activation markers.
				const toast = await shown(screen, ".toast", NOT_INSTALLED);
				for (const text of [`${NOT_INSTALLED} (/tmp/omomp-ui-e2e-tern-`, "launchd loaded: "])
					assert.ok(toast.tree.text.includes(text), `the Tern status notice lacks ${JSON.stringify(text)}: ${toast.tree.text}`);
			},
		},
		{
			id: "dispatch-launcher-usage-error",
			covers: [{ kind: "command", file: "index.ts", name: "dispatch-launcher" }],
			env: DISPATCH_ENV,
			fixture: (context) => ({ env: terminalEnv(context) }),
			provider: { kind: "by-model", turns: {} },
			steps: [
				...launcherStatus,
				{ kind: "type", text: "/dispatch-launcher reboot" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: USAGE },
			],
			activationMarkers: [USAGE],
			assertCommon: assertNoModelTurn,
			assertTui({ screen }) {
				assertStyledApart(screen, first(screen, USAGE), first(screen, NOT_INSTALLED), "the usage error and the status notice");
			},
			async assertTern({ screen }) {
				const text = await shown(screen, ".sf-row > .sf-text", USAGE);
				const icon = (await screen.dump(".sf-row > .sf-icon")).find(
					(node) =>
						node.visible && Math.abs(node.rect[1] - text.computed.rect[1]) < text.computed.rect[3] && node.rect[0] < text.computed.rect[0],
				);
				assert.ok(icon, "the Tern usage error carries no tone icon");
				assert.notEqual(icon.color, text.computed.color, "the Tern usage error icon is not toned apart from its text");
			},
		},
	],
});
