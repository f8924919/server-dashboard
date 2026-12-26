import type {
	CollectError,
	ServerStatus,
	UpdateRow,
	UpdatesResponse,
} from "../../shared/api";
import { hasUpdate, UPDATE_SOURCES } from "../../shared/updates";
import {
	byText,
	loadEnabled,
	parseArray,
	readContainers,
	readPackages,
	SECURITY_ORDER,
	statusOf,
} from "./servers";

const KIND_ORDER = { package: 0, container: 1 } as const;

const securityOf = (r: UpdateRow) =>
	SECURITY_ORDER(r.kind === "package" ? r.security : false);

/**
 * 更新一覧の並び(docs/spec/screens.md の ③): セキュリティ(あり、不明、なし・コンテナ)、
 * サーバーの表示名、種類、名前の順。
 */
export function compareUpdates(a: UpdateRow, b: UpdateRow): number {
	return (
		securityOf(a) - securityOf(b) ||
		a.server_name.localeCompare(b.server_name, "ja") ||
		byText(a.server_id, b.server_id) ||
		KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
		byText(a.name, b.name) ||
		(a.kind === "container" && b.kind === "container"
			? byText(a.image, b.image)
			: 0)
	);
}

/**
 * 全サーバーの更新。行は、ダッシュボードと同じ読み方(readPackages、readContainers)で作る。
 * そのため、行数はダッシュボードの「Updates n」と一致する。
 */
export async function listUpdates(
	d1: D1Database,
	now: Date,
): Promise<UpdatesResponse> {
	const { rows, lookups } = await loadEnabled(d1);
	const items: UpdateRow[] = [];
	const partial: UpdatesResponse["partial"] = [];
	for (const { servers: s, snapshots: snap } of rows) {
		if (!snap) continue;
		const status: ServerStatus = statusOf(snap.receivedAt, now);
		const base = {
			server_id: s.id,
			server_name: s.displayName,
			server_status: status,
		};
		const packages = readPackages(snap);
		for (const u of packages.data?.upgradable ?? []) {
			items.push({
				...base,
				failed: packages.state === "failed",
				kind: "package",
				...u,
			});
		}
		const containers = readContainers(snap, lookups, now);
		for (const c of containers.data?.items ?? []) {
			if (!hasUpdate(c.update)) continue;
			items.push({
				...base,
				failed: containers.state === "failed",
				kind: "container",
				name:
					c.compose_project !== null && c.compose_service !== null
						? `${c.compose_project} / ${c.compose_service}`
						: c.name,
				image: c.image,
				image_changed: c.update.status === "available",
				newer: c.update.newer,
			});
		}
		const errors = parseArray<CollectError>(snap.errors);
		for (const [kind, state] of [
			["package", packages.state],
			["container", containers.state],
		] as const) {
			if (
				state === "ok" &&
				errors.some((e) => UPDATE_SOURCES[kind].includes(e.source))
			) {
				partial.push({ server_id: s.id, server_name: s.displayName, kind });
			}
		}
	}
	items.sort(compareUpdates);
	return {
		now: now.toISOString(),
		servers: rows.map(({ servers: s }) => ({
			id: s.id,
			display_name: s.displayName,
		})),
		partial,
		items,
	};
}
