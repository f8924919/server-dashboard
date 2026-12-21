/**
 * 一時的な計測(一覧の API の CPU 時間の調査)。調べ終わったら、このファイルと呼び出しを消す。
 *
 * Workers の中では performance.now() が I/O をまたがないと進まず、処理ごとの時間を測れない。
 * 代わりに、isolate の使われ方(何回目の要求か、前の要求からの間隔)をログに出し、
 * Observability で同じ要求の cpuTimeMs と突き合わせる。ホスト名やメールアドレスは出さない。
 */
// Workers はグローバルのスコープで乱数を作れないので、id と開始時刻は最初の要求で決める。
const isolate = {
	id: "",
	startedAt: 0,
	lastAt: 0,
	requests: 0,
	byKind: new Map<string, number>(),
};

function kindOf(method: string, path: string): string | null {
	if (method !== "GET") return null;
	if (path === "/api/servers") return "list";
	if (path.startsWith("/api/servers/")) return "detail";
	if (path === "/api/me") return "me";
	if (path === "/api/updates") return "updates";
	return null;
}

/** 要求ごとに呼ぶ。対象の要求なら 1 行のログを出す。 */
export function probeRequest(req: Request): void {
	const now = Date.now();
	if (!isolate.id) {
		isolate.id = crypto.randomUUID().slice(0, 8);
		isolate.startedAt = now;
	}
	const idleSec = isolate.lastAt ? (now - isolate.lastAt) / 1000 : null;
	isolate.lastAt = now;
	isolate.requests++;
	const kind = kindOf(req.method, new URL(req.url).pathname);
	if (!kind) return;
	const nth = (isolate.byKind.get(kind) ?? 0) + 1;
	isolate.byKind.set(kind, nth);
	console.log("probe", {
		kind,
		isolate: isolate.id,
		seq: isolate.requests,
		nth,
		// この isolate の最初の要求からの秒数。
		age_s: Math.round((now - isolate.startedAt) / 1000),
		idle_s: idleSec === null ? null : Math.round(idleSec),
	});
}

/** 一覧で読んだデータの大きさ。 */
export function probeListSize(
	rows: readonly {
		snapshots: {
			packages: string | null;
			containers: string | null;
			systemd: string | null;
		} | null;
	}[],
): void {
	let packages = 0;
	let containers = 0;
	let systemd = 0;
	for (const { snapshots: s } of rows) {
		packages += s?.packages?.length ?? 0;
		containers += s?.containers?.length ?? 0;
		systemd += s?.systemd?.length ?? 0;
	}
	console.log("probe list size", {
		isolate: isolate.id,
		servers: rows.length,
		packages_chars: packages,
		containers_chars: containers,
		systemd_chars: systemd,
	});
}
