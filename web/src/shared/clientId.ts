/**
 * Service Token の Client ID のよくある形。Cloudflare の文書は形を決めておらず、例を示すだけなので、
 * 保存は止めず、手で打ち間違えた疑いの警告にだけ使う(docs/spec/screens.md の ④)。
 */
const TYPICAL_CLIENT_ID = /^[0-9a-f]{32}\.access$/;

export const CLIENT_ID_HINT =
	"よくある形(小文字の 16 進 32 文字と .access)と違います。Cloudflare の画面からコピーして貼ったか確かめてください(このまま保存もできます)。";

/** 警告の文。空か、よくある形なら null。 */
export function clientIdHint(raw: string): string | null {
	const s = raw.trim();
	if (s === "" || TYPICAL_CLIENT_ID.test(s)) return null;
	return CLIENT_ID_HINT;
}
