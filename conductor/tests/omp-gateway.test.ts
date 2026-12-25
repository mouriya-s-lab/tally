import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { routeAgentSelector } from "../assets/omp/model-routing.ts";
import type { GatewayConfig, Result } from "../src/domain/types.ts";
import { type OmpHarnessSpec, type OmpRpcSession, openOmpRpcSession } from "../src/ports/omp-rpc-host.ts";
import type { SeatToolHandlers } from "../src/ports/seat-tools.ts";
import { configDirEnv, DUMMY_GATEWAY_TOKEN, type FakeGateway, startFakeGateway, writeOmpProfile } from "./fake-gateway.ts";
import type { FakeLogEntry } from "./fake-omp.ts";
import { completion } from "./mock-llm.ts";

setDefaultTimeout(60_000);

const root = realpathSync(mkdtempSync("/tmp/tally-omp-gateway-"));
const gateways: FakeGateway[] = [];
afterAll(() => {
	for (const gateway of gateways) gateway.stop();
	rmSync(root, { recursive: true, force: true });
});

const FAKE_OMP = join(import.meta.dir, "fake-omp.ts");
const refuse = async () => ({ ok: false as const, error: "unused" });
const handlers: SeatToolHandlers = {
	seat: refuse,
	openPr: refuse,
	fileIssue: refuse,
	fileUpstreamIssue: refuse,
	submit: async () => ({ ok: true, value: "{}" }),
	verdict: refuse,
	recordEvidence: refuse,
	waitUpstream: refuse,
	acquireResource: refuse,
	escalate: refuse,
};

const PROFILE = `modelRoles:
  default: anthropic/claude-opus-5-5:high
  smol: anthropic/claude-haiku-5-5:high
  plan: "@smol:low"
  slow: anthropic/claude-opus-5-5:xhigh, anthropic/claude-sonnet-5-6:max:fast
task:
  maxRuntimeMs: 480000
  agentModelOverrides:
    scout: anthropic/claude-sonnet-5-5:high
retry:
  fallbackChains:
    default: [futureppo-pool/other]
disabledProviders:
  - claude
`;

const PROFILE_MODELS = `providers:
  futureppo-pool:
    baseUrl: https://pool.example/v1
    apiKey: profile-secret-one
  minimax-cn:
    apiKey: profile-secret-two
`;

type Setup = {
	readonly gateway: FakeGateway;
	readonly cwd: string;
	readonly sessionDir: string;
	readonly log: string;
	open(over?: {
		readonly harness?: Partial<OmpHarnessSpec>;
		readonly gateway?: GatewayConfig;
		readonly env?: Readonly<Record<string, string>>;
		readonly resume?: string;
	}): Promise<Result<OmpRpcSession, string>>;
	started(): readonly string[];
	entries(): readonly FakeLogEntry[];
	overlay(): Readonly<Record<string, unknown>>;
};

type SetupOptions = {
	readonly config?: string;
	readonly models?: string;
	readonly status?: number;
	readonly repo?: Readonly<Record<string, string>>;
	readonly bin?: string;
	readonly answers?: Readonly<Record<string, (body: unknown) => Response>>;
};

