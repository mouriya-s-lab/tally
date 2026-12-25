import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Result } from "../domain/types.ts";
import type { GatewayModelLimits } from "./gateway.ts";

const STOP_TIMEOUT_MS = 15_000;
const COMMAND_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_TOKENS_PER_REQUEST = 32_000;
const STDERR_DRAIN_MS = 1_000;
const SHEBANG_LIMIT = 256;
const SOCKET_PATH_LIMIT = process.platform === "darwin" ? 103 : 107;

export const DIM_TOKEN_ENV = "TALLY_GATEWAY_TOKEN";

export type DimServerSpec = {
	readonly home: string;
	readonly seatEnv: Readonly<Record<string, string>>;
	readonly gatewayUrl: string;
	readonly token: string;
	readonly model: string;
	readonly effort: string;
	readonly limits: GatewayModelLimits;
};

const onDaemonPath = (command: string): string | null => Bun.which(command, { PATH: process.env.PATH ?? "" });

export function dimCommand(): string {
	const configured = process.env.OAR_DIM_BIN || "dim";
	return onDaemonPath(configured) ?? configured;
}

async function dimInvocation(): Promise<readonly string[]> {
	const command = dimCommand();
	if (!isAbsolute(command) || !existsSync(command)) throw new Error(`${command} is not an installed command`);
	const [firstLine = ""] = (await Bun.file(command).slice(0, SHEBANG_LIMIT).text()).split("\n", 1);
	const [interpreter, ...args] = /^#!\s*\S*\/env\s+(?:-S\s+)?(.+)$/.exec(firstLine)?.[1]?.trim().split(/\s+/) ?? [];
	if (interpreter === undefined) return [command];
	const resolved = onDaemonPath(interpreter);
	if (resolved === null) throw new Error(`${interpreter}, which runs ${command}, is not an installed command`);
	return [resolved, ...args, command];
}

type DimExit = { readonly code: number; readonly timedOut: boolean; readonly stderr: string };

async function runDim(
	home: string,
	args: readonly string[],
	options: { readonly timeout: number; readonly env?: Readonly<Record<string, string>> },
): Promise<DimExit> {
	const proc = Bun.spawn([...(await dimInvocation()), "--home", home, ...args], {
		cwd: home,
		env: { ...process.env, ...options.env },
		stdin: "ignore",
		stdout: "ignore",
		stderr: "pipe",
		timeout: options.timeout,
		killSignal: "SIGKILL",
	});
	const code = await proc.exited;
	if (code === 0) return { code, timedOut: false, stderr: "" };
	const stderr = await Promise.race([new Response(proc.stderr).text(), Bun.sleep(STDERR_DRAIN_MS).then(() => "")]);
	return { code, timedOut: proc.signalCode !== null, stderr: stderr.trim() };
}

export async function stopDimServer(home: string): Promise<Result<null, string>> {
	if (!existsSync(home)) return { ok: true, value: null };
	const failed = (detail: string): Result<null, string> => ({
		ok: false,
		error: `dim App Server of ${home} could not be stopped (${detail}); run: dim --home ${home} daemon stop`,
	});
	try {
		const exit = await runDim(home, ["daemon", "stop"], { timeout: STOP_TIMEOUT_MS });
		if (exit.code === 0) return { ok: true, value: null };
		return failed(exit.timedOut ? `no answer within ${STOP_TIMEOUT_MS / 1000}s` : `exit code ${exit.code}: ${exit.stderr}`);
	} catch (error) {
		return failed(error instanceof Error ? error.message : String(error));
	}
}

function dimModelConfig(spec: DimServerSpec): string {
	return JSON.stringify({
		defaultModel: { providerId: "omp", modelId: spec.model },
		providers: [
			{
				id: "omp",
				kind: "openai-responses",
				baseUrl: `${spec.gatewayUrl}/v1`,
				apiKeyEnv: DIM_TOKEN_ENV,
				models: [
					{
						id: spec.model,
						contextWindow: spec.limits.contextWindow,
						maxOutputTokens: spec.limits.maxOutputTokens,
						config: {
							maxTokens: Math.min(MAX_OUTPUT_TOKENS_PER_REQUEST, spec.limits.maxOutputTokens),
							reasoning: { effort: spec.effort },
						},
					},
				],
			},
		],
	});
}

export async function startDimServer(spec: DimServerSpec): Promise<Result<{ readonly launchArgs: readonly string[] }, string>> {
	await mkdir(spec.home, { recursive: true, mode: 0o700 });
	const home = await realpath(spec.home);
	const socketPath = join(home, "rust", "daemon.sock");
	if (Buffer.byteLength(socketPath) > SOCKET_PATH_LIMIT) {
		return { ok: false, error: `dim cannot listen on ${socketPath}: longer than ${SOCKET_PATH_LIMIT} bytes; use a shorter dataDir` };
	}

	const run = async (args: readonly string[], env: Readonly<Record<string, string>>): Promise<string | null> => {
		const label = `dim ${args.slice(0, 2).join(" ")}`;
		try {
			const { code, stderr } = await runDim(home, args, { timeout: COMMAND_TIMEOUT_MS, env });
			if (code === 0) return null;
			const daemonLog = await readFile(join(home, "rust", "daemon.log"), "utf8").catch(() => "");
			const detail = [stderr, daemonLog.trimEnd().split("\n").at(-1) ?? ""].filter((line) => line !== "").join(": ");
			return `${label} exited with ${code}: ${detail}`.replaceAll(spec.token, "<gateway token>");
		} catch (error) {
			return `${label} failed: ${error instanceof Error ? error.message : String(error)}`;
		}
	};

	const executionFile = join(home, "tally-execution.json");
	const modelFile = join(home, "tally-model.json");
	await writeFile(executionFile, JSON.stringify({ sandbox: true, network: true, strict: false, env: Object.keys(spec.seatEnv) }), {
		mode: 0o600,
	});
	await writeFile(modelFile, dimModelConfig(spec), { mode: 0o600 });

	const stoppedBefore = await stopDimServer(home);
	if (!stoppedBefore.ok) return stoppedBefore;
	const settingsError = await run(["settings", "set", "execution", executionFile], {});
	const stoppedAfter = await stopDimServer(home);
	if (settingsError !== null) return { ok: false, error: settingsError };
	if (!stoppedAfter.ok) return stoppedAfter;
	const startError = await run(["runtime", "list", "--model-config", modelFile], { ...spec.seatEnv, [DIM_TOKEN_ENV]: spec.token });
	if (startError !== null) return { ok: false, error: startError };
	return { ok: true, value: { launchArgs: ["--home", home, "--model-config", modelFile] } };
}
