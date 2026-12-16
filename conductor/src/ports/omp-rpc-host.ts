import { mkdir } from "node:fs/promises";
import type { SeatFailure } from "../domain/recovery.ts";
import type { HarnessSpec, Millis, Result, SeatRole } from "../domain/types.ts";
import { dispatchSeatTool, type SeatToolHandlers, seatToolDefinitions } from "./seat-tools.ts";

export type OmpHarnessSpec = Extract<HarnessSpec, { readonly kind: "omp" }>;

export type OmpTurnOutcome =
	{ readonly kind: "completed" } | { readonly kind: "aborted" } | { readonly kind: "failed"; readonly failure: SeatFailure };

export type OmpRelocatedWorktree = {
	readonly path: string;
	readonly branch: string;
	readonly backend: { readonly kind: "git" } | { readonly kind: "ovnfs"; readonly checkout: string };
};

export type OmpWorktreeMode =
	| { readonly kind: "enter_wt"; readonly branch: string; readonly worktreeDir: string }
	| { readonly kind: "resumed"; readonly worktreeDir: string; readonly resume?: string | null };

export type OmpRpcTelemetry = {
	readonly sessionId: string | null;
	readonly sessionFile: string | null;
	readonly lastEventAt: Millis;
	readonly exitedCode: number | null;
	readonly activeTools: number;
};

export type OmpRpcSession = {
	pid(): number;
	sessionId(): string | null;
	sessionFile(): string | null;
	worktree(): OmpRelocatedWorktree | null;
	telemetry(): OmpRpcTelemetry;
	prompt(text: string): Promise<OmpTurnOutcome>;
	abort(): Promise<void>;
	dispose(): Promise<void>;
};

export type OmpRpcOpenOptions = {
	readonly harness: OmpHarnessSpec;
	readonly role: SeatRole;
	readonly cwd: string;
	readonly sessionDir: string;
	readonly handlers: SeatToolHandlers;
	readonly worktree: OmpWorktreeMode;
	readonly env?: Readonly<Record<string, string>>;
	readonly ompBin?: string;
	readonly startupTimeoutMs?: number;
	readonly now?: () => Millis;
	readonly onEvent?: (frame: Readonly<Record<string, unknown>>) => void;
};

export function parseOmpWorktreeOutput(outputs: readonly string[], expectedBranch: string): OmpRelocatedWorktree | null {
	const suffix = ` on branch ${expectedBranch} (`;
	for (const raw of outputs) {
		for (const line of raw.split("\n")) {
			const trimmed = line.trim();
			const suffixIdx = trimmed.lastIndexOf(suffix);
			if (suffixIdx === -1) continue;
			if (trimmed.startsWith("Moved to ovnfs checkout ")) {
				const rest = trimmed.slice("Moved to ovnfs checkout ".length, suffixIdx);
				const atIdx = rest.indexOf(" at ");
				if (atIdx <= 0) continue;
				const checkout = rest.slice(0, atIdx).trim();
				const wtPath = rest.slice(atIdx + " at ".length).trim();
				if (checkout !== "" && wtPath !== "") {
					return { path: wtPath, branch: expectedBranch, backend: { kind: "ovnfs", checkout } };
				}
				continue;
			}
			if (trimmed.startsWith("Moved to worktree ")) {
				const wtPath = trimmed.slice("Moved to worktree ".length, suffixIdx).trim();
				if (wtPath !== "") {
					return { path: wtPath, branch: expectedBranch, backend: { kind: "git" } };
				}
			}
		}
	}
	return null;
}

export function buildOmpRpcArgv(opts: {
	readonly harness: OmpHarnessSpec;
	readonly sessionDir: string;
	readonly ompBin?: string;
	readonly resume?: string | null;
}): string[] {
	const argv = [
		opts.ompBin ?? "omp",
		"--profile",
		opts.harness.profile,
		"--mode",
		"rpc",
		"--no-ui",
		"--no-title",
		"--approval-mode",
		"yolo",
		"--session-dir",
		opts.sessionDir,
	];
	if (opts.harness.model !== undefined) argv.push("--model", opts.harness.model);
	if (opts.harness.effort !== undefined) argv.push("--thinking", opts.harness.effort);
	if (opts.resume !== undefined && opts.resume !== null) argv.push("--resume", opts.resume);
	return argv;
}

