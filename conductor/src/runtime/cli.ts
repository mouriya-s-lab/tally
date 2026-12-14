#!/usr/bin/env bun
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRef, refKey } from "../../../skills/gh-contract/src/contract/index.ts";
import { parseHarnessSpec } from "../domain/dsl.ts";
import type { ConductorPolicy } from "../domain/types.ts";
import { createSeatHost } from "../ports/seat-host.ts";
import { createLiveTallyContractPort } from "../ports/tally-contract.ts";
import { createWorktreeManager } from "../ports/worktrees.ts";
import { expandPath, loadConductorConfig } from "./config.ts";
import { runAgendaDaemon } from "./daemon.ts";
import { agendaIdForRef, daemonLogPath, isPidAlive, listAgendas, loadAgendaState, readAgendaEvents, readPidLock } from "./store.ts";

const HELP = `tally-conductor — standalone daemon issue processor for tally

Usage:
  tally-conductor run <owner/repo#N> [--config PATH] [--harness omp|omp:<profile>|agy|oar:<rt>] [--prompts-dir DIR] [--once] [--json]
  tally-conductor start <owner/repo#N> [--config PATH] [--harness omp|omp:<profile>|agy|oar:<rt>] [--prompts-dir DIR] [--json]
  tally-conductor status <owner/repo#N> [--config PATH] [--json]
  tally-conductor ls [--config PATH] [--json]
  tally-conductor stop <owner/repo#N> [--config PATH]
  tally-conductor logs <owner/repo#N> [--tail N] [--config PATH]
  tally-conductor config [--config PATH] [--json]`;

type ParsedArgs = {
	readonly positional: string[];
	readonly values: Map<string, string>;
	readonly bools: Set<string>;
};

function parseArgs(argv: readonly string[]): ParsedArgs {
	const valued = new Set(["--config", "--harness", "--prompts-dir", "--tail"]);
	const bools = new Set(["--once", "--json", "--help", "-h"]);
	const out: ParsedArgs = { positional: [], values: new Map(), bools: new Set() };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]!;
		if (valued.has(arg)) {
			const val = argv[i + 1];
			if (val === undefined) throw new Error(`${arg} requires a value`);
			out.values.set(arg, val);
			i += 1;
		} else if (bools.has(arg)) {
			out.bools.add(arg);
		} else if (arg.startsWith("--")) {
			throw new Error(`Unknown option: ${arg}`);
		} else {
			out.positional.push(arg);
		}
	}
	return out;
}

function applyPolicyOverrides(policy: ConductorPolicy, args: ParsedArgs): ConductorPolicy {
	let routing = policy.routing;
	const harnessArg = args.values.get("--harness");
	if (harnessArg !== undefined) {
		const parsed = parseHarnessSpec(harnessArg, "--harness");
		if (!parsed.ok) throw new Error(parsed.error);
		routing = { ...routing, defaultHarness: parsed.value };
	}
	const promptsArg = args.values.get("--prompts-dir");
	if (promptsArg !== undefined) {
		routing = { ...routing, promptsDir: expandPath(promptsArg) };
	}
	return { ...policy, routing };
}

export async function spawnDetachedConductor(options: {
	readonly reference: string;
	readonly dataDir: string;
	readonly configPath?: string;
	readonly extraArgs?: readonly string[];
}): Promise<
	| { readonly kind: "started"; readonly pid: number; readonly logPath: string }
	| { readonly kind: "existing"; readonly pid: number; readonly logPath: string }
> {
	const ref = parseRef(options.reference);
	if (ref === null) throw new Error(`Invalid issue reference: ${options.reference}`);
	const agendaId = agendaIdForRef(ref);
	const existing = await readPidLock(options.dataDir, agendaId);
	if (existing !== null && isPidAlive(existing.pid)) {
		return { kind: "existing", pid: existing.pid, logPath: existing.logPath };
	}
	const logPath = daemonLogPath(options.dataDir, agendaId);
	await mkdir(dirname(logPath), { recursive: true, mode: 0o700 });
	const logFile = await open(logPath, "a", 0o600);
	const cliEntry = fileURLToPath(import.meta.url);
	const argv = [
		process.execPath,
		cliEntry,
		"run",
		refKey(ref),
		...(options.configPath ? ["--config", options.configPath] : []),
		...(options.extraArgs ?? []),
	];
	try {
		const child = Bun.spawn(argv, {
			stdin: "ignore",
			stdout: logFile.fd,
			stderr: logFile.fd,
			detached: true,
		});
		child.unref();
		return { kind: "started", pid: child.pid, logPath };
	} finally {
		await logFile.close();
	}
}

