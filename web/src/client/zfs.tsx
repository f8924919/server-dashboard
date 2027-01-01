import type {
	CollectError,
	ZfsPoolsDetail,
	ZfsPoolsSummary,
} from "../shared/api";
import { poolVerdict } from "../shared/zfs";
import { PartialNotice, SectionState } from "./sectionState";

/** ダッシュボードのカードの印。異常なプールがあるか、取得に失敗したときだけ出す。 */
export function ZfsFlag({ pools }: { pools: ZfsPoolsSummary }) {
	if (pools.state === "failed") {
		return (
			<span className="flag flag-warning">
				<span aria-hidden="true">!</span> ZFS: 取得失敗
			</span>
		);
	}
	const [first, ...rest] = pools.data?.bad ?? [];
	if (!first) return null;
	return (
		<span className="flag flag-serious">
			<span aria-hidden="true">▲</span> プール {first.name}: {first.state}
			{rest.length > 0 && ` ほか ${rest.length}`}
		</span>
	);
}

/** 詳細の ZFS のプールの欄。集めていなければ、呼び出し側が出さない。 */
export function ZfsSection({
	pools,
	errors,
}: {
	pools: ZfsPoolsDetail;
	errors: CollectError[];
}) {
	const { state, data } = pools;
	return (
		<section id="zfs">
			<h2>ZFS のプール</h2>
			<SectionState
				section={pools}
				source="zfs_pools"
				errors={errors}
				notCollected="このエージェントは ZFS のプールを集めていません"
			/>
			<PartialNotice state={state} sources={["zfs_pools"]} errors={errors} />
			{data && (
				<div className={state === "failed" ? "faded" : undefined}>
					{data.items.length === 0 ? (
						<p className="muted">読み込まれているプールはありません。</p>
					) : (
						<div className="table-wrap">
							<table>
								<thead>
									<tr>
										<th scope="col">プール</th>
										<th scope="col">状態</th>
									</tr>
								</thead>
								<tbody>
									{data.items.map((p, i) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: 並びは送られた順で固定
										<tr key={`${i} ${p.name}`}>
											<td className="mono">{p.name}</td>
											<td>
												{poolVerdict(p.state) === "bad" ? (
													<span className="flag flag-serious">
														<span aria-hidden="true">▲</span> {p.state}
													</span>
												) : (
													p.state
												)}
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					)}
					<p className="card-meta">
						エラーの数が増えているだけのディスクは、ここには現れません。容量は「リソース」のディスクに出ます。
					</p>
				</div>
			)}
		</section>
	);
}