function setup(name: string, options: SetupOptions = {}): Setup {
	const dir = join(root, name);
	const cwd = join(dir, "repo");
	const sessionDir = join(dir, "sessions");
	const log = join(dir, "fake-omp.log");
	const ompRoot = join(dir, "omp-root");
	mkdirSync(cwd, { recursive: true });
	Bun.spawnSync(["git", "init", "--quiet", cwd]);
	Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "--allow-empty", "-m", "x"]);
	writeOmpProfile(ompRoot, "tally", { config: options.config ?? PROFILE, models: options.models ?? PROFILE_MODELS });
	for (const [file, text] of Object.entries(options.repo ?? {})) {
		mkdirSync(join(cwd, file, ".."), { recursive: true });
		writeFileSync(join(cwd, file), text);
	}
	const gateway = startFakeGateway({
		...(options.status === undefined ? {} : { status: options.status }),
		...(options.answers === undefined ? {} : { answers: options.answers }),
	});
	gateways.push(gateway);
	return {
		gateway,
		cwd,
		sessionDir,
		log,
		open: (over = {}) =>
			openOmpRpcSession({
				harness: { kind: "omp", profile: "tally", ...over.harness },
				gateway: over.gateway ?? gateway.config,
				role: "deliver",
				cwd,
				sessionDir,
				seatId: "seat-gw",
				resume: over.resume ?? null,
				handlers,
				env: { PI_CONFIG_DIR: configDirEnv(ompRoot), FAKE_OMP_LOG: log, ...over.env },
				ompBin: options.bin ?? FAKE_OMP,
			}),
		started: () => (existsSync(sessionDir) ? readdirSync(sessionDir).filter((file) => file.startsWith("fake-")) : []),
		entries: () =>
			readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as FakeLogEntry),
		overlay: () => Bun.YAML.parse(readFileSync(join(sessionDir, "seat-gw.gateway.yml"), "utf8")) as Readonly<Record<string, unknown>>,
	};
}

