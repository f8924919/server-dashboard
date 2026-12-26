/**
 * コンテナごとの更新の判定(docs/spec/ingest-api.md の「判定(読むとき)」)。保存はせず、API で読むときに行う。
 */
import type { ContainerUpdate } from "../../shared/api";
import type {
	CheckError,
	ImageCheck,
	ImageTag,
	ManifestPlatform,
	TagCheckError,
} from "../db/schema";
import {
	type ParsedRef,
	parseRef,
	type RefProblem,
	sameRepoDigests,
} from "./ref";
import { parseVersionTag, type VersionTag } from "./version";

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

const TAG_REASONS: Record<TagCheckError, string> = {
	...ERROR_REASONS,
	incomplete: "タグの一覧を読んでいる途中",
};

/** 新しい版のタグを、これより前にしか確かめられていなければ、未確認とする。 */
export const STALE_TAGS_MS = 3 * 24 * 60 * 60 * 1000;

export const checkKey = (ref: string, arch: string) => `${ref}\n${arch}`;
export const manifestKey = (repo: string, digest: string, arch: string) =>
	`${repo}\n${digest}\n${arch}`;

export type JudgeInput = {
	image: string;
	image_id: string;
	repo_digests: readonly string[];
	/** 詳細を取れなかった(docs/spec/ingest-api.md)。 */
	incomplete?: boolean | undefined;
};

export type Lookups = {
	checks: ReadonlyMap<string, ImageCheck>;
	manifests: ReadonlyMap<string, ManifestPlatform>;
	/** 正規化した参照 → 新しい版のタグ */
	tags: ReadonlyMap<string, ImageTag>;
};

/** 同じタグの中での判定。新しい版のタグは judge で添える。 */
type DigestResult = Omit<ContainerUpdate, "newer" | "newer_note">;

function unknown(
	reason: string,
	checkedAt: string | null = null,
): DigestResult {
	return { status: "unknown", reason, checked_at: checkedAt };
}

export function judge(
	item: JudgeInput,
	arch: string,
	lookups: Lookups,
	now: Date,
): ContainerUpdate {
	const none = { newer: null, newer_note: null };
	// image も、一覧から取った値だと、タグでなくイメージ ID のことがあるので、先に見る。
	if (item.incomplete && item.repo_digests.length === 0)
		return { ...unknown("詳細を取れなかった"), ...none };
	const p = parseRef(item.image);
	if (!p.ok) return { ...unknown(REF_REASONS[p.problem]), ...none };
	if (item.repo_digests.length === 0)
		return { ...unknown("ローカルでビルド"), ...none };
	const local = sameRepoDigests(item.repo_digests, p.registry, p.repo);
	if (local.size === 0) return { ...unknown("取得元が違う"), ...none };

	const result = judgeDigest(item, p, local, arch, lookups, now);
	const version = parseVersionTag(p.tag);
	if (!version) return { ...result, ...none };
	const row = lookups.tags.get(p.ref);
	if (!row) {
		// 同じタグの確認ができていない間は、タグの一覧も調べない。その理由は result が示すか、ここで添える。
		const waiting = result.status === "latest" || result.status === "available";
		return {
			...result,
			newer: null,
			newer_note: waiting ? (result.reason ?? "確認待ち") : null,
		};
	}
	return {
		...result,
		newer: row.newer,
		newer_note: tagsNote(row, version, now),
	};
}

/** 一番新しい版を確かめられていない理由。確かめられていれば null。 */
function tagsNote(
	row: ImageTag,
	version: VersionTag,
	now: Date,
): string | null {
	if (!row.okAt || now.getTime() - Date.parse(row.okAt) > STALE_TAGS_MS) {
		return row.error ? TAG_REASONS[row.error] : "確認が古い";
	}
	if (!row.comparable) return "比べられるタグが無い";
	return version.suffixHasNumber ? "接尾辞の違う版は比べていない" : null;
}

/** 同じタグの新しいイメージがあるか(仕様の「判定(読むとき)」の表の、「取得元が違う」より下)。 */
function judgeDigest(
	item: JudgeInput,
	p: Extract<ParsedRef, { ok: true }>,
	local: ReadonlySet<string>,
	arch: string,
	{ checks, manifests }: Lookups,
	now: Date,
): DigestResult {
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
	const result = (status: "latest" | "available"): DigestResult => ({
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
	let unchecked = 0;
	let differs = false;
	for (const d of local) {
		const m = manifests.get(manifestKey(`${p.registry}/${p.repo}`, d, arch));
		if (!m) unchecked++;
		else if (m.status === "ok" && m.platformDigest) {
			if (m.platformDigest === row.platformDigest) return result("latest");
			differs = true;
		}
		// not_found、no_platform、ambiguous_platform は、比べる材料にならない
	}
	// 調べていない手元の digest が残る間は、決めない(別の digest が同じ中身を指すことがある)。
	if (unchecked > 0) {
		return errorReason
			? unknown(errorReason, row.checkedAt)
			: { status: "pending", reason: null, checked_at: null };
	}
	// 従来の保存方式(image_id が config の digest)なら、config で中身を比べる。
	// manifest の形だけが変わった(media type の変換、圧縮の違いなど)場合を最新にする。
	const configComparable = !local.has(item.image_id) && row.configDigest;
	if (configComparable) {
		return result(row.configDigest === item.image_id ? "latest" : "available");
	}
	if (differs) return result("available");
	return unknown("手元のイメージの情報がレジストリに無い", row.checkedAt);
}
