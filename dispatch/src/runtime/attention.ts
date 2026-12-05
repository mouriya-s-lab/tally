import { awaitsLaunch, delivered, ESCALATES_ON_FAILURE, parentDefinition } from "../domain/engine.ts";
import type { Action, ReadonlyAgenda, Role } from "../domain/model.ts";
import { ESCALATED, parentSeatRoles, ticketSeatRoles } from "../domain/workflow.ts";

export type AttentionItem =
	| { readonly kind: "launch"; readonly ticket: string }
	| { readonly kind: "escalated"; readonly ticket: string; readonly revision: number }
	| { readonly kind: "failed"; readonly ticket: string; readonly effect: string; readonly action: Action["kind"] }
	| { readonly kind: "finish" };

export type AttentionDetails = { readonly items: readonly AttentionItem[] };

export function attentionKey(item: AttentionItem): string {
	switch (item.kind) {
		case "launch":
			return `launch:${item.ticket}`;
		case "escalated":
			return `escalated:${item.ticket}:${item.revision}`;
		case "failed":
			return `failed:${item.ticket}:${item.effect}`;
		case "finish":
			return "finish";
	}
}

export function attentionItems(agenda: ReadonlyAgenda, active: (ticketId: string, role: Role) => boolean): AttentionItem[] {
	if (agenda.lifecycle !== "active") return [];
	const items: AttentionItem[] = [];
	for (const ticket of agenda.tickets) {
		if (awaitsLaunch(agenda, ticket)) items.push({ kind: "launch", ticket: ticket.id });
		if (ticket.state === ESCALATED) items.push({ kind: "escalated", ticket: ticket.id, revision: ticket.revision });
	}
	const closure = agenda.closure;
	if (closure?.state === ESCALATED) items.push({ kind: "escalated", ticket: closure.id, revision: closure.revision });
	for (const effect of agenda.effects)
		if (effect.state.kind === "failed" && !ESCALATES_ON_FAILURE[effect.action.kind])
			items.push({ kind: "failed", ticket: effect.ticketId, effect: effect.id, action: effect.action.kind });
	const ticketRoles = ticketSeatRoles(agenda.workflow);
	const settled =
		agenda.tickets.every((ticket) => delivered(agenda, ticket)) &&
		(!agenda.parent || (closure !== null && parentDefinition(agenda.workflow, closure)?.kind === "final")) &&
		agenda.effects.every((effect) => effect.state.kind === "confirmed" || effect.state.kind === "cancelled") &&
		!agenda.tickets.some((ticket) => ticketRoles.some((role) => active(ticket.id, role))) &&
		!(closure && parentSeatRoles(agenda.workflow).some((role) => active(closure.id, role)));
	if (settled) items.push({ kind: "finish" });
	return items;
}

export class Attention {
	private notified = new Set<string>();
	observe(agenda: ReadonlyAgenda, active: (ticketId: string, role: Role) => boolean): AttentionItem[] {
		const items = attentionItems(agenda, active);
		const fresh = items.filter((item) => !this.notified.has(attentionKey(item)));
		this.notified = new Set(items.map(attentionKey));
		return fresh;
	}
}
