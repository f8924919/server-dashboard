/**
 * コンテナごとの更新の判定(docs/spec/ingest-api.md の「判定(読むとき)」)。保存はせず、API で読むときに行う。
 */
import type { ContainerUpdate } from "../../shared/api";
import type { CheckError, ImageCheck, ManifestPlatform } from "../db/schema";
import { parseRef, type RefProblem, sameRepoDigests } from "./ref";

/** タグの digest をこれより前に確かめたなら、確かめた時刻を添える。 */
export const STALE_CHECK_MS = 24 * 60 * 60 * 1000;

const REF_REASONS: Record<RefProblem, string> = {
	untagged: "タグが無い",
	digest_pinned: "digest 指定",
	invalid: "参照を読めない",
	registry_not_allowed: "対象外のレジストリ",
};

export const ERROR_REASONS: Record<CheckError, string> = {
	unauthorized: "認証が必要か、見つからない",
	not_found: "レジストリに見つからない",
	rate_limited: "レジストリの回数制限",
	realm_not_allowed: "token の発行元が対象外",
	no_platform: "この arch のイメージが無い",
	ambiguous_platform: "arch を決められない",
	http: "レジストリの応答が不正",
	network: "レジストリに届かない",
};

export const checkKey = (ref: string, arch: string) => `${ref}\n${arch}`;
export const manifestKey = (repo: string, digest: string, arch: string) =>
	`${repo}\n${digest}\n${arch}`;

export type JudgeInput = {
	image: string;
	image_id: string;
	repo_digests: readonly string[];
};

export type Lookups = {
	checks: ReadonlyMap<string, ImageCheck>;
	manifests: ReadonlyMap<string, ManifestPlatform>;
};

function unknown(
	reason: string,
	checkedAt: string | null = null,
): ContainerUpdate {
	return { status: "unknown", reason, checked_at: checkedAt };
}

export function judge(
	item: JudgeInput,
	arch: string,
	{ checks, manifests }: Lookups,
	now: Date,
): ContainerUpdate {
	const p = parseRef(item.image);
	if (!p.ok) return unknown(REF_REASONS[p.problem]);
	if (item.repo_digests.length === 0) return unknown("ローカルでビルド");
	const local = sameRepoDigests(item.repo_digests, p.registry, p.repo);
	if (local.size === 0) return unknown("取得元が違う");

	const row = checks.get(checkKey(p.ref, arch));
	const errorReason = row?.error ? ERROR_REASONS[row.error] : null;
	if (!row?.headDigest || !row.headAt) {
		return errorReason
			? unknown(errorReason, row?.checkedAt ?? null)
			: { status: "pending", reason: null, checked_at: null };
	}

	const stale =
		row.error !== null ||
		now.getTime() - Date.parse(row.headAt) > STALE_CHECK_MS;
	const result = (status: "latest" | "available"): ContainerUpdate => ({
		status,
		reason: stale && errorReason ? errorReason : null,
		checked_at: stale ? row.headAt : null,
	});

	if (local.has(row.headDigest)) return result("latest");

	// 今のタグの digest について、その arch の manifest が分かっていなければ、最新とは言えない(B1)。
	if (row.platformOf !== row.headDigest || !row.platformDigest) {
		return errorReason
			? unknown(errorReason, row.checkedAt)
			: { status: "pending", reason: null, checked_at: null };
	}
	if (local.has(row.platformDigest)) return result("latest");

	// 手元の digest の、同じ arch の manifest と比べる(index だけが変わった場合を最新にする)。
	let known = false;
	let allGone = true;
	for (const d of local) {
		const m = manifests.get(manifestKey(`${p.registry}/${p.repo}`, d, arch));
		if (!m) {
			allGone = false;
			continue;
		}
		if (m.status === "ok" && m.platformDigest) {
			known = true;
			allGone = false;
			if (m.platformDigest === row.platformDigest) return result("latest");
		} else if (m.status !== "not_found") {
			allGone = false;
		}
	}
	if (known) return result("available");

	// 手元の digest がレジストリから消えた。従来の保存方式(image_id が config の digest)なら config で比べる。
	if (allGone && !local.has(item.image_id) && row.configDigest) {
		return result(row.configDigest === item.image_id ? "latest" : "available");
	}
	if (!allGone) {
		return errorReason
			? unknown(errorReason, row.checkedAt)
			: { status: "pending", reason: null, checked_at: null };
	}
	return unknown("手元のイメージの情報がレジストリに無い", row.checkedAt);
}
