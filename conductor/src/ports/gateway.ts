import { readFile } from "node:fs/promises";
import { asRecord } from "../domain/fields.ts";
import type { GatewayConfig, Result } from "../domain/types.ts";

const LISTING_TIMEOUT_MS = 15_000;

export type GatewayModelLimits = {
	readonly contextWindow: number;
	readonly maxOutputTokens: number;
};

export type GatewayAccess = {
	readonly token: string;
	modelLimits(model: string): Result<GatewayModelLimits, string>;
};

async function readGatewayToken(tokenFile: string): Promise<Result<string, string>> {
	const text = await readFile(tokenFile, "utf8").catch(() => null);
	if (text === null) return { ok: false, error: `omp auth gateway token file ${tokenFile} cannot be read` };
	const token = text.trim();
	if (!/^[\x21-\x7e]+$/.test(token)) return { ok: false, error: `omp auth gateway token file ${tokenFile} holds no usable token` };
	return { ok: true, value: token };
}

async function fetchModelListing(url: string, token: string): Promise<Result<unknown, string>> {
	const response = await fetch(`${url}/v1/models`, {
		headers: { authorization: `Bearer ${token}` },
		redirect: "error",
		signal: AbortSignal.timeout(LISTING_TIMEOUT_MS),
	}).catch(() => null);
	if (response === null) return { ok: false, error: `omp auth gateway at ${url} cannot be reached` };
	if (response.status === 401 || response.status === 403) {
		return { ok: false, error: `omp auth gateway at ${url} refused the token (HTTP ${response.status})` };
	}
	if (!response.ok) return { ok: false, error: `omp auth gateway at ${url} answered HTTP ${response.status} for its model list` };
	return { ok: true, value: await response.json().catch(() => null) };
}

export async function openGateway(gateway: GatewayConfig): Promise<Result<GatewayAccess, string>> {
	const token = await readGatewayToken(gateway.tokenFile);
	if (!token.ok) return token;
	const listing = await fetchModelListing(gateway.url, token.value);
	if (!listing.ok) return listing;
	const payload = asRecord(listing.value, "model list");
	const rows: readonly unknown[] = payload.ok && Array.isArray(payload.value.data) ? payload.value.data : [];
	const models = rows.flatMap((row) => {
		const entry = asRecord(row, "model");
		return entry.ok ? [entry.value] : [];
	});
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
