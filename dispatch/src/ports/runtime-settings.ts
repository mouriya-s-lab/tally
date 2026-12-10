import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { describeHarnessError, type HarnessSpec, type HubHarnessSpec, parseHarnessChoice, parseHubHarness } from "../domain/harness.ts";
import type { Repo, Result } from "../domain/model.ts";
import { parseWorkflowPreset, WORKFLOW_PRESETS, type WorkflowPreset } from "../domain/profile.ts";
import type { WorkflowError } from "./contracts.ts";

export type RuntimeSettings = { dataDir: string; intervalSeconds: number; meerkat: string | null };
export type HubSettings = { readonly harness: HubHarnessSpec; readonly model: string | null; readonly effort: string | null };
export type RepoWorkspace = { readonly repo: Repo; readonly path: string };
export type CoordinatorSettings = {
	readonly hub: HubSettings | null;
	readonly seat: HarnessSpec | null;
	readonly workspaces: readonly RepoWorkspace[];
};

const REPO_KEY = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)$/;

function optionalText(raw: Readonly<Record<string, unknown>>, key: string): Result<string | null, string> {
	const value = raw[key] ?? "";
	if (typeof value !== "string") return { ok: false, error: `omp-dispatch.${key} must be a string, not ${JSON.stringify(value)}` };
	return { ok: true, value: value.trim() || null };
}

export function parseSeatHarness(value: string): Result<HarnessSpec, string> {
	const [kind, runtime, ...rest] = value.split(":");
	if (rest.length) return { ok: false, error: `${JSON.stringify(value)} is not omp-inproc, omp-tern or oar:<runtime>` };
	const parsed = parseHarnessChoice(kind, runtime);
	if (!parsed.ok) return { ok: false, error: `${JSON.stringify(value)}: ${describeHarnessError(parsed.error)}` };
	return parsed.value ? { ok: true, value: parsed.value } : { ok: false, error: "a seat harness is required" };
}

export function parseRepoWorkspaces(value: string, home: string): Result<RepoWorkspace[], string> {
	const workspaces: RepoWorkspace[] = [];
	for (const entry of value.split(",").map((item) => item.trim())) {
		if (!entry) continue;
		const split = entry.indexOf("=");
		const key = split < 0 ? entry : entry.slice(0, split).trim();
		const target = split < 0 ? "" : entry.slice(split + 1).trim();
		const match = REPO_KEY.exec(key);
		if (!match || !target) return { ok: false, error: `repoWorkspaces entry ${JSON.stringify(entry)} is not owner/repo=/absolute/path` };
		const path = target === "~" ? home : target.startsWith("~/") ? join(home, target.slice(2)) : target;
		if (!isAbsolute(path)) return { ok: false, error: `repoWorkspaces path ${JSON.stringify(target)} must be absolute or start with ~/` };
		const repo = { owner: match[1]!, name: match[2]! };
		if (workspaces.some((item) => sameRepo(item.repo, repo))) return { ok: false, error: `repoWorkspaces names ${key} twice` };
		workspaces.push({ repo, path: resolve(path) });
	}
	return { ok: true, value: workspaces };
}

function sameRepo(a: Repo, b: Repo): boolean {
	return a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase();
}

export function workspaceFor(workspaces: readonly RepoWorkspace[], repo: Repo): string | null {
	return workspaces.find((item) => sameRepo(item.repo, repo))?.path ?? null;
}

export function parseCoordinatorSettings(raw: Readonly<Record<string, unknown>>, home: string): Result<CoordinatorSettings, string> {
	const fields = ["hubHarness", "hubRuntime", "hubModel", "hubEffort", "defaultSeatHarness", "repoWorkspaces"] as const;
	const values: Partial<Record<(typeof fields)[number], string | null>> = {};
	for (const field of fields) {
		const read = optionalText(raw, field);
		if (!read.ok) return read;
		values[field] = read.value;
	}
	const { hubHarness, hubRuntime, hubModel, hubEffort, defaultSeatHarness, repoWorkspaces } = values;
	let hub: HubSettings | null = null;
	if (hubHarness) {
		const parsed = parseHubHarness(hubHarness, hubRuntime ?? undefined);
		if (!parsed.ok) return { ok: false, error: `omp-dispatch.hubHarness/hubRuntime: ${describeHarnessError(parsed.error)}` };
		const harness: HubHarnessSpec =
			parsed.value.kind === "oar"
				? { ...parsed.value, ...(hubModel ? { model: hubModel } : {}), ...(hubEffort ? { effort: hubEffort } : {}) }
				: parsed.value;
		hub = { harness, model: hubModel ?? null, effort: hubEffort ?? null };
	} else if (hubRuntime || hubModel || hubEffort)
		return { ok: false, error: "omp-dispatch.hubRuntime, hubModel and hubEffort need omp-dispatch.hubHarness" };
	let seat: HarnessSpec | null = null;
	if (defaultSeatHarness) {
		const parsed = parseSeatHarness(defaultSeatHarness);
		if (!parsed.ok) return { ok: false, error: `omp-dispatch.defaultSeatHarness: ${parsed.error}` };
		seat = parsed.value;
	}
	const workspaces = parseRepoWorkspaces(repoWorkspaces ?? "", home);
	if (!workspaces.ok) return { ok: false, error: `omp-dispatch.${workspaces.error}` };
	return { ok: true, value: { hub, seat, workspaces: workspaces.value } };
}

