import { describe, expect, it } from "vitest";
import { parseRef, sameRepoDigests } from "../src/worker/registry/ref";

describe("parseRef", () => {
	const ok: [string, string][] = [
		["nginx", "docker.io/library/nginx:latest"],
		["nginx:1.27", "docker.io/library/nginx:1.27"],
		["grafana/grafana:11.0.0", "docker.io/grafana/grafana:11.0.0"],
		["docker.io/nginx", "docker.io/library/nginx:latest"],
		["index.docker.io/library/nginx:alpine", "docker.io/library/nginx:alpine"],
		["ghcr.io/example/app:1.4", "ghcr.io/example/app:1.4"],
		["ghcr.io/example/team/app", "ghcr.io/example/team/app:latest"],
		["lscr.io/linuxserver/app:latest", "lscr.io/linuxserver/app:latest"],
		["GHCR.IO/example/app", "ghcr.io/example/app:latest"],
	];
	for (const [image, ref] of ok) {
		it(`${image} → ${ref}`, () => {
			const p = parseRef(image);
			expect(p.ok && p.ref).toBe(ref);
		});
	}

	const bad: [string, string][] = [
		["sha256:0123abcd", "untagged"],
		["nginx@sha256:0123", "digest_pinned"],
		["nginx:1.27@sha256:0123", "digest_pinned"],
		["quay.io/example/app:1", "registry_not_allowed"],
		["localhost:5000/app", "registry_not_allowed"],
		["registry.example.com:5000/app:1", "registry_not_allowed"],
		["Nginx", "invalid"], // 名前に大文字は使えない
		["ghcr.io/example/../../x", "invalid"],
		["ghcr.io/example/app?x=1", "invalid"],
		["ghcr.io/example/app:", "invalid"],
		["ghcr.io/example/app:-bad", "invalid"],
		["ghcr.io/", "invalid"],
		[`ghcr.io/${"a".repeat(256)}`, "invalid"],
		["", "invalid"],
	];
	for (const [image, problem] of bad) {
		it(`${JSON.stringify(image.slice(0, 40))} は ${problem}`, () => {
			const p = parseRef(image);
			expect(p.ok ? "ok" : p.problem).toBe(problem);
		});
	}
});

describe("sameRepoDigests", () => {
	const d1 = `sha256:${"a".repeat(64)}`;
	const d2 = `sha256:${"b".repeat(64)}`;
	const d3 = `sha256:${"c".repeat(64)}`;
	it("名前を正規化して、同じリポジトリの digest だけを取る", () => {
		const got = sameRepoDigests(
			[
				`nginx@${d1}`,
				`docker.io/library/nginx@${d2}`,
				`ghcr.io/me/nginx@${d3}`, // 取得元が違う
				"broken",
				"nginx@sha256:short",
			],
			"docker.io",
			"library/nginx",
		);
		expect([...got]).toEqual([d1, d2]);
	});
});
