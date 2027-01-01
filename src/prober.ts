import { connect } from "cloudflare:sockets";
import { WorkerEntrypoint } from "cloudflare:workers";

const CONNECT_TIMEOUT_MS = 3_000;

// An object, so that tests can replace the function.
export const net = { connect };

async function accepts(address: string, port: number): Promise<boolean> {
	let socket: Socket | undefined;
	try {
		socket = net.connect({ hostname: address, port });
		socket.closed.catch(() => {});
		return await Promise.race([
			socket.opened.then(() => true),
			scheduler.wait(CONNECT_TIMEOUT_MS).then(() => false),
		]);
	} catch {
		return false;
	} finally {
		socket?.close().catch(() => {});
	}
}

/** The object that gets the result, and the tag of the socket there if it has one. */
export type CheckTarget = { object: "Tracker" | "Lobby"; name: string; tag?: string };

/**
 * Runs the TCP check in a stateless Worker. An open TCP socket or a pending call would keep the
 * calling object in memory and billed; `start` returns at once and the result arrives as a new call.
 */
export class Prober extends WorkerEntrypoint<Env> {
	start(target: CheckTarget, check: string, address: string, port: number): void {
		this.ctx.waitUntil(this.report(target, check, address, port));
	}

	private async report(
		{ object, name, tag }: CheckTarget,
		check: string,
		address: string,
		port: number,
	): Promise<void> {
		const direct = await accepts(address, port);
		await this.ctx.exports[object].getByName(name).checked(check, direct, tag);
	}
}
