import { describe, expect, test } from "bun:test";
import { availableRoles, currentSeat, ghcProbes } from "../src/domain/engine.ts";
import type { GhcGateFacts, GhcProbe } from "../src/domain/model.ts";
import { ESCALATED } from "../src/domain/workflow.ts";
import { createGhcGate, ghcOutcome } from "../src/ports/ghc-gate.ts";
import type { CommandOutput } from "../src/ports/tern-omp-host.ts";
import { AT, convene, facts, HEAD, ISSUE, OPEN, PR, preset, submitAndPublish, TICKET, ticketOf } from "./preset-fixture.ts";
import { checkedReconcile as reconcile } from "./reconcile-check.ts";

const REPO = { owner: "RiriAgent", name: "no-test-playground" };
const PROBE: GhcProbe = { pr: { repo: REPO, number: 3 }, issue: { repo: REPO, number: 2 }, head: "6".repeat(40) };

type Diagnostic = { severity: "error" | "warning"; where: string; message: string };
function envelope(exitCode: number, input: { summary: string; reasons?: string[]; diagnostics?: Diagnostic[] }): CommandOutput {
	return {
		exitCode,
		stdout: JSON.stringify({
			ok: exitCode === 0,
			command: "ghc",
			status: exitCode === 0 ? "pass" : "fail",
			target: "RiriAgent/no-test-playground#3",
			summary: input.summary,
			reasons: input.reasons ?? [],
			warnings: [],
			nextSteps: [],
			data: input.diagnostics ? { diagnostics: input.diagnostics } : {},
		}),
		stderr: "",
	};
}

describe("ghc exit codes", () => {
	test("exit 0 passes, exit 1 fails with the reported error diagnostics, and exit 2 or a missing envelope is unknown", () => {
		expect(ghcOutcome("lint", envelope(0, { summary: "lint passed" }))).toEqual({ kind: "passing" });
		expect(
			ghcOutcome(
				"lint",
				envelope(1, {
					summary: "1 error",
					diagnostics: [
						{ severity: "error", where: "body", message: "实现说明缺少对应测试文件与用例名" },
						{ severity: "warning", where: "title", message: "标题过长" },
					],
				}),
			),
		).toEqual({ kind: "failing", diagnostics: [{ check: "lint", where: "body", message: "实现说明缺少对应测试文件与用例名" }] });
		expect(ghcOutcome("evidence", envelope(1, { summary: "0/2 outcomes complete", reasons: ["结果 1 缺少当前补丁的证据记录"] }))).toEqual({
			kind: "failing",
			diagnostics: [{ check: "evidence", where: "evidence", message: "结果 1 缺少当前补丁的证据记录" }],
		});
		expect(ghcOutcome("evidence", envelope(1, { summary: "evidence incomplete" }))).toEqual({
			kind: "failing",
			diagnostics: [{ check: "evidence", where: "evidence", message: "evidence incomplete" }],
		});
		expect(ghcOutcome("lint", envelope(2, { summary: "gh auth failed" }))).toEqual({
			kind: "unknown",
			reason: "ghc lint exited 2: gh auth failed",
		});
		expect(ghcOutcome("mergeReady", { exitCode: 1, stdout: "", stderr: "ghc: command not found\n" })).toEqual({
			kind: "unknown",
			reason: "ghc mergeReady printed no JSON envelope: ghc: command not found",
		});
	});

	test("merge-ready ignores what review, CI, mergeability and ev check judge, and fails closed on every other diagnostic", () => {
		const judgedElsewhere: Diagnostic[] = [
			{ severity: "error", where: "review", message: "PR 上没有任何 review Gate 结论（当前 patch 1234567）" },
			{ severity: "error", where: "checks", message: "test：pending（检查仍在运行，等待完成）" },
			{ severity: "error", where: "pr", message: "mergeable = UNKNOWN（GitHub 正在计算可合并性，稍后重试）" },
			{ severity: "error", where: "evidence", message: "证据不齐全" },
		];
		expect(ghcOutcome("mergeReady", envelope(1, { summary: "not ready", diagnostics: judgedElsewhere }))).toEqual({ kind: "passing" });
		const blocking: Diagnostic[] = [
			{ severity: "error", where: "identity", message: "正文没有恰好一个 Closes RiriAgent/no-test-playground#2" },
			{ severity: "error", where: "placement", message: "PR 目标分支不是 issue 声明的缓冲分支" },
			{ severity: "error", where: "scope", message: "unrecognized diagnostic" },
		];
		expect(ghcOutcome("mergeReady", envelope(1, { summary: "not ready", diagnostics: [...judgedElsewhere, ...blocking] }))).toEqual({
			kind: "failing",
			diagnostics: blocking.map((item) => ({ check: "mergeReady", where: item.where, message: item.message })),
		});
		expect(ghcOutcome("mergeReady", envelope(1, { summary: "not ready", reasons: ["no diagnostics, only a reason"] }))).toEqual({
			kind: "failing",
			diagnostics: [{ check: "mergeReady", where: "mergeReady", message: "no diagnostics, only a reason" }],
		});
		expect(
			ghcOutcome(
				"mergeReady",
				envelope(1, { summary: "not ready", diagnostics: [{ severity: "warning", where: "review", message: "stale" }] }),
			),
		).toEqual({ kind: "failing", diagnostics: [{ check: "mergeReady", where: "mergeReady", message: "not ready" }] });
	});
});

