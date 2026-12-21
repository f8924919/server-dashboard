import { createApp } from "./app";
import { remoteKeyResolver } from "./auth";
import { CRONS } from "./cron";
import { runHourly } from "./hourly";
import { pruneMetrics } from "./ingest/store";
import { probeRequest } from "./probe";
import { REQUEST_BUDGET } from "./registry/check";
import { registryCredentials } from "./registry/credentials";

const app = createApp({ getKey: remoteKeyResolver });

export default {
	// 一時的な計測(probe.ts)。調べ終わったら元の fetch: app.fetch に戻す。
	fetch(req, env, ctx) {
		probeRequest(req);
		return app.fetch(req, env, ctx);
	},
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
					),
				);
				return;
			default:
				console.warn(`知らない cron: ${controller.cron}`);
		}
	},
} satisfies ExportedHandler<Env>;
