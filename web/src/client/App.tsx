import { useIsFetching, useQuery, useQueryClient } from "@tanstack/react-query";
import { NavLink, Route, Routes } from "react-router";
import type { MeResponse } from "../shared/api";
import { getJson } from "./api";
import { Dashboard } from "./pages/Dashboard";
import { ServerDetail } from "./pages/ServerDetail";

export function App() {
	return (
		<>
			<Header />
			<main>
				<Routes>
					<Route path="/" element={<Dashboard />} />
					<Route path="/servers/:id" element={<ServerDetail />} />
					<Route
						path="/updates"
						element={<Placeholder title="更新" what="全サーバーの更新の一覧" />}
					/>
					<Route
						path="/settings"
						element={<Placeholder title="設定" what="サーバーの登録と無効化" />}
					/>
					<Route path="*" element={<p>このページはありません。</p>} />
				</Routes>
			</main>
		</>
	);
}

function Header() {
	const me = useQuery({
		queryKey: ["me"],
		queryFn: () => getJson<MeResponse>("/api/me"),
		refetchInterval: false,
	});
	const qc = useQueryClient();
	const fetching = useIsFetching() > 0;
	return (
		<header className="header">
			<span className="app-name">server-dashboard</span>
			<nav>
				<NavLink to="/" end>
					ダッシュボード
				</NavLink>
				<NavLink to="/updates">更新</NavLink>
				<NavLink to="/settings">設定</NavLink>
			</nav>
			<button
				type="button"
				className="reload"
				onClick={() => qc.invalidateQueries()}
				disabled={fetching}
			>
				{fetching ? "読み込み中…" : "再読み込み"}
			</button>
			<span className="me muted">{me.data?.email ?? ""}</span>
		</header>
	);
}

function Placeholder({ title, what }: { title: string; what: string }) {
	return (
		<>
			<h1>{title}</h1>
			<p className="muted">{what}は、まだ作っていません。</p>
		</>
	);
}
