// 1 台が要求の枠を占めないようにする順番(docs/spec/ingest-api.md の「確認(Cron、毎時)」)。
import { describe, expect, it } from "vitest";
import { fairOrder, interleave } from "../src/worker/registry/fair";

const T0 = new Date("2026-12-25T00:41:00Z");
const item = (name: string, ...servers: string[]) => ({
	name,
	servers: new Set(servers),
});
type Item = ReturnType<typeof item>;

/** 1 つごとに cost の要求を使うとして、取り出した順。 */
function run(
	due: Item[],
	cost: (i: Item) => number = () => 1,
	opt: { now?: Date; skip?: (i: Item, out: string[]) => boolean } = {},
) {
	let used = 0;
	const out: string[] = [];
	const order = fairOrder(
		due,
		opt.now ?? T0,
		() => used,
		(i) => opt.skip?.(i, out) ?? false,
	);
	for (const i of order) {
		used += cost(i);
		out.push(i.name);
	}
	return out;
}

describe("fairOrder", () => {
	/** 先になるサーバーが入れ替わる 2 回分。 */
	const HOURS = [T0, new Date(T0.getTime() + 3600_000)];

	it("使った要求の少ないサーバーを先にし、サーバーの中の並びは守る", () => {
		const due = ["x1", "x2", "x3", "a1", "a2", "a3"].map((n) =>
			item(n, n.slice(0, 1)),
		);
		// x は 1 つで 3 つ分を使うので、a の 3 つが x2 より先になる。
		const got = HOURS.map((now) =>
			run(due, (i) => (i.name.startsWith("x") ? 3 : 1), { now }).join(" "),
		);
		expect(got.sort()).toEqual(["a1 x1 a2 a3 x2 x3", "x1 a1 a2 a3 x2 x3"]);
	});

	it("何台かで使う参照は 1 回だけ出す", () => {
		const got = run([item("s", "a", "b"), item("a1", "a"), item("b1", "b")]);
		expect([...got].sort()).toEqual(["a1", "b1", "s"]);
	});

	it("要求を送らずに終わっても、同じサーバーを続けない", () => {
		const due = ["x1", "x2", "a1"].map((n) => item(n, n.slice(0, 1)));
		const got = HOURS.map((now) => run(due, () => 0, { now }).join(" "));
		expect(got.sort()).toEqual(["a1 x1 x2", "x1 a1 x2"]);
	});

	it("先になるサーバーを毎時ずらす", () => {
		const due = [item("a1", "a"), item("b1", "b"), item("c1", "c")];
		const firsts = [0, 1, 2].map(
			(h) =>
				run(due, undefined, { now: new Date(T0.getTime() + h * 3600_000) })[0],
		);
		expect([...firsts].sort()).toEqual(["a1", "b1", "c1"]);
	});

	it("途中から外れた参照は飛ばす(回数制限のレジストリ)", () => {
		const due = [item("x1", "a"), item("x2", "a"), item("y1", "a")];
		const skip = (i: Item, out: string[]) =>
			i.name.startsWith("x") && out.includes("x1");
		expect(run(due, undefined, { skip })).toEqual(["x1", "y1"]);
	});

	it("空なら何も出さない", () => {
		expect(run([])).toEqual([]);
		expect(run([item("n")])).toEqual([]);
	});
});

describe("interleave", () => {
	it("1 つずつ順に取り、重複を除く", () => {
		expect(interleave([["a", "b", "c"], ["d"], ["b", "e"]])).toEqual([
			"a",
			"d",
			"b",
			"e",
			"c",
		]);
		expect(interleave([])).toEqual([]);
	});
});
