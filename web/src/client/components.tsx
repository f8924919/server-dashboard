import type { ServerStatus } from "../shared/api";

const STATUS_LABEL: Record<ServerStatus, { icon: string; label: string }> = {
	online: { icon: "●", label: "Online" },
	stale: { icon: "▲", label: "Stale" },
	never: { icon: "○", label: "未受信" },
};

export function StatusBadge({ status }: { status: ServerStatus }) {
	const s = STATUS_LABEL[status];
	return (
		<span className={`status status-${status}`}>
			<span aria-hidden="true">{s.icon}</span> {s.label}
		</span>
	);
}

/** 使用率のメーター。値の文字を必ず添え、色だけで程度を伝えない。 */
export function Meter({
	label,
	value,
	detail,
}: {
	label: string;
	/** 0〜1。null は値なし。 */
	value: number | null;
	detail?: string;
}) {
	if (value === null) {
		return (
			<div className="meter">
				<span className="meter-label">{label}</span>
				<span className="meter-value muted">—</span>
			</div>
		);
	}
	const v = Math.min(Math.max(value, 0), 1);
	const level = v >= 0.9 ? "critical" : v >= 0.8 ? "warning" : "normal";
	const pct = Math.round(v * 100);
	return (
		<div className="meter">
			<span className="meter-label">{label}</span>
			{/* 値は右の文字で伝える。棒は見た目の補助なので支援技術からは隠す。 */}
			<span className={`meter-bar meter-${level}`} aria-hidden="true">
				<span className="meter-fill" style={{ width: `${pct}%` }} />
			</span>
			<span className="meter-value">
				{level !== "normal" && (
					<span className={`meter-icon meter-icon-${level}`} aria-hidden="true">
						{level === "critical" ? "◆" : "▲"}{" "}
					</span>
				)}
				{pct}%{detail && <span className="muted"> {detail}</span>}
			</span>
		</div>
	);
}

export function RebootFlag({ value }: { value: boolean | null }) {
	if (value === true) {
		return (
			<span className="flag flag-serious">
				<span aria-hidden="true">⟳</span> 要再起動
			</span>
		);
	}
	if (value === null) return <span className="flag">再起動: 不明</span>;
	return null;
}

export function ErrorFlag({ count }: { count: number }) {
	if (count === 0) return null;
	return (
		<span className="flag flag-warning">
			<span aria-hidden="true">!</span> 収集エラー {count} 件
		</span>
	);
}
