import { describe, expect, test } from "bun:test";
import {
	checkForkStance,
	contractRiskTier,
	FORK_MODES,
	inheritsCoderHistory,
	type MetaError,
	parseDispatchMeta,
} from "../src/domain/meta.ts";

const marker = (json: string) => `Implement the parser.\n\n<!-- dispatch:meta ${json} -->\n`;

function errors(body: string): MetaError[] {
	const parsed = parseDispatchMeta(body);
	if (parsed.ok) throw new Error(`expected dispatch:meta errors, got ${JSON.stringify(parsed.value)}`);
	return parsed.error;
}

describe("dispatch:meta parsing", () => {
	test("a body without a marker has no metadata and the standard tier", () => {
		expect(parseDispatchMeta("Implement the parser.\n<!-- some other comment -->\n")).toEqual({ ok: true, value: null });
		expect(contractRiskTier("Implement the parser.")).toBe("standard");
	});

	test("every supported field parses into its domain type, including a judge seat override", () => {
		const body = marker(
			JSON.stringify({
				harness: "oar",
				runtime: "claude",
				agent: "dispatch-owner",
				model: "anthropic/claude-opus-4-6",
				effort: "high",
				tier: "fast",
				forkMode: "fork-session",
				dependsOn: [3, 4],
				target: "octo/arena@release",
				cacheTtl: "1h",
				judge: { harness: "omp-tern", model: "google/gemini-3-pro", forkMode: "static-prefix", cacheTtl: "5m" },
			}),
		);
		expect(parseDispatchMeta(body)).toEqual({
			ok: true,
			value: {
				harness: { kind: "oar", runtime: "claude" },
				agent: "dispatch-owner",
				model: "anthropic/claude-opus-4-6",
				effort: "high",
				tier: "fast",
				forkMode: "fork-session",
				dependsOn: [3, 4],
				target: { repo: { owner: "octo", name: "arena" }, base: "release" },
				cacheTtl: "1h",
				judge: { harness: { kind: "omp-tern" }, model: "google/gemini-3-pro", forkMode: "static-prefix", cacheTtl: "5m" },
			},
		});
		expect(contractRiskTier(body)).toBe("fast");
		expect(contractRiskTier(marker('{"tier":"critical"}'))).toBe("critical");
		expect(contractRiskTier(marker('{"agent":"dispatch-owner"}'))).toBe("standard");
	});

	test("broken JSON, duplicate markers and a marker split across lines are reported with their lines", () => {
		expect(errors("Intro\n<!-- dispatch:meta {tier: fast} -->")).toMatchObject([{ kind: "invalidJson", line: 2 }]);
		expect(errors('<!-- dispatch:meta {"tier":"fast"} -->\ntext\n<!-- dispatch:meta {"tier":"critical"} -->')).toEqual([
			{ kind: "duplicateMarker", lines: [1, 3] },
		]);
		expect(errors('<!-- dispatch:meta {"tier":\n"fast"} -->')).toEqual([{ kind: "malformedMarker", line: 1 }]);
		expect(errors("<!-- dispatch:meta [1, 2] -->")).toEqual([{ kind: "notAnObject", path: "" }]);
		expect(contractRiskTier("<!-- dispatch:meta {tier: fast} -->")).toBeNull();
	});

	test("unknown fields are refused at the top level and inside the judge seat", () => {
		expect(errors(marker('{"v":1,"tier":"fast","judge":{"stance":"blackBox"}}'))).toEqual([
			{ kind: "unknownField", path: "v", allowed: expect.any(Array) },
			{ kind: "unknownField", path: "judge.stance", allowed: expect.any(Array) },
		]);
	});

	test("field types, enum values and dependency numbers are validated, and every error is collected", () => {
		expect(
			errors(
				marker(
					JSON.stringify({
						agent: 7,
						model: "two words",
						tier: "slow",
						cacheTtl: "2h",
						forkMode: "clone",
						dependsOn: [2, 0, "3", 2],
						target: "main",
					}),
				),
			),
		).toEqual([
			{ kind: "invalidType", path: "agent", expected: expect.any(String) },
			{ kind: "invalidType", path: "model", expected: expect.any(String) },
			{ kind: "invalidEnum", path: "forkMode", value: "clone", allowed: FORK_MODES },
			{ kind: "invalidEnum", path: "cacheTtl", value: "2h", allowed: ["5m", "1h"] },
			{ kind: "invalidEnum", path: "tier", value: "slow", allowed: ["fast", "standard", "critical"] },
			{ kind: "invalidType", path: "dependsOn[1]", expected: expect.any(String) },
			{ kind: "invalidType", path: "dependsOn[2]", expected: expect.any(String) },
			{ kind: "duplicateDependency", path: "dependsOn[3]", issue: 2 },
			{ kind: "invalidType", path: "target", expected: expect.any(String) },
		]);
		expect(errors(marker('{"dependsOn":"3"}'))).toEqual([{ kind: "invalidType", path: "dependsOn", expected: expect.any(String) }]);
	});

	test("the oar harness requires a well-formed runtime and other harnesses refuse one", () => {
		for (const [json, path, kind] of [
			['{"harness":"oar"}', "runtime", "missingRuntime"],
			['{"harness":"oar","runtime":"Claude Code"}', "runtime", "invalidRuntime"],
			['{"harness":"omp-tern","runtime":"claude"}', "runtime", "runtimeWithoutOar"],
			['{"runtime":"codex"}', "runtime", "runtimeWithoutOar"],
			['{"harness":"docker"}', "harness", "unknownHarness"],
			['{"judge":{"harness":"oar"}}', "judge.runtime", "missingRuntime"],
		] as const)
			expect(errors(marker(json))).toMatchObject([{ kind: "invalidHarness", path, error: { kind } }]);
		for (const runtime of ["antigravity", "claude", "codex"])
			expect(parseDispatchMeta(marker(JSON.stringify({ harness: "oar", runtime })))).toEqual({
				ok: true,
				value: { harness: { kind: "oar", runtime } },
			});
	});
});

describe("fork stance", () => {
	test("a judge seat may never fork a mode that carries coder history, and the parse entry reports it", () => {
		for (const forkMode of FORK_MODES) {
			const parsed = parseDispatchMeta(marker(JSON.stringify({ judge: { forkMode } })));
			if (inheritsCoderHistory(forkMode)) {
				expect(parsed).toEqual({ ok: false, error: [{ kind: "stanceViolation", path: "judge.forkMode", seat: "judge", forkMode }] });
				expect(checkForkStance("judge", forkMode)).toEqual({ seat: "judge", forkMode });
			} else {
				expect(parsed).toEqual({ ok: true, value: { judge: { forkMode } } });
				expect(checkForkStance("judge", forkMode)).toBeNull();
			}
			expect(checkForkStance("work", forkMode)).toBeNull();
			expect(parseDispatchMeta(marker(JSON.stringify({ forkMode }))).ok).toBe(true);
		}
		expect(FORK_MODES.filter((mode) => !inheritsCoderHistory(mode))).toEqual(["fresh", "static-prefix"]);
	});
});
