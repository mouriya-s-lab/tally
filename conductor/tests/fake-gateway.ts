import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import type { GatewayConfig } from "../src/domain/types.ts";

export const DUMMY_GATEWAY_TOKEN = "dummy-gateway-token-for-tests";

export type FakeGateway = {
	readonly config: GatewayConfig;
	readonly dir: string;
	stop(): void;
};

export const SERVED_MODELS = ["claude-opus-5-5", "claude-sonnet-5-6", "claude-sonnet-5-5", "claude-haiku-5-5"];

export function startFakeGateway(
	over: { readonly dir?: string; readonly answers?: Readonly<Record<string, (body: unknown) => Response>> } = {},
): FakeGateway {
	if (over.dir !== undefined) mkdirSync(over.dir, { recursive: true });
	const dir = realpathSync(over.dir ?? mkdtempSync("/tmp/tally-fake-gateway-"));
	const tokenFile = join(dir, "auth-gateway.token");
	writeFileSync(tokenFile, `${DUMMY_GATEWAY_TOKEN}\n`, { mode: 0o600 });
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 0,
		async fetch(req) {
			const path = new URL(req.url).pathname;
			if (req.headers.get("authorization") !== `Bearer ${DUMMY_GATEWAY_TOKEN}`) return new Response("unauthorized", { status: 401 });
			if (path === "/v1/models") {
				return Response.json({
					object: "list",
					data: SERVED_MODELS.map((id) => ({
						id: `anthropic/${id}`,
						object: "model",
						owned_by: "anthropic",
						api: "anthropic-messages",
						context_length: 1_000_000,
						max_output_tokens: 128_000,
					})),
				});
			}
			const answer = over.answers?.[path];
			return answer === undefined ? new Response("not found", { status: 404 }) : answer(await req.json());
		},
	});
	server.unref();
	return {
		config: { url: `http://127.0.0.1:${server.port}`, tokenFile },
		dir,
		stop() {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

export function writeOmpProfile(root: string, profile: string, files: { readonly config?: string; readonly models?: string }): string {
	const agentDir = join(root, "profiles", profile, "agent");
	mkdirSync(agentDir, { recursive: true });
	if (files.config !== undefined) writeFileSync(join(agentDir, "config.yml"), files.config);
	if (files.models !== undefined) writeFileSync(join(agentDir, "models.yml"), files.models);
	return agentDir;
}

export function dropProviderKeys(): void {
	for (const name of Object.keys(process.env)) {
		if (/^(?:ANTHROPIC|OPENAI|OMP_AUTH)_|_(?:API_KEY|OAUTH_TOKEN|AUTH_TOKEN)$/.test(name)) delete process.env[name];
	}
}

export const configDirEnv = (root: string): string => relative(homedir(), root);

export function removeAtExit(dir: string): void {
	Bun.spawn(["sh", "-c", 'cat >/dev/null; rm -rf -- "$0"', dir], {
		stdin: "pipe",
		stdout: "ignore",
		stderr: "ignore",
		detached: true,
	}).unref();
}
