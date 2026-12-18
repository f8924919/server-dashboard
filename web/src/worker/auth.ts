import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { createMiddleware } from "hono/factory";
import {
	createRemoteJWKSet,
	type JWTPayload,
	type JWTVerifyGetKey,
	jwtVerify,
} from "jose";
import { type Server, servers } from "./db/schema";

/** Access を通った主体。ブラウザの利用者か、サーバーの Service Token か。 */
export type Principal =
	{ kind: "user"; email: string } | { kind: "service"; clientId: string };

export type Role = "viewer" | "operator";

/** 鍵の取得方法。本番は Access の公開鍵(JWKS)、テストはテスト内で作った鍵。 */
export type KeyResolver = (teamDomain: string) => JWTVerifyGetKey;

export type AuthVariables = {
	principal: Principal;
	server: Server;
};

type AuthEnv = { Bindings: Env; Variables: AuthVariables };

/** ACCESS_TEAM_DOMAIN は、スキームや / を含まないホスト名だけ(通常は `<team>.cloudflareaccess.com`)。 */
const HOSTNAME =
	/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export function jwksUrl(teamDomain: string): URL {
	return new URL(`https://${teamDomain}/cdn-cgi/access/certs`);
}

const remoteKeySets = new Map<string, JWTVerifyGetKey>();

/** 本番の鍵の取得。isolate の中で JWKS をキャッシュする。 */
export const remoteKeyResolver: KeyResolver = (teamDomain) => {
	let keySet = remoteKeySets.get(teamDomain);
	if (!keySet) {
		keySet = createRemoteJWKSet(jwksUrl(teamDomain));
		remoteKeySets.set(teamDomain, keySet);
	}
	return keySet;
};

export function principalOf(payload: JWTPayload): Principal | null {
	const { email, common_name: commonName } = payload as JWTPayload & {
		email?: unknown;
		common_name?: unknown;
	};
	if (typeof email === "string" && email !== "") return { kind: "user", email };
	if (typeof commonName === "string" && commonName !== "")
		return { kind: "service", clientId: commonName };
	return null;
}

/**
 * 役割の判定はここだけで行う。Secret の OPERATOR_EMAILS(カンマ区切り)にある email なら operator。
 * 大文字小文字と前後の空白は無視する。未設定や空なら全員 viewer(変更できない側に倒す)。
 */
export function roleOf(
	principal: Extract<Principal, { kind: "user" }>,
	operatorEmails: string | undefined,
): Role {
	const email = principal.email.trim().toLowerCase();
	const operators = (operatorEmails ?? "")
		.split(",")
		.map((e) => e.trim().toLowerCase())
		.filter((e) => e !== "");
	return operators.includes(email) ? "operator" : "viewer";
}

/** すべての要求で Access の JWT を検証する。設定が無ければ通さない。 */
export function accessAuth(getKey: KeyResolver) {
	return createMiddleware<AuthEnv>(async (c, next) => {
		const teamDomain = c.env.ACCESS_TEAM_DOMAIN;
		const audience = c.env.ACCESS_AUD;
		if (!teamDomain || !HOSTNAME.test(teamDomain) || !audience) {
			console.error(
				"Access の設定(ACCESS_TEAM_DOMAIN、ACCESS_AUD)が無いか、形が正しくない",
			);
			return c.json({ error: "misconfigured" }, 500);
		}

		const token = c.req.header("Cf-Access-Jwt-Assertion");
		if (!token) return c.json({ error: "unauthenticated" }, 401);

		let payload: JWTPayload;
		try {
			({ payload } = await jwtVerify(token, getKey(teamDomain), {
				issuer: `https://${teamDomain}`,
				audience,
				algorithms: ["RS256"],
				requiredClaims: ["exp"],
			}));
		} catch {
			return c.json({ error: "unauthenticated" }, 401);
		}

		const principal = principalOf(payload);
		if (!principal) return c.json({ error: "unauthenticated" }, 401);

		c.set("principal", principal);
		await next();
	});
}

/** ブラウザの利用者だけを通す。 */
export const requireUser = createMiddleware<AuthEnv>(async (c, next) => {
	if (c.get("principal").kind !== "user")
		return c.json({ error: "forbidden" }, 403);
	await next();
});

/** operator の利用者だけを通す。requireUser の後に置く。 */
export const requireOperator = createMiddleware<AuthEnv>(async (c, next) => {
	const principal = c.get("principal");
	if (
		principal.kind !== "user" ||
		roleOf(principal, c.env.OPERATOR_EMAILS) !== "operator"
	)
		return c.json({ error: "forbidden" }, 403);
	await next();
});

/**
 * 設定の書き込みの、偽の要求の対策(docs/arch.md の「認証」)。Access は Cookie で通すので、
 * 別のサイトのページからの要求にも JWT が付く。自分の origin からの JSON の要求だけを通す。
 * GET などの読み取りは通す。/api/ingest には掛けない(エージェントは Origin を送らない)。
 */
export const sameOriginWrite = createMiddleware<AuthEnv>(async (c, next) => {
	const method = c.req.method;
	if (method === "GET" || method === "HEAD") return next();
	const origin = c.req.header("Origin");
	const site = c.req.header("Sec-Fetch-Site");
	const mediaType = (c.req.header("Content-Type") ?? "")
		.split(";")[0]
		?.trim()
		.toLowerCase();
	if (
		origin !== new URL(c.req.url).origin ||
		(site !== undefined && site !== "same-origin") ||
		mediaType !== "application/json"
	)
		return c.json({ error: "forbidden" }, 403);
	await next();
});

/** 登録済みで有効なサーバーの Service Token だけを通す。記録先のサーバーは、この行だけで決める。 */
export const requireServer = createMiddleware<AuthEnv>(async (c, next) => {
	const principal = c.get("principal");
	if (principal.kind !== "service") return c.json({ error: "forbidden" }, 403);

	const db = drizzle(c.env.DB);
	const [server] = await db
		.select()
		.from(servers)
		.where(
			and(
				eq(servers.accessClientId, principal.clientId),
				eq(servers.enabled, true),
			),
		)
		.limit(1);
	if (!server) {
		// 登録の誤り(Client ID の写し間違い、無効化の忘れ)に気付けるよう、Client ID だけを残す。
		// Client ID は秘密ではない(秘密は Client Secret で、Access が検証し、Worker には届かない)。
		console.warn("未登録か無効のサーバーからの取り込みを拒否した", {
			client_id: principal.clientId,
		});
		return c.json({ error: "forbidden" }, 403);
	}

	c.set("server", server);
	await next();
});
