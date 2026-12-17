// 更新の判定の両側(docs/quality.md: 「更新あり・なし」の両側をテストする)。
import { describe, expect, it } from "vitest";
import type { ImageCheck, ManifestPlatform } from "../src/worker/db/schema";
import {
	checkKey,
	type JudgeInput,
	judge,
	manifestKey,
} from "../src/worker/registry/judge";
import { dg } from "./fake-registry";

const NOW = new Date("2026-12-17T12:00:00Z");
const RECENT = "2026-12-17T11:41:00.000Z";
const REF = "docker.io/library/nginx:latest";
const REPO = "docker.io/library/nginx";
const ARCH = "arm64";

// L: 手元の index、H: レジストリの今の index、P: arm64 の manifest、C: config
const L = dg("1");
const H = dg("2");
const P_OLD = dg("3");
const P_NEW = dg("4");
const C_OLD = dg("5");
const C_NEW = dg("6");

function item(over: Partial<JudgeInput> = {}): JudgeInput {
	return {
		image: "nginx",
		image_id: C_OLD,
		repo_digests: [`nginx@${L}`],
		...over,
	};
}

function check(over: Partial<ImageCheck> = {}): ImageCheck {
	return {
		ref: REF,
		arch: ARCH,
		headDigest: H,
		headAt: RECENT,
		platformDigest: P_NEW,
		platformOf: H,
		configDigest: null,
		checkedAt: RECENT,
		error: null,
		seenAt: RECENT,
		...over,
	};
}

function mp(
	digest: string,
	over: Partial<ManifestPlatform> = {},
): ManifestPlatform {
	return {
		repo: REPO,
		digest,
		arch: ARCH,
		status: "ok",
		platformDigest: P_OLD,
		fetchedAt: RECENT,
		seenAt: RECENT,
		...over,
	};
}

function run(
	i: JudgeInput,
	c: ImageCheck | null,
	manifests: ManifestPlatform[] = [],
) {
	return judge(
		i,
		ARCH,
		{
			checks: new Map(c ? [[checkKey(c.ref, c.arch), c]] : []),
			manifests: new Map(
				manifests.map((m) => [manifestKey(m.repo, m.digest, m.arch), m]),
			),
		},
		NOW,
	);
}

describe("最新", () => {
	it("タグの digest が手元の digest にある", () => {
		expect(run(item(), check({ headDigest: L })).status).toBe("latest");
	});
	it("arch の manifest の digest が手元にある(arch の manifest を digest で取った)", () => {
		expect(
			run(item({ repo_digests: [`nginx@${P_NEW}`] }), check()).status,
		).toBe("latest");
	});
	it("index だけが変わり、arch の manifest は同じ(従来の保存方式)", () => {
		expect(run(item(), check({ platformDigest: P_OLD }), [mp(L)]).status).toBe(
			"latest",
		);
	});
	it("index だけが変わり、arch の manifest は同じ(containerd の保存方式で image_id が index の digest)(B2)", () => {
		expect(
			run(item({ image_id: L }), check({ platformDigest: P_OLD }), [mp(L)])
				.status,
		).toBe("latest");
	});
	it("手元の digest がレジストリに無く、config が image_id と同じ", () => {
		expect(
			run(item(), check({ platformDigest: P_NEW, configDigest: C_OLD }), [
				mp(L, { status: "not_found", platformDigest: null }),
			]).status,
		).toBe("latest");
	});
});

describe("更新あり", () => {
	it("arch の manifest が変わった", () => {
		expect(run(item(), check(), [mp(L)])).toEqual({
			status: "available",
			reason: null,
			checked_at: null,
		});
	});
	it("arch の manifest が変わった(containerd の保存方式)", () => {
		expect(run(item({ image_id: L }), check(), [mp(L)]).status).toBe(
			"available",
		);
	});
	it("手元の digest がレジストリに無く、config が違う", () => {
		expect(
			run(item(), check({ configDigest: C_NEW }), [
				mp(L, { status: "not_found", platformDigest: null }),
			]).status,
		).toBe("available");
	});
	it("手元の index は単一の manifest(index でない)で、レジストリの arch の manifest と違う", () => {
		expect(run(item(), check(), [mp(L, { platformDigest: L })]).status).toBe(
			"available",
		);
	});
});

