import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Result } from "../domain/types.ts";

export const WEBHOOK_PATH = "/github/webhook";

export const TALLY_APP_CREDENTIALS_PATH = join(homedir(), ".config", "tally", "github-app.json");
export const LEGACY_APP_CREDENTIALS_PATH = join(homedir(), ".config", "omp-dispatch", "github-app.json");

export type AppCredentials = {
	readonly id: number;
	readonly slug: string;
	readonly name: string;
	readonly owner: string;
	readonly htmlUrl: string;
	readonly webhookSecret: string;
	readonly pem: string;
	readonly clientId: string;
	readonly clientSecret: string;
};

export type AppRegistration =
	{ readonly kind: "absent" } | { readonly kind: "present"; readonly app: AppCredentials; readonly path: string };

function validateApp(value: unknown): AppCredentials | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const o = value as Record<string, unknown>;
	if (
		typeof o.id !== "number" ||
		typeof o.slug !== "string" ||
		typeof o.name !== "string" ||
		typeof o.owner !== "string" ||
		typeof o.htmlUrl !== "string" ||
		typeof o.webhookSecret !== "string" ||
		o.webhookSecret.length === 0 ||
		typeof o.pem !== "string" ||
		typeof o.clientId !== "string" ||
		typeof o.clientSecret !== "string"
	) {
		return null;
	}
	return {
		id: o.id,
		slug: o.slug,
		name: o.name,
		owner: o.owner,
		htmlUrl: o.htmlUrl,
		webhookSecret: o.webhookSecret,
		pem: o.pem,
		clientId: o.clientId,
		clientSecret: o.clientSecret,
	};
}

export async function readAppCredentials(
	candidates: readonly string[] = [TALLY_APP_CREDENTIALS_PATH, LEGACY_APP_CREDENTIALS_PATH],
): Promise<Result<AppRegistration, string>> {
	for (const path of candidates) {
		let text: string;
		try {
			text = await readFile(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			return { ok: false, error: `${path}: ${error instanceof Error ? error.message : String(error)}` };
		}
		let json: unknown;
		try {
			json = JSON.parse(text);
		} catch {
			return { ok: false, error: `${path} is not valid JSON` };
		}
		const app = validateApp(json);
		if (app === null) return { ok: false, error: `${path}: invalid GitHub App credentials shape` };
		return { ok: true, value: { kind: "present", app, path } };
	}
	return { ok: true, value: { kind: "absent" } };
}
