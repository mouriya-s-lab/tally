import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseRepo, repoKey } from "../../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY, parsePolicyObject } from "../domain/dsl.ts";
import { mergeAgendaLaunch } from "../domain/issue-meta.ts";
import { normalizeResources, parseResourceSpec, validateResourceScopesAcrossPool } from "../domain/resources.ts";
import {
	type AgendaLaunch,
	type ConductorPolicy,
	EMPTY_LAUNCH,
	type GatewayConfig,
	type HarnessSpec,
	type Result,
} from "../domain/types.ts";
import { parseHarnessSpec } from "../harness/index.ts";
import { type EnvironmentConfigs, mergeEnvironments, parseEnvironments } from "./environments.ts";

export type LauncherConfig = {
	readonly linkPort: number;
	readonly webhookHost: string;
	readonly webhookPort: number;
	readonly githubTrigger: "link" | "label";
	readonly githubTriggerLabels: readonly string[];
	readonly githubTriggerAssociations: readonly string[];
};

export type NotificationsConfig = {
	readonly enabled: boolean;
	readonly webhookUrl: string | null;
	readonly secretEnv: string | null;
	readonly headers: Readonly<Record<string, string>>;
	readonly coalesceWindowSeconds: number;
	readonly cooldownSeconds: number;
	readonly radarIntervalSeconds: number | null;
	readonly radarOwners: readonly string[];
	readonly radarRepos: readonly string[];
	readonly radarStaleMinutes: number;
};

export type ConductorConfig = {
	readonly configPath: string;
	readonly dataDir: string;
	readonly policy: ConductorPolicy;
	readonly launcher: LauncherConfig;
	readonly notifications: NotificationsConfig;
	readonly gateway: GatewayConfig;
	readonly launchDefaults: AgendaLaunch;
	readonly repoResources?: Readonly<Record<string, readonly string[]>>;
	readonly environments: EnvironmentConfigs;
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

export const DEFAULT_NOTIFICATIONS_CONFIG: NotificationsConfig = {
	enabled: false,
	webhookUrl: null,
	secretEnv: null,
	headers: {},
	coalesceWindowSeconds: 15,
	cooldownSeconds: 1800,
	radarIntervalSeconds: null,
	radarOwners: [],
	radarRepos: [],
	radarStaleMinutes: 60,
};

export const DEFAULT_GATEWAY_CONFIG: GatewayConfig = {
	url: "http://127.0.0.1:4000",
	tokenFile: join(homedir(), ".omp", "auth-gateway.token"),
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

export type WorkspaceConductorConfig = {
	readonly configPath: string;
	readonly harness: HarnessSpec | null;
	readonly promptsDir: string | null;
	readonly repos: Readonly<Record<string, string>>;
	readonly env: Readonly<Record<string, string>>;
	readonly autoReplayEvidence?: boolean;
	readonly repoResources: Readonly<Record<string, readonly string[]>>;
	readonly environments: EnvironmentConfigs;
};

export const WORKSPACE_CONFIG_REL_PATH = join(".tally", "conductor.yml");
const WORKSPACE_ALLOWED_KEYS = new Set(["env", "repos", "promptsDir", "harness", "autoReplayEvidence", "repoResources", "environments"]);
const HOST_ONLY_KEYS = new Set(["dataDir", "launcher", "notifications", "gateway"]);

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OWNER_NAME = /^[A-Za-z0-9_.-]+$/;

function parseHttpUrl(raw: unknown, path: string): Result<string | null, string> {
	if (raw === undefined || raw === null) return { ok: true, value: null };
	if (typeof raw !== "string" || raw.trim() === "") {
		return { ok: false, error: `${path} must be a valid http(s) URL` };
	}
	const trimmed = raw.trim();
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return { ok: false, error: `${path} must be a valid http(s) URL` };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { ok: false, error: `${path} must use http:// or https://` };
	}
	return { ok: true, value: trimmed };
}

function parseGatewayConfig(raw: unknown): Result<GatewayConfig, string> {
	if (raw === undefined || raw === null) return { ok: true, value: DEFAULT_GATEWAY_CONFIG };
	if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "gateway must be a mapping of url and tokenFile" };
	const rec = raw as Readonly<Record<string, unknown>>;
	for (const key of Object.keys(rec)) {
		if (key !== "url" && key !== "tokenFile") {
			return {
				ok: false,
				error: `gateway.${key}: unsupported key (allowed: url, tokenFile; the bearer token is read from the file named by gateway.tokenFile)`,
			};
		}
	}
	const url = parseHttpUrl(rec.url, "gateway.url");
	if (!url.ok) return url;
	if (url.value !== null) {
		const parsed = new URL(url.value);
		if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
			return { ok: false, error: "gateway.url must not contain credentials, a query, or a fragment" };
		}
	}
	let tokenFile = DEFAULT_GATEWAY_CONFIG.tokenFile;
	if (rec.tokenFile !== undefined && rec.tokenFile !== null) {
		if (typeof rec.tokenFile !== "string" || rec.tokenFile.trim() === "") {
			return { ok: false, error: "gateway.tokenFile must be a nonempty path" };
		}
		tokenFile = expandPath(rec.tokenFile.trim());
	}
	return {
		ok: true,
		value: { url: url.value === null ? DEFAULT_GATEWAY_CONFIG.url : url.value.replace(/\/+$/, ""), tokenFile },
	};
}

