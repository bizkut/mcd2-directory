import { DurableObject } from "cloudflare:workers";
import { isPrivateIPv4 } from "./address.ts";
import { json } from "./http.ts";
import type { CheckTarget } from "./prober.ts";

export const FIRST_MESSAGE_MS = 10_000;
const STALE_MS = 120_000;
// The contract says 30 s; one second of slack absorbs network jitter between two messages.
export const REPEAT_MS = 29_000;
const MAX_MESSAGE_BYTES = 1024;
const MAX_SOCKETS_PER_SOURCE = 8;
const MAX_SOCKETS = 1024;

export const CLOSE = {
	replaced: 4000,
	otherOwner: 4009,
	invalid: 4400,
	notFound: 4404,
	timeout: 4408,
} as const;

const encoder = new TextEncoder();

/** Lives in the socket's attachment; `entry` is null until the first message. */
export type State = {
	source: string;
	version: number;
	seen: number;
	entry: { port: number; direct: boolean; check: string } | null;
};
export type Connection<S extends State> = { socket: WebSocket; state: S };

/** The JSON object in a text message of permitted size, otherwise null. */
export function parseObject(message: string | ArrayBuffer): Record<string, unknown> | null {
	if (
		typeof message !== "string" ||
		message.length > MAX_MESSAGE_BYTES ||
		encoder.encode(message).length > MAX_MESSAGE_BYTES
	)
		return null;
	try {
		const value: unknown = JSON.parse(message);
		return typeof value === "object" ? (value as Record<string, unknown> | null) : null;
	} catch {
		return null;
	}
}

export function isInteger(value: unknown, min: number, max: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

export function isHost(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9_-]{1,79}$/.test(value);
}

export function isPort(value: unknown): value is number {
	return isInteger(value, 1024, 65535);
}

export function isLan(value: unknown): value is string {
	return typeof value === "string" && isPrivateIPv4(value);
}

export function isKey(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** Only this hash of an owner secret is kept. */
export function hashOwner(owner: string): Promise<ArrayBuffer> {
	return crypto.subtle.digest("SHA-256", encoder.encode(owner));
}

/** What Tracker and Lobby share: hibernating sockets with their state. Nothing goes to storage. */
export abstract class Sockets<S extends State> extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
	}

	/** The runtime leaves it to the object to answer a hibernatable socket's close. */
	webSocketClose(socket: WebSocket): void {
		if (socket.deserializeAttachment()) socket.close();
	}

	/** Result of a TCP check; ignored when the entry has changed or gone in the meantime. */
	checked(check: string, direct: boolean, tag?: string): void {
		const connection = this.live(tag).find(({ state }) => state.entry?.check === check);
		if (!connection) return;
		const { socket, state } = connection;
		state.entry!.direct = direct;
		this.save(socket, state);
		socket.send(JSON.stringify({ address: state.source, direct }));
	}

	/** Closes every socket that is stale or never sent its first message. */
	sweep(): void {
		this.live();
	}

	/**
	 * Accepts a socket within the limits; one that it is about to replace does not count. The limit
	 * per source is for sockets of one kind, if the object has several.
	 */
	protected accept(
		state: S,
		tags: string[] = [],
		replaces: (old: S) => boolean = () => false,
		sameKind: (old: S) => boolean = () => true,
	): Response {
		const connections = this.live();
		const replaceable = connections.find((connection) => replaces(connection.state));
		const fromSource = connections.filter(
			(connection) =>
				connection.state.source === state.source &&
				connection !== replaceable &&
				sameKind(connection.state),
		);
		if (fromSource.length >= MAX_SOCKETS_PER_SOURCE)
			return json({ error: "source_host_limit" }, 429);
		if (this.ctx.getWebSockets().length - (replaceable ? 1 : 0) >= MAX_SOCKETS)
			return json({ error: "tracker_full" }, 503);

		const { 0: client, 1: server } = new WebSocketPair();
		this.ctx.acceptWebSocket(server, tags);
		this.save(server, state);
		return new Response(null, { status: 101, webSocket: client });
	}

	/** Starts the TCP check of a saved entry; its result arrives in `checked`. */
	protected async startCheck(
		target: CheckTarget,
		check: string,
		address: string,
		port: number,
	): Promise<void> {
		try {
			await this.ctx.exports.Prober.start(target, check, address, port);
		} catch {
			this.checked(check, false, target.tag);
		}
	}

	/** Open sockets, all or those with a tag; expired ones are closed instead of returned. */
	protected live(tag?: string): Connection<S>[] {
		const now = Date.now();
		const result: Connection<S>[] = [];
		for (const socket of this.ctx.getWebSockets(tag)) {
			const state = socket.deserializeAttachment() as S | null;
			if (!state || socket.readyState !== WebSocket.OPEN) continue;
			if (now >= this.expires(socket, state)) this.end(socket, CLOSE.timeout, "timeout");
			else result.push({ socket, state });
		}
		return result;
	}

	protected expires(socket: WebSocket, state: S): number {
		if (!state.entry) return state.seen + FIRST_MESSAGE_MS;
		const ping = this.ctx.getWebSocketAutoResponseTimestamp(socket)?.getTime() ?? 0;
		return Math.max(state.seen, ping) + STALE_MS;
	}

	// An attachment may have 16 KiB. The fields are bounded, so a state stays below 1 KiB.
	protected save(socket: WebSocket, state: S): void {
		socket.serializeAttachment(state);
	}

	// The runtime may list a socket until the peer answers the close; without a state it is ignored.
	protected end(socket: WebSocket, code: number, reason: string): void {
		socket.serializeAttachment(null);
		socket.close(code, reason);
	}
}
