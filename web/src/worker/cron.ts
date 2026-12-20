/** Cron の値。wrangler.jsonc の triggers.crons と同じ(test/cron.test.ts で照合する)。 */
export const CRONS = {
	/** 1 日 1 回、7 日より古い metrics を消す(UTC 18:17 = 日本時間 3:17)。 */
	pruneMetrics: "17 18 * * *",
	/** 毎時、コンテナのイメージをレジストリと照らし、エージェントの Release を確かめる(hourly.ts)。 */
	imageChecks: "41 * * * *",
} as const;
