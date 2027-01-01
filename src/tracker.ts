import { json } from "./http.ts";
import type { RelayAnswer } from "./relay.ts";
import {
	CLOSE,
	type Connection,
	hashOwner,
	isHost,
	isKey,
	isLan,
	isPort,
	parseObject,
	REPEAT_MS,
	Sockets,
	type State,
} from "./sockets.ts";
import { REPORT_MS } from "./stats.ts";
import { NO_STATUS, parseStatus, type Party } from "./status.ts";

const CALL_MS = 2_000;
// The contract says at most 30 s. The Worker that ends it may not run longer than that either.
export const GUEST_MS = 29_000;
const MAX_GUESTS = 4;
const MAX_ANSWERS = 4;
// The payload sends a status every 15 s at most; the rest absorbs network jitter.
const STATUS_MS = 10_000;

type Claim = { host: string; port: number; lan: string; owner: string };
type Entry = {
	host: string;
	port: number;
	lan: string;
	ownerHash: ArrayBuffer;
	direct: boolean;
	check: string;
};
/** `calledAt` is the time of the last call; separate from `seen`, which only the host may renew. */
type HostState = State & {
	id: string;
	calledAt: number;
	/** Tunnels for which the credentials are on their way. */
	relays: string[];
	/** For the statistics only; null until the host sends one. */
	status: Party | null;
	statusAt: number;
	entry: Entry | null;
	guest?: undefined;
};
/** A guest whose message has not arrived yet has no tunnel id. Its `seen` is never renewed. */
type GuestState = State & {
	id: string;
	entry: null;
	guest: { tunnel: string | null; answers: number; relayed: boolean };
};
type PartyState = HostState | GuestState;

export type CallResult = "called" | "not_found" | "invalid_request" | "same_network" | "too_soon";

/** `version` is the payload protocol of the host; the friend's console compares it with its own. */
export type PartyHost = {
	host: string;
	address: string;
	port: number;
	direct: boolean;
	version: number;
};

function parseClaim(value: Record<string, unknown>): Claim | null {
	if (Object.keys(value).length !== 4) return null;
	const { host, port, lan, owner } = value;
	return isHost(host) && isPort(port) && isLan(lan) && isKey(owner)
		? { host, port, lan, owner }
		: null;
}

export function parseCall(body: string): { host: string; port: number } | null {
	const value = parseObject(body);
	if (!value || Object.keys(value).length !== 2) return null;
	const { host, port } = value;
	return isHost(host) && isPort(port) ? { host, port } : null;
}

function isData(value: unknown): value is string {
	return typeof value === "string" && /^[\x20-\x7e]{1,600}$/.test(value);
}

function isTunnelId(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{8}$/.test(value);
}

function parseOffer(value: Record<string, unknown>): { host: string; data: string } | null {
	if (Object.keys(value).length !== 2) return null;
	const { host, data } = value;
	return isHost(host) && isData(data) ? { host, data } : null;
}

type HostRequest = { tunnel: string; data: string | null };

/** A host's answer to a guest, or its request for a relay, which has no data. */
function parseHostRequest(value: Record<string, unknown>): HostRequest | null {
	if (Object.keys(value).length !== 1) return null;
	const { tunnel, relay } = value;
	if (isTunnelId(relay)) return { tunnel: relay, data: null };
	if (typeof tunnel !== "object" || tunnel === null || Object.keys(tunnel).length !== 2)
		return null;
	const { id, data } = tunnel as Record<string, unknown>;
	return isTunnelId(id) && isData(data) ? { tunnel: id, data } : null;
}

function partyTag(id: string): string {
	return `party:${id}`;
}

function guestTag(id: string): string {
	return `guest:${id}`;
}

/**
 * Holds the sockets of hosts and their guests for one sixteenth of all party ids. Nothing is written
 * to storage.
 */
export class Tracker extends Sockets<PartyState> {
	/** Until then a report to `Stats` is on its way. Lost in hibernation, which only costs a report. */
	private reportUntil = 0;

	/** Accepts a host's or guest's socket. The Worker has already checked the id and the source address. */
	fetch(request: Request): Response {
		const id = request.headers.get("X-Party")!;
		const source = request.headers.get("X-Source")!;
		const version = Number(request.headers.get("X-Version"));
		const common = { id, source, version, seen: Date.now(), entry: null };
		if (request.headers.has("X-Guest")) {
			if (this.live(guestTag(id)).length >= MAX_GUESTS)
				return json({ error: "party_tunnel_limit" }, 429);
			return this.accept(
				{ ...common, guest: { tunnel: null, answers: 0, relayed: false } },
				[guestTag(id)],
				undefined,
				(old) => old.guest !== undefined,
			);
		}
		// A reconnecting host must not be refused because of the entry it is about to replace.
		return this.accept(
			{ ...common, calledAt: 0, relays: [], status: null, statusAt: 0 },
			[partyTag(id)],
			(old) => old.id === id && old.entry !== null,
			(old) => old.guest === undefined,
		);
	}

