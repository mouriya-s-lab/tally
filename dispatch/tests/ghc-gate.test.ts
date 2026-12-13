import { describe, expect, test } from "bun:test";
import { availableRoles, currentSeat, ghcProbes } from "../src/domain/engine.ts";
import type { GhcGateFacts, GhcProbe } from "../src/domain/model.ts";
import { ESCALATED } from "../src/domain/workflow.ts";
import { createGhcGate, ghcOutcome, ghcTreeOutcome } from "../src/ports/ghc-gate.ts";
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

	test("ghc ev check exit 2 with 无代码变更 passes while other exit 2 outputs stay unknown", () => {
		expect(ghcOutcome("evidence", envelope(2, { summary: "#621 是无代码变更 issue，不需要 PR 证据" }))).toEqual({ kind: "passing" });
		expect(ghcOutcome("evidence", { exitCode: 2, stdout: "", stderr: "error: issue 是无代码变更 issue\n" })).toEqual({ kind: "passing" });
		expect(ghcOutcome("evidence", { exitCode: 2, stdout: "无代码变更", stderr: "" })).toEqual({ kind: "passing" });
		expect(ghcOutcome("evidence", envelope(2, { summary: "gh auth failed" }))).toEqual({
			kind: "unknown",
			reason: "ghc evidence exited 2: gh auth failed",
		});
		expect(ghcOutcome("lint", envelope(2, { summary: "无代码变更" }))).toEqual({
			kind: "unknown",
			reason: "ghc lint exited 2: 无代码变更",
		});
	});

	test("ghcTreeOutcome preserves all tree errors including where=pr/review/checks/evidence", () => {
		expect(ghcTreeOutcome(envelope(0, { summary: "tree ready" }))).toEqual({ kind: "passing" });
		const treeDiagnostics: Diagnostic[] = [
			{ severity: "error", where: "pr", message: "先合并 oh-my-omp/omp-ask-ng 的 tree PR，根 repo 的 tree PR 关闭树根，最后合并" },
			{ severity: "error", where: "evidence", message: "总体验收 issue 缺少证据评论" },
			{ severity: "error", where: "checks", message: "ci 尚未通过" },
			{ severity: "error", where: "review", message: "缺少审核" },
		];
		expect(ghcTreeOutcome(envelope(1, { summary: "tree not ready", diagnostics: treeDiagnostics }))).toEqual({
			kind: "failing",
			diagnostics: treeDiagnostics.map((item) => ({ check: "mergeReady", where: item.where, message: item.message })),
		});
		expect(ghcTreeOutcome(envelope(2, { summary: "network failure" }))).toEqual({
			kind: "unknown",
			reason: "ghc mergeReady exited 2: network failure",
		});
		expect(ghcTreeOutcome({ exitCode: 1, stdout: "not json", stderr: "" })).toEqual({
			kind: "unknown",
			reason: "ghc mergeReady printed no JSON envelope: not json",
		});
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

	test("probeTreePrLint and probeTree invoke ghc lint and ghc merge-ready --tree and handle pass, fail, and unknown", async () => {
		const treePr = { repo: REPO, number: 55 };
		const rootIssue = { repo: REPO, number: 618 };
		const treeHead = "a".repeat(40);
		const runWith = async (output: CommandOutput) => {
			const calls: string[][] = [];
			const gate = createGhcGate({
				ghc: "/opt/ghc",
				exec: async (argv) => {
					calls.push([...argv]);
					return output;
				},
			});
			return { gate, calls };
		};

		const lintPass = await runWith(envelope(0, { summary: "tree lint ok" }));
		expect(await lintPass.gate.probeTreePrLint!(treePr, treeHead)).toEqual({
			pr: treePr,
			head: treeHead,
			result: { kind: "passing" },
		});
		expect(lintPass.calls).toEqual([["/opt/ghc", "lint", "RiriAgent/no-test-playground#55", "--json"]]);

		const lintFail = await runWith(
			envelope(1, {
				summary: "tree lint failed",
				diagnostics: [{ severity: "error", where: "pr", message: "Closes 列表不匹配" }],
			}),
		);
		expect(await lintFail.gate.probeTreePrLint!(treePr, treeHead)).toEqual({
			pr: treePr,
			head: treeHead,
			result: { kind: "failing", diagnostics: [{ check: "lint", where: "pr", message: "Closes 列表不匹配" }] },
		});

		const lintUnknown = await runWith(envelope(2, { summary: "gh unavailable" }));
		expect(await lintUnknown.gate.probeTreePrLint!(treePr, treeHead)).toEqual({
			pr: treePr,
			head: treeHead,
			result: { kind: "unknown", reason: "ghc lint exited 2: gh unavailable" },
		});

		const treePass = await runWith(envelope(0, { summary: "tree merge ready" }));
		expect(await treePass.gate.probeTree!(rootIssue)).toEqual({
			root: rootIssue,
			result: { kind: "passing" },
		});
		expect(treePass.calls).toEqual([["/opt/ghc", "merge-ready", "RiriAgent/no-test-playground#618", "--tree", "--json"]]);

		const treeFail = await runWith(
			envelope(1, {
				summary: "tree blocked",
				diagnostics: [
					{ severity: "error", where: "pr", message: "先合并 oh-my-omp/shared 的 tree PR，根 repo 的 tree PR 关闭树根，最后合并" },
					{ severity: "error", where: "evidence", message: "总体验收缺少证据" },
				],
			}),
		);
		expect(await treeFail.gate.probeTree!(rootIssue)).toEqual({
			root: rootIssue,
			result: {
				kind: "failing",
				diagnostics: [
					{
						check: "mergeReady",
						where: "pr",
						message: "先合并 oh-my-omp/shared 的 tree PR，根 repo 的 tree PR 关闭树根，最后合并",
					},
					{ check: "mergeReady", where: "evidence", message: "总体验收缺少证据" },
				],
			},
		});

		const treeUnknown = await runWith(envelope(2, { summary: "rate limited" }));
		expect(await treeUnknown.gate.probeTree!(rootIssue)).toEqual({
			root: rootIssue,
			result: { kind: "unknown", reason: "ghc mergeReady exited 2: rate limited" },
		});
	});
});
