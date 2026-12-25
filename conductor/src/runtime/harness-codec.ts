import type { HarnessSpec, Result } from "../domain/types.ts";
import { parseHarnessSpec } from "../harness/index.ts";

export function decodeHarnessSpec(value: unknown, path: string): Result<HarnessSpec, string> {
	if (typeof value !== "object" || value === null) return { ok: false, error: `${path}: expected object` };
	const { kind, runtime } = value as { readonly kind?: unknown; readonly runtime?: unknown };
	if (kind !== "oar") return parseHarnessSpec(value, path);
	return parseHarnessSpec(runtime === "antigravity" ? "agy" : `oar:${String(runtime)}`, path);
}
