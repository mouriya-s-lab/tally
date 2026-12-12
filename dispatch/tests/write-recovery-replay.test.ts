import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ESCALATES_ON_FAILURE, REPLAYABLE } from "../src/domain/engine.ts";
import {
	type CompiledStep,
	compileWriteRecovery,
	EFFECTS,
	type ModelState,
	manifestSchema,
	type Outcome,
	type ReplayReport,
	replayWriteRecovery,
	type TraceManifest,
	WITNESS_NAMES,
	WITNESSES,
	type WriteTrace,
} from "./replay/write-recovery.ts";
import { REGISTER } from "./sim/witnesses.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const bundle = new URL("./replay/traces/writeRecovery/", import.meta.url);
const manifest = manifestSchema.parse(await Bun.file(new URL("manifest.json", bundle)).json());
const traces: readonly { readonly entry: TraceManifest["traces"][number]; readonly trace: WriteTrace }[] = await Promise.all(
	manifest.traces.map(async (entry) => ({
		entry,
		trace: compileWriteRecovery(entry.file, await Bun.file(new URL(entry.file, bundle)).json()),
	})),
);

async function replayAll(): Promise<ReplayReport[]> {
	return Promise.all(traces.map(({ trace }) => replayWriteRecovery(trace)));
}

async function withEntry<T>(table: object, key: string, value: boolean, work: () => Promise<T>): Promise<T> {
	const original: unknown = Reflect.get(table, key);
	Reflect.set(table, key, value);
	try {
		return await work();
	} finally {
		Reflect.set(table, key, original);
	}
}

function firstStep(trace: WriteTrace, red: (step: CompiledStep, before: ModelState) => boolean): number | null {
	let before = trace.initial;
	for (const [index, step] of trace.steps.entries()) {
		if (red(step, before)) return index + 1;
		before = step.expected;
	}
	return null;
}

function holdsUncertain(state: ModelState): boolean {
	return EFFECTS.some((effect) => state.outcomes[effect] === "uncertain");
}

test("manifest sources match current SSoT and serial module digests on disk", async () => {
	expect(Object.keys(manifest.sources).sort()).toEqual(
		["design/behavior/writeRecovery.qnt", "design/.gen/contract.qnt", manifest.module].sort(),
	);
	for (const [path, expectedHash] of Object.entries(manifest.sources)) {
		const actualHash = createHash("sha256")
			.update(await readFile(join(root, path)))
			.digest("hex");
		expect(actualHash).toBe(expectedHash);
	}
});

test("every witness declared in design/behavior/writeRecovery.qnt is exported, sampled and registered", async () => {
	const source = await readFile(join(root, "design/behavior/writeRecovery.qnt"), "utf8");
	const declared = [...source.matchAll(/^\s*val\s+(witness[A-Za-z0-9_]*)\b/gm)].map((match) => match[1]!).sort();
	expect(declared.length).toBeGreaterThan(0);
	expect(declared).toEqual([...WITNESS_NAMES].sort());
	const inManifest = [...new Set(manifest.traces.flatMap((entry) => (entry.kind === "witness" ? [entry.witness] : [])))].sort();
	expect(declared).toEqual(inManifest);
	const registered = new Set(REGISTER.flatMap((entry) => (entry.concern.model === "writeRecovery" ? [entry.concern.witness] : [])));
	for (const witness of declared) expect(registered.has(witness as (typeof WITNESS_NAMES)[number])).toBe(true);
});

for (const { entry, trace } of traces)
	test(`${entry.file} replays on the real controller, agenda files and serial executor with zero findings`, async () => {
		const report = await replayWriteRecovery(trace);
		expect(report.findings).toEqual([]);
		expect(report.replayed).toBe(trace.steps.length);
		expect(report.observed).not.toBeNull();
		if (entry.kind === "witness" && report.observed) expect(WITNESSES[entry.witness](report.observed)).toBe(true);
	});

test("re-running an interrupted createIssue on takeover turns red exactly where a write is settled without a shown result", async () => {
	const predicted = traces.map(({ trace }) =>
		firstStep(
			trace,
			({ step }, before) => step.kind === "giveUpWaiting" || (step.kind === "reconcile" && before.applied[step.effect] === 0),
		),
	);
	const reports = await withEntry(REPLAYABLE, "createIssue", true, replayAll);
	expect(predicted.filter((step) => step !== null).length).toBeGreaterThan(0);
	expect(reports.map((report) => report.findings[0]?.step ?? null)).toEqual(predicted);
	expect(reports.some((report) => report.findings.some((finding) => finding.kind === "port" && finding.actual.startsWith("write ")))).toBe(
		true,
	);
});

test("closing an unconfirmed createIssue as failed on the next settle turns red at that settle and breaks failedIsNotShown", async () => {
	const predicted = traces.map(({ trace }) =>
		firstStep(trace, ({ step, expected }, before) => {
			if (step.kind === "requestWrite" || step.kind === "markExecuting") return holdsUncertain(before);
			return step.kind === "reconcile" && (holdsUncertain(before) || expected.outcomes[step.effect] === "uncertain");
		}),
	);
	const reports = await withEntry(ESCALATES_ON_FAILURE, "createIssue", false, replayAll);
	expect(predicted.filter((step) => step !== null).length).toBeGreaterThan(0);
	expect(reports.map((report) => report.findings[0]?.step ?? null)).toEqual(predicted);
	expect(
		reports.some((report) => report.findings.some((finding) => finding.kind === "safety" && finding.property === "failedIsNotShown")),
	).toBe(true);
});

test("a trace whose expected outcome is altered at one step reports exactly that step", async () => {
	const flipped: Readonly<Record<Outcome, Outcome>> = { confirmed: "failed", failed: "confirmed", uncertain: "confirmed" };
	const target = traces
		.map(({ trace }) => ({ trace, index: trace.steps.findIndex(({ step }) => step.kind === "confirmWrite" || step.kind === "reconcile") }))
		.find(({ index }) => index >= 0);
	if (!target) throw new Error("The bundle settles no write");
	const { trace, index } = target;
	const original = trace.steps[index];
	if (!original || original.step.kind === "crash" || original.step.kind === "githubHandle") throw new Error("Expected a settling step");
	const effect = original.step.effect;
	const settled = original.expected.outcomes[effect];
	if (!settled) throw new Error("Expected the step to settle its write");
	const altered: WriteTrace = {
		...trace,
		steps: trace.steps.map((step, position) =>
			position === index
				? { ...step, expected: { ...step.expected, outcomes: { ...step.expected.outcomes, [effect]: flipped[settled] } } }
				: step,
		),
	};
	const report = await replayWriteRecovery(altered);
	expect(report.findings).toEqual([
		{
			kind: "projection",
			step: index + 1,
			field: "outcomes",
			expected: expect.stringContaining(`${effect}:${flipped[settled]}`),
			actual: expect.stringContaining(`${effect}:${settled}`),
		},
	]);
});