function parseHeadersMap(raw: unknown, path: string): Result<Readonly<Record<string, string>>, string> {
	const headers: Record<string, string> = {};
	if (raw === undefined || raw === null) return { ok: true, value: headers };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: `${path} must be a mapping of header name to string` };
	}
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		const name = k.trim();
		if (name === "" || /[\r\n]/.test(name)) {
			return { ok: false, error: `${path}.${k}: invalid header name` };
		}
		if (typeof v !== "string" || /[\r\n]/.test(v)) {
			return { ok: false, error: `${path}.${k} must be a single-line string` };
		}
		headers[name] = v;
	}
	return { ok: true, value: headers };
}

function parseNotificationsConfig(raw: unknown): Result<NotificationsConfig, string> {
	if (raw === undefined || raw === null) return { ok: true, value: DEFAULT_NOTIFICATIONS_CONFIG };
	if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "notifications must be a mapping" };
	const rec = raw as Record<string, unknown>;

	const webhookUrl = parseHttpUrl(rec.webhookUrl, "notifications.webhookUrl");
	if (!webhookUrl.ok) return webhookUrl;

	let enabled: boolean;
	if (rec.enabled === undefined || rec.enabled === null) {
		enabled = webhookUrl.value !== null;
	} else if (typeof rec.enabled === "boolean") {
		enabled = rec.enabled;
	} else {
		return { ok: false, error: "notifications.enabled must be a boolean" };
	}
	if (enabled && webhookUrl.value === null) {
		return { ok: false, error: "notifications.webhookUrl is required when notifications.enabled is true" };
	}

	let secretEnv: string | null = null;
	if (rec.secretEnv !== undefined && rec.secretEnv !== null) {
		if (typeof rec.secretEnv !== "string" || !ENV_KEY.test(rec.secretEnv.trim())) {
			return { ok: false, error: "notifications.secretEnv must be a valid environment variable name" };
		}
		secretEnv = rec.secretEnv.trim();
	}

	const headers = parseHeadersMap(rec.headers, "notifications.headers");
	if (!headers.ok) return headers;

	const coalesceWindowSeconds =
		rec.coalesceWindowSeconds === undefined || rec.coalesceWindowSeconds === null
			? DEFAULT_NOTIFICATIONS_CONFIG.coalesceWindowSeconds
			: rec.coalesceWindowSeconds;
	if (typeof coalesceWindowSeconds !== "number" || !Number.isFinite(coalesceWindowSeconds) || coalesceWindowSeconds < 0) {
		return { ok: false, error: "notifications.coalesceWindowSeconds must be a non-negative number" };
	}

	const cooldownSeconds =
		rec.cooldownSeconds === undefined || rec.cooldownSeconds === null ? DEFAULT_NOTIFICATIONS_CONFIG.cooldownSeconds : rec.cooldownSeconds;
	if (typeof cooldownSeconds !== "number" || !Number.isFinite(cooldownSeconds) || cooldownSeconds < 0) {
		return { ok: false, error: "notifications.cooldownSeconds must be a non-negative number" };
	}

	let radarIntervalSeconds: number | null = null;
	if (rec.radarIntervalSeconds !== undefined && rec.radarIntervalSeconds !== null) {
		if (typeof rec.radarIntervalSeconds !== "number" || !Number.isInteger(rec.radarIntervalSeconds) || rec.radarIntervalSeconds <= 0) {
			return { ok: false, error: "notifications.radarIntervalSeconds must be a positive integer" };
		}
		radarIntervalSeconds = rec.radarIntervalSeconds;
	}

	const radarOwnersRaw = stringList(rec.radarOwners, "notifications.radarOwners", []);
	if (!radarOwnersRaw.ok) return radarOwnersRaw;
	const radarOwners: string[] = [];
	for (const owner of radarOwnersRaw.value) {
		if (!OWNER_NAME.test(owner)) {
			return { ok: false, error: `notifications.radarOwners: invalid owner "${owner}"` };
		}
		if (!radarOwners.includes(owner)) radarOwners.push(owner);
	}

	const radarReposRaw = stringList(rec.radarRepos, "notifications.radarRepos", []);
	if (!radarReposRaw.ok) return radarReposRaw;
	const radarRepos: string[] = [];
	for (const entry of radarReposRaw.value) {
		const parsed = parseRepo(entry);
		if (parsed === null) {
			return { ok: false, error: `notifications.radarRepos: expected owner/repo, got "${entry}"` };
		}
		const normalized = repoKey(parsed);
		if (!radarRepos.includes(normalized)) radarRepos.push(normalized);
	}

	const radarStaleMinutes =
		rec.radarStaleMinutes === undefined || rec.radarStaleMinutes === null
			? DEFAULT_NOTIFICATIONS_CONFIG.radarStaleMinutes
			: rec.radarStaleMinutes;
	if (typeof radarStaleMinutes !== "number" || !Number.isInteger(radarStaleMinutes) || radarStaleMinutes <= 0) {
		return { ok: false, error: "notifications.radarStaleMinutes must be a positive integer" };
	}

	return {
		ok: true,
		value: {
			enabled,
			webhookUrl: webhookUrl.value,
			secretEnv,
			headers: headers.value,
			coalesceWindowSeconds,
			cooldownSeconds,
			radarIntervalSeconds,
			radarOwners,
			radarRepos,
			radarStaleMinutes,
		},
	};
}

