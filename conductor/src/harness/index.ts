import { asRecord } from "../domain/fields.ts";
import type { HarnessSpec, Result } from "../domain/types.ts";
import { createAgyStrategy } from "./agy.ts";
import { createDimStrategy } from "./dim.ts";
import { createOmpStrategy, DEFAULT_OMP_PROFILE } from "./omp.ts";
import type { HarnessKind, HarnessStrategy, HarnessTable } from "./strategy.ts";

export const HARNESSES = {
	omp: createOmpStrategy(),
	agy: createAgyStrategy(),
	dim: createDimStrategy(),
} satisfies HarnessTable;

export const DEFAULT_HARNESS: HarnessSpec = { kind: "omp", profile: DEFAULT_OMP_PROFILE };

export const HARNESS_FORMS: readonly string[] = Object.values(HARNESSES).flatMap((strategy) => strategy.forms);

export function harnessOf(spec: HarnessSpec, table: HarnessTable = HARNESSES): HarnessStrategy {
	return table[spec.kind];
}

function isHarnessKind(name: unknown): name is HarnessKind {
	return typeof name === "string" && Object.hasOwn(HARNESSES, name);
}

export function parseHarnessSpec(value: unknown, path: string): Result<HarnessSpec, string> {
	const unknown = (name: string): Result<HarnessSpec, string> => ({
		ok: false,
		error: `${path}: unknown harness ${name} (use ${HARNESS_FORMS.join(", ")})`,
	});
	if (typeof value === "string") {
		const text = value.trim();
		if (text.startsWith("{")) {
			let json: unknown;
			try {
				json = JSON.parse(text);
			} catch {
				return { ok: false, error: `${path}: invalid JSON harness object` };
			}
			return parseHarnessSpec(json, path);
		}
		const kind = text.split(":", 1)[0];
		return isHarnessKind(kind) ? HARNESSES[kind].parseText(text, path) : unknown(`"${text}"`);
	}
	const fields = asRecord(value, path);
	if (!fields.ok) return fields;
	const { kind } = fields.value;
	return isHarnessKind(kind) ? HARNESSES[kind].parseFields(fields.value, path) : unknown(`kind ${JSON.stringify(kind)}`);
}
