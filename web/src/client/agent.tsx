import type { AgentReleaseError, AgentReleaseInfo } from "../shared/api";
import { dateTime, relativeTime } from "./format";

const ERROR_TEXT: Record<AgentReleaseError, string> = {
	http: "GitHub がエラーを返した",
	rate_limited: "GitHub の回数制限",
	redirect: "リダイレクトされた",
	network: "接続できない",
	too_large: "応答が大きすぎる",
	invalid: "応答を読めない",
	auth: "GitHub がトークンを拒否",
	token_invalid: "GH_RELEASES_TOKEN の形が不正",
};

/** ダッシュボードのカードの行。新しいリリースがあるときだけ出す。 */
export function AgentLine({
	current,
	update,
}: {
	current: string;
	update: string | null;
}) {
	if (update === null) return null;
	return (
		<div className="agent-line">
			エージェント {current} → {update}
		</div>
	);
}

/** 詳細の「エージェント」の欄。 */
export function AgentFact({
	current,
	update,
	release,
}: {
	current: string;
	update: string | null;
	release: AgentReleaseInfo | null;
}) {
	return (
		<>
			{current}
			{update !== null && release?.url && (
				<>
					(
					<a href={release.url} target="_blank" rel="noopener noreferrer">
						{update}
					</a>{" "}
					あり)
				</>
			)}
			<br />
			<span className="muted">
				{release === null
					? "最新リリース: まだ確認していない"
					: release.ok_at === null
						? `最新リリース: まだ取れていない${release.error ? `(${ERROR_TEXT[release.error] ?? release.error})` : ""}`
						: `最新リリース ${release.version ?? "なし"}(確認 ${relativeTime(release.ok_at)})`}
			</span>
			{release?.stale && (
				<>
					{" "}
					<span
						className="flag flag-warning"
						title={`最後に確かめた時刻 ${dateTime(release.checked_at)}`}
					>
						<span aria-hidden="true">▲</span> 確認できていない
						{release.error && `(${ERROR_TEXT[release.error] ?? release.error})`}
					</span>
				</>
			)}
		</>
	);
}
