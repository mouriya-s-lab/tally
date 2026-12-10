import type { z } from "@oh-my-pi/omptype/zod";
import { tr } from "../../omomp-shared/i18n.ts";
import type { Result } from "../domain/model.ts";
import { readCoordinatorSettings } from "../ports/runtime-settings.ts";
import type { Runner } from "./exec.ts";
import { launchTern, ternSpec } from "./tern.ts";

export const frontendSpec = ternSpec;
export type FrontendSpec = z.infer<typeof frontendSpec>;

export type CoordinatorProgram = "omp" | "daemon";
export type CoordinatorTarget = { reference: string; cwd: string; program: CoordinatorProgram };
export type ProgramResolver = (cwd: string) => Promise<Result<CoordinatorProgram, string>>;

export type LaunchOutcome = { kind: "launched" } | { kind: "existing"; detail: string } | { kind: "frontendFailed"; output: string };

function startFrontend(spec: FrontendSpec, target: CoordinatorTarget, exec: Runner): Promise<LaunchOutcome> {
	switch (spec.kind) {
		case "tern":
			return launchTern(target, exec);
	}
}

export async function configuredProgram(cwd: string): Promise<Result<CoordinatorProgram, string>> {
	const settings = await readCoordinatorSettings(cwd);
	return settings.ok ? { ok: true, value: settings.value.hub ? "daemon" : "omp" } : settings;
}

const queued = new Map<string, Promise<void>>();

export function launchFrontend(
	spec: FrontendSpec,
	target: { reference: string; cwd: string },
	exec: Runner,
	program: ProgramResolver = configuredProgram,
): Promise<LaunchOutcome> {
	const launch = (queued.get(target.reference) ?? Promise.resolve()).then(async (): Promise<LaunchOutcome> => {
		const resolved = await program(target.cwd);
		if (!resolved.ok)
			return { kind: "frontendFailed", output: `${tr("Dispatch settings are invalid", "调度设置无效")}: ${resolved.error}` };
		return startFrontend(spec, { reference: target.reference, cwd: target.cwd, program: resolved.value }, exec);
	});
	const settled = launch.then(
		() => undefined,
		() => undefined,
	);
	queued.set(target.reference, settled);
	void settled.then(() => {
		if (queued.get(target.reference) === settled) queued.delete(target.reference);
	});
	return launch;
}
