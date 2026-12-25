import { optionalString, type RawRecord } from "../domain/fields.ts";
import type { Result } from "../domain/types.ts";

export type ModelFields = { readonly model?: string; readonly effort?: string };

export function modelFields(fields: RawRecord, path: string): Result<ModelFields, string> {
	const model = optionalString(fields.model, `${path}.model`);
	if (!model.ok) return model;
	const effort = optionalString(fields.effort, `${path}.effort`);
	if (!effort.ok) return effort;
	return {
		ok: true,
		value: {
			...(model.value !== undefined ? { model: model.value } : {}),
			...(effort.value !== undefined ? { effort: effort.value } : {}),
		},
	};
}

export function unknownField(fields: RawRecord, known: readonly string[]): string | null {
	return Object.keys(fields).find((name) => name !== "kind" && !known.includes(name)) ?? null;
}

export function formatWithModel(label: string, spec: ModelFields): string {
	return spec.model === undefined && spec.effort === undefined ? label : JSON.stringify(spec);
}
