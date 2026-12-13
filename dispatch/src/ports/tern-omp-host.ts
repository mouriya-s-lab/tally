import { basename, resolve } from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getEnabledPlugins, resolvePluginExtensionPaths } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { resolveBuiltinToolPlan } from "@oh-my-pi/pi-coding-agent/tools/registry";
import { expandTilde } from "@oh-my-pi/pi-utils";
import type { Millis, Result } from "../domain/model.ts";
import { MINIMAL_ROLE_TOOLS, type ProfileSeat, type SeatProfile } from "../domain/profile.ts";
import type { AskSource } from "../domain/triage.ts";
import { type AskBroker, type AskHandler, type BrokerCloseReport, startAskBroker } from "./ask-broker.ts";
import { JUDGE_SEAT_TOOLS, WORK_SEAT_TOOLS } from "./mcp-server.ts";
import {
	type BrokerAsks,
	EMPTY_OBSERVATION,
	type Heartbeat,
	heartbeat,
	judgeSeat,
	type OmpObservation,
	observeOmpSession,
	type PendingJob,
	type SeatClock,
	type SeatStatus,
} from "./omp-jsonl.ts";

type Raw = Record<string, unknown>;

export const PASTE_BYTE_LIMIT = 4_096;
export const DEFAULT_SETTLE_MS = 400;
export const TOKEN_ENV = "OMP_AFK_SOLVER_TOKEN";
export const TOKEN_FILE_ENV = "OMP_AFK_SOLVER_TOKEN_FILE";
export const MCP_URL_ENV = "OMP_DISPATCH_MCP_URL";
export const ASK_SOLVER_PLUGIN = "omp-ask-ng";

export type CommandOutput = { readonly exitCode: number; readonly stdout: string; readonly stderr: string };
export type CommandRunner = (argv: readonly string[]) => Promise<CommandOutput>;
export type SeatProfileLaunch = { readonly profile: SeatProfile; readonly seat: ProfileSeat };
export type ExtensionResolver = (cwd: string) => Promise<Result<readonly string[], string>>;
export type ToolGate = (cwd: string, tools: readonly string[]) => Promise<Result<readonly string[], string>>;
export type SeatLaunch = {
	readonly name: string;
	readonly cwd: string;
	readonly promptFile: string | null;
	readonly source: AskSource;
	readonly onAsk?: AskHandler;
	readonly broker?: AskBroker;
	readonly ompArgs?: readonly string[];
	readonly extensions?: readonly string[];
	readonly mcpServerUrl?: string;
	readonly restore?: string;
	readonly profile?: SeatProfileLaunch;
};
export type TernOmpSeat = {
	readonly block: string;
	readonly sessionId: string;
	readonly name: string;
	readonly cwd: string;
	readonly brokerUrl: string;
	readonly tokenFile: string;
	readonly brokerOwned: boolean;
	readonly baselineUsers: number;
	readonly startedAt: Millis;
	readonly command: readonly string[];
};
export type PaneSnapshot = {
	readonly block: string;
	readonly working: boolean;
	readonly quietMs: number | null;
	readonly exited: number | null;
	readonly keepOpen: boolean;
	readonly sessionFile: string | null;
	readonly cwd: string | null;
};
export type ProcessInfo = { readonly pid: number; readonly name: string; readonly argv: readonly string[] };
export type ProcessTree = { readonly child: ProcessInfo | null; readonly foreground: ProcessInfo | null };
export type SeatReport = {
	readonly seat: TernOmpSeat;
	readonly pane: PaneSnapshot | null;
	readonly sessionFile: string | null;
	readonly observation: OmpObservation;
	readonly status: SeatStatus;
	readonly heartbeat: Heartbeat;
};
export type StatusOptions = { readonly stallSeconds: number; readonly now?: Millis };
export type StopOptions = { readonly killSession?: boolean; readonly force?: boolean };
export type StopReport = {
	readonly action: "kill_session" | "close" | "already_gone";
	readonly broker: { readonly kind: "closed"; readonly report: BrokerCloseReport } | { readonly kind: "detached" };
};
export type SteerReport = { readonly mode: "paste" | "file_pointer"; readonly bytes: number; readonly baselineUsers: number };
export type InterruptKey = "Escape" | "Ctrl-c";
export type InterruptReport = { readonly foreground: ProcessInfo; readonly sent: readonly InterruptKey[]; readonly cleared: boolean };
export type InterruptRefusal = "no_foreground" | "omp_foreground";
export type TernOmpError =
	| { readonly kind: "ternFailed"; readonly argv: readonly string[]; readonly exitCode: number; readonly output: string }
	| { readonly kind: "badTernOutput"; readonly argv: readonly string[]; readonly reason: string }
	| { readonly kind: "brokerFailed"; readonly message: string }
	| { readonly kind: "promptMissing"; readonly path: string }
	| { readonly kind: "profileUnavailable"; readonly reason: string }
	| { readonly kind: "unknownSeat"; readonly block: string }
	| { readonly kind: "unknownWorktree"; readonly worktree: string }
	| { readonly kind: "paneGone"; readonly block: string }
	| { readonly kind: "paneExited"; readonly block: string; readonly code: number }
	| { readonly kind: "activeSeat"; readonly block: string; readonly working: boolean; readonly pendingJobs: readonly PendingJob[] }
	| {
			readonly kind: "interruptRefused";
			readonly block: string;
			readonly reason: InterruptRefusal;
			readonly foreground: ProcessInfo | null;
	  };
