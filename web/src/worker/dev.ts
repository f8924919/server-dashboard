// 手元の開発(pnpm dev)専用の入口。本番にはデプロイしない。
// vite.config.ts が dev サーバーのときだけ main をこのファイルにする。build では使わない。
//
// 本番と同じ検証(accessAuth)を通すため、起動ごとに鍵を作り、その鍵で署名した JWT を
// Cf-Access-Jwt-Assertion に入れてからアプリに渡す。検証を飛ばしているのではなく、
// Access の代わりに、手元だけで JWT を発行している。
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createApp } from "./app";

export const DEV_TEAM_DOMAIN = "dev-team.invalid";
export const DEV_AUD = "dev-aud";
export const DEV_EMAIL = "dev@example.com";

async function init() {
	const { publicKey, privateKey } = await generateKeyPair("RS256", {
		extractable: true,
	});
	const jwk = { ...(await exportJWK(publicKey)), kid: "dev", alg: "RS256" };
	const jwks = createLocalJWKSet({ keys: [jwk] });
	const app = createApp({ getKey: () => jwks });
	const sign = () =>
		new SignJWT({ email: DEV_EMAIL, type: "app" })
			.setProtectedHeader({ alg: "RS256", kid: "dev" })
			.setIssuedAt()
			.setIssuer(`https://${DEV_TEAM_DOMAIN}`)
			.setAudience(DEV_AUD)
			.setExpirationTime("5m")
			.sign(privateKey);
	return { app, sign };
}

let ready: ReturnType<typeof init> | undefined;

export default {
	async fetch(request, env, ctx) {
		ready ??= init();
		const { app, sign } = await ready;
		const headers = new Headers(request.headers);
		if (!headers.has("Cf-Access-Jwt-Assertion"))
			headers.set("Cf-Access-Jwt-Assertion", await sign());
		const devEnv = {
			...env,
			ACCESS_TEAM_DOMAIN: DEV_TEAM_DOMAIN,
			ACCESS_AUD: DEV_AUD,
			OPERATOR_EMAILS: DEV_EMAIL,
		};
		return app.fetch(new Request(request, { headers }), devEnv, ctx);
	},
} satisfies ExportedHandler<Env>;
