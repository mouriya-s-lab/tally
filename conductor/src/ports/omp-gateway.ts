import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type RoutedSelector, routeSelector, type SelectorTarget } from "../../assets/omp/model-routing.ts";
import { GATEWAY_PROVIDER, GATEWAY_TOKEN_FILE_ENV, GATEWAY_URL_ENV, isRecord } from "../../assets/omp/tally-gateway.ts";
import type { GatewayConfig, HarnessSpec, Result } from "../domain/types.ts";
import { gatewayOmpModels } from "./gateway.ts";

type RawRecord = Readonly<Record<string, unknown>>;
type Env = Readonly<Record<string, string | undefined>>;

export type OmpGatewayAccess = {
	readonly extensionPath: string;
	readonly overlayPath: string;
	readonly model: string | null;
	readonly expectedModel: string;
	readonly env: Readonly<Record<string, string>>;
};

type Layer = { readonly path: string; readonly config: RawRecord };
type ConfiguredSelector = { readonly selector: string; readonly path: string };
type SelectorLayer = { readonly path: string; readonly raw: RawRecord };
type ConfiguredSelectors = ReadonlyMap<string, ConfiguredSelector>;

type SeatModels = {
	readonly roles: ConfiguredSelectors;
	readonly agents: ReadonlyMap<string, ConfiguredSelectors>;
	readonly fallbackChains: readonly string[];
	readonly disabledProviders: readonly unknown[];
	readonly customProviders: readonly string[];
	readonly remoteMemoryModel: boolean;
};

const EXTENSION_PATH = fileURLToPath(new URL("../../assets/omp/seat.ts", import.meta.url));
const ACCOUNT_POOL_PATH = fileURLToPath(new URL("../../assets/omp/no-stored-logins.json", import.meta.url));

const AGENT_SELECTORS = ["agentModelOverrides", "agentPrewalk", "agentPrewalkAuto", "agentAdvisor"] as const;
const SWITCH = /^(?:on|off|true|false)$/i;
const ROLES_FOLLOWING_DEFAULT = ["smol", "slow"];

function section(parent: RawRecord, key: string): RawRecord {
	const value = parent[key];
	return isRecord(value) ? value : {};
}

export function profileConfigDir(profile: string, env: Env): string {
	const root = join(env.HOME || homedir(), env.PI_CONFIG_DIR || ".omp");
	if (profile !== "default") return join(root, "profiles", profile, "agent");
	return env.PI_CODING_AGENT_DIR ? resolve(env.PI_CODING_AGENT_DIR) : join(root, "agent");
}

async function readLayer(paths: readonly string[]): Promise<Result<Layer | null, string>> {
	for (const path of paths) {
		let text: string;
		try {
			text = await readFile(path, "utf8");
		} catch (error) {
			if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) continue;
			return { ok: false, error: `${path} cannot be read` };
		}
		try {
			const parsed: unknown = path.endsWith(".json") ? Bun.JSONC.parse(text) : Bun.YAML.parse(text);
			if (parsed === null || parsed === undefined) return { ok: true, value: null };
			if (isRecord(parsed)) return { ok: true, value: { path, config: parsed } };
		} catch {}
		return { ok: false, error: `${path} is not a valid ${path.endsWith(".json") ? "JSON" : "YAML"} mapping` };
	}
	return { ok: true, value: null };
}

async function readLayers(files: ReadonlyArray<readonly string[]>): Promise<Result<readonly Layer[], string>> {
	const layers: Layer[] = [];
	for (const paths of files) {
		const layer = await readLayer(paths);
		if (!layer.ok) return layer;
		if (layer.value !== null) layers.push(layer.value);
	}
	return { ok: true, value: layers };
}

function withoutClearedRoles(layers: ReadonlyArray<SelectorLayer>): readonly SelectorLayer[] {
	const effective: RawRecord = Object.assign({}, ...layers.map(({ raw }) => raw));
	return layers.map(({ path, raw }) => ({
		path,
		raw: Object.fromEntries(Object.entries(raw).filter(([name]) => effective[name] !== null && effective[name] !== "")),
	}));
}

function mergeSelectors(layers: ReadonlyArray<SelectorLayer>, setting: string): Result<Map<string, ConfiguredSelector>, string> {
	const out = new Map<string, ConfiguredSelector>();
	for (const { path, raw } of layers) {
		for (const [name, value] of Object.entries(raw)) {
			if (value === null || value === "") {
				out.delete(name);
			} else if (typeof value === "string") {
				out.set(name, { selector: value, path });
			} else if (Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string")) {
				out.set(name, { selector: value.join(","), path });
			} else if (typeof value === "boolean" && setting !== "modelRoles") {
				out.set(name, { selector: value ? "on" : "off", path });
			} else {
				return { ok: false, error: `${path}: ${setting}.${name} is not a model selector` };
			}
		}
	}
	return { ok: true, value: out };
}

