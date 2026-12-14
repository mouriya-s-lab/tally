import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseRepo, type Repo, sameRepo } from "../../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY, parsePolicyObject } from "../domain/dsl.ts";
import type { ConductorPolicy, Result } from "../domain/types.ts";

export type RepoWorkspace = { readonly repo: Repo; readonly path: string };

export type LauncherConfig = {
	readonly linkPort: number;
	readonly webhookHost: string;
	readonly webhookPort: number;
	readonly githubTrigger: "link" | "label";
	readonly githubTriggerLabels: readonly string[];
	readonly githubTriggerAssociations: readonly string[];
	readonly repoWorkspaces: readonly RepoWorkspace[];
};

export type ConductorConfig = {
	readonly configPath: string;
	readonly dataDir: string;
	readonly policy: ConductorPolicy;
	readonly launcher: LauncherConfig;
};

export const DEFAULT_CONFIG_PATH = join(homedir(), ".config", "tally", "conductor.yml");
export const DEFAULT_DATA_DIR = join(homedir(), ".local", "state", "tally-conductor");
export const DEFAULT_LINK_PORT = 47591;
export const DEFAULT_WEBHOOK_PORT = 47592;

export const DEFAULT_LAUNCHER_CONFIG: LauncherConfig = {
	linkPort: DEFAULT_LINK_PORT,
	webhookHost: "127.0.0.1",
	webhookPort: DEFAULT_WEBHOOK_PORT,
	githubTrigger: "link",
	githubTriggerLabels: [],
	githubTriggerAssociations: ["OWNER", "MEMBER", "COLLABORATOR"],
	repoWorkspaces: [],
};

export function expandPath(raw: string, baseDir: string = process.cwd()): string {
	const expanded = raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
	return isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
}

function parseRepoWorkspaces(raw: unknown): Result<readonly RepoWorkspace[], string> {
	if (raw === undefined || raw === null) return { ok: true, value: [] };
	if (typeof raw === "object" && !Array.isArray(raw)) {
		const out: RepoWorkspace[] = [];
		for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
			const repo = parseRepo(key);
			if (repo === null) return { ok: false, error: `launcher.repoWorkspaces.${key}: invalid owner/repo` };
			if (typeof val !== "string" || val.trim() === "") {
				return { ok: false, error: `launcher.repoWorkspaces.${key}: must be a directory path` };
			}
			out.push({ repo, path: expandPath(val.trim()) });
		}
		return { ok: true, value: out };
	}
	return { ok: false, error: "launcher.repoWorkspaces must be a mapping of owner/repo -> path" };
}

function stringList(raw: unknown, path: string, fallback: readonly string[]): Result<readonly string[], string> {
	if (raw === undefined || raw === null) return { ok: true, value: fallback };
	if (Array.isArray(raw) && raw.every((x) => typeof x === "string" && x.trim() !== "")) {
		return { ok: true, value: (raw as string[]).map((x) => x.trim()) };
	}
	if (typeof raw === "string") {
		return {
			ok: true,
			value: raw
				.split(",")
				.map((s) => s.trim())
				.filter((s) => s !== ""),
		};
	}
	return { ok: false, error: `${path} must be a list of strings` };
}

