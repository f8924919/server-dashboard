import { Hono } from "hono";
import {
	type AuthVariables,
	accessAuth,
	type KeyResolver,
	requireServer,
	requireUser,
	roleOf,
} from "./auth";
import { handleIngest } from "./ingest/route";

export type AppOptions = { getKey: KeyResolver };

export function createApp({ getKey }: AppOptions) {
	const app = new Hono<{ Bindings: Env; Variables: AuthVariables }>();

	// 静的ファイル(SPA)も含め、すべての要求で検証する(docs/arch.md の「認証」)。
	app.use("*", accessAuth(getKey));

	const api = new Hono<{ Bindings: Env; Variables: AuthVariables }>();

	api.get("/health", requireUser, (c) => c.json({ ok: true }));

	api.get("/me", requireUser, (c) => {
		const principal = c.get("principal");
		if (principal.kind !== "user") return c.json({ error: "forbidden" }, 403);
		return c.json({ email: principal.email, role: roleOf(principal) });
	});

	// 記録先のサーバーは requireServer が認証から決める。
	api.post("/ingest", requireServer, handleIngest);

	// 子のアプリの notFound は、親の app.all("*") に負けるので、ここで受け止める。
	api.all("*", (c) => c.json({ error: "not_found" }, 404));

	app.route("/api", api);

	app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

	return app;
}