function parseReposMap(raw: unknown, baseDir: string = process.cwd()): Result<Readonly<Record<string, string>>, string> {
	const repos: Record<string, string> = {};
	if (raw === undefined || raw === null) return { ok: true, value: repos };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: "repos must be a mapping of owner/repo to directory path" };
	}
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		const parsed = parseRepo(k);
		if (parsed === null) return { ok: false, error: `repos.${k}: expected owner/repo` };
		if (typeof v !== "string" || v.trim() === "") return { ok: false, error: `repos.${k} must be a nonempty string` };
		repos[repoKey(parsed)] = expandPath(v.trim(), baseDir);
	}
	return { ok: true, value: repos };
}

function parseEnvMap(raw: unknown): Result<Readonly<Record<string, string>>, string> {
	const env: Record<string, string> = {};
	if (raw === undefined || raw === null) return { ok: true, value: env };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: "env must be a mapping of KEY to string" };
	}
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (!ENV_KEY.test(k)) return { ok: false, error: `env.${k}: invalid environment variable name` };
		if (typeof v !== "string") return { ok: false, error: `env.${k} must be a string` };
		env[k] = v;
	}
	return { ok: true, value: env };
}

function parseLaunchDefaults(rec: Readonly<Record<string, unknown>>, configPath: string): Result<AgendaLaunch, string> {
	let workspace: string | null = null;
	if (rec.workspace !== undefined && rec.workspace !== null) {
		if (typeof rec.workspace !== "string" || rec.workspace.trim() === "") {
			return { ok: false, error: "workspace must be a nonempty string" };
		}
		workspace = expandPath(rec.workspace.trim());
	}
	const repos = parseReposMap(rec.repos);
	if (!repos.ok) return repos;
	const env = parseEnvMap(rec.env);
	if (!env.ok) return env;
	return {
		ok: true,
		value: {
			...EMPTY_LAUNCH,
			configPath,
			workspace,
			repos: repos.value,
			env: env.value,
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

export function mergeRepoResources(
	base: Readonly<Record<string, readonly string[]>> | undefined,
	override: Readonly<Record<string, readonly string[]>> | undefined,
): Result<Readonly<Record<string, readonly string[]>>, string> {
	const merged: Record<string, readonly string[]> = {};
	const applySource = (source: Readonly<Record<string, readonly string[]>> | undefined): Result<void, string> => {
		if (source === undefined) return { ok: true, value: undefined };
		for (const [k, v] of Object.entries(source)) {
			const parsedRepo = parseRepo(k);
			if (parsedRepo === null) return { ok: false, error: `repoResources.${k}: expected owner/repo` };
			const normalized = normalizeResources(v);
			if (!normalized.ok) return { ok: false, error: `repoResources.${k}: ${normalized.error}` };
			merged[repoKey(parsedRepo).toLowerCase()] = normalized.value;
		}
		return { ok: true, value: undefined };
	};
	const baseRes = applySource(base);
	if (!baseRes.ok) return baseRes;
	const overrideRes = applySource(override);
	if (!overrideRes.ok) return overrideRes;
	const allResources = Object.values(merged).flat();
	const scopeCheck = validateResourceScopesAcrossPool(allResources);
	if (!scopeCheck.ok) return { ok: false, error: `repoResources: ${scopeCheck.error}` };
	return { ok: true, value: merged };
}

export function applyWorkspaceConfigToLaunch(base: AgendaLaunch, ws: WorkspaceConductorConfig | null): AgendaLaunch {
	if (ws === null) return base;
	return mergeAgendaLaunch(base, {
		harness: ws.harness,
		promptsDir: ws.promptsDir,
		repos: ws.repos,
		env: ws.env,
		...(ws.autoReplayEvidence !== undefined ? { autoReplayEvidence: ws.autoReplayEvidence } : {}),
	});
}

export async function loadWorkspaceConductorConfig(workspaceDir: string): Promise<Result<WorkspaceConductorConfig | null, string>> {
	const resolvedWorkspace = expandPath(workspaceDir);
	const configPath = join(resolvedWorkspace, WORKSPACE_CONFIG_REL_PATH);
	let text: string;
	try {
		text = await readFile(configPath, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return { ok: true, value: null };
		return { ok: false, error: `${configPath}: ${error instanceof Error ? error.message : String(error)}` };
	}
	let raw: unknown = null;
	if (text.trim() !== "") {
		try {
			raw = Bun.YAML.parse(text);
		} catch (error) {
			return { ok: false, error: `${configPath}: invalid YAML: ${error instanceof Error ? error.message : String(error)}` };
		}
	}
	if (raw === undefined || raw === null) {
		return {
			ok: true,
			value: {
				configPath,
				harness: null,
				promptsDir: null,
				repos: {},
				env: {},
				repoResources: {},
				environments: {},
			},
		};
	}
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: `${configPath}: root document must be a mapping` };
	}
	const rec = raw as Readonly<Record<string, unknown>>;
	for (const key of Object.keys(rec)) {
		if (HOST_ONLY_KEYS.has(key)) {
			return { ok: false, error: `${configPath}: host-level key "${key}" is not allowed in workspace config` };
		}
		if (!WORKSPACE_ALLOWED_KEYS.has(key)) {
			return {
				ok: false,
				error: `${configPath}: unsupported workspace config key "${key}" (allowed: ${[...WORKSPACE_ALLOWED_KEYS].join(", ")})`,
			};
		}
	}
	let harness: HarnessSpec | null = null;
	if (rec.harness !== undefined && rec.harness !== null) {
		const parsedHarness = parseHarnessSpec(rec.harness, "harness");
		if (!parsedHarness.ok) return { ok: false, error: `${configPath}: ${parsedHarness.error}` };
		harness = parsedHarness.value;
	}
	let promptsDir: string | null = null;
	if (rec.promptsDir !== undefined && rec.promptsDir !== null) {
		if (typeof rec.promptsDir !== "string" || rec.promptsDir.trim() === "") {
			return { ok: false, error: `${configPath}: promptsDir must be a nonempty string` };
		}
		promptsDir = expandPath(rec.promptsDir.trim(), resolvedWorkspace);
	}
	const repos = parseReposMap(rec.repos, resolvedWorkspace);
	if (!repos.ok) return { ok: false, error: `${configPath}: ${repos.error}` };
	const env = parseEnvMap(rec.env);
	if (!env.ok) return { ok: false, error: `${configPath}: ${env.error}` };
	let autoReplayEvidence: boolean | undefined;
	if (rec.autoReplayEvidence !== undefined && rec.autoReplayEvidence !== null) {
		if (typeof rec.autoReplayEvidence !== "boolean") {
			return { ok: false, error: `${configPath}: autoReplayEvidence must be a boolean` };
		}
		autoReplayEvidence = rec.autoReplayEvidence;
	}
	const repoResources = parseRepoResources(rec.repoResources);
	if (!repoResources.ok) return { ok: false, error: `${configPath}: ${repoResources.error}` };
	const environments = parseEnvironments(rec.environments, "environments");
	if (!environments.ok) return { ok: false, error: `${configPath}: ${environments.error}` };
	return {
		ok: true,
		value: {
			configPath,
			harness,
			promptsDir,
			repos: repos.value,
			env: env.value,
			...(autoReplayEvidence !== undefined ? { autoReplayEvidence } : {}),
			repoResources: repoResources.value,
			environments: environments.value,
		},
	};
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
	const notifications = parseNotificationsConfig(rec.notifications);
	if (!notifications.ok) return { ok: false, error: `${configPath}: ${notifications.error}` };
	const gateway = parseGatewayConfig(rec.gateway);
	if (!gateway.ok) return { ok: false, error: `${configPath}: ${gateway.error}` };
	const launchDefaults = parseLaunchDefaults(rec, configPath);
	if (!launchDefaults.ok) return { ok: false, error: `${configPath}: ${launchDefaults.error}` };
	const repoResources = parseRepoResources(rec.repoResources);
	if (!repoResources.ok) return { ok: false, error: `${configPath}: ${repoResources.error}` };
	const environments = parseEnvironments(rec.environments, "environments");
	if (!environments.ok) return { ok: false, error: `${configPath}: ${environments.error}` };
	return {
		ok: true,
		value: {
			configPath,
			dataDir,
			policy: { ...policy.value, routing: { ...policy.value.routing, promptsDir: resolvedPromptsDir } },
			launcher: launcher.value,
			notifications: notifications.value,
			gateway: gateway.value,
			launchDefaults: launchDefaults.value,
			repoResources: repoResources.value,
			environments: environments.value,
		},
	};
}

export function mergeWorkspaceEnvironments(
	base: EnvironmentConfigs | undefined,
	workspace: WorkspaceConductorConfig | null | undefined,
): EnvironmentConfigs {
	return mergeEnvironments(base, workspace?.environments);
}

export async function loadEffectiveEnvironments(options: {
	readonly environments?: EnvironmentConfigs;
	readonly configPath?: string | null;
	readonly workspaces?: readonly (string | null | undefined)[];
}): Promise<Result<EnvironmentConfigs, string>> {
	let base: EnvironmentConfigs = options.environments ?? {};
	if (options.environments === undefined && options.configPath !== undefined && options.configPath !== null) {
		const loaded = await loadConductorConfig(options.configPath);
		if (!loaded.ok) return loaded;
		base = loaded.value.environments;
	}
	let merged = base;
	for (const workspace of options.workspaces ?? []) {
		if (workspace === undefined || workspace === null) continue;
		const wsLoaded = await loadWorkspaceConductorConfig(workspace);
		if (!wsLoaded.ok) return wsLoaded;
		merged = mergeEnvironments(merged, wsLoaded.value?.environments);
	}
	return { ok: true, value: merged };
}
