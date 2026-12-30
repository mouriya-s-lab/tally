import { antigravityRuntime, type Runtime } from "@botiverse/oar";
import { openOarSession } from "../ports/oar-host.ts";
import { formatWithModel, modelFields, unknownField } from "./fields.ts";
import type { HarnessSpecOf, HarnessStrategy } from "./strategy.ts";

export function createAgyStrategy(options: { readonly runtime?: Runtime } = {}): HarnessStrategy<HarnessSpecOf<"agy">> {
	const runtime = options.runtime ?? antigravityRuntime;
	return {
		forms: ["agy"],
		seatFolder: "kept",
		leftovers: null,
		parseText: (text, path) =>
			text === "agy"
				? { ok: true, value: { kind: "agy" } }
				: { ok: false, error: `${path}: agy takes no suffix, got "${text}" (use an object to set model and effort)` },
		parseFields(fields, path) {
			const extra = unknownField(fields, ["model", "effort"]);
			if (extra !== null) return { ok: false, error: `${path}.${extra}: agy accepts only model and effort` };
			const model = modelFields(fields, path);
			return model.ok ? { ok: true, value: { kind: "agy", ...model.value } } : model;
		},
		format: (spec) => formatWithModel("agy", spec),
		label: () => "agy",
		sameConversation: (_spec, other) => other.kind === "agy",
		open: (context, { model, effort }) =>
			openOarSession(context, {
				name: "agy",
				runtime,
				installationEnv: {},
				access: {
					open: async () => ({
						ok: true,
						value: {
							env: context.seatEnv(),
							...(model !== undefined ? { model } : {}),
							...(effort !== undefined ? { effort } : {}),
						},
					}),
					close: async () => ({ ok: true, value: null }),
				},
			}),
	};
}
