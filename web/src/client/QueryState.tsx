import type { UseQueryResult } from "@tanstack/react-query";
import { dateTime } from "./format";

/** 読み込み中と失敗の表示。失敗しても、前回のデータは呼び出し側が表示し続ける。 */
export function QueryState({
	query,
	title,
}: {
	query: UseQueryResult<unknown>;
	title: string;
}) {
	if (query.isPending) return <p className="loading">読み込み中…</p>;
	if (!query.isError) return null;
	return (
		<div className="banner" role="alert">
			{title}の取得に失敗しました: {query.error.message}
			{query.data !== undefined && query.dataUpdatedAt > 0 && (
				<>
					{" "}
					表示中のデータは{" "}
					{dateTime(new Date(query.dataUpdatedAt).toISOString())}{" "}
					の時点のものです。
				</>
			)}
		</div>
	);
}
