import { GATEWAY_PROVIDER } from "./tally-gateway.ts";

type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };

export type SelectorTarget =
	{ readonly kind: "role"; readonly role: string } | { readonly kind: "model"; readonly id: string } | { readonly kind: "search" };
export type RoutedSelector = { readonly text: string; readonly first: SelectorTarget };

const SELECTOR_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max|persistent|auto|inherit|fast|ultrafast|slow|std)$/;
const ROLE_REFERENCE = /^(?:@|pi\/)(.+)$/;
export const SEARCH_ENGINES = "web";

function withoutSuffixes(selector: string): string {
	return selector.replace(SELECTOR_SUFFIX, "").replace(SELECTOR_SUFFIX, "");
}

function roleReference(entry: string): string | null {
	const base = withoutSuffixes(entry);
	if (base === "*" || base === "default") return "default";
	return ROLE_REFERENCE.exec(base)?.[1] ?? null;
}

function servedModel(entry: string, served: ReadonlySet<string>): string | null {
	const candidates = [entry, entry.replace(SELECTOR_SUFFIX, ""), withoutSuffixes(entry)];
	return candidates.find((candidate) => served.has(candidate)) ?? null;
}

const entriesOf = (selector: string): readonly string[] =>
	selector
		.split(",")
		.map((part) => part.trim())
		.filter((entry) => entry !== "");

export function routeSelector(selector: string, served: ReadonlySet<string>, where: string): Outcome<RoutedSelector> {
	const routed: string[] = [];
	let first: SelectorTarget | null = null;
	for (const entry of entriesOf(selector)) {
		const role = roleReference(entry);
		if (role !== null) {
			routed.push(entry);
			first ??= { kind: "role", role };
			continue;
		}
		if (entry.startsWith(`${SEARCH_ENGINES}/`)) {
			routed.push(entry);
			first ??= { kind: "search" };
			continue;
		}
		const id = servedModel(entry, served);
		if (id === null) {
			return {
				ok: false,
				error: `${where} names model "${withoutSuffixes(entry)}", which the omp auth gateway does not serve to omp seats (use anthropic/<model> as listed by the gateway)`,
			};
		}
		routed.push(`${GATEWAY_PROVIDER}/${entry}`);
		first ??= { kind: "model", id };
	}
	if (first === null) return { ok: false, error: `${where} names no model` };
	return { ok: true, value: { text: routed.join(","), first } };
}

export function routeAgentSelector(selector: string, served: ReadonlySet<string>, where: string): Outcome<string | null> {
	const routed: string[] = [];
	let changed = false;
	for (const entry of entriesOf(selector)) {
		const base = withoutSuffixes(entry).toLowerCase();
		const matchesServed = !base.includes("/") && [...served].some((id) => id.toLowerCase().includes(base));
		if (roleReference(entry) !== null || matchesServed) {
			routed.push(entry);
			continue;
		}
		const model = routeSelector(entry, served, where);
		if (!model.ok) return model;
		routed.push(model.value.text);
		changed = true;
	}
	return { ok: true, value: changed ? routed.join(",") : null };
}
