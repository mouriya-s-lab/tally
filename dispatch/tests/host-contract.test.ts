import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { followMCPTools } from "@oh-my-pi/pi-coding-agent/task/executor";
import { type BindingKind, type HostSurface, hostSurface, productionFiles } from "./structure/host-surface.ts";
import { openTsProjects } from "./structure/ts-project.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const projects = openTsProjects(ROOT);
let surface: HostSurface;

beforeAll(async () => {
	surface = await hostSurface(projects, ROOT, productionFiles(ROOT));
});

afterAll(async () => {
	await projects.close();
});

async function loaded(module: string): Promise<Readonly<Record<string, unknown>>> {
	return await import(module);
}

function runtimeKind(value: unknown): BindingKind | "missing" {
	if (value === undefined) return "missing";
	if (typeof value !== "function") return "value";
	return typeof value.prototype === "object" && /^class\b/.test(Function.prototype.toString.call(value)) ? "class" : "function";
}

function descriptorOf(target: object, name: string): PropertyDescriptor | undefined {
	for (let current: object | null = target; current !== null; current = Object.getPrototypeOf(current)) {
		const descriptor = Object.getOwnPropertyDescriptor(current, name);
		if (descriptor !== undefined) return descriptor;
	}
	return undefined;
}

test("the derived host surface names the seat-launch contracts production depends on", () => {
	expect(surface.bindings).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ module: "@oh-my-pi/pi-coding-agent", name: "createAgentSession", kind: "function" }),
			expect.objectContaining({ module: "@oh-my-pi/pi-coding-agent/modes/runtime-init", name: "initializeExtensions", kind: "function" }),
			expect.objectContaining({ module: "@oh-my-pi/pi-coding-agent/task/executor", name: "followMCPTools", kind: "function" }),
			expect.objectContaining({ module: "@oh-my-pi/pi-coding-agent/mcp/manager", name: "MCPManager", kind: "class" }),
		]),
	);
	expect(surface.members).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ owner: "MCPManager", member: "instance", placement: "static", access: "method" }),
			expect.objectContaining({ owner: "AgentSession", member: "asyncJobManager", placement: "prototype", access: "accessor" }),
		]),
	);
});

test("every host value production imports loads from its subpath with the kind its declaration has", async () => {
	const drift: string[] = [];
	for (const binding of surface.bindings) {
		const module = await loaded(binding.module);
		if (binding.kind === "module") continue;
		const actual = runtimeKind(module[binding.name]);
		if (actual !== binding.kind)
			drift.push(`${binding.module} ${binding.name}: declared ${binding.kind}, installed ${actual} (${binding.site})`);
	}
	expect(drift).toEqual([]);
});

test("every host class method and accessor production touches exists on the installed class", async () => {
	const drift: string[] = [];
	for (const member of surface.members) {
		const owner = (await loaded(member.module))[member.owner];
		const where = `${member.module} ${member.owner}${member.placement === "static" ? "." : "#"}${member.member} (${member.site})`;
		if (typeof owner !== "function") {
			drift.push(`${where}: the class is not exported at runtime`);
			continue;
		}
		const descriptor = descriptorOf(member.placement === "static" ? owner : owner.prototype, member.member);
		const present =
			member.access === "method" ? typeof descriptor?.value === "function" : descriptor?.get !== undefined || descriptor?.set !== undefined;
		if (!present) drift.push(`${where}: no ${member.access} on the installed class`);
	}
	expect(drift).toEqual([]);
});

test("the MCP manager singleton hands seat launch a follower that mints proxies and disposes", async () => {
	const cwd = await mkdtemp(path.join(tmpdir(), "dispatch-mcp-probe-"));
	try {
		expect(MCPManager.instance()).toBeUndefined();
		const manager = new MCPManager(cwd);
		MCPManager.setInstance(manager);
		expect(MCPManager.instance()).toBe(manager);
		const follower = followMCPTools(manager, { scope: "dispatch-probe" }, new Set(["dispatch_submit", "dispatch_escalate"]));
		expect(follower.scope).toBe("dispatch-probe");
		expect(follower.proxyTools()).toEqual([]);
		follower.dispose();
		await manager.disconnectAll();
	} finally {
		MCPManager.resetForTests();
		await rm(cwd, { recursive: true, force: true });
	}
});
