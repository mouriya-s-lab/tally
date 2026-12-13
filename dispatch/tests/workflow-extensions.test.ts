import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { YAML } from "bun";
import type { Caller, IssueRef, PortError, Result, Role } from "../src/domain/model.ts";
import { createCommandPort } from "../src/ports/command.ts";
import type { HostPort, SeatHandle, SeatLaunch } from "../src/ports/contracts.ts";
import { createGitHubPort } from "../src/ports/github.ts";
import { createAgendaFiles } from "../src/ports/state.ts";
import { loadWorkflow } from "../src/ports/workflow.ts";
import { DispatchController, type RuntimeError } from "../src/runtime/controller.ts";
import { ProcessTable } from "./process-fixture.ts";
import { git, readState, remotePath, seedGitHub } from "./sim/github-sim.ts";

async function withBinPath<T>(binDir: string, work: () => Promise<T>): Promise<T> {
	const previous = process.env.PATH ?? "";
	process.env.PATH = `${binDir}:${previous}`;
	try {
		return await work();
	} finally {
		process.env.PATH = previous;
	}
}

async function writeScript(path: string, body: string): Promise<string> {
	await writeFile(path, body, "utf8");
	await chmod(path, 0o755);
	return path;
}

function pushBranchCommit(
	simDir: string,
	workRoot: string,
	repo: string,
	branch: string,
	files: Record<string, string>,
	base = "main",
): string {
	const cloneDir = join(
		workRoot,
		`clone-${repo.replaceAll("/", "-")}-${branch.replaceAll("/", "-")}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
	);
	git(workRoot, ["clone", "--quiet", remotePath(simDir, repo), cloneDir]);
	const hasRemoteBranch = git(cloneDir, ["rev-parse", "--verify", "--quiet", `origin/${branch}`], true).code === 0;
	if (hasRemoteBranch) git(cloneDir, ["checkout", "--quiet", "-B", branch, `origin/${branch}`]);
	else git(cloneDir, ["checkout", "--quiet", "-B", branch, `origin/${base}`]);
	for (const [name, content] of Object.entries(files)) {
		Bun.write(join(cloneDir, name), content);
	}
	git(cloneDir, ["add", "-A"]);
	git(cloneDir, ["commit", "--quiet", "-m", `update ${branch}`]);
	git(cloneDir, ["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`]);
	return git(cloneDir, ["rev-parse", "HEAD"]).stdout;
}

function createRecordingHost(root: string): { host: HostPort; launches: SeatLaunch[]; clearSeat: (ticketId: string, role: Role) => void } {
	const launches: SeatLaunch[] = [];
	const seatedMap = new Map<string, number>();
	let counter = 0;
	const key = (ticketId: string, role: Role) => `${ticketId}:${role}`;
	const host: HostPort = {
		bind: () => ({ ok: false, error: { kind: "unavailable", message: "unused" } }),
		agents: async () => ({ ok: true, value: null }),
		launch: async (input: SeatLaunch): Promise<Result<SeatHandle, PortError>> => {
			launches.push(input);
			seatedMap.set(key(input.ticketId, input.role), input.revision);
			counter++;
			return {
				ok: true,
				value: {
					agentId: `${input.role}-agent`,
					sessionId: `${input.role}-session-${counter}`,
					sessionFile: join(root, `${input.ticketId}-${input.role}-${counter}.jsonl`),
					jobId: `job-${counter}`,
				},
			};
		},
		active: (ticketId: string, role: Role) => seatedMap.has(key(ticketId, role)),
		seated: (ticketId: string, role: Role, revision: number) => seatedMap.get(key(ticketId, role)) === revision,
		finish: async () => ({ ok: true, value: null }),
		dispose: async () => {},
	};
	return {
		host,
		launches,
		clearSeat: (ticketId: string, role: Role) => {
			seatedMap.delete(key(ticketId, role));
		},
	};
}

async function drainController(controller: DispatchController, maxSteps = 25): Promise<void> {
	for (let step = 0; step < maxSteps; step++) {
		await controller.run();
		const state = controller.snapshot();
		if (!state) return;
		const active = state.effects.some((item) => item.state.kind === "ready" || item.state.kind === "executing");
		if (!active) return;
	}
}

