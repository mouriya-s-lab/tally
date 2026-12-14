import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PreparedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { YAML } from "bun";
import { defaultSeatProfile, MINIMAL_ROLE_TOOLS, parseSeatProfile, type ResolvedSeatProfile } from "../src/domain/profile.ts";
import { routeSeat } from "../src/domain/routing.ts";
import type { AskSource } from "../src/domain/triage.ts";
import { encodeWorkflow, parseWorkflow, type SeatOptions } from "../src/domain/workflow.ts";
import { profileSession, type SeatSessionInputs, seatSettingsSource } from "../src/ports/host.ts";
import { type CommandRunner, createTernOmpHost, profileArgs, type SeatLaunch, settingsAllowedTools } from "../src/ports/tern-omp-host.ts";

const ASK = "/plugins/omp-ask-ng/index.ts";
const WORKFLOW_PROFILE: ResolvedSeatProfile = { profile: { kind: "minimal" }, source: "workflow" };
const SOURCE: AskSource = { seat: { ticketId: "T1", role: "owner", revision: 1 }, seatKind: "work", guardians: true };

function meta(value: Readonly<Record<string, unknown>>): string {
	return `Deliver it.\n\n<!-- dispatch:meta ${JSON.stringify(value)} -->`;
}

function route(seat: "work" | "judge", contract: string | null, options: SeatOptions = {}, fallback = WORKFLOW_PROFILE) {
	const routed = routeSeat({
		seat,
		agent: "dispatch-owner",
		options,
		contract,
		defaults: { seat: { kind: "omp-tern" } },
		defaultProfile: fallback,
	});
	if (!routed.ok) throw new Error(JSON.stringify(routed.error));
	return routed.value.profile;
}

describe("seat profile grammar", () => {
	test("shorthands and kind mappings parse, and each kind refuses fields that belong to another kind", () => {
		expect(parseSeatProfile("minimal", "p")).toEqual({ ok: true, value: { kind: "minimal" } });
		expect(parseSeatProfile("default", "p")).toEqual({ ok: true, value: { kind: "default" } });
		const named = { kind: "named", name: "work.seat", config: ["~/seat.yml"], tools: ["read", "bash"], skills: ["git-*"] } as const;
		expect(parseSeatProfile(named, "p")).toEqual({ ok: true, value: named });
		expect(parseSeatProfile("named", "p")).toMatchObject({ ok: false, error: { path: "p" } });
		expect(parseSeatProfile({ kind: "default", tools: ["read"] }, "p")).toMatchObject({ ok: false, error: { path: "p.tools" } });
		expect(parseSeatProfile({ kind: "minimal", name: "work" }, "p")).toMatchObject({ ok: false, error: { path: "p.name" } });
		expect(parseSeatProfile({ kind: "minimal", tools: ["read,bash"] }, "p")).toMatchObject({ ok: false, error: { path: "p.tools[0]" } });
		expect(parseSeatProfile({ kind: "minimal", skills: ["git-*", "git-*"] }, "p")).toMatchObject({
			ok: false,
			error: { path: "p.skills[1]", reason: "repeats git-*" },
		});
		expect(parseSeatProfile({ kind: "named", name: "../work" }, "p")).toMatchObject({ ok: false, error: { path: "p.name" } });
	});

	test("workflow, work state, judge state and judge entry profiles survive the encode and parse round trip", async () => {
		const base = await Bun.file(new URL("../src/default-workflow.yml", import.meta.url)).text();
		const text = base
			.replace("seatProfile: minimal", "seatProfile: {kind: named, name: rotation}")
			.replace(
				"      agent: dispatch-owner\n",
				"      agent: dispatch-owner\n      profile: {kind: minimal, tools: [read, edit, bash], skills: []}\n",
			)
			.replace(
				"      subject: pullRequest\n      judges:\n        - role: review",
				"      subject: pullRequest\n      profile: default\n      judges:\n        - role: review",
			)
			.replace(
				"        - role: accept\n          agent: dispatch-reviewer\n",
				"        - role: accept\n          agent: dispatch-reviewer\n          profile: {kind: minimal, extensions: [~/review.ts]}\n",
			);
		const parsed = parseWorkflow(YAML.parse(text));
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
		const workflow = parsed.value;
		expect(workflow.seatProfile).toEqual({ kind: "named", name: "rotation" });
		expect(workflow.ticket.states.Coding).toMatchObject({ profile: { kind: "minimal", tools: ["read", "edit", "bash"], skills: [] } });
		expect(workflow.ticket.states.Reviewing).toMatchObject({
			profile: { kind: "default" },
			judges: [{ role: "review" }, { role: "accept", profile: { kind: "minimal", extensions: ["~/review.ts"] } }],
		});
		expect(parseWorkflow(encodeWorkflow(workflow))).toEqual({ ok: true, value: workflow });
		const nameless = text.replace("profile: {kind: minimal, tools: [read, edit, bash], skills: []}", "profile: {kind: named}");
		expect(parseWorkflow(YAML.parse(nameless))).toMatchObject({ ok: false, error: { path: "ticket.states.Coding.profile.name" } });
	});
});

