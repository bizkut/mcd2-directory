import {
	CLOSE,
	hashOwner,
	isHost,
	isInteger,
	isKey,
	isLan,
	isPort,
	parseObject,
	REPEAT_MS,
	Sockets,
	type State,
} from "./sockets.ts";

// The contract says 3 s; one second of slack absorbs network jitter between two messages.
const FIND_MS = 2_000;
const MAX_CANDIDATES = 8;

type Claim = {
	host: string;
	port: number;
	lan: string;
	key: string;
	owner: string;
	state: "searching" | "open";
	playing: boolean;
	players: number;
	free: number;
	story: number;
	level: number;
	/** 0 is Low, which is only suggested to others on Low. */
	difficulty: number;
};
type Entry = Omit<Claim, "owner"> & { ownerHash: ArrayBuffer; direct: boolean; check: string };
type PlayerState = State & {
	/** Empty when Cloudflare does not know it. */
	country: string;
	checkedAt: number;
	foundAt: number;
	entry: Entry | null;
};
/** A player whose first message has arrived. */
type Player = PlayerState & { entry: Entry };

export type Candidate = Pick<
	Entry,
	"host" | "port" | "key" | "playing" | "players" | "story" | "level" | "difficulty"
> & { address: string };

/** The widest differences in story and level at each step of a search. */
const STEPS = [
	{ story: 0, level: 20 },
	{ story: 1, level: 30 },
	{ story: Infinity, level: Infinity },
];

function parseClaim(value: Record<string, unknown>): Claim | null {
	if (Object.keys(value).length !== 12) return null;
	const { host, port, lan, key, owner, state, playing, players, free, story, level, difficulty } =
		value;
	return isHost(host) &&
		isPort(port) &&
		isLan(lan) &&
		isKey(key) &&
		isKey(owner) &&
		(state === "searching" || state === "open") &&
		typeof playing === "boolean" &&
		isInteger(players, 1, 4) &&
		isInteger(free, 0, 3) &&
		isInteger(story, 0, 15) &&
		isInteger(level, 1, 100) &&
		isInteger(difficulty, 0, 2)
		? { host, port, lan, key, owner, state, playing, players, free, story, level, difficulty }
		: null;
}

function reachable(target: Player, from: Player): boolean {
	return target.entry.direct || target.source === from.source;
}

/**
 * Which of two searching consoles hosts when either could. Its difficulty and story count for both: Low
 * keeps the best drops from everybody, and quests count only for players who have reached them.
 */
function shouldHost(a: Player["entry"], b: Player["entry"]): boolean {
	if ((a.difficulty === 0) !== (b.difficulty === 0)) return b.difficulty === 0;
	if (a.story !== b.story) return a.story < b.story;
	return a.host < b.host;
}

function suits(candidate: Player, me: Player, step: number): boolean {
	const theirs = candidate.entry;
	const mine = me.entry;
	return (
		theirs.host !== mine.host && // Also leaves out the console itself.
		theirs.free >= mine.players &&
		reachable(candidate, me) &&
		// Of two searching consoles that reach each other, only one may choose the other.
		(theirs.state === "open" || !reachable(me, candidate) || shouldHost(theirs, mine)) &&
		(theirs.difficulty !== 0 || mine.difficulty === 0) &&
		Math.abs(theirs.story - mine.story) <= STEPS[step].story &&
		Math.abs(theirs.level - mine.level) <= STEPS[step].level
	);
}

/** Sort key, compared from left to right; smaller is better. */
function rank({ entry, country }: Player, me: Player): number[] {
	return [
		entry.playing ? 0 : 1,
		Math.abs(entry.story - me.entry.story),
		entry.difficulty === me.entry.difficulty ? 0 : 1,
		Math.abs(entry.level - me.entry.level),
		country !== "" && country === me.country ? 0 : 1,
		Math.random(),
	];
}

function compareRanks(a: number[], b: number[]): number {
	const index = a.findIndex((value, n) => value !== b[n]);
	return index < 0 ? 0 : a[index] - b[index];
}

