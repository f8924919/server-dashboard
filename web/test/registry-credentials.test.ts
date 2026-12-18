import { afterEach, describe, expect, it, vi } from "vitest";
import { registryCredentials } from "../src/worker/registry/credentials";

describe("registryCredentials", () => {
	afterEach(() => vi.restoreAllMocks());

	it("どちらも無ければ匿名で、警告しない", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		expect(registryCredentials({})).toEqual({});
		expect(
			registryCredentials({ DOCKERHUB_USERNAME: " ", DOCKERHUB_TOKEN: "" }),
		).toEqual({});
		expect(warn).not.toHaveBeenCalled();
	});

	it("両方あれば docker.io にだけ使う。前後の空白は除く", () => {
		expect(
			registryCredentials({
				DOCKERHUB_USERNAME: " me ",
				DOCKERHUB_TOKEN: "dckr_pat_x\n",
			}),
		).toEqual({ "docker.io": { username: "me", password: "dckr_pat_x" } });
	});

	for (const [name, env] of [
		["user だけ", { DOCKERHUB_USERNAME: "me" }],
		["token だけ", { DOCKERHUB_TOKEN: "secret-1" }],
		["user に :", { DOCKERHUB_USERNAME: "m:e", DOCKERHUB_TOKEN: "secret-1" }],
		["途中に空白", { DOCKERHUB_USERNAME: "me", DOCKERHUB_TOKEN: "sec ret-1" }],
		["ASCII 以外", { DOCKERHUB_USERNAME: "me", DOCKERHUB_TOKEN: "sécret-1" }],
	] as const) {
		it(`${name}なら、値を出さずに警告して匿名`, () => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			expect(registryCredentials(env)).toEqual({});
			expect(warn).toHaveBeenCalledTimes(1);
			expect(JSON.stringify(warn.mock.calls)).not.toMatch(
				/secret|sec ret|sécret|m:e/,
			);
		});
	}
});
