import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SeatRole } from "./types.ts";

const BUILTIN_PROMPTS_DIR = fileURLToPath(new URL("../../assets/prompts", import.meta.url));

export type PromptKind = SeatRole | "evidence_review";

function promptFilename(kind: PromptKind): string {
	switch (kind) {
		case "lead":
			return "lead.md";
		case "deliver":
			return "deliver.md";
		case "review":
			return "review.md";
		case "evidence_review":
			return "review-evidence.md";
		case "ci_fix":
			return "ci-fix.md";
		case "conflict_fix":
			return "conflict-fix.md";
		case "env_prep":
			return "env-prep.md";
		case "acceptance":
			return "acceptance.md";
	}
}

export async function loadPromptTemplate(kind: PromptKind, customDir: string | null): Promise<string> {
	const filename = promptFilename(kind);
	if (customDir !== null) {
		const custom = await readFile(join(customDir, filename), "utf8").catch(() => null);
		if (custom !== null) return custom;
	}
	return readFile(join(BUILTIN_PROMPTS_DIR, filename), "utf8");
}

export function renderTemplate(template: string, vars: Readonly<Record<string, string>>): string {
	return template.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_match, key: string) => vars[key] ?? "");
}
