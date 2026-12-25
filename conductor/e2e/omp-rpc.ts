#!/usr/bin/env bun
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type OmpHarnessSpec, type OmpRpcSession, type OmpTurnOutcome, openOmpRpcSession } from "../src/ports/omp-rpc-host.ts";
import type { SeatToolHandlers } from "../src/ports/seat-tools.ts";
import { DEFAULT_GATEWAY_CONFIG } from "../src/runtime/config.ts";

type Step = { readonly step: string; readonly ok: boolean; readonly detail: string };

const args = process.argv.slice(2);
const modelAt = args.indexOf("--model");
const model = modelAt === -1 ? undefined : args[modelAt + 1];
const turnTimeoutMs = 240_000;
const harness: OmpHarnessSpec = { kind: "omp", profile: "tally", ...(model !== undefined ? { model } : {}) };

const dir = realpathSync(mkdtempSync("/tmp/tally-omp-e2e-"));
const repo = join(dir, "repo");
const sessionDir = join(dir, "sessions");
const worktreeDir = join(dir, "worktrees");
mkdirSync(repo, { recursive: true });
const gitEnv = {
	...process.env,
	GIT_AUTHOR_NAME: "e2e",
	GIT_AUTHOR_EMAIL: "e2e@example.com",
	GIT_COMMITTER_NAME: "e2e",
	GIT_COMMITTER_EMAIL: "e2e@example.com",
};
const git = (cwd: string, ...gitArgs: string[]): string => {
	const r = Bun.spawnSync(["git", "-C", cwd, ...gitArgs], { env: gitEnv });
	if (r.exitCode !== 0) throw new Error(`git ${gitArgs.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
};
git(repo, "init", "-b", "main");
writeFileSync(join(repo, "README.md"), "e2e\n");
git(repo, "add", "-A");
git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "init");
git(repo, "checkout", "--detach", "HEAD");

const submitted: string[] = [];
const refuse = async (): Promise<{ readonly ok: false; readonly error: string }> => ({ ok: false, error: "not part of this e2e" });
const handlers: SeatToolHandlers = {
	seat: async () => ({ ok: true, value: JSON.stringify({ role: "deliver", targetKey: "e2e#1" }) }),
	openPr: refuse,
	fileIssue: refuse,
	submit: async (input) => {
		submitted.push(input.summary);
		return { ok: true, value: JSON.stringify({ ok: true, accepted: "submit" }) };
	},
	verdict: refuse,
	recordEvidence: refuse,
	waitUpstream: refuse,
	escalate: refuse,
};

const steps: Step[] = [];
const record = (step: string, ok: boolean, detail: string): boolean => {
	steps.push({ step, ok, detail });
	return ok;
};

const withDeadline = async (turn: Promise<OmpTurnOutcome>): Promise<OmpTurnOutcome | "timeout"> =>
	Promise.race([turn, Bun.sleep(turnTimeoutMs).then(() => "timeout" as const)]);

async function main(): Promise<boolean> {
	const wtPath = join(worktreeDir, "e2e-wt");
	mkdirSync(worktreeDir, { recursive: true });
	git(repo, "worktree", "add", "-B", "tally/e2e-wt", "--quiet", wtPath, "HEAD");
	const opened = await openOmpRpcSession({
		harness,
		gateway: DEFAULT_GATEWAY_CONFIG,
		role: "deliver",
		cwd: wtPath,
		sessionDir,
		seatId: "seat-e2e",
		worktreeDir,
		handlers,
		startupTimeoutMs: 120_000,
	});
	if (!opened.ok) {
		Bun.spawnSync(["git", "-C", repo, "worktree", "remove", "--force", wtPath]);
		return record("open", false, opened.error);
	}
	const first: OmpRpcSession = opened.value;
	try {
		const sessionId = first.sessionId();
		const sessionFile = first.sessionFile();
		if (
			!record(
				"open",
				sessionId !== null && sessionFile !== null && sessionFile.startsWith(sessionDir),
				`sessionId=${sessionId} sessionFile=${sessionFile} worktree=${wtPath}`,
			)
		) {
			return false;
		}
		const turn = await withDeadline(first.prompt('Call the tally_submit tool exactly once with summary "e2e-ok". Do nothing else.'));
		const outcome = turn === "timeout" ? "timeout" : turn.kind === "failed" ? `failed: ${JSON.stringify(turn.failure)}` : turn.kind;
		if (!record("host tool turn", outcome === "completed" && submitted.includes("e2e-ok"), `outcome=${outcome} submitted=${JSON.stringify(submitted)}`)) {
			return false;
		}
		await first.dispose();
		const resumed = await openOmpRpcSession({
			harness,
			gateway: DEFAULT_GATEWAY_CONFIG,
			role: "deliver",
			cwd: wtPath,
			sessionDir,
			seatId: "seat-e2e",
			worktreeDir,
			resume: sessionFile !== null && existsSync(sessionFile) ? sessionFile : null,
			handlers,
			startupTimeoutMs: 120_000,
		});
		if (!resumed.ok) return record("resume", false, resumed.error);
		try {
			return record("resume", resumed.value.sessionId() === sessionId, `resumed sessionId=${resumed.value.sessionId()} expected=${sessionId}`);
		} finally {
			await resumed.value.dispose();
		}
	} finally {
		await first.dispose();
		Bun.spawnSync(["git", "-C", repo, "worktree", "remove", "--force", wtPath]);
	}
}

const ok = await main();
rmSync(dir, { recursive: true, force: true });
console.log(JSON.stringify({ ok, harness, steps }, null, 2));
process.exit(ok ? 0 : 1);