describe("workflow extension runtime tests", () => {
	test("createCommandPort executes scripts safely with env, timeout, ENOENT, and ephemeral commit worktree cleanup", async () => {
		const root = await mkdtemp(join(tmpdir(), "dispatch-cmd-port-"));
		const simDir = join(root, "github");
		const dataDir = join(root, "data");
		const workRoot = join(root, "work");
		await mkdir(workRoot, { recursive: true });
		try {
			const binDir = seedGitHub(simDir, {
				viewer: "sim",
				repos: {
					"acme/widget": {
						files: { "marker.txt": "base-marker\n" },
						issues: [{ number: 1, title: "Widget 1", body: "Ship widget 1." }],
					},
				},
			});

			const inspectScript = await writeScript(
				join(root, "inspect.ts"),
				[
					`#!${process.execPath}`,
					"process.stdout.write(JSON.stringify({",
					"\tcwd: process.cwd(),",
					"\targv: process.argv.slice(2),",
					"\tagendaId: process.env.OMP_DISPATCH_AGENDA_ID ?? null,",
					"\tcontextJson: process.env.OMP_DISPATCH_CONTEXT_JSON ?? null,",
					"}));",
					'process.stderr.write("diag-stderr\\n");',
					"process.exit(0);",
				].join("\n"),
			);

			const slowScript = await writeScript(join(root, "slow.sh"), ["#!/bin/sh", "sleep 10", 'echo "never-reached"'].join("\n"));

			const readCommitScript = await writeScript(
				join(root, "read-commit.ts"),
				[
					`#!${process.execPath}`,
					'import { readFileSync } from "node:fs";',
					'import { execFileSync } from "node:child_process";',
					'const marker = readFileSync("marker.txt", "utf8").trim();',
					'const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();',
					"process.stdout.write(JSON.stringify({ cwd: process.cwd(), marker, head }));",
				].join("\n"),
			);

			const port = createCommandPort({ cwd: root, dataDir });
			const injectionArg = "hello world; echo injected && $(touch pwned)";
			const contextJson = JSON.stringify({ agendaId: "agenda-123", kind: "ticket", state: "LintGate" });

			const coordResult = await port.run({
				agendaId: "agenda-123",
				argv: [inspectScript, "--flag", injectionArg, "$HOME"],
				workspace: { kind: "coordinator" },
				timeoutSeconds: 10,
				env: {
					OMP_DISPATCH_AGENDA_ID: "agenda-123",
					OMP_DISPATCH_CONTEXT_JSON: contextJson,
				},
			});
			expect(coordResult.ok).toBe(true);
			if (!coordResult.ok) return;
			expect(coordResult.value.exitCode).toBe(0);
			expect(coordResult.value.stderr.trim()).toBe("diag-stderr");
			const parsedOut = JSON.parse(coordResult.value.stdout) as {
				cwd: string;
				argv: string[];
				agendaId: string | null;
				contextJson: string | null;
			};
			expect(parsedOut.argv).toEqual(["--flag", injectionArg, "$HOME"]);
			expect(parsedOut.agendaId).toBe("agenda-123");
			expect(parsedOut.contextJson).toBe(contextJson);
			expect((await readdir(root)).includes("pwned")).toBe(false);

			const timeoutStartedAt = Date.now();
			const timedOut = await port.run({
				agendaId: "agenda-123",
				argv: [slowScript],
				workspace: { kind: "coordinator" },
				timeoutSeconds: 1,
				env: {},
			});
			const timeoutElapsedMs = Date.now() - timeoutStartedAt;
			expect(timeoutElapsedMs).toBeLessThan(3500);
			expect(timedOut.ok).toBe(false);
			if (!timedOut.ok) {
				expect(timedOut.error.kind).toBe("unavailable");
				expect(timedOut.error.message).toContain("timed out");
			}

			const missing = await port.run({
				agendaId: "agenda-123",
				argv: [join(root, "does-not-exist-binary")],
				workspace: { kind: "coordinator" },
				timeoutSeconds: 5,
				env: {},
			});
			expect(missing.ok).toBe(false);
			if (!missing.ok) expect(missing.error.kind).toBe("unavailable");

			const commitSha = pushBranchCommit(simDir, workRoot, "acme/widget", "feature/1", {
				"marker.txt": "commit-specific-payload\n",
			});

			await withBinPath(binDir, async () => {
				const commitResult = await port.run({
					agendaId: "agenda-commit",
					argv: [readCommitScript],
					workspace: { kind: "commit", repo: { owner: "acme", name: "widget" }, sha: commitSha, pull: null },
					timeoutSeconds: 15,
					env: {},
				});
				expect(commitResult.ok).toBe(true);
				if (!commitResult.ok) return;
				expect(commitResult.value.exitCode).toBe(0);
				const payload = JSON.parse(commitResult.value.stdout) as { cwd: string; marker: string; head: string };
				expect(payload.head).toBe(commitSha);
				expect(payload.marker).toBe("commit-specific-payload");
			});

			const worktreesDir = join(dataDir, "worktrees", "agenda-commit");
			const remaining = await readdir(worktreesDir).catch(() => []);
			expect(remaining).toEqual([]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("end-to-end custom workflow.yml adapts an external contract CLI across check failure, rework, merge command, and parent closure", async () => {
		const root = await mkdtemp(join(tmpdir(), "dispatch-ext-e2e-"));
		const simDir = join(root, "github");
		const dataDir = join(root, "data");
		const workRoot = join(root, "work");
		const logPath = join(root, "ext-cli-log.jsonl");
		await mkdir(workRoot, { recursive: true });
		await mkdir(dataDir, { recursive: true });
		try {
			const binDir = seedGitHub(simDir, {
				viewer: "sim",
				repos: {
					"acme/app": {
						files: { "contract.txt": "clean-base\n" },
						issues: [
							{ number: 10, title: "Parent Epic", body: "Parent contract.", children: [11] },
							{ number: 11, title: "Child Task", body: "Deliver clean contract file." },
						],
					},
				},
			});

			const extGateCli = await writeScript(
				join(root, "ext-gate-cli.ts"),
				[
					`#!${process.execPath}`,
					'import { appendFileSync, readFileSync } from "node:fs";',
					'import { execFileSync } from "node:child_process";',
					"const args = process.argv.slice(2);",
					"const sub = args[0];",
					"const context = process.env.OMP_DISPATCH_CONTEXT_JSON ? JSON.parse(process.env.OMP_DISPATCH_CONTEXT_JSON) : null;",
					`appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ sub, args, agendaId: process.env.OMP_DISPATCH_AGENDA_ID ?? null, context }) + "\\n");`,
					'if (sub === "lint") {',
					'	const content = readFileSync("contract.txt", "utf8");',
					'	if (content.includes("FAIL_LINT")) {',
					'		process.stderr.write("lint violation: FAIL_LINT marker present\\n");',
					"		process.exit(1);",
					"	}",
					'	process.stdout.write("lint clean\\n");',
					"	process.exit(0);",
					"}",
					'if (sub === "merge-ready") {',
					'	process.stdout.write("ready " + args[1] + " " + args[2] + "\\n");',
					"	process.exit(0);",
					"}",
					'if (sub === "land") {',
					'	const [repo, num] = args[1].split("#");',
					'	execFileSync("gh", ["pr", "merge", num, "--repo", repo], { stdio: "inherit" });',
					'	process.stdout.write("landed " + args[1] + "\\n");',
					"	process.exit(0);",
					"}",
					'if (sub === "parent-check") {',
					"	if (!context?.parent || !Array.isArray(context?.closure?.stamp?.children) || context.closure.stamp.children.length !== 1) {",
					'		process.stderr.write("missing parent/children in OMP_DISPATCH_CONTEXT_JSON\\n");',
					"		process.exit(1);",
					"	}",
					'	process.stdout.write("parent check ok\\n");',
					"	process.exit(0);",
					"}",
					'if (sub === "parent-land") {',
					'	if (!context?.parent || context.purpose !== "command") {',
					'		process.stderr.write("missing parent command context\\n");',
					"		process.exit(1);",
					"	}",
					'	process.stdout.write("parent landed\\n");',
					"	process.exit(0);",
					"}",
					'process.stderr.write("unknown subcommand: " + sub + "\\n");',
					"process.exit(2);",
				].join("\n"),
			);

			const workflowPath = join(root, "workflow.yml");
			await writeFile(
				workflowPath,
				YAML.stringify({
					ticket: {
						initial: "Coding",
						adopted: { pullRequest: "LintGate", mergeCommit: "Verifying" },
						states: {
							Coding: {
								kind: "work",
								role: "owner",
								agent: "dispatch-owner",
								brief: "Implement issue.",
								on: { submitted: "Publishing", escalated: "escalate" },
							},
							Publishing: {
								kind: "action",
								action: "publishPr",
								on: { done: "LintGate" },
							},
							LintGate: {
								kind: "check",
								subject: "pullRequest",
								workspace: "commit",
								timeoutSeconds: 30,
								command: [extGateCli, "lint", "{{pr.ref}}"],
								observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "LintGate" },
								on: { passed: "Reviewing", failed: "Coding", error: "escalate" },
							},
							Reviewing: {
								kind: "judge",
								subject: "pullRequest",
								judges: [{ role: "review", agent: "dispatch-reviewer", brief: "Review PR." }],
								observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "LintGate" },
								on: { passed: "ReadyGate", rejected: "Coding", escalated: "escalate" },
							},
							ReadyGate: {
								kind: "check",
								subject: "pullRequest",
								workspace: "coordinator",
								timeoutSeconds: 30,
								command: [extGateCli, "merge-ready", "{{pr.ref}}", "{{issue.ref}}"],
								observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "LintGate" },
								on: { passed: "Merging", failed: "Coding", error: "escalate" },
							},
							Merging: {
								kind: "action",
								action: "command",
								confirm: "merged",
								subject: "pullRequest",
								workspace: "coordinator",
								timeoutSeconds: 30,
								requires: ["Reviewing", "ReadyGate"],
								command: [extGateCli, "land", "{{pr.ref}}"],
								observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "LintGate" },
								on: { done: "Verifying" },
							},
							Verifying: {
								kind: "judge",
								subject: "mergeCommit",
								judges: [{ role: "postMerge", agent: "dispatch-verifier", brief: "Verify merge." }],
								on: { passed: "Closing", rejected: "escalate", escalated: "escalate" },
							},
							Closing: {
								kind: "action",
								action: "closeIssue",
								requires: ["Verifying"],
								on: { done: "Done" },
							},
							Done: { kind: "final" },
						},
					},
					parent: {
						initial: "Reviewing",
						states: {
							Reviewing: {
								kind: "judge",
								judges: [{ role: "parentReview", agent: "dispatch-reviewer", brief: "Review parent." }],
								on: { passed: "ParentCheck", rejected: "escalate", escalated: "escalate" },
							},
							ParentCheck: {
								kind: "check",
								workspace: "coordinator",
								timeoutSeconds: 30,
								command: [extGateCli, "parent-check", "{{parent.ref}}"],
								on: { passed: "ParentLand", failed: "escalate", error: "escalate" },
							},
							ParentLand: {
								kind: "action",
								action: "command",
								confirm: "exitZero",
								workspace: "coordinator",
								timeoutSeconds: 30,
								requires: ["Reviewing", "ParentCheck"],
								command: [extGateCli, "parent-land", "{{parent.ref}}"],
								on: { done: "Closing" },
							},
							Closing: {
								kind: "action",
								action: "closeParent",
								requires: ["Reviewing", "ParentCheck"],
								on: { done: "Done" },
							},
							Done: { kind: "final" },
						},
					},
				}),
				"utf8",
			);

			const loaded = await loadWorkflow({ kind: "configured", path: workflowPath });
			expect(loaded.ok).toBe(true);
			if (!loaded.ok) return;

			const repo = { owner: "acme", name: "app" };
			const parentRef: IssueRef = { repo, number: 10 };
			const childRef: IssueRef = { repo, number: 11 };
			const files = createAgendaFiles(dataDir);
			const processes = new ProcessTable();
			const { host, launches, clearSeat } = createRecordingHost(root);
			const errors: RuntimeError[] = [];

			await withBinPath(binDir, async () => {
				const github = createGitHubPort({ actor: "sim", meerkat: null });
				const controller = new DispatchController({
					issue: parentRef,
					files,
					github,
					host,
					process: processes.spawn(201, "Sun Dec 13 08:00:00 2026"),
					cwd: root,
					dataDir,
					workflow: () => loadWorkflow({ kind: "configured", path: workflowPath }),
					intervalSeconds: 3600,
					meerkat: null,
					onChange: () => {},
					onError: (error) => errors.push(error),
				});
				const main: Caller = { kind: "main", agentId: "Main", sessionId: "main-1", sessionFile: null };
				controller.setMain(main);

				try {
					const convened = await controller.execute(main, {
						op: "convene",
						parent: parentRef,
						tickets: [{ id: "T1", issue: childRef, target: { repo, base: "main" }, dependsOn: [], adoptPr: null }],
					});
					expect(convened.ok).toBe(true);
					const launched = await controller.execute(main, { op: "launch", ticketId: "T1" });
					expect(launched.ok).toBe(true);

					const badHead = pushBranchCommit(simDir, workRoot, "acme/app", "feature/11", {
						"contract.txt": "FAIL_LINT\n",
					});
					const rev1 = controller.snapshot()!.tickets[0]!.revision;
					const ownerCaller = (rev: number): Caller => ({
						kind: "seat",
						agentId: "owner-agent",
						sessionId: "owner-1",
						sessionFile: join(root, "T1-owner-1.jsonl"),
						ticketId: "T1",
						revision: rev,
						role: "owner",
					});

					const sub1 = await controller.execute(ownerCaller(rev1), {
						op: "submit",
						ticketId: "T1",
						revision: rev1,
						branch: "feature/11",
						head: badHead,
						title: "Deliver #11",
						body: "Closes acme/app#11",
					});
					expect(sub1.ok).toBe(true);
					clearSeat("T1", "owner");
					await drainController(controller);

					const afterLintFail = controller.snapshot()!.tickets[0]!;
					expect(afterLintFail.state).toBe("Coding");
					expect(
						afterLintFail.notes.some(
							(item) => item.kind === "finding" && item.text.includes("LintGate failed (exit 1)") && item.text.includes("FAIL_LINT"),
						),
					).toBe(true);
					expect(launches.filter((item) => item.role === "review")).toEqual([]);

					const cleanHead = pushBranchCommit(simDir, workRoot, "acme/app", "feature/11", {
						"contract.txt": "clean-delivery\n",
					});
					const rev2 = afterLintFail.revision;
					const sub2 = await controller.execute(ownerCaller(rev2), {
						op: "submit",
						ticketId: "T1",
						revision: rev2,
						branch: "feature/11",
						head: cleanHead,
						title: "Deliver #11",
						body: "Closes acme/app#11",
					});
					expect(sub2.ok).toBe(true);
					clearSeat("T1", "owner");
					await drainController(controller);

					const atReview = controller.snapshot()!.tickets[0]!;
					expect(atReview.state).toBe("Reviewing");
					expect(atReview.checkGates.LintGate?.status).toBe("passed");
					expect(launches.filter((item) => item.role === "review").length).toBe(1);

					const reviewVerdict = await controller.execute(
						{
							kind: "seat",
							agentId: "review-agent",
							sessionId: "review-1",
							sessionFile: join(root, "T1-review.jsonl"),
							ticketId: "T1",
							revision: atReview.revision,
							role: "review",
						},
						{ op: "verdict", ticketId: "T1", revision: atReview.revision, role: "review", ok: true, note: "Looks clean." },
					);
					expect(reviewVerdict.ok).toBe(true);
					clearSeat("T1", "review");
					await drainController(controller);

					const atVerify = controller.snapshot()!.tickets[0]!;
					expect(atVerify.state).toBe("Verifying");
					expect(atVerify.checkGates.ReadyGate?.status).toBe("passed");
					expect(atVerify.terminal?.kind).toBe("merged");

					const postMergeVerdict = await controller.execute(
						{
							kind: "seat",
							agentId: "postMerge-agent",
							sessionId: "postMerge-1",
							sessionFile: join(root, "T1-postMerge.jsonl"),
							ticketId: "T1",
							revision: atVerify.revision,
							role: "postMerge",
						},
						{ op: "verdict", ticketId: "T1", revision: atVerify.revision, role: "postMerge", ok: true, note: "Verified on main." },
					);
					expect(postMergeVerdict.ok).toBe(true);
					clearSeat("T1", "postMerge");
					await drainController(controller);

					expect(controller.snapshot()!.tickets[0]!.state).toBe("Done");
					const closure = controller.snapshot()!.closure;
					expect(closure?.state).toBe("Reviewing");

					const parentReview = await controller.execute(
						{
							kind: "seat",
							agentId: "parentReview-agent",
							sessionId: "parentReview-1",
							sessionFile: join(root, "parent-review.jsonl"),
							ticketId: closure!.id,
							revision: closure!.revision,
							role: "parentReview",
						},
						{ op: "verdict", ticketId: closure!.id, revision: closure!.revision, role: "parentReview", ok: true, note: "Parent ok." },
					);
					expect(parentReview.ok).toBe(true);
					clearSeat(closure!.id, "parentReview");
					await drainController(controller);

					expect(controller.snapshot()!.closure?.state).toBe("Done");
					expect(controller.snapshot()!.closure?.checkGates.ParentCheck?.status).toBe("passed");
					expect(errors).toEqual([]);

					const simState = readState(simDir);
					expect(simState.issues.find((item) => item.number === 11)?.state).toBe("CLOSED");
					expect(simState.issues.find((item) => item.number === 10)?.state).toBe("CLOSED");

					const calls = (await readFile(logPath, "utf8"))
						.trim()
						.split("\n")
						.map((line) => JSON.parse(line) as { sub: string; context: Record<string, unknown> });
					expect(calls.map((item) => item.sub)).toEqual(["lint", "lint", "merge-ready", "land", "parent-check", "parent-land"]);
					const parentCheckCall = calls.find((item) => item.sub === "parent-check")!;
					expect(parentCheckCall.context).toMatchObject({
						kind: "parent",
						purpose: "check",
						parent: { ref: "acme/app#10", owner: "acme", repo: "app", number: 10 },
					});
					expect(((parentCheckCall.context.closure as Record<string, unknown>).stamp as Record<string, unknown>).children).toHaveLength(1);
					const parentLandCall = calls.find((item) => item.sub === "parent-land")!;
					expect(parentLandCall.context).toMatchObject({
						kind: "parent",
						purpose: "command",
						parent: { ref: "acme/app#10", owner: "acme", repo: "app", number: 10 },
					});
				} finally {
					await controller.shutdown();
				}
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("DispatchController handles exitZero success/failure and crash recovery (runCommand uncertain, runCheck replayed)", async () => {
		const root = await mkdtemp(join(tmpdir(), "dispatch-ext-crash-"));
		const simDir = join(root, "github");
		const dataDir = join(root, "data");
		const workRoot = join(root, "work");
		await mkdir(workRoot, { recursive: true });
		await mkdir(dataDir, { recursive: true });
		try {
			const binDir = seedGitHub(simDir, {
				viewer: "sim",
				repos: {
					"acme/ops": {
						files: { "README.md": "# ops\n" },
						issues: [
							{ number: 1, title: "ExitZero pass/fail", body: "Test exitZero." },
							{ number: 2, title: "Crash runCommand", body: "Test runCommand crash." },
							{ number: 3, title: "Crash runCheck", body: "Test runCheck crash." },
						],
					},
				},
			});

			const modeFile = join(root, "mode.txt");
			const runCountFile = join(root, "cmd-runs.txt");
			const checkCountFile = join(root, "check-runs.txt");
			await writeFile(modeFile, "pass", "utf8");
			await writeFile(runCountFile, "", "utf8");
			await writeFile(checkCountFile, "", "utf8");

			const hookCli = await writeScript(
				join(root, "hook-cli.ts"),
				[
					`#!${process.execPath}`,
					'import { appendFileSync, readFileSync } from "node:fs";',
					"const kind = process.argv[2];",
					'if (kind === "cmd") {',
					`	appendFileSync(${JSON.stringify(runCountFile)}, "1\\n");`,
					`	const mode = readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();`,
					'	if (mode === "fail") {',
					'		process.stderr.write("hook exploded\\n");',
					"		process.exit(7);",
					"	}",
					'	process.stdout.write("hook ok\\n");',
					"	process.exit(0);",
					"}",
					'if (kind === "check") {',
					`	appendFileSync(${JSON.stringify(checkCountFile)}, "1\\n");`,
					'	process.stdout.write("check replayed ok\\n");',
					"	process.exit(0);",
					"}",
					"process.exit(2);",
				].join("\n"),
			);

			const workflowPath = join(root, "crash-workflow.yml");
			await writeFile(
				workflowPath,
				YAML.stringify({
					ticket: {
						initial: "Coding",
						adopted: { pullRequest: "PrCheck", mergeCommit: "Done" },
						states: {
							Coding: {
								kind: "work",
								role: "owner",
								agent: "dispatch-owner",
								brief: "Work.",
								on: { submitted: "RunHook", escalated: "escalate" },
							},
							RunHook: {
								kind: "action",
								action: "command",
								confirm: "exitZero",
								subject: "ticket",
								workspace: "coordinator",
								timeoutSeconds: 15,
								command: [hookCli, "cmd", "{{ticket.id}}"],
								on: { done: "Publishing" },
							},
							Publishing: {
								kind: "action",
								action: "publishPr",
								on: { done: "PrCheck" },
							},
							PrCheck: {
								kind: "check",
								subject: "pullRequest",
								workspace: "coordinator",
								timeoutSeconds: 15,
								command: [hookCli, "check", "{{pr.ref}}"],
								observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "PrCheck" },
								on: { passed: "Merging", failed: "Coding", error: "escalate" },
							},
							Merging: {
								kind: "action",
								action: "merge",
								requires: ["PrCheck"],
								observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "PrCheck" },
								on: { done: "Closing" },
							},
							Closing: {
								kind: "action",
								action: "closeIssue",
								requires: [],
								on: { done: "Done" },
							},
							Done: { kind: "final" },
						},
					},
					parent: {
						initial: "Done",
						states: { Done: { kind: "final" } },
					},
				}),
				"utf8",
			);

			const repo = { owner: "acme", name: "ops" };
			const processes = new ProcessTable();
			const main: Caller = { kind: "main", agentId: "Main", sessionId: "main-crash", sessionFile: null };

			await withBinPath(binDir, async () => {
				const github = createGitHubPort({ actor: "sim", meerkat: null });

				const branch1 = pushBranchCommit(simDir, workRoot, "acme/ops", "feature/1", { "README.md": "v1\n" });
				const dir1 = join(dataDir, "case-1");
				const files1 = createAgendaFiles(dir1);
				const host1 = createRecordingHost(root);
				const ctrl1 = new DispatchController({
					issue: { repo, number: 1 },
					files: files1,
					github,
					host: host1.host,
					process: processes.spawn(301, "Sun Dec 13 08:10:00 2026"),
					cwd: root,
					dataDir: dir1,
					workflow: () => loadWorkflow({ kind: "configured", path: workflowPath }),
					intervalSeconds: 3600,
					meerkat: null,
					onChange: () => {},
					onError: () => {},
				});
				ctrl1.setMain(main);
				try {
					expect(
						(
							await ctrl1.execute(main, {
								op: "convene",
								parent: null,
								tickets: [{ id: "T1", issue: { repo, number: 1 }, target: { repo, base: "main" }, dependsOn: [], adoptPr: null }],
							})
						).ok,
					).toBe(true);
					await writeFile(modeFile, "fail", "utf8");
					expect(
						(
							await ctrl1.execute(
								{
									kind: "seat",
									agentId: "owner-agent",
									sessionId: "owner-1",
									sessionFile: join(root, "o1.jsonl"),
									ticketId: "T1",
									revision: 1,
									role: "owner",
								},
								{
									op: "submit",
									ticketId: "T1",
									revision: 1,
									branch: "feature/1",
									head: branch1,
									title: "Ticket 1",
									body: "Closes acme/ops#1",
								},
							)
						).ok,
					).toBe(true);
					await drainController(ctrl1);

					const failedTicket = ctrl1.snapshot()!.tickets[0]!;
					expect(failedTicket.state).toBe("Escalated");
					expect(failedTicket.notes.at(-1)?.text).toContain("Command exited with code 7");
					expect(failedTicket.notes.at(-1)?.text).toContain("hook exploded");

					await writeFile(modeFile, "pass", "utf8");
					const failedEffect = ctrl1.snapshot()!.effects.find((item) => item.action.kind === "runCommand")!;
					const resolved = await ctrl1.execute(main, {
						op: "resolve",
						ticketId: "T1",
						revision: failedTicket.revision,
						kind: "operational",
						ruling: "Retry command after fixing hook",
						to: "RunHook",
						effects: [{ effectId: failedEffect.id, disposition: "cancel" }],
					});
					expect(resolved.ok).toBe(true);
					await drainController(ctrl1);
					expect(ctrl1.snapshot()!.tickets[0]!.state).toBe("Done");
					const passedCmd = ctrl1.snapshot()!.effects.find((item) => item.action.kind === "runCommand" && item.state.kind === "confirmed");
					expect(passedCmd?.state).toEqual({
						kind: "confirmed",
						result: { kind: "command", exitCode: 0, output: "hook ok" },
					});
				} finally {
					await ctrl1.shutdown();
				}

				const branch2 = pushBranchCommit(simDir, workRoot, "acme/ops", "feature/2", { "README.md": "v2\n" });
				const dir2 = join(dataDir, "case-2");
				const files2 = createAgendaFiles(dir2);
				const host2 = createRecordingHost(root);
				const proc2a = processes.spawn(302, "Sun Dec 13 08:20:00 2026");
				const ctrl2a = new DispatchController({
					issue: { repo, number: 2 },
					files: files2,
					github,
					host: host2.host,
					process: proc2a,
					cwd: root,
					dataDir: dir2,
					workflow: () => loadWorkflow({ kind: "configured", path: workflowPath }),
					intervalSeconds: 3600,
					meerkat: null,
					onChange: () => {},
					onError: () => {},
				});
				ctrl2a.setMain(main);
				let agendaId2: string;
				try {
					expect(
						(
							await ctrl2a.execute(main, {
								op: "convene",
								parent: null,
								tickets: [{ id: "T2", issue: { repo, number: 2 }, target: { repo, base: "main" }, dependsOn: [], adoptPr: null }],
							})
						).ok,
					).toBe(true);
					agendaId2 = ctrl2a.snapshot()!.id;
					expect(
						(
							await ctrl2a.execute(
								{
									kind: "seat",
									agentId: "owner-agent",
									sessionId: "owner-2",
									sessionFile: join(root, "o2.jsonl"),
									ticketId: "T2",
									revision: 1,
									role: "owner",
								},
								{
									op: "submit",
									ticketId: "T2",
									revision: 1,
									branch: "feature/2",
									head: branch2,
									title: "Ticket 2",
									body: "Closes acme/ops#2",
								},
							)
						).ok,
					).toBe(true);
				} finally {
					await ctrl2a.shutdown();
				}
				const loaded2 = await files2.load(agendaId2!);
				expect(loaded2.ok).toBe(true);
				if (!loaded2.ok) return;
				const crashed2 = structuredClone(loaded2.value);
				const cmd2 = crashed2.effects.find((item) => item.action.kind === "runCommand")!;
				cmd2.attempt = 1;
				cmd2.state = { kind: "executing", startedAt: Date.now() - 1000 };
				crashed2.run = { kind: "detached" };
				crashed2.version++;
				expect((await files2.save(loaded2.value.version, crashed2)).ok).toBe(true);

				await writeFile(runCountFile, "", "utf8");
				const ctrl2b = new DispatchController({
					issue: { repo, number: 2 },
					files: files2,
					github,
					host: createRecordingHost(root).host,
					process: processes.spawn(303, "Sun Dec 13 08:21:00 2026"),
					cwd: root,
					dataDir: dir2,
					workflow: () => loadWorkflow({ kind: "configured", path: workflowPath }),
					intervalSeconds: 3600,
					meerkat: null,
					onChange: () => {},
					onError: () => {},
				});
				ctrl2b.setMain(main);
				try {
					expect((await ctrl2b.execute(main, { op: "resume", agenda: agendaId2! })).ok).toBe(true);
					await drainController(ctrl2b);
					const resumedCmd = ctrl2b.snapshot()!.effects.find((item) => item.id === cmd2.id)!;
					expect(resumedCmd.state.kind).toBe("uncertain");
					expect(ctrl2b.snapshot()!.tickets[0]!.state).toBe("Escalated");
					expect((await readFile(runCountFile, "utf8")).trim()).toBe("");
				} finally {
					await ctrl2b.shutdown();
				}

				const branch3 = pushBranchCommit(simDir, workRoot, "acme/ops", "feature/3", { "README.md": "v3\n" });
				const pr3 = await github.createPr({
					headRepo: repo,
					branch: "feature/3",
					head: branch3,
					target: { repo, base: "main" },
					title: "Ticket 3",
					body: "Closes acme/ops#3",
				});
				expect(pr3.ok).toBe(true);
				if (!pr3.ok) return;

				const dir3 = join(dataDir, "case-3");
				const files3 = createAgendaFiles(dir3);
				const ctrl3a = new DispatchController({
					issue: { repo, number: 3 },
					files: files3,
					github,
					host: createRecordingHost(root).host,
					process: processes.spawn(304, "Sun Dec 13 08:30:00 2026"),
					cwd: root,
					dataDir: dir3,
					workflow: () => loadWorkflow({ kind: "configured", path: workflowPath }),
					intervalSeconds: 3600,
					meerkat: null,
					onChange: () => {},
					onError: () => {},
				});
				ctrl3a.setMain(main);
				let agendaId3: string;
				try {
					expect(
						(
							await ctrl3a.execute(main, {
								op: "convene",
								parent: null,
								tickets: [{ id: "T3", issue: { repo, number: 3 }, target: { repo, base: "main" }, dependsOn: [], adoptPr: pr3.value }],
							})
						).ok,
					).toBe(true);
					agendaId3 = ctrl3a.snapshot()!.id;
				} finally {
					await ctrl3a.shutdown();
				}
				const loaded3 = await files3.load(agendaId3!);
				expect(loaded3.ok).toBe(true);
				if (!loaded3.ok) return;
				const crashed3 = structuredClone(loaded3.value);
				const check3 = crashed3.effects.find((item) => item.action.kind === "runCheck")!;
				check3.attempt = 1;
				check3.state = { kind: "executing", startedAt: Date.now() - 1000 };
				crashed3.run = { kind: "detached" };
				crashed3.version++;
				expect((await files3.save(loaded3.value.version, crashed3)).ok).toBe(true);

				await writeFile(checkCountFile, "", "utf8");
				const ctrl3b = new DispatchController({
					issue: { repo, number: 3 },
					files: files3,
					github,
					host: createRecordingHost(root).host,
					process: processes.spawn(305, "Sun Dec 13 08:31:00 2026"),
					cwd: root,
					dataDir: dir3,
					workflow: () => loadWorkflow({ kind: "configured", path: workflowPath }),
					intervalSeconds: 3600,
					meerkat: null,
					onChange: () => {},
					onError: () => {},
				});
				ctrl3b.setMain(main);
				try {
					expect((await ctrl3b.execute(main, { op: "resume", agenda: agendaId3! })).ok).toBe(true);
					await drainController(ctrl3b);
					expect((await readFile(checkCountFile, "utf8")).trim().split("\n").length).toBe(1);
					expect(ctrl3b.snapshot()!.tickets[0]!.checkGates.PrCheck?.status).toBe("passed");
					expect(ctrl3b.snapshot()!.tickets[0]!.state).toBe("Done");
				} finally {
					await ctrl3b.shutdown();
				}
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
