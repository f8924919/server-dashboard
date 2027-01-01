import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import type { ServerDetailResponse } from "../../shared/api";
import { AgentFact } from "../agent";
import { ApiError, getJson } from "../api";
import { ErrorFlag, Meter, RebootFlag, StatusBadge } from "../components";
import { ContainersSection } from "../containers";
import { bytes, dateTime, duration, ratio, relativeTime } from "../format";
import { autoUpdatesText, ClockFact, ClockFlag, InodeFlag } from "../health";
import { ListenersSection } from "../listeners";
import { LoginsSection } from "../logins";
import { NetworkSection } from "../network";
import { PackagesSection } from "../packages";
import { QueryState } from "../QueryState";
import { SystemdFlag, SystemdSection } from "../systemd";
import { ZfsFlag, ZfsSection } from "../zfs";

class NotFound extends ApiError {}

export function ServerDetail() {
	const { id = "" } = useParams();
	const q = useQuery({
		queryKey: ["server", id],
		queryFn: async () => {
			const res = await getJson<ServerDetailResponse | null>(
				`/api/servers/${encodeURIComponent(id)}`,
			).catch((e: unknown) => {
				if (e instanceof ApiError && e.status === 404) {
					throw new NotFound("このサーバーは登録されていないか、無効です。");
				}
				throw e;
			});
			if (!res) throw new ApiError("API の応答が空でした。");
			return res;
		},
		retry: (n, e) => !(e instanceof NotFound) && n < 3,
	});

	return (
		<>
			<p className="back">
				<Link to="/">← ダッシュボード</Link>
			</p>
			<QueryState query={q} title="サーバー" />
			{q.data && <Detail data={q.data} />}
		</>
	);
}

