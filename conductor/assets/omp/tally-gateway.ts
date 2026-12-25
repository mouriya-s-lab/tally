import { readFile } from "node:fs/promises";

export const GATEWAY_PROVIDER = "tally-gateway";
export const GATEWAY_URL_ENV = "TALLY_GATEWAY_URL";
export const GATEWAY_TOKEN_FILE_ENV = "TALLY_GATEWAY_TOKEN_FILE";

const SERVED_PROVIDER = "anthropic";
const ROSTER_TIMEOUT_MS = 15_000;
const INPUTS = ["text", "image", "audio"] as const;
const PASSED_FIELDS = ["reasoning", "thinking", "maxContextWindow", "omitMaxOutputTokens", "sideTurnCache", "premiumMultiplier"] as const;

type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

export type GatewayModel = {
	readonly id: string;
	readonly name: string;
	readonly input: readonly (typeof INPUTS)[number][];
	readonly cost: { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };
	readonly contextWindow: number;
	readonly maxTokens: number;
} & Readonly<Partial<Record<(typeof PASSED_FIELDS)[number], unknown>>>;

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCost(value: unknown): GatewayModel["cost"] | null {
	if (!isRecord(value)) return null;
	const { input, output, cacheRead, cacheWrite } = value;
	if (typeof input !== "number" || typeof output !== "number" || typeof cacheRead !== "number" || typeof cacheWrite !== "number") {
		return null;
	}
	return { input, output, cacheRead, cacheWrite };
}

function parseServedModel(row: unknown): GatewayModel | null {
	if (!isRecord(row) || row.provider !== SERVED_PROVIDER) return null;
	if (row.kind !== undefined && row.kind !== null && row.kind !== "chat") return null;
	const { id, name, input, contextWindow, maxTokens } = row;
	const cost = parseCost(row.cost);
	if (typeof id !== "string" || id === "" || cost === null || !Array.isArray(input)) return null;
	if (typeof contextWindow !== "number" || typeof maxTokens !== "number") return null;
	return {
		id: `${SERVED_PROVIDER}/${id}`,
		name: typeof name === "string" ? name : id,
		input: INPUTS.filter((kind) => input.includes(kind)),
		cost,
		contextWindow,
		maxTokens,
		...Object.fromEntries(PASSED_FIELDS.filter((field) => row[field] !== undefined).map((field) => [field, row[field]])),
	};
}

export async function readGatewayToken(tokenFile: string): Promise<Outcome<string>> {
	const text = await readFile(tokenFile, "utf8").catch(() => null);
	if (text === null) return { ok: false, error: `omp auth gateway token file ${tokenFile} cannot be read` };
	const token = text.trim();
	if (!/^[\x21-\x7e]+$/.test(token)) return { ok: false, error: `omp auth gateway token file ${tokenFile} holds no usable token` };
	return { ok: true, value: token };
}

export async function fetchGatewayListing(url: string, path: string, token: string): Promise<Outcome<unknown>> {
	const response = await fetch(`${url}${path}`, {
		headers: { authorization: `Bearer ${token}` },
		redirect: "error",
		signal: AbortSignal.timeout(ROSTER_TIMEOUT_MS),
	}).catch(() => null);
	if (response === null) return { ok: false, error: `omp auth gateway at ${url} cannot be reached` };
	if (response.status === 401 || response.status === 403) {
		return { ok: false, error: `omp auth gateway at ${url} refused the token (HTTP ${response.status})` };
	}
	if (!response.ok) return { ok: false, error: `omp auth gateway at ${url} answered HTTP ${response.status} for its model list` };
	return { ok: true, value: await response.json().catch(() => null) };
}

export async function fetchGatewayModels(url: string, token: string): Promise<Outcome<readonly GatewayModel[]>> {
	const listing = await fetchGatewayListing(url, "/v1/pi/models", token);
	if (!listing.ok) return listing;
	const payload = listing.value;
	if (!isRecord(payload) || !Array.isArray(payload.models)) {
		return { ok: false, error: `omp auth gateway at ${url} sent no model list` };
	}
	const models = payload.models.map(parseServedModel).filter((model) => model !== null);
	if (models.length === 0) return { ok: false, error: `omp auth gateway at ${url} serves no ${SERVED_PROVIDER} model` };
	return { ok: true, value: models };
}