export async function readCoordinatorSettings(cwd: string): Promise<Result<CoordinatorSettings, string>> {
	return parseCoordinatorSettings(await getPluginSettings("omp-dispatch", cwd), homedir());
}

const DEFAULT_INTERVAL_SECONDS = 120;
const MAX_INTERVAL_SECONDS = 2_147_483;

function pick(
	raw: Readonly<Record<string, unknown>>,
	env: Readonly<Record<string, string | undefined>>,
	key: string,
	variable: string,
): { source: string; value: unknown } {
	const fromEnv = env[variable];
	return fromEnv !== undefined ? { source: variable, value: fromEnv } : { source: `omp-dispatch.${key}`, value: raw[key] };
}

function invalid(picked: { source: string; value: unknown }, expected: string): { ok: false; error: string } {
	return { ok: false, error: `${picked.source} must be ${expected}, not ${JSON.stringify(picked.value)}` };
}

function wholeSeconds(value: unknown): number | null {
	const number = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : null;
	return number !== null && Number.isSafeInteger(number) && number >= 1 && number <= MAX_INTERVAL_SECONDS ? number : null;
}

export function parseRuntimeSettings(
	raw: Readonly<Record<string, unknown>>,
	env: Readonly<Record<string, string | undefined>>,
	cwd: string,
	defaultDataDir: string,
): Result<RuntimeSettings, string> {
	const data = pick(raw, env, "dataDir", "OMP_DISPATCH_DIR");
	const dataDir = data.value ?? defaultDataDir;
	if (typeof dataDir !== "string" || !dataDir.trim()) return invalid(data, "a nonempty path");
	const interval = pick(raw, env, "recomputeIntervalSeconds", "OMP_DISPATCH_RECOMPUTE_SECONDS");
	const intervalSeconds = wholeSeconds(interval.value ?? DEFAULT_INTERVAL_SECONDS);
	if (intervalSeconds === null) return invalid(interval, `whole seconds from 1 to ${MAX_INTERVAL_SECONDS}`);
	const meerkat = pick(raw, env, "meerkatConfigDir", "OMP_DISPATCH_MEERKAT_CONFIG");
	const meerkatDir = meerkat.value ?? "";
	if (typeof meerkatDir !== "string") return invalid(meerkat, "a path string");
	return {
		ok: true,
		value: { dataDir: resolve(cwd, dataDir), intervalSeconds, meerkat: meerkatDir.trim() ? resolve(cwd, meerkatDir.trim()) : null },
	};
}

export type WorkflowSelection =
	| { readonly kind: "file"; readonly file: string }
	| { readonly kind: "preset"; readonly preset: WorkflowPreset }
	| { readonly kind: "dataDir" };

export function parseWorkflowSelection(
	raw: Readonly<Record<string, unknown>>,
	env: Readonly<Record<string, string | undefined>>,
	override: WorkflowPreset | null,
): Result<WorkflowSelection, WorkflowError> {
	if (override) return { ok: true, value: { kind: "preset", preset: override } };
	const candidates = [
		{ kind: "file", value: env.OMP_DISPATCH_WORKFLOW },
		{ kind: "preset", value: env.OMP_DISPATCH_WORKFLOW_PRESET },
		{ kind: "file", value: raw.workflowFile },
		{ kind: "preset", value: raw.workflowPreset },
	] as const;
	for (const candidate of candidates) {
		if (candidate.value === undefined) continue;
		if (candidate.kind === "file") {
			if (typeof candidate.value !== "string" || !candidate.value.trim())
				return { ok: false, error: { source: "omp-dispatch.workflowFile", reason: "Dispatch workflowFile must be a nonempty string" } };
			return { ok: true, value: { kind: "file", file: candidate.value } };
		}
		if (candidate.value === "") continue;
		const preset = parseWorkflowPreset(candidate.value);
		if (!preset)
			return {
				ok: false,
				error: {
					source: "omp-dispatch.workflowPreset",
					reason: `Dispatch workflowPreset must be one of ${WORKFLOW_PRESETS.join(", ")}, not ${JSON.stringify(candidate.value)}`,
				},
			};
		return { ok: true, value: { kind: "preset", preset } };
	}
	return { ok: true, value: { kind: "dataDir" } };
}

export async function readRuntimeSettings(cwd: string): Promise<Result<RuntimeSettings, string>> {
	return parseRuntimeSettings(await getPluginSettings("omp-dispatch", cwd), process.env, cwd, join(getAgentDir(), "omp-dispatch"));
}