export function classifyRpcError(error: Readonly<Record<string, unknown>>): SeatFailure {
	const message = typeof error.message === "string" ? error.message : "unknown omp rpc error";
	const httpStatus = typeof error.httpStatus === "number" ? error.httpStatus : null;
	const retryable = error.retryable === true;
	const code = typeof error.code === "string" ? error.code : null;
	if (httpStatus === 429 || /rate.?limit|quota/i.test(message)) {
		return { kind: "rate_limit", resetAt: null };
	}
	if (code === "cost_cap" || httpStatus === 401 || httpStatus === 403 || httpStatus === 400) {
		return { kind: "provider_refusal", message };
	}
	if (retryable || (httpStatus !== null && httpStatus >= 500)) {
		return { kind: "transient_error", message };
	}
	return { kind: "transient_error", message };
}

async function raceTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	const timeout = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, ms);
	});
	try {
		await Promise.race([promise, timeout]);
	} finally {
		if (timer !== null) clearTimeout(timer);
	}
}

export async function openOmpRpcSession(options: OmpRpcOpenOptions): Promise<Result<OmpRpcSession, string>> {
	await mkdir(options.sessionDir, { recursive: true, mode: 0o700 });
	await mkdir(options.worktree.worktreeDir, { recursive: true, mode: 0o700 });
	const now = options.now ?? Date.now;
	const resume = options.worktree.kind === "resumed" ? (options.worktree.resume ?? null) : null;
	const argv = buildOmpRpcArgv({
		harness: options.harness,
		sessionDir: options.sessionDir,
		ompBin: options.ompBin,
		resume,
	});

	let proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
	try {
		proc = Bun.spawn(argv, {
			cwd: options.cwd,
			env: { ...process.env, ...(options.env ?? {}), OMP_WORKTREE_DIR: options.worktree.worktreeDir },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
	} catch (error) {
		return { ok: false, error: `Failed to spawn omp rpc: ${error instanceof Error ? error.message : String(error)}` };
	}

	let nextReqId = 0;
	let sessionId: string | null = null;
	let sessionFile: string | null = null;
	let relocatedWorktree: OmpRelocatedWorktree | null = null;
	let wtOutputs: string[] | null = null;
	let lastEventAt = now();
	let exitedCode: number | null = null;
	let stderrTail = "";
	let disposed = false;
	const activeToolCalls = new Set<string>();
	let activeHostTools = 0;

	type Deferred<T> = ReturnType<typeof Promise.withResolvers<T>>;
	const pendingResponses = new Map<string, Deferred<Record<string, unknown>>>();
	const pendingPrompts = new Map<string, Deferred<OmpTurnOutcome>>();
	let settledWaiter: Deferred<void> | null = null;

	const send = (frame: Record<string, unknown>): void => {
		if (disposed || exitedCode !== null) return;
		proc.stdin.write(`${JSON.stringify(frame)}\n`);
	};

	const request = async (payload: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> => {
		const id = `req-${++nextReqId}`;
		const waiter = Promise.withResolvers<Record<string, unknown>>();
		pendingResponses.set(id, waiter);
		const timer = setTimeout(() => {
			if (pendingResponses.delete(id)) waiter.reject(new Error(`RPC request ${String(payload.type)} timed out`));
		}, timeoutMs);
		send({ ...payload, id });
		try {
			return await waiter.promise;
		} finally {
			clearTimeout(timer);
		}
	};

	const handleHostToolCall = async (frame: Record<string, unknown>): Promise<void> => {
		const id = typeof frame.id === "string" ? frame.id : "";
		const toolName = typeof frame.toolName === "string" ? frame.toolName : "";
		const rawArgs =
			typeof frame.arguments === "object" && frame.arguments !== null && !Array.isArray(frame.arguments)
				? (frame.arguments as Record<string, unknown>)
				: {};
		activeHostTools += 1;
		try {
			const result = await dispatchSeatTool(toolName, rawArgs, options.role, options.handlers);
			send({
				type: "host_tool_result",
				id,
				result: { content: [{ type: "text", text: result.ok ? result.value : result.error }], details: result },
				isError: !result.ok,
			});
		} finally {
			activeHostTools = Math.max(0, activeHostTools - 1);
			lastEventAt = now();
		}
	};

	const handleFrame = (frame: Record<string, unknown>): void => {
		lastEventAt = now();
		options.onEvent?.(frame);
		const type = typeof frame.type === "string" ? frame.type : "";
		if (type === "tool_execution_start") {
			const callId =
				typeof frame.toolCallId === "string" && frame.toolCallId !== "" ? frame.toolCallId : `anon-${activeToolCalls.size + 1}`;
			activeToolCalls.add(callId);
			return;
		}
		if (type === "tool_execution_end") {
			const callId = typeof frame.toolCallId === "string" ? frame.toolCallId : "";
			if (callId !== "") activeToolCalls.delete(callId);
			else activeToolCalls.clear();
			return;
		}
		if (type === "agent_end") {
			activeToolCalls.clear();
			return;
		}
		if (type === "command_output" && wtOutputs !== null && typeof frame.text === "string") {
			wtOutputs.push(frame.text);
			return;
		}
		if (type === "response") {
			const id = typeof frame.id === "string" ? frame.id : "";
			const waiter = pendingResponses.get(id);
			if (waiter !== undefined) {
				pendingResponses.delete(id);
				waiter.resolve(frame);
			}
			return;
		}
		if (type === "host_tool_call") {
			void handleHostToolCall(frame).catch((error) => {
				const id = typeof frame.id === "string" ? frame.id : "";
				send({
					type: "host_tool_result",
					id,
					result: { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] },
					isError: true,
				});
			});
			return;
		}
		if (type === "extension_ui_request") {
			const id = typeof frame.id === "string" ? frame.id : "";
			const method = typeof frame.method === "string" ? frame.method : "";
			if (
				method === "select" ||
				method === "confirm" ||
				method === "input" ||
				method === "editor" ||
				method === "ask" ||
				method === "form"
			) {
				send({ type: "extension_ui_response", id, cancelled: true });
			}
			return;
		}
		if (type === "prompt_result") {
			activeToolCalls.clear();
			const id = typeof frame.id === "string" ? frame.id : "";
			const waiter = pendingPrompts.get(id);
			if (waiter === undefined) return;
			pendingPrompts.delete(id);
			const status = typeof frame.status === "string" ? frame.status : "error";
			if (status === "completed") {
				if (frame.sessionSettled === false) {
					settledWaiter = Promise.withResolvers<void>();
					void settledWaiter.promise.then(() => waiter.resolve({ kind: "completed" }));
				} else {
					waiter.resolve({ kind: "completed" });
				}
				return;
			}
			if (status === "aborted") {
				waiter.resolve({ kind: "aborted" });
				return;
			}
			const errObj = typeof frame.error === "object" && frame.error !== null ? (frame.error as Record<string, unknown>) : {};
			waiter.resolve({ kind: "failed", failure: classifyRpcError(errObj) });
			return;
		}
		if (type === "session_settled" && settledWaiter !== null) {
			const w = settledWaiter;
			settledWaiter = null;
			w.resolve();
		}
	};

	const stderrReader = proc.stderr.getReader();
	const readStderr = (async () => {
		const dec = new TextDecoder();
		try {
			for (;;) {
				const { value, done } = await stderrReader.read();
				if (done) break;
				stderrTail = (stderrTail + dec.decode(value, { stream: true })).slice(-4000);
			}
		} catch {}
	})();

	const stdoutReader = proc.stdout.getReader();
	const readStdout = (async () => {
		const dec = new TextDecoder();
		let buf = "";
		try {
			for (;;) {
				const { value, done } = await stdoutReader.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				for (;;) {
					const idx = buf.indexOf("\n");
					if (idx === -1) break;
					const line = buf.slice(0, idx).trim();
					buf = buf.slice(idx + 1);
					if (line === "") continue;
					try {
						const parsed: unknown = JSON.parse(line);
						if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
							handleFrame(parsed as Record<string, unknown>);
						}
					} catch {}
				}
			}
		} catch {}
	})();

	const shutdownProc = async (): Promise<void> => {
		if (disposed) return;
		disposed = true;
		try {
			proc.stdin.end();
		} catch {}
		proc.kill("SIGTERM");
		await raceTimeout(proc.exited, 3_000);
		if (exitedCode === null) {
			proc.kill("SIGKILL");
			await raceTimeout(proc.exited, 1_000);
		}
		void stdoutReader.cancel().catch(() => {});
		void stderrReader.cancel().catch(() => {});
		await raceTimeout(Promise.allSettled([readStdout, readStderr]), 500);
	};

	void proc.exited.then((code) => {
		exitedCode = code;
		activeToolCalls.clear();
		activeHostTools = 0;
		for (const waiter of pendingResponses.values()) {
			waiter.reject(new Error(`omp rpc exited with code ${code}: ${stderrTail.trim()}`));
		}
		pendingResponses.clear();
		const signal = proc.signalCode === null ? null : String(proc.signalCode);
		for (const waiter of pendingPrompts.values()) {
			waiter.resolve({ kind: "failed", failure: { kind: "process_exited", code, signal } });
		}
		pendingPrompts.clear();
		settledWaiter?.resolve();
		settledWaiter = null;
	});

	try {
		const startupTimeout = options.startupTimeoutMs ?? 120_000;
		const hostTools = seatToolDefinitions(options.role).map((t) => ({
			name: t.name,
			label: t.name,
			description: t.description,
			parameters: t.parameters,
			loadMode: "essential",
		}));
		const reg = await request({ type: "set_host_tools", tools: hostTools }, startupTimeout);
		if (reg.success !== true) {
			throw new Error(`set_host_tools failed: ${String(reg.error ?? "unknown")}`);
		}
		if (options.worktree.kind === "enter_wt") {
			const branch = options.worktree.branch;
			wtOutputs = [];
			let wtResponse: Record<string, unknown>;
			let captured: string[];
			try {
				wtResponse = await request({ type: "prompt", message: `/wt ${branch}` }, startupTimeout);
			} finally {
				captured = wtOutputs;
				wtOutputs = null;
			}
			if (wtResponse.success !== true) {
				throw new Error(`omp /wt ${branch} failed: ${String(wtResponse.error ?? (captured.join(" | ") || "unknown"))}`);
			}
			const data = typeof wtResponse.data === "object" && wtResponse.data !== null ? (wtResponse.data as Record<string, unknown>) : {};
			if (data.agentInvoked !== false) {
				throw new Error(`omp /wt ${branch} was not handled locally by omp built-in /wt`);
			}
			const parsed = parseOmpWorktreeOutput(captured, branch);
			if (parsed === null) {
				throw new Error(
					`omp /wt ${branch} did not relocate into an isolated worktree: ${captured.join(" | ") || "missing command_output"}`,
				);
			}
			relocatedWorktree = parsed;
		}
		const state = await request({ type: "get_state" }, startupTimeout);
		if (state.success === true && typeof state.data === "object" && state.data !== null) {
			const data = state.data as Record<string, unknown>;
			sessionId = typeof data.sessionId === "string" ? data.sessionId : null;
			sessionFile = typeof data.sessionFile === "string" ? data.sessionFile : null;
		}
	} catch (error) {
		await shutdownProc();
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}

	const session: OmpRpcSession = {
		pid: () => proc.pid,
		sessionId: () => sessionId,
		sessionFile: () => sessionFile,
		worktree: () => relocatedWorktree,
		telemetry: () => ({ sessionId, sessionFile, lastEventAt, exitedCode, activeTools: activeToolCalls.size + activeHostTools }),
		async prompt(text) {
			if (disposed || exitedCode !== null) {
				const signal = proc.signalCode === null ? null : String(proc.signalCode);
				return { kind: "failed", failure: { kind: "process_exited", code: exitedCode, signal } };
			}
			const id = `prompt-${++nextReqId}`;
			const waiter = Promise.withResolvers<OmpTurnOutcome>();
			pendingPrompts.set(id, waiter);
			const ackWaiter = Promise.withResolvers<Record<string, unknown>>();
			pendingResponses.set(id, ackWaiter);
			send({ id, type: "prompt", message: text });
			try {
				const ack = await ackWaiter.promise;
				if (ack.success !== true) {
					pendingPrompts.delete(id);
					return { kind: "failed", failure: { kind: "transient_error", message: String(ack.error ?? "prompt rejected") } };
				}
				const data = typeof ack.data === "object" && ack.data !== null ? (ack.data as Record<string, unknown>) : {};
				if (data.agentInvoked === false) {
					pendingPrompts.delete(id);
					return { kind: "completed" };
				}
			} catch {
				pendingPrompts.delete(id);
				const signal = proc.signalCode === null ? null : String(proc.signalCode);
				return {
					kind: "failed",
					failure: { kind: "process_exited", code: exitedCode, signal },
				};
			}
			return waiter.promise;
		},
		async abort() {
			if (disposed || exitedCode !== null) return;
			await request({ type: "abort" }, 10_000).catch(() => {});
		},
		async dispose() {
			await shutdownProc();
		},
	};
	return { ok: true, value: session };
}
