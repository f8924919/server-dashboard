import { checkAgentRelease } from "./agentRelease";
import { REQUEST_BUDGET, runImageChecks } from "./registry/check";
import type { Credentials, Fetcher } from "./registry/client";
import type { Registry } from "./registry/ref";

/**
 * 毎時の Cron の処理。レジストリの確認と、エージェントの Release の確認を、
 * 互いの失敗が影響しないように並べて動かす。外への要求は最大 REQUEST_BUDGET + 1 回。
 */
export async function runHourly(
	d1: D1Database,
	fetcher: Fetcher,
	now: Date,
	budget = REQUEST_BUDGET,
	credentials: Partial<Record<Registry, Credentials>> = {},
): Promise<void> {
	const [images, release] = await Promise.allSettled([
		runImageChecks(d1, fetcher, now, budget, credentials),
		checkAgentRelease(d1, fetcher, now),
	]);
	if (images.status === "fulfilled") {
		const r = images.value;
		console.log(
			`image checks: ${r.checked}/${r.due} 件、外への要求 ${r.used} 回`,
		);
	} else {
		console.error("image checks が失敗した", images.reason);
	}
	if (release.status === "fulfilled") {
		const r = release.value;
		if (r.requested) {
			console.log(
				r.error
					? `agent release: 失敗(${r.error})`
					: `agent release: ${r.version ?? "なし"}`,
			);
		}
	} else {
		console.error("agent release の確認が失敗した", release.reason);
	}
}
