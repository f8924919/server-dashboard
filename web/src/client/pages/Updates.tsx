import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import type { UpdateRow, UpdatesResponse } from "../../shared/api";
import { filterQuery, filterUpdates, parseFilter } from "../../shared/updates";
import { getJson } from "../api";
import { StatusBadge } from "../components";
import { SecurityCell } from "../packages";
import { QueryState } from "../QueryState";

const KIND_LABEL: Record<UpdateRow["kind"], string> = {
	package: "パッケージ",
	container: "コンテナ",
};

export function Updates() {
	const q = useQuery({
		queryKey: ["updates"],
		queryFn: () => getJson<UpdatesResponse>("/api/updates"),
	});
	const [params, setParams] = useSearchParams();
	const filter = parseFilter(params);
	const set = (patch: Partial<typeof filter>) =>
		setParams(filterQuery({ ...filter, ...patch }), { replace: true });

	const items = q.data?.items ?? [];
	const shown = filterUpdates(items, filter);
	const security = items.filter(
		(r) => r.kind === "package" && r.security === true,
	).length;

	return (
		<>
			<h1>更新</h1>
			<QueryState query={q} title="更新の一覧" />
			{q.data && (
				<>
					<fieldset className="filters">
						<legend className="visually-hidden">絞り込み</legend>
						<label>
							サーバー{" "}
							<select
								value={filter.server ?? ""}
								onChange={(e) => set({ server: e.target.value || null })}
							>
								<option value="">すべて</option>
								{q.data.servers.map((s) => (
									<option key={s.id} value={s.id}>
										{s.display_name}
									</option>
								))}
							</select>
						</label>
						<label>
							種類{" "}
							<select
								value={filter.kind ?? ""}
								onChange={(e) =>
									set({ kind: (e.target.value || null) as typeof filter.kind })
								}
							>
								<option value="">すべて</option>
								<option value="package">パッケージ</option>
								<option value="container">コンテナ</option>
							</select>
						</label>
						<label>
							<input
								type="checkbox"
								checked={filter.securityOnly}
								onChange={(e) => set({ securityOnly: e.target.checked })}
							/>{" "}
							セキュリティのみ
						</label>
						<span className="muted">
							{shown.length} / {items.length} 件(sec {security})
						</span>
					</fieldset>
					<PartialServers partial={q.data.partial} />
					{items.length === 0 ? (
						<p className="empty">更新はありません。</p>
					) : shown.length === 0 ? (
						<p className="empty">条件に合う更新はありません。</p>
					) : (
						<div className="table-wrap">
							<table className="updates-table">
								<thead>
									<tr>
										<th>サーバー</th>
										<th>種類</th>
										<th>名前</th>
										<th>現在</th>
										<th>新しい版</th>
										<th>セキュリティ</th>
									</tr>
								</thead>
								<tbody>
									{shown.map((r, i) => (
										<Row
											// 送られた一覧に同じ項目が重なっていても崩れないよう、位置も鍵に入れる。
											// biome-ignore lint/suspicious/noArrayIndexKey: 行は状態を持たない
											key={`${i} ${r.server_id} ${r.kind} ${r.name}`}
											row={r}
										/>
									))}
								</tbody>
							</table>
						</div>
					)}
				</>
			)}
		</>
	);
}

/** 一部だけ取れなかったサーバー。その更新は、表に出ていないかもしれない。 */
function PartialServers({ partial }: { partial: UpdatesResponse["partial"] }) {
	if (partial.length === 0) return null;
	return (
		<div className="banner banner-warning">
			一部を取得できず、表に無い更新があるかもしれません:{" "}
			{partial.map((p, i) => (
				<span key={`${p.server_id} ${p.kind}`}>
					{i > 0 && "、"}
					<Link to={`/servers/${encodeURIComponent(p.server_id)}`}>
						{p.server_name}
					</Link>
					({KIND_LABEL[p.kind]})
				</span>
			))}
		</div>
	);
}

function Row({ row: r }: { row: UpdateRow }) {
	const dim = r.failed || r.server_status !== "online";
	return (
		<tr className={dim ? "faded-row" : undefined}>
			<td>
				<Link to={`/servers/${encodeURIComponent(r.server_id)}`}>
					{r.server_name}
				</Link>
				{r.server_status !== "online" && (
					<>
						{" "}
						<StatusBadge status={r.server_status} />
					</>
				)}
				{r.failed && (
					<>
						{" "}
						<span className="flag flag-warning">
							<span aria-hidden="true">!</span> 取得失敗
						</span>
					</>
				)}
			</td>
			<td>{KIND_LABEL[r.kind]}</td>
			<td className="mono">{r.name}</td>
			{r.kind === "package" ? (
				<>
					<td className="mono">{r.current || "—"}</td>
					<td className="mono">{r.candidate}</td>
					<td>
						<SecurityCell value={r.security} />
					</td>
				</>
			) : (
				<>
					<td className="mono">{r.image}</td>
					<td>
						{r.newer !== null && <div className="mono">{r.newer}</div>}
						{r.image_changed && (
							<span className="flag flag-warning">
								<span aria-hidden="true">▲</span> 新しいイメージあり
							</span>
						)}
					</td>
					<td className="muted">—</td>
				</>
			)}
		</tr>
	);
}
