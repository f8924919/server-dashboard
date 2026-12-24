import type {
	CollectError,
	ListenerItem,
	ListenersDetail,
} from "../shared/api";
import {
	isLocalOnly,
	maybeEphemeral,
	reachableAddresses,
	shortUnit,
} from "../shared/listeners";
import { SectionState } from "./sectionState";

/** 詳細の待ち受けているポートの欄。 */
export function ListenersSection({
	listeners,
	errors,
}: {
	listeners: ListenersDetail;
	errors: CollectError[];
}) {
	const { state, data } = listeners;
	// 取れたのに理由があるのは、UDP だけ読めなかったか、切り詰めたとき。
	const partial =
		state === "ok" ? errors.filter((e) => e.source === "listeners") : [];
	return (
		<section>
			<h2>待ち受けているポート</h2>
			<SectionState
				section={listeners}
				source="listeners"
				errors={errors}
				notCollected="このエージェントは待ち受けているポートを集めていません"
			/>
			{partial.length > 0 && (
				<div className="banner banner-warning">
					一部を取得できなかった: {partial.map((e) => e.message).join(" / ")}
				</div>
			)}
			{data && (
				<div className={state === "failed" ? "faded" : undefined}>
					{data.items.length === 0 ? (
						<p className="muted">待ち受けているポートはありません。</p>
					) : (
						<div className="table-wrap">
							<table>
								<thead>
									<tr>
										<th scope="col">ポート</th>
										<th scope="col">届く範囲</th>
										<th scope="col">サービス</th>
									</tr>
								</thead>
								<tbody>
									{data.items.map((l) => (
										<ListenerRow
											key={`${l.port}/${l.protocol} ${l.unit} ${l.container}`}
											item={l}
										/>
									))}
								</tbody>
							</table>
						</div>
					)}
					<p className="card-meta">
						ファイアウォールは見ていないので、外から届くとは限りません。Docker
						が公開したポートは、ufw
						などの設定を通らずに届くことがあります。「このサーバーの中だけ」でも、リバースプロキシなどを通して届くことがあります。
					</p>
				</div>
			)}
		</section>
	);
}

function ListenerRow({ item: l }: { item: ListenerItem }) {
	return (
		<tr>
			<td>
				<span className="mono">
					{l.port}/{l.protocol}
				</span>
				{maybeEphemeral(l.protocol, l.port) && (
					<span className="muted"> 一時的なポートかもしれない</span>
				)}
			</td>
			<td>
				<Reach addresses={l.addresses} />
			</td>
			<td>
				{l.container !== null ? (
					<>
						<span className="mono">{l.container}</span>(コンテナ)
					</>
				) : l.unit !== null ? (
					<span className="mono">{shortUnit(l.unit)}</span>
				) : (
					<span className="muted">不明</span>
				)}
			</td>
		</tr>
	);
}

function Reach({ addresses }: { addresses: string[] }) {
	if (isLocalOnly(addresses)) {
		return <span className="muted">このサーバーの中だけ</span>;
	}
	const some = reachableAddresses(addresses);
	if (some === null) return <>すべてのアドレス</>;
	return (
		<span className="mono">
			{some.map((a) => (
				<div key={a}>{a}</div>
			))}
		</span>
	);
}
