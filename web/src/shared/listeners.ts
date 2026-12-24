/** 待ち受けているアドレスの、届く範囲(docs/spec/screens.md)。Worker の並びと、画面の表示で使う。 */

const isLoopback = (a: string) => a === "::1" || a.startsWith("127.");

/** ループバックだけで待ち受けているか。 */
export function isLocalOnly(addresses: string[]): boolean {
	return addresses.length > 0 && addresses.every(isLoopback);
}

/** すべてのアドレスで待ち受けていれば null。ほかは、ループバックでないアドレス。 */
export function reachableAddresses(addresses: string[]): string[] | null {
	if (addresses.includes("0.0.0.0") || addresses.includes("::")) return null;
	return addresses.filter((a) => !isLoopback(a));
}

/** Linux が一時的なポートに使う既定の範囲(ip_local_port_range)。 */
export function maybeEphemeral(protocol: string, port: number): boolean {
	return protocol === "udp" && port >= 32768 && port <= 60999;
}

/** unit の名前に入っているコンテナの長い ID を、先頭の 12 文字に縮める。 */
export function shortUnit(unit: string): string {
	return unit.replace(/[0-9a-f]{64}/, (id) => id.slice(0, 12));
}
