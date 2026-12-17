import { createApp } from "./app";
import { remoteKeyResolver } from "./auth";
import { pruneMetrics } from "./ingest/store";

const app = createApp({ getKey: remoteKeyResolver });

export default {
	fetch: app.fetch,
	async scheduled(_controller, env, ctx) {
		ctx.waitUntil(pruneMetrics(env.DB, new Date()));
	},
} satisfies ExportedHandler<Env>;
