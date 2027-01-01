import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import type { ServerListResponse, ServerSummary } from "../../shared/api";
import { countUpdates } from "../../shared/updates";
import { AgentLine } from "../agent";
import { getJson } from "../api";
import { ErrorFlag, Meter, RebootFlag, StatusBadge } from "../components";
import { ContainersLine } from "../containers";
import { duration, ratio, relativeTime } from "../format";
import { ClockFlag, InodeFlag } from "../health";
import { PackagesLine } from "../packages";
import { QueryState } from "../QueryState";
import { SystemdFlag } from "../systemd";
import { ZfsFlag } from "../zfs";

export function Dashboard() {
	const q = useQuery({
		queryKey: ["servers"],
		queryFn: () => getJson<ServerListResponse>("/api/servers"),
	});
	const servers = q.data?.servers ?? [];
	const count = (s: ServerSummary["status"]) =>
		servers.filter((x) => x.status === s).length;
	const updates = countUpdates(servers);

	return (
		<>
			<QueryState query={q} title="サーバー" />
			{q.data && (
				<>
					<ul className="summary" aria-label="集計">
						<li>
							サーバー <strong>{servers.length}</strong>
						</li>
						<li>
							<StatusBadge status="online" /> <strong>{count("online")}</strong>
						</li>
						<li>
							<StatusBadge status="stale" /> <strong>{count("stale")}</strong>
						</li>
						{count("never") > 0 && (
							<li>
								<StatusBadge status="never" /> <strong>{count("never")}</strong>
							</li>
						)}
						<li>
							<Link to="/updates">
								更新 <strong>{updates.total}</strong>
								{updates.security > 0 && <> (sec {updates.security})</>}
							</Link>
						</li>
					</ul>
					{servers.length === 0 ? (
						<p className="empty">
							登録されたサーバーがありません。設定の画面から登録します。
						</p>
					) : (
						<ul className="cards">
							{servers.map((s) => (
								<li key={s.id}>
									<ServerCard server={s} />
								</li>
							))}
						</ul>
					)}
				</>
			)}
		</>
	);
}

function ServerCard({ server }: { server: ServerSummary }) {
	const s = server.snapshot;
	return (
		<Link
			to={`/servers/${encodeURIComponent(server.id)}`}
			className={`card card-${server.status}`}
		>
			<div className="card-head">
				<span className="card-name">{server.display_name}</span>
				<StatusBadge status={server.status} />
			</div>
			{s ? (
				<>
					<div className="card-meta">
						<span>{s.os}</span>
						<span>稼働 {duration(s.uptime_sec)}</span>
						<span title={s.received_at}>
							最終受信 {relativeTime(s.received_at)}
						</span>
					</div>
					<div className="card-flags">
						<RebootFlag value={s.reboot_required} />
						<ZfsFlag pools={s.zfs_pools} />
						<SystemdFlag systemd={s.systemd} />
						<ClockFlag snapshot={s} />
						<InodeFlag value={s.inode_used_max_ratio} />
						<ErrorFlag count={s.error_count} />
					</div>
					<div className="card-body">
						<Meter label="CPU" value={s.cpu_percent / 100} />
						<Meter
							label="MEM"
							value={ratio(s.mem_used_bytes, s.mem_total_bytes)}
						/>
						<Meter label="DISK" value={s.disk_used_max_ratio} />
					</div>
					<PackagesLine packages={s.packages} />
					<ContainersLine containers={s.containers} />
					<AgentLine current={s.agent_version} update={s.agent_update} />
				</>
			) : (
				<p className="card-meta">まだ一度も受信していません。</p>
			)}
		</Link>
	);
}
