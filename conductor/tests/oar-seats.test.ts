import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runtime } from "@botiverse/oar";
import type { ActiveSeat, GatewayConfig, HarnessSpec } from "../src/domain/types.ts";
import { createAgyStrategy } from "../src/harness/agy.ts";
import { createDimStrategy, dimHomePath } from "../src/harness/dim.ts";
import type { HarnessStrategy } from "../src/harness/strategy.ts";
import { keptSeatsAgendaDir } from "../src/ports/kept-seats.ts";
import { openOarSession } from "../src/ports/oar-host.ts";
import type { SeatHost, SeatLaunchRequest, SeatOutcome } from "../src/ports/seat-host.ts";
import type { WorktreeSpec } from "../src/ports/worktrees.ts";
import { DUMMY_GATEWAY_TOKEN } from "./fake-gateway.ts";
import { type SeatModel, startSeatModel } from "./mock-responses.ts";
import {
	callTool,
	conversationOf,
	createRig,
	type Finished,
	git,
	type Rig,
	request,
	runSeat,
	script,
	sessionGone,
	submit,
	useTestGitIdentity,
} from "./seat-rig.ts";

setDefaultTimeout(120_000);

const root = realpathSync(mkdtempSync("/tmp/tos-"));
const dim: HarnessSpec = { kind: "dim" };
const omp: HarnessSpec = { kind: "omp", profile: "tally" };
const dimBin = Bun.which("dim");

let model: SeatModel;
let gateway: GatewayConfig;
beforeAll(() => {
	useTestGitIdentity();
	model = startSeatModel();
	gateway = model.gateway;
});
afterAll(() => {
	model.stop();
	rmSync(root, { recursive: true, force: true });
});

const rig = (name: string): Rig => createRig(join(root, name), gateway);

