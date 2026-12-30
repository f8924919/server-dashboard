import type {
	CollectError,
	PackagesDetail,
	PackagesSummary,
} from "../shared/api";
import { UPDATE_SOURCES } from "../shared/updates";
import { dateTime, relativeTime } from "./format";
import { PartialNotice } from "./sectionState";

/** パッケージ情報がこれより古ければ「情報が古い」(docs/spec/screens.md)。 */
export const PACKAGES_OLD_AFTER_MS = 48 * 60 * 60 * 1000;

export function isOld(checkedAt: string | null, now = Date.now()): boolean {
	return (
		checkedAt === null || now - Date.parse(checkedAt) > PACKAGES_OLD_AFTER_MS
	);
}

function OldMark({ checkedAt }: { checkedAt: string | null }) {
	if (!isOld(checkedAt)) return null;
	return (
		<span className="flag flag-warning">
			<span aria-hidden="true">▲</span> 情報が古い
		</span>
	);
}

function Counts({ count, security }: { count: number; security: number }) {
	if (count === 0) return <>更新なし</>;
	return (
		<>
			パッケージ <strong>{count}</strong>
			{security > 0 && <> (sec {security})</>}
		</>
	);
}

/** セキュリティの欄。null は判定できなかった。 */
export function SecurityCell({ value }: { value: boolean | null }) {
	if (value === true) {
		return (
			<span className="flag flag-serious">
				<span aria-hidden="true">◆</span> あり
			</span>
		);
	}
	return value === null ? <span className="muted">不明</span> : null;
}

/** ダッシュボードのカードの 1 行。 */
export function PackagesLine({ packages }: { packages: PackagesSummary }) {
	const { state, data } = packages;
	if (state === "not_collected") {
		return <div className="pkg-line muted">パッケージ: 未収集</div>;
	}
	return (
		<div className="pkg-line">
			{state === "failed" && (
				<span className="flag flag-warning">
					<span aria-hidden="true">!</span> パッケージ: 取得失敗
				</span>
			)}
			{data && (
				<span className={state === "failed" ? "faded" : undefined}>
					<Counts count={data.count} security={data.security_count} />
					{state === "failed" && (
						<span className="muted">
							{" "}
							({relativeTime(data.received_at)}の値)
						</span>
					)}
				</span>
			)}
			{data && state === "ok" && <OldMark checkedAt={data.checked_at} />}
		</div>
	);
}

/** 詳細のパッケージの欄。 */
export function PackagesSection({
	packages,
	errors,
}: {
	packages: PackagesDetail;
	errors: CollectError[];
}) {
	const { state, data } = packages;
	const reasons = errors.filter(
		(e) => e.source === "apt" || e.source === "dnf",
	);
	return (
		<section id="packages">
			<h2>パッケージ</h2>
			{state === "not_collected" && (
				<p className="muted">
					未収集(このエージェントはパッケージを集めていません)。
				</p>
			)}
			{state === "failed" && (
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
			)}
			<PartialNotice
				state={state}
				sources={UPDATE_SOURCES.package}
				errors={errors}
			/>
			{data && (
				<div className={state === "failed" ? "faded" : undefined}>
					<p className="pkg-meta">
						<span>{data.manager}</span>
						<span>
							パッケージ情報の時刻:{" "}
							{data.checked_at
								? `${dateTime(data.checked_at)}(${relativeTime(data.checked_at)})`
								: "不明"}
						</span>
						<OldMark checkedAt={data.checked_at} />
					</p>
					<div className="table-wrap">
						<table>
							<caption>
								更新できるパッケージ {data.count} 件(セキュリティ{" "}
								{data.security_count} 件)
							</caption>
							<thead>
								<tr>
									<th scope="col">名前</th>
									<th scope="col">現在</th>
									<th scope="col">新しい版</th>
									<th scope="col">セキュリティ</th>
								</tr>
							</thead>
							<tbody>
								{data.upgradable.length === 0 ? (
									<tr>
										<td colSpan={4} className="muted">
											更新はありません。
										</td>
									</tr>
								) : (
									data.upgradable.map((u, i) => (
										// 送られた一覧に同じ項目が重なっていても表示が崩れないよう、位置も鍵に入れる。
										// biome-ignore lint/suspicious/noArrayIndexKey: 並びは API が決めて固定
										<tr key={`${i} ${u.name} ${u.candidate}`}>
											<td className="mono">{u.name}</td>
											<td className="mono">{u.current || "—"}</td>
											<td className="mono">{u.candidate}</td>
											<td>
												<SecurityCell value={u.security} />
											</td>
										</tr>
									))
								)}
							</tbody>
						</table>
					</div>
				</div>
			)}
		</section>
	);
}