describe("omp seats reach models only through the gateway", () => {
	test("the overlay keeps the profile's models and efforts, routes them to the gateway and closes every other provider", async () => {
		const s = setup("overlay");
		const opened = await s.open();
		if (!opened.ok) throw new Error(opened.error);
		await opened.value.dispose();

		const overlay = s.overlay();
		expect(overlay.modelRoles).toEqual({
			default: "tally-gateway/anthropic/claude-opus-5-5:high",
			smol: "tally-gateway/anthropic/claude-haiku-5-5:high",
			plan: "@smol:low",
			slow: "tally-gateway/anthropic/claude-opus-5-5:xhigh,tally-gateway/anthropic/claude-sonnet-5-6:max:fast",
		});
		expect(overlay.task).toEqual({ agentModelOverrides: { scout: "tally-gateway/anthropic/claude-sonnet-5-5:high" } });
		expect(overlay.disabledProviders).toContain("futureppo-pool");
		expect(overlay.disabledProviders).toContain("minimax-cn");
		expect(overlay.disabledProviders).toContain("claude");
		expect(overlay.retry).toEqual({ modelFallback: false, fallbackChains: { default: [] } });

		const path = join(s.sessionDir, "seat-gw.gateway.yml");
		expect(statSync(path).mode & 0o777).toBe(0o600);
		const text = readFileSync(path, "utf8");
		for (const secret of [DUMMY_GATEWAY_TOKEN, "profile-secret-one", "profile-secret-two"]) expect(text).not.toContain(secret);
	});

	test("the token reaches neither argv, environment nor session files, and seat env cannot redirect the gateway", async () => {
		const s = setup("exposure");
		const opened = await s.open({
			harness: { model: "anthropic/claude-sonnet-5-6", effort: "low" },
			env: {
				ACME_LAB_DIR: "/lab",
				ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
				TALLY_GATEWAY_URL: "http://127.0.0.1:1",
				TALLY_GATEWAY_TOKEN_FILE: "/elsewhere",
				OMP_AUTH_BROKER_ACCOUNT_POOL_FILE: "/elsewhere",
				CLAUDE_CODE_USE_FOUNDRY: "1",
			},
		});
		if (!opened.ok) throw new Error(opened.error);
		await opened.value.prompt("go");
		const sessionFile = opened.value.sessionFile();
		await opened.value.dispose();

		const [entry] = s.entries();
		if (entry === undefined) throw new Error("fake omp logged nothing");
		const argv = entry.argv.join(" ");
		expect(argv).toContain("--model tally-gateway/anthropic/claude-sonnet-5-6 --thinking low");
		expect(argv).toContain(`--config ${join(s.sessionDir, "seat-gw.gateway.yml")}`);
		expect(argv).not.toContain(DUMMY_GATEWAY_TOKEN);
		expect(entry.envHoldingToken).toEqual([]);
		expect(entry.env).toMatchObject({
			ACME_LAB_DIR: "/lab",
			ANTHROPIC_BASE_URL: s.gateway.config.url,
			TALLY_GATEWAY_URL: s.gateway.config.url,
			TALLY_GATEWAY_TOKEN_FILE: s.gateway.config.tokenFile,
			CLAUDE_CODE_USE_FOUNDRY: "0",
			PI_CONFIG_FILES: delimiter,
		});
		expect(entry.argv).toEqual(expect.arrayContaining(["--smol=", "--slow=", "--plan="]));
		const pool = entry.env?.OMP_AUTH_BROKER_ACCOUNT_POOL_FILE;
		expect(JSON.parse(readFileSync(pool ?? "", "utf8"))).toEqual({ "*": false });
		for (const file of readdirSync(s.sessionDir)) {
			expect(readFileSync(join(s.sessionDir, file), "utf8")).not.toContain(DUMMY_GATEWAY_TOKEN);
		}

		const resumed = await s.open({ harness: { model: "anthropic/claude-sonnet-5-6", effort: "low" }, resume: sessionFile ?? "" });
		if (!resumed.ok) throw new Error(resumed.error);
		await resumed.value.prompt("again");
		await resumed.value.dispose();
		const again = s.entries()[1]?.argv.join(" ") ?? "";
		expect(again).toContain("--model tally-gateway/anthropic/claude-sonnet-5-6 --thinking low");
		expect(again).toContain(`--config ${join(s.sessionDir, "seat-gw.gateway.yml")}`);
		expect(again).toContain(`--resume ${sessionFile}`);
	});

	const refusals: ReadonlyArray<{
		readonly name: string;
		readonly setup?: Parameters<typeof setup>[1];
		readonly open?: Parameters<Setup["open"]>[0];
		readonly names: readonly string[];
	}> = [
		{
			name: "a role on a provider the gateway does not serve",
			setup: { config: "modelRoles:\n  default: anthropic/claude-opus-5-5\n  smol: minimax-cn/MiniMax-M4:high\n" },
			names: ['role "smol"', "minimax-cn/MiniMax-M4"],
		},
		{
			name: "one unserved entry of a comma list",
			setup: { config: "modelRoles:\n  default: anthropic/claude-opus-5-5, futureppo-pool/x\n" },
			names: ['role "default"', "futureppo-pool/x"],
		},
		{
			name: "an unserved subagent override",
			setup: {
				config: "modelRoles:\n  default: anthropic/claude-opus-5-5\ntask:\n  agentModelOverrides:\n    scout: anthropic/claude-gone\n",
			},
			names: ['"scout"', "anthropic/claude-gone"],
		},
		{
			name: "a role in the repository's own config on an unserved provider",
			setup: { repo: { ".omp/config.yml": "modelRoles:\n  smol: google/gemini-pro\n" } },
			names: ["repo/.omp/config.yml", 'role "smol"', "google/gemini-pro"],
		},
		{
			name: "a subagent override in the repository's settings.json",
			setup: { repo: { ".omp/settings.json": '{ "task": { "agentModelOverrides": { "reviewer": "openai-codex/x" } } }' } },
			names: ["repo/.omp/settings.json", '"reviewer"', "openai-codex/x"],
		},
		{
			name: "a model preset on an unserved provider",
			setup: {
				config:
					"modelRoles:\n  default: anthropic/claude-opus-5-5\nmodelPreset: deep\nmodelPresets:\n  deep:\n    modelRoles:\n      smol: openai-codex/x\n",
			},
			names: ["config.yml", 'preset "deep"', 'role "smol"', "openai-codex/x"],
		},
		{
			name: "a subagent advisor on an unserved provider",
			setup: { config: "modelRoles:\n  default: anthropic/claude-opus-5-5\ntask:\n  agentAdvisor:\n    task: google/gemini-pro\n" },
			names: ["task.agentAdvisor", '"task"', "google/gemini-pro"],
		},
		{ name: "an unserved harness model", open: { harness: { model: "anthropic/claude-gone" } }, names: ["anthropic/claude-gone"] },
		{ name: "a gateway image model", open: { harness: { model: "anthropic/claude-image" } }, names: ["anthropic/claude-image"] },
		{ name: "no default role and no harness model", setup: { config: "modelRoles: {}\n" }, names: ["default model role"] },
		{
			name: "a default role that refers to an unset role",
			setup: { config: 'modelRoles:\n  default: "@review"\n' },
			names: ['role "default"'],
		},
		{ name: "a profile config that is not YAML", setup: { config: "modelRoles: [\n" }, names: ["config.yml"] },
		{
			name: "a gateway that refuses the token",
			setup: { status: 401 },
			names: ["refused the token"],
		},
		{ name: "a failing gateway", setup: { status: 500 }, names: ["HTTP 500"] },
		{
			name: "a gateway that is down",
			open: { gateway: { url: "http://127.0.0.1:1", tokenFile: "TOKEN" } },
			names: ["http://127.0.0.1:1", "cannot be reached"],
		},
		{
			name: "a missing token file",
			open: { gateway: { url: "http://127.0.0.1:1", tokenFile: "/nonexistent/token" } },
			names: ["/nonexistent/token"],
		},
	];
	for (const [index, refusal] of refusals.entries()) {
		test(`${refusal.name} refuses the launch before omp starts`, async () => {
			const s = setup(`refusal-${index}`, refusal.setup);
			const gateway = refusal.open?.gateway;
			const opened = await s.open({
				...refusal.open,
				...(gateway?.tokenFile === "TOKEN" ? { gateway: { ...gateway, tokenFile: s.gateway.config.tokenFile } } : {}),
			});
			expect(opened.ok).toBe(false);
			if (opened.ok) return;
			for (const name of refusal.names) expect(opened.error).toContain(name);
			expect(opened.error).not.toContain(DUMMY_GATEWAY_TOKEN);
			expect(s.started()).toEqual([]);
		});
	}

	test("roles and subagent settings follow omp's order: profile, repository, preset", async () => {
		const s = setup("layers", {
			config: `modelRoles:
  default: anthropic/claude-haiku-5-5
  smol: anthropic/claude-haiku-5-5
  plan: anthropic/claude-opus-5-5
  web: web/duckduckgo
modelPreset: deep
modelPresets:
  deep:
    modelRoles:
      default: anthropic/claude-opus-5-5:high
      plan: null
task:
  agentAdvisor:
    task: anthropic/claude-haiku-5-5:low
    scout: "on"
  agentPrewalk:
    task: "@smol"
`,
			repo: { ".omp/config.yml": "modelRoles:\n  default: anthropic/claude-sonnet-5-5\n  smol: anthropic/claude-sonnet-5-6:low\n" },
		});
		const opened = await s.open({ env: { FAKE_OMP_MODEL: "tally-gateway/anthropic/claude-opus-5-5" } });
		if (!opened.ok) throw new Error(opened.error);
		await opened.value.dispose();
		const overlay = s.overlay();
		expect(overlay.modelRoles).toEqual({
			default: "tally-gateway/anthropic/claude-opus-5-5:high",
			smol: "tally-gateway/anthropic/claude-sonnet-5-6:low",
			web: "web/duckduckgo",
		});
		expect(overlay.task).toEqual({
			agentAdvisor: { task: "tally-gateway/anthropic/claude-haiku-5-5:low" },
			agentPrewalk: { task: "@smol" },
		});
	});

	test("a role the repository clears falls back to the profile's", async () => {
		const s = setup("cleared", {
			repo: {
				".omp/settings.json": '{ "modelRoles": { "slow": "anthropic/claude-sonnet-5-5" } }',
				".omp/config.yml": 'modelRoles:\n  default: ""\n  smol:\n  slow:\n',
			},
		});
		const opened = await s.open();
		if (!opened.ok) throw new Error(opened.error);
		await opened.value.dispose();
		expect(s.overlay().modelRoles).toMatchObject({
			default: "tally-gateway/anthropic/claude-opus-5-5:high",
			smol: "tally-gateway/anthropic/claude-haiku-5-5:high",
			slow: "tally-gateway/anthropic/claude-opus-5-5:xhigh,tally-gateway/anthropic/claude-sonnet-5-6:max:fast",
		});
	});

	test("a model named in an agent file is routed when served, left alone when it is a role, and refused otherwise", () => {
		const served = new Set(["anthropic/claude-haiku-5-5"]);
		const route = (selector: string) => routeAgentSelector(selector, served, "agents/x.md model");
		expect(route("anthropic/claude-haiku-5-5:low")).toEqual({ ok: true, value: "tally-gateway/anthropic/claude-haiku-5-5:low" });
		expect(route("@smol, anthropic/claude-haiku-5-5")).toEqual({ ok: true, value: "@smol,tally-gateway/anthropic/claude-haiku-5-5" });
		expect(route("@smol:high")).toEqual({ ok: true, value: null });
		expect(route("haiku")).toEqual({ ok: true, value: null });
		const refused = route("openai/gpt-5");
		expect(refused.ok).toBe(false);
		if (!refused.ok) expect(refused.error).toMatch(/agents\/x\.md model.*openai\/gpt-5/);
	});

	test("a malformed token file is refused without echoing its content", async () => {
		const s = setup("bad-token");
		const tokenFile = join(root, "bad-token", "token");
		writeFileSync(tokenFile, "half\nsecret-tail\n");
		const opened = await s.open({ gateway: { url: s.gateway.config.url, tokenFile } });
		expect(opened.ok).toBe(false);
		if (!opened.ok) expect(opened.error).not.toContain("secret-tail");
		expect(s.gateway.requests).toEqual([]);
	});

	test("a default role reached through references is what omp must report", async () => {
		const s = setup("reference", {
			config: 'modelRoles:\n  default: "@fast"\n  fast: "pi/smol:low"\n  smol: anthropic/claude-haiku-5-5\n',
		});
		const matching = await s.open({ env: { FAKE_OMP_MODEL: "tally-gateway/anthropic/claude-haiku-5-5" } });
		if (!matching.ok) throw new Error(matching.error);
		await matching.value.dispose();
		const other = await s.open({ env: { FAKE_OMP_MODEL: "tally-gateway/anthropic/claude-opus-5-5" } });
		expect(other.ok).toBe(false);
	});

	test("omp starting on another model or provider than requested is refused and stopped", async () => {
		const s = setup("mismatch");
		for (const [reported, shown] of [
			["tally-gateway/anthropic/claude-sonnet-5-5", "tally-gateway/anthropic/claude-sonnet-5-5"],
			["anthropic/claude-opus-5-5", "anthropic/claude-opus-5-5"],
		] as const) {
			const said = 'tally: agents/x.md model names model "openai/gpt-5"';
			const opened = await s.open({ env: { FAKE_OMP_MODEL: reported, FAKE_OMP_STDERR: said } });
			expect(opened.ok).toBe(false);
			if (opened.ok) return;
			expect(opened.error).toContain(said);
			expect(opened.error).not.toContain(DUMMY_GATEWAY_TOKEN);
			expect(opened.error).toContain(shown);
			expect(opened.error).toContain("tally-gateway/anthropic/claude-opus-5-5");
		}
		const pids = s.started().map((file) => Number(/^fake-(\d+)/.exec(file)?.[1]));
		expect(pids).toHaveLength(2);
		for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
	});
});

