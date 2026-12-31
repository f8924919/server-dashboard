/**
 * 設定の API(docs/spec/screens.md の ④、docs/arch.md の「認証」)。operator だけが使う。
 * 変更は、記録(audit_log)と同じ batch(1 つのトランザクション)で書く。
 */
import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { z } from "zod";
import type {
	SettingsError,
	SettingsServer,
	SettingsServersResponse,
} from "../../shared/api";
import {
	NOTIFY_CHOICES,
	type NotifyChoice,
	type NotifyStatusResponse,
} from "../../shared/notify";
import {
	type AuthVariables,
	requireOperator,
	requireUser,
	sameOriginWrite,
} from "../auth";
import {
	type AuditAction,
	notifyState,
	servers,
	snapshots,
} from "../db/schema";
import { fingerprint, readWebhook } from "../notify/discord";

const displayName = z
	.string()
	.trim()
	.min(1, "表示名を入力してください")
	.max(64, "表示名は 64 文字までです")
	.refine((s) => !/\p{Cc}/u.test(s), "表示名に制御文字は使えません");

const accessClientId = z
	.string()
	.trim()
	.regex(
		/^[A-Za-z0-9._-]{1,128}$/,
		"Client ID は英数字と . _ - の 1〜128 文字です",
	)
	// Access の Client ID は `<英数字>.access` の形。末尾の付け忘れは、取り込みが黙って 403 になる。
	.refine(
		(s) => s.length > ".access".length && s.endsWith(".access"),
		"Client ID は末尾の .access まで含めて入力してください",
	);

export const createInput = z.strictObject({
	display_name: displayName,
	access_client_id: accessClientId,
});

export const patchInput = z
	.strictObject({
		display_name: displayName.optional(),
		access_client_id: accessClientId.optional(),
		enabled: z.boolean().optional(),
		notify: z.enum(NOTIFY_CHOICES).optional(),
	})
	.refine(
		(v) => Object.values(v).some((x) => x !== undefined),
		"変更する項目がありません",
	);

/** サーバーの行のうち、設定で変えられる値。 */
export type ServerValues = {
	display_name: string;
	access_client_id: string;
	enabled: boolean;
	notify: NotifyChoice;
};

type AuditRow = {
	action: AuditAction;
	before: Partial<ServerValues> | null;
	after: Partial<ServerValues>;
};

export type ServerChange =
	| { kind: "create"; id: string; values: ServerValues }
	| { kind: "update"; id: string; before: ServerValues; after: ServerValues };

/** 前後の値から、記録の行を作る。変わった項目が無ければ空。 */
export function auditRows(change: ServerChange): AuditRow[] {
	if (change.kind === "create") {
		return [{ action: "server.create", before: null, after: change.values }];
	}
	const { before, after } = change;
	const rows: AuditRow[] = [];
	const keys = (["display_name", "access_client_id", "notify"] as const).filter(
		(k) => before[k] !== after[k],
	);
	if (keys.length > 0) {
		const pick = (v: ServerValues): Partial<ServerValues> =>
			Object.fromEntries(keys.map((k) => [k, v[k]]));
		rows.push({
			action: "server.update",
			before: pick(before),
			after: pick(after),
		});
	}
	if (before.enabled !== after.enabled) {
		rows.push({
			action: after.enabled ? "server.enable" : "server.disable",
			before: { enabled: before.enabled },
			after: { enabled: after.enabled },
		});
	}
	return rows;
}

/**
 * 変更と記録を 1 つの batch で書く。どれかの文が失敗すれば(Client ID の UNIQUE など)、
 * D1 は batch 全体を戻し、例外を投げる。update は、読んだ値(before)と一致する行だけを書き換え、
 * 記録は書き換えた行があったときだけ足す。戻り値は、書き換えた servers の行の数(0 なら同時の変更)。
 */
