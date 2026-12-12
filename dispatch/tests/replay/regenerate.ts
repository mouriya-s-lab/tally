import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { WITNESS_NAMES as ARBITRATION_WITNESSES, compileSeatArbitration } from "./seat-arbitration.ts";
import { compileWriteRecovery, WITNESS_NAMES as RECOVERY_WITNESSES } from "./write-recovery.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const SEEDS = ["0x1", "0x2", "0x3"];
const RANDOM = { seed: "0x2a", traces: 12, maxSteps: 30 };
const CONCURRENCY = 6;

type Model = {
	readonly module: string;
	readonly main: string;
	readonly maxSteps: Readonly<Record<string, number>>;
	readonly witnesses: readonly string[];
	readonly compile: (name: string, document: unknown) => { readonly steps: readonly unknown[] };
};
type Sampled = { readonly file: string; readonly seed: string; readonly maxSteps: number; readonly states: number };
type Entry = (Sampled & { readonly kind: "witness"; readonly witness: string }) | (Sampled & { readonly kind: "random" });

const MODELS: Readonly<Record<string, Model>> = {
	writeRecovery: {
		module: "writeRecoverySerial.qnt",
		main: "writeRecoverySerial",
		witnesses: RECOVERY_WITNESSES,
		maxSteps: {
			witnessConfirmed: 30,
			witnessFailed: 30,
			witnessCrashAfterApply: 30,
			witnessLateApplyAfterUncertain: 30,
			witnessReconciledAfterCrash: 40,
		},
		compile: compileWriteRecovery,
	},
	seatArbitration: {
		module: "seatArbitrationSerial.qnt",
		main: "seatArbitrationSerial",
		witnesses: ARBITRATION_WITNESSES,
		maxSteps: {
			witnessBlockedStopThenExit: 30,
			witnessOperationalRetryPreservesApproval: 40,
			witnessStaleJudgeRejected: 45,
			witnessMergedOnRevisedContract: 60,
			witnessHighRiskPartialApprovalRejected: 40,
			witnessHighRiskMergedAfterBothApprovals: 40,
			witnessPostMergeEscalationSettled: 80,
			witnessUnimplementedAfterExhaustion: 50,
			witnessInfraRejected: 30,
			witnessGateRedReworkWithoutReview: 30,
			witnessStaleGreenGateBlocksMerge: 80,
		},
		compile: compileSeatArbitration,
	},
};
const STEP = "serialStep";

async function quint(args: readonly string[]): Promise<{ readonly exitCode: number; readonly output: string }> {
	const run = Bun.spawn(["bunx", "@informalsystems/quint", ...args], { cwd: here, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
	return { exitCode, output: `${stdout}${stderr}` };
}

function sample(model: Model, seed: string, maxSteps: number, out: string): string[] {
	return [
		"run",
		model.module,
		"--main",
		model.main,
		"--step",
		STEP,
		"--backend",
		"rust",
		"--mbt",
		"--seed",
		seed,
		"--max-steps",
		String(maxSteps),
		"--out-itf",
		out,
	];
}

async function keep(model: Model, out: string, source: string, file: string): Promise<number> {
	const document: unknown = JSON.parse(await readFile(source, "utf8"));
	if (typeof document !== "object" || document === null) throw new Error(`${source} is not an ITF document`);
	const trace = Object.fromEntries(Object.entries(document).filter(([key]) => key !== "#meta"));
	const compiled = model.compile(file, trace);
	await writeFile(join(out, file), `${JSON.stringify(trace)}\n`);
	return compiled.steps.length + 1;
}

async function sourceHashes(name: string, model: Model): Promise<Record<string, string>> {
	const paths = [`design/behavior/${name}.qnt`, "design/.gen/contract.qnt", relative(root, join(here, model.module))];
	const entries = await Promise.all(
		paths.map(
			async (path) =>
				[
					path,
					createHash("sha256")
						.update(await readFile(join(root, path)))
						.digest("hex"),
				] as const,
		),
	);
	return Object.fromEntries(entries);
}

async function regenerate(name: string, model: Model, version: string): Promise<void> {
	const out = join(here, "traces", name);
	const scratch = await mkdtemp(join(tmpdir(), "dispatch-itf-"));
	await rm(out, { recursive: true, force: true });
	await mkdir(out, { recursive: true });
	const jobs = model.witnesses.flatMap((witness) =>
		SEEDS.map((seed) => {
			const maxSteps = model.maxSteps[witness];
			if (maxSteps === undefined) throw new Error(`${name} has no step bound for ${witness}`);
			return { witness, seed, maxSteps };
		}),
	);
	const witnessEntries: Entry[] = new Array(jobs.length);
	const traces: Entry[] = [];
	try {
		let cursor = 0;
		await Promise.all(
			Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
				while (cursor < jobs.length) {
					const index = cursor++;
					const { witness, seed, maxSteps } = jobs[index]!;
					const sampled = join(scratch, `${witness}-${seed}.itf.json`);
					const run = await quint([...sample(model, seed, maxSteps, sampled), "--max-samples", "20000", "--invariant", `not(${witness})`]);
					if (run.exitCode !== 1 || !run.output.includes("[violation]"))
						throw new Error(`${witness} was not reached with seed ${seed}:\n${run.output}`);
					const file = `${witness}-${seed}.itf.json`;
					witnessEntries[index] = { file, kind: "witness", witness, seed, maxSteps, states: await keep(model, out, sampled, file) };
				}
			}),
		);
		traces.push(...witnessEntries);
		const run = await quint([
			...sample(model, RANDOM.seed, RANDOM.maxSteps, join(scratch, "random-{seq}.itf.json")),
			"--max-samples",
			String(RANDOM.traces),
			"--n-traces",
			String(RANDOM.traces),
		]);
		if (run.exitCode !== 0) throw new Error(`random sampling of ${name} failed:\n${run.output}`);
		for (let index = 0; index < RANDOM.traces; index++) {
			const file = `random-${RANDOM.seed}-${index}.itf.json`;
			traces.push({
				file,
				kind: "random",
				seed: RANDOM.seed,
				maxSteps: RANDOM.maxSteps,
				states: await keep(model, out, join(scratch, `random-${index}.itf.json`), file),
			});
		}
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
	const sources = await sourceHashes(name, model);
	const manifest = { quint: version, module: relative(root, join(here, model.module)), main: model.main, step: STEP, sources, traces };
	await writeFile(join(out, "manifest.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
	console.log(`${traces.length} traces, ${traces.reduce((total, trace) => total + trace.states - 1, 0)} steps in ${relative(root, out)}`);
}

const version = await quint(["--version"]);
if (version.exitCode !== 0) throw new Error(`quint is unavailable: ${version.output}`);
const selected = process.argv.slice(2);
for (const name of selected.length ? selected : Object.keys(MODELS)) {
	const model = MODELS[name];
	if (!model) throw new Error(`Unknown replay model ${name}; known: ${Object.keys(MODELS).join(", ")}`);
	await regenerate(name, model, version.output.trim());
}
