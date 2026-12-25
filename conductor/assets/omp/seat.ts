import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth/index";
import { getBundledModels, getBundledProviders } from "@oh-my-pi/pi-catalog/models";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { lookup, type SettingHandle, type SettingsScope } from "@oh-my-pi/pi-coding-agent/config/registry";
import { type DiscoveredAgent, discoverAgents } from "@oh-my-pi/pi-coding-agent/task";
import { routeAgentSelector, SEARCH_ENGINES } from "./model-routing.ts";
import {
	fetchGatewayModels,
	GATEWAY_PROVIDER,
	GATEWAY_TOKEN_FILE_ENV,
	GATEWAY_URL_ENV,
	type GatewayModel,
	isRecord,
	readGatewayToken,
} from "./tally-gateway.ts";

type ProviderRegistration = {
	readonly baseUrl: string;
	readonly apiKey: string;
	readonly authHeader: true;
	readonly api: "anthropic-messages";
	readonly models: readonly GatewayModel[];
};

type SeatContext = {
	readonly modelRegistry: { getAll(kind: "all"): ReadonlyArray<{ readonly provider: string }> };
};

type SeatExtensionApi = {
	readonly pi: { readonly settings: SettingsScope };
	registerProvider(name: string, config: ProviderRegistration): void;
	on(event: "session_start" | "turn_start", handler: (event: unknown, ctx: SeatContext) => void): void;
};

const AGENT_FIELDS = [
	{ field: "model", setting: "task.agentModelOverrides" },
	{ field: "prewalk", setting: "task.agentPrewalk" },
	{ field: "advisor", setting: "task.agentAdvisor" },
] as const;

const OPEN_PROVIDERS = new Set([GATEWAY_PROVIDER, SEARCH_ENGINES]);

function setting(id: string): SettingHandle {
	const handle = lookup(id);
	if (handle === undefined) throw new Error(`this omp has no setting ${id}`);
	return handle;
}

function closeProviders(scope: SettingsScope, known: readonly string[]): void {
	const disabled = setting("disabledProviders");
	const current = disabled.get(scope);
	const closed = new Set(Array.isArray(current) ? current.filter((id) => typeof id === "string") : []);
	const missing = new Set(known.filter((id) => !OPEN_PROVIDERS.has(id) && !closed.has(id)));
	if (missing.size === 0) return;
	disabled.override(scope, [...closed, ...missing]);
	const applied = disabled.get(scope);
	if (!Array.isArray(applied) || [...missing].some((id) => !applied.includes(id))) {
		throw new Error("omp did not accept the list of disabled providers");
	}
}

function routeAgents(scope: SettingsScope, agents: readonly DiscoveredAgent[], served: ReadonlySet<string>): void {
	for (const { field, setting: id } of AGENT_FIELDS) {
		const handle = setting(id);
		const configured = handle.get(scope);
		const chosen = isRecord(configured) ? configured : {};
		const routed: Record<string, string> = {};
		for (const agent of agents) {
			const named = agent[field];
			if (agent.source === "bundled" || named === undefined || typeof named === "boolean") continue;
			if (Object.hasOwn(chosen, agent.name)) continue;
			const where = `${agent.filePath ?? `agent "${agent.name}"`} ${field}`;
			const selector = routeAgentSelector(typeof named === "string" ? named : named.join(","), served, where);
			if (!selector.ok) throw new Error(selector.error);
			if (selector.value !== null) routed[agent.name] = selector.value;
		}
		if (Object.keys(routed).length > 0) handle.override(scope, { ...chosen, ...routed });
	}
}

function reportFailure(error: unknown): void {
	process.stderr.write(`tally: ${error instanceof Error ? error.message : String(error)}\n`);
}

async function openSeat(pi: SeatExtensionApi): Promise<void> {
	const scope = pi.pi.settings;
	const searchEngines = new Set(getBundledModels(SEARCH_ENGINES).map((engine) => engine.id));
	closeProviders(scope, [
		...getBundledProviders(),
		...PROVIDER_DESCRIPTORS.map((provider) => provider.providerId),
		...getOAuthProviders()
			.map((provider) => provider.id)
			.filter((id) => !searchEngines.has(id)),
	]);
	const url = process.env[GATEWAY_URL_ENV];
	const tokenFile = process.env[GATEWAY_TOKEN_FILE_ENV];
	if (!url || !tokenFile) throw new Error(`${GATEWAY_URL_ENV} and ${GATEWAY_TOKEN_FILE_ENV} are required`);
	const token = await readGatewayToken(tokenFile);
	if (!token.ok) throw new Error(token.error);
	const models = await fetchGatewayModels(url, token.value);
	if (!models.ok) throw new Error(models.error);
	const { agents } = await discoverAgents(process.cwd());
	routeAgents(scope, agents, new Set(models.value.map((model) => model.id)));
	const closeRegistered = (_event: unknown, ctx: SeatContext): void => {
		try {
			closeProviders(
				scope,
				ctx.modelRegistry.getAll("all").map((model) => model.provider),
			);
		} catch (error) {
			reportFailure(error);
			process.exit(1);
		}
	};
	setting("enabledModels").override(scope, [`${GATEWAY_PROVIDER}/*`]);
	pi.on("session_start", closeRegistered);
	pi.on("turn_start", closeRegistered);
	pi.registerProvider(GATEWAY_PROVIDER, {
		baseUrl: url,
		apiKey: token.value,
		authHeader: true,
		api: "anthropic-messages",
		models: models.value,
	});
}

export default async function seat(pi: SeatExtensionApi): Promise<void> {
	try {
		await openSeat(pi);
	} catch (error) {
		reportFailure(error);
		throw error;
	}
}
