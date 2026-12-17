// 本番のビルドに、開発用の入口(src/worker/dev.ts)が混ざっていないことを確かめる。
// dev.ts は自前の鍵で JWT を作って Access の検証を通すので、混ざれば認証が無効になる。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const MARKER = "dev-team.invalid"; // dev.ts にだけある発行者のドメイン
const root = process.argv[2] ?? "dist";

// dev.ts の値を変えたときに、このガードが黙って効かなくならないようにする。
const devEntry = new URL("../src/worker/dev.ts", import.meta.url);
if (!readFileSync(devEntry, "utf8").includes(MARKER)) {
	console.error(
		`src/worker/dev.ts に ${MARKER} がありません。MARKER を dev.ts に合わせます。`,
	);
	process.exit(1);
}

const files = readdirSync(root, { recursive: true })
	.map(String)
	.filter((f) => /\.(m?js|json)$/.test(f));
if (!files.some((f) => /server_dashboard[\\/].*\.m?js$/.test(f))) {
	console.error(
		`Worker のビルドが ${root} にありません。先に vite build を実行します。`,
	);
	process.exit(1);
}
const hits = files.filter((f) =>
	readFileSync(join(root, f), "utf8").includes(MARKER),
);
if (hits.length > 0) {
	console.error(`開発用の入口がビルドに含まれています: ${hits.join(", ")}`);
	process.exit(1);
}
console.log(
	`ok: ${files.length} 個のファイルに開発用の入口は含まれていません。`,
);