export async function applyServerChange(
	d1: D1Database,
	change: ServerChange,
	actor: string,
	now: Date,
): Promise<number> {
	const at = now.toISOString();
	const rows = auditRows(change);
	const head =
		change.kind === "create"
			? d1
					.prepare(
						"INSERT INTO servers (id, display_name, access_client_id, enabled, notify, created_at) VALUES (?, ?, ?, ?, ?, ?)",
					)
					.bind(
						change.id,
						change.values.display_name,
						change.values.access_client_id,
						change.values.enabled ? 1 : 0,
						change.values.notify,
						at,
					)
			: d1
					.prepare(
						`UPDATE servers SET display_name = ?, access_client_id = ?, enabled = ?, notify = ?
						 WHERE id = ? AND display_name = ? AND access_client_id = ? AND enabled = ? AND notify = ?`,
					)
					.bind(
						change.after.display_name,
						change.after.access_client_id,
						change.after.enabled ? 1 : 0,
						change.after.notify,
						change.id,
						change.before.display_name,
						change.before.access_client_id,
						change.before.enabled ? 1 : 0,
						change.before.notify,
					);
	// changes() は直前の文が変えた行の数。head が 0 行なら最初の記録も 0 行になり、後の記録も続かない。
	const audits = rows.map((r) =>
		d1
			.prepare(
				"INSERT INTO audit_log (at, actor, action, target_id, detail) SELECT ?, ?, ?, ?, ? WHERE changes() = 1",
			)
			.bind(
				at,
				actor,
				r.action,
				change.id,
				JSON.stringify({ before: r.before, after: r.after }),
			),
	);
	const [result] = await d1.batch([head, ...audits]);
	return result?.meta.changes ?? 0;
}

export const deleteInput = z.strictObject({});

/**
 * 無効のサーバーを、snapshot、metrics、alerts ごと消し、記録を足す。1 つの batch(トランザクション)で行う。
 * どの文も「その id の行が、読んだ値(before)のまま無効で残っている」ことを条件にする。
 * 外部キーのため子の行を先に消す。戻り値は、消した servers の行の数(0 なら同時の変更)。
 */
export async function applyServerDelete(
	d1: D1Database,
	id: string,
	before: Omit<ServerValues, "enabled">,
	actor: string,
	now: Date,
): Promise<number> {
	const still =
		"SELECT 1 FROM servers WHERE id = ? AND enabled = 0 AND display_name = ? AND access_client_id = ? AND notify = ?";
	const key = [
		id,
		before.display_name,
		before.access_client_id,
		before.notify,
	] as const;
	const detail = JSON.stringify({
		before: { ...before, enabled: false },
		after: null,
	});
	const results = await d1.batch([
		d1
			.prepare(`DELETE FROM alerts WHERE server_id = ? AND EXISTS (${still})`)
			.bind(id, ...key),
		d1
			.prepare(`DELETE FROM metrics WHERE server_id = ? AND EXISTS (${still})`)
			.bind(id, ...key),
		d1
			.prepare(
				`DELETE FROM snapshots WHERE server_id = ? AND EXISTS (${still})`,
			)
			.bind(id, ...key),
		d1
			.prepare(
				"DELETE FROM servers WHERE id = ? AND enabled = 0 AND display_name = ? AND access_client_id = ? AND notify = ?",
			)
			.bind(...key),
		// changes() は直前の文(servers の DELETE)が消した行の数。
		d1
			.prepare(
				"INSERT INTO audit_log (at, actor, action, target_id, detail) SELECT ?, ?, 'server.delete', ?, ? WHERE changes() = 1",
			)
			.bind(now.toISOString(), actor, id, detail),
	]);
	return results[3]?.meta.changes ?? 0;
}

const isUniqueClientId = (e: unknown) =>
	e instanceof Error &&
	e.message.includes("UNIQUE constraint failed: servers.access_client_id");

async function listSettingsServers(
	d1: D1Database,
): Promise<SettingsServersResponse> {
	const rows = await drizzle(d1)
		.select({
			id: servers.id,
			display_name: servers.displayName,
			access_client_id: servers.accessClientId,
			enabled: servers.enabled,
			notify: servers.notify,
			created_at: servers.createdAt,
			last_received_at: snapshots.receivedAt,
		})
		.from(servers)
		.leftJoin(snapshots, eq(snapshots.serverId, servers.id))
		.orderBy(asc(servers.displayName), asc(servers.id));
	return { servers: rows };
}

/** 通知の状態。Webhook の URL とその指紋は返さない。 */
async function notifyStatus(
	d1: D1Database,
	rawWebhook: string | undefined,
): Promise<NotifyStatusResponse> {
	const webhook = readWebhook(rawWebhook);
	if (webhook.kind !== "ok") return { webhook: webhook.kind, state: null };
	const [row] = await drizzle(d1).select().from(notifyState);
	// 差し替える前の URL の記録は、今の状態として見せない。
	if (!row || row.webhook !== (await fingerprint(webhook.url)))
		return { webhook: "ok", state: null };
	return {
		webhook: "ok",
		state: {
			last_run_at: row.lastRunAt,
			last_sent_at: row.lastSentAt,
			error: row.error,
			unconfirmed: row.unconfirmed,
			next_send_at: row.nextSendAt,
			blocked: row.blocked,
		},
	};
}

async function findServer(
	d1: D1Database,
	id: string,
): Promise<SettingsServer | undefined> {
	const { servers: list } = await listSettingsServers(d1);
	return list.find((s) => s.id === id);
}

