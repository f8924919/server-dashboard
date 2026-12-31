import { createApp } from "./app";
import { remoteKeyResolver } from "./auth";
import { CRONS } from "./cron";
import { runHourly } from "./hourly";
import { pruneMetrics } from "./ingest/store";
import { runNotify } from "./notify/run";
import { REQUEST_BUDGET } from "./registry/check";
import { registryCredentials } from "./registry/credentials";

const app = createApp({ getKey: remoteKeyResolver });

export default {
	fetch: app.fetch,
	async scheduled(controller, env, ctx) {
		const now = new Date();
		switch (controller.cron) {
			case CRONS.pruneMetrics:
				ctx.waitUntil(pruneMetrics(env.DB, now));
				return;
			case CRONS.imageChecks:
				ctx.waitUntil(
					runHourly(
						env.DB,
						(req) => fetch(req),
						now,
						REQUEST_BUDGET,
						registryCredentials(env),
						env.GH_RELEASES_TOKEN,
					),
				);
				return;
			case CRONS.notify:
				ctx.waitUntil(
					runNotify(env.DB, (req) => fetch(req), now, env.DISCORD_WEBHOOK_URL),
				);
				return;
			default:
				console.warn(`知らない cron: ${controller.cron}`);
		}
	},
} satisfies ExportedHandler<Env>;