export type TernOmpHostOptions = {
	readonly run?: CommandRunner;
	readonly tern?: string;
	readonly omp?: string;
	readonly settleMs?: number;
	readonly askSolverExtensions?: ExtensionResolver;
	readonly allowedTools?: ToolGate;
	readonly ompProfile?: string | undefined;
};
export type TernOmpHost = {
	start(launch: SeatLaunch): Promise<Result<TernOmpSeat, TernOmpError>>;
	seat(block: string): TernOmpSeat | null;
	broker(block: string): AskBroker | null;
	inspect(block: string): Promise<Result<PaneSnapshot | null, TernOmpError>>;
	status(block: string, options: StatusOptions): Promise<Result<SeatReport, TernOmpError>>;
	steer(block: string, promptFile: string): Promise<Result<SteerReport, TernOmpError>>;
	interruptSubprocess(block: string): Promise<Result<InterruptReport, TernOmpError>>;
	restoreSession(worktree: string, sessionFile: string, resumePromptFile?: string | null): Promise<Result<TernOmpSeat, TernOmpError>>;
	stop(block: string, options?: StopOptions): Promise<Result<StopReport, TernOmpError>>;
};

type SeatEntry = { seat: TernOmpSeat; readonly launch: SeatLaunch; readonly broker: AskBroker };
type InspectView = { readonly pane: PaneSnapshot | null; readonly sessionPresent: boolean };

