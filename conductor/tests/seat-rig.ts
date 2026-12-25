import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Runtime, SessionNotFoundError, type SessionOptions } from "@botiverse/oar";
import { type ScriptedTurn, scriptedRuntime } from "@botiverse/oar/testing";
import type { ActiveSeat, GatewayConfig, HarnessSpec, SeatConversation } from "../src/domain/types.ts";
import type { HarnessTable } from "../src/harness/strategy.ts";
import { createSeatHost, type SeatHost, type SeatHostOptions, type SeatLaunchRequest, type SeatOutcome } from "../src/ports/seat-host.ts";
import { createWorktreeManager, type WorktreeSpec } from "../src/ports/worktrees.ts";
import { withOmp } from "./fixtures.ts";

const FAKE_OMP = join(import.meta.dir, "fake-omp.ts");
const repo = { owner: "acme", name: "app" };
const agy: HarnessSpec = { kind: "agy" };

export function useTestGitIdentity(): void {
	Object.assign(process.env, {
		GIT_AUTHOR_NAME: "t",
		GIT_AUTHOR_EMAIL: "t@example.com",
		GIT_COMMITTER_NAME: "t",
		GIT_COMMITTER_EMAIL: "t@example.com",
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "commit.gpgsign",
		GIT_CONFIG_VALUE_0: "false",
	});
}

export function git(cwd: string, ...args: string[]): string {
	const r = Bun.spawnSync(["git", "-C", cwd, ...args]);
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

export type Rig = {
	readonly dataDir: string;
	readonly repos: string;
	readonly remote: string;
	readonly spec: WorktreeSpec;
	readonly readonlySpec: WorktreeSpec;
	crash: boolean;
	push(file: string): string;
	host(strategies?: Partial<HarnessTable>, over?: Partial<SeatHostOptions>): SeatHost;
};

export function createRig(dir: string, gateway: GatewayConfig): Rig {
	const remote = join(dir, "origin.git");
	const seed = join(dir, "seed");
	const dataDir = join(dir, "d");
	for (const path of [remote, seed, dataDir]) mkdirSync(path, { recursive: true });
	git(remote, "init", "--quiet", "--bare", "-b", "main");
	git(seed, "init", "--quiet", "-b", "main");
	git(seed, "remote", "add", "origin", remote);
	const push = (file: string): string => {
		writeFileSync(join(seed, file), `${file}\n`);
		git(seed, "add", "-A");
		git(seed, "commit", "--quiet", "-m", file);
		git(seed, "push", "--quiet", "origin", "main");
		return git(seed, "rev-parse", "HEAD");
	};
	push("README.md");
	const ompBin = join(dir, "omp");
	writeFileSync(
		ompBin,
		`#!/bin/sh\nexport FAKE_OMP_SCENARIO=submit FAKE_OMP_LOG='${join(dir, "omp.log")}'\nexec '${process.execPath}' '${FAKE_OMP}' "$@"\n`,
	);
	chmodSync(ompBin, 0o755);
	return {
		dataDir,
		repos: join(dir, "repos"),
		remote,
		crash: false,
		spec: { kind: "branch", repo, targetBase: "main", branchName: "tally/acme-app-7", remoteUrl: remote },
		readonlySpec: { kind: "base_readonly", repo, targetBase: "main", remoteUrl: remote },
		push,
		host: (strategies = {}, over = {}) =>
			createSeatHost({
				dataDir,
				worktrees: createWorktreeManager(join(dir, "repos"), { ompBin, ovnfsBin: null }),
				gateway,
				idleTimeoutMs: 60_000,
				abortGraceMs: 300,
				harnesses: { ...withOmp(ompBin), ...strategies },
				...over,
			}),
	};
}

export type Finished = { readonly seat: ActiveSeat; readonly outcome: SeatOutcome; readonly stopFailures: readonly string[] };

export function request(r: Rig, over: Partial<SeatLaunchRequest> = {}): SeatLaunchRequest {
	return {
		agendaId: "acme__app__7",
		agendaRootKey: "acme/app#7",
		targetKey: "acme/app#7",
		role: "deliver",
		revision: 1,
		harness: agy,
		worktreeSpec: r.spec,
		brief: () => "THE BRIEF",
		seatContext: async () => "{}",
		onVerdict: async () => ({ ok: false, error: "unused" }),
		onRecordEvidence: async () => ({ ok: false, error: "unused" }),
		...over,
	};
}

export async function runSeat(host: SeatHost, req: SeatLaunchRequest): Promise<Finished> {
	const done = Promise.withResolvers<Finished>();
	const launched = await host.launch(req, (seat, outcome, stopFailures = []) => done.resolve({ seat, outcome, stopFailures }));
	if (!launched.ok) throw new Error(launched.error);
	return done.promise;
}

export const conversationOf = ({ seat, outcome }: Finished): SeatConversation => ({
	harness: seat.harness,
	sessionId: outcome.sessionId ?? "",
	repo: seat.repo,
	folder: seat.folder,
	worktree: seat.worktree,
});

export type ToolAnswer = { readonly text: string; readonly isError: boolean };

export async function callTool(options: SessionOptions, name: string, args: Readonly<Record<string, unknown>>): Promise<ToolAnswer> {
	const server = options.mcpServers?.[0];
	if (server === undefined || !("url" in server)) throw new Error("no http MCP server");
	const response = await fetch(server.url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
	});
	const { result } = (await response.json()) as {
		readonly result: { readonly content: readonly [{ readonly text: string }]; readonly isError: boolean };
	};
	return { text: result.content[0].text, isError: result.isError };
}

export const submit = async (turn: ScriptedTurn): Promise<void> => {
	await callTool(turn.options, "tally_submit", { summary: "done" });
};

export const sessionGone = (options: SessionOptions): void => {
	if (options.resume !== undefined) throw new SessionNotFoundError(options.resume, "gone", { method: "session/load", native: {} });
};

export type Script = {
	readonly opened: SessionOptions[];
	readonly inputs: string[];
	readonly runtime: Runtime;
};

export function script(
	turn: (turn: ScriptedTurn) => void | Promise<void>,
	beforeOpen: (options: SessionOptions) => void | Promise<void> = () => {},
): Script {
	const opened: SessionOptions[] = [];
	const inputs: string[] = [];
	const inner = scriptedRuntime({
		id: "scripted",
		turn: async (t) => {
			inputs.push(t.input);
			await turn(t);
		},
	});
	const runtime: Runtime = {
		...inner,
		async session(installation, options, context) {
			opened.push(options);
			await beforeOpen(options);
			const { model: _model, effort: _effort, launchArgs: _launchArgs, ...rest } = options;
			return inner.session(installation, rest, context);
		},
	};
	return { opened, inputs, runtime };
}
