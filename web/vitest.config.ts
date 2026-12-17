import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
	const migrations = await readD1Migrations(
		path.join(import.meta.dirname, "migrations"),
	);
	return {
		plugins: [
			cloudflareTest({
				wrangler: { configPath: "./wrangler.jsonc" },
				miniflare: {
					// テストの値。本番の値は wrangler secret で入れる。
					bindings: {
						ACCESS_TEAM_DOMAIN: "test-team.cloudflareaccess.com",
						ACCESS_AUD: "test-aud",
						// helpers.ts の userClaims。viewerClaims の利用者は含めない。
						OPERATOR_EMAILS: " Owner@Example.com ,other@example.com",
						TEST_MIGRATIONS: migrations,
					},
				},
			}),
		],
		test: {
			include: ["test/**/*.test.ts"],
			setupFiles: ["./test/apply-migrations.ts"],
		},
	};
});
