import { test } from "bun:test";
import { rm } from "node:fs/promises";
import { cases, runCase } from "./sim/run.ts";

const REGRESSION = ["merge-retry", "stall", "ask"];
const DEADLINE_MS = 60_000;

for (const name of REGRESSION)
	test.concurrent(
		`the ${name} state-flow simulation completes on the installed omp with every check holding`,
		async () => {
			const spec = cases.find((item) => item.name === name);
			if (spec === undefined) throw new Error(`tests/sim has no ${name} case`);
			const outcome = await runCase(spec, DEADLINE_MS);
			if (outcome.failures.length > 0)
				throw new Error(`${name} failed; its run directory is kept at ${outcome.dir}:\n${outcome.failures.join("\n")}`);
			await rm(outcome.dir, { recursive: true, force: true });
		},
		DEADLINE_MS + 45_000,
	);
