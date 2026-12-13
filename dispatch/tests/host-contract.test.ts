import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import {
	defaultRuntimes,
	type FailedTurn,
	type FailureClass,
	promptAndWait,
	RuntimeFailureError,
	SessionNotFoundError,
	UnsupportedOptionError,
	utcInstantFromDate,
} from "@botiverse/oar";
import { z } from "@oh-my-pi/omptype/zod";
import { validateToolArguments } from "@oh-my-pi/pi-ai";
import { classifyMessage, Flag, is } from "@oh-my-pi/pi-ai/error";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { followMCPTools } from "@oh-my-pi/pi-coding-agent/task/executor";
import { resolveBuiltinToolPlan } from "@oh-my-pi/pi-coding-agent/tools/registry";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { jsx, nativeRendering } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { expandTilde, getAgentDir, getProfileRootDir, sanitizeText } from "@oh-my-pi/pi-utils";
import { isTypeAliasDeclaration } from "typescript/unstable/ast/is";
import type { SeatFailureKind } from "../src/domain/recovery.ts";
import { seatFailureOf } from "../src/ports/oar-host.ts";
import { openTsProjects } from "./structure/ts-project.ts";

const ROOT = path.resolve(import.meta.dir, "..");

const EXPECTED_OAR_FAILURE_KINDS: Record<FailureClass, SeatFailureKind> = {
	quota: "rate_limit",
	rate_limited: "rate_limit",
	auth: "provider_refusal",
	billing: "provider_refusal",
	model_unavailable: "provider_refusal",
	model_refused: "provider_refusal",
	input_too_large: "provider_refusal",
	invalid_request: "provider_refusal",
	output_schema: "provider_refusal",
	overloaded: "transient_error",
	provider: "transient_error",
	limit_reached: "transient_error",
	unknown: "transient_error",
	runtime_exited: "process_exited",
};

async function declaredOarFailureClasses(): Promise<string[]> {
	const probeFile = path.join(ROOT, ".oar-failure-class-probe.ts");
	const projects = openTsProjects(
		ROOT,
		new Map([[probeFile, 'import type { FailureClass } from "@botiverse/oar"; export type F = FailureClass;']]),
	);
	try {
		const project = await projects.open([probeFile]);
		const source = await project.program.getSourceFile(probeFile);
		if (source === undefined) throw new Error("Missing virtual probe source");
		const alias = source.statements.find((statement) => isTypeAliasDeclaration(statement) && statement.name.text === "F");
		if (alias === undefined || !isTypeAliasDeclaration(alias)) throw new Error("Missing FailureClass alias");
		const type = await project.checker.getTypeAtLocation(alias.type);
		if (type === undefined || !type.isUnionType()) throw new Error("FailureClass did not resolve to a union type");
		const parts = (await type.getTypes()) ?? [];
		const values: string[] = [];
		for (const part of parts) {
			if (!part.isStringLiteralType()) throw new Error("FailureClass union contains a non-string-literal member");
			values.push(part.value);
		}
		return values.sort();
	} finally {
		await projects.close();
	}
}

function sampleFailedTurn(failureClass: FailureClass): FailedTurn {
	switch (failureClass) {
		case "auth":
			return { kind: "failed", failure: "auth", reason: "token rejected", credential: "rejected" };
		case "quota":
			return { kind: "failed", failure: "quota", reason: "quota exhausted" };
		default:
			return { kind: "failed", failure: failureClass, reason: `${failureClass} error` };
	}
}

test("the MCP manager singleton hands seat launch a follower that mints proxies and disposes", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "dispatch-mcp-probe-"));
	try {
		expect(MCPManager.instance()).toBeUndefined();
		const manager = new MCPManager(cwd);
		MCPManager.setInstance(manager);
		expect(MCPManager.instance()).toBe(manager);
		const follower = followMCPTools(manager, { scope: "dispatch-probe" }, new Set(["dispatch_submit", "dispatch_escalate"]));
		expect(follower.scope).toBe("dispatch-probe");
		expect(follower.proxyTools()).toEqual([]);
		follower.dispose();
		await manager.disconnectAll();
	} finally {
		MCPManager.resetForTests();
		await rm(cwd, { recursive: true, force: true });
	}
});

