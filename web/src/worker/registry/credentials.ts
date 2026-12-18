import type { Credentials } from "./client";
import type { Registry } from "./ref";

/** 任意の Secret。wrangler.jsonc の secrets.required に入れないので、型は src/worker/env.d.ts に書く。 */
export type RegistrySecrets = {
	DOCKERHUB_USERNAME?: string;
	DOCKERHUB_TOKEN?: string;
};

// Basic 認証の user と password に使える文字。user には ":" を含められない。
const USERNAME_RE = /^[\x21-\x39\x3b-\x7e]+$/;
const PASSWORD_RE = /^[\x21-\x7e]+$/;

/**
 * Secret から、レジストリごとのログインを作る。どちらも空なら匿名。
 * 片方だけ、または使えない文字を含むなら、警告して匿名にする(値はログに出さない)。
 */
export function registryCredentials(
	env: RegistrySecrets,
): Partial<Record<Registry, Credentials>> {
	const username = (env.DOCKERHUB_USERNAME ?? "").trim();
	const password = (env.DOCKERHUB_TOKEN ?? "").trim();
	if (!username && !password) return {};
	if (!USERNAME_RE.test(username) || !PASSWORD_RE.test(password)) {
		console.warn(
			"DOCKERHUB_USERNAME と DOCKERHUB_TOKEN の片方が無いか、使えない文字を含む。docker.io は匿名で取る",
		);
		return {};
	}
	return { "docker.io": { username, password } };
}
