import type {
	CollectError,
	NetworkDetail,
	NetworkInterface,
} from "../shared/api";
import { bytes } from "./format";
import { SectionState } from "./sectionState";

const rate = (v: number | null) => (v === null ? "—" : `${bytes(v)}/s`);

/** 詳細のネットワークの欄。 */
export function NetworkSection({
	network,
	errors,
}: {
	network: NetworkDetail;
	errors: CollectError[];
}) {
	const { state, data } = network;
	return (
		<section id="network">
			<h2>ネットワーク</h2>
			<SectionState
				section={network}
				source="network"
				errors={errors}
				notCollected="このエージェントはネットワークの情報を集めていません"
			/>
			{data && (
				<div className={state === "failed" ? "faded" : undefined}>
					{data.interfaces.length === 0 ? (
						<p className="muted">対象のインターフェースはありません。</p>
					) : (
						<div className="table-wrap">
							<table>
								<thead>
									<tr>
										<th scope="col">インターフェース</th>
										<th scope="col">状態</th>
										<th scope="col">IP アドレス</th>
										<th scope="col" className="num">
											受信
										</th>
										<th scope="col" className="num">
											送信
										</th>
										<th scope="col" className="num">
											エラー
										</th>
										<th scope="col" className="num">
											破棄
										</th>
									</tr>
								</thead>
								<tbody>
									{data.interfaces.map((i) => (
										<InterfaceRow key={i.name} item={i} />
									))}
								</tbody>
							</table>
						</div>
					)}
					<p className="card-meta">
						受信と送信は、前回の受信からの平均です。エラーと破棄は、起動からの累計です。
					</p>
				</div>
			)}
		</section>
	);
}

function InterfaceRow({ item: i }: { item: NetworkInterface }) {
	return (
		<tr>
			<td className="mono">{i.name}</td>
			<td>{i.state}</td>
			<td className="mono">
				{i.addresses.length === 0
					? "—"
					: i.addresses.map((a) => <div key={a}>{a}</div>)}
			</td>
			<td className="num">{rate(i.rx_bytes_per_sec)}</td>
			<td className="num">{rate(i.tx_bytes_per_sec)}</td>
			<td className="num">
				{i.rx_errors + i.tx_errors}
				{i.errors_delta !== null && i.errors_delta > 0 && (
					<> ▲ +{i.errors_delta}</>
				)}
			</td>
			<td className="num">{i.rx_dropped + i.tx_dropped}</td>
		</tr>
	);
}
