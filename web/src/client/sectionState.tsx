import type { CollectError, PackagesState } from "../shared/api";
import { dateTime } from "./format";

/** 取れたが、一部を取れなかったことの知らせ。取れたのに理由があるのは、一部の失敗か、切り詰めたとき。 */
export function PartialNotice({
	state,
	sources,
	errors,
}: {
	state: PackagesState;
	/** errors の source。 */
	sources: readonly string[];
	errors: CollectError[];
}) {
	const partial =
		state === "ok" ? errors.filter((e) => sources.includes(e.source)) : [];
	if (partial.length === 0) return null;
	return (
		<div className="banner banner-warning">
			一部を取得できなかった: {partial.map((e) => e.message).join(" / ")}
		</div>
	);
}

/** 項目を集めていないか、取得に失敗したことの知らせ。ok なら何も出さない。 */
export function SectionState({
	section,
	source,
	errors,
	notCollected,
}: {
	section: { state: PackagesState; data: { received_at: string } | null };
	/** errors の source。 */
	source: string;
	errors: CollectError[];
	notCollected: string;
}) {
	const { state, data } = section;
	if (state === "ok") return null;
	if (state === "not_collected") {
		return <p className="muted">未収集({notCollected})。</p>;
	}
	const reasons = errors.filter((e) => e.source === source);
	return (
		<div className="banner banner-warning">
			取得失敗:{" "}
			{reasons.length > 0
				? reasons.map((e) => e.message).join(" / ")
				: "理由は送られていません。"}
			{data ? (
				<> 下は {dateTime(data.received_at)} に受け取った値です。</>
			) : (
				<> これまでに受け取った値はありません。</>
			)}
		</div>
	);
}
