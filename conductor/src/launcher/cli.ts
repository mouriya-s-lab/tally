#!/usr/bin/env bun
import { loadConductorConfig } from "../runtime/config.ts";
import { currentConductorCodeRev } from "../runtime/store.ts";
import { readAppCredentials } from "./github-app.ts";
import { installLauncher, type LauncherStatus, launcherStatus, uninstallLauncher } from "./launch-agent.ts";
import { createDaemonLauncher, serveLauncher } from "./server.ts";
import { serveWebhook } from "./webhook.ts";

export type LauncherStatusReport = LauncherStatus & {
	readonly daemonCodeRev: string | null;
	readonly currentCodeRev: string | null;
	readonly codeDrift: boolean;
	readonly advice?: string;
};

export async function fetchLauncherCodeRev(port: number): Promise<string | null> {
	try {
		const res = await fetch(`http://127.0.0.1:${port}/pool/status`, {
			headers: { "x-tally-cli": "1" },
			signal: AbortSignal.timeout(1_500),
		});
		if (!res.ok) return null;
		const body = (await res.json()) as { readonly ok?: boolean; readonly codeRev?: unknown };
		return body.ok === true && typeof body.codeRev === "string" && body.codeRev.trim() !== "" ? body.codeRev : null;
	} catch {
		return null;
	}
}

export function buildLauncherStatusReport(
	base: LauncherStatus,
	daemonCodeRev: string | null,
	currentCodeRev: string | null,
): LauncherStatusReport {
	const codeDrift = base.responding && currentCodeRev !== null && daemonCodeRev !== currentCodeRev;
	return {
		...base,
		daemonCodeRev,
		currentCodeRev,
		codeDrift,
		...(codeDrift ? { advice: "code drift detected; run `bun src/launcher/cli.ts install` to restart tally-launcher" } : {}),
	};
}

const HELP = `tally-launcher — local link & GitHub App webhook daemon launcher for tally-conductor

Usage:
  tally-launcher serve [--config PATH]
  tally-launcher install
  tally-launcher uninstall
  tally-launcher status`;

async function main(): Promise<number> {
	const args = process.argv.slice(2);
	const cmd = args[0];
	if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") {
		process.stdout.write(`${HELP}\n`);
		return 0;
	}
	const configIdx = args.indexOf("--config");
	const configOverride = configIdx >= 0 ? (args[configIdx + 1] ?? null) : null;
	const loaded = await loadConductorConfig(configOverride);
	if (!loaded.ok) {
		process.stderr.write(`tally-launcher: ${loaded.error}\n`);
		return 2;
	}
	const config = loaded.value;

	switch (cmd) {
		case "install": {
			const res = await installLauncher(config.launcher.linkPort);
			if (!res.ok) {
				process.stderr.write(`tally-launcher install failed: ${res.error}\n`);
				return 1;
			}
			process.stdout.write(`Installed and started ${res.value.plist} (responding on 127.0.0.1:${config.launcher.linkPort})\n`);
			return 0;
		}
		case "uninstall": {
			const res = await uninstallLauncher(config.launcher.linkPort);
			if (!res.ok) {
				process.stderr.write(`tally-launcher uninstall failed: ${res.error}\n`);
				return 1;
			}
			process.stdout.write(`Uninstalled ${res.value.plist}\n`);
			return 0;
		}
		case "status": {
			const st = await launcherStatus(config.launcher.linkPort);
			const daemonCodeRev = st.responding ? await fetchLauncherCodeRev(config.launcher.linkPort) : null;
			const currentCodeRev = currentConductorCodeRev();
			const report = buildLauncherStatusReport(st, daemonCodeRev, currentCodeRev);
			process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
			if (report.codeDrift) {
				process.stderr.write(
					`tally-launcher: code drift detected (${(daemonCodeRev ?? "unknown").slice(0, 7)}->${(currentCodeRev ?? "unknown").slice(0, 7)}); run \`bun src/launcher/cli.ts install\`\n`,
				);
			}
			return st.responding ? 0 : 1;
		}
		case "serve": {
			const log = (entry: Readonly<Record<string, unknown>>): void => {
				process.stdout.write(`${JSON.stringify(entry)}\n`);
			};
			const linkLaunch = createDaemonLauncher(config.dataDir, configOverride ?? undefined, { respectPaused: false });
			const webhookLaunch = createDaemonLauncher(config.dataDir, configOverride ?? undefined, { respectPaused: true });
			const linkServer = await serveLauncher({
				port: config.launcher.linkPort,
				dataDir: config.dataDir,
				...(configOverride ? { configPath: configOverride } : {}),
				launch: linkLaunch,
				log,
				notifications: config.notifications,
				pool: { environments: config.environments },
			});
			const webhook = await serveWebhook({
				host: config.launcher.webhookHost,
				port: config.launcher.webhookPort,
				launch: webhookLaunch,
				onIssueClosed: (issue) => linkServer.notifyIssueClosed(issue),
				registration: () => readAppCredentials(),
				settings: async () => {
					const fresh = await loadConductorConfig(configOverride);
					if (!fresh.ok) return fresh;
					return {
						ok: true,
						value: {
							mode: fresh.value.launcher.githubTrigger,
							labels: fresh.value.launcher.githubTriggerLabels,
							associations: fresh.value.launcher.githubTriggerAssociations,
						},
					};
				},
				log,
			});
			const stop = async (): Promise<void> => {
				await Promise.allSettled([linkServer.close(), webhook.close()]);
				process.exit(0);
			};
			process.on("SIGINT", () => void stop());
			process.on("SIGTERM", () => void stop());
			await new Promise(() => {});
			return 0;
		}
		default:
			process.stderr.write(`Unknown subcommand "${cmd}". Run tally-launcher --help.\n`);
			return 2;
	}
}

if (import.meta.main) {
	main()
		.then((code) => {
			process.exitCode = code;
		})
		.catch((error) => {
			process.stderr.write(`tally-launcher: ${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 2;
		});
}
