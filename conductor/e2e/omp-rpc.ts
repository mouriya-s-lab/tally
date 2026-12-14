#!/usr/bin/env bun
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type OmpHarnessSpec, type OmpRpcSession, type OmpTurnOutcome, openOmpRpcSession } from "../src/ports/omp-rpc-host.ts";
import type { SeatToolHandlers } from "../src/ports/seat-tools.ts";

type Step = { readonly step: string; readonly ok: boolean; readonly detail: string };

const args = process.argv.slice(2);
const modelAt = args.indexOf("--model");
const model = modelAt === -1 ? undefined : args[modelAt + 1];
const turnTimeoutMs = 240_000;
const harness: OmpHarnessSpec = { kind: "omp", profile: "tally", ...(model !== undefined ? { model } : {}) };

const dir = mkdtempSync("/tmp/tally-omp-e2e-");
const sessionDir = join(dir, "sessions");
const submitted: string[] = [];
const refuse = async (): Promise<{ readonly ok: false; readonly error: string }> => ({ ok: false, error: "not part of this e2e" });
const handlers: SeatToolHandlers = {
	seat: async () => ({ ok: true, value: JSON.stringify({ role: "deliver", targetKey: "e2e#1" }) }),
	submit: async (input) => {
		submitted.push(input.summary);
		return { ok: true, value: JSON.stringify({ ok: true, accepted: "submit" }) };
	},
	verdict: refuse,
	recordEvidence: refuse,
	ask: refuse,
	escalate: refuse,
};

const steps: Step[] = [];
const record = (step: string, ok: boolean, detail: string): boolean => {
	steps.push({ step, ok, detail });
	return ok;
};

const open = async (resume: string | null): Promise<OmpRpcSession | null> => {
	const opened = await openOmpRpcSession({ harness, role: "deliver", cwd: dir, sessionDir, handlers, resume, startupTimeoutMs: 120_000 });
	if (!opened.ok) {
		record(resume === null ? "open" : "resume", false, opened.error);
		return null;
	}
	return opened.value;
};

const withDeadline = async (turn: Promise<OmpTurnOutcome>): Promise<OmpTurnOutcome | "timeout"> =>
	Promise.race([turn, Bun.sleep(turnTimeoutMs).then(() => "timeout" as const)]);

async function main(): Promise<boolean> {
	const first = await open(null);
	if (first === null) return false;
	try {
		const sessionId = first.sessionId();
		const sessionFile = first.sessionFile();
		if (!record("open", sessionId !== null && sessionFile !== null, `sessionId=${sessionId} sessionFile=${sessionFile}`)) return false;
		const turn = await withDeadline(first.prompt('Call the tally_submit tool exactly once with summary "e2e-ok". Do nothing else.'));
		const outcome = turn === "timeout" ? "timeout" : turn.kind === "failed" ? `failed: ${JSON.stringify(turn.failure)}` : turn.kind;
		if (!record("host tool turn", outcome === "completed" && submitted.includes("e2e-ok"), `outcome=${outcome} submitted=${JSON.stringify(submitted)}`)) {
			return false;
		}
		await first.dispose();
		const second = await open(sessionFile);
		if (second === null) return false;
		try {
			return record("resume", second.sessionId() === sessionId, `resumed sessionId=${second.sessionId()} expected=${sessionId}`);
		} finally {
			await second.dispose();
		}
	} finally {
		await first.dispose();
	}
}

const ok = await main();
rmSync(dir, { recursive: true, force: true });
console.log(JSON.stringify({ ok, harness, steps }, null, 2));
process.exit(ok ? 0 : 1);