describe("ghc-pr gate routing", () => {
	test("a failing ghc gate sends the PR back to the Owner's own session with its diagnostics before any reviewer seat opens", async () => {
		const agenda = submitAndPublish(convene(await preset("ghc-pr")), "owner");
		expect(ticketOf(agenda).state).toBe("GhcChecks");
		expect(ticketOf(agenda).gates).toEqual({});
		expect(availableRoles(agenda, ticketOf(agenda))).toEqual([]);
		expect(ghcProbes(agenda, OPEN)).toEqual([{ pr: PR, issue: ISSUE, head: HEAD }]);

		const failing: GhcGateFacts["result"] = {
			kind: "failing",
			diagnostics: [{ check: "lint", where: "body", message: "实现说明缺少对应测试文件与用例名" }],
		};
		reconcile(agenda, facts({ pr: { kind: "open" }, ghc: failing }), AT + 10);
		const coding = ticketOf(agenda);
		expect(coding.state).toBe("Coding");
		expect(coding.sessions.owner).toBe("/tmp/dispatch/owner.json");
		expect(coding.gates).toEqual({});
		expect(coding.notes.filter((note) => note.kind === "ghc").map((note) => JSON.parse(note.text))).toEqual([failing]);
		expect(ghcProbes(agenda, OPEN)).toEqual([]);
	});

	test("ghc, CI and mergeability must all pass before blank review and accept seats open on the exact head, and an unverifiable gate escalates", async () => {
		const workflow = await preset("ghc-pr");
		const pending = submitAndPublish(convene(workflow), "owner");
		reconcile(pending, OPEN, AT + 10);
		expect(ticketOf(pending).state).toBe("GhcChecks");

		const agenda = submitAndPublish(convene(workflow), "owner");
		reconcile(agenda, facts({ pr: { kind: "open" }, ghc: { kind: "passing" } }), AT + 10);
		const reviewing = ticketOf(agenda);
		expect(reviewing.state).toBe("Reviewing");
		expect(reviewing.gates.Reviewing?.stamp).toMatchObject({ kind: "pullRequest", pr: PR, head: HEAD });
		expect(availableRoles(agenda, reviewing)).toEqual(["review", "accept"]);
		expect(currentSeat(agenda, TICKET, "review")).toMatchObject({ kind: "judge", subject: "pullRequest", profile: { kind: "minimal" } });
		expect(ghcProbes(agenda, OPEN)).toEqual([]);

		const unknown = submitAndPublish(convene(workflow), "owner");
		reconcile(unknown, facts({ pr: { kind: "open" }, ghc: { kind: "unknown", reason: "ghc lint exited 2: rate limited" } }), AT + 10);
		expect(ticketOf(unknown).state).toBe(ESCALATED);
		expect(ticketOf(unknown).notes.at(-1)).toMatchObject({
			kind: "ghc",
			text: "The ghc gate cannot be verified: ghc lint exited 2: rate limited",
		});
	});
});

describe("ghc gate probe", () => {
	test("runs lint, ev check and merge-ready for the PR head, and a failure outranks an unknown, which outranks a pass", async () => {
		const runs = async (outputs: Readonly<Record<string, CommandOutput>>) => {
			const calls: string[][] = [];
			const gate = createGhcGate({
				ghc: "/opt/ghc",
				exec: async (argv) => {
					calls.push([...argv]);
					return outputs[argv[1] ?? ""] ?? envelope(0, { summary: "pass" });
				},
			});
			return { gate: await gate.probe(PROBE), calls };
		};
		const passing = await runs({});
		expect(passing.calls).toEqual([
			["/opt/ghc", "lint", "RiriAgent/no-test-playground#3", "--json"],
			["/opt/ghc", "ev", "check", "RiriAgent/no-test-playground#3", "--json"],
			[
				"/opt/ghc",
				"merge-ready",
				"RiriAgent/no-test-playground#3",
				"--issue",
				"RiriAgent/no-test-playground#2",
				"--head",
				PROBE.head,
				"--json",
			],
		]);
		expect(passing.gate).toEqual({ pr: PROBE.pr, head: PROBE.head, result: { kind: "passing" } });
		const unknown = await runs({ lint: envelope(2, { summary: "rate limited" }) });
		expect(unknown.gate.result).toEqual({ kind: "unknown", reason: "ghc lint exited 2: rate limited" });
		const failing = await runs({
			lint: envelope(2, { summary: "rate limited" }),
			ev: envelope(1, { summary: "incomplete", reasons: ["结果 2 没有证据"] }),
		});
		expect(failing.gate.result).toEqual({
			kind: "failing",
			diagnostics: [{ check: "evidence", where: "evidence", message: "结果 2 没有证据" }],
		});
	});
});
