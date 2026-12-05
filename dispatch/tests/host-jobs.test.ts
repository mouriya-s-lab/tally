import { expect, test } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { registerSeatJob, seatJobs } from "../src/ports/host-jobs.ts";

test("the installed host session still exposes its async job manager as asyncJobManager", () => {
	expect(typeof Object.getOwnPropertyDescriptor(AgentSession.prototype, "asyncJobManager")?.get).toBe("function");
});

test("a session without an async job manager refuses to seat", () => {
	expect(() => seatJobs({ asyncJobManager: undefined })).toThrow("Dispatch requires the native async job manager");
});

test("a seat runs as an owned task job on the host manager and its completion is not pushed to Main", async () => {
	const manager = new AsyncJobManager({ maxRunningJobs: 2 });
	const jobs = seatJobs({ asyncJobManager: manager });
	const settled = Promise.withResolvers<void>();
	const jobId = registerSeatJob(
		jobs,
		"work: post-merge-note",
		async () => {
			settled.resolve();
			return "Ticket post-merge-note handed off.";
		},
		{ ownerId: MAIN_AGENT_ID, agentId: "RtSeat" },
	);
	await settled.promise;
	await manager.waitForAll();
	expect(manager.getJob(jobId)).toMatchObject({
		type: "task",
		label: "work: post-merge-note",
		ownerId: MAIN_AGENT_ID,
		agentId: "RtSeat",
		status: "completed",
	});
	expect(manager.isDeliverySuppressed(jobId)).toBe(true);
	expect(manager.hasPendingDeliveries({ ownerId: MAIN_AGENT_ID })).toBe(false);
});
