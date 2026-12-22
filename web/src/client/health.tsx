// 時計、inode、自動更新の表示(docs/spec/screens.md)。
import type { AutoUpdates, SnapshotSummary } from "../shared/api";
import { clockSkew } from "../shared/clock";
import { duration } from "./format";

/** inode の印を出す使用率。 */
const INODE_WARN = 0.9;

type Clock = Pick<
	SnapshotSummary,
	"collected_at" | "received_at" | "clock_synced"
>;

function skewText(sec: number): string {
	return `${duration(Math.abs(sec))}${sec > 0 ? "進み" : "遅れ"}`;
}

/** 時計がずれているか、同期していないときだけ出す印。 */
export function ClockFlag({ snapshot }: { snapshot: Clock }) {
	const skew = clockSkew(snapshot);
	if (skew === null && snapshot.clock_synced !== false) return null;
	return (
		<>
			{skew !== null && (
				<span className="flag flag-warning">
					<span aria-hidden="true">▲</span> 時計が {skewText(skew)}
				</span>
			)}
			{snapshot.clock_synced === false && (
				<span className="flag flag-warning">
					<span aria-hidden="true">▲</span> 時刻が同期していない
				</span>
			)}
		</>
	);
}

/** 詳細の「時計」の値。 */
export function ClockFact({ snapshot }: { snapshot: Clock }) {
	const skew = clockSkew(snapshot);
	const synced = snapshot.clock_synced;
	return (
		<>
			{synced === null ? "不明" : synced ? "同期している" : "▲ 同期していない"}
			{skew !== null && <>(▲ {skewText(skew)})</>}
		</>
	);
}

/** inode の使用率が高いマウントがあるときだけ出す印。 */
export function InodeFlag({ value }: { value: number | null }) {
	if (value === null || value < INODE_WARN) return null;
	return (
		<span className="flag flag-warning">
			<span aria-hidden="true">▲</span> inode {Math.floor(value * 100)}%
		</span>
	);
}

/** 詳細の「自動更新」の値。手で更新する運用もあるので、「なし」でも警告にしない。 */
export function autoUpdatesText(a: AutoUpdates | null): string {
	if (a === null) return "不明";
	if (a.mode === "off") return "なし";
	if (a.mode === "download") return "ダウンロードだけ";
	if (a.scope === "security") return "セキュリティ更新を自動で入れる";
	if (a.scope === "all") return "すべての更新を自動で入れる";
	return "自動で入れる(範囲は不明)";
}
