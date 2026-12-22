// 通信量の平均(docs/spec/ingest-api.md)。誤った値を出すより、null にする。
import { describe, expect, it } from "vitest";
import { withRates } from "../src/worker/ingest/rates";

const T0 = Date.parse("2026-12-17T03:00:00Z");
const at = (sec: number) => new Date(T0 + sec * 1000);
const eth = (over: Record<string, number | string> = {}) => ({
	name: "eth0",
	state: "up",
	addresses: [],
	rx_bytes: 1000,
	tx_bytes: 5000,
	rx_errors: 1,
	tx_errors: 2,
	rx_dropped: 3,
	tx_dropped: 4,
	...over,
});
const first = (over = {}, uptime = 10_000) => ({
	network: withRates(null, { interfaces: [eth(over)] }, uptime, at(0)),
	receivedAt: at(0),
});
const next = eth({
	rx_bytes: 4000,
	tx_bytes: 5600,
	rx_errors: 3,
	tx_errors: 5,
	rx_dropped: 9,
});
const NONE = {
	rx_bytes_per_sec: null,
	tx_bytes_per_sec: null,
	errors_delta: null,
};

describe("withRates", () => {
	it("初めての受信は null で、累計と uptime は残す", () => {
		expect(first().network).toEqual({
			uptime_sec: 10_000,
			interfaces: [{ ...eth(), ...NONE }],
		});
	});

	it("累計の差を uptime の差で割る", () => {
		const r = withRates(first(), { interfaces: [next] }, 10_300, at(300));
		expect(r).toEqual({
			uptime_sec: 10_300,
			interfaces: [
				{ ...next, rx_bytes_per_sec: 10, tx_bytes_per_sec: 2, errors_delta: 5 },
			],
		});
	});

	it("変化が無ければ 0(null ではない)", () => {
		const r = withRates(first(), { interfaces: [eth()] }, 10_300, at(300));
		expect(r.interfaces[0]).toMatchObject({
			rx_bytes_per_sec: 0,
			tx_bytes_per_sec: 0,
			errors_delta: 0,
		});
	});

	it("受信の遅れの違いは 60 秒まで許す", () => {
		for (const [wall, ok] of [
			[240, true],
			[360, true],
			[239, false],
			[361, false],
		] as const) {
			const r = withRates(first(), { interfaces: [next] }, 10_300, at(wall));
			expect(r.interfaces[0]?.rx_bytes_per_sec, String(wall)).toBe(
				ok ? 10 : null,
			);
		}
	});

	it("再起動を挟めば null(uptime が前回より大きくても)", () => {
		for (const [prevUptime, uptime, wall] of [
			[10_000, 200, 300], // uptime が戻った
			[10_000, 10_000, 0], // 進んでいない
			[100, 70, 10], // 少しだけ戻った(差は 60 秒以内)
			[100, 400, 900], // 再起動の後、前回より長く動いている
		] as const) {
			const r = withRates(
				first({}, prevUptime),
				{ interfaces: [next] },
				uptime,
				at(wall),
			);
			expect(r.interfaces[0]).toMatchObject(NONE);
		}
	});

	it.each([
		"rx_bytes",
		"tx_bytes",
		"rx_errors",
		"tx_errors",
		"rx_dropped",
		"tx_dropped",
	])("%s が減っていれば、どの差も null", (c) => {
		const r = withRates(
			first(),
			{ interfaces: [{ ...next, [c]: 0 }] },
			10_300,
			at(300),
		);
		expect(r.interfaces[0]).toMatchObject(NONE);
	});

	it("名前で対応させ、新しいインターフェースは null", () => {
		const r = withRates(
			first(),
			{ interfaces: [{ ...next, name: "eth1" }, next] },
			10_300,
			at(300),
		);
		expect(r.interfaces.map((i) => i.rx_bytes_per_sec)).toEqual([null, 10]);
	});
});
