// 版の形のタグの比べ方(docs/spec/ingest-api.md の「新しい版のタグ」)。
import { describe, expect, it } from "vitest";
import { parseVersionTag, pickNewer } from "../src/worker/registry/version";

const newer = (current: string, ...tags: string[]) =>
	pickNewer(tags, current).newer;

describe("対象のタグ", () => {
	it.each([
		"2026.11.0",
		"v1.120.0",
		"16.4",
		"7.2-alpine",
		"1.2.3.4",
		"1.2.3-alpine3.20",
		"5.12.1-ls510",
	])("%s は対象", (t) => {
		expect(parseVersionTag(t)).not.toBeNull();
	});
	it.each([
		"latest",
		"16",
		"16-alpine",
		"v2",
		"1.2.3.4.5",
		"1.2.3-rc1",
		"1.2.3-RC.1",
		"1.2.3-beta",
		"1.2.3-nightly-alpine",
		"8.5.0RC4",
		"2025.1.0b3",
		"1.2.3-4",
		"1.2.",
		"1.1234567890",
		"version-1.2.3",
	])("%s は対象外", (t) => {
		expect(parseVersionTag(t)).toBeNull();
	});
});

describe("新しい版", () => {
	it("最大の 1 つを選ぶ。順序によらない", () => {
		const tags = ["2026.11.1", "2026.11.3", "2026.11.2"];
		expect(newer("2026.11.0", ...tags)).toBe("2026.11.3");
		expect(newer("2026.11.0", ...tags.reverse())).toBe("2026.11.3");
	});
	it("文字ではなく数で比べる", () => {
		expect(newer("1.9.0", "1.10.0", "1.8.99")).toBe("1.10.0");
		expect(newer("9.6", "10.1")).toBe("10.1");
	});
	it("メジャーの違いを区別しない", () => {
		expect(newer("2026.11.0", "2026.11.1", "2027.2.0")).toBe("2027.2.0");
	});
	it("古い版と今の版だけなら無い", () => {
		expect(pickNewer(["1.0.0", "1.1.0", "1.0.9"], "1.1.0")).toEqual({
			newer: null,
			comparable: true,
		});
	});
	it("v、数字の個数、接尾辞が違うタグとは比べない", () => {
		expect(
			pickNewer(
				["v9.0.0", "9.0", "9.0.0.0", "9.0.0-alpine", "9.0.0-rc1", "latest"],
				"1.0.0",
			),
		).toEqual({ newer: null, comparable: false });
		expect(newer("1.0.0-alpine", "2.0.0", "1.1.0-alpine")).toBe("1.1.0-alpine");
		expect(newer("v1.0.0", "2.0.0", "v1.1.0")).toBe("v1.1.0");
	});
});
