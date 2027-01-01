import {
	evictDurableObject,
	reset,
	runDurableObjectAlarm,
	runInDurableObject,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import worker, { Tracker } from "../src/index";
import { net } from "../src/prober";
import { turn } from "../src/relay";
import { areaName } from "../src/areas";
import { Sockets } from "../src/sockets";
import { REPORT_MS, Reporter, Stats, type Summary } from "../src/stats";

const ORIGIN = "https://tracker.example.com";
const PAGES = ["/", "/stats.json"];
const ID = "a".repeat(32);
const SOURCE = "9.9.9.9";
const OWNER = "0123456789abcdef".repeat(4);
const CLAIM = { host: "Host_id-1", port: 7777, lan: "192.168.1.20", owner: OWNER };

const SECRETS = { TURN_KEY_ID: "test-key", TURN_KEY_API_TOKEN: "test-token" };
const STUN_SERVER = { urls: ["stun:stun.cloudflare.com:3478"] };
const TURN_SERVER = {
	urls: ["turn:turn.cloudflare.com:3478?transport=udp"],
	username: "test-user",
	credential: "test-password",
};

/** Each test uses networks of its own, because rate limits are not reset between tests. */
let network = 0;
function newSource(): string {
	network++;
	return `9.${network >> 8}.${network & 255}.9`;
}

// Time as the Worker sees it, and its pending waits: both are moved by the tests.
let clockOffset = 0;
let waits: { ms: number; done: boolean; cancelled?: boolean }[] = [];
const realNow = Date.now.bind(Date);
const realWait = scheduler.wait.bind(scheduler);

type Outcome = "open" | "refused" | "silent" | "throws";
let outcome: Outcome;
let attempts: unknown[][];
let closedSockets: number;
let turnCalls: [string, RequestInit][];

beforeEach(async () => {
	await reset();
	for (const path of PAGES) await caches.default.delete(ORIGIN + path);
	clockOffset = 0;
	waits = [];
	outcome = "open";
	attempts = [];
	closedSockets = 0;
	turnCalls = [];
	Object.assign(env, SECRETS);
	vi.spyOn(turn, "fetch").mockImplementation(async (...args) => {
		turnCalls.push(args);
		return Response.json({ iceServers: [STUN_SERVER, TURN_SERVER] }, { status: 201 });
	});
	vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffset);
	// Polls, because a promise may only be resolved by the Worker or object that waits for it.
	vi.spyOn(scheduler, "wait").mockImplementation(async (ms) => {
		const wait: (typeof waits)[number] = { ms, done: false };
		waits.push(wait);
		while (!wait.done) await realWait(2);
		if (wait.cancelled) throw new Error("cancelled");
	});
	vi.spyOn(net, "connect").mockImplementation((...args) => {
		attempts.push(args);
		if (outcome === "throws") throw new Error("blocked");
		const opened =
			outcome === "open"
				? Promise.resolve({})
				: outcome === "refused"
					? Promise.reject(new Error("refused"))
					: new Promise(() => {});
		return {
			opened,
			closed: outcome === "refused" ? Promise.reject(new Error("refused")) : Promise.resolve(),
			close: async () => void closedSockets++,
		} as unknown as Socket;
	});
});

