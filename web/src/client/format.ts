// 表示用の整形。値は API の単位(秒、バイト、0〜1 の比)で受け取る。

const rtf = new Intl.RelativeTimeFormat("ja", { numeric: "auto" });
const dtf = new Intl.DateTimeFormat("ja", {
	dateStyle: "medium",
	timeStyle: "short",
});

export function relativeTime(iso: string, now: number = Date.now()): string {
	const sec = Math.round((Date.parse(iso) - now) / 1000);
	const abs = Math.abs(sec);
	if (abs < 60) return rtf.format(sec, "second");
	if (abs < 3600) return rtf.format(Math.round(sec / 60), "minute");
	if (abs < 86400) return rtf.format(Math.round(sec / 3600), "hour");
	return rtf.format(Math.round(sec / 86400), "day");
}

export function dateTime(iso: string): string {
	return dtf.format(new Date(iso));
}

export function duration(sec: number): string {
	const d = Math.floor(sec / 86400);
	const h = Math.floor((sec % 86400) / 3600);
	const m = Math.floor((sec % 3600) / 60);
	if (d > 0) return `${d}日 ${h}時間`;
	if (h > 0) return `${h}時間 ${m}分`;
	return `${m}分`;
}

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
export function bytes(n: number): string {
	let v = n;
	let i = 0;
	while (v >= 1024 && i < UNITS.length - 1) {
		v /= 1024;
		i++;
	}
	return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${UNITS[i]}`;
}

export function ratio(used: number, total: number): number | null {
	return total > 0 ? used / total : null;
}
