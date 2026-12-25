import type { Result } from "./types.ts";

export type RawRecord = Readonly<Record<string, unknown>>;

export function asRecord(value: unknown, path: string): Result<RawRecord, string> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { ok: false, error: `${path} must be a mapping` };
	}
	return { ok: true, value: value as RawRecord };
}

export function optionalString(value: unknown, path: string): Result<string | undefined, string> {
	if (value === undefined || value === null || value === "") return { ok: true, value: undefined };
	if (typeof value !== "string" || value.trim() === "") return { ok: false, error: `${path} must be a nonempty string` };
	return { ok: true, value: value.trim() };
}