describe("seat profile precedence", () => {
	test("dispatch:meta outranks the state, which outranks the workflow, which outranks the preset default", () => {
		expect(defaultSeatProfile({})).toEqual({ profile: { kind: "minimal" }, source: "preset" });
		expect(defaultSeatProfile({ workflowPreset: "single-node" })).toEqual({ profile: { kind: "default" }, source: "preset" });
		expect(defaultSeatProfile({ workflowPreset: "single-node", seatProfile: { kind: "minimal" } })).toEqual(WORKFLOW_PROFILE);

		const state: SeatOptions = { profile: { kind: "default" } };
		expect(route("work", null)).toEqual(WORKFLOW_PROFILE);
		expect(route("work", "Deliver it.", state)).toEqual({ profile: { kind: "default" }, source: "state" });
		const contract = meta({ profile: { kind: "named", name: "work" }, judge: { profile: "minimal" } });
		expect(route("work", contract, state)).toEqual({ profile: { kind: "named", name: "work" }, source: "meta" });
		expect(route("judge", contract, state)).toEqual({ profile: { kind: "minimal" }, source: "meta" });
		expect(route("judge", meta({ profile: "default" }), {}, { profile: { kind: "minimal" }, source: "preset" })).toEqual({
			profile: { kind: "minimal" },
			source: "preset",
		});
	});

	test("an invalid dispatch:meta profile refuses the route instead of falling back", () => {
		const routed = routeSeat({
			seat: "work",
			agent: "dispatch-owner",
			options: {},
			contract: meta({ profile: { kind: "named", name: "work", extensions: ["x.ts"] } }),
			defaults: { seat: { kind: "omp-tern" } },
			defaultProfile: WORKFLOW_PROFILE,
		});
		expect(routed).toMatchObject({ ok: false, error: { kind: "invalidMeta", errors: [{ kind: "invalidProfile" }] } });
	});
});

