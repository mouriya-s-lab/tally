import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Runtime } from "@botiverse/oar";
import { createDimRuntime } from "@botiverse/oar/community";
import type { Result } from "../domain/types.ts";
import { DIM_TOKEN_ENV, dimCommand, startDimServer, stopDimServer } from "../ports/dim-app-server.ts";
import { openGateway } from "../ports/gateway.ts";
import { type OarAccess, openOarSession } from "../ports/oar-host.ts";
import { formatWithModel, modelFields, unknownField } from "./fields.ts";
import type { HarnessContext, HarnessSpecOf, HarnessStrategy, LeftoverScope } from "./strategy.ts";

const DEFAULT_MODEL = "anthropic/claude-sonnet-5-6";
const DEFAULT_EFFORT = "low";
const EFFORTS: readonly string[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const HELPER_EXIT_MS = 1_000;

function shortHash(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 8);
}

export function dimHomePath(dataDir: string, agendaId: string, folderId: string): string {
	return join(dataDir, "dim", `${shortHash(agendaId)}-${shortHash(folderId)}`);
}

async function dimHomes({ dataDir, agendaId, folderId }: LeftoverScope): Promise<readonly string[]> {
	if (folderId !== null) return [dimHomePath(dataDir, agendaId, folderId)];
	const root = join(dataDir, "dim");
	const prefix = `${shortHash(agendaId)}-`;
	const names = await readdir(root).catch(() => []);
	return names.filter((name) => name.startsWith(prefix)).map((name) => join(root, name));
}

async function discardDimHome(home: string): Promise<Result<null, string>> {
	if (!existsSync(home)) return { ok: true, value: null };
	const stopped = await stopDimServer(home);
	if (!stopped.ok) return stopped;
	await rm(home, { recursive: true, force: true }).catch(() => {});
	await Bun.sleep(HELPER_EXIT_MS);
	const failure = await rm(home, { recursive: true, force: true }).then(
		() => "it was written to again",
		(error: Error) => error.message,
	);
	return existsSync(home) ? { ok: false, error: `dim home ${home} could not be removed (${failure})` } : stopped;
}

async function inEachHome(scope: LeftoverScope, work: (home: string) => Promise<Result<null, string>>): Promise<readonly string[]> {
	const results = await Promise.all((await dimHomes(scope)).map(work));
	return results.flatMap((result) => (result.ok ? [] : [result.error]));
}

function dimAccess(context: HarnessContext, spec: HarnessSpecOf<"dim">): OarAccess {
	const home = dimHomePath(context.dataDir, context.agendaId, basename(context.folder));
	return {
		async open() {
			const seatEnv = context.seatEnv();
			if (DIM_TOKEN_ENV in seatEnv) return { ok: false, error: `Seat environment variable ${DIM_TOKEN_ENV} is reserved for conductor` };
			const gateway = await openGateway(context.gateway);
			if (!gateway.ok) return gateway;
			const model = spec.model ?? DEFAULT_MODEL;
			const limits = gateway.value.modelLimits(model);
			if (!limits.ok) return limits;
			const started = await startDimServer({
				home,
				seatEnv,
				gatewayUrl: context.gateway.url,
				token: gateway.value.token,
				model,
				effort: spec.effort ?? DEFAULT_EFFORT,
				limits: limits.value,
			});
			if (!started.ok) return started;
			return { ok: true, value: { env: seatEnv, launchArgs: started.value.launchArgs } };
		},
		close: () => stopDimServer(home),
	};
}

export function createDimStrategy(options: { readonly runtime?: Runtime } = {}): HarnessStrategy<HarnessSpecOf<"dim">> {
	const runtime = options.runtime ?? createDimRuntime();
	return {
		forms: ["dim"],
		seatFolder: "kept",
		leftovers: {
			stop: (scope) => inEachHome(scope, stopDimServer),
			discard: (scope) => inEachHome(scope, discardDimHome),
		},
		parseText: (text, path) =>
			text === "dim"
				? { ok: true, value: { kind: "dim" } }
				: { ok: false, error: `${path}: dim takes no suffix, got "${text}" (use an object to set model and effort)` },
		parseFields(fields, path) {
			const extra = unknownField(fields, ["model", "effort"]);
			if (extra !== null) return { ok: false, error: `${path}.${extra}: dim accepts only model and effort` };
			const model = modelFields(fields, path);
			if (!model.ok) return model;
			const { effort } = model.value;
			if (effort !== undefined && !EFFORTS.includes(effort)) {
				return { ok: false, error: `${path}.effort: dim accepts ${EFFORTS.join(", ")}, got "${effort}"` };
			}
			return { ok: true, value: { kind: "dim", ...model.value } };
		},
		format: (spec) => formatWithModel("dim", spec),
		label: () => "dim",
		sameConversation: (_spec, other) => other.kind === "dim",
		open: (context, spec) =>
			openOarSession(context, {
				name: "dim",
				runtime,
				installationEnv: { OAR_DIM_BIN: dimCommand() },
				access: dimAccess(context, spec),
			}),
	};
}
