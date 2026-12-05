import type { AsyncJobManagerApi, AsyncJobRun } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

export type SeatJobHost = Pick<AgentSession, "asyncJobManager">;

export type SeatJobOwner = { readonly ownerId: string; readonly agentId: string };

export function seatJobs(parent: SeatJobHost): AsyncJobManagerApi {
	const jobs = parent.asyncJobManager;
	if (!jobs) throw new Error("Dispatch requires the native async job manager");
	return jobs;
}

export function registerSeatJob(jobs: AsyncJobManagerApi, label: string, run: AsyncJobRun, owner: SeatJobOwner): string {
	const jobId = jobs.register("task", label, run, { ownerId: owner.ownerId, agentId: owner.agentId });
	jobs.acknowledgeDeliveries([jobId]);
	return jobId;
}
