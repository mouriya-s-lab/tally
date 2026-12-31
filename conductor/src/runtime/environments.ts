import type { Result } from "../domain/types.ts";

export type EnvironmentConfig = {
	readonly probe: string;
	readonly timeoutMs: number;
	readonly maxLoad: number;
	readonly minMemoryFreeMb: number;
	readonly minDiskFreeMb: number;
};

export type EnvironmentConfigs = Readonly<Record<string, EnvironmentConfig>>;

export type EnvironmentLoadReport = {
	readonly online: boolean;
	readonly load?: number;
	readonly memoryFreeMb?: number;
	readonly diskFreeMb?: number;
	readonly reason?: string;
};

export type EnvironmentProbeOutcome =
	| { readonly ok: true; readonly load: { readonly load: number; readonly memoryFreeMb: number; readonly diskFreeMb: number } }
	| { readonly ok: false; readonly reason: string };

export type EnvironmentAvailability = {
	readonly configured: boolean;
	readonly available: boolean;
	readonly reason: string | null;
	readonly score: number;
};

export const DEFAULT_ENVIRONMENT_PROBE_TIMEOUT_MS = 5_000;

const RESOURCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function finiteNonNegative(raw: unknown): raw is number {
	return typeof raw === "number" && Number.isFinite(raw) && raw >= 0;
}

function parseEnvironment(raw: unknown, path: string): Result<EnvironmentConfig, string> {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { ok: false, error: `${path} must be a mapping` };
	}
	const rec = raw as Record<string, unknown>;
	const allowed = new Set(["probe", "timeoutMs", "maxLoad", "minMemoryFreeMb", "minDiskFreeMb"]);
	for (const key of Object.keys(rec)) {
		if (!allowed.has(key)) {
			return { ok: false, error: `${path}.${key}: unknown key (allowed: ${[...allowed].join(", ")})` };
		}
	}
	if (typeof rec.probe !== "string" || rec.probe.trim() === "") {
		return { ok: false, error: `${path}.probe must be a nonempty command string` };
	}
	const timeoutMs = rec.timeoutMs === undefined ? DEFAULT_ENVIRONMENT_PROBE_TIMEOUT_MS : rec.timeoutMs;
	if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs <= 0) {
		return { ok: false, error: `${path}.timeoutMs must be a positive integer` };
	}
	for (const field of ["maxLoad", "minMemoryFreeMb", "minDiskFreeMb"] as const) {
		if (!finiteNonNegative(rec[field])) {
			return { ok: false, error: `${path}.${field} must be a non-negative number` };
		}
	}
	return {
		ok: true,
		value: {
			probe: rec.probe.trim(),
			timeoutMs,
			maxLoad: rec.maxLoad as number,
			minMemoryFreeMb: rec.minMemoryFreeMb as number,
			minDiskFreeMb: rec.minDiskFreeMb as number,
		},
	};
}

export function parseEnvironments(raw: unknown, path = "environments"): Result<EnvironmentConfigs, string> {
	if (raw === undefined || raw === null) return { ok: true, value: {} };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: `${path} must be a mapping of environment name to probe configuration` };
	}
	const out: Record<string, EnvironmentConfig> = {};
	for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!RESOURCE_NAME.test(name)) return { ok: false, error: `${path}.${name}: expected <name>` };
		const parsed = parseEnvironment(value, `${path}.${name}`);
		if (!parsed.ok) return parsed;
		out[name] = parsed.value;
	}
	return { ok: true, value: out };
}

export function mergeEnvironments(base: EnvironmentConfigs | undefined, override: EnvironmentConfigs | undefined): EnvironmentConfigs {
	return { ...(base ?? {}), ...(override ?? {}) };
}

function parseProbeOutput(text: string): EnvironmentProbeOutcome {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return { ok: false, reason: "probe output is not JSON" };
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		return { ok: false, reason: "probe output must be a JSON object" };
	}
	const rec = raw as Record<string, unknown>;
	if (rec.online === false) {
		return { ok: false, reason: typeof rec.reason === "string" && rec.reason !== "" ? `offline: ${rec.reason}` : "offline" };
	}
	if (rec.online !== undefined && rec.online !== true) {
		return { ok: false, reason: "probe online field must be boolean" };
	}
	if (!finiteNonNegative(rec.load) || !finiteNonNegative(rec.memoryFreeMb) || !finiteNonNegative(rec.diskFreeMb)) {
		return { ok: false, reason: "probe output must contain non-negative load, memoryFreeMb and diskFreeMb" };
	}
	return { ok: true, load: { load: rec.load, memoryFreeMb: rec.memoryFreeMb, diskFreeMb: rec.diskFreeMb } };
}

