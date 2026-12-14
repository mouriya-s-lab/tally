import { existsSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "@oh-my-pi/omptype/zod";
import { getProfileRootDir, setProfile } from "@oh-my-pi/pi-utils";
import { tr } from "../../omomp-shared/i18n.ts";
import type { Result } from "../domain/model.ts";
import { type Runner, run } from "./exec.ts";

export const TALLY_PROFILE = "tally";
export const ASK_SOLVER_SOURCE = "https://github.com/oh-my-omp/omp-ask-ng#release";
export const DISPATCH_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const REPOSITORY_SKILLS = join(dirname(DISPATCH_ROOT), "skills");
const INSTALL_TIMEOUT_MS = 300_000;

export type ProfileInstall = { readonly root: string; readonly dispatch: string; readonly skills: readonly string[] };
export type ProfileState = {
	readonly root: string;
	readonly dispatch: string | null;
	readonly askSolver: boolean;
	readonly skills: readonly string[];
};
export type ProfileSources = { readonly skillsRoot: string; readonly installedSkills: string };

const DEFAULT_SOURCES: ProfileSources = { skillsRoot: REPOSITORY_SKILLS, installedSkills: join(homedir(), ".agents", "skills") };

const pluginList = z.object({ npm: z.array(z.object({ name: z.string(), path: z.string() })) });
const includeSkills = z.object({ value: z.array(z.string()) });

export function activateTallyProfile(): void {
	setProfile(TALLY_PROFILE);
}

export async function repositorySkills(skillsRoot: string): Promise<string[]> {
	const entries = await readdir(skillsRoot, { withFileTypes: true });
	return entries
		.filter((entry) => entry.isDirectory() && existsSync(join(skillsRoot, entry.name, "SKILL.md")))
		.map((entry) => entry.name)
		.sort();
}

async function omp(exec: Runner, args: readonly string[]): Promise<Result<string, string>> {
	const result = await exec("omp", ["--profile", TALLY_PROFILE, ...args], { timeoutMs: INSTALL_TIMEOUT_MS });
	return result.code === 0
		? { ok: true, value: result.stdout }
		: { ok: false, error: `omp --profile ${TALLY_PROFILE} ${args.join(" ")}: ${result.stderr.trim() || result.stdout.trim()}` };
}

export async function installTallyProfile(
	exec: Runner = run,
	sources: ProfileSources = DEFAULT_SOURCES,
): Promise<Result<ProfileInstall, string>> {
	const skills = await repositorySkills(sources.skillsRoot);
	const missing = skills.filter((name) => !existsSync(join(sources.installedSkills, name, "SKILL.md")));
	if (missing.length)
		return {
			ok: false,
			error: tr(
				`The tally skills ${missing.join(", ")} are not installed in ${sources.installedSkills}; run the npx skills add command of the repository README first`,
				`tally 的 skill ${missing.join("、")} 未安装在 ${sources.installedSkills}；请先运行仓库 README 里的 npx skills add 命令`,
			),
		};
	for (const args of [
		["plugin", "link", DISPATCH_ROOT],
		["plugin", "install", ASK_SOLVER_SOURCE],
		["config", "set", "skills.includeSkills", JSON.stringify(skills)],
	]) {
		const step = await omp(exec, args);
		if (!step.ok) return step;
	}
	return { ok: true, value: { root: getProfileRootDir(TALLY_PROFILE), dispatch: DISPATCH_ROOT, skills } };
}

export async function tallyProfileState(exec: Runner = run): Promise<Result<ProfileState, string>> {
	const plugins = await omp(exec, ["plugin", "list", "--json"]);
	if (!plugins.ok) return plugins;
	const skills = await omp(exec, ["config", "get", "skills.includeSkills", "--json"]);
	if (!skills.ok) return skills;
	let listed: z.infer<typeof pluginList>;
	let included: z.infer<typeof includeSkills>;
	try {
		listed = pluginList.parse(JSON.parse(plugins.value));
		included = includeSkills.parse(JSON.parse(skills.value));
	} catch (error) {
		return { ok: false, error: `omp --profile ${TALLY_PROFILE}: ${error instanceof Error ? error.message : String(error)}` };
	}
	const dispatch = listed.npm.find((plugin) => plugin.name === "omp-dispatch");
	return {
		ok: true,
		value: {
			root: getProfileRootDir(TALLY_PROFILE),
			dispatch: dispatch && existsSync(dispatch.path) ? realpathSync(dispatch.path) : (dispatch?.path ?? null),
			askSolver: listed.npm.some((plugin) => plugin.name === "omp-ask-ng"),
			skills: included.value,
		},
	};
}

export function describeTallyProfile(state: ProfileState): string {
	const yes = tr("yes", "是"),
		no = tr("no", "否");
	const dispatch =
		state.dispatch === null
			? tr("omp-dispatch: not linked", "omp-dispatch：未链接")
			: tr(
					`omp-dispatch: ${state.dispatch} (this checkout: ${state.dispatch === realpathSync(DISPATCH_ROOT) ? yes : no})`,
					`omp-dispatch：${state.dispatch}（本检出：${state.dispatch === realpathSync(DISPATCH_ROOT) ? yes : no}）`,
				);
	return [
		tr(`omp profile ${TALLY_PROFILE}: ${state.root}`, `omp profile ${TALLY_PROFILE}：${state.root}`),
		dispatch,
		tr(`omp-ask-ng installed: ${state.askSolver ? yes : no}`, `omp-ask-ng 已安装：${state.askSolver ? yes : no}`),
		tr(`skills: ${state.skills.join(", ") || "(all)"}`, `skill：${state.skills.join("、") || "（全部）"}`),
	].join("\n");
}
