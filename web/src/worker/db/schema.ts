import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/** 登録済みのサーバー。Access の Service Token の Client ID で、取り込みの送り手を決める。 */
export const servers = sqliteTable("servers", {
	id: text("id").primaryKey(),
	displayName: text("display_name").notNull(),
	accessClientId: text("access_client_id").notNull().unique(),
	enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
	createdAt: text("created_at").notNull(),
});

export type Server = typeof servers.$inferSelect;