async function main(): Promise<number> {
	const raw = process.argv.slice(2);
	const args = parseArgs(raw);
	const cmd = args.positional[0];
	if (cmd === undefined || cmd === "help" || args.bools.has("--help") || args.bools.has("-h")) {
		process.stdout.write(`${HELP}\n`);
		return 0;
	}
	const loaded = await loadConductorConfig(args.values.get("--config") ?? null);
	if (!loaded.ok) {
		process.stderr.write(`tally-conductor: ${loaded.error}\n`);
		return 2;
	}
	const config = loaded.value;
	const json = args.bools.has("--json");

	switch (cmd) {
		case "config": {
			const policy = applyPolicyOverrides(config.policy, args);
			if (json) process.stdout.write(`${JSON.stringify({ ...config, policy }, null, 2)}\n`);
			else {
				process.stdout.write(`configPath: ${config.configPath}\n`);
				process.stdout.write(`dataDir: ${config.dataDir}\n`);
				process.stdout.write(`defaultHarness: ${JSON.stringify(policy.routing.defaultHarness)}\n`);
				process.stdout.write(`promptsDir: ${policy.routing.promptsDir ?? "(built-in)"}\n`);
			}
			return 0;
		}
		case "ls": {
			const list = await listAgendas(config.dataDir);
			if (json) {
				process.stdout.write(`${JSON.stringify(list, null, 2)}\n`);
				return 0;
			}
			if (list.length === 0) {
				process.stdout.write("No agendas found.\n");
				return 0;
			}
			for (const a of list) {
				process.stdout.write(`${a.rootKey}\tstatus=${a.status}\tpid=${a.pid ?? "-"}\titems=${a.itemCount}\tseats=${a.activeSeatCount}\n`);
			}
			return 0;
		}
		case "status": {
			const refArg = args.positional[1];
			const ref = refArg ? parseRef(refArg) : null;
			if (ref === null) {
				process.stderr.write("tally-conductor status requires <owner/repo#N>\n");
				return 2;
			}
			const agendaId = agendaIdForRef(ref);
			const state = await loadAgendaState(config.dataDir, agendaId);
			if (state === null) {
				process.stderr.write(`No state found for ${refKey(ref)}\n`);
				return 1;
			}
			const lock = await readPidLock(config.dataDir, agendaId);
			const alive = lock !== null && isPidAlive(lock.pid);
			if (json) {
				process.stdout.write(`${JSON.stringify({ state, daemon: { pid: alive ? lock.pid : null, alive } }, null, 2)}\n`);
				return 0;
			}
			process.stdout.write(`${state.rootKey} (${state.status}) daemon=${alive ? `pid:${lock.pid}` : "stopped"}\n`);
			for (const item of Object.values(state.items)) {
				process.stdout.write(`  item ${item.spec.key}: ${item.stage.kind}${item.prRef ? ` (PR #${item.prRef.number})` : ""}\n`);
			}
			if (state.integration !== null) {
				process.stdout.write(`  integration ${state.integration.spec.key}: ${state.integration.stage.kind}\n`);
			}
			if (state.closure !== null) {
				process.stdout.write(`  closure: ${state.closure.kind}\n`);
			}
			return 0;
		}
		case "logs": {
			const refArg = args.positional[1];
			const ref = refArg ? parseRef(refArg) : null;
			if (ref === null) {
				process.stderr.write("tally-conductor logs requires <owner/repo#N>\n");
				return 2;
			}
			const tail = Number(args.values.get("--tail") ?? "50");
			const events = await readAgendaEvents(config.dataDir, agendaIdForRef(ref), Number.isFinite(tail) && tail > 0 ? tail : 50);
			for (const ev of events) {
				process.stdout.write(`[${ev.at}] ${ev.kind}${ev.target ? ` (${ev.target})` : ""}: ${ev.detail}\n`);
			}
			return 0;
		}
		case "stop": {
			const refArg = args.positional[1];
			const ref = refArg ? parseRef(refArg) : null;
			if (ref === null) {
				process.stderr.write("tally-conductor stop requires <owner/repo#N>\n");
				return 2;
			}
			const lock = await readPidLock(config.dataDir, agendaIdForRef(ref));
			if (lock === null || !isPidAlive(lock.pid)) {
				process.stdout.write(`${refKey(ref)} is not running.\n`);
				return 0;
			}
			process.kill(lock.pid, "SIGTERM");
			process.stdout.write(`Sent SIGTERM to ${refKey(ref)} daemon (PID ${lock.pid}).\n`);
			return 0;
		}
		case "start": {
			const refArg = args.positional[1];
			const ref = refArg ? parseRef(refArg) : null;
			if (ref === null) {
				process.stderr.write("tally-conductor start requires <owner/repo#N>\n");
				return 2;
			}
			const extraArgs: string[] = [];
			if (args.values.has("--harness")) extraArgs.push("--harness", args.values.get("--harness")!);
			if (args.values.has("--prompts-dir")) extraArgs.push("--prompts-dir", args.values.get("--prompts-dir")!);
			const started = await spawnDetachedConductor({
				reference: refKey(ref),
				dataDir: config.dataDir,
				configPath: args.values.get("--config"),
				extraArgs,
			});
			if (json) process.stdout.write(`${JSON.stringify(started, null, 2)}\n`);
			else if (started.kind === "existing") {
				process.stdout.write(`${refKey(ref)} already running (PID ${started.pid}, log: ${started.logPath})\n`);
			} else {
				process.stdout.write(`Started daemon for ${refKey(ref)} (PID ${started.pid}, log: ${started.logPath})\n`);
			}
			return 0;
		}
		case "run": {
			const refArg = args.positional[1];
			const ref = refArg ? parseRef(refArg) : null;
			if (ref === null) {
				process.stderr.write("tally-conductor run requires <owner/repo#N>\n");
				return 2;
			}
			const policy = applyPolicyOverrides(config.policy, args);
			const worktrees = createWorktreeManager(`${config.dataDir}/repos`);
			const seatHost = createSeatHost({ dataDir: config.dataDir, worktrees });
			const contract = createLiveTallyContractPort();
			const result = await runAgendaDaemon({
				rootRef: ref,
				dataDir: config.dataDir,
				policy,
				contract,
				seatHost,
				once: args.bools.has("--once"),
			});
			if (!result.ok) {
				process.stderr.write(`tally-conductor: ${result.error}\n`);
				return 1;
			}
			if (json) process.stdout.write(`${JSON.stringify(result.value.state, null, 2)}\n`);
			return result.value.exitCode;
		}
		default:
			process.stderr.write(`Unknown subcommand "${cmd}". Run tally-conductor --help.\n`);
			return 2;
	}
}

if (import.meta.main) {
	main()
		.then((code) => {
			process.exitCode = code;
		})
		.catch((error) => {
			process.stderr.write(`tally-conductor: ${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 2;
		});
}
