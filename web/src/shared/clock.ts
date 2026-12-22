/** 時計がずれているとみなす差。集めてから届くまでの時間(送信の締め切り 30 秒)を含めない。 */
export const CLOCK_SKEW_SEC = 60;

/**
 * サーバーの時計のずれ(秒)。正なら進み、負なら遅れ。60 秒以内なら null。
 * サーバーが付けた時刻と、Worker が受け取った時刻を比べる。
 */
export function clockSkew(s: {
	collected_at: string;
	received_at: string;
}): number | null {
	const sec = (Date.parse(s.collected_at) - Date.parse(s.received_at)) / 1000;
	return Math.abs(sec) > CLOCK_SKEW_SEC ? sec : null;
}
