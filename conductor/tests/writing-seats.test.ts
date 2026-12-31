import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { initAgenda } from "../src/domain/machine.ts";
import { createAgyStrategy } from "../src/harness/agy.ts";
import type { HarnessTable } from "../src/harness/strategy.ts";
import { keptSeatsAgendaDir } from "../src/ports/kept-seats.ts";
import { listBranchCheckouts } from "../src/ports/worktrees.ts";
import { haltAgenda } from "../src/runtime/cli.ts";
import { enqueuePoolEntry, reconcilePool } from "../src/runtime/pool.ts";
import { eventsFilePath, loadAgendaState, purgeAgenda, saveAgendaState } from "../src/runtime/store.ts";
import { gateway, noClaim, node, ref, standaloneGraph } from "./fixtures.ts";
import {
	callTool,
	conversationOf,
	createRig,
	git,
	type Rig,
	request,
	runSeat,
	type Script,
	script,
	sessionGone,
	submit,
	type ToolAnswer,
	useTestGitIdentity,
} from "./seat-rig.ts";

setDefaultTimeout(60_000);

const root = realpathSync(mkdtempSync("/tmp/tws-"));
beforeAll(useTestGitIdentity);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const AGENDA = "acme__app__7";
const BRANCH = "tally/acme-app-7";
const rig = (name: string): Rig => createRig(join(root, name), gateway);

function installHook(gitDir: string, name: string, body: string): string {
	const hook = join(gitDir, "hooks", name);
	writeFileSync(hook, `#!/bin/sh\n${body}\n`);
	chmodSync(hook, 0o755);
	return hook;
}