describe("in-process seat sessions per profile", () => {
	const skill = (name: string): Skill => ({
		name,
		description: name,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		source: "user",
	});
	const prepared = (path: string): PreparedExtension => ({ path, resolvedPath: path, factory: null, error: null });
	const seat: SeatSessionInputs = {
		agentTools: undefined,
		handoffTools: ["dispatch_submit", "dispatch_escalate"],
		skills: [skill("git-commit"), skill("review-pr"), skill("subagent-swarm")],
		extensions: [prepared("/ext/dispatch/index.ts"), prepared("/ext/swarm/index.ts")],
		extensionPaths: ["/ext/dispatch/index.ts", "/ext/swarm/index.ts"],
	};
	const native = {
		toolNames: undefined,
		options: { preloadedPreparedExtensions: seat.extensions, preloadedExtensionPaths: [...seat.extensionPaths] },
	};

	test("default, a bare minimal and a bare named profile keep the full native v0.5.0 seat session", () => {
		for (const profile of [{ kind: "default" }, { kind: "minimal" }, { kind: "named", name: "work" }] as const)
			expect(profileSession(profile, seat)).toEqual({ ok: true, value: native });
		const agentTools = ["read", "task", "wait", "dispatch_submit", "dispatch_escalate"];
		expect(profileSession({ kind: "minimal" }, { ...seat, agentTools })).toEqual({ ok: true, value: { ...native, toolNames: agentTools } });
	});

	test("explicit minimal or named fields narrow tools, skills and extensions while keeping the handoff tools", () => {
		expect(
			profileSession(
				{ kind: "minimal", tools: ["read", "bash"], skills: ["git-*"], extensions: ["/ext/dispatch/index.ts"] },
				{ ...seat, agentTools: ["read", "task", "dispatch_submit"] },
			),
		).toEqual({
			ok: true,
			value: {
				toolNames: ["read", "bash", "dispatch_submit", "dispatch_escalate"],
				options: { skills: [skill("git-commit")], preloadedPreparedExtensions: [prepared("/ext/dispatch/index.ts")] },
			},
		});
		expect(profileSession({ kind: "minimal", skills: [] }, seat)).toEqual({
			ok: true,
			value: { ...native, options: { skills: [], ...native.options } },
		});
		expect(profileSession({ kind: "named", name: "review", tools: ["read"], skills: ["review-*"] }, seat)).toEqual({
			ok: true,
			value: { toolNames: ["read", "dispatch_submit", "dispatch_escalate"], options: { skills: [skill("review-pr")], ...native.options } },
		});
		expect(profileSession({ kind: "minimal", extensions: ["/ext/unloaded.ts"] }, seat)).toEqual({
			ok: false,
			error:
				"omp-inproc seats keep only extensions the coordinator already loaded; /ext/unloaded.ts is not loaded, so run this seat on omp-tern",
		});
	});

	test("a named profile reads its own agent directory and config overlays, and a missing profile is refused", async () => {
		const profiles = await mkdtemp("/tmp/omp-dispatch-named-");
		const root = (name: string) => join(profiles, name);
		try {
			expect(await seatSettingsSource({ kind: "minimal" }, root)).toEqual({ kind: "coordinator" });
			await expect(seatSettingsSource({ kind: "named", name: "work" }, root)).rejects.toThrow(
				`The named seat profile work does not exist at ${root("work")}; create it with omp --profile=work`,
			);
			await Bun.write(join(root("work"), "agent", "config.yml"), "{}\n");
			expect(await seatSettingsSource({ kind: "named", name: "work", config: ["~/seat.yml", "/etc/omp/seat.yml"] }, root)).toEqual({
				kind: "named",
				agentDir: join(root("work"), "agent"),
				configFiles: [join(homedir(), "seat.yml"), "/etc/omp/seat.yml"],
			});
		} finally {
			await rm(profiles, { recursive: true, force: true });
		}
	});
});

