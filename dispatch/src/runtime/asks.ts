import { GUARDIAN_REDIRECT, liveAskAnswer, MAIN_REDIRECT } from "../domain/briefs.ts";
import type { DeepReadonly, Result, Ticket } from "../domain/model.ts";
import type { AskTier, BrokerAskRecord } from "../domain/triage.ts";
import type { AskHandle, BrokerAskView } from "../ports/ask-broker.ts";
import type { HubItem } from "./attention.ts";

export type AskRoute =
	| { readonly kind: "liveReply"; readonly tier: Exclude<AskTier, "tier3_escalate"> }
	| { readonly kind: "guardians" }
	| { readonly kind: "hub" };
export type AskLogEntry = { readonly id: string; readonly ticket: string; readonly route: AskRoute; readonly question: string };
export type AskDeskOptions = {
	readonly ticket: (ticketId: string) => DeepReadonly<Ticket> | null;
	readonly hub: { readonly kind: "wake"; readonly onHub: () => void } | { readonly kind: "escalate" };
};

export function askRoute(record: BrokerAskRecord): AskRoute {
	switch (record.resolution.kind) {
		case "live_reply":
			return record.tier === "tier3_escalate" ? { kind: "hub" } : { kind: "liveReply", tier: record.tier };
		case "escalate_asking":
			return { kind: "guardians" };
		case "escalate_hub":
			return { kind: "hub" };
	}
}

export class AskDesk {
	private readonly waiting = new Map<string, { readonly handle: AskHandle; readonly current: () => BrokerAskView | null }>();
	private readonly history: AskLogEntry[] = [];
	constructor(private readonly options: AskDeskOptions) {}
	handle(handle: AskHandle, current: () => BrokerAskView | null): void {
		const { record } = handle.ask;
		const route = askRoute(record);
		this.history.push({ id: record.id, ticket: record.seat.ticketId, route, question: record.question });
		switch (route.kind) {
			case "liveReply":
				handle.reply(liveAskAnswer(route.tier, this.options.ticket(record.seat.ticketId)));
				return;
			case "guardians":
				handle.cancel(GUARDIAN_REDIRECT);
				return;
			case "hub":
				if (this.options.hub.kind === "escalate") {
					handle.cancel(MAIN_REDIRECT);
					return;
				}
				this.waiting.set(record.id, { handle, current });
				this.options.hub.onHub();
				return;
		}
	}
	answer(id: string, answer: string): Result<BrokerAskView, string> {
		const waiting = this.waiting.get(id);
		if (!waiting) return { ok: false, error: `No seat question ${id} is waiting for the hub` };
		const replied = waiting.handle.reply(answer);
		if (!replied.ok) return { ok: false, error: `The seat question ${id} cannot take an answer: ${replied.error.kind}` };
		this.waiting.delete(id);
		return { ok: true, value: replied.value };
	}
	settle(): void {
		for (const [id, waiting] of this.waiting) if (waiting.current()?.record.state.kind !== "pending") this.waiting.delete(id);
	}
	items(): HubItem[] {
		this.settle();
		return [...this.waiting.values()].map(
			({
				handle: {
					ask: { record },
				},
			}) => ({
				kind: "ask",
				id: record.id,
				ticket: record.seat.ticketId,
				role: record.seat.role,
				question: record.question,
			}),
		);
	}
	pendingFor(ticketId: string): string | null {
		this.settle();
		return (
			[...this.waiting.values()].find(({ handle }) => handle.ask.record.seat.ticketId === ticketId)?.handle.ask.record.question ?? null
		);
	}
	log(): readonly AskLogEntry[] {
		return this.history;
	}
}
