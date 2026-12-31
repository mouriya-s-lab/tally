import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Result } from "../domain/types.ts";
import { type OmpRpcSession, openOmpRpcSession } from "../ports/omp-rpc-host.ts";
import { formatWithModel, modelFields } from "./fields.ts";
import type { HarnessContext, HarnessOpenError, HarnessSession, HarnessSpecOf, HarnessStrategy } from "./strategy.ts";

export const DEFAULT_OMP_PROFILE = "tally";

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

async function openOmpSession(
	context: HarnessContext,
	harness: HarnessSpecOf<"omp">,
	bin: string | undefined,
): Promise<Result<HarnessSession, HarnessOpenError>> {
	const openWith = (resume: string | null): Promise<Result<OmpRpcSession, string>> =>
		openOmpRpcSession({
			harness,
			role: context.role,
			cwd: context.cwd,
			sessionDir: join(context.dataDir, "sessions", context.agendaId),
			seatId: context.seatId,
			worktreeDir: context.folder,
			resume,
			handlers: context.handlers,
			env: context.seatEnv(),
			...(bin !== undefined ? { ompBin: bin } : {}),
			now: context.now,
		});
	if (context.resume !== null) {
		const { resume } = context;
		const saved = await readdir(join(context.dataDir, "sessions", context.agendaId)).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		});
		if (!saved.some((name) => name.endsWith(".jsonl") && name.includes(resume))) {
			return { ok: false, error: { kind: "session_gone", error: `omp session ${resume} not found`, stopFailure: null } };
		}
	}
	const first = await openWith(context.resume);
	if (!first.ok) return { ok: false, error: { kind: "failed", error: first.error } };
	let current: OmpRpcSession | null = first.value;
	return {
		ok: true,
		value: {
			pid: () => current?.pid() ?? null,
			sessionId: () => current?.sessionId() ?? null,
			lastEventAt: () => current?.telemetry().lastEventAt ?? context.now(),
			activeTools: () => current?.telemetry().activeTools ?? 0,
			async prompt(text) {
				if (current === null) return { kind: "process_exited", code: null, signal: null };
				const turn = await current.prompt(text);
				return turn.kind === "failed" ? turn.failure : null;
			},
			async abort() {
				await current?.abort();
			},
			async reopen() {
				const sessionFile = current?.sessionFile() ?? null;
				await current?.dispose();
				current = null;
				const next = await openWith(sessionFile !== null && existsSync(sessionFile) ? sessionFile : null);
				if (!next.ok) return next;
				current = next.value;
				return { ok: true, value: null };
			},
			async dispose() {
				await current?.dispose();
				current = null;
				return { ok: true, value: null };
			},
		},
	};
}

export function createOmpStrategy(options: { readonly bin?: string } = {}): HarnessStrategy<HarnessSpecOf<"omp">> {
	const label = (spec: HarnessSpecOf<"omp">): string => `omp:${spec.profile}`;
	return {
		forms: ["omp", "omp:<profile>"],
		leftovers: null,
		parseText(text, path) {
			const profile = text === "omp" ? DEFAULT_OMP_PROFILE : text.slice("omp:".length).trim();
			if (!PROFILE_NAME.test(profile)) return { ok: false, error: `${path}: invalid omp profile name ${profile}` };
			return { ok: true, value: { kind: "omp", profile } };
		},
		parseFields(fields, path) {
			const profile = fields.profile ?? DEFAULT_OMP_PROFILE;
			if (typeof profile !== "string" || !PROFILE_NAME.test(profile)) {
				return { ok: false, error: `${path}.profile must be a valid omp profile name` };
			}
			const model = modelFields(fields, path);
			return model.ok ? { ok: true, value: { kind: "omp", profile, ...model.value } } : model;
		},
		format: (spec) => formatWithModel(label(spec), spec),
		label,
		sameConversation: (a, b) => b.kind === "omp" && a.profile === b.profile,
		open: (context, spec) => openOmpSession(context, spec, options.bin),
	};
}
