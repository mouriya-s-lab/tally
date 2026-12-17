import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseRepo, repoKey } from "../../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY, parsePolicyObject, parseResourceSpec, validateResourceScopesAcrossPool } from "../domain/dsl.ts";
import { type AgendaLaunch, type ConductorPolicy, EMPTY_LAUNCH, type Result } from "../domain/types.ts";

export type LauncherConfig = {
	readonly linkPort: number;
	readonly webhookHost: string;
	readonly webhookPort: number;
	readonly githubTrigger: "link" | "label";
	readonly githubTriggerLabels: readonly string[];
	readonly githubTriggerAssociations: readonly string[];
};

export type ConductorConfig = {
	readonly configPath: string;
	readonly dataDir: string;
	readonly policy: ConductorPolicy;
	readonly launcher: LauncherConfig;
	readonly launchDefaults: AgendaLaunch;
	readonly repoResources?: Readonly<Record<string, readonly string[]>>;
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
};

export function expandPath(raw: string, baseDir: string = process.cwd()): string {
	const expanded = raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
	return isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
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
	return {
		ok: true,
		value: {
			linkPort,
			webhookHost,
			webhookPort,
			githubTrigger: triggerRaw,
			githubTriggerLabels: labels.value,
			githubTriggerAssociations: associations.value,
		},
	};
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseLaunchDefaults(rec: Readonly<Record<string, unknown>>, configPath: string): Result<AgendaLaunch, string> {
	let workspace: string | null = null;
	if (rec.workspace !== undefined && rec.workspace !== null) {
		if (typeof rec.workspace !== "string" || rec.workspace.trim() === "") {
			return { ok: false, error: "workspace must be a nonempty string" };
		}
		workspace = expandPath(rec.workspace.trim());
	}
	const repos: Record<string, string> = {};
	if (rec.repos !== undefined && rec.repos !== null) {
		if (typeof rec.repos !== "object" || Array.isArray(rec.repos)) {
			return { ok: false, error: "repos must be a mapping of owner/repo to directory path" };
		}
		for (const [k, v] of Object.entries(rec.repos as Record<string, unknown>)) {
			const parsed = parseRepo(k);
			if (parsed === null) return { ok: false, error: `repos.${k}: expected owner/repo` };
			if (typeof v !== "string" || v.trim() === "") return { ok: false, error: `repos.${k} must be a nonempty string` };
			repos[repoKey(parsed)] = expandPath(v.trim());
		}
	}
	const env: Record<string, string> = {};
	if (rec.env !== undefined && rec.env !== null) {
		if (typeof rec.env !== "object" || Array.isArray(rec.env)) {
			return { ok: false, error: "env must be a mapping of KEY to string" };
		}
		for (const [k, v] of Object.entries(rec.env as Record<string, unknown>)) {
			if (!ENV_KEY.test(k)) return { ok: false, error: `env.${k}: invalid environment variable name` };
			if (typeof v !== "string") return { ok: false, error: `env.${k} must be a string` };
			env[k] = v;
		}
	}
	return {
		ok: true,
		value: {
			...EMPTY_LAUNCH,
			configPath,
			workspace,
			repos,
			env,
		},
	};
}

function parseRepoResources(raw: unknown): Result<Readonly<Record<string, readonly string[]>>, string> {
	if (raw === undefined || raw === null) return { ok: true, value: {} };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: "repoResources must be a mapping of owner/repo to resource tags" };
	}
	const out: Record<string, string[]> = {};
	const allResources: string[] = [];
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		const parsedRepo = parseRepo(k);
		if (parsedRepo === null) return { ok: false, error: `repoResources.${k}: expected owner/repo` };
		if (!Array.isArray(v)) return { ok: false, error: `repoResources.${k} must be an array of resource tags` };
		const key = repoKey(parsedRepo).toLowerCase();
		const bucket = out[key] ?? [];
		for (let i = 0; i < v.length; i += 1) {
			const entry = v[i];
			if (typeof entry !== "string") return { ok: false, error: `repoResources.${k}[${i}] must be a string` };
			const parsedRes = parseResourceSpec(entry);
			if (!parsedRes.ok) return { ok: false, error: `repoResources.${k}[${i}]: ${parsedRes.error}` };
			if (!bucket.includes(parsedRes.value.raw)) bucket.push(parsedRes.value.raw);
			allResources.push(parsedRes.value.raw);
		}
		out[key] = bucket;
	}
	const scopeCheck = validateResourceScopesAcrossPool(allResources);
	if (!scopeCheck.ok) return { ok: false, error: `repoResources: ${scopeCheck.error}` };
	return { ok: true, value: out };
}

export function defaultResourcesForRepo(
	repoResources: Readonly<Record<string, readonly string[]>> | undefined,
	repo: string,
): readonly string[] {
	if (repoResources === undefined) return [];
	return repoResources[repo.trim().toLowerCase()] ?? [];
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
	let raw: unknown = null;
	if (text !== null && text.trim() !== "") {
		try {
			raw = Bun.YAML.parse(text);
		} catch (error) {
			return { ok: false, error: `${configPath}: invalid YAML: ${error instanceof Error ? error.message : String(error)}` };
		}
	}
	if (raw === undefined) raw = null;
	if (raw !== null && (typeof raw !== "object" || Array.isArray(raw))) {
		return { ok: false, error: `${configPath}: root document must be a mapping` };
	}
	const rec: Readonly<Record<string, unknown>> = raw === null ? {} : (raw as Record<string, unknown>);
	const rawDataDir = process.env.TALLY_CONDUCTOR_DATA_DIR || (typeof rec.dataDir === "string" ? rec.dataDir : undefined);
	const dataDir = rawDataDir ? expandPath(rawDataDir) : DEFAULT_DATA_DIR;
	const policyInput = rec.policy ?? rec;
	const policy = parsePolicyObject(policyInput, DEFAULT_POLICY);
	if (!policy.ok) return { ok: false, error: `${configPath}: ${policy.error}` };
	const resolvedPromptsDir = policy.value.routing.promptsDir !== null ? expandPath(policy.value.routing.promptsDir) : null;
	const launcher = parseLauncherConfig(rec.launcher);
	if (!launcher.ok) return { ok: false, error: `${configPath}: ${launcher.error}` };
	const launchDefaults = parseLaunchDefaults(rec, configPath);
	if (!launchDefaults.ok) return { ok: false, error: `${configPath}: ${launchDefaults.error}` };
	const repoResources = parseRepoResources(rec.repoResources);
	if (!repoResources.ok) return { ok: false, error: `${configPath}: ${repoResources.error}` };
	return {
		ok: true,
		value: {
			configPath,
			dataDir,
			policy: { ...policy.value, routing: { ...policy.value.routing, promptsDir: resolvedPromptsDir } },
			launcher: launcher.value,
			launchDefaults: launchDefaults.value,
			repoResources: repoResources.value,
		},
	};
}