describe("omp argv per seat profile", () => {
	test("minimal isolates the seat to its role tools, the handoff tools, no discovered skills and explicit extensions only", () => {
		expect(profileArgs({ profile: { kind: "minimal" }, seat: "work" }, [ASK], MINIMAL_ROLE_TOOLS.work, undefined)).toEqual([
			"--no-extensions",
			"--extension",
			ASK,
			"--no-skills",
			"--tools=read,edit,write,bash,grep,glob,find,ast_edit,lsp,todo,wait,ask,dispatch_seat,dispatch_submit,dispatch_escalate",
		]);
		expect(
			profileArgs(
				{ profile: { kind: "minimal", tools: ["read", "bash"], skills: ["review-*"], extensions: ["~/ext/a.ts"] }, seat: "judge" },
				[ASK],
				MINIMAL_ROLE_TOOLS.judge,
				undefined,
			),
		).toEqual([
			"--no-extensions",
			"--extension",
			ASK,
			"--extension",
			join(homedir(), "ext/a.ts"),
			"--skills=review-*",
			"--tools=read,bash,dispatch_seat,dispatch_verdict,dispatch_escalate",
		]);
	});

	test("named maps to omp --profile and keeps the handoff tools when it restricts tools; default adds nothing", () => {
		expect(
			profileArgs(
				{
					profile: { kind: "named", name: "work", config: ["/etc/omp/seat.yml"], tools: ["read", "dispatch_submit"], skills: [] },
					seat: "work",
				},
				[ASK],
				[],
				undefined,
			),
		).toEqual([
			"--profile=work",
			"--config=/etc/omp/seat.yml",
			"--extension",
			ASK,
			"--tools=read,dispatch_submit,dispatch_seat,dispatch_escalate",
			"--no-skills",
		]);
		expect(profileArgs({ profile: { kind: "named", name: "work" }, seat: "judge" }, [ASK], [], undefined)).toEqual([
			"--profile=work",
			"--extension",
			ASK,
		]);
		expect(profileArgs({ profile: { kind: "default" }, seat: "work" }, [ASK], [], undefined)).toEqual([]);
	});

	test("default and minimal seats run under the coordinator's omp profile, a named profile replaces it", () => {
		expect(profileArgs({ profile: { kind: "default" }, seat: "work" }, [ASK], [], "tally")).toEqual(["--profile=tally"]);
		expect(profileArgs(undefined, [ASK], [], "tally")).toEqual(["--profile=tally"]);
		expect(profileArgs({ profile: { kind: "minimal" }, seat: "judge" }, [ASK], MINIMAL_ROLE_TOOLS.judge, "tally")).toEqual([
			"--profile=tally",
			"--no-extensions",
			"--extension",
			ASK,
			"--no-skills",
			"--tools=read,bash,grep,glob,find,lsp,todo,wait,ask,dispatch_seat,dispatch_verdict,dispatch_escalate",
		]);
		expect(profileArgs({ profile: { kind: "named", name: "work" }, seat: "judge" }, [ASK], [], "tally")).toEqual([
			"--profile=work",
			"--extension",
			ASK,
		]);
	});

	test("minimal role tools that the seat settings turn off never reach --tools, which omp would reject", async () => {
		const dir = await mkdtemp("/tmp/omp-dispatch-tools-");
		try {
			const settings = await Settings.loadReadOnly({
				cwd: dir,
				agentDir: join(dir, "agent"),
				overrides: { "lsp.enabled": false, "todo.enabled": false, "find.enabled": "auto" },
			});
			const tools = await settingsAllowedTools(settings, dir, MINIMAL_ROLE_TOOLS.work);
			expect(tools).not.toContain("lsp");
			expect(tools).not.toContain("todo");
			expect(tools).not.toContain("find");
			expect(tools).toEqual(expect.arrayContaining(["read", "edit", "write", "bash", "wait"]));
			const on = await settingsAllowedTools(
				await Settings.loadReadOnly({ cwd: dir, agentDir: join(dir, "agent"), overrides: { "find.enabled": "on" } }),
				dir,
				MINIMAL_ROLE_TOOLS.work,
			);
			expect(on).toEqual(expect.arrayContaining(["find", "lsp", "todo"]));
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	describe("Tern launch", () => {
		let dir = "";
		beforeEach(async () => {
			dir = await mkdtemp("/tmp/omp-dispatch-profile-");
		});
		afterEach(async () => {
			await rm(dir, { recursive: true, force: true });
		});

		const harness = () => {
			const calls: string[][] = [];
			const run: CommandRunner = async (argv) => {
				calls.push([...argv]);
				const stdout = argv[1] === "new" ? { session: 1, block: 2 } : { panes: [], sessions: [] };
				return { exitCode: 0, stdout: JSON.stringify(stdout), stderr: "" };
			};
			return { calls, run };
		};
		const launch = (profile: SeatLaunch["profile"]): SeatLaunch => ({
			name: "T1-owner",
			cwd: dir,
			promptFile: null,
			source: SOURCE,
			extensions: ["/opt/dispatch/index.ts"],
			...(profile ? { profile } : {}),
		});

		test("a profile whose ask-solver plugin cannot be resolved never reaches tern", async () => {
			const fake = harness();
			const host = createTernOmpHost({
				run: fake.run,
				settleMs: 0,
				askSolverExtensions: async () => ({ ok: false, error: "omp-ask-ng is not enabled" }),
			});
			expect(await host.start(launch({ profile: { kind: "named", name: "work" }, seat: "work" }))).toEqual({
				ok: false,
				error: { kind: "profileUnavailable", reason: "omp-ask-ng is not enabled" },
			});
			expect(fake.calls).toEqual([]);
		});
	});
});
