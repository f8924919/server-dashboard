import { describe, expect, it } from "vitest";
import { CLIENT_ID_HINT, clientIdHint } from "../src/shared/clientId";

describe("clientIdHint", () => {
	it("よくある形と空なら警告しない", () => {
		expect(clientIdHint("e367826f93b8d71185e03fe518aff3b4.access")).toBeNull();
		expect(
			clientIdHint("  e367826f93b8d71185e03fe518aff3b4.access "),
		).toBeNull();
		expect(clientIdHint("")).toBeNull();
		expect(clientIdHint("  ")).toBeNull();
	});

	for (const [name, s] of [
		["余計な文字が 1 つ", "e367826f93b8d71185e03fe518aff3b4x.access"],
		["16 進の文字が 1 つ多い", "e367826f93b8d71185e03fe518aff3b4a.access"],
		["1 文字足りない", "e367826f93b8d71185e03fe518aff3b.access"],
		["大文字", "E367826F93B8D71185E03FE518AFF3B4.access"],
		["16 進でない文字", "g367826f93b8d71185e03fe518aff3b4.access"],
		[".access が無い", "e367826f93b8d71185e03fe518aff3b4"],
		["Secret を貼った", "cfast_abcdefghijklmnopqrstuvwxyz0123456789ABCD1234"],
	] as const) {
		it(`${name}なら警告する`, () => {
			expect(clientIdHint(s)).toBe(CLIENT_ID_HINT);
		});
	}
});
