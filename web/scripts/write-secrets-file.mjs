// デプロイの workflow で、Worker の Secret を wrangler deploy --secrets-file 用の JSON に書く。
// 値は GitHub の Environment の Secret から環境変数で受け取り、ログに出さない。
// 初回のデプロイでは、Worker が無いので wrangler secret put が使えず、この形でしか渡せない。
import { writeFileSync } from "node:fs";

// wrangler.jsonc の secrets.required と同じ名前。
const NAMES = ["ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "OPERATOR_EMAILS"];
// 任意の Secret。組ごとに、全部を設定するか、全部を空にする。空なら渡さない。
// wrangler は渡さなかった Secret を消さないので、やめるときは docs/deploy.md の手順で消す。
const OPTIONAL_GROUPS = [
	["DOCKERHUB_USERNAME", "DOCKERHUB_TOKEN"],
	["GH_RELEASES_TOKEN"],
	["DISCORD_WEBHOOK_URL"],
];

const value = (n) => (process.env[n] ?? "").trim();

const out = process.argv[2];
if (!out) {
	console.error("使い方: node scripts/write-secrets-file.mjs <出力先>");
	process.exit(1);
}
const missing = NAMES.filter((n) => !value(n));
if (missing.length > 0) {
	console.error(`次の Secret が空です: ${missing.join(", ")}`);
	process.exit(1);
}
const names = [...NAMES];
for (const group of OPTIONAL_GROUPS) {
	const set = group.filter((n) => value(n));
	if (set.length === 0) continue;
	if (set.length < group.length) {
		const empty = group.filter((n) => !value(n));
		console.error(
			`次の Secret は組で設定します。空のもの: ${empty.join(", ")}(使わないなら ${set.join(", ")} も消す)`,
		);
		process.exit(1);
	}
	names.push(...group);
}
const secrets = Object.fromEntries(names.map((n) => [n, value(n)]));
writeFileSync(out, JSON.stringify(secrets), { mode: 0o600 });
console.log(`Secret を ${names.length} 個書きました: ${names.join(", ")}`);
