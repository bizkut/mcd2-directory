import { areaName } from "./areas.ts";
import { isInteger } from "./sockets.ts";

const STATES = ["camp", "searching", "mission"] as const;

/** All that the statistics know about a party; `place` is one of our own names, never client text. */
export type Party = {
	players: number;
	state: (typeof STATES)[number];
	public: boolean;
	place: string;
};

/** A host that has not sent a status, which older payloads never do. */
export const NO_STATUS: Party = { players: 1, state: "camp", public: false, place: "Camp" };

/** The status in a host's message, or null if the message has a wrong format. */
export function parseStatus(message: Record<string, unknown>): Party | null {
	const { status } = message;
	if (Object.keys(message).length !== 1 || typeof status !== "object" || status === null)
		return null;
	if (Object.keys(status).length !== 4) return null;
	const { players, state, public: isPublic, area } = status as Record<string, unknown>;
	const known = STATES.find((other) => other === state);
	if (
		!isInteger(players, 1, 4) ||
		!known ||
		typeof isPublic !== "boolean" ||
		typeof area !== "string" ||
		!/^(SW\.Area\.[A-Za-z0-9_.]{1,40})?$/.test(area)
	)
		return null;
	const place = known === "mission" ? (areaName(area) ?? "Unknown place") : "Camp";
	return { players, state: known, public: isPublic, place };
}
