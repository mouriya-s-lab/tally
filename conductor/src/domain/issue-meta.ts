import { parseRepo, repoKey } from "../../../skills/gh-contract/src/contract/index.ts";
import { harnessOf, parseHarnessSpec } from "../harness/index.ts";
import { parseResourceSpec } from "./resources.ts";
import type { AgendaLaunch, HarnessSpec, Result } from "./types.ts";

export type IssueConductorMeta = {
	readonly workspace: string | null;
	readonly repos: Readonly<Record<string, string>>;
	readonly env: Readonly<Record<string, string>>;
	readonly harness: HarnessSpec | null;
	readonly promptsDir: string | null;
	readonly resources: readonly string[];
	readonly autoReplayEvidence?: boolean;
};

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ALLOWED_KEYS = new Set(["workspace", "repos", "env", "harness", "promptsDir", "resources", "autoReplayEvidence"]);
const FENCE = /^\s*(```|~~~)/;

function extractMetaBlocks(body: string): readonly string[] {
	const lines = body.split(/\r?\n/);
	const outside: string[] = [];
	let fence: string | null = null;
	for (const line of lines) {
		const m = FENCE.exec(line);
		if (m !== null) {
			const marker = m[1]!;
			if (fence === null) fence = marker;
			else if (fence === marker) fence = null;
			continue;
		}
		if (fence === null) outside.push(line);
	}
	const text = outside.join("\n");
	const blocks: string[] = [];
	const re = /<!--\s*tally-conductor\b([\s\S]*?)-->/g;
	for (const match of text.matchAll(re)) {
		const payload = (match[1] ?? "").trim();
		if (payload !== "") blocks.push(payload);
	}
	return blocks;
}

function parseNonEmptyString(raw: unknown, path: string): Result<string, string> {
	if (typeof raw !== "string" || raw.trim() === "") return { ok: false, error: `${path} must be a nonempty string` };
	return { ok: true, value: raw.trim() };
}

function parseReposMap(raw: unknown, path: string): Result<Readonly<Record<string, string>>, string> {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { ok: false, error: `${path} must be a mapping of owner/repo to directory path` };
	}
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		const parsedRepo = parseRepo(k);
		if (parsedRepo === null) return { ok: false, error: `${path}.${k}: expected owner/repo` };
		const dir = parseNonEmptyString(v, `${path}.${k}`);
		if (!dir.ok) return dir;
		out[repoKey(parsedRepo)] = dir.value;
	}
	return { ok: true, value: out };
}

function parseEnvMap(raw: unknown, path: string): Result<Readonly<Record<string, string>>, string> {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { ok: false, error: `${path} must be a mapping of KEY to string` };
	}
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (!ENV_KEY.test(k)) return { ok: false, error: `${path}.${k}: invalid environment variable name` };
		if (typeof v !== "string") return { ok: false, error: `${path}.${k} must be a string` };
		out[k] = v;
	}
	return { ok: true, value: out };
}

function parseResourcesList(raw: unknown, path: string): Result<readonly string[], string> {
	if (!Array.isArray(raw)) {
		return { ok: false, error: `${path} must be an array of resource tags` };
	}
	const out: string[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < raw.length; i += 1) {
		const entry = raw[i];
		if (typeof entry !== "string") {
			return { ok: false, error: `${path}[${i}] must be a string` };
		}
		const parsed = parseResourceSpec(entry);
		if (!parsed.ok) return { ok: false, error: `${path}[${i}]: ${parsed.error}` };
		if (!seen.has(parsed.value.raw)) {
			seen.add(parsed.value.raw);
			out.push(parsed.value.raw);
		}
	}
	return { ok: true, value: out };
}

export function parseIssueConductorMeta(body: string): Result<IssueConductorMeta | null, string> {
	const blocks = extractMetaBlocks(body);
	if (blocks.length === 0) return { ok: true, value: null };
	let workspace: string | null = null;
	let harness: HarnessSpec | null = null;
	let promptsDir: string | null = null;
	let repos: Record<string, string> = {};
	let env: Record<string, string> = {};
	const resources: string[] = [];
	let autoReplayEvidence: boolean | undefined;

	for (const [idx, block] of blocks.entries()) {
		const prefix = `tally-conductor[${idx}]`;
		let parsed: unknown;
		try {
			parsed = Bun.YAML.parse(block);
		} catch (error) {
			return { ok: false, error: `${prefix}: invalid YAML/JSON: ${error instanceof Error ? error.message : String(error)}` };
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return { ok: false, error: `${prefix} must be a mapping` };
		}
		const rec = parsed as Record<string, unknown>;
		if (rec.after !== undefined) {
			return {
				ok: false,
				error: `${prefix}.after: behavioral prerequisites belong in "## 依赖关系" ("- Depends on: ..."), not in <!-- tally-conductor -->`,
			};
		}
		for (const key of Object.keys(rec)) {
			if (!ALLOWED_KEYS.has(key)) {
				return { ok: false, error: `${prefix}.${key}: unknown key (allowed: ${[...ALLOWED_KEYS].join(", ")})` };
			}
		}
		if (rec.workspace !== undefined && rec.workspace !== null) {
			const ws = parseNonEmptyString(rec.workspace, `${prefix}.workspace`);
			if (!ws.ok) return ws;
			workspace = ws.value;
		}
		if (rec.promptsDir !== undefined && rec.promptsDir !== null) {
			const pd = parseNonEmptyString(rec.promptsDir, `${prefix}.promptsDir`);
			if (!pd.ok) return pd;
			promptsDir = pd.value;
		}
		if (rec.harness !== undefined && rec.harness !== null) {
			const h = parseHarnessSpec(rec.harness, `${prefix}.harness`);
			if (!h.ok) return h;
			harness = h.value;
		}
		if (rec.repos !== undefined && rec.repos !== null) {
			const rm = parseReposMap(rec.repos, `${prefix}.repos`);
			if (!rm.ok) return rm;
			repos = { ...repos, ...rm.value };
		}
		if (rec.env !== undefined && rec.env !== null) {
			const em = parseEnvMap(rec.env, `${prefix}.env`);
			if (!em.ok) return em;
			env = { ...env, ...em.value };
		}
		if (rec.resources !== undefined && rec.resources !== null) {
			const res = parseResourcesList(rec.resources, `${prefix}.resources`);
			if (!res.ok) return res;
			for (const tag of res.value) {
				if (!resources.includes(tag)) resources.push(tag);
			}
		}
		if (rec.autoReplayEvidence !== undefined && rec.autoReplayEvidence !== null) {
			if (typeof rec.autoReplayEvidence !== "boolean") {
				return { ok: false, error: `${prefix}.autoReplayEvidence must be a boolean` };
			}
			autoReplayEvidence = rec.autoReplayEvidence;
		}
	}

	return {
		ok: true,
		value: {
			workspace,
			repos,
			env,
			harness,
			promptsDir,
			resources,
			...(autoReplayEvidence !== undefined ? { autoReplayEvidence } : {}),
		},
	};
}

export function mergeAgendaLaunch(base: AgendaLaunch, override: Partial<AgendaLaunch>): AgendaLaunch {
	const autoReplayEvidence = override.autoReplayEvidence !== undefined ? override.autoReplayEvidence : base.autoReplayEvidence;
	return {
		configPath: override.configPath !== undefined && override.configPath !== null ? override.configPath : base.configPath,
		harness: override.harness !== undefined && override.harness !== null ? override.harness : base.harness,
		promptsDir: override.promptsDir !== undefined && override.promptsDir !== null ? override.promptsDir : base.promptsDir,
		workspace: override.workspace !== undefined && override.workspace !== null ? override.workspace : base.workspace,
		repos: override.repos !== undefined ? { ...base.repos, ...override.repos } : base.repos,
		env: override.env !== undefined ? { ...base.env, ...override.env } : base.env,
		...(autoReplayEvidence !== undefined ? { autoReplayEvidence } : {}),
	};
}

export function launchToCliArgs(launch: AgendaLaunch): readonly string[] {
	const args: string[] = [];
	if (launch.harness !== null) args.push("--harness", harnessOf(launch.harness).format(launch.harness));
	if (launch.promptsDir !== null) args.push("--prompts-dir", launch.promptsDir);
	if (launch.workspace !== null) args.push("--workspace", launch.workspace);
	if (launch.autoReplayEvidence === true) args.push("--auto-replay-evidence");
	else if (launch.autoReplayEvidence === false) args.push("--no-auto-replay-evidence");
	for (const [k, v] of Object.entries(launch.env)) args.push("--env", `${k}=${v}`);
	return args;
}

export function applyMetaToLaunch(base: AgendaLaunch, meta: IssueConductorMeta | null): AgendaLaunch {
	if (meta === null) return base;
	return mergeAgendaLaunch(base, meta);
}