function selectedPreset(stored: readonly Layer[], overlays: readonly Layer[]): { readonly path: string; readonly raw: RawRecord } | null {
	const highestFirst = [...stored, ...overlays].reverse();
	const name = highestFirst.find((layer) => typeof layer.config.modelPreset === "string")?.config.modelPreset;
	if (typeof name !== "string") return null;
	for (const layer of highestFirst) {
		const presets = section(layer.config, "modelPresets");
		if (!Object.hasOwn(presets, name)) continue;
		if (presets[name] !== null)
			return { path: `${layer.path} (model preset "${name}")`, raw: section(section(presets, name), "modelRoles") };
		if (overlays.includes(layer)) return null;
	}
	return null;
}

async function readSeatModels(agentDir: string, cwd: string, env: Env): Promise<Result<SeatModels, string>> {
	const home = env.HOME || homedir();
	const overlayFiles = (env.PI_CONFIG_FILES ?? "").split(delimiter).filter((path) => path !== "");
	const profile = await readLayers([[join(agentDir, "config.yml"), join(agentDir, "config.yaml")]]);
	if (!profile.ok) return profile;
	const repository = await readLayers([[join(cwd, ".omp", "settings.json")], [join(cwd, ".omp", "config.yml")]]);
	if (!repository.ok) return repository;
	const overlays = await readLayers(overlayFiles.map((path) => [resolve(cwd, path.replace(/^~(?=\/|$)/, home))]));
	if (!overlays.ok) return overlays;
	const custom = await readLayer([join(agentDir, "models.yml"), join(agentDir, "models.yaml")]);
	if (!custom.ok) return custom;

	const stored = [...profile.value, ...repository.value];
	const layers = [...stored, ...overlays.value];
	const preset = selectedPreset(stored, overlays.value);
	const rolesIn = (from: readonly Layer[]) => from.map(({ path, config }) => ({ path, raw: section(config, "modelRoles") }));
	const roles = mergeSelectors(
		[
			...rolesIn(profile.value),
			...withoutClearedRoles(rolesIn(repository.value)),
			...(preset === null ? [] : [preset]),
			...rolesIn(overlays.value),
		],
		"modelRoles",
	);
	if (!roles.ok) return roles;
	const agents = new Map<string, ConfiguredSelectors>();
	for (const key of AGENT_SELECTORS) {
		const merged = mergeSelectors(
			layers.map(({ path, config }) => ({ path, raw: section(section(config, "task"), key) })),
			`task.${key}`,
		);
		if (!merged.ok) return merged;
		agents.set(key, merged.value);
	}
	const highestFirst = [...layers].reverse();
	const memory = highestFirst.map(({ config }) => section(config, "mnemopi")).find((settings) => "llmMode" in settings);
	const disabled = highestFirst.find((layer) => Array.isArray(layer.config.disabledProviders))?.config.disabledProviders;
	return {
		ok: true,
		value: {
			roles: roles.value,
			agents,
			fallbackChains: layers.flatMap(({ config }) => Object.keys(section(section(config, "retry"), "fallbackChains"))),
			disabledProviders: Array.isArray(disabled) ? disabled : [],
			customProviders: Object.keys(section(custom.value?.config ?? {}, "providers")),
			remoteMemoryModel: memory?.llmMode === "remote",
		},
	};
}

function resolveTarget(target: SelectorTarget, roles: ReadonlyMap<string, RoutedSelector>): string | null {
	const visited = new Set<string>();
	let current = target;
	while (current.kind === "role") {
		if (visited.has(current.role)) return null;
		visited.add(current.role);
		const configured = roles.get(current.role) ?? (ROLES_FOLLOWING_DEFAULT.includes(current.role) ? roles.get("default") : undefined);
		if (configured === undefined) return null;
		current = configured.first;
	}
	return current.kind === "model" ? current.id : null;
}

function routeAll(
	source: ConfiguredSelectors,
	served: ReadonlySet<string>,
	what: string,
): Result<ReadonlyMap<string, RoutedSelector>, string> {
	const out = new Map<string, RoutedSelector>();
	for (const [name, { selector, path }] of source) {
		if (what !== "model role" && SWITCH.test(selector)) continue;
		const routed = routeSelector(selector, served, `${path}: ${what} "${name}"`);
		if (!routed.ok) return routed;
		out.set(name, routed.value);
	}
	return { ok: true, value: out };
}

