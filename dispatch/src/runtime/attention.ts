import { agendaConcluded, awaitsLaunch, ESCALATES_ON_FAILURE } from "../domain/engine.ts";
import type { EffectAction, ReadonlyAgenda, Role } from "../domain/model.ts";
import { ESCALATED, parentSeatRoles, SUSPENDED_ON_GRAPH, ticketSeatRoles } from "../domain/workflow.ts";

export type AttentionItem =
	| { readonly kind: "launch"; readonly ticket: string }
	| { readonly kind: "escalated"; readonly ticket: string; readonly revision: number }
	| { readonly kind: "failed"; readonly ticket: string; readonly effect: string; readonly action: EffectAction["kind"] }
	| { readonly kind: "suspended"; readonly ticket: string; readonly revision: number; readonly leader: string }
	| { readonly kind: "finish" };

export type AttentionDetails = { readonly items: readonly AttentionItem[] };

export type HubItem =
	| Extract<AttentionItem, { kind: "escalated" | "failed" | "suspended" }>
	| { readonly kind: "convene"; readonly digest: string; readonly diagnostics: readonly string[] }
	| { readonly kind: "ask"; readonly id: string; readonly ticket: string; readonly role: Role; readonly question: string };

export function attentionKey(item: AttentionItem): string {
	switch (item.kind) {
		case "launch":
			return `launch:${item.ticket}`;
		case "escalated":
			return `escalated:${item.ticket}:${item.revision}`;
		case "failed":
			return `failed:${item.ticket}:${item.effect}`;
		case "suspended":
			return `suspended:${item.ticket}:${item.revision}`;
		case "finish":
			return "finish";
	}
}

export function hubKey(item: HubItem): string {
	switch (item.kind) {
		case "escalated":
		case "failed":
		case "suspended":
			return attentionKey(item);
		case "convene":
			return `convene:${item.digest}`;
		case "ask":
			return `ask:${item.id}`;
	}
}

export function attentionItems(agenda: ReadonlyAgenda, active: (ticketId: string, role: Role) => boolean): AttentionItem[] {
	if (agenda.lifecycle !== "active") return [];
	const items: AttentionItem[] = [];
	for (const ticket of agenda.tickets) {
		if (awaitsLaunch(agenda, ticket)) items.push({ kind: "launch", ticket: ticket.id });
		if (ticket.state === ESCALATED) items.push({ kind: "escalated", ticket: ticket.id, revision: ticket.revision });
		if (ticket.state === SUSPENDED_ON_GRAPH && ticket.suspension)
			items.push({ kind: "suspended", ticket: ticket.id, revision: ticket.revision, leader: ticket.suspension.leader });
	}
	const closure = agenda.closure;
	if (closure?.state === ESCALATED) items.push({ kind: "escalated", ticket: closure.id, revision: closure.revision });
	for (const effect of agenda.effects)
		if (effect.state.kind === "failed" && !ESCALATES_ON_FAILURE[effect.action.kind])
			items.push({ kind: "failed", ticket: effect.ticketId, effect: effect.id, action: effect.action.kind });
	const ticketRoles = ticketSeatRoles(agenda.workflow);
	const settled =
		agendaConcluded(agenda) &&
		!agenda.tickets.some((ticket) => ticketRoles.some((role) => active(ticket.id, role))) &&
		!(closure && parentSeatRoles(agenda.workflow).some((role) => active(closure.id, role)));
	if (settled) items.push({ kind: "finish" });
	return items;
}

function hubItem(item: AttentionItem): HubItem[] {
	switch (item.kind) {
		case "escalated":
		case "failed":
		case "suspended":
			return [item];
		case "launch":
		case "finish":
			return [];
	}
}

export function hubAttention(items: readonly AttentionItem[]): HubItem[] {
	return items.flatMap(hubItem);
}

export class Fresh<Item> {
	private notified = new Set<string>();
	constructor(private readonly key: (item: Item) => string) {}
	observe(items: readonly Item[]): Item[] {
		const fresh = items.filter((item) => !this.notified.has(this.key(item)));
		this.notified = new Set(items.map(this.key));
		return fresh;
	}
}

export class Attention {
	private readonly fresh = new Fresh<AttentionItem>(attentionKey);
	observe(agenda: ReadonlyAgenda, active: (ticketId: string, role: Role) => boolean): AttentionItem[] {
		return this.fresh.observe(attentionItems(agenda, active));
	}
}
