import type { CollectError, LoginsDetail } from "../shared/api";
import { dateTime } from "./format";
import { PartialNotice, SectionState } from "./sectionState";

/** 詳細の直近のログインの欄。 */
export function LoginsSection({
	logins,
	errors,
}: {
	logins: LoginsDetail;
	errors: CollectError[];
}) {
	const { state, data } = logins;
	return (
		<section id="logins">
			<h2>直近のログイン</h2>
			<SectionState
				section={logins}
				source="logins"
				errors={errors}
				notCollected="このエージェントはログインの記録を送っていません"
			/>
			<PartialNotice state={state} sources={["logins"]} errors={errors} />
			{data && (
				<div className={state === "failed" ? "faded" : undefined}>
					{data.items.length === 0 ? (
						<p className="muted">記録はありません。</p>
					) : (
						<div className="table-wrap">
							<table>
								<thead>
									<tr>
										<th scope="col">時刻</th>
										<th scope="col">ユーザー</th>
										<th scope="col">接続元</th>
										<th scope="col">端末</th>
									</tr>
								</thead>
								<tbody>
									{data.items.map((l, i) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: 並びは API が決めて固定
										<tr key={`${i} ${l.at}`}>
											<td>{dateTime(l.at)}</td>
											<td className="mono">{l.user}</td>
											<td className="mono">
												{l.from ?? (
													<span className="muted">
														{data.from_included ? "—" : "送らない設定"}
													</span>
												)}
											</td>
											<td className="mono">{l.tty}</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					)}
					<p className="card-meta">
						端末を開かない ssh と sudo は、この記録に残りません。tmux
						のペインは除いています。
					</p>
				</div>
			)}
		</section>
	);
}