const texts = (routed: ReadonlyMap<string, RoutedSelector>): Readonly<Record<string, string>> =>
	Object.fromEntries([...routed].map(([name, selector]) => [name, selector.text]));

export async function prepareOmpGatewayAccess(options: {
	readonly gateway: GatewayConfig;
	readonly harness: Extract<HarnessSpec, { readonly kind: "omp" }>;
	readonly cwd: string;
	readonly sessionDir: string;
	readonly seatId: string;
	readonly env: Env;
}): Promise<Result<OmpGatewayAccess, string>> {
	const { gateway, harness } = options;
	const agentDir = profileConfigDir(harness.profile, options.env);
	const configured = await readSeatModels(agentDir, options.cwd, options.env);
	if (!configured.ok) return { ok: false, error: `omp profile "${harness.profile}": ${configured.error}` };
	const { roles, agents, fallbackChains, disabledProviders, customProviders } = configured.value;
	if (harness.model === undefined && !roles.has("default")) {
		return {
			ok: false,
			error: `omp profile "${harness.profile}" sets no default model role and the harness names no model (set modelRoles.default in ${agentDir} or model on the harness)`,
		};
	}
	if (customProviders.includes(GATEWAY_PROVIDER)) {
		return {
			ok: false,
			error: `omp profile "${harness.profile}" defines its own provider "${GATEWAY_PROVIDER}", a name conductor reserves`,
		};
	}

	const models = await gatewayOmpModels(gateway);
	if (!models.ok) return models;
	const served = models.value;

	const routedRoles = routeAll(roles, served, "model role");
	if (!routedRoles.ok) return routedRoles;
	const routedAgents: Record<string, Readonly<Record<string, string>>> = {};
	for (const [key, configuredAgents] of agents) {
		const routed = routeAll(configuredAgents, served, `task.${key} entry`);
		if (!routed.ok) return routed;
		if (routed.value.size > 0) routedAgents[key] = texts(routed.value);
	}
	const requested = harness.model === undefined ? null : routeSelector(harness.model, served, "omp harness model setting");
	if (requested !== null && !requested.ok) return requested;

	const target: SelectorTarget = requested === null ? { kind: "role", role: "default" } : requested.value.first;
	const expected = resolveTarget(target, routedRoles.value);
	if (expected === null) {
		return {
			ok: false,
			error: `omp profile "${harness.profile}": ${target.kind === "role" ? `model role "${target.role}"` : `"${harness.model}"`} does not lead to a chat model`,
		};
	}

	const overlay = {
		modelRoles: texts(routedRoles.value),
		task: routedAgents,
		enabledModels: [],
		disabledProviders: [...new Set([...customProviders, ...disabledProviders])],
		retry: { modelFallback: false, fallbackChains: Object.fromEntries(fallbackChains.map((key) => [key, []])) },
		compaction: { remoteEndpoint: "" },
		...(configured.value.remoteMemoryModel ? { mnemopi: { llmMode: "smol" } } : {}),
		models: { offline: true },
		startup: { checkUpdate: false },
	};
	await mkdir(options.sessionDir, { recursive: true, mode: 0o700 });
	const overlayPath = join(options.sessionDir, `${options.seatId === "" ? "omp" : options.seatId}.gateway.yml`);
	await writeFile(overlayPath, `${JSON.stringify(overlay, null, 2)}\n`, { mode: 0o600 });
	await chmod(overlayPath, 0o600);

	return {
		ok: true,
		value: {
			extensionPath: EXTENSION_PATH,
			overlayPath,
			model: requested?.value.text ?? null,
			expectedModel: expected,
			env: {
				PI_CONFIG_FILES: options.env.PI_CONFIG_FILES || delimiter,
				CLAUDE_CODE_USE_FOUNDRY: "0",
				[GATEWAY_URL_ENV]: gateway.url,
				[GATEWAY_TOKEN_FILE_ENV]: gateway.tokenFile,
				ANTHROPIC_BASE_URL: gateway.url,
				OMP_AUTH_BROKER_ACCOUNT_POOL_FILE: ACCOUNT_POOL_PATH,
			},
		},
	};
}

export function reportsGatewayModel(state: RawRecord, access: OmpGatewayAccess): Result<null, string> {
	const model = section(state, "model");
	if (model.provider === GATEWAY_PROVIDER && model.id === access.expectedModel) return { ok: true, value: null };
	const reported = typeof model.provider === "string" && typeof model.id === "string" ? `${model.provider}/${model.id}` : "no model";
	return {
		ok: false,
		error: `omp started with ${reported} instead of the requested ${GATEWAY_PROVIDER}/${access.expectedModel}; seat refused`,
	};
}
