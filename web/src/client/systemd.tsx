import type {
	CollectError,
	SystemdDetail,
	SystemdSummary,
} from "../shared/api";
import { dateTime } from "./format";

/** ダッシュボードのカードの印。失敗した unit があるか、取得に失敗したときだけ出す。 */
export function SystemdFlag({ systemd }: { systemd: SystemdSummary }) {
	if (systemd.state === "failed") {
		return (
			<span className="flag flag-warning">
				<span aria-hidden="true">!</span> systemd: 取得失敗
			</span>
		);
	}
	const n = systemd.data?.failed_count ?? 0;
	if (systemd.state !== "ok" || n === 0) return null;
	return (
		<span className="flag flag-warning">
			<span aria-hidden="true">▲</span> 失敗した unit {n}
		</span>
	);
}

/** 詳細の systemd の欄。 */
export function SystemdSection({
	systemd,
	errors,
}: {
	systemd: SystemdDetail;
	errors: CollectError[];
}) {
	const { state, data } = systemd;
	const reasons = errors.filter((e) => e.source === "systemd");
	return (
		<section id="systemd">
			<h2>systemd</h2>
			{state === "not_collected" && (
				<p className="muted">
					未収集(このエージェントは systemd の unit を集めていません)。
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
			{data && (
				<div className={state === "failed" ? "faded" : undefined}>
					{data.failed.length === 0 ? (
						<p className="muted">失敗した unit はありません。</p>
					) : (
						<div className="table-wrap">
							<table>
								<caption>失敗した unit({data.failed_count})</caption>
								<thead>
									<tr>
										<th scope="col">unit</th>
										<th scope="col">説明</th>
									</tr>
								</thead>
								<tbody>
									{data.failed.map((u, i) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: 並びは API が決めて固定
										<tr key={`${i} ${u.unit}`}>
											<td className="mono">
												{u.unit}
												{u.load === "not-found" && (
													<span className="muted">(unit ファイルなし)</span>
												)}
											</td>
											<td>{u.description}</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					)}
				</div>
			)}
		</section>
	);
}
