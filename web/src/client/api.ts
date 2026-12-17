// 画面から Worker の API を呼ぶ。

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