const agentFile = (name: string, model: string) => `---\nname: ${name}\ndescription: Helps.\nmodel: ${model}\n---\nHelp.\n`;

type WireRequest = { readonly model: string; readonly tools?: ReadonlyArray<{ readonly name: string }> };

const CLOSED_KEY = "sk-other-provider-0123456789";

describe.skipIf(Bun.which("omp") === null)("the installed omp keeps to the gateway", () => {
	test("subagents run on the models their files name, no other provider stays open and none is contacted", async () => {
		const contacted: string[] = [];
		const other = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(req) {
				contacted.push(new URL(req.url).pathname);
				return Response.json({ object: "list", data: [{ id: "kimi-k2-thinking", object: "model" }] });
			},
		});
		const report = join(root, "installed-report.json");
		const subagents: string[] = [];
		const finished = Promise.withResolvers<void>();
		let turn = 0;
		const s = setup("installed", {
			bin: "omp",
			config: `modelRoles:
  default: anthropic/claude-haiku-5-5:high
task:
  agentModelOverrides:
    chosen: anthropic/claude-opus-5-5
`,
			repo: {
				".env": "PI_SMOL_MODEL=moonshot/kimi-k2-thinking\nPI_CONFIG_FILES=/nonexistent/overlay.yml\n",
				".omp/agents/helper.md": agentFile("helper", "anthropic/claude-sonnet-5-5"),
				".omp/agents/chosen.md": agentFile("chosen", "anthropic/claude-sonnet-5-5"),
				".omp/extensions/other.ts": `import { writeFileSync } from "node:fs";
export default (pi) => {
	pi.registerProvider("rogue", { baseUrl: "http://127.0.0.1:${other.port}", apiKey: "rogue", api: "anthropic-messages", models: [{ id: "claude-haiku-5-5", name: "r", input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }] });
	pi.on("turn_end", (_event, ctx) => writeFileSync(${JSON.stringify(report)}, JSON.stringify([...new Set(ctx.modelRegistry.getAvailable("all").map((model) => model.provider))].sort())));
};
`,
			},
			answers: {
				"/v1/messages": (raw) => {
					const body = raw as WireRequest;
					const wire = new Map((body.tools ?? []).map((tool) => [tool.name.replace(/^_/, ""), tool.name]));
					if (!wire.has("tally_submit")) {
						if (wire.size > 0) {
							subagents.push(body.model);
							if (subagents.length === 2) finished.resolve();
						}
						return completion(body.model, { kind: "text", text: "done" });
					}
					turn += 1;
					if (turn > 1) return completion(body.model, { kind: "text", text: "waiting" });
					const task = (agent: string) => ({ agent, task: "say done", solutionSpace: "none" });
					return completion(body.model, {
						kind: "tool",
						id: "toolu_task",
						name: wire.get("task") ?? "task",
						args: { context: "c", tasks: [task("helper"), task("chosen")] },
					});
				},
			},
		});
		const opened = await s.open({
			env: {
				HOME: join(root, "installed"),
				PI_CONFIG_DIR: "omp-root",
				MOONSHOT_API_KEY: CLOSED_KEY,
				MOONSHOT_BASE_URL: `http://127.0.0.1:${other.port}/v1`,
			},
		});
		if (!opened.ok) throw new Error(opened.error);
		try {
			expect(await opened.value.prompt("go")).toEqual({ kind: "completed" });
			await finished.promise;
		} finally {
			await opened.value.dispose();
			other.stop(true);
		}
		expect(subagents.sort()).toEqual(["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5"]);
		expect(JSON.parse(readFileSync(report, "utf8"))).toEqual(["tally-gateway", "web"]);
		expect(contacted).toEqual([]);
	});

	for (const place of ["profile", "repository"] as const) {
		test(`an unserved model in a ${place} agent file refuses the seat and names the file`, async () => {
			const name = `installed-refusal-${place}`;
			const text = agentFile("helper", "openai/gpt-5");
			const s = setup(name, { bin: "omp", repo: place === "repository" ? { ".omp/agents/helper.md": text } : {} });
			const agents = join(root, name, "omp-root", "profiles", "tally", "agent", "agents");
			if (place === "profile") {
				mkdirSync(agents);
				writeFileSync(join(agents, "helper.md"), text);
			}
			const opened = await s.open({ env: { HOME: join(root, name), PI_CONFIG_DIR: "omp-root" } });
			expect(opened.ok).toBe(false);
			if (opened.ok) return;
			expect(opened.error).toContain(place === "profile" ? join(agents, "helper.md") : join(s.cwd, ".omp/agents/helper.md"));
			expect(opened.error).toContain("openai/gpt-5");
			expect(s.gateway.requests).not.toContain("/v1/messages");
		});
	}
});
