import { join, resolve } from "node:path";
import { getPluginSettings } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import type { Result, Workflow } from "../domain/model.ts";
import type { WorkflowPreset } from "../domain/profile.ts";
import type { WorkflowError } from "./contracts.ts";
import { parseWorkflowSelection } from "./runtime-settings.ts";
import { loadWorkflow } from "./workflow.ts";

export async function configuredWorkflow(
	cwd: string,
	dataDir: string,
	override: WorkflowPreset | null = null,
): Promise<Result<Workflow, WorkflowError>> {
	const selection = parseWorkflowSelection(await getPluginSettings("omp-dispatch", cwd), process.env, override);
	if (!selection.ok) return selection;
	switch (selection.value.kind) {
		case "file":
			return loadWorkflow({ kind: "configured", path: resolve(cwd, selection.value.file) });
		case "preset":
			return loadWorkflow({ kind: "preset", preset: selection.value.preset });
		case "dataDir":
			return loadWorkflow({ kind: "dataDir", path: join(dataDir, "workflow.yml") });
	}
}
