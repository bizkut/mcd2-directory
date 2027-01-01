import { DurableObject } from "cloudflare:workers";

/** A counted grant; everything that is needed to give it back. */
export type Grant = { month: string; day: string; hash: ArrayBuffer };

/**
 * Counts relay grants, so that an operator stays within the free traffic. One object for the whole
 * Worker. Days and months are UTC.
 */
export class Budget extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS months (month TEXT PRIMARY KEY, grants INTEGER NOT NULL);
			CREATE TABLE IF NOT EXISTS days (day TEXT PRIMARY KEY, salt BLOB NOT NULL);
			CREATE TABLE IF NOT EXISTS networks (
				day TEXT NOT NULL,
				hash BLOB NOT NULL,
				grants INTEGER NOT NULL,
				PRIMARY KEY (day, hash)
			);
		`);
	}

	/** Counts a grant for a network, or returns null when a limit is reached. */
	async take(network: string): Promise<Grant | null> {
		const now = new Date(Date.now()).toISOString();
		const month = now.slice(0, 7);
		const day = now.slice(0, 10);
		const hash = await this.hash(day, network);

		// No await between reading and counting: simultaneous requests cannot pass a limit together.
		const { sql } = this.ctx.storage;
		const ofMonth = this.grants("SELECT grants FROM months WHERE month = ?", month);
		const ofNetwork = this.grants(
			"SELECT grants FROM networks WHERE day = ? AND hash = ?",
			day,
			hash,
		);
		// Written so that a limit which is not a number refuses everything.
		const allowed =
			ofMonth < this.env.RELAY_GRANTS_PER_MONTH &&
			ofNetwork < this.env.RELAY_GRANTS_PER_NETWORK_PER_DAY;
		if (!allowed) return null;
		sql.exec(
			"INSERT INTO months VALUES (?, 1) ON CONFLICT DO UPDATE SET grants = grants + 1",
			month,
		);
		sql.exec(
			"INSERT INTO networks VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET grants = grants + 1",
			day,
			hash,
		);
		return { month, day, hash };
	}

	/** Takes back a grant that led to no credentials. */
	giveBack({ month, day, hash }: Grant): void {
		const { sql } = this.ctx.storage;
		sql.exec("UPDATE months SET grants = grants - 1 WHERE month = ?", month);
		sql.exec("UPDATE networks SET grants = grants - 1 WHERE day = ? AND hash = ?", day, hash);
	}

	/** Runs after the end of a day with grants, so that its rows do not wait for the next grant. */
	alarm(): void {
		this.deleteOld(new Date(Date.now()).toISOString().slice(0, 10));
	}

	private grants(query: string, ...values: (string | ArrayBuffer)[]): number {
		const [row] = this.ctx.storage.sql.exec<{ grants: number }>(query, ...values).toArray();
		return row?.grants ?? 0;
	}

	private async hash(day: string, network: string): Promise<ArrayBuffer> {
		const { sql } = this.ctx.storage;
		let [row] = sql
			.exec<{ salt: ArrayBuffer }>("SELECT salt FROM days WHERE day = ?", day)
			.toArray();
		if (!row) {
			this.deleteOld(day);
			row = { salt: crypto.getRandomValues(new Uint8Array(16)).buffer };
			sql.exec("INSERT INTO days VALUES (?, ?)", day, row.salt);
			await this.ctx.storage.setAlarm(Date.parse(day) + 86_400_000);
		}
		const data = await new Blob([row.salt, network]).arrayBuffer();
		return crypto.subtle.digest("SHA-256", data);
	}

	private deleteOld(day: string): void {
		const { sql } = this.ctx.storage;
		sql.exec("DELETE FROM networks WHERE day <> ?", day);
		sql.exec("DELETE FROM days WHERE day <> ?", day);
		sql.exec("DELETE FROM months WHERE month <> ?", day.slice(0, 7));
	}
}