describe("@botiverse/oar reflection contract", () => {
	test("defaultRuntimes, withPlacement and OAR error classes match the adapter contract", () => {
		const listed = defaultRuntimes.list();
		expect(listed.length).toBeGreaterThan(0);
		for (const runtime of listed) {
			expect(defaultRuntimes.get(runtime.id)).toBe(runtime);
			expect(typeof runtime.withPlacement).toBe("function");
			expect(typeof runtime.session).toBe("function");
		}
		const processRuntime = listed.find((runtime) => runtime.execution === "process");
		expect(processRuntime).toBeDefined();
		if (processRuntime !== undefined) {
			const isolated = processRuntime.withPlacement("isolated");
			expect(isolated.id).toBe(processRuntime.id);
			expect(isolated.placement).toBe("isolated");
			expect(typeof isolated.session).toBe("function");
		}
		expect(typeof promptAndWait).toBe("function");

		const runtimeFailure = new RuntimeFailureError("auth", "not logged in");
		expect(runtimeFailure).toBeInstanceOf(Error);
		expect(runtimeFailure.name).toBe("RuntimeFailureError");
		expect(runtimeFailure.failure).toBe("auth");
		expect(runtimeFailure.reason).toBe("not logged in");

		const notFound = new SessionNotFoundError("sess-1", "missing session", { method: "resume", native: { code: 404 } });
		expect(notFound).toBeInstanceOf(Error);
		expect(notFound.name).toBe("SessionNotFoundError");
		expect(notFound.sessionId).toBe("sess-1");

		const unsupported = new UnsupportedOptionError("model", "model selection unsupported");
		expect(unsupported).toBeInstanceOf(Error);
		expect(unsupported.name).toBe("UnsupportedOptionError");
		expect(unsupported.option).toBe("model");
		expect(unsupported.message).toContain("model selection unsupported");
	});

	test("seatFailureOf exhaustively covers every FailureClass declared by @botiverse/oar", async () => {
		const declared = await declaredOarFailureClasses();
		const expectedKeys = Object.keys(EXPECTED_OAR_FAILURE_KINDS).sort();
		expect(declared).toEqual(expectedKeys);

		const now = 1_700_000_000_000;
		for (const failureClass of expectedKeys as FailureClass[]) {
			const mapped = seatFailureOf(sampleFailedTurn(failureClass), 137, now);
			expect(mapped.kind).toBe(EXPECTED_OAR_FAILURE_KINDS[failureClass]);
			if (failureClass === "runtime_exited") {
				expect(mapped).toEqual({ kind: "process_exited", code: 137, signal: null });
			}
		}

		const futureReset = utcInstantFromDate(new Date(now + 60_000));
		expect(futureReset).not.toBeNull();
		if (futureReset === null) throw new Error("Expected valid UtcInstant");
		expect(seatFailureOf({ kind: "failed", failure: "quota", reason: "limit", resetsAt: futureReset }, null, now)).toEqual({
			kind: "rate_limit",
			resetAt: now + 60_000,
		});
		const pastReset = utcInstantFromDate(new Date(now - 60_000));
		expect(pastReset).not.toBeNull();
		if (pastReset === null) throw new Error("Expected valid UtcInstant");
		expect(seatFailureOf({ kind: "failed", failure: "quota", reason: "limit", resetsAt: pastReset }, null, now)).toEqual({
			kind: "rate_limit",
			resetAt: null,
		});
	});
});

