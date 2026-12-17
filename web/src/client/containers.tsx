import type {
	CollectError,
	ContainerItem,
	ContainersDetail,
	ContainersSummary,
} from "../shared/api";
import { dateTime, relativeTime } from "./format";

/** ダッシュボードのカードの 1 行。 */
export function ContainersLine({
	containers,
}: {
	containers: ContainersSummary;
}) {
	const { state, data } = containers;
	if (state === "not_collected") {
		return <div className="pkg-line muted">コンテナ: 未収集</div>;
	}
	const failed = state === "failed";
	return (
		<div
			className={
				data && !data.supported && !failed ? "pkg-line muted" : "pkg-line"
			}
		>
			{failed && (
				<span className="flag flag-warning">
					<span aria-hidden="true">!</span> コンテナ: 取得失敗
				</span>
			)}
			{data && (
				<span className={failed ? "faded" : undefined}>
					{data.supported ? (
						<>
							コンテナ <strong>{data.count}</strong>(稼働 {data.running})
						</>
					) : data.runtime === "podman" ? (
						"コンテナ: 未対応(Podman)"
					) : (
						"コンテナなし"
					)}
					{failed && (
						<span className="muted">
							{" "}
							({relativeTime(data.received_at)}の値)
						</span>
					)}
				</span>
			)}
		</div>
	);
}

/** Compose のプロジェクトごとにまとめる。null は「(Compose 外)」。並びは API の順を保つ。 */
function groupByProject(items: ContainerItem[]) {
	const groups: { project: string | null; items: ContainerItem[] }[] = [];
	for (const item of items) {
		const last = groups.at(-1);
		if (last && last.project === item.compose_project) last.items.push(item);
		else groups.push({ project: item.compose_project, items: [item] });
	}
	return groups;
}

/** 詳細のコンテナの欄。 */
export function ContainersSection({
	containers,
	errors,
}: {
	containers: ContainersDetail;
	errors: CollectError[];
}) {
	const { state, data } = containers;
	const reasons = errors.filter((e) => e.source === "docker");
	return (
		<section>
			<h2>コンテナ</h2>
			{state === "not_collected" && (
				<p className="muted">
					未収集(このエージェントはコンテナを集めていません)。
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
			{data && !data.supported && (
				<p className={state === "failed" ? "muted faded" : "muted"}>
					{data.runtime === "podman"
						? "Podman のコンテナには、まだ対応していません。"
						: "このサーバーにはコンテナの実行環境がありません。"}
				</p>
			)}
			{data?.supported && (
				<div className={state === "failed" ? "faded" : undefined}>
					<p className="pkg-meta">
						<span>
							{data.count} 件(稼働 {data.running}
							)。更新の有無は、レジストリとの照合を足してから表示します。
						</span>
					</p>
					{data.items.length === 0 && (
						<p className="muted">コンテナはありません。</p>
					)}
					{groupByProject(data.items).map((g) => (
						<div className="table-wrap" key={g.project ?? "\u0000"}>
							<table className="containers-table">
								<caption>{g.project ?? "(Compose 外)"}</caption>
								<thead>
									<tr>
										<th scope="col">サービス</th>
										<th scope="col">コンテナ</th>
										<th scope="col">イメージ</th>
										<th scope="col">状態</th>
										<th scope="col">起動</th>
									</tr>
								</thead>
								<tbody>
									{g.items.map((c, i) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: 並びは API が決めて固定
										<tr key={`${i} ${c.name}`}>
											<td>{c.compose_service ?? "—"}</td>
											<td className="mono">{c.name}</td>
											<td className="mono">{c.image}</td>
											<td>
												{c.state === "running" ? (
													<span className="status status-online">
														<span aria-hidden="true">●</span> running
													</span>
												) : (
													<span className="muted">{c.state}</span>
												)}
											</td>
											<td>
												{c.started_at ? (
													<span title={dateTime(c.started_at)}>
														{relativeTime(c.started_at)}
													</span>
												) : (
													<span className="muted">—</span>
												)}
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					))}
				</div>
			)}
		</section>
	);
}