	async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
		const attached = socket.deserializeAttachment() as PartyState | null;
		if (!attached) return; // Already closed by us.
		const { id } = attached;
		const value = parseObject(message);
		if (!value) return this.end(socket, CLOSE.invalid, "invalid_message");
		if (attached.guest) return this.offer(socket, id, value);
		if (Object.hasOwn(value, "tunnel") || Object.hasOwn(value, "relay"))
			return this.answer(socket, id, value);
		if (Object.hasOwn(value, "status")) return this.setStatus(socket, id, value);
		const claim = parseClaim(value);
		if (!claim) return this.end(socket, CLOSE.invalid, "invalid_message");
		const ownerHash = await hashOwner(claim.owner);

		// No await between reading the entries and claiming the party: two hosts cannot both win.
		const tag = partyTag(id);
		const connections = this.hosts(id);
		const state = connections.find((connection) => connection.socket === socket)?.state;
		if (!state) return;
		const holder = connections.find((connection) => connection.state.entry);
		if (holder && !crypto.subtle.timingSafeEqual(holder.state.entry!.ownerHash, ownerHash))
			return this.end(socket, CLOSE.otherOwner, "other_owner");
		const previous = state.entry;
		const now = Date.now();
		if (previous) {
			if (previous.host !== claim.host) return this.end(socket, CLOSE.invalid, "host_changed");
			if (now - state.seen < REPEAT_MS) return this.end(socket, CLOSE.invalid, "too_soon");
		} else if (holder) this.end(holder.socket, CLOSE.replaced, "replaced");

