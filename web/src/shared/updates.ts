import type { ContainerUpdate, ServerSummary, UpdateRow } from "./api";

/** 更新の種類ごとの、errors の source。取れたのにこの理由があれば、一部だけ取れていない。 */
export const UPDATE_SOURCES: Record<UpdateRow["kind"], readonly string[]> = {
	package: ["apt", "dnf", "packages"],
	container: ["docker", "containers"],
};

/** 更新があるコンテナか。同じタグの新しいイメージか、より新しい版のタグがあれば数える。 */
export function hasUpdate(u: ContainerUpdate): boolean {
	return u.status === "available" || u.newer !== null;
}

/** 更新一覧の絞り込み。URL のクエリに持つ(docs/spec/screens.md の ③)。 */
export type UpdatesFilter = {
	server: string | null;
	kind: UpdateRow["kind"] | null;
	securityOnly: boolean;
};

export function parseFilter(q: URLSearchParams): UpdatesFilter {
	const kind = q.get("kind");
	return {
		server: q.get("server") || null,
		kind: kind === "package" || kind === "container" ? kind : null,
		securityOnly: q.get("sec") === "1",
	};
}

/** 既定の値は書かない。URL を短く保ち、既定の画面と同じ URL にする。 */
export function filterQuery(f: UpdatesFilter): URLSearchParams {
	const q = new URLSearchParams();
	if (f.server) q.set("server", f.server);
	if (f.kind) q.set("kind", f.kind);
	if (f.securityOnly) q.set("sec", "1");
	return q;
}

export function filterUpdates(
	items: UpdateRow[],
	f: UpdatesFilter,
): UpdateRow[] {
	return items.filter(
		(r) =>
			(f.server === null || r.server_id === f.server) &&
			(f.kind === null || r.kind === f.kind) &&
			(!f.securityOnly || (r.kind === "package" && r.security === true)),
	);
}

/**
 * ダッシュボードの「Updates n (sec m)」。更新一覧の、絞り込み前の行数と同じ数え方
 * (前回の値を出している取得失敗のサーバーと、Stale のサーバーも数える)。
 */
export function countUpdates(servers: ServerSummary[]): {
	total: number;
	security: number;
} {
	let total = 0;
	let security = 0;
	for (const s of servers) {
		const p = s.snapshot?.packages.data;
		const c = s.snapshot?.containers.data;
		total += (p?.count ?? 0) + (c?.updates ?? 0);
		security += p?.security_count ?? 0;
	}
	return { total, security };
}