function parseLauncherConfig(raw: unknown): Result<LauncherConfig, string> {
	if (raw === undefined || raw === null) return { ok: true, value: DEFAULT_LAUNCHER_CONFIG };
	if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "launcher must be a mapping" };
	const rec = raw as Record<string, unknown>;
	const linkPort = rec.linkPort === undefined ? DEFAULT_LINK_PORT : Number(rec.linkPort);
	if (!Number.isInteger(linkPort) || linkPort <= 0 || linkPort > 65535) {
		return { ok: false, error: "launcher.linkPort must be a valid TCP port" };
	}
	const webhookPort = rec.webhookPort === undefined ? DEFAULT_WEBHOOK_PORT : Number(rec.webhookPort);
	if (!Number.isInteger(webhookPort) || webhookPort <= 0 || webhookPort > 65535) {
		return { ok: false, error: "launcher.webhookPort must be a valid TCP port" };
	}
	const webhookHost = typeof rec.webhookHost === "string" && rec.webhookHost.trim() !== "" ? rec.webhookHost.trim() : "127.0.0.1";
	const triggerRaw = rec.githubTrigger ?? "link";
	if (triggerRaw !== "link" && triggerRaw !== "label") {
		return { ok: false, error: `launcher.githubTrigger must be "link" or "label"` };
	}
	const labels = stringList(rec.githubTriggerLabels, "launcher.githubTriggerLabels", []);
	if (!labels.ok) return labels;
	const associations = stringList(
		rec.githubTriggerAssociations,
		"launcher.githubTriggerAssociations",
		DEFAULT_LAUNCHER_CONFIG.githubTriggerAssociations,
	);
	if (!associations.ok) return associations;
	const workspaces = parseRepoWorkspaces(rec.repoWorkspaces);
	if (!workspaces.ok) return workspaces;
	return {
		ok: true,
		value: {
			linkPort,
			webhookHost,
			webhookPort,
			githubTrigger: triggerRaw,
			githubTriggerLabels: labels.value,
			githubTriggerAssociations: associations.value,
			repoWorkspaces: workspaces.value,
		},
	};
}

export function workspaceForRepo(workspaces: readonly RepoWorkspace[], repo: Repo): string | null {
	return workspaces.find((entry) => sameRepo(entry.repo, repo))?.path ?? null;
}

export async function loadConductorConfig(overridePath?: string | null): Promise<Result<ConductorConfig, string>> {
	const configPath = overridePath
		? expandPath(overridePath)
		: process.env.TALLY_CONDUCTOR_CONFIG
			? expandPath(process.env.TALLY_CONDUCTOR_CONFIG)
			: DEFAULT_CONFIG_PATH;
	const text = await readFile(configPath, "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (text === null || text.trim() === "") {
		const envDataDir = process.env.TALLY_CONDUCTOR_DATA_DIR;
		return {
			ok: true,
			value: {
				configPath,
				dataDir: envDataDir ? expandPath(envDataDir) : DEFAULT_DATA_DIR,
				policy: DEFAULT_POLICY,
				launcher: DEFAULT_LAUNCHER_CONFIG,
			},
		};
	}
	let raw: unknown;
	try {
		raw = Bun.YAML.parse(text);
	} catch (error) {
		return { ok: false, error: `${configPath}: invalid YAML: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (raw === null || raw === undefined) {
		return {
			ok: true,
			value: { configPath, dataDir: DEFAULT_DATA_DIR, policy: DEFAULT_POLICY, launcher: DEFAULT_LAUNCHER_CONFIG },
		};
	}
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: `${configPath}: root document must be a mapping` };
	}
	const rec = raw as Record<string, unknown>;
	const rawDataDir = process.env.TALLY_CONDUCTOR_DATA_DIR ?? (typeof rec.dataDir === "string" ? rec.dataDir : undefined);
	const dataDir = rawDataDir ? expandPath(rawDataDir) : DEFAULT_DATA_DIR;
	const policyInput = rec.policy ?? rec;
	const policy = parsePolicyObject(policyInput, DEFAULT_POLICY);
	if (!policy.ok) return { ok: false, error: `${configPath}: ${policy.error}` };
	const resolvedPromptsDir = policy.value.routing.promptsDir !== null ? expandPath(policy.value.routing.promptsDir) : null;
	const launcher = parseLauncherConfig(rec.launcher);
	if (!launcher.ok) return { ok: false, error: `${configPath}: ${launcher.error}` };
	return {
		ok: true,
		value: {
			configPath,
			dataDir,
			policy: { ...policy.value, routing: { ...policy.value.routing, promptsDir: resolvedPromptsDir } },
			launcher: launcher.value,
		},
	};
}
