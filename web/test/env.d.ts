declare namespace Cloudflare {
	interface Env {
		TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
	}
}

/** Vite の `?raw` の import(テストで設定ファイルを文字列として読む)。 */
declare module "*?raw" {
	const content: string;
	export default content;
}
