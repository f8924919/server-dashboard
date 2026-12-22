/**
 * イメージの参照(コンテナの `image`)を、レジストリに問い合わせる形に正規化する。
 * payload の値は信頼できない入力なので、OCI の文法と、問い合わせてよいレジストリの一覧で絞る
 * (docs/spec/ingest-api.md の「コンテナの更新の判定」)。
 */

/** 問い合わせてよいレジストリ。api は API を送るホスト、tokenHost は token の発行元として認めるホスト。 */
export const REGISTRIES = {
	"docker.io": { api: "registry-1.docker.io", tokenHost: "auth.docker.io" },
	"ghcr.io": { api: "ghcr.io", tokenHost: "ghcr.io" },
	"lscr.io": { api: "lscr.io", tokenHost: "ghcr.io" },
} as const;

export type Registry = keyof typeof REGISTRIES;

/** Docker Hub の別名。 */
const DOCKER_HUB_ALIASES = new Set(["docker.io", "index.docker.io"]);

const COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const REPO_RE = new RegExp(`^${COMPONENT}(?:/${COMPONENT})*$`);
export const TAG_RE = /^[\w][\w.-]{0,127}$/;
const MAX_REPO = 255;

export type RefProblem =
	| "untagged" // タグが外れ、イメージ ID だけが残っている
	| "digest_pinned" // digest を指定しているので、タグが動かない
	| "invalid" // 文法に合わない
	| "registry_not_allowed"; // 一覧に無いレジストリ

export type ParsedRef =
	| {
			ok: true;
			registry: Registry;
			repo: string;
			tag: string;
			/** 正規化した参照。image_checks の鍵。 */
			ref: string;
	  }
	| { ok: false; problem: RefProblem };

export function parseRef(image: string): ParsedRef {
	if (/^sha256:[0-9a-f]+$/.test(image))
		return { ok: false, problem: "untagged" };
	if (image.includes("@")) return { ok: false, problem: "digest_pinned" };

	const slash = image.indexOf("/");
	const first = slash < 0 ? "" : image.slice(0, slash);
	let host: string;
	let path: string;
	if (
		slash >= 0 &&
		(first.includes(".") || first.includes(":") || first === "localhost")
	) {
		host = first.toLowerCase();
		path = image.slice(slash + 1);
	} else {
		host = "docker.io";
		path = image;
	}

	let tag = "latest";
	const colon = path.lastIndexOf(":");
	if (colon >= 0) {
		tag = path.slice(colon + 1);
		path = path.slice(0, colon);
	}

	if (DOCKER_HUB_ALIASES.has(host)) {
		host = "docker.io";
		if (!path.includes("/")) path = `library/${path}`;
	}
	if (path.length > MAX_REPO || !REPO_RE.test(path) || !TAG_RE.test(tag)) {
		return { ok: false, problem: "invalid" };
	}
	if (!Object.hasOwn(REGISTRIES, host)) {
		return { ok: false, problem: "registry_not_allowed" };
	}
	const registry = host as Registry;
	return {
		ok: true,
		registry,
		repo: path,
		tag,
		ref: `${registry}/${path}:${tag}`,
	};
}

export const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * `repo_digests` から、問い合わせる参照と同じリポジトリの digest だけを取り出す。
 * 名前の部分も parseRef と同じ規則で正規化する(`nginx@...` と `docker.io/library/nginx@...` は同じ)。
 */
export function sameRepoDigests(
	repoDigests: readonly string[],
	registry: Registry,
	repo: string,
): Set<string> {
	const out = new Set<string>();
	for (const d of repoDigests) {
		const at = d.lastIndexOf("@");
		if (at <= 0) continue;
		const digest = d.slice(at + 1);
		if (!DIGEST_RE.test(digest)) continue;
		const p = parseRef(d.slice(0, at));
		if (p.ok && p.registry === registry && p.repo === repo) out.add(digest);
	}
	return out;
}
