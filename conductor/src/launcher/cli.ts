#!/usr/bin/env bun
import { loadConductorConfig } from "../runtime/config.ts";
import { readAppCredentials } from "./github-app.ts";
import { installLauncher, launcherStatus, uninstallLauncher } from "./launch-agent.ts";
import { createDaemonLauncher, serveLauncher } from "./server.ts";
import { serveWebhook } from "./webhook.ts";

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
			process.stdout.write(`${JSON.stringify(st, null, 2)}\n`);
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
			});
			const webhook = await serveWebhook({
				host: config.launcher.webhookHost,
				port: config.launcher.webhookPort,
				launch: webhookLaunch,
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
