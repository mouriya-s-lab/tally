import { fetchGatewayListing, fetchGatewayModels, isRecord, readGatewayToken } from "../../assets/omp/tally-gateway.ts";
import type { GatewayConfig, Result } from "../domain/types.ts";

export type GatewayModelLimits = {
	readonly contextWindow: number;
	readonly maxOutputTokens: number;
};

export type GatewayAccess = {
	readonly token: string;
	modelLimits(model: string): Result<GatewayModelLimits, string>;
};

export async function gatewayOmpModels(gateway: GatewayConfig): Promise<Result<ReadonlySet<string>, string>> {
	const token = await readGatewayToken(gateway.tokenFile);
	if (!token.ok) return token;
	const models = await fetchGatewayModels(gateway.url, token.value);
	return models.ok ? { ok: true, value: new Set(models.value.map((model) => model.id)) } : models;
}

export async function openGateway(gateway: GatewayConfig): Promise<Result<GatewayAccess, string>> {
	const token = await readGatewayToken(gateway.tokenFile);
	if (!token.ok) return token;
	const listing = await fetchGatewayListing(gateway.url, "/v1/models", token.value);
	if (!listing.ok) return listing;
	const models = isRecord(listing.value) && Array.isArray(listing.value.data) ? listing.value.data.filter(isRecord) : [];
	return {
		ok: true,
		value: {
			token: token.value,
			modelLimits(model) {
				const entry = models.find((m) => m.id === model);
				if (entry === undefined) return { ok: false, error: `omp auth gateway at ${gateway.url} does not serve the model ${model}` };
				const { context_length: contextWindow, max_output_tokens: maxOutputTokens } = entry;
				if (typeof contextWindow !== "number" || typeof maxOutputTokens !== "number") {
					return { ok: false, error: `omp auth gateway at ${gateway.url} lists no context or output limit for the model ${model}` };
				}
				return { ok: true, value: { contextWindow, maxOutputTokens } };
			},
		},
	};
}
