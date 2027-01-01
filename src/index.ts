import { isPublicIPv4, networkOf } from "./address.ts";
import { json, readText } from "./http.ts";
import { serveStats } from "./page.ts";
import { FIRST_MESSAGE_MS } from "./sockets.ts";
import { type CallResult, GUEST_MS, parseCall } from "./tracker.ts";

export { Budget } from "./budget.ts";
export { Lobby } from "./lobby.ts";
export { Prober } from "./prober.ts";
export { Relay } from "./relay.ts";
export { Reporter, Stats } from "./stats.ts";
export { Tracker } from "./tracker.ts";

// Oldest payload protocol that still works here. Raise it only when old payloads would misbehave.
const OLDEST_VERSION = 1;

const MAX_CALL_BYTES = 512;

const CALL_ERRORS: Record<Exclude<CallResult, "called">, number> = {
	not_found: 404,
	invalid_request: 400,
	same_network: 409,
	too_soon: 429,
};

// Source address of every request that reaches Cloudflare from another Worker.
const WORKER_SOURCE = "2a06:98c0:3600::103";

// Local client tests only: the address to use for callers on this machine or LAN, and permission for
// plain http. `import.meta.env.DEV` is false in a build, so none of this is in the deployed code.
function devSource(): string | undefined {
	return import.meta.env.DEV ? import.meta.env.VITE_DEV_SOURCE : undefined;
}

function callerAddress(request: Request): string {
	// Cloudflare overwrites this header at the edge. Never use X-Forwarded-For or a message field.
	const address = request.headers.get("CF-Connecting-IP") ?? "";
	return isPublicIPv4(address) ? address : (devSource() ?? address);
}

function isForwarded(request: Request): boolean {
	return (
		request.headers.has("CF-Worker") || request.headers.get("CF-Connecting-IP") === WORKER_SOURCE
	);
}

function isAllowedSource(source: string): boolean {
	return isPublicIPv4(source) || source === devSource();
}

/** Connects the host or a guest of a party, or a console to the lobby when there is no party id. */
async function connectSocket(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	version: number,
	id?: string,
	isGuest = false,
): Promise<Response> {
	if (isForwarded(request)) return json({ error: "forwarded_host_forbidden" }, 403);
	if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
		return json({ error: "websocket_required" }, 426);
	const source = callerAddress(request);
	if (!isAllowedSource(source)) return json({ error: "public_ipv4_required" }, 400);
	if (!(await env.MUTATION_RATE.limit({ key: networkOf(source) })).success)
		return json({ error: "rate_limited" }, 429);

	const object =
		id === undefined
			? ctx.exports.Lobby.getByName(`${version}`)
			: ctx.exports.Tracker.getByName(id[0]);
	const details: Record<string, string> =
		id === undefined
			? { "X-Country": (request.cf?.country as string | undefined) ?? "" }
			: { "X-Party": id, ...(isGuest && { "X-Guest": "1" }) };
	// A fixed URL and headers: traces record URLs, so the id and the address stay out of them.
	const response = await object.fetch("https://tracker/", {
		headers: { Upgrade: "websocket", ...details, "X-Source": source, "X-Version": `${version}` },
	});
	// The wait happens here, where only CPU time is billed, so the object can hibernate meanwhile.
	// If this Worker is stopped early, the silent socket is closed by the next sweep instead.
	if (response.status === 101)
		for (const ms of isGuest ? [FIRST_MESSAGE_MS, GUEST_MS] : [FIRST_MESSAGE_MS])
			ctx.waitUntil(scheduler.wait(ms + 250).then(() => object.sweep()));
	return response;
}

async function findHost(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	id: string,
): Promise<Response> {
	const caller = callerAddress(request);
	if (!(await env.LOOKUP_RATE.limit({ key: networkOf(caller) })).success)
		return json({ error: "rate_limited" }, 429);
	const host = await ctx.exports.Tracker.getByName(id[0]).find(id, caller);
	return host ? json(host) : json({ error: "not_found" }, 404);
}

/** Asks the host of a party to connect to the caller, who cannot connect to the host. */
async function callHost(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	id: string,
): Promise<Response> {
	if (isForwarded(request)) return json({ error: "forwarded_host_forbidden" }, 403);
	const source = callerAddress(request);
	if (!isAllowedSource(source)) return json({ error: "public_ipv4_required" }, 400);
	if (!(await env.LOOKUP_RATE.limit({ key: networkOf(source) })).success)
		return json({ error: "rate_limited" }, 429);
	const body = await readText(request, MAX_CALL_BYTES);
	const call = body === null ? null : parseCall(body);
	if (!call) return json({ error: "invalid_request" }, 400);
	const result = await ctx.exports.Tracker.getByName(id[0]).callHost(
		id,
		call.host,
		source,
		call.port,
	);
	return result === "called"
		? json({ called: true }, 202)
		: json({ error: result }, CALL_ERRORS[result]);
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		if (url.protocol !== "https:" && devSource() === undefined)
			return json({ error: "https_required" }, 400);
		if (url.pathname === "/robots.txt" && request.method === "GET")
			return new Response("User-agent: *\nDisallow: /\n", {
				headers: {
					"Content-Type": "text/plain; charset=utf-8",
					"Cache-Control": "public, max-age=3600",
					"X-Robots-Tag": "noindex, nofollow",
				},
			});
		if (url.pathname === "/" || url.pathname === "/stats.json")
			return serveStats(url, request.method, env, ctx);
		// Keeps crawlers away; anyone can send this header, so it is not authentication.
		const agent = /^mcd2-payload\/(\d{1,5})$/.exec(request.headers.get("User-Agent") ?? "");
		const version = Number(agent?.[1]);
		if (!agent && (url.pathname === "/health" || url.pathname.startsWith("/v1/")))
			return json({ error: "client_agent_required" }, 403);
		if (url.pathname === "/health" && request.method === "GET")
			return json({ ok: true, version: 1, role: "tracker" });
		const route = /^\/v1\/party\/([0-9a-f]{32})(\/host|\/call|\/tunnel)?$/.exec(url.pathname);
		const match = url.pathname === "/v1/match";
		if (!route && !match) return json({ error: "route_not_found" }, 404);
		const action = route?.[2];
		if (request.method !== (action === "/call" ? "POST" : "GET"))
			return json({ error: "method_not_allowed" }, 405);
		if (version < OLDEST_VERSION) return json({ error: "update_required" }, 410);
		if (!route) return connectSocket(request, env, ctx, version);
		const id = route[1];
		if (action === "/host") return connectSocket(request, env, ctx, version, id);
		if (action === "/tunnel") return connectSocket(request, env, ctx, version, id, true);
		if (action === "/call") return callHost(request, env, ctx, id);
		return findHost(request, env, ctx, id);
	},
} satisfies ExportedHandler<Env>;