async function clientIdTaken(d1: D1Database, clientId: string, exceptId = "") {
	const row = await d1
		.prepare("SELECT 1 FROM servers WHERE access_client_id = ? AND id != ?")
		.bind(clientId, exceptId)
		.first();
	return row !== null;
}

function invalid(error: z.ZodError): SettingsError {
	return {
		error: "invalid",
		issues: error.issues.map((i) => ({
			field: i.path.join(".") || "_",
			message: i.message,
		})),
	};
}

const conflict: SettingsError = {
	error: "conflict",
	field: "access_client_id",
};

async function readJson(req: Request): Promise<unknown> {
	try {
		return await req.json();
	} catch {
		return undefined;
	}
}

type SettingsEnv = { Bindings: Env; Variables: AuthVariables };

export function settingsRoutes() {
	const r = new Hono<SettingsEnv>();
	// 順: 利用者か、operator か、偽の要求でないか、の後に入力を読む。
	r.use("*", requireUser, requireOperator, sameOriginWrite);

	r.get("/servers", async (c) => c.json(await listSettingsServers(c.env.DB)));

	r.get("/notify", async (c) =>
		c.json(await notifyStatus(c.env.DB, c.env.DISCORD_WEBHOOK_URL)),
	);

	r.post("/servers", async (c) => {
		const parsed = createInput.safeParse(await readJson(c.req.raw));
		if (!parsed.success) return c.json(invalid(parsed.error), 400);
		const values = {
			...parsed.data,
			enabled: true,
			notify: "all",
		} satisfies ServerValues;
		if (await clientIdTaken(c.env.DB, values.access_client_id))
			return c.json(conflict, 409);
		const id = crypto.randomUUID();
		const actor = principalEmail(c.get("principal"));
		try {
			await applyServerChange(
				c.env.DB,
				{ kind: "create", id, values },
				actor,
				new Date(),
			);
		} catch (e) {
			if (isUniqueClientId(e)) return c.json(conflict, 409);
			throw e;
		}
		return c.json(await findServer(c.env.DB, id), 201);
	});

	r.patch("/servers/:id", async (c) => {
		const id = c.req.param("id");
		const parsed = patchInput.safeParse(await readJson(c.req.raw));
		if (!parsed.success) return c.json(invalid(parsed.error), 400);
		const current = await findServer(c.env.DB, id);
		if (!current) return c.json({ error: "not_found" }, 404);
		const before: ServerValues = {
			display_name: current.display_name,
			access_client_id: current.access_client_id,
			enabled: current.enabled,
			notify: current.notify,
		};
		const after: ServerValues = {
			display_name: parsed.data.display_name ?? before.display_name,
			access_client_id: parsed.data.access_client_id ?? before.access_client_id,
			enabled: parsed.data.enabled ?? before.enabled,
			notify: parsed.data.notify ?? before.notify,
		};
		const change: ServerChange = { kind: "update", id, before, after };
		if (auditRows(change).length === 0) return c.json(current);
		if (
			after.access_client_id !== before.access_client_id &&
			(await clientIdTaken(c.env.DB, after.access_client_id, id))
		)
			return c.json(conflict, 409);
		let changed: number;
		try {
			changed = await applyServerChange(
				c.env.DB,
				change,
				principalEmail(c.get("principal")),
				new Date(),
			);
		} catch (e) {
			if (isUniqueClientId(e)) return c.json(conflict, 409);
			throw e;
		}
		if (changed === 0) return c.json({ error: "changed" }, 409);
		return c.json(await findServer(c.env.DB, id));
	});

	r.delete("/servers/:id", async (c) => {
		const id = c.req.param("id");
		const parsed = deleteInput.safeParse(await readJson(c.req.raw));
		if (!parsed.success) return c.json(invalid(parsed.error), 400);
		const current = await findServer(c.env.DB, id);
		if (!current) return c.json({ error: "not_found" }, 404);
		const deleted = await applyServerDelete(
			c.env.DB,
			id,
			{
				display_name: current.display_name,
				access_client_id: current.access_client_id,
				notify: current.notify,
			},
			principalEmail(c.get("principal")),
			new Date(),
		);
		// 有効なサーバー(先に無効化する)と、読んだ後に変わったサーバーは消さず、同じ理由を返す。
		if (deleted === 0) return c.json({ error: "changed" }, 409);
		return c.json({ deleted: true });
	});

	return r;
}

function principalEmail(p: AuthVariables["principal"]): string {
	// requireUser を通った後なので、利用者のはず。
	return p.kind === "user" ? p.email : "";
}
