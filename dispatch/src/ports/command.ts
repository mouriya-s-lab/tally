import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Readable } from "node:stream";
import type { PortError, Result } from "../domain/model.ts";
import { checkout, git, lockBare, type Worktree } from "./bare-cache.ts";
import type { CommandOutcome, CommandPort, CommandRequest } from "./contracts.ts";

const MAX_OUTPUT_BYTES = 16 * 1024;

function captureLimited(stream: Readable, limit: number): () => string {
	const chunks: Uint8Array[] = [];
	let collected = 0;
	let truncated = false;
	stream.on("data", (raw: Buffer | string) => {
		const chunk = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
		if (chunk.byteLength === 0) return;
		if (collected < limit) {
			const remaining = limit - collected;
			if (chunk.byteLength <= remaining) {
				chunks.push(chunk);
				collected += chunk.byteLength;
			} else {
				chunks.push(chunk.subarray(0, remaining));
				collected += remaining;
				truncated = true;
			}
		} else {
			truncated = true;
		}
	});
	return () => {
		const combined = new Uint8Array(collected);
		let offset = 0;
		for (const chunk of chunks) {
			combined.set(chunk, offset);
			offset += chunk.byteLength;
		}
		const text = new TextDecoder().decode(combined);
		return truncated ? `${text}\n...[truncated]` : text;
	};
}

function killTree(pid: number | undefined, fallback: () => void): void {
	if (pid !== undefined && process.platform !== "win32") {
		try {
			process.kill(-pid, "SIGKILL");
			return;
		} catch {}
	}
	try {
		fallback();
	} catch {}
}

export function createCommandPort(options: { readonly cwd: string; readonly dataDir?: string }): CommandPort {
	return {
		async run(request: CommandRequest): Promise<Result<CommandOutcome, PortError>> {
			const [program, ...args] = request.argv;
			if (!program)
				return {
					ok: false,
					error: { kind: "precondition", message: "Command argv must not be empty" },
				};
			let runCwd = options.cwd;
			let tree: Worktree | null = null;
			if (request.workspace.kind !== "coordinator") {
				if (!options.dataDir)
					return {
						ok: false,
						error: { kind: "unavailable", message: `Command workspace "${request.workspace.kind}" requires dataDir` },
					};
				const reposDir = join(options.dataDir, "repos");
				const worktreePath = join(options.dataDir, "worktrees", request.agendaId, `cmd-${randomUUID()}`);
				try {
					tree = await checkout(reposDir, worktreePath, options.cwd, request.workspace);
					runCwd = tree.path;
				} catch (error) {
					return {
						ok: false,
						error: { kind: "unavailable", message: error instanceof Error ? error.message : String(error) },
					};
				}
			}
			try {
				return await new Promise<Result<CommandOutcome, PortError>>((resolve) => {
					let settled = false;
					let timer: ReturnType<typeof setTimeout> | null = null;
					const finish = (outcome: Result<CommandOutcome, PortError>) => {
						if (settled) return;
						settled = true;
						if (timer !== null) clearTimeout(timer);
						resolve(outcome);
					};
					let child: ReturnType<typeof spawn>;
					try {
						child = spawn(program, args, {
							cwd: runCwd,
							stdio: ["ignore", "pipe", "pipe"],
							shell: false,
							detached: process.platform !== "win32",
							env: { ...process.env, ...request.env },
						});
					} catch (error) {
						finish({
							ok: false,
							error: { kind: "unavailable", message: error instanceof Error ? error.message : String(error) },
						});
						return;
					}
					const readStdout = captureLimited(child.stdout!, MAX_OUTPUT_BYTES);
					const readStderr = captureLimited(child.stderr!, MAX_OUTPUT_BYTES);
					timer = setTimeout(() => {
						killTree(child.pid, () => child.kill("SIGKILL"));
						child.stdout?.destroy();
						child.stderr?.destroy();
						finish({
							ok: false,
							error: { kind: "unavailable", message: `Command timed out after ${request.timeoutSeconds}s` },
						});
					}, request.timeoutSeconds * 1000);
					child.once("error", (error) => {
						child.stdout?.destroy();
						child.stderr?.destroy();
						finish({
							ok: false,
							error: { kind: "unavailable", message: error.message || String(error) },
						});
					});
					child.once("close", (code, signal) => {
						if (code === null) {
							finish({
								ok: false,
								error: { kind: "unavailable", message: `Command terminated by signal ${signal ?? "unknown"}` },
							});
							return;
						}
						finish({
							ok: true,
							value: { exitCode: code, stdout: readStdout(), stderr: readStderr() },
						});
					});
				});
			} finally {
				if (tree) {
					const current = tree;
					await lockBare(current.bare, () => git(["-C", current.bare, "worktree", "remove", "--force", current.path])).catch(() => {});
				}
			}
		},
	};
}