		const check = crypto.randomUUID();
		const { host, port, lan } = claim;
		// Until the new result arrives, a repeated check of the same port keeps the last one.
		const direct = previous?.port === port && previous.direct;
		this.save(socket, {
			...state,
			seen: now,
			// The limit is per party, so a new connection of the host takes it over.
			calledAt: holder?.state.calledAt ?? 0,
			// Until the host sends one on this connection, which it may do at once.
			status: holder?.state.status ?? null,
			entry: { host, port, lan, ownerHash, direct, check },
		});
		if (!holder) this.changed(id[0]);
		await this.startCheck({ object: "Tracker", name: id[0], tag }, check, state.source, port);
	}

	/** All parties of this object, without anything that tells whose they are. */
	parties(): Party[] {
		// Hosts that `live` finds expired need no report: the answer is already without them.
		this.reportUntil = Infinity;
		const parties = this.live().flatMap(({ state }) =>
			!state.guest && state.entry ? [state.status ?? NO_STATUS] : [],
		);
		this.reportUntil = 0;
		return parties;
	}

	override webSocketClose(socket: WebSocket): void {
		const state = socket.deserializeAttachment() as PartyState | null;
		super.webSocketClose(socket);
		if (state?.entry) this.changed(state.id[0]);
	}

	/** Tells the host to connect to a friend that cannot connect to the host. */
	callHost(id: string, host: string, address: string, port: number): CallResult {
		const connection = this.holder(id);
		if (!connection) return "not_found";
		const { socket, state } = connection;
		if (state.entry!.host === host) return "invalid_request";
		if (state.source === address) return "same_network";
		const now = Date.now();
		if (now - state.calledAt < CALL_MS) return "too_soon";
		this.save(socket, { ...state, calledAt: now });
		socket.send(JSON.stringify({ call: { host, address, port } }));
		return "called";
	}

	/** Result of a relay request; ignored when the host that asked has gone in the meantime. */
	relayed(id: string, tunnel: string, answer: RelayAnswer): void {
		const host = this.hosts(id).find(({ state }) => state.relays.includes(tunnel));
		if (!host) return;
		const { socket, state } = host;
		this.save(socket, { ...state, relays: state.relays.filter((other) => other !== tunnel) });
		socket.send(JSON.stringify({ relay: { id: tunnel, ...answer } }));
	}

	find(id: string, caller: string): PartyHost | null {
		const state = this.holder(id)?.state;
		if (!state?.entry) return null;
		const { host, port, lan, direct } = state.entry;
		return caller === state.source
			? { host, address: lan, port, direct: true, version: state.version }
			: { host, address: state.source, port, direct, version: state.version };
	}

	/** Passes a guest's only message on to the host. */
	private offer(socket: WebSocket, id: string, value: Record<string, unknown>): void {
		const state = this.guests(id).find((guest) => guest.socket === socket)?.state;
		if (!state) return;
		const offer = parseOffer(value);
		if (!offer || state.guest.tunnel !== null)
			return this.end(socket, CLOSE.invalid, "invalid_message");
		const host = this.holder(id);
		if (!host) return this.end(socket, CLOSE.notFound, "not_found");
		if (host.state.entry!.host === offer.host)
			return this.end(socket, CLOSE.invalid, "invalid_host");
		const tunnel = crypto.randomUUID().slice(0, 8);
		this.save(socket, { ...state, guest: { ...state.guest, tunnel } });
		host.socket.send(JSON.stringify({ tunnel: { id: tunnel, ...offer } }));
	}

	/** Passes a host's answer on to a guest, or starts a relay request. Does not renew the host. */
	private async answer(
		socket: WebSocket,
		id: string,
		value: Record<string, unknown>,
	): Promise<void> {
		const host = this.hosts(id).find((connection) => connection.socket === socket);
		if (!host) return;
		const request = parseHostRequest(value);
		if (!request || !host.state.entry) return this.end(socket, CLOSE.invalid, "invalid_message");
		const { tunnel, data } = request;
		const found = this.guests(id).find(({ state }) => state.guest.tunnel === tunnel);
		if (data !== null) {
			if (!found || found.state.guest.answers >= MAX_ANSWERS) return;
			found.state.guest.answers++;
			this.save(found.socket, found.state);
			found.socket.send(JSON.stringify({ data }));
			return;
		}

		if (found?.state.guest.relayed || host.state.relays.includes(tunnel)) return;
		if (!found) {
			// The guest has gone. Without an answer the host would wait for nothing.
			socket.send(JSON.stringify({ relay: { id: tunnel, error: "unavailable" } }));
			return;
		}
		found.state.guest.relayed = true;
		this.save(found.socket, found.state);
		this.save(socket, { ...host.state, relays: [...host.state.relays, tunnel] });
		try {
			await this.ctx.exports.Relay.start(id, tunnel, host.state.source);
		} catch {
			this.relayed(id, tunnel, { error: "unavailable" });
		}
	}

	/** Keeps what a host says about its party. Does not renew the host. */
	private setStatus(socket: WebSocket, id: string, value: Record<string, unknown>): void {
		const state = this.hosts(id).find((connection) => connection.socket === socket)?.state;
		if (!state) return;
		const status = parseStatus(value);
		if (!status || !state.entry) return this.end(socket, CLOSE.invalid, "invalid_message");
		const now = Date.now();
		if (now - state.statusAt < STATUS_MS) return;
		this.save(socket, { ...state, status, statusAt: now });
		// Other changes do not affect the peaks. `Stats` asks for them when someone looks at the page.
		if (status.players !== (state.status ?? NO_STATUS).players) this.changed(id[0]);
	}

	/** Starts a report to `Stats` unless one is on its way. */
	private changed(shard: string): void {
		const now = Date.now();
		if (now < this.reportUntil) return;
		// Twice the time, in case that the report never comes.
		this.reportUntil = now + 2 * REPORT_MS;
		this.ctx.waitUntil(this.startReport(shard));
	}

	private async startReport(shard: string): Promise<void> {
		try {
			await this.ctx.exports.Reporter.start(shard);
		} catch {
			// Statistics must not harm a party.
		}
	}

	private hosts(id: string): Connection<HostState>[] {
		return this.live(partyTag(id)) as Connection<HostState>[];
	}

	private guests(id: string): Connection<GuestState>[] {
		return this.live(guestTag(id)) as Connection<GuestState>[];
	}

	/** The connection that has the live entry of a party. */
	private holder(id: string): Connection<HostState> | undefined {
		return this.hosts(id).find(({ state }) => state.entry);
	}

	protected override end(socket: WebSocket, code: number, reason: string): void {
		const state = socket.deserializeAttachment() as PartyState | null;
		super.end(socket, code, reason);
		// A replaced host is still the same party with the same players.
		if (state?.entry && code !== CLOSE.replaced) this.changed(state.id[0]);
	}

	protected override expires(socket: WebSocket, state: PartyState): number {
		return state.guest?.tunnel ? state.seen + GUEST_MS : super.expires(socket, state);
	}
}
