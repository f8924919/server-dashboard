// 通信量の平均と、エラーの増えた数(docs/spec/ingest-api.md)。エージェントは起動からの累計だけを送る。
import type { z } from "zod";
import type { IngestV1, storedNetwork } from "./schema";

export type StoredNetwork = z.infer<typeof storedNetwork>;
type Network = NonNullable<IngestV1["network"]>;

/** uptime の差と受信時刻の差が、これを超えて違えば、間に再起動があったとみなす。 */
const MAX_MISMATCH_SEC = 60;

const COUNTERS = [
	"rx_bytes",
	"tx_bytes",
	"rx_errors",
	"tx_errors",
	"rx_dropped",
	"tx_dropped",
] as const;

/** 前回と今回の間の秒。続けて動いていたと言えなければ null。 */
function elapsedSec(
	prev: { network: StoredNetwork; receivedAt: Date },
	uptimeSec: number,
	receivedAt: Date,
): number | null {
	const up = uptimeSec - prev.network.uptime_sec;
	const wall = (receivedAt.getTime() - prev.receivedAt.getTime()) / 1000;
	return up > 0 && Math.abs(up - wall) <= MAX_MISMATCH_SEC ? up : null;
}

/** 保存する形にする。prev は前回集められた network(取得失敗を挟んでも、その前のもの)。 */
export function withRates(
	prev: { network: StoredNetwork; receivedAt: Date } | null,
	network: Network,
	uptimeSec: number,
	receivedAt: Date,
): StoredNetwork {
	const sec = prev && elapsedSec(prev, uptimeSec, receivedAt);
	return {
		uptime_sec: uptimeSec,
		interfaces: network.interfaces.map((now) => {
			const before = prev?.network.interfaces.find((i) => i.name === now.name);
			// 累計が 1 つでも減っていれば、数え直しがあったので、どの差も使わない。
			const ok = sec && before && COUNTERS.every((c) => now[c] >= before[c]);
			if (!ok) {
				return {
					...now,
					rx_bytes_per_sec: null,
					tx_bytes_per_sec: null,
					errors_delta: null,
				};
			}
			return {
				...now,
				rx_bytes_per_sec: (now.rx_bytes - before.rx_bytes) / sec,
				tx_bytes_per_sec: (now.tx_bytes - before.tx_bytes) / sec,
				errors_delta:
					now.rx_errors - before.rx_errors + (now.tx_errors - before.tx_errors),
			};
		}),
	};
}
