// デプロイの workflow で、Worker の Secret を wrangler deploy --secrets-file 用の JSON に書く。
// 値は GitHub の Environment の Secret から環境変数で受け取り、ログに出さない。
// 初回のデプロイでは、Worker が無いので wrangler secret put が使えず、この形でしか渡せない。
import { writeFileSync } from "node:fs";

// wrangler.jsonc の secrets.required と同じ名前。
const NAMES = ["ACCESS_TEAM_DOMAIN", "ACCESS_AUD", "OPERATOR_EMAILS"];

const out = process.argv[2];
if (!out) {
	console.error("使い方: node scripts/write-secrets-file.mjs <出力先>");
	process.exit(1);
}
const missing = NAMES.filter((n) => !(process.env[n] ?? "").trim());
if (missing.length > 0) {
	console.error(`次の Secret が空です: ${missing.join(", ")}`);
	process.exit(1);
}
const secrets = Object.fromEntries(
	NAMES.map((n) => [n, (process.env[n] ?? "").trim()]),
);
writeFileSync(out, JSON.stringify(secrets), { mode: 0o600 });
console.log(`Secret を ${NAMES.length} 個書きました: ${NAMES.join(", ")}`);
