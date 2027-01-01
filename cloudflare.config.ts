/// <reference types="node" />
import { existsSync, readFileSync } from "node:fs";
import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// Your own account and domain stay out of the repository, see operator.example.json.
const file = "operator.json";
const operator: { accountId?: string; domain?: string; showRepository?: boolean } = existsSync(file)
	? JSON.parse(readFileSync(file, "utf8"))
	: {};

export default defineConfig(({ mode }) => ({
	...(operator.accountId ? { accountId: operator.accountId } : {}),
	worker: {
		name: "mcd2-directory",
		compatibilityDate: "2026-12-31",
		entrypoint,
		...(operator.domain ? { domains: [operator.domain] } : {}),
		exports: {
			Tracker: exports.durableObject({ storage: "sqlite" }),
			Lobby: exports.durableObject({ storage: "sqlite" }),
			Budget: exports.durableObject({ storage: "sqlite" }),
			Stats: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			LOOKUP_RATE: bindings.rateLimit({
				namespace: "27641001",
				simple: { limit: 30, period: 60 },
			}),
			MUTATION_RATE: bindings.rateLimit({
				namespace: "27641002",
				simple: { limit: 30, period: 60 },
			}),
			// Relay grants; at 2 GB each, 200 a month stay far within the free 1,000 GB.
			RELAY_GRANTS_PER_MONTH: bindings.json(200),
			RELAY_GRANTS_PER_NETWORK_PER_DAY: bindings.json(20),
			// Whether the front page links to the source code.
			SHOW_REPOSITORY: bindings.json(operator.showRepository === true),
			// A declared secret is a required one, but the relay is optional. So only `cf dev` declares
			// them, to read them from .env.local; a deploy keeps the secrets that the Worker has.
			...(mode === "development"
				? { TURN_KEY_ID: bindings.secret(), TURN_KEY_API_TOKEN: bindings.secret() }
				: {}),
		},
		observability: {
			enabled: true,
			headSamplingRate: 0.01,
			redactQueryString: true,
			logs: { enabled: true, invocationLogs: false },
			// A trace contains the path, and with it the lookup id of a party.
			traces: { enabled: false },
		},
	},
}));