afterEach(async () => {
	// Let every Worker finish its wait and its sweep; `reset` would abort them with an error.
	const sweeps = vi.spyOn(Sockets.prototype, "sweep");
	// Reports that no test has waited for end here, so that they do not reach the next test.
	for (const wait of waits) wait.cancelled = wait.ms === REPORT_MS && !wait.done;
	const pending = waits.filter((wait) => wait.ms > 5_000 && !wait.done && !wait.cancelled).length;
	for (const wait of waits) wait.done = true;
	await vi.waitFor(() => expect(sweeps).toHaveBeenCalledTimes(pending), { interval: 2 });
	await realWait(5);
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

function request(path: string, source: string | null, headers: Record<string, string> = {}) {
	const all = new Headers({ "User-Agent": "mcd2-payload/1", ...headers });
	if (source !== null) all.set("CF-Connecting-IP", source);
	return new Request(ORIGIN + path, { headers: all });
}

function requestHost(id = ID, source: string | null = SOURCE, headers = {}) {
	return exports.default.fetch(
		request(`/v1/party/${id}/host`, source, { Upgrade: "websocket", ...headers }),
	);
}

async function lookup(id = ID, source = "8.8.8.8") {
	const response = await exports.default.fetch(request(`/v1/party/${id}`, source));
	return { status: response.status, body: await response.json() };
}
const NOT_FOUND = { status: 404, body: { error: "not_found" } };

class Client {
	private readonly messages: string[] = [];
	private waiting: ((message: string) => void)[] = [];
	readonly closed: Promise<number>;
	constructor(readonly socket: WebSocket) {
		socket.addEventListener("message", ({ data }) => {
			const next = this.waiting.shift();
			if (next) next(data as string);
			else this.messages.push(data as string);
		});
		this.closed = new Promise((resolve) =>
			socket.addEventListener("close", ({ code }) => resolve(code)),
		);
		socket.accept();
	}
	next(): Promise<string> {
		const message = this.messages.shift();
		return message === undefined
			? new Promise((resolve) => this.waiting.push(resolve))
			: Promise.resolve(message);
	}
	send(message: unknown): void {
		this.socket.send(typeof message === "string" ? message : JSON.stringify(message));
	}
	async ask(message: unknown): Promise<unknown> {
		this.send(message);
		return JSON.parse(await this.next());
	}
}

async function connectClient(id = ID, source = SOURCE): Promise<Client> {
	const response = await requestHost(id, source);
	expect(response.status).toBe(101);
	return new Client(response.webSocket!);
}

async function host(id = ID, source = SOURCE, claim: object = CLAIM): Promise<Client> {
	const client = await connectClient(id, source);
	expect(await client.ask(claim)).toEqual({ address: source, direct: outcome === "open" });
	return client;
}

/** Calls the Worker with a context in which using any Durable Object fails the test. */
async function fetchWithoutObject(input: Request, bindings = env) {
	const objects = {
		getByName() {
			throw new Error("a Durable Object was used");
		},
	};
	const ctx = { exports: { Tracker: objects, Lobby: objects } } as unknown as ExecutionContext;
	const response = await worker.fetch(input, bindings, ctx);
	const body = response.headers.get("Content-Type")?.includes("json")
		? await response.json()
		: null;
	return { status: response.status, headers: response.headers, body };
}

const tracker = (id = ID) => exports.Tracker.getByName(id[0]);

it("lets a friend find a host until the host's socket closes", async () => {
	const source = newSource();
	expect(await lookup()).toEqual(NOT_FOUND);
	const client = await host(ID, source);
	expect(await lookup()).toEqual({
		status: 200,
		body: { host: CLAIM.host, address: source, port: CLAIM.port, direct: true, version: 1 },
	});
	expect(await lookup("b".repeat(32))).toEqual(NOT_FOUND);
	expect(await lookup(`a${"b".repeat(31)}`)).toEqual(NOT_FOUND);
	client.socket.close(1000, "done");
	await client.closed;
	expect(await lookup()).toEqual(NOT_FOUND);
});

it("gives the LAN address to a caller behind the same public address", async () => {
	outcome = "refused";
	const source = newSource();
	await host(ID, source);
	expect((await lookup(ID, source)).body).toEqual({
		host: CLAIM.host,
		address: CLAIM.lan,
		port: CLAIM.port,
		direct: true,
		version: 1,
	});
	expect((await lookup(ID, "2001:4860::1")).body).toMatchObject({ address: source, direct: false });
});

it("does not show a host before its first message", async () => {
	const client = await connectClient(ID, newSource());
	expect(await lookup()).toEqual(NOT_FOUND);
	await client.ask(CLAIM);
	expect((await lookup()).status).toBe(200);
});

it("refuses another owner and keeps the entry", async () => {
	const source = newSource();
	await host(ID, source);
	const thief = await connectClient(ID, newSource());
	thief.send({ ...CLAIM, host: "thief", owner: "f".repeat(64) });
	expect(await thief.closed).toBe(4009);
	expect((await lookup()).body).toMatchObject({ host: CLAIM.host, address: source });
});

it("replaces the old socket of the same owner, also from a new address", async () => {
	const old = await host(ID, newSource());
	const source = newSource();
	await host(ID, source, { ...CLAIM, host: "new", port: 8888 });
	expect(await old.closed).toBe(4000);
	expect((await lookup()).body).toEqual({
		host: "new",
		address: source,
		port: 8888,
		direct: true,
		version: 1,
	});
});

it("gives a party to exactly one of two hosts that claim it at the same time", async () => {
	const first = await connectClient(ID, newSource());
	const second = await connectClient(ID, newSource());
	first.send(CLAIM);
	second.send({ ...CLAIM, owner: "f".repeat(64) });
	const results = await Promise.all(
		[first, second].map((client) => Promise.race([client.next(), client.closed])),
	);
	expect(results.filter((result) => result === 4009)).toHaveLength(1);
	expect(results.filter((result) => typeof result === "string")).toHaveLength(1);
});

it("accepts a repeated message after 30 s and applies the new port and LAN address", async () => {
	const source = newSource();
	const client = await host(ID, source);
	clockOffset += 30_000;
	outcome = "refused";
	expect(await client.ask({ ...CLAIM, port: 9999, lan: "10.0.0.5" })).toEqual({
		address: source,
		direct: false,
	});
	expect(attempts.map(([address]) => address)).toEqual([
		{ hostname: source, port: 7777 },
		{ hostname: source, port: 9999 },
	]);
	expect((await lookup()).body).toMatchObject({ address: source, port: 9999, direct: false });
	expect((await lookup(ID, source)).body).toMatchObject({ address: "10.0.0.5" });
});

it("closes a host that repeats its message too soon", async () => {
	const client = await host(ID, newSource());
	clockOffset += 28_000;
	client.send(CLAIM);
	expect(await client.closed).toBe(4400);
	expect(attempts).toHaveLength(1);
	expect(await lookup()).toEqual(NOT_FOUND);
});

it("does not let an open socket change its host id or owner", async () => {
	const first = await host(ID, newSource());
	clockOffset += 30_000;
	first.send({ ...CLAIM, host: "other" });
	expect(await first.closed).toBe(4400);
	const second = await host(ID, newSource());
	clockOffset += 30_000;
	second.send({ ...CLAIM, owner: "f".repeat(64) });
	expect(await second.closed).toBe(4009);
});

const invalid: Record<string, string | object> = {
	"no JSON": "{",
	null: "null",
	"an array": "[1,2,3,4]",
	"a string": '"host"',
	"an extra field": { ...CLAIM, address: "8.8.8.8" },
	"an empty host": { ...CLAIM, host: "" },
	"a long host": { ...CLAIM, host: "h".repeat(80) },
	"a host with other characters": { ...CLAIM, host: "a.b" },
	"a numeric host": { ...CLAIM, host: 5 },
	"a low port": { ...CLAIM, port: 1023 },
	"a high port": { ...CLAIM, port: 65536 },
	"a fractional port": { ...CLAIM, port: 7777.5 },
	"a port in quotes": { ...CLAIM, port: "7777" },
	"a public LAN address": { ...CLAIM, lan: "8.8.8.8" },
	"a loopback LAN address": { ...CLAIM, lan: "127.0.0.1" },
	"a LAN address out of range": { ...CLAIM, lan: "172.32.0.1" },
	"a malformed LAN address": { ...CLAIM, lan: "192.168.01.5" },
	"a negative LAN octet": { ...CLAIM, lan: "192.168.-1.5" },
	"an IPv6 LAN address": { ...CLAIM, lan: "fd00::1" },
	"a short owner": { ...CLAIM, owner: "a".repeat(63) },
	"an upper-case owner": { ...CLAIM, owner: "A".repeat(64) },
	"an oversized message": JSON.stringify(CLAIM) + " ".repeat(1024),
	"more than 1024 bytes in fewer characters": `{"host":"${"é".repeat(500)}",${JSON.stringify(CLAIM).slice(1)}`,
	...Object.fromEntries(
		Object.keys(CLAIM).map((key) => [`no ${key}`, { ...CLAIM, [key]: undefined }]),
	),
};
it.each(Object.entries(invalid))("closes a host that sends %s", async (_, message) => {
	const client = await connectClient(ID, newSource());
	client.send(message);
	expect(await client.closed).toBe(4400);
	expect(await lookup()).toEqual(NOT_FOUND);
	expect(attempts).toHaveLength(0);
});

it("closes a host that sends a binary message", async () => {
	const client = await connectClient(ID, newSource());
	client.socket.send(new TextEncoder().encode(JSON.stringify(CLAIM)));
	expect(await client.closed).toBe(4400);
});

it("accepts a message of exactly 1024 bytes and the limits of every field", async () => {
	const source = newSource();
	const client = await connectClient(ID, source);
	const text = JSON.stringify({ ...CLAIM, host: "h".repeat(79), port: 65535, lan: "172.31.0.1" });
	expect(await client.ask(text.padEnd(1024))).toEqual({ address: source, direct: true });
});

it("closes a socket that is silent for 10 s, triggered by the Worker and not by the object", async () => {
	const response = await requestHost(ID, newSource());
	const client = new Client(response.webSocket!);
	expect(waits).toHaveLength(1);
	expect(waits[0].ms).toBeGreaterThanOrEqual(10_000);
	clockOffset += waits[0].ms;
	waits[0].done = true;
	expect(await client.closed).toBe(4408);
});

it("refuses a first message that comes after 10 s", async () => {
	const client = await connectClient(ID, newSource());
	clockOffset += 10_000;
	client.send(CLAIM);
	expect(await client.closed).toBe(4408);
	expect(attempts).toHaveLength(0);
});

it("drops an entry after 120 s without a ping or message", async () => {
	const client = await host(ID, newSource());
	clockOffset += 119_000;
	expect((await lookup()).status).toBe(200);
	clockOffset += 1_000;
	expect(await lookup()).toEqual(NOT_FOUND);
	expect(await client.closed).toBe(4408);
});

it("keeps an entry alive with pings that the runtime answers", async () => {
	const client = await host(ID, newSource());
	// Pretend that the first message was long ago; only the ping is recent.
	await runInDurableObject(tracker(), (_, state) => {
		for (const socket of state.getWebSockets())
			socket.serializeAttachment({ ...socket.deserializeAttachment(), seen: 0 });
	});
	client.send("ping");
	expect(await client.next()).toBe("pong");
	expect((await lookup()).status).toBe(200);
	clockOffset += 121_000;
	expect(await lookup()).toEqual(NOT_FOUND);
});

it("lets another owner take over a stale entry", async () => {
	const old = await host(ID, newSource());
	clockOffset += 120_000;
	await host(ID, newSource(), { ...CLAIM, host: "new", owner: "f".repeat(64) });
	expect(await old.closed).toBe(4408);
	expect((await lookup()).body).toMatchObject({ host: "new" });
});

it("keeps entry, owner and pong across hibernation, and stores nothing", async () => {
	const source = newSource();
	const client = await host(ID, source);
	const before = (await lookup()).body;
	await evictDurableObject(tracker());
	client.send("ping");
	expect(await client.next()).toBe("pong");
	expect((await lookup()).body).toEqual(before);
	await evictDurableObject(tracker());
	const thief = await connectClient(ID, newSource());
	thief.send({ ...CLAIM, owner: "f".repeat(64) });
	expect(await thief.closed).toBe(4009);
	clockOffset += 30_000;
	expect(await client.ask(CLAIM)).toEqual({ address: source, direct: true });
	const stored = await runInDurableObject(tracker(), async (_, state) => ({
		attachments: state.getWebSockets().map((socket) => socket.deserializeAttachment()),
		keys: (await state.storage.list()).size,
		alarm: await state.storage.getAlarm(),
	}));
	expect(stored).toMatchObject({ keys: 0, alarm: null });
	expect(JSON.stringify(stored.attachments)).not.toContain(OWNER);
});

it("lets the object hibernate while a TCP check is running", async () => {
	outcome = "silent";
	const source = newSource();
	const client = await connectClient(ID, source);
	client.send(CLAIM);
	await vi.waitFor(() => expect(waits.some(({ ms }) => ms === 3_000)).toBe(true));
	expect((await lookup()).body).toMatchObject({ direct: false });
	await evictDurableObject(tracker());
	waits.find(({ ms }) => ms === 3_000)!.done = true;
	expect(JSON.parse(await client.next())).toEqual({ address: source, direct: false });
});

it.each(["open", "refused", "throws"] as const)(
	"checks only the observed address and named port: %s",
	async (result) => {
		outcome = result;
		const source = newSource();
		await host(ID, source);
		expect(attempts).toEqual([[{ hostname: source, port: CLAIM.port }]]);
		expect(closedSockets).toBe(result === "throws" ? 0 : 1);
		expect((await lookup()).body).toMatchObject({ direct: result === "open" });
	},
);

it("ignores the result of a check whose host has been replaced", async () => {
	outcome = "silent";
	const first = await connectClient(ID, newSource());
	first.send(CLAIM);
	await vi.waitFor(() => expect(waits.some(({ ms }) => ms === 3_000)).toBe(true));
	outcome = "open";
	await host(ID, newSource());
	waits.find(({ ms }) => ms === 3_000)!.done = true;
	expect(await first.closed).toBe(4000);
	expect((await lookup()).body).toMatchObject({ direct: true });
});

it.each([
	null,
	"2001:4860::1",
	"10.0.0.1",
	"100.64.0.1",
	"127.0.0.1",
	"169.254.1.1",
	"172.16.0.1",
	"192.168.1.1",
	"203.0.113.5",
	"224.0.0.1",
	"1.2.3",
	"1.2.3.256",
])("refuses a host whose source is %s", async (source) => {
	const call = request(`/v1/party/${ID}/host`, source, { Upgrade: "websocket" });
	expect(await fetchWithoutObject(call)).toMatchObject({
		status: 400,
		body: { error: "public_ipv4_required" },
	});
});

it("refuses hosts that come through another Worker, and requests without upgrade", async () => {
	const path = `/v1/party/${ID}/host`;
	const upgrade = { Upgrade: "websocket" };
	for (const call of [
		request(path, newSource(), { ...upgrade, "CF-Worker": "example.com" }),
		request(path, "2a06:98c0:3600::103", upgrade),
	])
		expect(await fetchWithoutObject(call)).toMatchObject({
			status: 403,
			body: { error: "forwarded_host_forbidden" },
		});
	expect(await fetchWithoutObject(request(path, newSource()))).toMatchObject({
		status: 426,
		body: { error: "websocket_required" },
	});
});

it("allows 8 hosts per source address and object, and still lets one of them reconnect", async () => {
	const source = newSource();
	const id = (n: number) => `a${String(n).padStart(31, "0")}`;
	const clients = [];
	for (let n = 0; n < 8; n++) clients.push(await host(id(n), source));
	const ninth = await requestHost(id(8), source);
	expect(ninth.status).toBe(429);
	expect(await ninth.json()).toEqual({ error: "source_host_limit" });
	await host(id(8), newSource());
	await host(`b${"0".repeat(31)}`, source);
	await host(id(3), source);
	expect(await clients[3].closed).toBe(4000);
	clients[5].socket.close();
	await clients[5].closed;
	await host(id(9), source);
});

it("limits the sockets per object, except for a host that reconnects", async () => {
	await host(ID, newSource());
	await runInDurableObject(tracker(), (_, state) => {
		for (let n = state.getWebSockets().length; n < 1024; n++) {
			const { 0: client, 1: server } = new WebSocketPair();
			state.acceptWebSocket(server);
			client.accept();
			server.serializeAttachment({ id: "x", source: `x${n}`, seen: Date.now(), entry: null });
		}
	});
	const full = await requestHost("a".padEnd(32, "0"), newSource());
	expect(full.status).toBe(503);
	expect(await full.json()).toEqual({ error: "tracker_full" });
	await host(ID, newSource());
});

it("limits lookups and hosts per network before any object is called", async () => {
	const limits = { lookup: 0, host: 0 };
	const limited = {
		...env,
		LOOKUP_RATE: { limit: async () => ({ success: ++limits.lookup > 1 }) },
		MUTATION_RATE: { limit: async () => ({ success: ++limits.host > 1 }) },
	} as Env;
	for (const call of [
		request(`/v1/party/${ID}`, "8.8.8.8"),
		request(`/v1/party/${ID}/host`, newSource(), { Upgrade: "websocket" }),
	])
		expect(await fetchWithoutObject(call, limited)).toMatchObject({
			status: 429,
			body: { error: "rate_limited" },
		});
	expect(limits).toEqual({ lookup: 1, host: 1 });
});

it("counts 30 requests per minute for a whole network, separately for hosts and lookups", async () => {
	for (let n = 0; n < 30; n++) {
		await env.LOOKUP_RATE.limit({ key: "77.1.2.0/24" });
		await env.LOOKUP_RATE.limit({ key: "2001:4860:1:200::/56" });
		await env.MUTATION_RATE.limit({ key: "77.1.3.0/24" });
	}
	expect((await lookup(ID, "77.1.2.200")).status).toBe(429);
	expect((await lookup(ID, "2001:4860:1:2ff::5")).status).toBe(429);
	expect((await lookup(ID, "2001:4860:1:300::5")).status).toBe(404);
	expect((await lookup(ID, "77.1.3.1")).status).toBe(404);
	expect((await requestHost(ID, "77.1.3.1")).status).toBe(429);
	await host(ID, "77.1.2.1");
});

it("answers unknown routes, methods, plain http and missing clients with an error", async () => {
	for (const path of [
		"/index.html",
		"/v1/party/",
		`/v1/party/${"a".repeat(31)}`,
		`/v1/party/${"A".repeat(32)}`,
		`/v1/party/${ID}/`,
		`/v1/party/${ID}/other`,
		"/v1/directory/global/0",
	]) {
		const response = await fetchWithoutObject(request(path, SOURCE));
		expect(response).toMatchObject({ status: 404, body: { error: "route_not_found" } });
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(response.headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
	}
	const party = request(`/v1/party/${ID}`, SOURCE);
	expect(await fetchWithoutObject(new Request(party, { method: "POST" }))).toMatchObject({
		status: 405,
		body: { error: "method_not_allowed" },
	});
	const http = new Request(party.url.replace("https:", "http:"), party);
	expect(await fetchWithoutObject(http)).toMatchObject({
		status: 400,
		body: { error: "https_required" },
	});
	for (const agent of [
		"curl/8",
		`mcd2-payload/${"1".repeat(128)}`,
		"mcd2-payload/",
		"mcd2-payload/1 x",
	])
		expect(
			await fetchWithoutObject(request(`/v1/party/${ID}`, SOURCE, { "User-Agent": agent })),
		).toMatchObject({ status: 403, body: { error: "client_agent_required" } });
});

it("refuses outdated payloads and passes on the version of the host", async () => {
	const old = request(`/v1/party/${ID}`, SOURCE, { "User-Agent": "mcd2-payload/0" });
	expect(await fetchWithoutObject(old)).toMatchObject({
		status: 410,
		body: { error: "update_required" },
	});
	const response = await requestHost(ID, SOURCE, { "User-Agent": "mcd2-payload/7" });
	await new Client(response.webSocket!).ask(CLAIM);
	expect((await lookup()).body).toMatchObject({ version: 7 });
});

it("serves /health and /robots.txt", async () => {
	const health = await exports.default.fetch(request("/health", SOURCE));
	expect(await health.json()).toEqual({ ok: true, version: 1, role: "tracker" });
	const robots = await exports.default.fetch(`${ORIGIN}/robots.txt`);
	expect(await robots.text()).toBe("User-agent: *\nDisallow: /\n");
});

it("accepts http and local callers only with the development variable", async () => {
	vi.stubEnv("VITE_DEV_SOURCE", "127.0.0.1");
	const upgrade = request(`/v1/party/${ID}/host`, "10.0.0.39", { Upgrade: "websocket" });
	const response = await exports.default.fetch(
		new Request(upgrade.url.replace("https:", "http:"), upgrade),
	);
	expect(response.status).toBe(101);
	const client = new Client(response.webSocket!);
	expect(await client.ask(CLAIM)).toEqual({ address: "127.0.0.1", direct: true });
	expect((await lookup(ID, "10.0.0.41")).body).toMatchObject({ address: CLAIM.lan });
	expect((await lookup(ID, "8.8.8.8")).body).toMatchObject({ address: "127.0.0.1" });
});

const KEY = "fedcba9876543210".repeat(4);
const ENTRY = {
	host: "m",
	port: 7777,
	lan: "192.168.1.20",
	key: KEY,
	owner: OWNER,
	state: "searching",
	playing: false,
	players: 1,
	free: 3,
	story: 5,
	level: 50,
	difficulty: 1,
};
const GAME = { ...ENTRY, state: "open" };
const lobby = (version = 1) => exports.Lobby.getByName(`${version}`);

async function requestMatch(source: string, version = 1, country?: string) {
	const call = request("/v1/match", source, {
		Upgrade: "websocket",
		"User-Agent": `mcd2-payload/${version}`,
	});
	return exports.default.fetch(new Request(call, { cf: { country } } as RequestInit));
}

async function connectMatch(source = newSource(), version = 1, country?: string): Promise<Client> {
	const response = await requestMatch(source, version, country);
	expect(response.status).toBe(101);
	return new Client(response.webSocket!);
}

/** Connects a console with an entry and waits for its check; `reach` is the result of the check. */
async function enter(
	entry: object = {},
	{ source = newSource(), version = 1, country = "MY", reach = "open" as Outcome } = {},
): Promise<Client> {
	outcome = reach;
	const client = await connectMatch(source, version, country);
	const answer = await client.ask({ ...ENTRY, ...entry });
	expect(answer).toEqual({ address: source, direct: reach === "open" });
	return client;
}

async function suggestions(client: Client, step = 2): Promise<Record<string, unknown>[]> {
	clockOffset += 3_000;
	const { candidates } = (await client.ask({ find: step })) as {
		candidates: Record<string, unknown>[];
	};
	return candidates;
}

async function hosts(client: Client, step = 2): Promise<unknown[]> {
	return (await suggestions(client, step)).map((candidate) => candidate.host);
}

it("suggests a public game with exactly the promised fields", async () => {
	const source = newSource();
	await enter({ ...GAME, host: "game", playing: true, players: 2, free: 2 }, { source });
	const me = await enter();
	expect(await suggestions(me, 0)).toEqual([
		{
			host: "game",
			address: source,
			port: 7777,
			key: KEY,
			playing: true,
			players: 2,
			story: 5,
			level: 50,
			difficulty: 1,
		},
	]);
	expect(attempts).toHaveLength(2);
	expect(attempts[0]).toEqual([{ hostname: source, port: 7777 }]);
});

it("answers a search without candidates with an empty list, also for the console itself", async () => {
	const me = await enter(GAME);
	expect(await suggestions(me)).toEqual([]);
});

it("applies an update at once, without a check or an answer", async () => {
	const game = await enter({ ...GAME, host: "game" });
	const me = await enter();
	game.send({ ...GAME, host: "game", level: 51, lan: "10.0.0.5", players: 3, free: 1 });
	expect(await hosts(game)).toEqual([]); // The next message is the answer to `find`.
	expect(await suggestions(me)).toMatchObject([{ host: "game", level: 51, players: 3 }]);
	expect(attempts).toHaveLength(2);
});

it("checks an entry again, also with a new port, from 29 s after the last check", async () => {
	const source = newSource();
	const game = await enter({ ...GAME, host: "game" }, { source });
	const me = await enter();
	outcome = "refused";
	const moved = { ...GAME, host: "game", port: 8888 };
	clockOffset += 29_000;
	expect(await game.ask(moved)).toEqual({ address: source, direct: false });
	expect(await hosts(me)).toEqual([]);
	outcome = "open";
	clockOffset += 20_000;
	game.send(moved); // Too early for a check, and it must not delay the next one.
	clockOffset += 9_000;
	expect(await game.ask(moved)).toEqual({ address: source, direct: true });
	expect(await hosts(me)).toEqual(["game"]);
	expect(attempts.map(([address]) => address)).toEqual([
		{ hostname: source, port: 7777 },
		{ hostname: expect.any(String), port: 7777 },
		{ hostname: source, port: 8888 },
		{ hostname: source, port: 8888 },
	]);
});

it("uses a running check for an entry that is updated meanwhile, but not for another port", async () => {
	outcome = "silent";
	const source = newSource();
	const game = await connectMatch(source);
	const pending = () => waits.filter(({ ms }) => ms === 3_000);
	game.send(GAME);
	await vi.waitFor(() => expect(pending()).toHaveLength(1));
	game.send({ ...GAME, level: 51 });
	await evictDurableObject(lobby());
	pending()[0].done = true;
	expect(JSON.parse(await game.next())).toEqual({ address: source, direct: false });
	clockOffset += 30_000;
	game.send({ ...GAME, port: 8888 });
	await vi.waitFor(() => expect(pending()).toHaveLength(2));
	outcome = "open";
	clockOffset += 30_000;
	expect(await game.ask({ ...GAME, port: 9999 })).toEqual({ address: source, direct: true });
	pending()[1].done = true;
	await realWait(20);
	expect(await hosts(game)).toEqual([]); // No second answer, and no crash.
	const me = await enter({ host: "other" });
	expect(await suggestions(me)).toMatchObject([{ host: "m", port: 9999 }]);
});

it("closes a console that changes its port less than 29 s after the last check", async () => {
	const game = await enter({ ...GAME, host: "game" });
	const me = await enter();
	clockOffset += 28_000;
	game.send({ ...GAME, host: "game", port: 8888 });
	expect(await game.closed).toBe(4400);
	expect(attempts).toHaveLength(2);
	expect(await hosts(me)).toEqual([]);
});

it("accepts a search that follows its entry immediately", async () => {
	outcome = "silent";
	const me = await connectMatch();
	me.send(ENTRY);
	expect(await me.ask({ find: 0 })).toEqual({ candidates: [] });
});

it("closes a console that searches too often, with some slack", async () => {
	const me = await enter();
	await me.ask({ find: 0 });
	clockOffset += 2_500;
	await me.ask({ find: 1 });
	clockOffset += 1_500;
	me.send({ find: 2 });
	expect(await me.closed).toBe(4400);
});

it("closes a console that searches before its entry", async () => {
	const me = await connectMatch();
	me.send({ find: 0 });
	expect(await me.closed).toBe(4400);
});

it.each([{ find: 3 }, { find: -1 }, { find: 0.5 }, { find: "0" }, { find: 0, story: 1 }])(
	"closes a console that sends the search %j",
	async (message) => {
		const me = await enter();
		me.send(message);
		expect(await me.closed).toBe(4400);
	},
);

const invalidEntries: Record<string, unknown> = {
	"no object": "[]",
	"an extra field": { ...ENTRY, extra: 1 },
	"a wrong host": { ...ENTRY, host: "a.b" },
	"a low port": { ...ENTRY, port: 1023 },
	"a public LAN address": { ...ENTRY, lan: "8.8.8.8" },
	"an upper-case key": { ...ENTRY, key: "A".repeat(64) },
	"a short owner": { ...ENTRY, owner: "a".repeat(63) },
	"an upper-case owner": { ...ENTRY, owner: "A".repeat(64) },
	"an unknown state": { ...ENTRY, state: "closed" },
	"a numeric playing": { ...ENTRY, playing: 1 },
	"no players": { ...ENTRY, players: 0 },
	"5 players": { ...ENTRY, players: 5 },
	"a negative free": { ...ENTRY, free: -1 },
	"4 free": { ...ENTRY, free: 4 },
	"a negative story": { ...ENTRY, story: -1 },
	"story 16": { ...ENTRY, story: 16 },
	"level 0": { ...ENTRY, level: 0 },
	"level 101": { ...ENTRY, level: 101 },
	"a fractional level": { ...ENTRY, level: 1.5 },
	"a negative difficulty": { ...ENTRY, difficulty: -1 },
	"difficulty 3": { ...ENTRY, difficulty: 3 },
	"more than 1024 bytes": JSON.stringify(ENTRY).padEnd(1025),
	...Object.fromEntries(
		Object.keys(ENTRY).map((key) => [`an entry without ${key}`, { ...ENTRY, [key]: undefined }]),
	),
};
it.each(Object.entries(invalidEntries))("closes a console that sends %s", async (_, message) => {
	const client = await connectMatch();
	client.send(message);
	expect(await client.closed).toBe(4400);
	expect(attempts).toHaveLength(0);
});

it("accepts the limits of every field of an entry", async () => {
	const low = { port: 1024, players: 1, free: 0, story: 0, level: 1, difficulty: 0 };
	const high = { port: 65535, players: 4, free: 3, story: 15, level: 100, difficulty: 2 };
	await enter(low);
	await enter({ ...high, host: "h".repeat(79), lan: "172.31.255.255" });
});

it("only suggests games with room for the whole party", async () => {
	for (const free of [0, 1, 2, 3]) await enter({ ...GAME, host: `free${free}`, free });
	const me = await enter({ players: 2 });
	expect(new Set(await hosts(me))).toEqual(new Set(["free2", "free3"]));
});

it("widens story and level with each step", async () => {
	const games = {
		same: {},
		level20: { level: 70 },
		level21: { level: 29 },
		story1: { story: 4, level: 20 },
		level31: { story: 6, level: 81 },
		story2: { story: 7 },
	};
	for (const [host, entry] of Object.entries(games)) await enter({ ...GAME, host, ...entry });
	const me = await enter();
	expect(await hosts(me, 0)).toEqual(["same", "level20"]);
	expect(await hosts(me, 1)).toEqual(["same", "level20", "level21", "story1"]);
	expect(await hosts(me, 2)).toEqual(["same", "level20", "level21", "story1", "level31", "story2"]);
});

it("suggests a game on Low only to a console on Low, at every step", async () => {
	for (const difficulty of [0, 1, 2]) await enter({ ...GAME, host: `d${difficulty}`, difficulty });
	const normal = await enter({ host: "normal" });
	const low = await enter({ host: "low", difficulty: 0, free: 0 });
	for (const step of [0, 1, 2]) {
		expect(await hosts(normal, step)).toEqual(["d1", "d2"]);
		const forLow = await hosts(low, step);
		expect(forLow[0]).toBe("d0");
		// The one that searches on Normal would host.
		expect(new Set(forLow)).toEqual(new Set(["d0", "d1", "d2", "normal"]));
	}
});

it("puts the best candidates first", async () => {
	// From worst to best; each one wins only by the criterion it is named after.
	const order: [string, object, string][] = [
		["story2", { story: 7, difficulty: 1, level: 50 }, "MY"],
		["story1", { story: 4, difficulty: 2, level: 10 }, "US"],
		["difficulty", { story: 4, difficulty: 1, level: 90 }, "US"],
		["level", { story: 4, difficulty: 1, level: 60 }, "US"],
		["country", { story: 4, difficulty: 1, level: 40 }, "MY"],
		["playing", { story: 15, difficulty: 2, level: 100, playing: true }, "US"],
	];
	for (const [host, entry, country] of order) await enter({ ...GAME, host, ...entry }, { country });
	const me = await enter();
	expect(await hosts(me)).toEqual(order.map(([host]) => host).reverse());
});

it("sends at most 8 candidates, and equal ones in random order", async () => {
	for (let n = 0; n < 9; n++) await enter({ ...GAME, host: `game${n}` });
	await enter({ ...GAME, host: "best", playing: true });
	const me = await enter();
	const random = vi.spyOn(Math, "random");
	let value = 0;
	random.mockImplementation(() => value++ / 100);
	const rising = await hosts(me);
	value = 0;
	random.mockImplementation(() => 1 - value++ / 100);
	const falling = await hosts(me);
	expect(rising).toHaveLength(8);
	expect(falling).toHaveLength(8);
	expect([rising[0], falling[0]]).toEqual(["best", "best"]);
	expect(rising.slice(1)).not.toEqual(falling.slice(1));
});

it("does not suggest a console that cannot be reached, except in the same home", async () => {
	const source = newSource();
	await enter({ ...GAME, host: "closed", lan: "192.168.1.30" }, { source, reach: "refused" });
	const far = await enter({ host: "z" });
	expect(await hosts(far)).toEqual([]);
	const near = await enter({ host: "near" }, { source });
	expect(await suggestions(near)).toMatchObject([{ host: "closed", address: "192.168.1.30" }]);
});

it("gives the LAN address in the same home, also of a console with an open port", async () => {
	const source = newSource();
	await enter({ ...GAME, host: "game", lan: "10.0.0.7" }, { source });
	const near = await enter({ host: "near" }, { source });
	expect(await suggestions(near)).toMatchObject([{ host: "game", address: "10.0.0.7" }]);
});

it.each([
	["both are reachable: the greater host chooses", "open", "open", ["Z"], []],
	["only the smaller host is reachable", "refused", "open", ["Z"], []],
	["only the greater host is reachable", "open", "refused", [], ["a"]],
	["none is reachable", "refused", "refused", [], []],
] as const)(
	"never lets two searching consoles choose each other: %s",
	async (_, greater, smaller, forGreater, forSmaller) => {
		// By character code "a" is greater than "Z"; in a dictionary it is not.
		const a = await enter({ host: "a" }, { reach: greater });
		const z = await enter({ host: "Z" }, { reach: smaller });
		expect(await hosts(a)).toEqual(forGreater);
		expect(await hosts(z)).toEqual(forSmaller);
	},
);

it.each([
	["the one behind in the story hosts", { story: 3 }, { story: 2 }, ["b"], []],
	[
		"the one behind in the story hosts, whatever the host id",
		{ story: 2 },
		{ story: 3 },
		[],
		["a"],
	],
	["not the one on Low", { difficulty: 0 }, { difficulty: 1 }, ["b"], []],
	[
		"not the one on Low, also if it is behind",
		{ difficulty: 2 },
		{ difficulty: 0, story: 2 },
		[],
		["a"],
	],
	["both on Low: the story decides", { difficulty: 0, story: 2 }, { difficulty: 0 }, [], ["a"]],
] as const)("chooses the host of two that search: %s", async (_, first, second, forA, forB) => {
	// "b" gets "a" if nothing else decides. A list names whom a console may join.
	const a = await enter({ host: "a", story: 3, ...first });
	const b = await enter({ host: "b", story: 3, ...second });
	expect([await hosts(a, 1), await hosts(b, 1)]).toEqual([[...forA], [...forB]]);
});

it("lets only one of two searching consoles in the same home choose the other", async () => {
	const source = newSource();
	const a = await enter({ host: "a" }, { source, reach: "refused" });
	const b = await enter({ host: "b" }, { source, reach: "refused" });
	expect(await hosts(a)).toEqual([]);
	expect(await hosts(b)).toEqual(["a"]);
});

it("replaces the old socket of the same host and owner, also with a new key", async () => {
	const old = await enter({ ...GAME, host: "game" });
	const source = newSource();
	await enter({ ...GAME, host: "game", level: 60, key: "f".repeat(64) }, { source });
	expect(await old.closed).toBe(4000);
	const me = await enter();
	expect(await suggestions(me)).toMatchObject([{ host: "game", address: source, level: 60 }]);
});

it("keeps entries of the same host and different owners side by side", async () => {
	const game = { ...GAME, host: "game" };
	const first = await enter(game);
	const copy = { ...game, owner: "f".repeat(64), level: 60 };
	const second = await enter(copy);
	const me = await enter();
	expect(await suggestions(me)).toMatchObject([
		{ host: "game", level: 50 },
		{ host: "game", level: 60 },
	]);
	// Each owner replaces only its own entry.
	await enter({ ...copy, level: 61 });
	expect(await second.closed).toBe(4000);
	await enter({ ...game, level: 51 });
	expect(await first.closed).toBe(4000);
	expect(await suggestions(me)).toMatchObject([
		{ host: "game", level: 51 },
		{ host: "game", level: 61 },
	]);
});

it("never suggests an entry with the host id of the console that asks", async () => {
	await enter({ ...GAME, owner: "f".repeat(64) });
	await enter({ ...GAME, host: "game" });
	const me = await enter();
	expect(await hosts(me)).toEqual(["game"]);
});

it("lets a socket change its key, but not its host or owner", async () => {
	const game = await enter({ ...GAME, host: "game" });
	const me = await enter();
	game.send({ ...GAME, host: "game", key: "f".repeat(64) });
	expect(await hosts(game)).toEqual([]);
	expect(await suggestions(me)).toMatchObject([{ host: "game", key: "f".repeat(64) }]);
	game.send({ ...GAME, host: "other" });
	expect(await game.closed).toBe(4400);
	expect(await hosts(me)).toEqual([]);
	me.send({ ...ENTRY, owner: "f".repeat(64) });
	expect(await me.closed).toBe(4009);
});

it("drops a console after 120 s without a ping or message", async () => {
	const silent = await enter({ ...GAME, host: "silent" });
	const me = await enter();
	clockOffset += 60_000;
	expect(await hosts(me)).toEqual(["silent"]);
	clockOffset += 57_000; // The next search is 120 s after the entry, 60 s after the last search.
	expect(await hosts(me)).toEqual([]);
	expect(await silent.closed).toBe(4408);
});

it("closes a console that sends no entry within 10 s", async () => {
	const client = await connectMatch();
	expect(waits).toHaveLength(1);
	clockOffset += waits[0].ms;
	waits[0].done = true;
	expect(await client.closed).toBe(4408);
});

it("keeps different protocol versions apart", async () => {
	await enter({ ...GAME, host: "game" }, { version: 2 });
	const one = await enter({ host: "one" });
	const two = await enter({ host: "two" }, { version: 2 });
	expect(await hosts(one)).toEqual([]);
	expect(await hosts(two)).toEqual(["game"]);
});

it("does not mix parties and matchmaking", async () => {
	await host(ID, newSource());
	const me = await enter();
	expect(await hosts(me)).toEqual([]);
	expect((await lookup()).body).toMatchObject({ host: CLAIM.host });
});

it("keeps entries, results and the search limit across hibernation, and stores nothing", async () => {
	await enter({ ...GAME, host: "game" });
	const me = await enter();
	expect(await hosts(me)).toEqual(["game"]);
	await evictDurableObject(lobby());
	me.send("ping");
	expect(await me.next()).toBe("pong");
	expect(await hosts(me)).toEqual(["game"]);
	await evictDurableObject(lobby());
	me.send({ find: 0 });
	expect(await me.closed).toBe(4400);
	const stored = await runInDurableObject(lobby(), async (_, state) => ({
		attachments: state.getWebSockets().map((socket) => socket.deserializeAttachment()),
		keys: (await state.storage.list()).size,
		alarm: await state.storage.getAlarm(),
	}));
	expect(stored).toMatchObject({ keys: 0, alarm: null });
	expect(JSON.stringify(stored.attachments)).toContain(KEY);
	expect(JSON.stringify(stored.attachments)).not.toContain(OWNER);
});

it("allows 8 consoles per source address and version", async () => {
	const source = newSource();
	const clients = [];
	for (let n = 0; n < 8; n++) clients.push(await enter({ host: `h${n}` }, { source }));
	const ninth = await requestMatch(source);
	expect(ninth.status).toBe(429);
	expect(await ninth.json()).toEqual({ error: "source_host_limit" });
	await enter({ host: "h8" }, { source, version: 2 });
	clients[3].socket.close();
	await clients[3].closed;
	await enter({ host: "h9" }, { source });
});

it("limits the sockets of the lobby", async () => {
	await enter();
	await runInDurableObject(lobby(), (_, state) => {
		for (let n = state.getWebSockets().length; n < 1024; n++) {
			const { 0: client, 1: server } = new WebSocketPair();
			state.acceptWebSocket(server);
			client.accept();
			server.serializeAttachment({ source: `x${n}`, seen: Date.now(), entry: null });
		}
	});
	const full = await requestMatch(newSource());
	expect(full.status).toBe(503);
	expect(await full.json()).toEqual({ error: "tracker_full" });
});

it("refuses matchmaking requests by the same rules as hosts, before any object is called", async () => {
	const upgrade = { Upgrade: "websocket" };
	const match = (source: string | null, headers: Record<string, string> = upgrade) =>
		request("/v1/match", source, headers);
	const cases: [Request, number, string][] = [
		[match(newSource(), { ...upgrade, "User-Agent": "curl/8" }), 403, "client_agent_required"],
		[match(newSource(), { ...upgrade, "User-Agent": "mcd2-payload/0" }), 410, "update_required"],
		[match(newSource(), { ...upgrade, "CF-Worker": "a.com" }), 403, "forwarded_host_forbidden"],
		[match("2a06:98c0:3600::103"), 403, "forwarded_host_forbidden"],
		[match(newSource(), {}), 426, "websocket_required"],
		[match("2001:4860::1"), 400, "public_ipv4_required"],
		[match("10.0.0.1"), 400, "public_ipv4_required"],
		[new Request(match(newSource()), { method: "POST" }), 405, "method_not_allowed"],
		[request("/v1/match/", newSource(), upgrade), 404, "route_not_found"],
	];
	for (const [call, status, error] of cases)
		expect(await fetchWithoutObject(call)).toMatchObject({ status, body: { error } });
	const limited = { ...env, MUTATION_RATE: { limit: async () => ({ success: false }) } } as Env;
	expect(await fetchWithoutObject(match(newSource()), limited)).toMatchObject({
		status: 429,
		body: { error: "rate_limited" },
	});
});

const CALL = { host: "friend", port: 7000 };

function callRequest(
	source: string | null = newSource(),
	body: unknown = CALL,
	headers: Record<string, string> = {},
	id = ID,
) {
	return new Request(request(`/v1/party/${id}/call`, source, headers), {
		method: "POST",
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
}

async function call(source = newSource(), body: unknown = CALL, id = ID) {
	const response = await exports.default.fetch(callRequest(source, body, {}, id));
	return { status: response.status, body: await response.json() };
}
const CALLED = { status: 202, body: { called: true } };
const INVALID = { status: 400, body: { error: "invalid_request" } };

it("passes a friend's call on to the host, with the address the friend connects from", async () => {
	outcome = "refused";
	const client = await host(ID, newSource());
	const friend = newSource();
	expect(await call(friend)).toEqual(CALLED);
	expect(JSON.parse(await client.next())).toEqual({
		call: { host: "friend", address: friend, port: 7000 },
	});
	expect(attempts).toHaveLength(1); // The friend's port is not checked.
});

it("finds no party to call before the host's first message, after its end, or under another id", async () => {
	expect(await call()).toEqual(NOT_FOUND);
	const client = await connectClient(ID, newSource());
	expect(await call()).toEqual(NOT_FOUND);
	await client.ask(CLAIM);
	expect(await call(newSource(), CALL, `a${"b".repeat(31)}`)).toEqual(NOT_FOUND);
	clockOffset += 120_000;
	expect(await call()).toEqual(NOT_FOUND);
	expect(await client.closed).toBe(4408);
});

it("sends nothing for a call from the same network or with the host's own id", async () => {
	const source = newSource();
	const client = await host(ID, source);
	expect(await call(source)).toEqual({ status: 409, body: { error: "same_network" } });
	expect(await call(newSource(), { ...CALL, host: CLAIM.host })).toEqual(INVALID);
	// Neither counts as a call, and the next message is that of the valid one.
	expect(await call(newSource(), { ...CALL, port: 7001 })).toEqual(CALLED);
	expect(JSON.parse(await client.next())).toMatchObject({ call: { port: 7001 } });
});

it("allows one call per 2 s and party, across hibernation and a reconnect of the host", async () => {
	const tooSoon = { status: 429, body: { error: "too_soon" } };
	await host(ID, newSource());
	const other = `a${"b".repeat(31)}`;
	await host(other, newSource());
	expect(await call()).toEqual(CALLED);
	expect(await call(newSource(), CALL, other)).toEqual(CALLED);
	await evictDurableObject(tracker());
	expect(await call()).toEqual(tooSoon);
	const client = await host(ID, newSource());
	expect(await call()).toEqual(tooSoon);
	clockOffset += 2_000;
	expect(await call()).toEqual(CALLED);
	expect(JSON.parse(await client.next())).toMatchObject({ call: { host: "friend" } });
	const keys = await runInDurableObject(tracker(), (_, state) => state.storage.list());
	expect(keys.size).toBe(0);
});

it("does not let a call keep a host alive or delay its next check", async () => {
	const source = newSource();
	const client = await host(ID, source);
	clockOffset += 29_000;
	expect(await call()).toEqual(CALLED);
	await client.next();
	expect(await client.ask(CLAIM)).toEqual({ address: source, direct: true });
	clockOffset += 119_000;
	expect(await call()).toEqual(CALLED);
	expect((await lookup()).body).toMatchObject({ direct: true });
	clockOffset += 1_000;
	expect(await lookup()).toEqual(NOT_FOUND);
});

it("does not let a call disturb a running check", async () => {
	outcome = "silent";
	const source = newSource();
	const client = await connectClient(ID, source);
	client.send(CLAIM);
	await vi.waitFor(() => expect(waits.some(({ ms }) => ms === 3_000)).toBe(true));
	expect(await call()).toEqual(CALLED);
	expect(JSON.parse(await client.next())).toHaveProperty("call");
	waits.find(({ ms }) => ms === 3_000)!.done = true;
	expect(JSON.parse(await client.next())).toEqual({ address: source, direct: false });
});

it.each([
	["no body", ""],
	["no JSON", "{"],
	["null", "null"],
	["an extra field", { ...CALL, address: "8.8.8.8" }],
	["no host", { port: 7000 }],
	["no port", { host: "friend" }],
	["a wrong host", { ...CALL, host: "a.b" }],
	["a low port", { ...CALL, port: 1023 }],
	["a high port", { ...CALL, port: 65536 }],
	["a port in quotes", { ...CALL, port: "7000" }],
	["more than 512 bytes", JSON.stringify(CALL).padEnd(513)],
])("refuses a call with %s", async (_, body) => {
	expect(await fetchWithoutObject(callRequest(newSource(), body))).toMatchObject(INVALID);
});

it("accepts a call of exactly 512 bytes", async () => {
	await host(ID, newSource());
	expect(await call(newSource(), JSON.stringify(CALL).padEnd(512))).toEqual(CALLED);
});

it("refuses calls by the same rules as hosts, before any object is called", async () => {
	const cases: [Request, number, string][] = [
		[callRequest(newSource(), CALL, { "User-Agent": "curl/8" }), 403, "client_agent_required"],
		[callRequest(newSource(), CALL, { "User-Agent": "mcd2-payload/0" }), 410, "update_required"],
		[callRequest(newSource(), CALL, { "CF-Worker": "a.com" }), 403, "forwarded_host_forbidden"],
		[callRequest("2a06:98c0:3600::103"), 403, "forwarded_host_forbidden"],
		[callRequest("2001:4860::1"), 400, "public_ipv4_required"],
		[callRequest("10.0.0.1"), 400, "public_ipv4_required"],
		[callRequest(null), 400, "public_ipv4_required"],
		[request(`/v1/party/${ID}/call`, newSource()), 405, "method_not_allowed"],
		[
			new Request(callRequest().url.replace("https:", "http:"), callRequest()),
			400,
			"https_required",
		],
	];
	for (const [input, status, error] of cases)
		expect(await fetchWithoutObject(input)).toMatchObject({ status, body: { error } });
	// The limit comes before the body is read.
	const limited = { ...env, LOOKUP_RATE: { limit: async () => ({ success: false }) } } as Env;
	const input = callRequest(newSource(), "{");
	expect(await fetchWithoutObject(input, limited)).toMatchObject({
		status: 429,
		body: { error: "rate_limited" },
	});
	expect(input.bodyUsed).toBe(false);
});

const OFFER = { host: "guest", data: 'v1 203.0.113.9:1 "quoted"' };
const budget = () => exports.Budget.getByName("all");

function requestTunnel(source: string | null = newSource(), id = ID, headers = {}) {
	return exports.default.fetch(
		request(`/v1/party/${id}/tunnel`, source, { Upgrade: "websocket", ...headers }),
	);
}

async function connectGuest(source = newSource(), id = ID): Promise<Client> {
	const response = await requestTunnel(source, id);
	expect(response.status).toBe(101);
	return new Client(response.webSocket!);
}

async function read(client: Client): Promise<any> {
	return JSON.parse(await client.next());
}

/** Connects a guest that sends its message, and returns the id that the host gets. */
async function join(party: Client, offer = OFFER, id = ID): Promise<{ guest: Client; id: string }> {
	const guest = await connectGuest(newSource(), id);
	guest.send(offer);
	const { tunnel } = await read(party);
	expect(tunnel).toEqual({ id: expect.stringMatching(/^[0-9a-f]{8}$/), ...offer });
	return { guest, id: tunnel.id };
}

/** Lets a new guest join and the host ask for a relay. */
async function askRelay(party: Client): Promise<unknown> {
	const { guest, id } = await join(party);
	const { relay } = (await party.ask({ relay: id })) as { relay: { id: string } };
	expect(relay.id).toBe(id);
	guest.socket.close();
	await guest.closed;
	const { id: _, ...answer } = relay;
	return answer;
}
const CREDENTIALS = { username: "test-user", credential: "test-password" };
const UNAVAILABLE = { error: "unavailable" };
const LIMIT = { error: "limit" };

function stored() {
	return runInDurableObject(budget(), (_, state) => {
		const rows = (query: string) => state.storage.sql.exec(query).toArray();
		return {
			months: rows("SELECT * FROM months"),
			days: rows("SELECT day, length(salt) AS salt FROM days"),
			networks: rows("SELECT day, hex(hash) AS hash, grants FROM networks"),
		};
	});
}

it("passes messages between a guest and the host, and gives the host a relay", async () => {
	const client = await host(ID, newSource());
	const { guest, id } = await join(client);
	for (const data of ["one", "two"]) {
		client.send({ tunnel: { id, data } });
		expect(await read(guest)).toEqual({ data });
	}
	expect(await client.ask({ relay: id })).toEqual({ relay: { id, ...CREDENTIALS } });
	client.send({ tunnel: { id, data: "three" } });
	expect(await read(guest)).toEqual({ data: "three" });
	expect(turnCalls).toHaveLength(1);
	const [url, init] = turnCalls[0];
	expect(url).toBe(
		"https://rtc.live.cloudflare.com/v1/turn/keys/test-key/credentials/generate-ice-servers",
	);
	expect(init).toMatchObject({
		method: "POST",
		headers: { Authorization: "Bearer test-token" },
		body: '{"ttl":21600}',
	});
	expect(attempts).toHaveLength(1);
});

it("keeps two guests apart, across hibernation", async () => {
	const client = await host(ID, newSource());
	const one = await join(client, { ...OFFER, host: "one" });
	const two = await join(client, { ...OFFER, host: "two" });
	expect(one.id).not.toBe(two.id);
	await evictDurableObject(tracker());
	client.send({ tunnel: { id: two.id, data: "for two" } });
	client.send({ tunnel: { id: one.id, data: "for one" } });
	expect(await read(one.guest)).toEqual({ data: "for one" });
	expect(await read(two.guest)).toEqual({ data: "for two" });
	expect(await client.ask({ relay: two.id })).toMatchObject({ relay: { id: two.id } });
	expect(await client.ask({ relay: one.id })).toMatchObject({ relay: { id: one.id } });
});

it("ignores answers to unknown ids, to guests of other parties and to guests that have gone", async () => {
	const other = `a${"b".repeat(31)}`;
	const client = await host(ID, newSource());
	const stranger = await host(other, newSource());
	const { guest, id } = await join(client);
	const gone = await join(client);
	gone.guest.socket.close();
	await gone.guest.closed;
	stranger.send({ tunnel: { id, data: "wrong party" } });
	expect(await stranger.ask({ relay: id })).toEqual({ relay: { id, ...UNAVAILABLE } });
	client.send({ tunnel: { id: "00000000", data: "unknown" } });
	client.send({ tunnel: { id: gone.id, data: "gone" } });
	expect(await client.ask({ relay: gone.id })).toEqual({ relay: { id: gone.id, ...UNAVAILABLE } });
	client.send({ tunnel: { id, data: "right" } });
	expect(await read(guest)).toEqual({ data: "right" });
	expect(turnCalls).toHaveLength(0);
});

it("passes on at most 4 answers, and one relay request, for each id", async () => {
	const client = await host(ID, newSource());
	const { guest, id } = await join(client);
	for (let n = 1; n <= 5; n++) client.send({ tunnel: { id, data: `${n}` } });
	for (let n = 1; n <= 4; n++) expect(await read(guest)).toEqual({ data: `${n}` });
	client.send({ relay: id });
	client.send({ relay: id });
	expect(await read(client)).toEqual({ relay: { id, ...CREDENTIALS } });
	client.send({ relay: id });
	const next = await join(client); // The next message to the host is that of the next guest.
	client.send({ tunnel: { id: next.id, data: "next" } });
	expect(await read(next.guest)).toEqual({ data: "next" });
	expect(turnCalls).toHaveLength(1);
	guest.socket.close();
	expect(await guest.closed).not.toBe(4400);
});

it("does not let tunnel messages renew the host, delay its check or count as its message", async () => {
	const source = newSource();
	const client = await host(ID, source);
	clockOffset += 28_000;
	const { guest, id } = await join(client);
	client.send({ tunnel: { id, data: "x" } });
	await read(guest);
	await client.ask({ relay: id });
	clockOffset += 1_000;
	expect(await client.ask(CLAIM)).toEqual({ address: source, direct: true });
	clockOffset += 119_000;
	const late = await join(client);
	client.send({ tunnel: { id: late.id, data: "x" } });
	await read(late.guest);
	clockOffset += 1_000;
	expect(await lookup()).toEqual(NOT_FOUND);
	expect(await client.closed).toBe(4408);
});

it("closes a guest without a live host, and one with the host's own id", async () => {
	const early = await connectGuest();
	early.send(OFFER);
	expect(await early.closed).toBe(4404);
	await connectClient(ID, newSource()); // A host without an entry does not count.
	const second = await connectGuest();
	second.send(OFFER);
	expect(await second.closed).toBe(4404);
	await host(ID, newSource());
	const same = await connectGuest();
	same.send({ ...OFFER, host: CLAIM.host });
	expect(await same.closed).toBe(4400);
	expect((await lookup()).status).toBe(200);
});

it("closes a guest that sends a second message", async () => {
	const { guest } = await join(await host(ID, newSource()));
	guest.send(OFFER);
	expect(await guest.closed).toBe(4400);
});

it.each([
	["no JSON", "{"],
	["null", "null"],
	["no host", { data: "x" }],
	["a wrong host", { ...OFFER, host: "a.b" }],
	["an extra field", { ...OFFER, port: 7777 }],
	["a host's message", CLAIM],
	["empty data", { ...OFFER, data: "" }],
	["601 characters of data", { ...OFFER, data: "x".repeat(601) }],
	["a line break in data", { ...OFFER, data: "x\n" }],
	["other characters in data", { ...OFFER, data: "é" }],
	["numeric data", { ...OFFER, data: 5 }],
	["more than 1024 bytes", JSON.stringify(OFFER).padEnd(1025)],
])("closes a guest that sends %s", async (_, message) => {
	await host(ID, newSource());
	const guest = await connectGuest();
	guest.send(message);
	expect(await guest.closed).toBe(4400);
});

it("passes on 600 characters in both directions", async () => {
	const client = await host(ID, newSource());
	const data = " ~".repeat(300);
	const { guest, id } = await join(client, { host: "g".repeat(79), data });
	client.send({ tunnel: { id, data } });
	expect(await read(guest)).toEqual({ data });
});

it.each([
	["a wrong id", { tunnel: { id: "0A1B2C3D", data: "x" } }],
	["no data", { tunnel: { id: "0a1b2c3d" } }],
	["a third field", { tunnel: { id: "0a1b2c3d", data: "x", host: "h" } }],
	["long data", { tunnel: { id: "0a1b2c3d", data: "x".repeat(601) } }],
	["no object", { tunnel: null }],
	["a wrong relay", { relay: "0a1b2c3" }],
	["both requests", { relay: "0a1b2c3d", tunnel: { id: "0a1b2c3d", data: "x" } }],
])("closes a host that sends a tunnel message with %s", async (_, message) => {
	const client = await host(ID, newSource());
	client.send(message);
	expect(await client.closed).toBe(4400);
});

it("closes a host that sends a tunnel message before its first message", async () => {
	for (const message of [{ relay: "0a1b2c3d" }, { tunnel: { id: "0a1b2c3d", data: "x" } }]) {
		const client = await connectClient(ID, newSource());
		client.send(message);
		expect(await client.closed).toBe(4400);
	}
});

it("ends a guest's connection after 10 s without a message, and always within 30 s", async () => {
	const client = await host(ID, newSource());
	const before = waits.length;
	const silent = await connectGuest();
	const [first, last] = waits.slice(before);
	expect(last.ms).toBeLessThanOrEqual(30_000);
	const { guest } = await join(client);
	clockOffset += first.ms;
	first.done = true;
	expect(await silent.closed).toBe(4408);
	guest.send("ping"); // Does not extend the time.
	expect(await guest.next()).toBe("pong");
	clockOffset += last.ms - first.ms;
	last.done = true;
	expect(await guest.closed).toBe(4408);
	expect((await lookup()).status).toBe(200);
});

it("allows 4 guests per party and 8 per source address, apart from the hosts", async () => {
	const source = newSource();
	const id = (n: number) => `a${String(n).padStart(31, "0")}`;
	const guests = [];
	for (let n = 0; n < 4; n++) guests.push(await connectGuest(newSource(), id(0)));
	const fifth = await requestTunnel(newSource(), id(0));
	expect(fifth.status).toBe(429);
	expect(await fifth.json()).toEqual({ error: "party_tunnel_limit" });
	guests[0].socket.close();
	await guests[0].closed;
	await connectGuest(source, id(0));
	for (let n = 1; n < 8; n++) await connectGuest(source, id(n));
	const ninth = await requestTunnel(source, id(8));
	expect(ninth.status).toBe(429);
	expect(await ninth.json()).toEqual({ error: "source_host_limit" });
	await host(id(9), source);
});

it("refuses guests by the same rules as hosts, before any object is called", async () => {
	const path = `/v1/party/${ID}/tunnel`;
	const upgrade = { Upgrade: "websocket" };
	const cases: [Request, number, string][] = [
		[request(path, newSource(), { ...upgrade, "User-Agent": "x" }), 403, "client_agent_required"],
		[
			request(path, newSource(), { ...upgrade, "User-Agent": "mcd2-payload/0" }),
			410,
			"update_required",
		],
		[
			request(path, newSource(), { ...upgrade, "CF-Worker": "a.com" }),
			403,
			"forwarded_host_forbidden",
		],
		[request(path, newSource()), 426, "websocket_required"],
		[request(path, "10.0.0.1", upgrade), 400, "public_ipv4_required"],
		[
			new Request(request(path, newSource(), upgrade), { method: "POST" }),
			405,
			"method_not_allowed",
		],
	];
	for (const [input, status, error] of cases)
		expect(await fetchWithoutObject(input)).toMatchObject({ status, body: { error } });
	const limited = { ...env, MUTATION_RATE: { limit: async () => ({ success: false }) } } as Env;
	expect(await fetchWithoutObject(request(path, newSource(), upgrade), limited)).toMatchObject({
		status: 429,
		body: { error: "rate_limited" },
	});
});

it.each(Object.keys(SECRETS))("works without the secret %s, only without a relay", async (name) => {
	delete (env as unknown as Record<string, unknown>)[name];
	const client = await host(ID, newSource());
	expect(await askRelay(client)).toEqual(UNAVAILABLE);
	expect(turnCalls).toHaveLength(0);
	expect(await stored()).toEqual({ months: [], days: [], networks: [] });
	const { guest, id } = await join(client);
	client.send({ tunnel: { id, data: "x" } });
	expect(await read(guest)).toEqual({ data: "x" });
});

it.each<[string, () => Promise<Response>]>([
	["refuses", async () => Response.json({ iceServers: [TURN_SERVER] }, { status: 401 })],
	["cannot be reached", () => Promise.reject(new Error("test-token"))],
	["answers with no JSON", async () => new Response("<html>")],
	["answers without servers", async () => Response.json({})],
	["answers without credentials", async () => Response.json({ iceServers: [STUN_SERVER] })],
])("gives the grant back when the credentials API %s", async (_, answer) => {
	const logs = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level));
	const client = await host(ID, newSource());
	expect(await askRelay(client)).toEqual(CREDENTIALS);
	vi.mocked(turn.fetch).mockImplementation(answer);
	expect(await askRelay(client)).toEqual(UNAVAILABLE);
	expect(await stored()).toMatchObject({ months: [{ grants: 1 }], networks: [{ grants: 1 }] });
	for (const log of logs) expect(log).not.toHaveBeenCalled();
});

it("gives up on the credentials API after 5 s, while the object hibernates", async () => {
	let signal: AbortSignal | null | undefined;
	vi.mocked(turn.fetch).mockImplementation((_, init) => {
		signal = init.signal;
		return new Promise(() => {});
	});
	const client = await host(ID, newSource());
	const { id } = await join(client);
	client.send({ relay: id });
	await vi.waitFor(() => expect(waits.some(({ ms }) => ms === 5_000)).toBe(true));
	await evictDurableObject(tracker());
	waits.find(({ ms }) => ms === 5_000)!.done = true;
	expect(await read(client)).toEqual({ relay: { id, ...UNAVAILABLE } });
	expect(signal!.aborted).toBe(true);
	expect(await stored()).toMatchObject({ months: [{ grants: 0 }] });
});

it("gives credentials only to the connection that asked for them", async () => {
	let released = false;
	vi.mocked(turn.fetch).mockImplementation(async () => {
		while (!released) await realWait(2);
		return Response.json({ iceServers: [TURN_SERVER] });
	});
	const relayed = vi.spyOn(Tracker.prototype, "relayed");
	const client = await host(ID, newSource());
	const { id } = await join(client);
	client.send({ relay: id });
	await vi.waitFor(() => expect(vi.mocked(turn.fetch)).toHaveBeenCalled());
	client.socket.close();
	await client.closed;
	const next = await host(ID, newSource(), { ...CLAIM, host: "new", owner: "f".repeat(64) });
	released = true;
	await vi.waitFor(() => expect(relayed).toHaveBeenCalledWith(ID, id, CREDENTIALS));
	await join(next); // Its first message is that of the guest.
});

it("limits the grants of a network per day, and of all per month", async () => {
	Object.assign(env, { RELAY_GRANTS_PER_MONTH: 4, RELAY_GRANTS_PER_NETWORK_PER_DAY: 2 });
	try {
		// Noon on the 10th of a month, so that the days below are in the same month.
		const date = new Date(realNow());
		clockOffset = Date.UTC(date.getUTCFullYear() + 1, 4, 10, 12) - realNow();
		const DAY = 86_400_000;
		const connect = async (source: string) => host(ID, source);
		const first = newSource();
		const neighbour = first.replace(/\d+$/, "77");
		let client = await connect(first);
		expect(await askRelay(client)).toEqual(CREDENTIALS);
		client = await connect(neighbour);
		expect(await askRelay(client)).toEqual(CREDENTIALS);
		expect(await askRelay(client)).toEqual(LIMIT);
		client = await connect(newSource());
		expect(await askRelay(client)).toEqual(CREDENTIALS);
		expect((await stored()).networks).toHaveLength(2);

		clockOffset += DAY;
		client = await connect(first);
		expect(await askRelay(client)).toEqual(CREDENTIALS);
		const rows = await stored();
		expect(rows.months).toMatchObject([{ grants: 4 }]);
		expect(rows.days).toHaveLength(1);
		expect(rows.networks).toMatchObject([{ grants: 1 }]);
		client = await connect(newSource());
		expect(await askRelay(client)).toEqual(LIMIT);
		expect(turnCalls).toHaveLength(4);

		clockOffset += 31 * DAY;
		client = await connect(first);
		expect(await askRelay(client)).toEqual(CREDENTIALS);
		expect((await stored()).months).toMatchObject([{ grants: 1 }]);
	} finally {
		Object.assign(env, { RELAY_GRANTS_PER_MONTH: 450, RELAY_GRANTS_PER_NETWORK_PER_DAY: 20 });
	}
});

it("does not let simultaneous requests pass the limit together", async () => {
	const network = newSource();
	const grants = await Promise.all(Array.from({ length: 25 }, () => budget().take(network)));
	expect(grants.filter((grant) => grant !== null)).toHaveLength(20);
});

it("stores networks only as salted hashes, and deletes them after the day", async () => {
	const source = newSource();
	await askRelay(await host(ID, source));
	const { days, networks } = await stored();
	expect(days).toMatchObject([{ salt: 16 }]);
	const plain = new TextEncoder().encode(source.replace(/\d+$/, "0/24"));
	const unsalted = [...new Uint8Array(await crypto.subtle.digest("SHA-256", plain))]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	expect(networks).toHaveLength(1);
	expect(networks[0].hash).toMatch(/^[0-9A-F]{64}$/);
	expect(networks[0].hash).not.toBe(unsalted.toUpperCase());
	clockOffset += 32 * 86_400_000;
	expect(await runDurableObjectAlarm(budget())).toBe(true);
	expect(await stored()).toEqual({ months: [], days: [], networks: [] });
});

const DAY = 86_400_000;
const STATUS = { players: 2, state: "mission", public: false, area: "SW.Area.Plains.A1" };
const stats = () => exports.Stats.getByName("all");

/** Sends a status and waits until the object has it. */
async function tell(client: Client, status: object): Promise<void> {
	client.send({ status: { ...STATUS, ...status } });
	expect(await client.ask({ relay: "00000000" })).toHaveProperty("relay"); // Status has no reply.
}

/** Lets the reports that are on their way arrive; there must be this many. */
async function deliverReports(count: number): Promise<void> {
	const pending = () => waits.filter(({ ms, done }) => ms === REPORT_MS && !done);
	if (count === 0) await realWait(20);
	await vi.waitFor(() => expect(pending()).toHaveLength(count), { interval: 2 });
	const arrived = vi.spyOn(Stats.prototype, "report");
	const before = arrived.mock.settledResults.length;
	for (const wait of pending()) wait.done = true;
	await vi.waitFor(
		() => {
			const results = arrived.mock.settledResults.slice(before);
			expect(results.filter(({ type }) => type !== "incomplete")).toHaveLength(count);
		},
		{ interval: 2 },
	);
}

/** Opens a page like a browser, when neither the data center nor the object has it cached. */
async function open(path = "/"): Promise<Response> {
	await caches.default.delete(ORIGIN + path);
	clockOffset += 30_000;
	return exports.default.fetch(ORIGIN + path);
}

async function summary(): Promise<Summary> {
	return (await open("/stats.json")).json();
}

/** What a deployment does: the sockets are gone, and no object is told. */
function loseSockets(id = ID): Promise<void> {
	return runInDurableObject(tracker(id), (_, state) => {
		for (const socket of state.getWebSockets()) socket.serializeAttachment(null);
	});
}

it("shows an empty page to anyone, with strict headers", async () => {
	const response = await open();
	expect(response.status).toBe(200);
	const html = await response.text();
	expect(html).toContain("<title>Minecraft Dungeons II - community server</title>");
	expect(html).toContain("Nobody is playing right now.");
	expect(html).toMatch(/Updated \d\d:\d\d UTC, reloads every 5 minutes\./);
	expect(html).not.toContain("github.com");
	const style = new TextEncoder().encode(/<style>([^]*)<\/style>/.exec(html)![1]);
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", style));
	const { headers } = response;
	expect(headers.get("Content-Security-Policy")).toBe(
		`default-src 'none'; style-src 'sha256-${btoa(String.fromCharCode(...hash))}'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
	);
	expect(headers.get("Content-Type")).toBe("text/html; charset=utf-8");
	expect(headers.get("Cache-Control")).toBe("no-store");
	expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
	expect(headers.get("Referrer-Policy")).toBe("no-referrer");
	expect(headers.get("X-Robots-Tag")).toBe("noindex, nofollow");
	expect(await summary()).toEqual({
		updated: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
		players: { now: 0, today: 0, todayAt: null, ever: 0, everAt: null },
		parties: { now: 0, camp: 0, searching: 0, mission: 0 },
		list: [],
	});
});

it("links to the source code and explains how to play only when the operator wants it", async () => {
	Object.assign(env, { SHOW_REPOSITORY: true });
	try {
		const page = await (await open()).text();
		expect(page).toContain('<a href="https://github.com/bizkut/mcd2-directory">');
		expect(page).toContain('<a href="https://github.com/bizkut/mcd2-launcher/releases/latest">');
	} finally {
		Object.assign(env, { SHOW_REPOSITORY: false });
	}
});

it("counts hosts, also those without a status, but no guests and nobody in the lobby", async () => {
	const id = (first: string) => first.padEnd(32, "0");
	await host(id("a"), newSource());
	await tell(await host(id("b"), newSource()), { players: 4, public: true });
	await tell(await host(id("b1"), newSource()), { state: "searching", players: 3, public: true });
	await tell(await host(id("c"), newSource()), { players: 1, area: "" });
	await connectClient(id("d"), newSource());
	await join(await host(id("e"), newSource()), OFFER, id("e"));
	await enter(GAME);
	const { players, parties, list } = await summary();
	expect(players).toMatchObject({ now: 10, today: 10, ever: 10 });
	expect(parties).toEqual({ now: 5, camp: 2, searching: 1, mission: 2 });
	expect(list).toEqual([
		{ players: 4, state: "mission", public: true, place: "Honeycomb Fields" },
		{ players: 1, state: "mission", public: false, place: "Unknown place" },
		{ players: 3, state: "searching", public: true, place: "Camp" },
		{ players: 1, state: "camp", public: false, place: "Camp" },
		{ players: 1, state: "camp", public: false, place: "Camp" },
	]);
	const html = await (await open()).text();
	expect(html).toContain("5 (2 in camp, 1 searching, 2 in a mission)");
	expect(html).toContain(
		"<tr><td>Open for anyone</td><td>Honeycomb Fields</td><td>In a mission</td><td>4/4</td></tr>",
	);
	expect(html).toContain(
		"<tr><td>Party code only</td><td>Camp</td><td>In camp</td><td>1/4</td></tr>",
	);
});

it("shows and stores nothing that tells whose party it is, and no text of a client", async () => {
	const source = newSource();
	const client = await host(ID, source);
	await tell(client, { area: "SW.Area.Secret.Tag" });
	await deliverReports(1);
	const pages = await Promise.all(PAGES.map(async (path) => (await open(path)).text()));
	const rows = await runInDurableObject(stats(), (_, state) =>
		["shards", "peaks"].map((table) => state.storage.sql.exec(`SELECT * FROM ${table}`).toArray()),
	);
	const attachments = await runInDurableObject(tracker(), (_, state) =>
		state.getWebSockets().map((socket) => socket.deserializeAttachment().status),
	);
	const all = JSON.stringify([pages, rows, attachments]);
	expect(all).toContain("Unknown place");
	for (const secret of [ID, source, CLAIM.host, CLAIM.lan, OWNER, "Secret", "SW.Area", "7777"])
		expect(all).not.toContain(secret);
});

it("escapes what it shows", async () => {
	const party = { players: 1, state: "mission", public: false, place: `<b a="1">&` } as const;
	await stats().report("a", [party]);
	vi.spyOn(Tracker.prototype, "parties").mockReturnValue([party]);
	const html = await (await open()).text();
	expect(html).toContain("<td>&lt;b a=&quot;1&quot;&gt;&amp;</td>");
	expect(html).not.toContain("<b a");
});

it("lists 50 parties and counts the rest", async () => {
	const party = { players: 1, state: "camp", public: false, place: "Camp" } as const;
	await stats().report("a", Array(53).fill(party));
	const html = await (await open()).text();
	expect(html.match(/<td>1\/4<\/td>/g)).toHaveLength(50);
	expect(html).toContain("<p>and 3 more</p>");
});

it.each([
	["SW.Area.Plains", "Honeycomb Fields"],
	["SW.Area.Plains.A1.ScoutPoint", "Honeycomb Fields"],
	["SW.Area.Plains.A2.Other", "Rainy Plains"],
	["SW.Area.Plains.A2.RavagerTower", "White Tower"],
	["SW.Area.DeepDark.A2.PortalEntry", "The Deep Dark"],
	["SW.Area.DeepDark.Dungeons.12", "The Deep Dark (dungeon)"],
	["SW.Area.Meadow.T1.Rift.7", "The Sift"],
	["SW.Area.Town", "Brave Haven"],
	["SW.Area.Townhall", undefined],
	["SW.Area.Test.Quest.A1", undefined],
	["SW.Area.constructor", undefined],
	["", undefined],
])("names the area %s", (tag, name) => {
	expect(areaName(tag)).toBe(name);
});

it.each([
	{ players: 1, state: "camp", area: "" },
	{ players: 4, state: "searching", public: true },
	{ area: "SW.Area." + "x".repeat(40) },
	{ area: "SW.Area.Desert.A1.SecretIntsSM.IcedCavern1_Int" },
])("accepts the status %j without a reply", async (status) => {
	const client = await host(ID, newSource());
	await tell(client, status);
	expect((await summary()).players.now).toBe((status as { players?: number }).players ?? 2);
});

it("accepts a status that directly follows the first message", async () => {
	const source = newSource();
	const client = await connectClient(ID, source);
	client.send(CLAIM);
	expect(await client.ask({ status: STATUS })).toEqual({ address: source, direct: true });
	expect((await summary()).players.now).toBe(2);
});

it.each<[string, unknown]>([
	["no object", { status: null }],
	["an array", { status: [2, "mission", false, ""] }],
	["another field", { status: STATUS, host: "h" }],
	["a claim", { ...CLAIM, status: STATUS }],
	["a fifth field", { status: { ...STATUS, name: "x" } }],
	["no players", { status: { ...STATUS, players: 0 } }],
	["5 players", { status: { ...STATUS, players: 5 } }],
	["half a player", { status: { ...STATUS, players: 1.5 } }],
	["another state", { status: { ...STATUS, state: "town" } }],
	["a numeric public", { status: { ...STATUS, public: 1 } }],
	["another area", { status: { ...STATUS, area: "Plains" } }],
	["an empty tag", { status: { ...STATUS, area: "SW.Area." } }],
	["a long area", { status: { ...STATUS, area: "SW.Area." + "x".repeat(41) } }],
	["an area with other characters", { status: { ...STATUS, area: "SW.Area.<b>" } }],
	["an area with a line break", { status: { ...STATUS, area: "SW.Area.Town\n" } }],
	...Object.keys(STATUS).map((key): [string, unknown] => [
		`no ${key}`,
		{ status: { ...STATUS, [key]: undefined } },
	]),
])("closes a host that sends a status with %s", async (_, message) => {
	const client = await host(ID, newSource());
	client.send(message);
	expect(await client.closed).toBe(4400);
});

it("closes a host that sends a status before its first message, and a guest that sends one", async () => {
	const client = await connectClient(ID, newSource());
	client.send({ status: STATUS });
	expect(await client.closed).toBe(4400);
	await host(ID, newSource());
	const guest = await connectGuest();
	guest.send({ status: STATUS });
	expect(await guest.closed).toBe(4400);
});

it("ignores a status less than 10 s after the last one", async () => {
	const client = await host(ID, newSource());
	await tell(client, { players: 2 });
	clockOffset += 9_000;
	await tell(client, { players: 3 });
	expect(await tracker().parties()).toMatchObject([{ players: 2 }]);
	clockOffset += 1_000;
	await tell(client, { players: 4 });
	expect(await tracker().parties()).toMatchObject([{ players: 4 }]);
});

it("does not let a status renew the host, delay its check or count as its message", async () => {
	const source = newSource();
	const client = await host(ID, source);
	clockOffset += 28_000;
	await tell(client, {});
	clockOffset += 1_000;
	expect(await client.ask(CLAIM)).toEqual({ address: source, direct: true });
	expect(await tracker().parties()).toMatchObject([{ players: 2 }]);
	clockOffset += 119_000;
	await tell(client, { players: 3 });
	clockOffset += 1_000;
	expect(await lookup()).toEqual(NOT_FOUND);
	expect(await client.closed).toBe(4408);
});

it("keeps the status across hibernation and in a new connection of the host", async () => {
	const old = await host(ID, newSource());
	await tell(old, { players: 3 });
	await evictDurableObject(tracker());
	expect(await tracker().parties()).toMatchObject([{ players: 3 }]);
	const next = await host(ID, newSource());
	expect(await old.closed).toBe(4000);
	expect(await tracker().parties()).toMatchObject([{ players: 3 }]);
	await tell(next, { players: 4 }); // At once, although the last status is less than 10 s old.
	expect(await tracker().parties()).toMatchObject([{ players: 4 }]);
});

it("reports a new party, a new number of players and the end of a party, together if possible", async () => {
	const client = await host(ID, newSource());
	await host(`a${"b".repeat(31)}`, newSource());
	await tell(client, { players: 3 });
	await deliverReports(1);
	clockOffset += 10_000;
	await tell(client, { players: 3, area: "SW.Area.Town", public: true });
	await deliverReports(0);
	clockOffset += 10_000;
	await tell(client, { players: 4 });
	await deliverReports(1);
	await host(ID, newSource());
	expect(await client.closed).toBe(4000);
	await deliverReports(0);
	expect((await summary()).players).toMatchObject({ now: 5, today: 5 });
});

it("removes a party when its socket closes, expires or breaks the rules", async () => {
	const id = (first: string) => first.padEnd(32, "0");
	const closing = await host(id("a"), newSource());
	const wrong = await host(id("b"), newSource());
	await host(id("c"), newSource());
	await deliverReports(3);
	expect((await summary()).parties.now).toBe(3);
	closing.socket.close();
	await closing.closed;
	wrong.send("{");
	await wrong.closed;
	await deliverReports(2);
	expect((await summary()).parties.now).toBe(1);
	clockOffset += 120_000;
	expect((await summary()).parties.now).toBe(0);
	await deliverReports(0); // The answer to the question was enough.
	expect((await summary()).players).toMatchObject({ now: 0, today: 3, ever: 3 });
});

it("asks a shard whose report is a minute old, so that lost sockets do not stay", async () => {
	await tell(await host(ID, newSource()), { players: 4 });
	await deliverReports(1);
	await loseSockets();
	const asked = vi.spyOn(Tracker.prototype, "parties");
	expect((await summary()).players.now).toBe(4);
	expect(asked).not.toHaveBeenCalled();
	expect((await summary()).players.now).toBe(0);
	expect(asked).toHaveBeenCalledTimes(1);
	expect((await summary()).players.now).toBe(0); // An empty shard is not asked again soon.
	expect(asked).toHaveBeenCalledTimes(1);
});

it("does not count a shard any more that gives no answer for 5 minutes", async () => {
	await host(ID, newSource());
	await deliverReports(1);
	vi.spyOn(Tracker.prototype, "parties").mockImplementation(() => {
		throw new Error("down");
	});
	clockOffset += 240_000;
	expect((await summary()).players.now).toBe(1);
	expect((await summary()).players.now).toBe(0);
});

it("does not count a peak with parties that are gone", async () => {
	const other = "b".repeat(32);
	await tell(await host(ID, newSource()), { players: 4 });
	await deliverReports(1);
	await loseSockets();
	clockOffset += 60_000;
	await tell(await host(other, newSource()), { players: 3 });
	await deliverReports(1);
	expect((await summary()).players).toMatchObject({ now: 3, today: 4, ever: 4 });
	await loseSockets(other);
	await tell(await host(other, newSource()), { players: 3 }); // The same console again.
	await deliverReports(1);
	expect((await summary()).players).toMatchObject({ now: 3, today: 4, ever: 4 });
});

it("starts the peak of the day again at 00:00 UTC and keeps the highest of all", async () => {
	clockOffset = Math.ceil(realNow() / DAY) * DAY + DAY - 300_000 - realNow(); // 23:55
	const day = (offset = 0) => new Date(realNow() + clockOffset + offset).toISOString().slice(0, 10);
	const first = await host(ID, newSource());
	await tell(first, { players: 3 });
	await deliverReports(1);
	first.socket.close();
	await first.closed;
	await deliverReports(1);
	const before = await summary();
	expect(before.players).toMatchObject({ now: 0, today: 3, ever: 3 });
	expect(before.players.todayAt).toMatch(`${day()}T23:5`);
	clockOffset += 300_000;
	const after = await summary();
	expect(after.players).toMatchObject({ now: 0, today: 0, todayAt: null, ever: 3 });
	expect(after.players.everAt).toBe(before.players.todayAt);
	await host(ID, newSource());
	await deliverReports(1);
	expect((await summary()).players).toMatchObject({ now: 1, today: 1, ever: 3 });
	const html = await (await open()).text();
	expect(html).toMatch(/Most today<\/th><td>1 at 00:\d\d UTC</);
	expect(html).toContain(`Most ever</th><td>3 on ${day(-DAY)}<`);
});

it.each(PAGES)("answers %s from the cache, whatever the query string is", async (path) => {
	const asked = vi.spyOn(Stats.prototype, "summary");
	const first = await exports.default.fetch(ORIGIN + path);
	const body = await first.text();
	await realWait(20);
	for (const query of ["", "?", "?a=1", "?b=2&c"]) {
		const next = await exports.default.fetch(ORIGIN + path + query);
		expect(next.status).toBe(200);
		expect(await next.text()).toBe(body);
		expect(next.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
	}
	const head = await exports.default.fetch(ORIGIN + path, { method: "HEAD" });
	expect(head.status).toBe(200);
	expect(head.headers.get("Content-Type")).toBe(first.headers.get("Content-Type"));
	expect(await head.text()).toBe("");
	expect(asked).toHaveBeenCalledTimes(1);
	const post = await exports.default.fetch(ORIGIN + path, { method: "POST" });
	expect(post.status).toBe(405);
});

it("computes the numbers once in 30 seconds for all data centers", async () => {
	const asked = vi.spyOn(Tracker.prototype, "parties");
	const first = await stats().summary();
	expect(asked).toHaveBeenCalledTimes(16); // No shard has ever reported.
	await host(ID, newSource());
	await deliverReports(1);
	expect(await stats().summary()).toEqual(first);
	clockOffset += 30_000;
	expect((await stats().summary()).players.now).toBe(1);
});

it("does not harm a party when the statistics fail", async () => {
	vi.spyOn(Stats.prototype, "report").mockRejectedValue(new Error("limit"));
	const source = newSource();
	const client = await host(ID, source);
	await tell(client, {});
	await deliverReports(1);
	vi.spyOn(Reporter.prototype, "start").mockImplementation(() => {
		throw new Error("limit");
	});
	clockOffset += 30_000;
	await tell(client, { players: 3 });
	expect(await client.ask(CLAIM)).toEqual({ address: source, direct: true });
	expect((await lookup()).status).toBe(200);
	const summaries = vi.spyOn(Stats.prototype, "summary").mockRejectedValue(new Error("limit"));
	const page = await open();
	expect(page.status).toBe(503);
	expect(page.headers.get("Cache-Control")).toBe("no-store");
	summaries.mockRestore();
	expect((await open()).status).toBe(200);
});
