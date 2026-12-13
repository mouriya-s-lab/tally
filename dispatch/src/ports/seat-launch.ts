import type { Result } from "../domain/model.ts";
import { type RouteError, routeSeat, type SeatRoute, type SeatRouting } from "../domain/routing.ts";
import type { SeatLaunch } from "./contracts.ts";

export function launchRoute(input: SeatLaunch, defaults: SeatRouting): Result<SeatRoute, RouteError> {
	return routeSeat({
		seat: input.seat,
		agent: input.agent,
		options: input.options,
		contract: "contract" in input.ticket ? input.ticket.contract.body : null,
		defaults,
		defaultProfile: input.defaultProfile,
	});
}

export function seatBase(input: SeatLaunch): string | null {
	return input.seat === "work" && "target" in input.ticket ? `refs/remotes/origin/${input.ticket.target.base}` : null;
}
