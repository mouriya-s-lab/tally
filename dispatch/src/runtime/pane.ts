import type { ReadonlyAgenda } from "../domain/model.ts";
import type { SeatTelemetry } from "../ports/contracts.ts";
import { type HubItem, hubKey } from "./attention.ts";
import type { DriverPhase } from "./driver.ts";

export type HubState = "idle" | "waking" | "failed";
export type HubStatus = {
	readonly harness: string;
	readonly state: HubState;
	readonly wakes: number;
	readonly lastWakeAt: number | null;
	readonly detail: string | null;
};
export type Transition = { readonly at: number; readonly text: string };
export type PaneInput = {
	readonly reference: string;
	readonly phase: DriverPhase;
	readonly agenda: ReadonlyAgenda | null;
	readonly seats: readonly SeatTelemetry[];
	readonly hub: HubStatus;
	readonly items: readonly HubItem[];
	readonly transitions: readonly Transition[];
	readonly now: number;
};

const RECENT = 8;

function table(header: readonly string[], rows: readonly (readonly string[])[]): string[] {
	const widths = header.map((cell, column) => Math.max(cell.length, ...rows.map((row) => (row[column] ?? "").length)));
	const line = (cells: readonly string[]) =>
		cells
			.map((cell, column) => cell.padEnd(widths[column]!))
			.join("  ")
			.trimEnd();
	return [line(header), line(widths.map((width) => "-".repeat(width))), ...rows.map(line)];
}

export function age(now: number, at: number | null): string {
	if (at === null) return "-";
	const seconds = Math.max(0, Math.floor((now - at) / 1_000));
	return seconds < 60
		? `${seconds}s`
		: seconds < 3_600
			? `${Math.floor(seconds / 60)}m${seconds % 60}s`
			: `${Math.floor(seconds / 3_600)}h${Math.floor((seconds % 3_600) / 60)}m`;
}

function phaseText(phase: DriverPhase): string {
	switch (phase.kind) {
		case "starting":
			return "starting";
		case "ConveneEscalated":
			return `ConveneEscalated ${phase.digest}`;
		case "running":
			return `running ${phase.agenda}`;
		case "finished":
			return `finished ${phase.agenda}`;
	}
}

function tokens(count: number | null): string {
	return count === null ? "-" : count >= 1_000 ? `${Math.round(count / 1_000)}k` : `${count}`;
}

export function renderPane(input: PaneInput): string {
	const { agenda, now } = input;
	const lines = [`Dispatch ${input.reference} · ${phaseText(input.phase)}`, ""];
	lines.push("Agenda");
	if (agenda)
		lines.push(
			...table(
				["ticket", "state", "rev", "depends", "terminal"],
				[
					...agenda.tickets.map((ticket) => [
						ticket.id,
						ticket.state,
						`${ticket.revision}`,
						ticket.dependsOn.join(",") || "-",
						ticket.terminal?.kind ?? "-",
					]),
					...(agenda.closure ? [[agenda.closure.id, agenda.closure.state, `${agenda.closure.revision}`, "all", "-"]] : []),
				],
			),
		);
	else lines.push("(no agenda attached)");
	lines.push("", "Seats");
	if (input.seats.length)
		lines.push(
			...table(
				["seat", "harness", "runtime", "last event", "jobs", "ask", "context", "cache"],
				[...input.seats]
					.sort((a, b) => a.ticketId.localeCompare(b.ticketId) || a.role.localeCompare(b.role))
					.map((seat) => [
						`${seat.ticketId}/${seat.role}@${seat.revision}`,
						`${seat.harness.kind}${seat.source === "default" ? "" : `(${seat.source})`}`,
						seat.runtime,
						age(now, seat.lastEventAt),
						`${seat.pendingJobs}`,
						seat.ask === null ? "-" : seat.ask.length > 32 ? `${seat.ask.slice(0, 31)}…` : seat.ask,
						`${tokens(seat.contextTokens)}/${tokens(seat.cachePolicy.contextBudgetTokens)}`,
						`${seat.cachePolicy.cacheTtl} hb${seat.cachePolicy.heartbeatSeconds}s`,
					]),
			),
		);
	else lines.push("(no live seats)");
	lines.push(
		"",
		`Hub ${input.hub.harness}: ${input.hub.state} · wakes ${input.hub.wakes} · last ${age(now, input.hub.lastWakeAt)}${input.hub.detail ? ` · ${input.hub.detail}` : ""}`,
	);
	lines.push(input.items.length ? `Attention: ${input.items.map(hubKey).join(", ")}` : "Attention: none");
	lines.push("", "Recent transitions");
	const recent = input.transitions.slice(-RECENT);
	if (recent.length)
		for (const transition of recent) lines.push(`${new Date(transition.at).toISOString().slice(11, 19)} ${transition.text}`);
	else lines.push("(none)");
	return `${lines.join("\n")}\n`;
}

export function agendaTransitions(previous: ReadonlyAgenda | null, next: ReadonlyAgenda): string[] {
	const before = new Map((previous?.tickets ?? []).map((ticket) => [ticket.id, ticket.state] as const));
	const changes = next.tickets.flatMap((ticket) => {
		const from = before.get(ticket.id);
		return from === ticket.state ? [] : [`${ticket.id}: ${from ?? "new"} → ${ticket.state}`];
	});
	if (next.closure && previous?.closure?.state !== next.closure.state)
		changes.push(`${next.closure.id}: ${previous?.closure?.state ?? "new"} → ${next.closure.state}`);
	if (previous?.lifecycle !== next.lifecycle) changes.push(`agenda ${next.id}: ${previous?.lifecycle ?? "new"} → ${next.lifecycle}`);
	return changes;
}
