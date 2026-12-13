import { availableRoles, closureRoles, currentSeat } from "./engine.ts";
import type { ReadonlyAgenda, SeatBinding } from "./model.ts";

export const STOP_REMINDERS = 3;

export type SeatStop =
	| { readonly kind: "release" }
	| { readonly kind: "nudge"; readonly text: string }
	| { readonly kind: "abandon"; readonly reason: string };

export function seatStop(state: ReadonlyAgenda | null, seat: SeatBinding, handedOff: boolean, reminders: number): SeatStop {
	if (handedOff || state?.lifecycle !== "active") return { kind: "release" };
	const ticket = state.tickets.find((item) => item.id === seat.ticketId);
	const closure = state.closure?.id === seat.ticketId ? state.closure : null;
	const owner = ticket ?? closure;
	const spec = currentSeat(state, seat.ticketId, seat.role);
	const roles = ticket ? availableRoles(state, ticket) : closureRoles(state);
	if (!owner || owner.revision !== seat.revision || !spec || !roles.includes(seat.role)) return { kind: "release" };
	if (reminders >= STOP_REMINDERS)
		return {
			kind: "abandon",
			reason: `the session ended without submit, verdict, or escalate after ${STOP_REMINDERS} continue reminders`,
		};
	const handoff = spec.kind === "work" ? "dispatch_submit" : "dispatch_verdict";
	return {
		kind: "nudge",
		text: `Dispatch kept this ${seat.role} seat running: ticket ${seat.ticketId} revision ${seat.revision} has no accepted handoff from you yet. Continue the work, then hand off with \`${handoff}\`, or call \`dispatch_escalate\` with an admissible reason. Reminder ${reminders + 1} of ${STOP_REMINDERS}; once the last one is spent, Dispatch escalates the ticket to Main.`,
	};
}
