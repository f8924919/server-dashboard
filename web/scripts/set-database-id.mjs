// デプロイの workflow で、wrangler.jsonc の仮の D1 の id を本番の id に置き換える。
// 本番の id は環境固有の値なので、リポジトリに書かず、GitHub の Environment の Secret から渡す。
// 値はログに出さない。
import { readFileSync, writeFileSync } from "node:fs";

const PLACEHOLDER = "00000000-0000-0000-0000-000000000000";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// 前後の空白は拒否する。整えた値を使うと、wrangler が出す id が Secret の値と一致せず、
// GitHub のマスクが効かなくなるため。念のため、使う値そのものもマスクに足す。
const id = process.env.D1_DATABASE_ID ?? "";
if (!UUID.test(id) || id === PLACEHOLDER) {
	console.error(
		"D1_DATABASE_ID が無いか、D1 の id の形(前後に空白の無い、小文字の UUID)ではありません。",
	);
	process.exit(1);
}
if (process.env.GITHUB_ACTIONS === "true") console.log(`::add-mask::${id}`);

const path = new URL("../wrangler.jsonc", import.meta.url);
const text = readFileSync(path, "utf8");
const count = text.split(`"${PLACEHOLDER}"`).length - 1;
if (count !== 1) {
	console.error(
		`wrangler.jsonc に仮の id がちょうど 1 つあるはずが、${count} 個でした。`,
	);
	process.exit(1);
}
writeFileSync(path, text.replace(`"${PLACEHOLDER}"`, `"${id}"`));
console.log("wrangler.jsonc の D1 の id を置き換えました。");
