import type { SeatFailure } from "../domain/recovery.ts";
import type { GatewayConfig, HarnessSpec, Millis, Result, SeatRole } from "../domain/types.ts";
import type { ConductorMcpServer } from "../ports/mcp-server.ts";
import type { SeatToolHandlers } from "../ports/seat-tools.ts";

export type HarnessKind = HarnessSpec["kind"];

export type HarnessSpecOf<K extends HarnessKind> = Extract<HarnessSpec, { readonly kind: K }>;

export type HarnessContext = {
	readonly dataDir: string;
	readonly agendaId: string;
	readonly seatId: string;
	readonly role: SeatRole;
	readonly folder: string;
	readonly cwd: string;
	readonly resume: string | null;
	readonly gateway: GatewayConfig;
	readonly handlers: SeatToolHandlers;
	seatEnv(): Readonly<Record<string, string>>;
	mcp(): Promise<ConductorMcpServer>;
	now(): Millis;
};

export type HarnessSession = {
	pid(): number | null;
	sessionId(): string | null;
	lastEventAt(): Millis;
	activeTools(): number;
	prompt(text: string): Promise<SeatFailure | null>;
	abort(): Promise<void>;
	reopen(): Promise<Result<null, string>>;
	dispose(): Promise<Result<null, string>>;
};

export type HarnessOpenError =
	| { readonly kind: "session_gone"; readonly error: string; readonly stopFailure: string | null }
	| { readonly kind: "failed"; readonly error: string };

export type LeftoverScope = {
	readonly dataDir: string;
	readonly agendaId: string;
	readonly folderId: string | null;
};

export type HarnessLeftovers = {
	stop(scope: LeftoverScope): Promise<readonly string[]>;
	discard(scope: LeftoverScope): Promise<readonly string[]>;
};

export type SeatFolderPolicy = "per_seat" | "kept";

export type HarnessStrategy<S extends HarnessSpec = HarnessSpec> = {
	readonly forms: readonly string[];
	readonly seatFolder: SeatFolderPolicy;
	readonly leftovers: HarnessLeftovers | null;
	parseText(text: string, path: string): Result<S, string>;
	parseFields(fields: Readonly<Record<string, unknown>>, path: string): Result<S, string>;
	format(spec: S): string;
	label(spec: S): string;
	sameConversation(a: S, b: HarnessSpec): boolean;
	open(context: HarnessContext, spec: S): Promise<Result<HarnessSession, HarnessOpenError>>;
};

export type HarnessTable = { readonly [K in HarnessKind]: HarnessStrategy<HarnessSpecOf<K>> };
