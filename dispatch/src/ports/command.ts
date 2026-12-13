import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { PortError, Result } from "../domain/model.ts";
import { checkout, git, lockBare, type Worktree } from "./bare-cache.ts";
import type { CommandOutcome, CommandPort, CommandRequest } from "./contracts.ts";

const MAX_OUTPUT_BYTES = 16 * 1024;

async function readLimited(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
	if (!stream) return "";
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let collected = 0;
	let truncated = false;
	try {
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			const chunk = next.value;
			if (!chunk || chunk.byteLength === 0) continue;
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
		}
	} finally {
		reader.releaseLock();
	}
	const combined = new Uint8Array(collected);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	const text = new TextDecoder().decode(combined);
	return truncated ? `${text}\n...[truncated]` : text;
}

export function createCommandPort(options: { readonly cwd: string; readonly dataDir?: string }): CommandPort {
	return {
		async run(request: CommandRequest): Promise<Result<CommandOutcome, PortError>> {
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
				let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
				try {
					proc = Bun.spawn([...request.argv], {
						cwd: runCwd,
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
						env: { ...process.env, ...request.env },
					});
				} catch (error) {
					return {
						ok: false,
						error: { kind: "unavailable", message: error instanceof Error ? error.message : String(error) },
					};
				}
				let timedOut = false;
				const timer = setTimeout(() => {
					timedOut = true;
					try {
						proc.kill("SIGKILL");
					} catch {}
				}, request.timeoutSeconds * 1000);
				try {
					const [exitCode, stdout, stderr] = await Promise.all([
						proc.exited,
						readLimited(proc.stdout, MAX_OUTPUT_BYTES),
						readLimited(proc.stderr, MAX_OUTPUT_BYTES),
					]);
					if (timedOut)
						return {
							ok: false,
							error: { kind: "unavailable", message: `Command timed out after ${request.timeoutSeconds}s` },
						};
					return { ok: true, value: { exitCode, stdout, stderr } };
				} finally {
					clearTimeout(timer);
				}
			} finally {
				if (tree) {
					const current = tree;
					await lockBare(current.bare, () => git(["-C", current.bare, "worktree", "remove", "--force", current.path])).catch(() => {});
				}
			}
		},
	};
}
