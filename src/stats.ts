import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { Party } from "./status.ts";

/** Changes of a shard within this time make one report. A Worker may wait 30 s at most. */
export const REPORT_MS = 10_000;
/** How long a computed summary is used, here and in the cache of a data center. */
export const SUMMARY_MS = 30_000;
// A report of this age is replaced by asking the shard. Hosts that vanish without a close, and new
// areas, are only noticed that way.
const ASK_MS = 60_000;
// The same for a report without parties, which only a lost report makes wrong.
const ASK_EMPTY_MS = 600_000;
// A report that is older counts for nothing: the shard did not answer.
const LOST_MS = 300_000;
const MAX_LISTED = 50;

/** One for each first digit of a party id. */
const SHARDS = "0123456789abcdef".split("");

type Peak = { players: number; at: number };
type PeakKind = "today" | "ever";

/** Times are ISO 8601 in UTC, and null when nobody has been online. */
export type Summary = {
	updated: string;
	players: {
		now: number;
		today: number;
		todayAt: string | null;
		ever: number;
		everAt: string | null;
	};
	parties: { now: number; camp: number; searching: number; mission: number };
	/** The first 50 parties. */
	list: Party[];
};

function countPlayers(parties: Party[]): number {
	return parties.reduce((sum, { players }) => sum + players, 0);
}

/** Missions first, then by players. The rest of the order must not tell parties apart. */
function compareParties(a: Party, b: Party): number {
	return (
		Number(b.state === "mission") - Number(a.state === "mission") ||
		b.players - a.players ||
		Number(b.state === "searching") - Number(a.state === "searching") ||
		Number(b.public) - Number(a.public) ||
		(a.place < b.place ? -1 : Number(a.place > b.place))
	);
}

/**
 * The statistics for the front page: what each shard of the Tracker reported last, and the peaks.
 * One object for the whole Worker. Parties never wait for it.
 */
export class Stats extends DurableObject<Env> {
	private last: { at: number; summary: Promise<Summary> } | null = null;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS shards (
				shard INTEGER PRIMARY KEY,
				at INTEGER NOT NULL,
				parties TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS peaks (
				kind TEXT PRIMARY KEY,
				players INTEGER NOT NULL,
				at INTEGER NOT NULL
			) WITHOUT ROWID;
		`);
	}

	/** Takes all parties of a shard, and counts a peak if there is one. */
	async report(shard: string, parties: Party[]): Promise<void> {
		this.store(shard, parties);
		const players = countPlayers([...this.shards().values()].flatMap((row) => row.parties));
		if (players <= this.peak("today").players) return;
		// Only a peak that the other shards confirm counts.
		await this.refresh();
		this.countPeaks(countPlayers(this.parties()));
	}

	/** The summary, computed at most every 30 seconds. */
	summary(): Promise<Summary> {
		const at = Date.now();
		if (!this.last || at - this.last.at >= SUMMARY_MS) {
			const last = { at, summary: this.compute() };
			this.last = last;
			last.summary.catch(() => {
				if (this.last === last) this.last = null;
			});
		}
		return this.last.summary;
	}

	private async compute(): Promise<Summary> {
		await this.refresh();
		const parties = this.parties().sort(compareParties);
		const now = countPlayers(parties);
		this.countPeaks(now);
		const today = this.peak("today");
		const ever = this.peak("ever");
		const count = (state: Party["state"]) =>
			parties.filter((party) => party.state === state).length;
		const time = ({ players, at }: Peak) => (players ? new Date(at).toISOString() : null);
		return {
			updated: new Date(Date.now()).toISOString(),
			players: {
				now,
				today: today.players,
				todayAt: time(today),
				ever: ever.players,
				everAt: time(ever),
			},
			parties: {
				now: parties.length,
				camp: count("camp"),
				searching: count("searching"),
				mission: count("mission"),
			},
			list: parties.slice(0, MAX_LISTED),
		};
	}

	/** Asks every shard whose report is too old. One that does not answer keeps its report for now. */
	private async refresh(): Promise<void> {
		const now = Date.now();
		const rows = this.shards();
		const old = SHARDS.filter((shard) => {
			const row = rows.get(shard);
			return !row || now - row.at >= (row.parties.length ? ASK_MS : ASK_EMPTY_MS);
		});
		const answers = await Promise.allSettled(
			old.map((shard) => this.ctx.exports.Tracker.getByName(shard).parties()),
		);
		for (const [n, answer] of answers.entries())
			if (answer.status === "fulfilled") this.store(old[n], answer.value);
	}

	private store(shard: string, parties: Party[]): void {
		this.ctx.storage.sql.exec(
			"INSERT OR REPLACE INTO shards VALUES (?, ?, ?)",
			Number.parseInt(shard, 16),
			Date.now(),
			JSON.stringify(parties),
		);
	}

	private shards(): Map<string, { at: number; parties: Party[] }> {
		const rows = this.ctx.storage.sql
			.exec<{ shard: number; at: number; parties: string }>("SELECT * FROM shards")
			.toArray();
		return new Map(
			rows.map(({ shard, at, parties }) => [
				shard.toString(16),
				{ at, parties: JSON.parse(parties) as Party[] },
			]),
		);
	}

	private parties(): Party[] {
		const oldest = Date.now() - LOST_MS;
		return [...this.shards().values()].flatMap(({ at, parties }) => (at > oldest ? parties : []));
	}

	/** The peak of a day counts until the next one begins, in UTC. */
	private peak(kind: PeakKind): Peak {
		const [peak] = this.ctx.storage.sql
			.exec<Peak>("SELECT players, at FROM peaks WHERE kind = ?", kind)
			.toArray();
		const today = new Date(Date.now()).setUTCHours(0, 0, 0, 0);
		return peak && (kind === "ever" || peak.at >= today) ? peak : { players: 0, at: 0 };
	}

	private countPeaks(players: number): void {
		for (const kind of ["today", "ever"] as const)
			if (players > this.peak(kind).players)
				this.ctx.storage.sql.exec(
					"INSERT OR REPLACE INTO peaks VALUES (?, ?, ?)",
					kind,
					players,
					Date.now(),
				);
	}
}

/**
 * Waits in a stateless Worker, so that the Tracker object can hibernate meanwhile, and then takes the
 * parties of the shard to `Stats`. Errors end here: a lost report is made up for when `Stats` asks.
 */
export class Reporter extends WorkerEntrypoint<Env> {
	start(shard: string): void {
		this.ctx.waitUntil(this.report(shard).catch(() => {}));
	}

	private async report(shard: string): Promise<void> {
		await scheduler.wait(REPORT_MS);
		const parties = await this.ctx.exports.Tracker.getByName(shard).parties();
		await this.ctx.exports.Stats.getByName("all").report(shard, parties);
	}
}
