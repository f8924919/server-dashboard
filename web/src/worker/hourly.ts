import { checkAgentRelease } from "./agentRelease";
import { REQUEST_BUDGET, runImageChecks } from "./registry/check";
import type { Credentials, Fetcher } from "./registry/client";
import type { Registry } from "./registry/ref";
import { runTagChecks } from "./registry/tags";

/**
 * 毎時の Cron の処理。レジストリの確認と、エージェントの Release の確認を、
 * 互いの失敗が影響しないように並べて動かす。その 2 つの結果を書き終えてから、新しい版のタグを確かめる
 * (CPU の上限で止められても、先の 2 つの結果を失わないため)。
 * 外への要求は最大 REQUEST_BUDGET + 1 + TAG_REQUEST_BUDGET 回で、無料プランの上限の 50 に収める。
 */
export async function runHourly(
	d1: D1Database,
	fetcher: Fetcher,
	now: Date,
	budget = REQUEST_BUDGET,
	credentials: Partial<Record<Registry, Credentials>> = {},
	releaseToken?: string,
	jobs: {
		images: typeof runImageChecks;
		release: typeof checkAgentRelease;
		tags: typeof runTagChecks;
	} = {
		images: runImageChecks,
		release: checkAgentRelease,
		tags: runTagChecks,
	},
): Promise<void> {
	// 片方が同期的に投げても、もう片方を動かす(async 関数の外で投げる実装に備える)。
	const [images, release] = await Promise.allSettled([
		Promise.resolve().then(() =>
			jobs.images(d1, fetcher, now, budget, credentials),
		),
		Promise.resolve().then(() => jobs.release(d1, fetcher, now, releaseToken)),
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

	try {
		const r = await jobs.tags(d1, fetcher, now, undefined, credentials);
		console.log(
			`image tags: ${r.checked}/${r.due} 件、外への要求 ${r.used} 回`,
		);
	} catch (e) {
		console.error("image tags の確認が失敗した", e);
	}
}
