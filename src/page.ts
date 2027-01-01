import { json } from "./http.ts";
import { type Summary, SUMMARY_MS } from "./stats.ts";
import type { Party } from "./status.ts";

const TITLE = "Minecraft Dungeons II - community server";
const REPOSITORY = "https://github.com/bizkut/mcd2-directory";

// Only on the live server: who runs an own one has other players and another setup.
const HOW_TO = `<h2>How to play</h2>
<p>You need your own copy of Minecraft Dungeons II (version 01.100.100) and a jailbroken PS5.</p>
<ul>
<li><strong>Easiest:</strong> install the <a href="https://github.com/bizkut/mcd2-launcher/releases/latest">Online Launcher</a>, also in ProsperoStore, and open it. It starts everything.</li>
<li><strong>Or</strong> load the <a href="https://github.com/bizkut/mcd2-multiplayer/releases/latest">mcd2-server payload</a> yourself and start the game.</li>
</ul>
<p>Then create an online hero and share your party code. The <a href="https://github.com/bizkut/mcd2-multiplayer#readme">guide</a> explains every step.</p>
`;

const STYLE = `
:root { color-scheme: light dark; }
body { max-width: 50rem; margin: 2rem auto; padding: 0 1rem; font: 1.125rem/1.5 system-ui, sans-serif; }
h1 { font-size: 1.6rem; }
h2 { font-size: 1.3rem; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 0.3rem 0.8rem 0.3rem 0; border-bottom: 1px solid #8886; text-align: left; }
.numbers th { width: 50%; font-weight: normal; }
@media (max-width: 30rem) { body { font-size: 0.9rem; } th, td { padding-right: 0.4rem; } }
@media (min-width: 1600px) { :root { font-size: 1.5rem; } }
`;

const STATUS: Record<Party["state"], string> = {
	camp: "In camp",
	searching: "Searching",
	mission: "In a mission",
};

const ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

function escape(text: string): string {
	return text.replace(/[&<>"]/g, (character) => ENTITIES[character]);
}

function row(cells: string[]): string {
	return `<tr>${cells.map((cell) => `<td>${escape(cell)}</td>`).join("")}</tr>`;
}

export function renderPage(summary: Summary, showRepository: boolean): string {
	const { updated, players, parties, list } = summary;
	const time = (iso: string) => `${iso.slice(11, 16)} UTC`;
	const numbers: [string, string][] = [
		["Players online now", `${players.now}`],
		["Most today", `${players.today}${players.todayAt ? ` at ${time(players.todayAt)}` : ""}`],
		["Most ever", `${players.ever}${players.everAt ? ` on ${players.everAt.slice(0, 10)}` : ""}`],
		[
			"Parties now",
			`${parties.now} (${parties.camp} in camp, ${parties.searching} searching, ${parties.mission} in a mission)`,
		],
	];
	const rows = list.map((party) =>
		row([
			party.public ? "Open for anyone" : "Party code only",
			party.place,
			STATUS[party.state],
			`${party.players}/4`,
		]),
	);
	const more = parties.now - list.length;
	const table = `<table>
<thead><tr><th>Type</th><th>Where</th><th>Status</th><th>Players</th></tr></thead>
<tbody>
${rows.join("\n")}
</tbody>
</table>${more > 0 ? `\n<p>and ${more} more</p>` : ""}`;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${TITLE}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="300">
<link rel="icon" href="data:,">
<style>${STYLE}</style>
</head>
<body>
<h1>${TITLE}</h1>
<table class="numbers">
${numbers.map(([name, value]) => `<tr><th scope="row">${name}</th><td>${value}</td></tr>`).join("\n")}
</table>
<h2>Parties</h2>
${list.length ? table : "<p>Nobody is playing right now.</p>"}
<p>Updated ${time(updated)}, reloads every 5 minutes.</p>
${showRepository ? HOW_TO : ""}<p><small>This is an unofficial server. It is not made or supported by the makers of the game.
This page shows no names, party codes or addresses.${showRepository ? ` <a href="${REPOSITORY}">Source code</a>` : ""}</small></p>
</body>
</html>
`;
}

async function styleHash(): Promise<string> {
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(STYLE));
	return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

/** The front page or the same numbers as JSON, from the cache of this data center if possible. */
export async function serveStats(
	url: URL,
	method: string,
	env: Env,
	ctx: ExecutionContext,
): Promise<Response> {
	if (method !== "GET" && method !== "HEAD") return json({ error: "method_not_allowed" }, 405);
	// Without the query string, so that nobody can get past the cache with one.
	const key = url.origin + url.pathname;
	let response = await caches.default.match(key);
	if (!response) {
		let summary: Summary;
		try {
			summary = await ctx.exports.Stats.getByName("all").summary();
		} catch {
			return json({ error: "unavailable" }, 503);
		}
		const isJson = url.pathname.endsWith(".json");
		response = new Response(
			isJson ? JSON.stringify(summary) : renderPage(summary, env.SHOW_REPOSITORY),
			{
				headers: {
					"Content-Type": isJson ? "application/json" : "text/html; charset=utf-8",
					"Cache-Control": `public, max-age=${SUMMARY_MS / 1000}`,
					"Content-Security-Policy": `default-src 'none'; style-src 'sha256-${await styleHash()}'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
					"Referrer-Policy": "no-referrer",
					"X-Content-Type-Options": "nosniff",
					"X-Robots-Tag": "noindex, nofollow",
				},
			},
		);
		ctx.waitUntil(caches.default.put(key, response.clone()));
	}
	// Only the cache of the data center keeps it. A zone may stretch a short time for browsers to hours.
	const answer = new Response(method === "HEAD" ? null : response.body, response);
	answer.headers.set("Cache-Control", "no-store");
	return answer;
}
