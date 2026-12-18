import { createApp } from "./app";
import { remoteKeyResolver } from "./auth";
import { CRONS } from "./cron";
import { pruneMetrics } from "./ingest/store";
import { REQUEST_BUDGET, runImageChecks } from "./registry/check";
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
					runImageChecks(
						env.DB,
						(req) => fetch(req),
						now,
						REQUEST_BUDGET,
						registryCredentials(env),
					).then((r) =>
						console.log(
							`image checks: ${r.checked}/${r.due} 件、外への要求 ${r.used} 回`,
						),
					),
				);
				return;
			default:
				console.warn(`知らない cron: ${controller.cron}`);
		}
	},
} satisfies ExportedHandler<Env>;
