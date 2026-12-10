import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { followMCPTools } from "@oh-my-pi/pi-coding-agent/task/executor";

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