describe("最新と言えないとき(B1)", () => {
	it("タグが動いた後、arch の manifest を取れなかった(429)なら最新にしない", () => {
		// 前回は L で最新。今回 HEAD で H が分かり、GET が 429 で、arch の値は前の digest のもの。
		const c = check({
			headDigest: H,
			platformOf: L,
			platformDigest: P_OLD,
			error: "rate_limited",
		});
		const got = run(item(), c, [mp(L)]);
		expect(got.status).toBe("unknown");
		expect(got.reason).toBe("レジストリの回数制限");
	});
	it("arch の manifest がまだ無く、失敗も無ければ確認待ち", () => {
		expect(
			run(item(), check({ platformOf: null, platformDigest: null })).status,
		).toBe("pending");
	});
	it("手元の digest をまだ調べていなければ確認待ち", () => {
		expect(run(item(), check()).status).toBe("pending");
	});
	it("containerd の保存方式で手元の digest が消えていたら、config では比べない(B2)", () => {
		const got = run(item({ image_id: L }), check({ configDigest: C_OLD }), [
			mp(L, { status: "not_found", platformDigest: null }),
		]);
		expect(got.status).toBe("unknown");
	});
});

describe("評価の指摘(実装後)", () => {
	it("手元の index にその arch が無ければ、確認待ちで止まらず判定不能(C1)", () => {
		for (const status of ["no_platform", "ambiguous_platform"] as const) {
			const got = run(item({ image_id: L }), check(), [
				mp(L, { status, platformDigest: null }),
			]);
			expect(got.status, status).toBe("unknown");
		}
	});
	it("manifest の形だけが変わり、config は同じなら最新(従来の保存方式)(C4)", () => {
		expect(run(item(), check({ configDigest: C_OLD }), [mp(L)]).status).toBe(
			"latest",
		);
	});
	it("config も違えば更新あり(C4)", () => {
		expect(run(item(), check({ configDigest: C_NEW }), [mp(L)]).status).toBe(
			"available",
		);
	});
	it("調べていない手元の digest が残る間は、確認待ち(S1)", () => {
		const other = dg("e");
		expect(
			run(item({ repo_digests: [`nginx@${L}`, `nginx@${other}`] }), check(), [
				mp(L),
			]).status,
		).toBe("pending");
	});
});

describe("判定不能と確認待ち", () => {
	const cases: [string, Partial<JudgeInput>, string][] = [
		["タグが外れた", { image: `sha256:${"a".repeat(64)}` }, "タグが無い"],
		["digest 指定", { image: `nginx@${L}` }, "digest 指定"],
		["参照を読めない", { image: "Bad Name" }, "参照を読めない"],
		["対象外のレジストリ", { image: "quay.io/a/b" }, "対象外のレジストリ"],
		["ローカルでビルド", { repo_digests: [] }, "ローカルでビルド"],
		[
			"取得元が違う",
			{ repo_digests: [`ghcr.io/me/nginx@${L}`] },
			"取得元が違う",
		],
	];
	for (const [name, over, reason] of cases) {
		it(name, () => {
			expect(run(item(over), check())).toEqual({
				status: "unknown",
				reason,
				checked_at: null,
			});
		});
	}
	it("まだ確かめていない", () => {
		expect(run(item(), null).status).toBe("pending");
	});
	it("一度も成功せず、認証が必要", () => {
		expect(
			run(
				item(),
				check({ headDigest: null, headAt: null, error: "unauthorized" }),
			),
		).toEqual({
			status: "unknown",
			reason: "認証が必要か、見つからない",
			checked_at: RECENT,
		});
	});
});

describe("確認の時刻を添える", () => {
	it("24 時間より前の確認なら、時刻を添える", () => {
		const old = "2026-12-16T11:00:00.000Z";
		expect(run(item(), check({ headDigest: L, headAt: old }))).toEqual({
			status: "latest",
			reason: null,
			checked_at: old,
		});
	});
	it("最後の確認が失敗していれば、理由と時刻を添える", () => {
		expect(run(item(), check({ headDigest: L, error: "network" }))).toEqual({
			status: "latest",
			reason: "レジストリに届かない",
			checked_at: RECENT,
		});
	});
});