describe("@oh-my-pi host runtime reflection probes", () => {
	test("InternalUrlRouter, AgentRegistry, custom entry types and ToolError expose the expected host surfaces", () => {
		const router = InternalUrlRouter.instance();
		expect(InternalUrlRouter.instance()).toBe(router);
		expect(typeof router.register).toBe("function");
		expect(typeof router.unregister).toBe("function");
		expect(typeof router.getHandler).toBe("function");
		expect(typeof router.isBuiltin).toBe("function");
		expect(typeof router.specs).toBe("function");

		const registry = AgentRegistry.global();
		expect(AgentRegistry.global()).toBe(registry);
		expect(typeof registry.get).toBe("function");
		expect(typeof MAIN_AGENT_ID).toBe("string");
		expect(MAIN_AGENT_ID.length).toBeGreaterThan(0);

		expect(typeof PROVIDER_REFUSAL_CUSTOM_TYPE).toBe("string");
		expect(PROVIDER_REFUSAL_CUSTOM_TYPE.length).toBeGreaterThan(0);
		expect(typeof USER_TODO_EDIT_CUSTOM_TYPE).toBe("string");
		expect(USER_TODO_EDIT_CUSTOM_TYPE.length).toBeGreaterThan(0);

		const err = new ToolError("invalid dispatch url");
		expect(err).toBeInstanceOf(Error);
		expect(err.message).toBe("invalid dispatch url");
	});

	test("SessionManager creates, flushes, peeks session init and forks a session", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "dispatch-session-probe-"));
		try {
			const manager = SessionManager.create(dir, dir);
			manager.appendSessionInit({
				systemPrompt: ["probe system prompt"],
				task: "probe task",
				tools: ["read"],
				agent: "probe-agent",
				readOnly: false,
				spawns: "*",
			});
			manager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
			manager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "ack" }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "probe-model",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			});
			await manager.flush();
			const sessionFile = manager.getSessionFile();
			expect(sessionFile).toBeDefined();
			if (sessionFile === undefined) throw new Error("Expected session file after flush");

			const peeked = await SessionManager.peekSessionInit(sessionFile);
			expect(peeked).toBeDefined();
			expect(peeked?.cwd).toBe(dir);
			expect(peeked?.init?.agent).toBe("probe-agent");
			expect(peeked?.init?.tools).toEqual(["read"]);

			const forked = await SessionManager.forkFrom(sessionFile, dir, dir, undefined, {
				copyArtifacts: false,
				suppressBreadcrumb: true,
				resetInheritedCost: true,
			});
			expect(forked.getSessionId()).not.toBe(manager.getSessionId());
			expect(forked.getSessionFile()).toBeDefined();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("Settings.loadReadOnly, cloneForCwd, overlay and resolveBuiltinToolPlan compose cleanly", async () => {
		const dir = await mkdtemp(path.join(tmpdir(), "dispatch-settings-probe-"));
		try {
			const loaded = await Settings.loadReadOnly({ cwd: dir });
			expect(loaded).toBeInstanceOf(Settings);
			const cloned = await loaded.cloneForCwd(dir);
			expect(cloned).toBeInstanceOf(Settings);
			expect(cloned.getCwd()).toBe(dir);
			const overlaid = cloned.overlay({ "tools.approvalMode": "yolo" });
			expect(overlaid).toBeInstanceOf(Settings);

			const plan = await resolveBuiltinToolPlan(
				{ cwd: dir, hasUI: true, settings: overlaid, getSessionFile: () => null, getSessionSpawns: () => null },
				["read", "edit", "bash"],
			);
			expect(typeof plan.isAllowed).toBe("function");
			expect(plan.isAllowed("read")).toBe(true);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("@oh-my-pi/pi-ai error classification and tool argument validation match dispatch contracts", () => {
		for (const flag of [Flag.UsageLimit, Flag.AuthFailed, Flag.AccountPolicy, Flag.ContentBlocked, Flag.OAuthExpiry]) {
			expect(typeof flag).toBe("number");
			expect(flag).toBeGreaterThan(0);
			expect(is(flag, flag)).toBe(true);
			expect(is(0, flag)).toBe(false);
		}
		expect(is(classifyMessage({ errorMessage: "usage limit reached", errorStatus: 429 }), Flag.UsageLimit)).toBe(true);
		expect(is(classifyMessage({ errorMessage: "invalid api key", errorStatus: 401 }), Flag.AuthFailed)).toBe(true);

		const schema = z.object({ ticket: z.string().min(1), count: z.number().int() });
		const ir = schema.ir;
		expect(ir.k).toBe("object");
		if (ir.k !== "object") throw new Error("Expected object IR");
		expect(Array.isArray(ir.props)).toBe(true);
		expect(ir.props.map((prop) => prop.key)).toEqual(["ticket", "count"]);

		const tool = { name: "dispatch_probe", description: "probe", parameters: schema } as Parameters<typeof validateToolArguments>[0];
		expect(
			validateToolArguments(tool, { type: "toolCall", id: "call-1", name: "dispatch_probe", arguments: { ticket: "T1", count: 2 } }),
		).toEqual({
			ticket: "T1",
			count: 2,
		});
		expect(() =>
			validateToolArguments(tool, { type: "toolCall", id: "call-2", name: "dispatch_probe", arguments: { ticket: "", count: "bad" } }),
		).toThrow();
	});

	test("@oh-my-pi/pi-tui and @oh-my-pi/pi-utils helpers match view and path contracts", () => {
		const rendered = jsx("text", { children: "dispatch" });
		expect(rendered).toBeDefined();
		expect(typeof nativeRendering).toBe("function");
		expect(replaceTabs("a\tb")).toBe("a   b");

		expect(expandTilde("~/dispatch-probe")).toBe(path.join(homedir(), "dispatch-probe"));
		expect(typeof getProfileRootDir(undefined)).toBe("string");
		expect(getProfileRootDir(undefined).length).toBeGreaterThan(0);
		expect(typeof getAgentDir()).toBe("string");
		expect(getAgentDir().length).toBeGreaterThan(0);
		expect(sanitizeText("hello\u0000world")).toBe("helloworld");
	});
});
