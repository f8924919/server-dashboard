/** 通知の選択と状態(docs/spec/notifications.md)。Worker と画面で使う。 */

/** サーバーごとの、通知するもの。no_stale は Stale 以外。 */
export const NOTIFY_CHOICES = ["all", "no_stale", "off"] as const;
export type NotifyChoice = (typeof NOTIFY_CHOICES)[number];

export const NOTIFY_CHOICE_LABELS: Record<NotifyChoice, string> = {
	all: "すべて",
	no_stale: "Stale 以外",
	off: "送らない",
};

/** 送れなかった理由。 */
export const NOTIFY_ERRORS = [
	"rejected",
	"unauthorized",
	"not_found",
	"rate_limited",
	"http",
	"network",
	"timeout",
] as const;
export type NotifyError = (typeof NOTIFY_ERRORS)[number];

const ERROR_LABELS: Record<NotifyError, string> = {
	rejected: "Discord が内容を拒んだ",
	unauthorized: "Webhook の URL が違う",
	not_found: "Webhook が消えたか、URL が違う",
	rate_limited: "Discord に、送る間隔をあけるよう求められた",
	http: "Discord がエラーを返した",
	network: "Discord につながらなかった",
	timeout: "Discord から時間内に応答が無かった",
};

/** GET /api/settings/notify の応答。Webhook の URL は返さない。 */
export type NotifyStatusResponse = {
	webhook: "none" | "invalid" | "ok";
	/** 今の Webhook で動いた記録。まだ動いていなければ null。 */
	state: {
		last_run_at: string;
		last_sent_at: string | null;
		error: NotifyError | null;
		unconfirmed: number;
		next_send_at: string | null;
		blocked: boolean;
	} | null;
};

/** 10 分ごとの Cron が、これより長く動いていなければ、止まっているとみなす。 */
const RUN_LATE_MS = 30 * 60 * 1000;
/** 送っている途中を、記録の失敗と見分ける時間。 */
const SENDING_MS = 60 * 1000;

export type NotifySummary = {
	level: "ok" | "idle" | "warning";
	title: string;
	detail: string;
};

/** 画面に出す、通知の今の状態。 */
export function summarizeNotify(
	{ webhook, state }: NotifyStatusResponse,
	now: number,
): NotifySummary {
	const warning = (title: string, detail: string): NotifySummary => ({
		level: "warning",
		title,
		detail,
	});
	if (webhook === "none") {
		return {
			level: "idle",
			title: "未設定",
			detail: "Webhook を設定するまで、何も送りません(docs/deploy.md)。",
		};
	}
	if (webhook === "invalid") {
		return warning(
			"Webhook の URL の形が不正",
			"何も送っていません。Secret に URL の全体を入れ直してください(docs/deploy.md)。",
		);
	}
	if (!state) {
		return {
			level: "idle",
			title: "始まるのを待っています",
			detail: "10 分ほどで、「通知を始めました」が届きます。",
		};
	}
	const sinceRun = now - Date.parse(state.last_run_at);
	if (sinceRun > RUN_LATE_MS) {
		return warning(
			"10 分ごとの確認が動いていない",
			"通知は届きません。Workers のログを見てください。",
		);
	}
	const reason = state.error && ERROR_LABELS[state.error];
	if (state.blocked) {
		return warning(
			`送れない: ${reason ?? "Webhook を使えない"}`,
			"Webhook を作り直して、URL を差し替えるまで送りません(docs/deploy.md)。",
		);
	}
	if (reason) {
		const waiting =
			state.next_send_at !== null && Date.parse(state.next_send_at) > now;
		return warning(
			`最後の送信に失敗: ${reason}`,
			waiting
				? "間隔をあけて、送り直します。"
				: "伝える変化が残っていれば、次の回に送り直します。",
		);
	}
	if (state.unconfirmed > 0 && sinceRun > SENDING_MS) {
		return warning(
			"送った結果を記録できていない",
			"同じ通知が重なって届くことがあります。",
		);
	}
	return { level: "ok", title: "動いています", detail: "" };
}
