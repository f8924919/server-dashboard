import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig(({ command }) => ({
	plugins: [
		react(),
		// dev サーバーだけ、手元で JWT を発行する入口(src/worker/dev.ts)を使う。
		// build(デプロイするもの)は wrangler.jsonc の main(src/worker/index.ts)のまま。
		cloudflare(
			command === "serve" ? { config: { main: "./src/worker/dev.ts" } } : {},
		),
	],
}));
