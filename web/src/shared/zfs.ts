/** ZFS のプールの状態の見方(docs/spec/ingest-api.md の zfs_pools)。画面と通知で同じ判定を使う。 */

/** OpenZFS が出す、異常な状態。通知の文に載せてよいのは、ここにあるものだけ。 */
const BAD_STATES: readonly string[] = [
	"DEGRADED",
	"FAULTED",
	"OFFLINE",
	"REMOVED",
	"SPLIT",
	"SUSPENDED",
	"UNAVAIL",
	"UNKNOWN",
];

/** TRANSITIONING は、読み込みか取り外しの途中。良いとも悪いとも言えない。知らない状態は異常とする。 */
export function poolVerdict(state: string): "good" | "bad" | "unknown" {
	if (state === "ONLINE") return "good";
	return state === "TRANSITIONING" ? "unknown" : "bad";
}

/** 決まった状態の名前なら、そのまま返す。ほかは、送られた文字を通知に載せないために undefined。 */
export const knownBadState = (state: string): string | undefined =>
	BAD_STATES.includes(state) ? state : undefined;