function describe({ entry, source }: Player, me: Player): Candidate {
	const { host, lan, port, key, playing, players, story, level, difficulty } = entry;
	const address = source === me.source ? lan : source;
	return { host, address, port, key, playing, players, story, level, difficulty };
}

/**
 * Holds the consoles of one protocol version that search for a game or have a public one.
 * Nothing is written to storage.
 */
export class Lobby extends Sockets<PlayerState> {
	/** Accepts a console's socket. The Worker has already checked the source address. */
	fetch(request: Request): Response {
		return this.accept({
			source: request.headers.get("X-Source")!,
			version: Number(request.headers.get("X-Version")),
			country: request.headers.get("X-Country")!,
			seen: Date.now(),
			checkedAt: 0,
			foundAt: 0,
			entry: null,
		});
	}

	async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (!socket.deserializeAttachment()) return; // Already closed by us.
		const value = parseObject(message);
		if (!value) return this.end(socket, CLOSE.invalid, "invalid_message");
		if (Object.hasOwn(value, "find")) return this.suggest(socket, value);
		const claim = parseClaim(value);
		if (!claim) return this.end(socket, CLOSE.invalid, "invalid_message");
		await this.enter(socket, claim);
	}

	private async enter(socket: WebSocket, { owner, ...claim }: Claim): Promise<void> {
		// Keeps back later messages: a search may follow its entry immediately.
		const ownerHash = await this.ctx.blockConcurrencyWhile(() => hashOwner(owner));

		// No await between reading the entries and saving: two consoles cannot both win.
		const connections = this.live();
		const state = connections.find((connection) => connection.socket === socket)?.state;
		if (!state) return;
		const previous = state.entry;
		if (previous && previous.host !== claim.host)
			return this.end(socket, CLOSE.invalid, "host_changed");
		if (previous && !crypto.subtle.timingSafeEqual(previous.ownerHash, ownerHash))
			return this.end(socket, CLOSE.otherOwner, "other_owner");

		const now = Date.now();
		const samePort = previous?.port === claim.port;
		const due = !previous || now - state.checkedAt >= REPEAT_MS;
		// Otherwise a console could cause any number of checks.
		if (!due && !samePort) return this.end(socket, CLOSE.invalid, "too_soon");
		if (!previous) {
			// Host ids are shown to others, so an id alone must not block or replace its console.
			const old = connections.find(
				({ state: { entry } }) =>
					entry?.host === claim.host && crypto.subtle.timingSafeEqual(entry.ownerHash, ownerHash),
			);
			if (old) this.end(old.socket, CLOSE.replaced, "replaced");
		}

		const check = due ? crypto.randomUUID() : previous!.check;
		// Until a new result arrives, the same port keeps the last one.
		const direct = samePort && previous.direct;
		this.save(socket, {
			...state,
			seen: now,
			checkedAt: due ? now : state.checkedAt,
			entry: { ...claim, ownerHash, direct, check },
		});
		if (due)
			await this.startCheck(
				{ object: "Lobby", name: `${state.version}` },
				check,
				state.source,
				claim.port,
			);
	}

	private suggest(socket: WebSocket, value: Record<string, unknown>): void {
		const step = value.find;
		if (Object.keys(value).length !== 1 || !isInteger(step, 0, STEPS.length - 1))
			return this.end(socket, CLOSE.invalid, "invalid_message");
		const connections = this.live();
		const state = connections.find((connection) => connection.socket === socket)?.state;
		if (!state) return;
		if (!state.entry) return this.end(socket, CLOSE.invalid, "entry_required");
		const now = Date.now();
		if (now - state.foundAt < FIND_MS) return this.end(socket, CLOSE.invalid, "too_soon");
		this.save(socket, { ...state, seen: now, foundAt: now });

		const me = state as Player;
		const candidates = connections
			.filter((connection) => connection.state.entry)
			.map((connection) => connection.state as Player)
			.filter((player) => suits(player, me, step))
			.map((player) => ({ player, rank: rank(player, me) }))
			.sort((a, b) => compareRanks(a.rank, b.rank))
			.slice(0, MAX_CANDIDATES)
			.map(({ player }) => describe(player, me));
		socket.send(JSON.stringify({ candidates }));
	}
}