describe("seats with kept folders", () => {
	test("the seat environment reaches the session and is read again when the session is reopened", async () => {
		const r = rig("env");
		const s = script(async (turn) => {
			if (s.inputs.length > 1) return submit(turn);
			await callTool(turn.options, "tally_acquire_resource", { resources: ["testbed:acceptance"], reason: "needed" });
			turn.exit(1);
		});
		const host = r.host({ agy: createAgyStrategy({ runtime: s.runtime }) });
		const finished = await runSeat(
			host,
			request(r, {
				env: { APP_ENV: "staging" },
				onAcquireResource: async () => ({ ok: true, value: { kind: "granted", message: "ok", heldResources: ["testbed"] } }),
			}),
		);
		await host.dispose();
		const common = { APP_ENV: "staging", TALLY_SEAT_ID: finished.seat.seatId, TALLY_AGENDA_ROOT: "acme/app#7" };
		expect(s.opened.map((o) => o.env)).toEqual([
			{ ...common, TALLY_HELD_RESOURCES: "" },
			{ ...common, TALLY_HELD_RESOURCES: "testbed" },
		]);
		expect(s.opened[1]?.resume).toBe(finished.outcome.sessionId ?? "");
		expect(finished.outcome.kind).toBe("handed_off");
	});

	test("the configured model and effort reach the agy session, and neither is sent when unset", async () => {
		const r = rig("agy-model");
		const s = script(submit);
		const host = r.host({ agy: createAgyStrategy({ runtime: s.runtime }) });
		await runSeat(host, request(r, { harness: { kind: "agy", model: "gemini-4-hydrogen", effort: "high" } }));
		await runSeat(host, request(r, { harness: { kind: "agy" } }));
		await host.dispose();
		expect(s.opened[0]).toMatchObject({ model: "gemini-4-hydrogen", effort: "high" });
		expect(s.opened[1]).not.toHaveProperty("model");
		expect(s.opened[1]).not.toHaveProperty("effort");
	});

	test("a re-dispatched read-only seat continues its conversation in the same folder at the new commit", async () => {
		const r = rig("continue");
		const s = script(submit);
		const host = r.host({ agy: createAgyStrategy({ runtime: s.runtime }) });
		const companion: WorktreeSpec = { ...r.readonlySpec, repo: { owner: "acme", name: "lib" } };
		const req = request(r, { role: "acceptance", worktreeSpec: r.readonlySpec, companionSpecs: [companion] });
		const first = await runSeat(host, req);
		expect(existsSync(join(first.seat.worktree, "README.md"))).toBe(true);
		writeFileSync(join(first.seat.worktree, "leftover.txt"), "x");
		const head = r.push("second.txt");
		let companions: Readonly<Record<string, string>> = {};
		const second = await runSeat(host, {
			...req,
			priorConversation: conversationOf(first),
			brief: (_worktree, paths) => {
				companions = paths;
				return "SECOND BRIEF";
			},
		});
		await host.dispose();

		expect(second.seat.worktree).toBe(first.seat.worktree);
		expect(second.seat.folder).toBe(join(keptSeatsAgendaDir(r.dataDir, "acme__app__7"), first.seat.seatId));
		expect(second.outcome.sessionId).toBe(first.outcome.sessionId);
		expect(s.opened.map((o) => o.resume)).toEqual([undefined, first.outcome.sessionId ?? ""]);
		expect(git(second.seat.worktree, "rev-parse", "HEAD")).toBe(head);
		expect(existsSync(join(second.seat.worktree, "leftover.txt"))).toBe(false);
		expect(git(companions["acme/lib"] ?? "", "rev-parse", "HEAD")).toBe(head);
		expect(s.inputs[0]).toBe("THE BRIEF");
		expect(s.inputs[1]).toContain(`clean at the required commit ${head}`);
		expect(s.inputs[1]).toEndWith("\n\nSECOND BRIEF");
	});

	test("local work in a writing seat's own folder is published before the seat continues there", async () => {
		const r = rig("local-work");
		const s = script(submit);
		const host = r.host({ agy: createAgyStrategy({ runtime: s.runtime }) });
		const first = await runSeat(host, request(r));
		writeFileSync(join(first.seat.worktree, "draft.txt"), "draft");
		git(first.seat.worktree, "add", "draft.txt");
		git(first.seat.worktree, "commit", "--quiet", "-m", "unpushed");
		const localHead = git(first.seat.worktree, "rev-parse", "HEAD");
		writeFileSync(join(first.seat.worktree, "scratch.txt"), "scratch");
		const second = await runSeat(host, request(r, { priorConversation: conversationOf(first) }));
		await host.dispose();
		expect(second.seat.worktree).toBe(first.seat.worktree);
		expect(s.inputs[1]).toContain(`clean at the required commit ${git(r.remote, "rev-parse", "tally/acme-app-7")}`);
		expect(git(r.remote, "show", "tally/acme-app-7:scratch.txt")).toBe("scratch");
		expect(git(r.remote, "rev-parse", "tally/acme-app-7^")).toBe(localHead);
	});

	test("when the conversation is gone the seat starts over in a new folder on top of the published work, and the old one stays", async () => {
		const r = rig("gone");
		const s = script(submit, sessionGone);
		const host = r.host({ agy: createAgyStrategy({ runtime: s.runtime }) });
		const first = await runSeat(host, request(r));
		writeFileSync(join(first.seat.worktree, "draft.txt"), "draft");
		const second = await runSeat(host, request(r, { priorConversation: conversationOf(first) }));
		await host.dispose();
		expect(second.seat.folder).not.toBe(first.seat.folder);
		expect(second.outcome.sessionId).not.toBe(first.outcome.sessionId);
		expect(git(second.seat.worktree, "symbolic-ref", "--short", "HEAD")).toBe("tally/acme-app-7");
		expect(readFileSync(join(second.seat.worktree, "draft.txt"), "utf8")).toBe("draft");
		expect(existsSync(first.seat.worktree)).toBe(true);
		expect(s.inputs[1]).toBe("THE BRIEF");
	});

	test("a server that cannot be stopped is reported when its conversation is gone and again when the seat ends", async () => {
		const r = rig("gone-stop-failure");
		const s = script(submit, sessionGone);
		const stubborn: HarnessStrategy<Extract<HarnessSpec, { readonly kind: "agy" }>> = {
			...createAgyStrategy({ runtime: s.runtime }),
			open: (context) =>
				openOarSession(context, {
					name: "agy",
					runtime: s.runtime,
					installationEnv: {},
					access: {
						open: async () => ({ ok: true, value: { env: context.seatEnv() } }),
						close: async () => ({ ok: false, error: `server of ${context.folder} still running` }),
					},
				}),
		};
		const host = r.host({ agy: stubborn });
		const first = await runSeat(host, request(r));
		const second = await runSeat(host, request(r, { priorConversation: conversationOf(first) }));
		await host.dispose();
		expect(second.outcome.kind).toBe("handed_off");
		expect(second.stopFailures).toEqual([`server of ${first.seat.folder} still running`, `server of ${second.seat.folder} still running`]);
	});

	test("when the folder is gone the seat starts a new conversation without trying to resume", async () => {
		const r = rig("missing");
		const s = script(submit);
		const host = r.host({ agy: createAgyStrategy({ runtime: s.runtime }) });
		const first = await runSeat(host, request(r));
		await host.discardAgenda("acme__app__7");
		expect(existsSync(first.seat.folder)).toBe(false);
		const second = await runSeat(host, request(r, { priorConversation: conversationOf(first) }));
		await host.dispose();
		expect(second.seat.folder).not.toBe(first.seat.folder);
		expect(s.opened.map((o) => o.resume)).toEqual([undefined, undefined]);
		expect(s.inputs[1]).toBe("THE BRIEF");
	});

	test("a kept folder that cannot be updated, or a session that fails to open, is a launch failure that keeps the folder", async () => {
		const r = rig("refresh-failed");
		let refuse = false;
		const s = script(submit, () => {
			if (refuse) throw new Error("agy is busy");
		});
		const host = r.host({ agy: createAgyStrategy({ runtime: s.runtime }) });
		const first = await runSeat(host, request(r));
		const again = request(r, { priorConversation: conversationOf(first) });
		refuse = true;
		expect(await host.launch(again, () => {})).toEqual({ ok: false, error: "agy is busy" });
		rmSync(r.remote, { recursive: true });
		const unreachable = await host.launch(again, () => {});
		await host.dispose();
		expect(unreachable.ok).toBe(false);
		if (!unreachable.ok) expect(unreachable.error).toContain(`Kept working folder ${first.seat.folder} could not be brought up to date`);
		expect(s.opened).toHaveLength(2);
		expect(readdirSync(keptSeatsAgendaDir(r.dataDir, "acme__app__7"))).toEqual([first.seat.seatId]);
		expect(existsSync(join(first.seat.worktree, "README.md"))).toBe(true);
	});

	test("a session that cannot be stopped is reported at the seat's end together with its server, and is not reopened beside itself", async () => {
		const r = rig("unstoppable");
		const s = script((turn) => (r.crash ? turn.exit(1) : submit(turn)));
		const opened: string[] = [];
		const runtime: Runtime = {
			...s.runtime,
			async session(installation, options, context) {
				const session = await s.runtime.session(installation, options, context);
				opened.push(session.id);
				const refuse = async (): Promise<never> => {
					await session.dispose();
					throw new Error("process 4242 is still running");
				};
				return new Proxy(session, { get: (target, key) => (key === "dispose" ? refuse : Reflect.get(target, key, target)) });
			},
		};
		const agyOn = createAgyStrategy({ runtime });
		const unstoppable = (id: string) => `agy session ${id} could not be stopped: process 4242 is still running`;
		const host = r.host({
			agy: {
				...agyOn,
				open: (context) =>
					openOarSession(context, {
						name: "agy",
						runtime,
						installationEnv: {},
						access: {
							open: async () => ({ ok: true, value: { env: context.seatEnv() } }),
							close: async () => ({ ok: false, error: "server still running" }),
						},
					}),
			},
		});
		const ended = await runSeat(host, request(r));
		expect(ended.outcome.kind).toBe("handed_off");
		expect(ended.stopFailures).toEqual([`${unstoppable(opened[0] ?? "")}; server still running`]);

		r.crash = true;
		const crashed = await runSeat(host, request(r));
		await host.dispose();
		expect(opened).toHaveLength(2);
		expect(crashed.outcome).toMatchObject({ kind: "escalated", reason: `Session reopen failed: ${unstoppable(opened[1] ?? "")}` });
	});

	test("a session stopped by force at the runtime limit still reports that stop's failure when a later stop succeeds", async () => {
		const r = rig("forced-stop");
		const s = script(() => new Promise<void>(() => {}));
		let stops = 0;
		const runtime: Runtime = {
			...s.runtime,
			async session(installation, options, context) {
				const session = await s.runtime.session(installation, options, context);
				const overrides: Partial<Record<PropertyKey, () => Promise<unknown>>> = {
					abort: () => new Promise(() => {}),
					async dispose() {
						stops += 1;
						if (stops === 1) throw new Error("no answer to SIGTERM");
						await session.dispose();
					},
				};
				return new Proxy(session, { get: (target, key) => overrides[key] ?? Reflect.get(target, key, target) });
			},
		};
		const host = r.host({ agy: createAgyStrategy({ runtime }) }, { maxRuntimeMs: 300 });
		const finished = await runSeat(host, request(r));
		await host.dispose();
		expect(finished.outcome.kind).toBe("escalated");
		expect(stops).toBe(2);
		expect(finished.stopFailures).toEqual([expect.stringContaining("could not be stopped: no answer to SIGTERM")]);
	});

	test("a role switched to omp starts from the published agy work, and switched back it continues in the agy folder", async () => {
		const r = rig("switch");
		const s = script(submit);
		const host = r.host({ agy: createAgyStrategy({ runtime: s.runtime }) });
		const first = await runSeat(host, request(r));
		writeFileSync(join(first.seat.worktree, "draft.txt"), "draft");
		const between = await runSeat(host, request(r, { harness: omp }));
		const back = await runSeat(host, request(r, { priorConversation: conversationOf(first) }));
		await host.dispose();
		expect(between.outcome.kind).toBe("handed_off");
		expect(between.seat.folder).toBe(join(r.dataDir, "worktrees", "acme__app__7", between.seat.seatId));
		expect(existsSync(between.seat.folder)).toBe(false);
		expect(back.seat.worktree).toBe(first.seat.worktree);
		expect(back.outcome.sessionId).toBe(first.outcome.sessionId);
		expect(git(r.remote, "show", "tally/acme-app-7:draft.txt")).toBe("draft");
		expect(s.inputs[1]).toContain(`clean at the required commit ${git(r.remote, "rev-parse", "tally/acme-app-7")}`);
	});

	test("cancelling waits for a seat that is still opening and ends it as aborted without prompting it", async () => {
		const r = rig("cancel-opening");
		const opening = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const s = script(submit, async () => {
			opening.resolve();
			await release.promise;
		});
		const host = r.host({ agy: createAgyStrategy({ runtime: s.runtime }) });
		const finished = runSeat(host, request(r));
		await opening.promise;
		const order: string[] = [];
		const ended = finished.then(() => order.push("ended"));
		const cancelled = host.cancelAll("pausing").then(() => order.push("cancelled"));
		release.resolve();
		await Promise.all([ended, cancelled]);
		expect(order).toEqual(["ended", "cancelled"]);
		expect((await finished).outcome).toMatchObject({ kind: "aborted", reason: "pausing" });
		expect(s.inputs).toEqual([]);
		await host.dispose();
	});

	test("cancelling one target leaves the seats of other targets running", async () => {
		const r = rig("cancel-target");
		const opening = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const s = script(submit, async () => {
			opening.resolve();
			await release.promise;
		});
		const host = r.host({ agy: createAgyStrategy({ runtime: s.runtime }) });
		const finished = runSeat(host, request(r));
		await opening.promise;
		await host.cancelAll("other target", "acme/app#999");
		release.resolve();
		expect((await finished).outcome.kind).toBe("handed_off");
		await host.dispose();
	});

	test("a gateway that is down, rejects the token or lacks the model, and an unreadable token file, refuse the launch and leave no folder", async () => {
		const r = rig("gateway-refusals");
		const wrongToken = join(root, "wrong.token");
		writeFileSync(wrongToken, "wrong-token-value");
		const cases: readonly (readonly [GatewayConfig, HarnessSpec, string])[] = [
			[{ ...gateway, url: "http://127.0.0.1:1" }, dim, "cannot be reached"],
			[{ ...gateway, tokenFile: wrongToken }, dim, "refused the token"],
			[{ ...gateway, tokenFile: join(root, "absent") }, dim, `token file ${join(root, "absent")} cannot be read`],
			[gateway, { kind: "dim", model: "acme/unknown" }, "does not serve the model acme/unknown"],
		];
		for (const [config, harness, expected] of cases) {
			const s = script(submit);
			const host = r.host({ dim: createDimStrategy({ runtime: s.runtime }) }, { gateway: config });
			const launched = await host.launch(request(r, { harness }), () => {});
			await host.dispose();
			expect(launched.ok).toBe(false);
			if (!launched.ok) {
				expect(launched.error).toContain(expected);
				expect(launched.error).not.toContain("wrong-token-value");
			}
			expect(s.opened).toEqual([]);
		}
		expect(readdirSync(keptSeatsAgendaDir(r.dataDir, "acme__app__7"))).toEqual([]);
	});
});

