import { WorkerEntrypoint } from "cloudflare:workers";
import { networkOf } from "./address.ts";

const TIMEOUT_MS = 5_000;
const CREDENTIALS_TTL_SECONDS = 21_600;

export type RelayAnswer =
	| { username: string; credential: string }
	| { error: "unavailable" | "limit" };

const UNAVAILABLE: RelayAnswer = { error: "unavailable" };

// An object, so that tests can replace the function.
export const turn = { fetch: (url: string, init: RequestInit) => fetch(url, init) };

async function requestCredentials(
	keyId: string,
	token: string,
	signal: AbortSignal,
): Promise<RelayAnswer> {
	const response = await turn.fetch(
		`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ ttl: CREDENTIALS_TTL_SECONDS }),
			redirect: "manual",
			signal,
		},
	);
	if (!response.ok) {
		await response.body?.cancel();
		return UNAVAILABLE;
	}
	const { iceServers } = await response.json<{
		iceServers: { username?: unknown; credential?: unknown }[];
	}>();
	// The first server is STUN only and has no credentials.
	for (const { username, credential } of iceServers)
		if (typeof username === "string" && typeof credential === "string")
			return { username, credential };
	return UNAVAILABLE;
}

/**
 * Gets TURN credentials in a stateless Worker, so that the Tracker object can hibernate meanwhile;
 * `start` returns at once and the answer arrives as a new call. Errors are not logged: they could
 * contain the key.
 */
export class Relay extends WorkerEntrypoint<Env> {
	start(party: string, tunnel: string, source: string): void {
		this.ctx.waitUntil(this.report(party, tunnel, source));
	}

	private async report(party: string, tunnel: string, source: string): Promise<void> {
		const answer = await this.grant(source).catch(() => UNAVAILABLE);
		await this.ctx.exports.Tracker.getByName(party[0]).relayed(party, tunnel, answer);
	}

	private async grant(source: string): Promise<RelayAnswer> {
		const { TURN_KEY_ID: keyId, TURN_KEY_API_TOKEN: token } = this.env;
		if (!keyId || !token) return UNAVAILABLE;
		const budget = this.ctx.exports.Budget.getByName("all");
		const grant = await budget.take(networkOf(source));
		if (!grant) return { error: "limit" };

		const abort = new AbortController();
		const answer = await Promise.race([
			requestCredentials(keyId, token, abort.signal).catch(() => UNAVAILABLE),
			scheduler.wait(TIMEOUT_MS).then(() => UNAVAILABLE),
		]);
		if ("error" in answer) {
			abort.abort();
			await budget.giveBack(grant);
		}
		return answer;
	}
}
