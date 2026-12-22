/**
 * 版の形のタグの読み方と比べ方(docs/spec/ingest-api.md の「新しい版のタグ」)。
 */

const VERSION_RE = /^(v?)(\d{1,9}(?:\.\d{1,9}){1,3})(-[A-Za-z][\w.-]*)?$/;
const PRERELEASE_RE =
	/^-(?:rc|alpha|beta|dev|pre|nightly|snapshot|next|canary)/i;

export type VersionTag = {
	/** v の有無、数字の個数、接尾辞。これが同じタグだけを比べる。 */
	shape: string;
	numbers: number[];
	/** 先頭の v。無ければ空。 */
	prefix: string;
	/** 接尾辞に数字がある(-alpine3.20、-ls510 など)。接尾辞ごと変わる新しい版は、見つけられない。 */
	suffixHasNumber: boolean;
};

/** 版を固定したタグとして比べられる形なら読む。latest、数字 1 個、開発版などは null。 */
export function parseVersionTag(tag: string): VersionTag | null {
	const m = VERSION_RE.exec(tag);
	if (!m) return null;
	const [, prefix = "", digits = "", suffix = ""] = m;
	if (PRERELEASE_RE.test(suffix)) return null;
	const numbers = digits.split(".").map(Number);
	return {
		shape: `${prefix}\n${numbers.length}\n${suffix}`,
		numbers,
		prefix,
		suffixHasNumber: /\d/.test(suffix),
	};
}

/** 数字を左から比べる。同じ形どうしで使う。 */
export function compareNumbers(
	a: readonly number[],
	b: readonly number[],
): number {
	for (let i = 0; i < a.length; i++) {
		const d = (a[i] ?? 0) - (b[i] ?? 0);
		if (d !== 0) return d;
	}
	return 0;
}

/** tags のうち current と同じ形のものから、current より新しい最大の版を選ぶ。 */
export function pickNewer(
	tags: Iterable<string>,
	current: string,
): { newer: string | null; comparable: boolean } {
	const cur = parseVersionTag(current);
	let newer: string | null = null;
	let comparable = false;
	if (!cur) return { newer, comparable };
	let best = cur.numbers;
	for (const t of tags) {
		if (t === current) continue;
		const v = parseVersionTag(t);
		if (v?.shape !== cur.shape) continue;
		comparable = true;
		if (compareNumbers(v.numbers, best) > 0) {
			best = v.numbers;
			newer = t;
		}
	}
	return { newer, comparable };
}
