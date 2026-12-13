import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerApp } from "../src/launcher/github-app.ts";
import { LAUNCHER_LABEL, portAnswers } from "../src/launcher/launch-agent.ts";
import { serveLauncher } from "../src/launcher/server.ts";
import { coordinatorBriefing, parseCoordinatorFlag, startupDetails } from "../src/runtime/coordinator.ts";
import { COORDINATOR_CLI } from "../src/runtime/coordinator-cli.ts";

const GITHUB_APP_MODULE = fileURLToPath(new URL("../src/launcher/github-app.ts", import.meta.url));
const LAUNCH_AGENT_MODULE = fileURLToPath(new URL("../src/launcher/launch-agent.ts", import.meta.url));

async function reserveFreePort(): Promise<number> {
	const probe = createNetServer();
	const listening = Promise.withResolvers<void>();
	probe.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const port = (probe.address() as AddressInfo).port;
	const closed = Promise.withResolvers<void>();
	probe.close(() => closed.resolve());
	await closed.promise;
	return port;
}

async function runBunScript(script: string, env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
	const child = Bun.spawn([process.execPath, "-e", script], {
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	return { code, stdout, stderr };
}

function cleanEnv(overrides: Record<string, string | undefined>): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
	return env;
}

describe("launcher HTTP server", () => {
	test("enforces GET-only, Sec-Fetch user navigation, no-store headers, HTML escaping, and 502 fallback", async () => {
		const port = await reserveFreePort();
		const workDir = await mkdtemp("/tmp/dispatch-launcher-srv-");
		const logs: Array<Readonly<Record<string, unknown>>> = [];
		let mode: "launch" | "existing" | "fail-xss" | "throw" = "launch";

		const launcher = await serveLauncher({
			port,
			log: (entry) => logs.push(entry),
			program: async () => {
				if (mode === "throw") throw new Error('boom <script>alert("1&2")</script>');
				return { ok: true, value: "omp" };
			},
			runner: async (_command, args) => {
				const joined = args.join(" ");
				if (joined === "inspect --json") return { code: 0, stdout: JSON.stringify({ clients: [{ conn: 1, kind: "window" }] }), stderr: "" };
				if (joined === "ls --json") {
					if (mode === "existing") {
						return {
							code: 0,
							stdout: JSON.stringify({
								sessions: [{ id: 1, tabs: [{ id: 2, blocks: [{ id: 42, live: true, args: ["--dispatch", "acme/app#7"] }] }] }],
							}),
							stderr: "",
						};
					}
					return { code: 0, stdout: JSON.stringify({ sessions: [] }), stderr: "" };
				}
				if (joined === "focus 42") return { code: 0, stdout: "", stderr: "" };
				if (mode === "fail-xss") return { code: 1, stdout: "", stderr: `<img src=x onerror="alert('x&y')">` };
				return { code: 0, stdout: "", stderr: "" };
			},
		});

		const base = `http://127.0.0.1:${launcher.port}`;
		const navHeaders = { "sec-fetch-mode": "navigate", "sec-fetch-user": "?1" };
		const validQuery = `?spec=${encodeURIComponent(JSON.stringify({ cwd: workDir, frontend: { kind: "tern" } }))}`;

		try {
			const postRes = await fetch(`${base}/acme/app/issues/7${validQuery}`, { method: "POST", headers: navHeaders });
			expect(postRes.status).toBe(400);
			expect(postRes.headers.get("cache-control")).toBe("no-store");
			expect(postRes.headers.get("content-type")).toBe("text/html; charset=utf-8");

			const noNavRes = await fetch(`${base}/acme/app/issues/7${validQuery}`, {
				headers: { "sec-fetch-mode": "cors", "sec-fetch-user": "?1" },
			});
			expect(noNavRes.status).toBe(400);
			expect(noNavRes.headers.get("cache-control")).toBe("no-store");

			const noUserRes = await fetch(`${base}/acme/app/issues/7${validQuery}`, { headers: { "sec-fetch-mode": "navigate" } });
			expect(noUserRes.status).toBe(400);

			const xssSpec = `?spec=${encodeURIComponent(JSON.stringify({ cwd: `/missing/<script>alert("x&'y")</script>`, frontend: { kind: "tern" } }))}`;
			const xssRes = await fetch(`${base}/acme/app/issues/7${xssSpec}`, { headers: navHeaders });
			expect(xssRes.status).toBe(400);
			const xssHtml = await xssRes.text();
			expect(xssHtml).not.toContain("<script>");
			expect(xssHtml).toContain("&lt;script&gt;alert(&quot;x&amp;&#39;y&quot;)&lt;/script&gt;");

			const launchedRes = await fetch(`${base}/acme/app/issues/7${validQuery}&tag=a&b=<c>`, { headers: navHeaders });
			expect(launchedRes.status).toBe(200);
			expect(launchedRes.headers.get("cache-control")).toBe("no-store");
			const launchedHtml = await launchedRes.text();
			expect(launchedHtml).toContain("<!doctype html>");
			expect(launchedHtml).not.toContain("<c>");

			mode = "existing";
			const existingRes = await fetch(`${base}/acme/app/issues/7${validQuery}`, { headers: navHeaders });
			expect(existingRes.status).toBe(200);
			expect(await existingRes.text()).toContain("42");

			mode = "fail-xss";
			const failRes = await fetch(`${base}/acme/app/issues/7${validQuery}`, { headers: navHeaders });
			expect(failRes.status).toBe(502);
			expect(failRes.headers.get("cache-control")).toBe("no-store");
			const failHtml = await failRes.text();
			expect(failHtml).not.toContain("<img ");
			expect(failHtml).toContain("&lt;img src=x onerror=&quot;alert(&#39;x&amp;y&#39;)&quot;&gt;");

			mode = "throw";
			const crashRes = await fetch(`${base}/acme/app/issues/7${validQuery}`, { headers: navHeaders });
			expect(crashRes.status).toBe(502);
			expect(crashRes.headers.get("cache-control")).toBe("no-store");
			const crashHtml = await crashRes.text();
			expect(crashHtml).not.toContain("<script>");
			expect(crashHtml).toContain("&lt;script&gt;alert(&quot;1&amp;2&quot;)&lt;/script&gt;");
			expect(logs.some((entry) => entry.outcome === "frontendFailed")).toBe(true);
		} finally {
			await launcher.close();
			await rm(workDir, { recursive: true, force: true });
		}
	});
});

describe("GitHub App registration and credentials", () => {
	test("registerApp refuses non-https webhook URLs", async () => {
		for (const webhookUrl of ["http://example.com/github/webhook", "not-a-url", "ftp://example.com/hook"]) {
			const refused = await registerApp({ webhookUrl, org: null, name: "test-app" });
			expect(refused.ok).toBe(false);
			if (!refused.ok) expect(refused.error).toContain("--webhook-url");
		}
	});

	test("readAppCredentials handles absent, non-JSON, invalid schema, and valid credentials in isolated HOME", async () => {
		const home = await mkdtemp("/tmp/dispatch-gh-creds-");
		try {
			const script = `
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { credentialsPath, readAppCredentials } from ${JSON.stringify(GITHUB_APP_MODULE)};
const absent = await readAppCredentials();
await mkdir(dirname(credentialsPath), { recursive: true });
await writeFile(credentialsPath, "{not-json");
const nonJson = await readAppCredentials();
await writeFile(credentialsPath, JSON.stringify({ id: 1 }));
const invalid = await readAppCredentials();
const validPayload = {
	id: 42,
	slug: "omp-dispatch-test",
	name: "OMP Dispatch Test",
	owner: "acme",
	htmlUrl: "https://github.com/apps/omp-dispatch-test",
	webhookSecret: "secret-1",
	pem: "-----BEGIN RSA PRIVATE KEY-----\\nTEST\\n-----END RSA PRIVATE KEY-----",
	clientId: "Iv1.123",
	clientSecret: "cs-1",
};
await writeFile(credentialsPath, JSON.stringify(validPayload));
const valid = await readAppCredentials();
console.log(JSON.stringify({ credentialsPath, absent, nonJson, invalid, valid }));
`;
			const run = await runBunScript(script, cleanEnv({ HOME: home }));
			expect(run.code).toBe(0);
			const parsed = JSON.parse(run.stdout.trim()) as {
				credentialsPath: string;
				absent: unknown;
				nonJson: { ok: boolean; error: string };
				invalid: { ok: boolean; error: string };
				valid: { ok: boolean; value: { kind: string; app: { id: number; slug: string } } };
			};
			expect(parsed.credentialsPath).toStartWith(home);
			expect(parsed.absent).toEqual({ ok: true, value: { kind: "absent" } });
			expect(parsed.nonJson.ok).toBe(false);
			expect(parsed.nonJson.error).toContain("is not JSON");
			expect(parsed.invalid.ok).toBe(false);
			expect(parsed.valid).toMatchObject({ ok: true, value: { kind: "present", app: { id: 42, slug: "omp-dispatch-test" } } });
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	test("registerApp renders personal/org manifest forms, checks CSRF state, returns 502 on conversion failure, and writes 0600 credentials", async () => {
		const home = await mkdtemp("/tmp/dispatch-gh-reg-");
		try {
			const script = `
import { createServer } from "node:http";
import { stat } from "node:fs/promises";
import { credentialsPath, readAppCredentials, registerApp } from ${JSON.stringify(GITHUB_APP_MODULE)};

let conversionMode = "fail";
const githubStub = createServer((req, res) => {
	if (conversionMode === "fail") {
		res.writeHead(422, { "content-type": "application/json" });
		res.end(JSON.stringify({ message: "bad code" }));
		return;
	}
	res.writeHead(201, { "content-type": "application/json" });
	res.end(JSON.stringify({
		id: 77,
		slug: "dispatch-org-app",
		name: "Dispatch Org App",
		owner: { login: "acme-org" },
		html_url: "https://github.com/apps/dispatch-org-app",
		webhook_secret: "whsec-99",
		pem: "PEM-DATA",
		client_id: "cid-1",
		client_secret: "csec-1",
	}));
});
await new Promise((resolve) => githubStub.listen(0, "127.0.0.1", resolve));
const githubPort = githubStub.address().port;

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
	const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	if (raw.startsWith("https://api.github.com/")) {
		const rewritten = raw.replace("https://api.github.com", "http://127.0.0.1:" + githubPort);
		return realFetch(rewritten, init);
	}
	return realFetch(input, init);
};

async function drive(options) {
	let browserUrl = "";
	const ready = Promise.withResolvers();
	const pending = registerApp({
		...options,
		runner: async (_cmd, args) => {
			browserUrl = args[0];
			ready.resolve();
			return { code: 0, stdout: "", stderr: "" };
		},
	});
	await ready.promise;
	const rootRes = await realFetch(browserUrl);
	const rootHtml = await rootRes.text();
	const match = /action="([^"]+)\\?state=([^"]+)"/.exec(rootHtml);
	const actionUrl = match?.[1] ?? "";
	const state = match?.[2] ?? "";
	const notFoundStatus = (await realFetch(browserUrl + "unknown")).status;
	const badStateStatus = (await realFetch(browserUrl + "callback?code=abc&state=wrong")).status;
	const noCodeStatus = (await realFetch(browserUrl + "callback?state=" + state)).status;
	const callbackRes = await realFetch(browserUrl + "callback?code=valid-code&state=" + state);
	const callbackStatus = callbackRes.status;
	const result = await pending;
	return { rootStatus: rootRes.status, actionUrl, notFoundStatus, badStateStatus, noCodeStatus, callbackStatus, result };
}

conversionMode = "fail";
const personalFail = await drive({ webhookUrl: "https://hook.example.com/github/webhook", org: null, name: "personal-app" });

conversionMode = "ok";
const orgOk = await drive({ webhookUrl: "https://hook.example.com/github/webhook", org: "acme-org", name: "org-app" });
const fileMode = (await stat(credentialsPath)).mode & 0o777;
const reloaded = await readAppCredentials();

githubStub.closeAllConnections();
await new Promise((resolve) => githubStub.close(resolve));
console.log(JSON.stringify({ personalFail, orgOk, fileMode, reloaded }));
`;
			const run = await runBunScript(script, cleanEnv({ HOME: home }));
			expect(run.code).toBe(0);
			const output = JSON.parse(run.stdout.trim()) as {
				personalFail: {
					rootStatus: number;
					actionUrl: string;
					notFoundStatus: number;
					badStateStatus: number;
					noCodeStatus: number;
					callbackStatus: number;
					result: { ok: boolean; error: string };
				};
				orgOk: {
					rootStatus: number;
					actionUrl: string;
					callbackStatus: number;
					result: { ok: boolean; value: { id: number; slug: string; owner: string } };
				};
				fileMode: number;
				reloaded: { ok: boolean; value: { kind: string; app: { slug: string } } };
			};
			expect(output.personalFail.rootStatus).toBe(200);
			expect(output.personalFail.actionUrl).toBe("https://github.com/settings/apps/new");
			expect(output.personalFail.notFoundStatus).toBe(404);
			expect(output.personalFail.badStateStatus).toBe(400);
			expect(output.personalFail.noCodeStatus).toBe(400);
			expect(output.personalFail.callbackStatus).toBe(502);
			expect(output.personalFail.result.ok).toBe(false);
			expect(output.personalFail.result.error).toContain("422");

			expect(output.orgOk.rootStatus).toBe(200);
			expect(output.orgOk.actionUrl).toBe("https://github.com/organizations/acme-org/settings/apps/new");
			expect(output.orgOk.callbackStatus).toBe(200);
			expect(output.orgOk.result).toMatchObject({ ok: true, value: { id: 77, slug: "dispatch-org-app", owner: "acme-org" } });
			expect(output.fileMode).toBe(0o600);
			expect(output.reloaded).toMatchObject({ ok: true, value: { kind: "present", app: { slug: "dispatch-org-app" } } });
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});
});

describe("launch-agent plist generation and TCP probe", () => {
	test("portAnswers reports true on an open loopback listener and false on a closed port", async () => {
		const openServer = createNetServer();
		const listening = Promise.withResolvers<void>();
		openServer.listen(0, "127.0.0.1", () => listening.resolve());
		await listening.promise;
		const openPort = (openServer.address() as AddressInfo).port;
		try {
			expect(await portAnswers(500, { host: "127.0.0.1", port: openPort })).toBe(true);
		} finally {
			const closed = Promise.withResolvers<void>();
			openServer.close(() => closed.resolve());
			await closed.promise;
		}
		expect(await portAnswers(500, { host: "127.0.0.1", port: openPort })).toBe(false);
	});

	test.skipIf(process.platform !== "darwin")(
		"installLauncher generates XML-escaped plist with and without trusted-run wrapper",
		async () => {
			const root = await mkdtemp("/tmp/dispatch-plist-");
			try {
				const specialHome = join(root, "home&<dir>");
				const binDir = join(root, "bin&<1>");
				await mkdir(specialHome, { recursive: true });
				await mkdir(binDir, { recursive: true });

				const fakeBun = join(binDir, "bun");
				await writeFile(fakeBun, "#!/bin/sh\nexit 0\n");
				await chmod(fakeBun, 0o755);

				const fakeLaunchctl = join(binDir, "launchctl");
				await writeFile(fakeLaunchctl, "#!/bin/sh\necho stub-launchctl >&2\nexit 1\n");
				await chmod(fakeLaunchctl, 0o755);

				const plistPath = join(specialHome, "Library", "LaunchAgents", `${LAUNCHER_LABEL}.plist`);
				const fakeTrustedRun = join(binDir, "trusted-run");
				const installScript = `
import { chmod, readFile, writeFile } from "node:fs/promises";
import { installLauncher } from ${JSON.stringify(LAUNCH_AGENT_MODULE)};
const first = await installLauncher();
const plainPlist = await readFile(${JSON.stringify(plistPath)}, "utf8");
await writeFile(${JSON.stringify(fakeTrustedRun)}, '#!/bin/sh\\nexec "$@"\\n');
await chmod(${JSON.stringify(fakeTrustedRun)}, 0o755);
const second = await installLauncher();
const wrappedPlist = await readFile(${JSON.stringify(plistPath)}, "utf8");
console.log(JSON.stringify({ first, plainPlist, second, wrappedPlist }));
`;
				const run = await runBunScript(installScript, cleanEnv({ HOME: specialHome, PATH: binDir }));
				expect(run.code).toBe(0);
				const output = JSON.parse(run.stdout.trim()) as {
					first: unknown;
					plainPlist: string;
					second: unknown;
					wrappedPlist: string;
				};
				expect(output.first).toMatchObject({ ok: false, error: { kind: "unavailable" } });
				expect(output.second).toMatchObject({ ok: false, error: { kind: "unavailable" } });

				expect(output.plainPlist).toContain(`<key>Label</key><string>${LAUNCHER_LABEL}</string>`);
				expect(output.plainPlist).toContain("home&amp;&lt;dir&gt;");
				expect(output.plainPlist).toContain("bin&amp;&lt;1&gt;");
				expect(output.plainPlist).not.toContain("trusted-run");
				const plainArgs = /<key>ProgramArguments<\/key><array>(.*?)<\/array>/.exec(output.plainPlist)?.[1] ?? "";
				expect(plainArgs).toStartWith(`<string>${join(root, "bin&amp;&lt;1&gt;", "bun")}</string>`);
				expect(plainArgs).toContain("<string>serve</string>");

				const wrappedArgs = /<key>ProgramArguments<\/key><array>(.*?)<\/array>/.exec(output.wrappedPlist)?.[1] ?? "";
				expect(wrappedArgs).toStartWith(`<string>${join(root, "bin&amp;&lt;1&gt;", "trusted-run")}</string>`);
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
		15_000,
	);
});

describe("coordinator flag parsing and standalone CLI validation", () => {
	test("parseCoordinatorFlag, startupDetails, and coordinatorBriefing validate identity and format startup state", () => {
		expect(parseCoordinatorFlag("  acme/dispatch#42  ")).toEqual({
			ok: true,
			value: { issue: { repo: { owner: "acme", name: "dispatch" }, number: 42 }, reference: "acme/dispatch#42" },
		});
		expect(parseCoordinatorFlag(undefined).ok).toBe(false);
		expect(parseCoordinatorFlag(true).ok).toBe(false);
		expect(parseCoordinatorFlag("not-an-issue").ok).toBe(false);
		expect(parseCoordinatorFlag("acme/dispatch#0").ok).toBe(false);

		expect(startupDetails({ reference: "acme/dispatch#42", saved: { kind: "listed", active: ["a-1"] } })).toEqual({
			reference: "acme/dispatch#42",
			saved: { kind: "listed", active: ["a-1"] },
		});
		expect(
			startupDetails({
				reference: "acme/dispatch#42",
				saved: { kind: "unreadable", error: { kind: "workflow", error: { source: "team.yml", reason: "bad" } } },
			}),
		).toEqual({
			reference: "acme/dispatch#42",
			saved: { kind: "unreadable", category: "workflow", code: "team.yml" },
		});
		expect(
			startupDetails({
				reference: "acme/dispatch#42",
				saved: { kind: "unreadable", error: { kind: "storage", error: { kind: "corruptState", message: "corrupt" } } },
			}),
		).toEqual({
			reference: "acme/dispatch#42",
			saved: { kind: "unreadable", category: "storage", code: "corruptState" },
		});

		const resumable = coordinatorBriefing({ reference: "acme/dispatch#42", saved: { kind: "listed", active: ["agenda-1"] } });
		expect(resumable).toContain("active: agenda-1");
		expect(resumable).toContain('"resume":{"agenda":"<agenda id>"}');

		const fresh = coordinatorBriefing({ reference: "acme/dispatch#42", saved: { kind: "listed", active: [] } });
		expect(fresh).toContain("no saved active agenda");
		expect(fresh).not.toContain('"resume":{"agenda":"<agenda id>"}');
	});

	test("coordinator-cli refuses missing --dispatch, invalid --preset, invalid settings, and missing hubHarness", async () => {
		const root = await mkdtemp("/tmp/dispatch-coord-cli-");
		const home = join(root, "home");
		const cwdNoHub = join(root, "no-hub");
		const cwdBadRuntime = join(root, "bad-runtime");
		const env = cleanEnv({
			HOME: home,
			OMP_DISPATCH_DIR: undefined,
			OMP_DISPATCH_RECOMPUTE_SECONDS: undefined,
			OMP_DISPATCH_MEERKAT_CONFIG: undefined,
			OMP_DISPATCH_WORKFLOW: undefined,
			OMP_DISPATCH_WORKFLOW_PRESET: undefined,
		});
		const runCli = async (cwd: string, args: readonly string[]) => {
			const child = Bun.spawn([process.execPath, COORDINATOR_CLI, ...args], {
				cwd,
				env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return { code, stdout, stderr };
		};

		try {
			await Promise.all([
				mkdir(home, { recursive: true }),
				mkdir(join(cwdNoHub, ".omp"), { recursive: true }),
				mkdir(join(cwdBadRuntime, ".omp"), { recursive: true }),
			]);
			await Promise.all([
				writeFile(join(cwdNoHub, ".omp", "plugin-overrides.json"), JSON.stringify({ settings: { "omp-dispatch": { hubHarness: "" } } })),
				writeFile(
					join(cwdBadRuntime, ".omp", "plugin-overrides.json"),
					JSON.stringify({ settings: { "omp-dispatch": { recomputeIntervalSeconds: 0 } } }),
				),
			]);
			const [missingFlag, badPreset, noHub, badRuntime] = await Promise.all([
				runCli(cwdNoHub, []),
				runCli(cwdNoHub, ["--dispatch", "acme/dispatch#7", "--preset", "unknown-preset", "--cwd", cwdNoHub]),
				runCli(cwdNoHub, ["--dispatch", "acme/dispatch#7", "--cwd", cwdNoHub]),
				runCli(cwdBadRuntime, ["--dispatch", "acme/dispatch#7", "--cwd", cwdBadRuntime]),
			]);

			expect(missingFlag.code).toBe(1);
			expect(missingFlag.stderr).toContain("--dispatch");

			expect(badPreset.code).toBe(1);
			expect(badPreset.stderr).toContain("--preset");

			expect(noHub.code).toBe(1);
			expect(noHub.stderr).toContain("omp-dispatch.hubHarness");

			expect(badRuntime.code).toBe(1);
			expect(badRuntime.stderr).toContain("recomputeIntervalSeconds");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}, 30_000);
});
