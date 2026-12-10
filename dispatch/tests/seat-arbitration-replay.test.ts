import { expect, test } from "bun:test";
import { ADMISSIBLE_CAUSE, ATTEMPT_BUDGET, RENEWS_CONTRACT } from "../src/domain/engine.ts";
import { DispatchController } from "../src/runtime/controller.ts";
import {
	type ArbitrationTrace,
	type CompiledStep,
	compileSeatArbitration,
	type Lines,
	manifestSchema,
	type ReplayReport,
	replaySeatArbitration,
	type TraceManifest,
	WITNESSES,
} from "./replay/seat-arbitration.ts";

const bundle = new URL("./replay/traces/seatArbitration/", import.meta.url);
const manifest = manifestSchema.parse(await Bun.file(new URL("manifest.json", bundle)).json());
const traces: readonly { readonly entry: TraceManifest["traces"][number]; readonly trace: ArbitrationTrace }[] = await Promise.all(
	manifest.traces.map(async (entry) => ({
		entry,
		trace: compileSeatArbitration(entry.file, await Bun.file(new URL(entry.file, bundle)).json()),
	})),
);

async function replayAll(): Promise<ReplayReport[]> {
	const reports: ReplayReport[] = [];
	for (const { trace } of traces) reports.push(await replaySeatArbitration(trace));
	return reports;
}

async function tampered<T>(table: object, key: string, value: unknown, work: () => Promise<T>): Promise<T> {
	const original: unknown = Reflect.get(table, key);
	Reflect.set(table, key, value);
	try {
		return await work();
	} finally {
		Reflect.set(table, key, original);
	}
}

function firstStep(trace: ArbitrationTrace, red: (step: CompiledStep, before: Lines) => boolean): number | null {
	let before = trace.initial;
	for (const [index, step] of trace.steps.entries()) {
		if (red(step, before)) return index + 1;
		before = step.expected;
	}
	return null;
}

async function predictedRed(red: (step: CompiledStep, before: Lines) => boolean, reports: Promise<ReplayReport[]>) {
	const predicted = traces.map(({ trace }) => firstStep(trace, red));
	const replayed = await reports;
	expect(predicted.filter((step) => step !== null).length).toBeGreaterThan(0);
	expect(replayed.map((report) => report.findings[0]?.step ?? null)).toEqual(predicted);
	return replayed;
}

for (const { entry, trace } of traces)
	test(`${entry.file} replays on the real controller, seat stop hook and agenda files with zero findings`, async () => {
		const report = await replaySeatArbitration(trace);
		expect(report.findings).toEqual([]);
		expect(report.replayed).toBe(trace.steps.length);
		expect(report.observed).not.toBeNull();
		if (entry.kind === "witness" && report.observed) expect(WITNESSES[entry.witness](report.observed)).toBe(true);
	});

test("admitting infrastructure faults turns red exactly where a seat or Main first cites one that would otherwise pass", async () => {
	const reports = await predictedRed(
		({ step }, before) =>
			(step.kind === "workSubmitEscalation" && step.cause === "infrastructure") ||
			(step.kind === "fallbackDeclareUnimplemented" && step.cause === "infrastructure" && before.attempts[step.ticket] >= 2),
		tampered(ADMISSIBLE_CAUSE, "infrastructure", true, replayAll),
	);
	expect(reports.some((report) => report.findings.some((finding) => finding.kind === "projection" && finding.field === "lastCall"))).toBe(
		true,
	);
});

test("an operational ruling that renews the contract turns red at the first operational ruling", async () => {
	await predictedRed(
		({ step }) => step.kind === "fallbackResolve" && step.ruling === "operational",
		tampered(RENEWS_CONTRACT, "operational", true, replayAll),
	);
});

test("a normative ruling that keeps the contract turns red at the first normative ruling", async () => {
	await predictedRed(
		({ step }) => step.kind === "fallbackResolve" && step.ruling === "normative",
		tampered(RENEWS_CONTRACT, "normative", false, replayAll),
	);
});

test("a one-attempt budget turns red at the first declaration after a single attempt and breaks unimplementedRequiresExhaustion", async () => {
	const reports = await predictedRed(
		({ step }, before) => step.kind === "fallbackDeclareUnimplemented" && step.cause === "external" && before.attempts[step.ticket] === 1,
		tampered(ATTEMPT_BUDGET, "unimplemented", 1, replayAll),
	);
	expect(
		reports.some((report) =>
			report.findings.some((finding) => finding.kind === "safety" && finding.property === "unimplementedRequiresExhaustion"),
		),
	).toBe(true);
});

test("a stop hook that lets every seat go turns red at the first blocked stop and breaks noUnverifiedSeatExit", async () => {
	const reports = await predictedRed(
		({ step }) => step.kind === "stopHookBlockWork",
		tampered(DispatchController.prototype, "seatStopping", () => ({ kind: "release" }), replayAll),
	);
	expect(
		reports.some((report) => report.findings.some((finding) => finding.kind === "safety" && finding.property === "noUnverifiedSeatExit")),
	).toBe(true);
});

test("a trace whose expected attempt count is altered at one step reports exactly that step", async () => {
	const target = traces
		.map(({ trace }) => ({ trace, index: trace.steps.findIndex(({ step }) => step.kind === "workHandoff") }))
		.find(({ index }) => index >= 0);
	if (!target) throw new Error("The bundle hands off no work");
	const { trace, index } = target;
	const original = trace.steps[index];
	if (original?.step.kind !== "workHandoff") throw new Error("Expected a work handoff");
	const ticket = original.step.ticket;
	const counted = original.expected.attempts[ticket];
	const altered: ArbitrationTrace = {
		...trace,
		steps: trace.steps.map((step, position) =>
			position === index
				? { ...step, expected: { ...step.expected, attempts: { ...step.expected.attempts, [ticket]: counted + 1 } } }
				: step,
		),
	};
	const report = await replaySeatArbitration(altered);
	expect(report.findings).toEqual([
		{
			kind: "projection",
			step: index + 1,
			field: "attempts",
			expected: expect.stringContaining(`${ticket}:${counted + 1}`),
			actual: expect.stringContaining(`${ticket}:${counted}`),
		},
	]);
});
