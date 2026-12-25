import { antigravityRuntime, type Runtime } from "@botiverse/oar";
import { openOarSession } from "../ports/oar-host.ts";
import { unknownField } from "./fields.ts";
import type { HarnessSpecOf, HarnessStrategy } from "./strategy.ts";

export function createAgyStrategy(options: { readonly runtime?: Runtime } = {}): HarnessStrategy<HarnessSpecOf<"agy">> {
	const runtime = options.runtime ?? antigravityRuntime;
	return {
		forms: ["agy"],
		seatFolder: "kept",
		leftovers: null,
		parseText: (text, path) =>
			text === "agy" ? { ok: true, value: { kind: "agy" } } : { ok: false, error: `${path}: agy takes no suffix, got "${text}"` },
		parseFields(fields, path) {
			const extra = unknownField(fields, []);
			return extra === null
				? { ok: true, value: { kind: "agy" } }
				: { ok: false, error: `${path}.${extra}: agy uses its own CLI defaults and accepts no other field` };
		},
		format: () => "agy",
		label: () => "agy",
		sameConversation: (_spec, other) => other.kind === "agy",
		open: (context) =>
			openOarSession(context, {
				name: "agy",
				runtime,
				installationEnv: {},
				access: {
					open: async () => ({ ok: true, value: { env: context.seatEnv() } }),
					close: async () => ({ ok: true, value: null }),
				},
			}),
	};
}
