const HOUR_MS = 60 * 60 * 1000;

/**
 * 時期の来た参照を、使った要求の数が一番少ないサーバーのものから 1 つずつ取り出す。
 * 乗っ取られた 1 台が参照を大量に送っても、ほかのサーバーの確認を止めないため。
 * 同じサーバーの中では due の並びを守る。同じ数なら、先になるサーバーを毎時ずらす。
 */
export function* fairOrder<T extends { servers: ReadonlySet<string> }>(
	due: readonly T[],
	now: Date,
	used: () => number,
	skip: (item: T) => boolean,
): Generator<T, void, void> {
	const ids = [...new Set(due.flatMap((t) => [...t.servers]))].sort();
	const turn = Math.floor(now.getTime() / HOUR_MS);
	const servers = ids.map((id, i) => ({
		id,
		order: (i + turn) % ids.length,
		spent: 0,
	}));
	const done = new Set<T>();
	const nextOf = (id: string) =>
		due.find((t) => t.servers.has(id) && !done.has(t) && !skip(t));
	for (;;) {
		servers.sort((a, b) => a.spent - b.spent || a.order - b.order);
		let picked: T | undefined;
		const server = servers.find((s) => {
			picked = nextOf(s.id);
			return picked !== undefined;
		});
		if (!server || !picked) return;
		done.add(picked);
		const before = used();
		yield picked;
		// 要求を送らずに失敗しても 1 と数え、同じサーバーが続かないようにする。
		server.spent += Math.max(1, used() - before);
	}
}

/** いくつかの並びを、1 つずつ順に取って 1 つの並びにする(重複は除く)。 */
export function interleave<T>(lists: readonly (readonly T[])[]): T[] {
	const out = new Set<T>();
	const longest = Math.max(0, ...lists.map((l) => l.length));
	for (let i = 0; i < longest; i++) {
		for (const l of lists) {
			const v = l[i];
			if (v !== undefined) out.add(v);
		}
	}
	return [...out];
}
