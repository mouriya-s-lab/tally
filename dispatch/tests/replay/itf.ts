import { z } from "@oh-my-pi/omptype/zod";

export class ItfShapeError extends Error {
	override readonly name = "ItfShapeError";
}

export class TraceCompileError extends Error {
	override readonly name = "TraceCompileError";
}

export function field(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) throw new ItfShapeError(`ITF value has no ${key}`);
	return Reflect.get(value, key);
}

export function itfString(value: unknown): string {
	if (typeof value !== "string") throw new ItfShapeError(`Expected an ITF string, got ${JSON.stringify(value)}`);
	return value;
}

export function itfBool(value: unknown): boolean {
	if (typeof value !== "boolean") throw new ItfShapeError(`Expected an ITF boolean, got ${JSON.stringify(value)}`);
	return value;
}

export function itfList(value: unknown): readonly unknown[] {
	if (!Array.isArray(value)) throw new ItfShapeError(`Expected an ITF list, got ${JSON.stringify(value)}`);
	return value;
}

export function itfInt(value: unknown): number {
	const parsed = Number(itfString(field(value, "#bigint")));
	if (!Number.isSafeInteger(parsed)) throw new ItfShapeError(`ITF integer ${JSON.stringify(value)} is out of range`);
	return parsed;
}

export function itfTuple(value: unknown, size: number): readonly unknown[] {
	const items = Array.isArray(value) ? value : itfList(field(value, "#tup"));
	if (items.length !== size) throw new ItfShapeError(`Expected a ${size}-tuple, got ${JSON.stringify(value)}`);
	return items;
}

export function itfPair(value: unknown): readonly [unknown, unknown] {
	const [first, second] = itfTuple(value, 2);
	return [first, second];
}

export function itfSet(value: unknown): readonly unknown[] {
	return itfList(field(value, "#set"));
}

export function itfMap(value: unknown): readonly (readonly [unknown, unknown])[] {
	return itfList(field(value, "#map")).map(itfPair);
}

export function itfTag(value: unknown): string {
	return itfString(field(value, "tag"));
}

export function actionTaken(state: unknown): string {
	return itfString(field(state, "mbt::actionTaken"));
}

export function pick(state: unknown, name: string): unknown {
	const option = field(field(state, "mbt::nondetPicks"), name);
	if (itfTag(option) !== "Some") throw new ItfShapeError(`The step did not pick ${name}`);
	return field(option, "value");
}

export function itfStates(name: string, document: unknown): { readonly initial: unknown; readonly rest: readonly unknown[] } {
	const [initial, ...rest] = itfList(field(document, "states"));
	if (initial === undefined || actionTaken(initial) !== "init") throw new ItfShapeError(`${name} does not start at init`);
	return { initial, rest };
}

export function manifestSchemaOf<const Witness extends readonly [string, ...string[]]>(witnesses: Witness) {
	const sampled = { file: z.string(), seed: z.string(), maxSteps: z.number().int(), states: z.number().int() };
	return z.object({
		quint: z.string(),
		module: z.string(),
		main: z.string(),
		step: z.string(),
		traces: z.array(
			z.union([
				z.object({ ...sampled, kind: z.literal("witness"), witness: z.enum(witnesses) }),
				z.object({ ...sampled, kind: z.literal("random") }),
			]),
		),
	});
}
