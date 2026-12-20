// 画面から Worker の API を呼ぶ。
import type { SettingsError } from "../shared/api";

export class ApiError extends Error {
	constructor(
		message: string,
		readonly status?: number,
	) {
		super(message);
	}
}

export async function getJson<T>(path: string): Promise<T> {
	let res: Response;
	try {
		// Access のログインが切れると、ログイン画面へのリダイレクトが返る。
		// fetch では辿れないので、辿らずに検出して再読み込みを促す。
		res = await fetch(path, {
			headers: { accept: "application/json" },
			redirect: "manual",
		});
	} catch {
		throw new ApiError("サーバーに接続できませんでした。");
	}
	if (res.type === "opaqueredirect" || res.status === 401) {
		throw new ApiError(
			"ログインの期限が切れた可能性があります。ページを再読み込みしてください。",
		);
	}
	if (!res.ok) {
		throw new ApiError(`API がエラーを返しました(${res.status})。`, res.status);
	}
	try {
		return (await res.json()) as T;
	} catch {
		throw new ApiError("API の応答を読めませんでした。");
	}
}

/** 書き込みの API の失敗。body は API が返した理由(読めなければ null)。 */
export class SendError extends ApiError {
	constructor(
		message: string,
		status: number | undefined,
		readonly body: SettingsError | null,
	) {
		super(message, status);
	}
}

/**
 * JSON を送る。偽の要求の対策(docs/arch.md の「認証」)のため、同じ origin から
 * Content-Type: application/json で送る(ブラウザが Origin を付ける)。
 */
export async function sendJson<T>(
	method: "POST" | "PATCH" | "DELETE",
	path: string,
	body: unknown,
): Promise<T> {
	let res: Response;
	try {
		res = await fetch(path, {
			method,
			headers: {
				accept: "application/json",
				"content-type": "application/json",
			},
			body: JSON.stringify(body),
			redirect: "manual",
			credentials: "same-origin",
		});
	} catch {
		throw new SendError("サーバーに接続できませんでした。", undefined, null);
	}
	if (res.type === "opaqueredirect" || res.status === 401) {
		throw new SendError(
			"ログインの期限が切れた可能性があります。ページを再読み込みしてください。",
			401,
			null,
		);
	}
	let data: unknown = null;
	try {
		data = await res.json();
	} catch {
		// 本文が読めなくても、状態コードで伝える。
	}
	if (!res.ok) {
		const reason = data as SettingsError | null;
		throw new SendError(messageOf(res.status, reason), res.status, reason);
	}
	return data as T;
}

function messageOf(status: number, body: SettingsError | null): string {
	switch (body?.error) {
		case "invalid":
			return body.issues.map((i) => i.message).join(" ");
		case "conflict":
			return "この Client ID は既に登録されています(無効のサーバーも含みます)。";
		case "changed":
			return "ほかの変更と重なりました。表示を取り直したので、もう一度確かめてください。";
		case "not_found":
			return "サーバーが見つかりません。表示を取り直してください。";
		case "forbidden":
			return "変更の権限が無いか、要求が拒否されました。";
		default:
			return `API がエラーを返しました(${status})。`;
	}
}