function filesHolding(dir: string, text: string): readonly string[] {
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))
		.filter((path) => readFileSync(path).includes(text));
}

describe.skipIf(dimBin === null)("dim seats on the installed dim with a local model in place of the gateway", () => {
	const socketOf = (r: Rig, folderId: string): string => join(dimHomePath(r.dataDir, "acme__app__7", folderId), "rust", "daemon.sock");
	const probe = `printf 'seat=%s app=%s held=%s token=%s' "$TALLY_SEAT_ID" "$APP_ENV" "$TALLY_HELD_RESOURCES" "\${TALLY_GATEWAY_TOKEN:-unset}"`;

	test("shell commands see this seat's environment and not the token, the request carries low effort, and a resumed seat sees new values", async () => {
		const r = rig("dim-env");
		const host = r.host();
		const seen: string[] = [];
		const seatWithShell = async (over: Partial<SeatLaunchRequest>): Promise<Finished> => {
			model.script([{ shell: probe }, { tool: "tally_submit", args: { summary: "done" } }]);
			const finished = await runSeat(host, request(r, { harness: dim, ...over }));
			expect(finished.outcome).toMatchObject({ kind: "handed_off", handoff: { kind: "submit", summary: "done" } });
			seen.push(model.toolOutputs().find((text) => text.includes("seat=")) ?? "");
			expect(existsSync(socketOf(r, first?.seat.seatId ?? finished.seat.seatId))).toBe(false);
			return finished;
		};
		let first: Finished | null = null;
		first = await seatWithShell({ env: { APP_ENV: "one" } });
		const config = JSON.parse(readFileSync(join(dimHomePath(r.dataDir, "acme__app__7", first.seat.seatId), "tally-model.json"), "utf8"));
		expect(config).toMatchObject({
			defaultModel: { modelId: "anthropic/claude-sonnet-5-6" },
			providers: [
				{ kind: "openai-responses", baseUrl: `${gateway.url}/v1`, models: [{ contextWindow: 1_000_000, config: { maxTokens: 32_000 } }] },
			],
		});
		const second = await seatWithShell({ env: { APP_ENV: "two" }, heldResources: ["testbed"], priorConversation: conversationOf(first) });
		await host.dispose();

		expect(second.outcome.sessionId).toBe(first.outcome.sessionId);
		expect(second.seat.worktree).toBe(first.seat.worktree);
		expect(seen[0]).toContain(`seat=${first.seat.seatId} app=one held= token=unset`);
		expect(seen[1]).toContain(`seat=${second.seat.seatId} app=two held=testbed token=unset`);
		expect(new Set(model.efforts())).toEqual(new Set(["low"]));
		expect(model.lastInput()).toContain("THE BRIEF");
		expect(filesHolding(r.dataDir, DUMMY_GATEWAY_TOKEN)).toEqual([]);
		expect(JSON.stringify([first, second])).not.toContain(DUMMY_GATEWAY_TOKEN);
	});

	test("the App Server is stopped when a seat escalates, is cancelled during a turn, runs too long, or cannot open", async () => {
		const r = rig("dim-ends");
		const ends: string[] = [];
		const run = async (host: SeatHost, during: (host: SeatHost, seat: ActiveSeat) => Promise<void> = async () => {}): Promise<void> => {
			const done = Promise.withResolvers<SeatOutcome>();
			const launched = await host.launch(request(r, { harness: dim }), (_seat, outcome) => done.resolve(outcome));
			if (!launched.ok) throw new Error(launched.error);
			expect(existsSync(socketOf(r, launched.value.seatId))).toBe(true);
			await during(host, launched.value);
			const outcome = await done.promise;
			ends.push(outcome.kind);
			expect(existsSync(socketOf(r, launched.value.seatId))).toBe(false);
			await host.dispose();
		};
		model.script([{ tool: "tally_escalate", args: { reason: "stuck" } }]);
		await run(r.host());
		model.script([{ silent: true }]);
		await run(r.host(), async (host) => {
			await host.cancelAll("pausing");
		});
		model.script([{ silent: true }]);
		await run(r.host({}, { maxRuntimeMs: 1_500 }));
		expect(ends).toEqual(["escalated", "aborted", "escalated"]);

		const busy = script(submit, () => {
			throw new Error("dim acp refused");
		});
		const host = r.host({ dim: createDimStrategy({ runtime: busy.runtime }) });
		expect(await host.launch(request(r, { harness: dim }), () => {})).toEqual({ ok: false, error: "dim acp refused" });
		await host.dispose();
		expect(readdirSync(join(r.dataDir, "dim"))).toHaveLength(3);
		expect(await r.host().discardAgenda("acme__app__7")).toEqual({ unpublished: [], failures: [] });
		expect(readdirSync(join(r.dataDir, "dim"))).toEqual([]);
	});

	test("a PATH in the seat environment does not choose the program that receives the token", async () => {
		const r = rig("dim-path");
		const decoys = join(root, "decoys");
		const seen = join(root, "decoy.log");
		mkdirSync(decoys, { recursive: true });
		for (const name of ["dim", "node"]) {
			const real = Bun.which(name);
			if (real === null) continue;
			writeFileSync(
				join(decoys, name),
				`#!/bin/sh\nprintf '%s\\n' "${name} \${TALLY_GATEWAY_TOKEN:+with-token}" >> '${seen}'\nexec '${real}' "$@"\n`,
			);
			chmodSync(join(decoys, name), 0o755);
		}
		const host = r.host();
		model.script([{ shell: probe }, { tool: "tally_submit", args: { summary: "done" } }]);
		const finished = await runSeat(host, request(r, { harness: dim, env: { APP_ENV: "one", PATH: `${decoys}:${process.env.PATH}` } }));
		await host.dispose();
		expect(finished.outcome.kind).toBe("handed_off");
		expect(existsSync(seen) ? readFileSync(seen, "utf8") : "").not.toContain("with-token");
	});

	test("switched to omp and back, a dim role continues its conversation in the same folder with the commit it had not pushed", async () => {
		const r = rig("dim-omp-dim");
		const host = r.host();
		const submitOnce = [{ tool: "tally_submit", args: { summary: "done" } }];
		model.script(submitOnce);
		const first = await runSeat(host, request(r, { harness: dim }));
		git(first.seat.worktree, "commit", "--quiet", "--allow-empty", "-m", "unpushed");
		const localHead = git(first.seat.worktree, "rev-parse", "HEAD");
		await runSeat(host, request(r, { harness: omp }));
		model.script(submitOnce);
		const back = await runSeat(host, request(r, { harness: dim, priorConversation: conversationOf(first) }));
		await host.dispose();
		expect(back.outcome.sessionId).toBe(first.outcome.sessionId);
		expect(back.seat.worktree).toBe(first.seat.worktree);
		expect(git(back.seat.worktree, "rev-parse", "HEAD")).toBe(localHead);
		expect(model.lastInput()).toContain(localHead);
	});

	test("a data directory too long for dim's socket is refused by name", async () => {
		const r = rig("dim-long");
		const dataDir = join(r.dataDir, "x".repeat(80));
		const host = r.host({}, { dataDir });
		const launched = await host.launch(request(r, { harness: dim }), () => {});
		await host.dispose();
		expect(launched.ok).toBe(false);
		if (!launched.ok) expect(launched.error).toContain("use a shorter dataDir");
	});
});
