import { env } from "cloudflare:workers";
import {
	createLocalJWKSet,
	exportJWK,
	generateKeyPair,
	type JWTPayload,
	type KeyObject,
	SignJWT,
} from "jose";
import { createApp } from "../src/worker/app";

export const TEAM = env.ACCESS_TEAM_DOMAIN;
export const AUD = env.ACCESS_AUD;
export const ISSUER = `https://${TEAM}`;

type CryptoKeyLike = CryptoKey | KeyObject;

export type Keys = {
	trusted: CryptoKeyLike;
	other: CryptoKeyLike;
	jwks: ReturnType<typeof createLocalJWKSet>;
};

export async function makeKeys(): Promise<Keys> {
	const trusted = await generateKeyPair("RS256", { extractable: true });
	const other = await generateKeyPair("RS256", { extractable: true });
	const jwk = {
		...(await exportJWK(trusted.publicKey)),
		kid: "trusted",
		alg: "RS256",
	};
	const jwks = createLocalJWKSet({ keys: [jwk] });
	return { trusted: trusted.privateKey, other: other.privateKey, jwks };
}

export function testApp(keys: Keys) {
	return createApp({ getKey: () => keys.jwks });
}

type SignOptions = {
	key?: CryptoKeyLike;
	kid?: string;
	issuer?: string;
	audience?: string;
	expiresIn?: string | number;
	notBefore?: string | number;
};

export async function sign(
	keys: Keys,
	claims: JWTPayload,
	opts: SignOptions = {},
) {
	const jwt = new SignJWT(claims)
		.setProtectedHeader({ alg: "RS256", kid: opts.kid ?? "trusted" })
		.setIssuedAt()
		.setIssuer(opts.issuer ?? ISSUER)
		.setAudience(opts.audience ?? AUD)
		.setExpirationTime(opts.expiresIn ?? "5m");
	if (opts.notBefore !== undefined) jwt.setNotBefore(opts.notBefore);
	return jwt.sign(opts.key ?? keys.trusted);
}

export const userClaims = {
	email: "owner@example.com",
	sub: "user-1",
	type: "app",
};
/** vitest.config.ts の OPERATOR_EMAILS に無い利用者。 */
export const viewerClaims = {
	email: "viewer@example.com",
	sub: "user-2",
	type: "app",
};
export const serviceClaims = (clientId: string) => ({
	common_name: clientId,
	sub: "",
	type: "app",
});

export async function insertServer(
	id: string,
	clientId: string,
	enabled = true,
) {
	await env.DB.prepare(
		"INSERT INTO servers (id, display_name, access_client_id, enabled, created_at) VALUES (?, ?, ?, ?, ?)",
	)
		.bind(id, `server ${id}`, clientId, enabled ? 1 : 0, "2026-12-17T00:00:00Z")
		.run();
}
