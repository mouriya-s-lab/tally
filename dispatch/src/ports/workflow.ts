import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { YAML } from "bun";
import type { Result, Workflow } from "../domain/model.ts";
import { DEFAULT_WORKFLOW_PRESET, type WorkflowPreset } from "../domain/profile.ts";
import { parseWorkflow } from "../domain/workflow.ts";
import type { WorkflowError } from "./contracts.ts";

export type WorkflowSource =
	| { kind: "configured"; path: string }
	| { kind: "dataDir"; path: string }
	| { kind: "preset"; preset: WorkflowPreset };
export const PRESET_WORKFLOW_FILES: { readonly [Preset in WorkflowPreset]: string } = {
	"role-split": fileURLToPath(new URL("../default-workflow.yml", import.meta.url)),
	"ghc-pr": fileURLToPath(new URL("../ghc-pr-workflow.yml", import.meta.url)),
	"single-node": fileURLToPath(new URL("../single-node-workflow.yml", import.meta.url)),
};

type Read = { kind: "text"; text: string } | { kind: "missing" } | { kind: "failed"; reason: string };
async function read(path: string): Promise<Read> {
	try {
		return { kind: "text", text: await readFile(path, "utf8") };
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return { kind: "missing" };
		return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
	}
}
function decode(source: string, text: string): Result<Workflow, WorkflowError> {
	let value: unknown;
	try {
		value = YAML.parse(text);
	} catch (error) {
		return { ok: false, error: { source, reason: `Invalid YAML: ${error instanceof Error ? error.message : String(error)}` } };
	}
	const parsed = parseWorkflow(value);
	return parsed.ok ? parsed : { ok: false, error: { source, reason: `${parsed.error.path}: ${parsed.error.reason}` } };
}
async function builtIn(preset: WorkflowPreset): Promise<Result<Workflow, WorkflowError>> {
	const path = PRESET_WORKFLOW_FILES[preset];
	const file = await read(path);
	if (file.kind !== "text")
		return {
			ok: false,
			error: { source: path, reason: file.kind === "failed" ? file.reason : `The built-in ${preset} workflow is missing from the package` },
		};
	return decode(path, file.text);
}

export async function loadWorkflow(source: WorkflowSource): Promise<Result<Workflow, WorkflowError>> {
	if (source.kind === "preset") return builtIn(source.preset);
	const own = await read(source.path);
	switch (own.kind) {
		case "text":
			return decode(source.path, own.text);
		case "failed":
			return { ok: false, error: { source: source.path, reason: own.reason } };
		case "missing":
			return source.kind === "configured"
				? { ok: false, error: { source: source.path, reason: "The configured workflow file does not exist" } }
				: builtIn(DEFAULT_WORKFLOW_PRESET);
	}
}