export async function spawnCommand(argv: readonly string[]): Promise<CommandOutput> {
	try {
		const child = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { exitCode, stdout, stderr };
	} catch (error) {
		return { exitCode: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
	}
}

export async function enabledAskSolverExtensions(cwd: string): Promise<Result<readonly string[], string>> {
	const plugin = (await getEnabledPlugins(cwd)).find((item) => item.name === ASK_SOLVER_PLUGIN);
	if (!plugin)
		return {
			ok: false,
			error: `the ${ASK_SOLVER_PLUGIN} plugin that provides --afk-solver is not enabled, so a minimal or named seat profile cannot load it explicitly`,
		};
	const paths = resolvePluginExtensionPaths(plugin);
	return paths.length ? { ok: true, value: paths } : { ok: false, error: `the ${ASK_SOLVER_PLUGIN} plugin declares no extension` };
}

export async function settingsAllowedTools(settings: Settings, cwd: string, tools: readonly string[]): Promise<readonly string[]> {
	const plan = await resolveBuiltinToolPlan({ cwd, hasUI: true, settings, getSessionFile: () => null, getSessionSpawns: () => null }, [
		...tools,
	]);
	return tools.filter((name) => plan.isAllowed(name));
}

export async function seatAllowedTools(cwd: string, tools: readonly string[]): Promise<Result<readonly string[], string>> {
	try {
		return { ok: true, value: await settingsAllowedTools(await Settings.loadReadOnly({ cwd }), cwd, tools) };
	} catch (error) {
		return {
			ok: false,
			error: `the omp settings for ${cwd} cannot be read to pick the minimal role tools: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

const HANDOFF_TOOLS: { readonly [Seat in ProfileSeat]: readonly string[] } = { work: WORK_SEAT_TOOLS, judge: JUDGE_SEAT_TOOLS };
function toolsFlag(tools: readonly string[], seat: ProfileSeat): string {
	return `--tools=${[...new Set([...tools, ...HANDOFF_TOOLS[seat]])].join(",")}`;
}
function skillsFlag(skills: readonly string[]): string {
	return skills.length ? `--skills=${skills.join(",")}` : "--no-skills";
}
function extensionFlags(paths: readonly string[]): string[] {
	return paths.flatMap((path) => ["--extension", path]);
}

export function profileArgs(
	launch: SeatProfileLaunch | undefined,
	askSolver: readonly string[],
	roleTools: readonly string[],
	ompProfile: string | undefined,
): string[] {
	const coordinator = ompProfile === undefined ? [] : [`--profile=${ompProfile}`];
	if (launch === undefined) return coordinator;
	const { profile, seat } = launch;
	switch (profile.kind) {
		case "default":
			return coordinator;
		case "minimal":
			return [
				...coordinator,
				"--no-extensions",
				...extensionFlags([...askSolver, ...(profile.extensions ?? []).map((path) => resolve(expandTilde(path)))]),
				skillsFlag(profile.skills ?? []),
				toolsFlag(profile.tools ?? roleTools, seat),
			];
		case "named":
			return [
				`--profile=${profile.name}`,
				...(profile.config ?? []).map((entry) => `--config=${resolve(expandTilde(entry))}`),
				...extensionFlags(askSolver),
				...(profile.tools ? [toolsFlag(profile.tools, seat)] : []),
				...(profile.skills ? [skillsFlag(profile.skills)] : []),
			];
	}
}

function record(value: unknown): Raw | null {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Raw) : null;
}
function idText(value: unknown): string | null {
	if (typeof value === "string") return value === "" ? null : value;
	return Number.isSafeInteger(value) ? String(value) : null;
}
function processInfo(value: unknown): ProcessInfo | null {
	const raw = record(value);
	if (!raw || typeof raw.pid !== "number") return null;
	const argv = Array.isArray(raw.argv) ? raw.argv.filter((part) => typeof part === "string") : [];
	return { pid: raw.pid, name: typeof raw.name === "string" ? raw.name : "", argv };
}
function paneSnapshot(block: string, raw: Raw): PaneSnapshot {
	return {
		block,
		working: raw.working === true,
		quietMs: typeof raw.quiet_ms === "number" ? raw.quiet_ms : null,
		exited: typeof raw.exited === "number" ? raw.exited : null,
		keepOpen: raw.keep_open === true,
		sessionFile: typeof raw.omp_session_file === "string" && raw.omp_session_file ? raw.omp_session_file : null,
		cwd: typeof raw.cwd === "string" ? raw.cwd : null,
	};
}
async function readObservation(sessionFile: string | null): Promise<OmpObservation> {
	if (sessionFile === null) return EMPTY_OBSERVATION;
	const file = Bun.file(sessionFile);
	return (await file.exists()) ? observeOmpSession(await file.text()) : EMPTY_OBSERVATION;
}

function stripForkArgs(args: readonly string[]): string[] {
	const cleaned: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index]!;
		if (arg === "--fork") {
			index += 1;
			continue;
		}
		if (arg.startsWith("--fork=")) continue;
		cleaned.push(arg);
	}
	return cleaned;
}

export function createTernOmpHost(options: TernOmpHostOptions = {}): TernOmpHost {
	const run = options.run ?? spawnCommand;
	const tern = options.tern ?? "tern";
	const omp = options.omp ?? "omp";
	const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
	const askSolverExtensions = options.askSolverExtensions ?? enabledAskSolverExtensions;
	const allowedTools = options.allowedTools ?? seatAllowedTools;
	const seats = new Map<string, SeatEntry>();

	const settle = async (): Promise<void> => {
		if (settleMs > 0) await Bun.sleep(settleMs);
	};
	const runTern = async (argv: readonly string[]): Promise<Result<string, TernOmpError>> => {
		const output = await run(argv);
		if (output.exitCode === 0) return { ok: true, value: output.stdout };
		return { ok: false, error: { kind: "ternFailed", argv, exitCode: output.exitCode, output: (output.stderr || output.stdout).trim() } };
	};
	const runJson = async (argv: readonly string[]): Promise<Result<Raw, TernOmpError>> => {
		const output = await runTern(argv);
		if (!output.ok) return output;
		let value: unknown;
		try {
			value = JSON.parse(output.value);
		} catch (error) {
			return { ok: false, error: { kind: "badTernOutput", argv, reason: error instanceof Error ? error.message : String(error) } };
		}
		const root = record(value);
		return root
			? { ok: true, value: root }
			: { ok: false, error: { kind: "badTernOutput", argv, reason: "the output is not a JSON object" } };
	};
	const entryOf = (block: string): Result<SeatEntry, TernOmpError> => {
		const entry = seats.get(block);
		return entry ? { ok: true, value: entry } : { ok: false, error: { kind: "unknownSeat", block } };
	};
	const inspectView = async (block: string, sessionId: string): Promise<Result<InspectView, TernOmpError>> => {
		const root = await runJson([tern, "inspect", "--json"]);
		if (!root.ok) return root;
		const panes = Array.isArray(root.value.panes) ? root.value.panes : [];
		const sessions = Array.isArray(root.value.sessions) ? root.value.sessions : [];
		const pane = panes.map(record).find((raw) => raw !== null && idText(raw.pane ?? raw.block) === block);
		return {
			ok: true,
			value: {
				pane: pane ? paneSnapshot(block, pane) : null,
				sessionPresent: sessions.some((session) => idText(record(session)?.id) === sessionId),
			},
		};
	};
	const processTree = async (block: string): Promise<Result<ProcessTree, TernOmpError>> => {
		const root = await runJson([tern, "process", block, "--json"]);
		if (!root.ok) return root;
		return { ok: true, value: { child: processInfo(root.value.child), foreground: processInfo(root.value.foreground) } };
	};
	const promptMissing = async (path: string): Promise<boolean> => !(await Bun.file(path).exists());
	const launchSeat = async (
		launch: SeatLaunch,
		broker: AskBroker,
		owned: boolean,
		baselineUsers: number,
	): Promise<Result<TernOmpSeat, TernOmpError>> => {
		const cwd = resolve(launch.cwd);
		const profile = launch.profile;
		const askSolver: Result<readonly string[], string> =
			profile === undefined || profile.profile.kind === "default" ? { ok: true, value: [] } : await askSolverExtensions(cwd);
		if (!askSolver.ok) return { ok: false, error: { kind: "profileUnavailable", reason: askSolver.error } };
		const roleTools: Result<readonly string[], string> =
			profile?.profile.kind === "minimal" && profile.profile.tools === undefined
				? await allowedTools(cwd, MINIMAL_ROLE_TOOLS[profile.seat])
				: { ok: true, value: [] };
		if (!roleTools.ok) return { ok: false, error: { kind: "profileUnavailable", reason: roleTools.error } };
		const restore = launch.restore === undefined ? undefined : resolve(launch.restore);
		const ompArgs = restore === undefined ? (launch.ompArgs ?? []) : stripForkArgs(launch.ompArgs ?? []);
		const argv = [
			tern,
			"new",
			"session",
			launch.name,
			"--cwd",
			cwd,
			"--keep-open",
			"--json",
			"--",
			"env",
			"-u",
			TOKEN_ENV,
			`${TOKEN_FILE_ENV}=${broker.tokenFile}`,
			...(launch.mcpServerUrl === undefined ? [] : [`${MCP_URL_ENV}=${launch.mcpServerUrl}`]),
			omp,
			"--no-title",
			...profileArgs(profile, askSolver.value, roleTools.value, options.ompProfile),
			"--afk-solver",
			broker.url,
			...(launch.extensions ?? []).flatMap((path) => ["--extension", resolve(path)]),
			...ompArgs,
			...(restore === undefined ? [] : ["--restore", restore]),
			...(restore === undefined && launch.promptFile !== null ? [`@${resolve(launch.promptFile)}`] : []),
		];
		const created = await runJson(argv);
		if (!created.ok) return created;
		const block = idText(created.value.block ?? created.value.pane);
		const sessionId = idText(created.value.session ?? created.value.session_id);
		if (block === null || sessionId === null)
			return { ok: false, error: { kind: "badTernOutput", argv, reason: "tern new session returned no block or session id" } };
		const seat: TernOmpSeat = {
			block,
			sessionId,
			name: launch.name,
			cwd,
			brokerUrl: broker.url,
			tokenFile: broker.tokenFile,
			brokerOwned: owned,
			baselineUsers,
			startedAt: Date.now(),
			command: argv,
		};
		seats.set(block, { seat, launch, broker });
		return { ok: true, value: seat };
	};

	return {
		async start(launch) {
			if (launch.restore === undefined && launch.promptFile !== null && (await promptMissing(resolve(launch.promptFile))))
				return { ok: false, error: { kind: "promptMissing", path: resolve(launch.promptFile) } };
			if (launch.broker) return launchSeat(launch, launch.broker, false, 0);
			const started = await startAskBroker(launch.onAsk ? { source: launch.source, onAsk: launch.onAsk } : { source: launch.source });
			if (!started.ok) return { ok: false, error: { kind: "brokerFailed", message: started.error.message } };
			const launched = await launchSeat(launch, started.value, true, 0);
			if (!launched.ok) await started.value.close();
			return launched;
		},
		seat: (block) => seats.get(block)?.seat ?? null,
		broker: (block) => seats.get(block)?.broker ?? null,
		async inspect(block) {
			const entry = entryOf(block);
			if (!entry.ok) return entry;
			const view = await inspectView(block, entry.value.seat.sessionId);
			return view.ok ? { ok: true, value: view.value.pane } : view;
		},
		async status(block, statusOptions) {
			const entry = entryOf(block);
			if (!entry.ok) return entry;
			const { seat, broker } = entry.value;
			const view = await inspectView(block, seat.sessionId);
			if (!view.ok) return view;
			const { pane } = view.value;
			const sessionFile = pane?.sessionFile ?? null;
			const observation = await readObservation(sessionFile);
			const asks: BrokerAsks = broker.isClosed()
				? { kind: "unreachable", error: "the ask broker is closed" }
				: { kind: "reachable", pending: broker.pending() };
			const clock: SeatClock = { now: statusOptions.now ?? Date.now(), since: seat.startedAt, stallSeconds: statusOptions.stallSeconds };
			const status = judgeSeat({ pane, observation, broker: asks, baselineUsers: seat.baselineUsers, clock });
			return {
				ok: true,
				value: {
					seat,
					pane,
					sessionFile,
					observation,
					status,
					heartbeat: heartbeat({ status, observation, broker: asks, clock, surfaceTail: null }),
				},
			};
		},
		async steer(block, promptFile) {
			const entry = entryOf(block);
			if (!entry.ok) return entry;
			const path = resolve(promptFile);
			if (await promptMissing(path)) return { ok: false, error: { kind: "promptMissing", path } };
			const view = await inspectView(block, entry.value.seat.sessionId);
			if (!view.ok) return view;
			const { pane } = view.value;
			if (pane === null) return { ok: false, error: { kind: "paneGone", block } };
			if (pane.exited !== null) return { ok: false, error: { kind: "paneExited", block, code: pane.exited } };
			const { userCount } = await readObservation(pane.sessionFile);
			entry.value.seat = { ...entry.value.seat, baselineUsers: userCount };
			const bytes = await Bun.file(path).bytes();
			const mode = bytes.length <= PASTE_BYTE_LIMIT ? "paste" : "file_pointer";
			const text = mode === "paste" ? new TextDecoder().decode(bytes) : `Read the task file ${path} in full and carry it out.`;
			const pasted = await runTern([tern, "send", block, "paste", text, "--json"]);
			if (!pasted.ok) return pasted;
			await settle();
			const submitted = await runTern([tern, "send", block, "keys", "Return", "--json"]);
			if (!submitted.ok) return submitted;
			return { ok: true, value: { mode, bytes: bytes.length, baselineUsers: userCount } };
		},
		async interruptSubprocess(block) {
			const entry = entryOf(block);
			if (!entry.ok) return entry;
			const tree = await processTree(block);
			if (!tree.ok) return tree;
			const { child, foreground } = tree.value;
			if (foreground === null) return { ok: false, error: { kind: "interruptRefused", block, reason: "no_foreground", foreground } };
			if (foreground.pid === child?.pid || foreground.name === basename(omp) || basename(foreground.argv[0] ?? "") === basename(omp))
				return { ok: false, error: { kind: "interruptRefused", block, reason: "omp_foreground", foreground } };
			const sent: InterruptKey[] = [];
			for (const key of ["Escape", "Ctrl-c"] as const) {
				const pressed = await runTern([tern, "send", block, "keys", key, "--json"]);
				if (!pressed.ok) return pressed;
				sent.push(key);
				await settle();
				const after = await processTree(block);
				if (!after.ok) return after;
				if (after.value.foreground?.pid !== foreground.pid) return { ok: true, value: { foreground, sent, cleared: true } };
			}
			return { ok: true, value: { foreground, sent, cleared: false } };
		},
		async restoreSession(worktree, sessionFile) {
			const cwd = resolve(worktree);
			const previous = [...seats.values()].filter((entry) => entry.seat.cwd === cwd).at(-1);
			if (!previous) return { ok: false, error: { kind: "unknownWorktree", worktree: cwd } };
			const { seat } = previous;
			const view = await inspectView(seat.block, seat.sessionId);
			if (!view.ok) return view;
			const retire = view.value.sessionPresent
				? [tern, "kill", "session", seat.sessionId]
				: view.value.pane === null
					? null
					: [tern, "close", seat.block];
			if (retire !== null) {
				const retired = await runTern(retire);
				if (!retired.ok) return retired;
			}
			seats.delete(seat.block);
			const restore = resolve(sessionFile);
			const { userCount } = await readObservation(restore);
			const launched = await launchSeat(
				{ ...previous.launch, promptFile: null, ompArgs: stripForkArgs(previous.launch.ompArgs ?? []), restore },
				previous.broker,
				seat.brokerOwned,
				userCount,
			);
			if (!launched.ok && seat.brokerOwned) await previous.broker.close();
			return launched;
		},
		async stop(block, stopOptions = {}) {
			const entry = entryOf(block);
			if (!entry.ok) return entry;
			const { seat, broker } = entry.value;
			const killSession = stopOptions.killSession === true;
			const force = stopOptions.force === true;
			const view = await inspectView(block, seat.sessionId);
			if (!view.ok && !force) return view;
			const pane = view.ok ? view.value.pane : null;
			if (!force && pane !== null && pane.exited === null) {
				const { pendingJobs } = await readObservation(pane.sessionFile);
				if (pane.working || pendingJobs.length)
					return { ok: false, error: { kind: "activeSeat", block, working: pane.working, pendingJobs } };
			}
			const present = view.ok ? (killSession ? view.value.sessionPresent : pane !== null) : true;
			if (present) {
				const closed = await runTern(killSession ? [tern, "kill", "session", seat.sessionId] : [tern, "close", block]);
				if (!closed.ok) return closed;
			}
			const brokerReport: StopReport["broker"] = seat.brokerOwned ? { kind: "closed", report: await broker.close() } : { kind: "detached" };
			seats.delete(block);
			return { ok: true, value: { action: present ? (killSession ? "kill_session" : "close") : "already_gone", broker: brokerReport } };
		},
	};
}
