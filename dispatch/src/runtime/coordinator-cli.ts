#!/usr/bin/env bun
import { hostname } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getActiveProfile } from "@oh-my-pi/pi-utils";
import { tr } from "../../omomp-shared/i18n.ts";
import { harnessFields } from "../domain/harness.ts";
import { parseWorkflowPreset, WORKFLOW_PRESETS } from "../domain/profile.ts";
import { activateTallyProfile } from "../launcher/tally-profile.ts";
import { loadMeerkatConfig, type MeerkatConfig } from "../meerkat/config.ts";
import { createGitHubPort } from "../ports/github.ts";
import { createGuardiansPort } from "../ports/guardians.ts";
import { createProcessPort } from "../ports/process.ts";
import { readCoordinatorSettings, readRuntimeSettings } from "../ports/runtime-settings.ts";
import { packageAgentProfiles } from "../ports/seat-router.ts";
import { createAgendaFiles } from "../ports/state.ts";
import { createTernOmpHost } from "../ports/tern-omp-host.ts";
import { configuredWorkflow } from "../ports/workflow-settings.ts";
import { bareCacheWorkspaces } from "../ports/worktrees.ts";
import { parseCoordinatorFlag } from "./coordinator.ts";
import { CoordinatorDaemon, oarHub, ternOmpHub } from "./coordinator-daemon.ts";

export const COORDINATOR_CLI = fileURLToPath(import.meta.url);
const EXTENSION = fileURLToPath(new URL("../../index.ts", import.meta.url));

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

function option(args: readonly string[], name: string): string | null {
	const index = args.indexOf(name);
	return index >= 0 ? (args[index + 1] ?? null) : null;
}

if (import.meta.main) {
	activateTallyProfile();
	const args = process.argv.slice(2);
	const identity = parseCoordinatorFlag(option(args, "--dispatch") ?? undefined);
	if (!identity.ok)
		fail(
			tr(
				`usage: omp-dispatch-coordinator --dispatch <owner>/<repo>#<number> [--cwd <dir>] [--preset ${WORKFLOW_PRESETS.join("|")}]`,
				`用法：omp-dispatch-coordinator --dispatch <owner>/<repo>#<number> [--cwd <目录>] [--preset ${WORKFLOW_PRESETS.join("|")}]`,
			),
		);
	const presetOption = option(args, "--preset");
	const preset = presetOption === null ? null : parseWorkflowPreset(presetOption);
	if (presetOption !== null && !preset)
		fail(
			tr(
				`--preset must be one of ${WORKFLOW_PRESETS.join(", ")}, not ${JSON.stringify(presetOption)}`,
				`--preset 只能是 ${WORKFLOW_PRESETS.join("、")}，不能是 ${JSON.stringify(presetOption)}`,
			),
		);
	const cwd = resolve(option(args, "--cwd") ?? process.cwd());
	const runtime = await readRuntimeSettings(cwd);
	if (!runtime.ok) fail(`${tr("Dispatch settings are invalid", "调度设置无效")}: ${runtime.error}`);
	const coordinator = await readCoordinatorSettings(cwd);
	if (!coordinator.ok) fail(`${tr("Dispatch settings are invalid", "调度设置无效")}: ${coordinator.error}`);
	const hub = coordinator.value.hub;
	if (!hub) fail(tr("Set omp-dispatch.hubHarness to run the standalone coordinator", "需设置 omp-dispatch.hubHarness 才能运行独立协调者"));
	let meerkat: MeerkatConfig | null = null;
	if (runtime.value.meerkat) {
		const loaded = await loadMeerkatConfig(runtime.value.meerkat);
		if (!loaded.ok) fail(`${tr("Dispatch Meerkat configuration is invalid", "调度 Meerkat 配置无效")}: ${loaded.error}`);
		meerkat = loaded.value;
	}
	const dataDir = runtime.value.dataDir;
	const daemon = await CoordinatorDaemon.start({
		reference: identity.value.reference,
		issue: identity.value.issue,
		cwd,
		dataDir,
		intervalSeconds: runtime.value.intervalSeconds,
		routing: { seat: coordinator.value.seat ?? { kind: "omp-tern" } },
		hubLabel: hub.harness.kind === "oar" ? `oar:${hub.harness.runtime}` : harnessFields({ kind: "omp-tern" }).harness,
		hub:
			hub.harness.kind === "oar"
				? oarHub(hub.harness, cwd)
				: ternOmpHub({ cwd, dataDir, extension: EXTENSION, model: hub.model, effort: hub.effort, ompProfile: getActiveProfile() }),
		github: createGitHubPort({
			meerkat: meerkat
				? {
						owner: meerkat.repos.agenda.project.owner,
						number: meerkat.repos.agenda.project.number,
						statusField: meerkat.project.fields.status.name,
					}
				: null,
		}),
		files: createAgendaFiles(dataDir),
		process: createProcessPort(),
		workflow: () => configuredWorkflow(cwd, dataDir, preset),
		tern: createTernOmpHost({ ompProfile: getActiveProfile() }),
		workspaces: bareCacheWorkspaces(dataDir),
		profiles: packageAgentProfiles(),
		extension: EXTENSION,
		meerkat: meerkat
			? {
					context: {
						host: hostname(),
						pid: process.pid,
						status: { inProgress: meerkat.project.fields.status.options.inProgress, done: meerkat.project.fields.status.options.done },
						ask: {
							defaultTier: meerkat.delivery.defaultTier,
							tierHelp: meerkat.delivery.tierHelp,
							resumePrompt: meerkat.delivery.resumePrompt,
						},
					},
					guardians: createGuardiansPort(meerkat.delivery.guardiansURL),
				}
			: null,
		render: (text) => {
			process.stdout.write(process.stdout.isTTY ? `\x1b[H\x1b[2J${text}` : text);
		},
		onError: (text) => console.error(text),
	});
	const stop = async (code: number) => {
		await daemon.stop();
		process.exit(code);
	};
	process.on("SIGINT", () => void stop(130));
	process.on("SIGTERM", () => void stop(143));
	daemon.run();
	await daemon.whenFinished();
	await stop(0);
}
