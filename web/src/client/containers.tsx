import type {
	CollectError,
	ContainerItem,
	ContainersDetail,
	ContainersSummary,
	ContainerUpdate,
} from "../shared/api";
import { isUnhealthy } from "../shared/health";
import { UPDATE_SOURCES } from "../shared/updates";
import { dateTime, relativeTime } from "./format";
import { PartialNotice } from "./sectionState";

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
							{data.updates > 0 && (
								<span className="flag flag-warning">
									・<span aria-hidden="true">▲</span> 更新あり {data.updates}
								</span>
							)}
							{data.unhealthy > 0 && (
								<span className="flag flag-warning">
									・<span aria-hidden="true">▲</span> unhealthy {data.unhealthy}
								</span>
							)}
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

/** 詳細の表の「更新」の欄。新しい版のタグと、同じタグの判定を並べる。 */
function UpdateCell({ update }: { update: ContainerUpdate }) {
	return (
		<>
			{update.newer !== null && (
				<div>
					<span className="flag flag-warning">
						<span aria-hidden="true">▲</span> 新しい版{" "}
						<span className="mono">{update.newer}</span>
					</span>
				</div>
			)}
			<DigestStatus update={update} />
			{update.newer_note !== null && (
				<div className="muted">
					{update.newer !== null ? "さらに新しい版" : "新しい版"}は未確認(
					{update.newer_note})
				</div>
			)}
		</>
	);
}

/** 同じタグの中での判定。状態の色には、必ず記号と文字を添える。 */
function DigestStatus({ update }: { update: ContainerUpdate }) {
	// 確認が古いか、最後の確認が失敗したときだけ、時刻(と、判定不能でなければ失敗の理由)を添える。
	const note =
		update.status !== "unknown" && update.reason ? `、${update.reason}` : "";
	const when = update.checked_at && (
		<span className="muted" title={dateTime(update.checked_at)}>
			{" "}
			(確認: {relativeTime(update.checked_at)}
			{note})
		</span>
	);
	switch (update.status) {
		case "available":
			return (
				<>
					<span className="flag flag-warning">
						<span aria-hidden="true">▲</span> 更新あり
					</span>
					{when}
				</>
			);
		case "latest":
			return (
				<>
					<span>
						<span aria-hidden="true">✓</span>{" "}
						{update.newer !== null ? "今のタグは最新" : "最新"}
					</span>
					{when}
				</>
			);
		case "pending":
			return <span className="muted">確認待ち</span>;
		default:
			return (
				<span className="muted">
					判定不能({update.reason ?? "理由不明"}){when}
				</span>
			);
	}
}

/** 詳細の表の「状態」の欄。稼働中なら health を、あれば再起動の回数を添える(古いエージェントでは null)。 */
function StateCell({ item }: { item: ContainerItem }) {
	return (
		<>
			{item.state === "running" ? (
				<span className="status status-online">
					<span aria-hidden="true">●</span> running
				</span>
			) : (
				<span className="muted">{item.state}</span>
			)}
			{isUnhealthy(item) ? (
				<span className="flag flag-warning">
					(<span aria-hidden="true">▲</span> unhealthy)
				</span>
			) : (
				item.state === "running" &&
				item.health !== null && <span className="muted">({item.health})</span>
			)}
			{item.restart_count !== null && item.restart_count > 0 && (
				<span className="muted"> 再起動 {item.restart_count} 回</span>
			)}
		</>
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
		<section id="containers">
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
			<PartialNotice
				state={state}
				sources={UPDATE_SOURCES.container}
				errors={errors}
			/>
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
							{data.count} 件(稼働 {data.running}、更新あり {data.updates})。
							更新は、毎時レジストリと照らして判定します。新しい版のタグは、1 日
							1 回ほど確かめます。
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
										<th scope="col">更新</th>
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
												<StateCell item={c} />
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
											<td>
												<UpdateCell update={c.update} />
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