const rejectPushes = (r: Rig): string => installHook(r.remote, "pre-receive", "echo 'secret scanning found a token' >&2\nexit 1");
const failCommits = (r: Rig): string => installHook(join(r.repos, "acme__app", ".git"), "pre-commit", "echo 'lint failed'\nexit 1");
const onRemote = (r: Rig, file: string): string => git(r.remote, "show", `${BRANCH}:${file}`);
const remoteBranches = (r: Rig): string => git(r.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads");
const draft = (turn: ScriptedTurn, file = "draft.txt"): void => writeFileSync(join(turn.options.cwd, file), `${file}\n`);

const kept = (s: Script): Partial<HarnessTable> => ({ agy: createAgyStrategy({ runtime: s.runtime }) });

function startConflictingRebase(r: Rig, checkout: string): void {
	const file = "README.md";
	writeFileSync(join(checkout, file), "local\n");
	git(checkout, "commit", "--quiet", "-am", "local");
	const other = join(r.dataDir, "..", "seed");
	writeFileSync(join(other, file), "remote\n");
	git(other, "commit", "--quiet", "-am", "remote");
	git(other, "push", "--quiet", "origin", "main");
	git(checkout, "fetch", "--quiet", "origin");
	expect(() => git(checkout, "rebase", "origin/main")).toThrow();
}

describe("a writing seat's tools commit and push", () => {
	test("submit commits what is left with the summary as message and pushes it; a read-only seat's leftovers stay local", async () => {
		const r = rig("submit");
		const summary = `Add the draft ${"and explain it at length ".repeat(4)}\n\nTested by hand.`;
		const s = script(async (turn) => {
			draft(turn);
			await callTool(turn.options, "tally_submit", { summary });
		});
		const host = r.host(kept(s));
		expect((await runSeat(host, request(r))).outcome.kind).toBe("handed_off");
		expect(onRemote(r, "draft.txt")).toBe("draft.txt");
		const subject = git(r.remote, "log", "-1", "--format=%s", BRANCH);
		expect(subject).toStartWith("Add the draft and explain");
		expect(subject.length).toBeLessThanOrEqual(72);
		expect(git(r.remote, "log", "-1", "--format=%b", BRANCH)).toContain("Tested by hand.");

		const before = git(r.remote, "for-each-ref");
		const reader = await runSeat(host, request(r, { role: "acceptance", worktreeSpec: r.readonlySpec }));
		await host.dispose();
		expect(reader.outcome.kind).toBe("handed_off");
		expect(git(reader.seat.worktree, "status", "--porcelain")).toBe("?? draft.txt");
		expect(git(r.remote, "for-each-ref")).toBe(before);
	});

	test("each tool that hands work on is refused with the reason and without any effect, and works once the cause is fixed", async () => {
		const tools = {
			tally_submit: { summary: "done" },
			tally_wait_upstream: { issues: ["ext/lib#4"], reason: "blocked" },
			tally_open_pr: { title: "t", body: "b" },
		};
		for (const [tool, args] of Object.entries(tools)) {
			const r = rig(`refused-${tool}`);
			const effects: string[] = [];
			const answers: ToolAnswer[] = [];
			const s = script(async (turn) => {
				draft(turn);
				const hook = failCommits(r);
				answers.push(await callTool(turn.options, tool, args));
				expect(effects).toEqual([]);
				rmSync(hook);
				answers.push(await callTool(turn.options, tool, args));
				if (tool === "tally_open_pr") await submit(turn);
			});
			const host = r.host(kept(s));
			const finished = await runSeat(
				host,
				request(r, {
					onOpenPr: async () => {
						effects.push(`pr on ${remoteBranches(r)}`);
						return { ok: true, value: "opened" };
					},
					onWaitUpstream: async () => {
						effects.push(`wait on ${remoteBranches(r)}`);
						return { ok: true, value: undefined };
					},
				}),
			);
			await host.dispose();
			expect(answers.map((a) => a.isError)).toEqual([true, false]);
			expect(answers[0]?.text).toContain(`${tool} was not carried out`);
			expect(answers[0]?.text).toContain("lint failed");
			expect(effects).toEqual(tool === "tally_submit" ? [] : [expect.stringContaining(BRANCH)]);
			expect(finished.outcome.kind).toBe("handed_off");
			expect(onRemote(r, "draft.txt")).toBe("draft.txt");
		}
	});

	test("an unfinished rebase is named, and two submits at once hand off only once", async () => {
		const r = rig("rebase-submit");
		const answers: ToolAnswer[] = [];
		const s = script(async (turn) => {
			startConflictingRebase(r, turn.options.cwd);
			answers.push(await callTool(turn.options, "tally_submit", { summary: "too early" }));
			git(turn.options.cwd, "rebase", "--abort");
			const both = ["one", "two"].map((summary) => callTool(turn.options, "tally_submit", { summary }));
			answers.push(...(await Promise.all(both)));
		});
		const host = r.host(kept(s));
		const finished = await runSeat(host, request(r));
		await host.dispose();
		expect(answers[0]).toMatchObject({ isError: true, text: expect.stringContaining("A rebase is unfinished") });
		expect(answers.slice(1).filter((a) => a.isError)).toEqual([{ isError: true, text: "Seat has already handed off" }]);
		expect(finished.outcome).toMatchObject({ kind: "handed_off", handoff: { kind: "submit" } });
		expect(onRemote(r, "README.md")).toBe("local");
	});

	test("a slow commit hook does not count as a silent seat", async () => {
		const r = rig("slow-hook");
		const s = script(async (turn) => {
			draft(turn);
			installHook(join(r.repos, "acme__app", ".git"), "pre-commit", "sleep 2");
			await submit(turn);
		});
		const host = r.host(kept(s), { idleTimeoutMs: 400, toolTimeoutMs: 30_000 });
		const finished = await runSeat(host, request(r));
		await host.dispose();
		expect(finished.outcome.kind).toBe("handed_off");
		expect(s.inputs).toHaveLength(1);
	});
});

describe("work left by a writing seat that ended without publishing it", () => {
	test("is committed and pushed after a pause, the runtime limit and a session that cannot be reopened", async () => {
		const r = rig("ends");
		const worked = Promise.withResolvers<void>();
		const waiting = script(async (turn) => {
			draft(turn, "paused.txt");
			worked.resolve();
			await new Promise<void>(() => {});
		});
		const paused = r.host(kept(waiting));
		const aborted = runSeat(paused, request(r));
		await worked.promise;
		await paused.cancelAll("pausing");
		const pausedEnd = await aborted;
		expect(pausedEnd.outcome).toMatchObject({ kind: "aborted", reason: "pausing" });
		expect(onRemote(r, "paused.txt")).toBe("paused.txt");
		expect(git(r.remote, "log", "-1", "--format=%s", BRANCH)).toBe("chore: save deliver work for acme/app#7");
		expect(existsSync(pausedEnd.seat.folder)).toBe(true);

		const slow = script(async (turn) => {
			draft(turn, "limit.txt");
			git(turn.options.cwd, "add", "limit.txt");
			git(turn.options.cwd, "commit", "--quiet", "-m", "only local");
			await new Promise<void>(() => {});
		});
		const limited = r.host(kept(slow), { maxRuntimeMs: 1_000 });
		expect((await runSeat(limited, request(r))).outcome.kind).toBe("escalated");
		expect(git(r.remote, "log", "-1", "--format=%s", BRANCH)).toBe("only local");

		const crashing = script(
			(turn) => {
				draft(turn, "crash.txt");
				turn.exit(1);
			},
			(options) => {
				if (options.resume !== undefined) throw new Error("agy is gone");
			},
		);
		const crashed = r.host(kept(crashing));
		const crashEnd = await runSeat(crashed, request(r));
		expect(crashEnd.outcome).toMatchObject({ kind: "escalated", reason: expect.stringContaining("agy is gone") });
		expect(onRemote(r, "crash.txt")).toBe("crash.txt");
		for (const host of [paused, limited, crashed]) await host.dispose();
	});

	test("escalating is accepted although the push is rejected, and the seat then ends as unpublished with its folder kept", async () => {
		const r = rig("escalate");
		const answers: ToolAnswer[] = [];
		const s = script(async (turn) => {
			draft(turn);
			rejectPushes(r);
			answers.push(await callTool(turn.options, "tally_escalate", { reason: "cannot push" }));
		});
		const host = r.host(kept(s));
		const { seat, outcome } = await runSeat(host, request(r));
		await host.dispose();
		expect(answers.map((a) => a.isError)).toEqual([false]);
		expect(outcome.kind).toBe("unpublished");
		if (outcome.kind !== "unpublished") return;
		for (const part of [seat.worktree, BRANCH, "secret scanning found a token", "cannot push"]) expect(outcome.reason).toContain(part);
		expect(readFileSync(join(seat.worktree, "draft.txt"), "utf8")).toBe("draft.txt\n");
	});

	test("no new seat takes the branch while an older folder holds work that cannot be pushed, but the same seat continues there and is told why", async () => {
		const r = rig("dispatch");
		let hook = "";
		const s = script(async (turn) => {
			if (s.inputs.length > 1) {
				rmSync(hook);
				return submit(turn);
			}
			draft(turn);
			hook = rejectPushes(r);
			await callTool(turn.options, "tally_escalate", { reason: "stuck" });
		});
		const host = r.host({ ...kept(s) });
		const first = await runSeat(host, request(r));
		expect(first.outcome).toMatchObject({ kind: "unpublished", reason: expect.stringContaining("once the lead directs this target") });

		const refused = await host.launch(request(r), () => {});
		expect(refused).toMatchObject({ ok: false, unpublished: true, error: expect.stringContaining(first.seat.worktree) });
		expect(s.opened).toHaveLength(1);

		const continued = await runSeat(host, request(r, { priorConversation: conversationOf(first) }));
		await host.dispose();
		expect(s.inputs[1]).toContain("secret scanning found a token");
		expect(continued.seat.worktree).toBe(first.seat.worktree);
		expect(continued.outcome.kind).toBe("handed_off");
		expect(onRemote(r, "draft.txt")).toBe("draft.txt");
	});

	test("an unfinished rebase in an older folder is not touched by a new dispatch, and the same seat can finish it", async () => {
		const r = rig("dispatch-rebase");
		const s = script(async (turn) => {
			if (s.inputs.length > 1) {
				git(turn.options.cwd, "checkout", "--theirs", ".");
				git(turn.options.cwd, "add", "--all");
				git(turn.options.cwd, "-c", "core.editor=true", "rebase", "--continue");
				return submit(turn);
			}
			startConflictingRebase(r, turn.options.cwd);
			await callTool(turn.options, "tally_escalate", { reason: "stuck" });
		});
		const host = r.host(kept(s));
		const first = await runSeat(host, request(r));
		expect(await host.launch(request(r), () => {})).toMatchObject({ ok: false, unpublished: true });
		expect(git(first.seat.worktree, "status")).toContain("rebas");

		const continued = await runSeat(host, request(r, { priorConversation: conversationOf(first) }));
		await host.dispose();
		expect(s.inputs[1]).toContain("rebase");
		expect(continued.outcome.kind).toBe("handed_off");
		expect(git(r.remote, "rev-parse", BRANCH)).toBe(git(first.seat.worktree, "rev-parse", "HEAD"));
	});

	test("a seat in another repository with the same branch name leaves a running seat's folder alone", async () => {
		const r = rig("same-name");
		const lib = join(root, "same-name", "lib.git");
		git(root, "clone", "--quiet", "--bare", r.remote, lib);
		const drafted = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		const s = script(async (turn) => {
			if (turn.options.cwd.endsWith("/app")) {
				draft(turn);
				drafted.resolve(turn.options.cwd);
				await release.promise;
			}
			await submit(turn);
		});
		const host = r.host(kept(s));
		const running = runSeat(host, request(r));
		const checkout = await drafted.promise;

		const inLib = request(r, {
			targetKey: "acme/lib#9",
			worktreeSpec: { ...r.spec, kind: "branch", branchName: BRANCH, repo: { owner: "acme", name: "lib" }, remoteUrl: lib },
		});
		expect((await runSeat(host, inLib)).outcome.kind).toBe("handed_off");
		expect(git(checkout, "status", "--porcelain")).toBe("?? draft.txt");
		expect(remoteBranches(r)).toBe("main");

		const second = await host.launch(request(r), () => {});
		expect(second).toEqual({ ok: false, error: `Another running seat works on ${BRANCH} in acme/app` });
		expect(git(checkout, "status", "--porcelain")).toBe("?? draft.txt");

		release.resolve();
		expect((await running).outcome.kind).toBe("handed_off");
		await host.dispose();
		expect(onRemote(r, "draft.txt")).toBe("draft.txt");
	});

	test("when the target moves to another branch, the old work is pushed to the old branch first, and no seat starts until it is", async () => {
		const r = rig("replaced");
		const seed = join(root, "replaced", "seed");
		git(seed, "checkout", "--quiet", "-b", "feature-x");
		writeFileSync(join(seed, "feature.txt"), "x\n");
		git(seed, "add", "--all");
		git(seed, "commit", "--quiet", "-m", "feature");
		git(seed, "push", "--quiet", "origin", "feature-x");
		let hook = "";
		const s = script(async (turn) => {
			if (s.inputs.length > 1) return submit(turn);
			draft(turn);
			hook = rejectPushes(r);
			await callTool(turn.options, "tally_escalate", { reason: "stuck" });
		});
		const host = r.host(kept(s));
		const first = await runSeat(host, request(r));
		expect(first.outcome.kind).toBe("unpublished");

		const worktreeSpec = { ...r.spec, kind: "branch", branchName: "feature-x" } as const;
		for (const priorConversation of [conversationOf(first), null]) {
			const refused = await host.launch(request(r, { worktreeSpec, priorConversation }), () => {});
			expect(refused).toMatchObject({ ok: false, unpublished: true, error: expect.stringContaining(`its work on ${BRANCH}`) });
		}
		expect(git(first.seat.worktree, "symbolic-ref", "--short", "HEAD")).toBe(BRANCH);

		rmSync(hook);
		const moved = await runSeat(host, request(r, { worktreeSpec, priorConversation: conversationOf(first) }));
		await host.dispose();
		expect(moved.outcome.kind).toBe("handed_off");
		expect(moved.seat.worktree).toBe(first.seat.worktree);
		expect(s.inputs[1]).toContain("clean at the required commit");
		expect(onRemote(r, "draft.txt")).toBe("draft.txt");
		expect(git(moved.seat.worktree, "rev-parse", "HEAD")).toBe(git(r.remote, "rev-parse", "feature-x"));
		expect(git(r.remote, "ls-tree", "--name-only", "feature-x")).toBe("README.md\nfeature.txt");
	});

	test("when the seat's own folder cannot be pushed and its conversation is gone, no new folder is opened", async () => {
		const r = rig("own-gone");
		const s = script(async (turn) => {
			draft(turn);
			rejectPushes(r);
			await callTool(turn.options, "tally_escalate", { reason: "stuck" });
		}, sessionGone);
		const host = r.host(kept(s));
		const first = await runSeat(host, request(r));
		const refused = await host.launch(request(r, { priorConversation: conversationOf(first) }), () => {});
		await host.dispose();
		expect(refused).toMatchObject({ ok: false, unpublished: true, error: expect.stringContaining(first.seat.worktree) });
		expect(s.inputs).toHaveLength(1);
		expect(readFileSync(join(first.seat.worktree, "draft.txt"), "utf8")).toBe("draft.txt\n");
	});

	test("a kept folder left after a rejected push survives startup, pause, stop, purge and the pool, keeps its pushed work and is removed on discard", async () => {
		const r = rig("survives");
		let hook = "";
		const s = script(async (turn) => {
			draft(turn);
			hook = rejectPushes(r);
			await callTool(turn.options, "tally_escalate", { reason: "stuck" });
		});
		const host = r.host(kept(s));
		const { seat } = await runSeat(host, request(r));
		const survived = (): void => expect(readFileSync(join(seat.worktree, "draft.txt"), "utf8")).toBe("draft.txt\n");
		const left = { folder: seat.folder, path: seat.worktree, repo: "acme/app", branch: BRANCH };
		const unpublished = [{ ...left, reason: expect.stringContaining("secret scanning") }];

		expect(await host.reclaim(AGENDA)).toEqual({ unpublished, failures: [] });
		survived();
		await saveAgendaState(r.dataDir, initAgenda(AGENDA, standaloneGraph(node(7)), 1));
		for (const mode of ["pause", "stop"] as const) {
			const halted = await haltAgenda({ dataDir: r.dataDir, ref: ref(7), mode, force: true, graceMs: 100, releaseLocks: false });
			expect(halted).toMatchObject({ stopFailures: [expect.stringContaining(seat.worktree)] });
			survived();
		}
		expect(readFileSync(eventsFilePath(r.dataDir, AGENDA), "utf8").match(/"seat_unpublished"/g)).toHaveLength(2);

		await enqueuePoolEntry({ dataDir: r.dataDir, reference: "acme/app#7" });
		const spawn = async () => ({ kind: "started" as const, pid: 1, logPath: "" });
		const reconciled = await reconcilePool({ clearClosedClaim: noClaim, dataDir: r.dataDir, spawn, isIssueClosed: async () => true });
		expect(reconciled.ok && reconciled.value.actions).toMatchObject([
			{ kind: "error", detail: expect.stringContaining(seat.worktree) },
			{ kind: "removed", reason: "issue_closed" },
		]);
		survived();
		const archived = await loadAgendaState(r.dataDir, AGENDA);
		expect(archived.ok && archived.value?.status).toBe("completed");
		expect(existsSync(eventsFilePath(r.dataDir, AGENDA))).toBe(true);
		await purgeAgenda(r.dataDir, AGENDA);
		survived();
		expect(await host.discardAgenda(AGENDA)).toEqual({ unpublished, failures: [] });
		survived();

		rmSync(hook);
		expect(await host.reclaim(AGENDA)).toEqual({ unpublished: [], failures: [] });
		expect(onRemote(r, "draft.txt")).toBe("draft.txt");
		expect(existsSync(seat.folder)).toBe(true);
		expect(await host.discardAgenda(AGENDA)).toEqual({ unpublished: [], failures: [] });
		await host.dispose();
		expect(existsSync(keptSeatsAgendaDir(r.dataDir, AGENDA))).toBe(false);
	});

	test("displace stops only the named target, publishes its work and ends it as displaced", async () => {
		const r = rig("displace");
		const firstDrafted = Promise.withResolvers<void>();
		const secondDrafted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const s = script(async (turn) => {
			if (turn.input === "FIRST") {
				draft(turn, "first.txt");
				firstDrafted.resolve();
				await new Promise<void>(() => {});
				return;
			}
			draft(turn, "second.txt");
			secondDrafted.resolve();
			await release.promise;
			await submit(turn);
		});
		const host = r.host(kept(s));
		const first = runSeat(host, request(r, { brief: () => "FIRST" }));
		await firstDrafted.promise;
		const second = runSeat(
			host,
			request(r, {
				targetKey: "acme/app#8",
				worktreeSpec: { ...r.spec, kind: "branch", branchName: "tally/acme-app-8" },
				brief: () => "SECOND",
			}),
		);
		await secondDrafted.promise;
		let secondEnded = false;
		void second.then(() => {
			secondEnded = true;
		});
		host.displace("acme/app#7", "prerequisite reopened");
		const ended = await first;
		expect(ended.outcome).toMatchObject({
			kind: "displaced",
			reason: "prerequisite reopened",
			unpublished: null,
			sessionId: expect.any(String),
		});
		expect(onRemote(r, "first.txt")).toBe("first.txt");
		expect(secondEnded).toBe(false);
		release.resolve();
		expect((await second).outcome.kind).toBe("handed_off");
		await host.dispose();
	});

	test("a daemon start publishes what a killed daemon left in kept folders, also with a stale index lock", async () => {
		const r = rig("killed");
		const s = script(submit);
		const host = r.host(kept(s));
		const { seat } = await runSeat(host, request(r));
		await host.dispose();
		writeFileSync(join(seat.worktree, "late.txt"), "late\n");
		writeFileSync(join(git(seat.worktree, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
		expect(await r.host().reclaim(AGENDA)).toEqual({ unpublished: [], failures: [] });
		expect(onRemote(r, "late.txt")).toBe("late");
		expect(await listBranchCheckouts(seat.folder)).toHaveLength(1);
	});
});