export async function probeEnvironment(config: EnvironmentConfig): Promise<EnvironmentProbeOutcome> {
	let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		proc = Bun.spawn(["sh", "-c", config.probe], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			detached: true,
		});
	} catch (error) {
		return { ok: false, reason: `probe failed to start: ${error instanceof Error ? error.message : String(error)}` };
	}
	const killGroup = (): void => {
		try {
			process.kill(-proc.pid, "SIGKILL");
		} catch {}
		try {
			proc.kill("SIGKILL");
		} catch {}
	};
	let timedOut = false;
	const timeoutResolver = Promise.withResolvers<"timeout">();
	const timeout = timeoutResolver.promise;
	const timer = setTimeout(() => {
		timedOut = true;
		killGroup();
		timeoutResolver.resolve("timeout");
	}, config.timeoutMs);
	const exited = proc.exited.then(
		(code) => ({ kind: "exit" as const, code }),
		() => ({ kind: "exit" as const, code: null }),
	);
	const stdout = new Response(proc.stdout).text().catch(() => "");
	const stderr = new Response(proc.stderr).text().catch(() => "");
	const timedOutResult = { ok: false as const, reason: `probe timed out after ${config.timeoutMs}ms` };
	try {
		const first = await Promise.race([exited, timeout]);
		if (first === "timeout" || timedOut) return timedOutResult;
		const output = await Promise.race([
			Promise.all([stdout, stderr]).then(([out, err]) => ({ kind: "output" as const, out, err })),
			timeout,
		]);
		if (output === "timeout" || timedOut) return timedOutResult;
		if (first.code !== 0) {
			const detail = output.err.trim() !== "" ? `: ${output.err.trim().slice(0, 200)}` : "";
			return { ok: false, reason: `probe exited ${first.code ?? "unknown"}${detail}` };
		}
		return parseProbeOutput(output.out);
	} finally {
		clearTimeout(timer);
	}
}

export function evaluateEnvironment(
	config: EnvironmentConfig | undefined,
	probe: EnvironmentProbeOutcome | undefined,
): EnvironmentAvailability {
	if (config === undefined) return { configured: false, available: false, reason: "not configured", score: 0 };
	if (probe === undefined) return { configured: true, available: false, reason: "probe not run", score: 0 };
	if (!probe.ok) return { configured: true, available: false, reason: probe.reason, score: 0 };
	const { load, memoryFreeMb, diskFreeMb } = probe.load;
	if (load > config.maxLoad) {
		return { configured: true, available: false, reason: `load ${load} > maxLoad ${config.maxLoad}`, score: 0 };
	}
	if (memoryFreeMb < config.minMemoryFreeMb) {
		return {
			configured: true,
			available: false,
			reason: `memoryFreeMb ${memoryFreeMb} < minMemoryFreeMb ${config.minMemoryFreeMb}`,
			score: 0,
		};
	}
	if (diskFreeMb < config.minDiskFreeMb) {
		return {
			configured: true,
			available: false,
			reason: `diskFreeMb ${diskFreeMb} < minDiskFreeMb ${config.minDiskFreeMb}`,
			score: 0,
		};
	}
	const loadHeadroom = config.maxLoad === 0 ? 0 : (config.maxLoad - load) / config.maxLoad;
	const memoryHeadroom = config.minMemoryFreeMb === 0 ? memoryFreeMb : (memoryFreeMb - config.minMemoryFreeMb) / config.minMemoryFreeMb;
	const diskHeadroom = config.minDiskFreeMb === 0 ? diskFreeMb : (diskFreeMb - config.minDiskFreeMb) / config.minDiskFreeMb;
	return { configured: true, available: true, reason: null, score: loadHeadroom + memoryHeadroom + diskHeadroom };
}

export type EnvironmentSnapshot = ReadonlyMap<string, EnvironmentAvailability>;

export async function probeEnvironments(configs: EnvironmentConfigs | undefined, names: readonly string[]): Promise<EnvironmentSnapshot> {
	const unique = [...new Set(names)];
	const out = new Map<string, EnvironmentAvailability>();
	await Promise.all(
		unique.map(async (name) => {
			const config = configs?.[name];
			if (config === undefined) {
				out.set(name, { configured: false, available: false, reason: "not configured", score: 0 });
				return;
			}
			const probe = await probeEnvironment(config);
			out.set(name, evaluateEnvironment(config, probe));
		}),
	);
	return out;
}
