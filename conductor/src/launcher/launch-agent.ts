import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Result } from "../domain/types.ts";
import { LAUNCHER_PORT } from "./link.ts";

export const LAUNCHER_LABEL = "com.tally.conductor-launcher";
export const LEGACY_LAUNCHER_LABEL = "com.ohmyomp.dispatch-launcher";

const cliPath = fileURLToPath(new URL("./cli.ts", import.meta.url));
const plistPath = (label: string): string => join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
const logPath = (suffix: "out" | "err"): string => join(homedir(), "Library", "Logs", `${LAUNCHER_LABEL}.${suffix}.log`);
const launchctlTarget = (label: string): string => `gui/${process.getuid?.() ?? ""}/${label}`;

export type LauncherStatus = {
	readonly plist: string;
	readonly installed: boolean;
	readonly loaded: boolean;
	readonly responding: boolean;
};

async function runCmd(
	cmd: string,
	args: readonly string[],
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
	const proc = Bun.spawn([cmd, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, stdout, stderr };
}

function escapeXml(value: string): string {
	return value.replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[ch] ?? ch);
}

function onPath(name: string): string | null {
	for (const dir of (process.env.PATH ?? "").split(":").filter((p) => p.length > 0)) {
		const candidate = join(dir, name);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

function bunOnPath(): string | null {
	for (const dir of (process.env.PATH ?? "").split(":").filter((p) => p.length > 0)) {
		const candidate = join(dir, "bun");
		if (existsSync(candidate) && spawnSync(candidate, ["--version"], { stdio: "ignore" }).status === 0) return candidate;
	}
	return null;
}

export function renderLaunchAgentPlist(interpreter: string, wrapper: string | null): string {
	const program = [...(wrapper ? [wrapper] : []), interpreter, cliPath, "serve"]
		.map((arg) => `<string>${escapeXml(arg)}</string>`)
		.join("");
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHER_LABEL}</string>
  <key>ProgramArguments</key><array>${program}</array>
  <key>WorkingDirectory</key><string>${escapeXml(dirname(cliPath))}</string>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${escapeXml(process.env.PATH ?? "")}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${escapeXml(logPath("out"))}</string>
  <key>StandardErrorPath</key><string>${escapeXml(logPath("err"))}</string>
</dict>
</plist>
`;
}

export function portAnswers(timeoutMs: number, port = LAUNCHER_PORT): Promise<boolean> {
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const socket = connect({ host: "127.0.0.1", port });
	const settle = (ok: boolean): void => {
		socket.destroy();
		resolve(ok);
	};
	socket.setTimeout(timeoutMs, () => settle(false));
	socket.once("connect", () => settle(true));
	socket.once("error", () => settle(false));
	return promise;
}

async function isLoaded(label: string): Promise<boolean> {
	return (await runCmd("launchctl", ["print", launchctlTarget(label)])).code === 0;
}

async function waitForUnload(label: string, patienceMs = 10_000): Promise<void> {
	const started = Date.now();
	while (Date.now() - started < patienceMs && (await isLoaded(label))) await delay(200);
}

async function waitForPort(port: number, patienceMs = 20_000): Promise<boolean> {
	const started = Date.now();
	while (Date.now() - started < patienceMs) {
		if (await portAnswers(500, port)) return true;
		await delay(300);
	}
	return false;
}

export async function launcherStatus(port = LAUNCHER_PORT): Promise<LauncherStatus> {
	const plist = plistPath(LAUNCHER_LABEL);
	return {
		plist,
		installed: existsSync(plist),
		loaded: await isLoaded(LAUNCHER_LABEL),
		responding: await portAnswers(500, port),
	};
}

export async function installLauncher(port = LAUNCHER_PORT): Promise<Result<LauncherStatus, string>> {
	if (process.platform !== "darwin") return { ok: false, error: "LaunchAgent install is only supported on macOS" };
	const interpreter = bunOnPath();
	if (interpreter === null) return { ok: false, error: "bun not found on PATH" };
	const trustedRun =
		onPath("trusted-run") ??
		(existsSync(join(homedir(), ".local", "bin", "trusted-run")) ? join(homedir(), ".local", "bin", "trusted-run") : null);
	await runCmd("launchctl", ["bootout", launchctlTarget(LEGACY_LAUNCHER_LABEL)]);
	await waitForUnload(LEGACY_LAUNCHER_LABEL);
	await rm(plistPath(LEGACY_LAUNCHER_LABEL), { force: true });

	const plist = plistPath(LAUNCHER_LABEL);
	await mkdir(dirname(plist), { recursive: true });
	await mkdir(dirname(logPath("out")), { recursive: true });
	await writeFile(plist, renderLaunchAgentPlist(interpreter, trustedRun), "utf8");
	await runCmd("launchctl", ["bootout", launchctlTarget(LAUNCHER_LABEL)]);
	await waitForUnload(LAUNCHER_LABEL);
	const boot = await runCmd("launchctl", ["bootstrap", `gui/${process.getuid?.() ?? ""}`, plist]);
	if (boot.code !== 0) {
		return { ok: false, error: `launchctl bootstrap failed: ${boot.stderr.trim() || boot.stdout.trim()}` };
	}
	const responding = await waitForPort(port);
	if (!responding) {
		return { ok: false, error: `Launcher did not respond on 127.0.0.1:${port}; inspect ${logPath("err")}` };
	}
	return { ok: true, value: { plist, installed: true, loaded: true, responding } };
}

export async function uninstallLauncher(port = LAUNCHER_PORT): Promise<Result<LauncherStatus, string>> {
	await runCmd("launchctl", ["bootout", launchctlTarget(LAUNCHER_LABEL)]);
	await waitForUnload(LAUNCHER_LABEL);
	await rm(plistPath(LAUNCHER_LABEL), { force: true });
	const st = await launcherStatus(port);
	return st.responding ? { ok: false, error: `Port ${port} still responding after uninstall` } : { ok: true, value: st };
}