function Detail({ data }: { data: ServerDetailResponse }) {
	const { server } = data;
	const s = server.snapshot;
	return (
		<article className={`detail card-${server.status}`}>
			<h1>
				{server.display_name} <StatusBadge status={server.status} />
			</h1>
			{!s ? (
				<p>まだ一度も受信していません。</p>
			) : (
				<>
					<div className="card-flags">
						<RebootFlag value={s.reboot_required} />
						<ZfsFlag pools={s.zfs_pools} />
						<SystemdFlag systemd={s.systemd} />
						<ClockFlag snapshot={s} />
						<InodeFlag value={s.inode_used_max_ratio} />
						<ErrorFlag count={s.error_count} />
					</div>

					<SectionNav
						hasErrors={s.errors.length > 0}
						hasZfs={s.zfs_pools.state !== "not_collected"}
					/>

					<div className="detail-top">
						<section id="basic">
							<h2>基本情報</h2>
							<dl className="facts">
								<dt>ホスト名</dt>
								<dd>{s.hostname}</dd>
								<dt>OS</dt>
								<dd>{s.os}</dd>
								<dt>カーネル</dt>
								<dd>
									{s.kernel} ({s.arch})
								</dd>
								<dt>稼働時間</dt>
								<dd>{duration(s.uptime_sec)}</dd>
								<dt>エージェント</dt>
								<dd>
									<AgentFact
										current={s.agent_version}
										update={s.agent_update}
										release={data.agent_release}
									/>
								</dd>
								<dt>最終受信</dt>
								<dd>
									{dateTime(s.received_at)}({relativeTime(s.received_at)})
								</dd>
								<dt>収集時刻</dt>
								<dd>{dateTime(s.collected_at)}(サーバーの時計)</dd>
								<dt>時計</dt>
								<dd>
									<ClockFact snapshot={s} />
								</dd>
								<dt>自動更新</dt>
								<dd>{autoUpdatesText(s.auto_updates)}</dd>
							</dl>
						</section>

						<section id="resources">
							<h2>リソース</h2>
							<div className="resources">
								<Meter label="CPU" value={s.cpu_percent / 100} />
								<Meter
									label="メモリ"
									value={ratio(s.mem_used_bytes, s.mem_total_bytes)}
									detail={`${bytes(s.mem_used_bytes)} / ${bytes(s.mem_total_bytes)}`}
								/>
								<Swap total={s.swap_total_bytes} used={s.swap_used_bytes} />
								<p>
									ロードアベレージ:{" "}
									{s.load.map((l) => l.toFixed(2)).join(" / ")}
									<span className="muted">(1 / 5 / 15 分)</span>
								</p>
							</div>
							<div className="table-wrap">
								<table>
									<caption>ディスク</caption>
									<thead>
										<tr>
											<th scope="col">マウント</th>
											<th scope="col" className="num">
												使用
											</th>
											<th scope="col" className="num">
												容量
											</th>
											<th scope="col">使用率</th>
											<th scope="col">inode</th>
										</tr>
									</thead>
									<tbody>
										{s.disks.length === 0 ? (
											<tr>
												<td colSpan={5} className="muted">
													ディスクの情報がありません。
												</td>
											</tr>
										) : (
											s.disks.map((d) => (
												<tr key={d.mount}>
													<td className="mono">{d.mount}</td>
													<td className="num">{bytes(d.used_bytes)}</td>
													<td className="num">{bytes(d.total_bytes)}</td>
													<td>
														<Meter
															label={`${d.mount} の使用率`}
															value={ratio(d.used_bytes, d.total_bytes)}
														/>
													</td>
													<td>
														<Meter
															label={`${d.mount} の inode の使用率`}
															value={
																d.inodes_total === null ||
																d.inodes_used === null
																	? null
																	: ratio(d.inodes_used, d.inodes_total)
															}
														/>
													</td>
												</tr>
											))
										)}
									</tbody>
								</table>
							</div>
						</section>
					</div>

					{s.errors.length > 0 && (
						<section id="errors">
							<h2>収集エラー</h2>
							<div className="table-wrap">
								<table>
									<thead>
										<tr>
											<th scope="col">対象</th>
											<th scope="col">内容</th>
										</tr>
									</thead>
									<tbody>
										{s.errors.map((e, i) => (
											// 同じ対象のエラーが複数あり得るので位置で区別する。
											// biome-ignore lint/suspicious/noArrayIndexKey: 並びは固定
											<tr key={i}>
												<td className="mono">{e.source}</td>
												<td>{e.message}</td>
											</tr>
										))}
									</tbody>
								</table>
							</div>
						</section>
					)}

					{s.zfs_pools.state !== "not_collected" && (
						<ZfsSection pools={s.zfs_pools} errors={s.errors} />
					)}

					<SystemdSection systemd={s.systemd} errors={s.errors} />

					<PackagesSection packages={s.packages} errors={s.errors} />

					<ContainersSection containers={s.containers} errors={s.errors} />

					<ListenersSection listeners={s.listeners} errors={s.errors} />

					<NetworkSection network={s.network} errors={s.errors} />

					<LoginsSection logins={s.logins} errors={s.errors} />
				</>
			)}
		</article>
	);
}

/** 欄へ飛ぶ目次。並びは画面の並びと同じ。 */
function SectionNav({
	hasErrors,
	hasZfs,
}: {
	hasErrors: boolean;
	hasZfs: boolean;
}) {
	const items: [id: string, label: string][] = [
		["basic", "基本情報"],
		["resources", "リソース"],
		...(hasErrors ? [["errors", "収集エラー"] as [string, string]] : []),
		...(hasZfs ? [["zfs", "ZFS"] as [string, string]] : []),
		["systemd", "systemd"],
		["packages", "パッケージ"],
		["containers", "コンテナ"],
		["listeners", "ポート"],
		["network", "ネットワーク"],
		["logins", "ログイン"],
	];
	return (
		<nav className="section-nav" aria-label="この画面の欄">
			{items.map(([id, label]) => (
				<a key={id} href={`#${id}`}>
					{label}
				</a>
			))}
		</nav>
	);
}

function Swap({ total, used }: { total: number | null; used: number | null }) {
	if (total === null || used === null) {
		return (
			<p>
				スワップ: <span className="muted">不明</span>
			</p>
		);
	}
	if (total === 0) return <p>スワップ: なし</p>;
	return (
		<Meter
			label="スワップ"
			value={ratio(used, total)}
			detail={`${bytes(used)} / ${bytes(total)}`}
		/>
	);
}
