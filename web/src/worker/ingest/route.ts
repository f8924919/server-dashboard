import type { Context } from "hono";
import type { AuthVariables } from "../auth";
import { ingestV1, LIMITS } from "./schema";
import { storeIngest } from "./store";

type IngestContext = Context<{ Bindings: Env; Variables: AuthVariables }>;

export const NEXT_INTERVAL_SEC = 300;

/** 本文を上限まで読む。超えたら null。Content-Length が無い・偽りの場合も実際の大きさで止める。 */
async function readLimited(
	req: Request,
	limit: number,
): Promise<Uint8Array | null> {
	if (!req.body) return new Uint8Array();
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > limit) {
			await reader.cancel();
			return null;
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

export async function handleIngest(c: IngestContext) {
	const contentType = c.req.header("Content-Type") ?? "";
	if (contentType.split(";")[0]?.trim().toLowerCase() !== "application/json") {
		return c.json({ error: "unsupported_media_type" }, 415);
	}

	const declared = c.req.header("Content-Length");
	if (declared !== undefined && Number(declared) > LIMITS.maxBodyBytes) {
		return c.json({ error: "payload_too_large" }, 413);
	}
	const body = await readLimited(c.req.raw, LIMITS.maxBodyBytes);
	if (body === null) return c.json({ error: "payload_too_large" }, 413);

	let json: unknown;
	try {
		json = JSON.parse(
			new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body),
		);
	} catch {
		return c.json({ error: "invalid_json" }, 400);
	}

	if (
		typeof json !== "object" ||
		json === null ||
		(json as { schema_version?: unknown }).schema_version !== 1
	) {
		return c.json({ error: "unsupported_schema_version" }, 400);
	}

	const parsed = ingestV1.safeParse(json);
	if (!parsed.success) {
		const issues = parsed.error.issues.slice(0, LIMITS.maxIssues).map((i) => ({
			path: i.path.join("."),
			message: i.message,
		}));
		return c.json({ error: "invalid_payload", issues }, 400);
	}

	await storeIngest(c.env.DB, c.get("server").id, parsed.data, new Date());
	return c.json({
		accepted: true,
		next_interval_sec: NEXT_INTERVAL_SEC,
		commands: [],
	});
}
