/** Discord の Webhook への送信。URL は token を含む秘密なので、ログにも戻り値にも入れない。 */
import type { NotifyError } from "../../shared/notify";
import type { Fetcher } from "../registry/client";

const REQUEST_TIMEOUT_MS = 10_000;
/** 429 で待つ時間の上限。 */
const MAX_RETRY_AFTER_SEC = 24 * 60 * 60;
/** 埋め込み(リンクの展開)を出さない。 */
const SUPPRESS_EMBEDS = 1 << 2;

const WEBHOOK_RE =
	/^https:\/\/discord\.com\/api\/webhooks\/\d{1,25}\/[A-Za-z0-9_-]{1,200}$/;

export type Webhook =
	{ kind: "none" } | { kind: "invalid" } | { kind: "ok"; url: string };

/** 任意の Secret DISCORD_WEBHOOK_URL を読む。ほかの宛先に送らないよう、形を確かめる。 */
export function readWebhook(raw: string | undefined): Webhook {
	const url = (raw ?? "").trim();
	if (url === "") return { kind: "none" };
	return WEBHOOK_RE.test(url) ? { kind: "ok", url } : { kind: "invalid" };
}

/** URL を残さずに、変わったかを見るための値。 */
export async function fingerprint(url: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(url),
	);
	return [...new Uint8Array(digest).slice(0, 8)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

export type SendResult =
	| { kind: "sent" }
	/** 届いていない。blocked は、この URL ではもう送れない。 */
	| {
			kind: "failed";
			error: NotifyError;
			retryAfterSec?: number;
			blocked?: true;
	  }
	/** 届いたか分からない。 */
	| { kind: "unknown"; error: NotifyError };

export async function send(
	fetcher: Fetcher,
	url: string,
	content: string,
): Promise<SendResult> {
	let res: Response;
	try {
		res = await fetcher(
			// wait が無いと、保存に失敗しても成功に見える。
			new Request(`${url}?wait=true`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					// Discord の文書が求める形。
					"user-agent":
						"DiscordBot (https://github.com/f8924919/server-dashboard, 1)",
				},
				body: JSON.stringify({
					content,
					allowed_mentions: { parse: [] },
					flags: SUPPRESS_EMBEDS,
				}),
				redirect: "manual",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			}),
		);
	} catch (e) {
		// 文言には URL が入り得るので、名前だけで分ける。
		const timeout = e instanceof Error && e.name === "TimeoutError";
		return { kind: "unknown", error: timeout ? "timeout" : "network" };
	}
	await res.body?.cancel().catch(() => {});
	if (res.ok) return { kind: "sent" };
	switch (res.status) {
		case 400:
			return { kind: "failed", error: "rejected" };
		case 401:
			return { kind: "failed", error: "unauthorized", blocked: true };
		case 404:
			return { kind: "failed", error: "not_found", blocked: true };
		case 429: {
			const sec = Number(res.headers.get("retry-after"));
			return {
				kind: "failed",
				error: "rate_limited",
				retryAfterSec:
					Number.isFinite(sec) && sec > 0
						? Math.min(sec, MAX_RETRY_AFTER_SEC)
						: 0,
			};
		}
		default:
			return { kind: "failed", error: "http" };
	}
}
