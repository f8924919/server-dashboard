import { useIsFetching, useQuery, useQueryClient } from "@tanstack/react-query";
import { NavLink, Route, Routes } from "react-router";
import type { MeResponse } from "../shared/api";
import { getJson } from "./api";
import { Dashboard } from "./pages/Dashboard";
import { ServerDetail } from "./pages/ServerDetail";
import { Settings } from "./pages/Settings";
import { Updates } from "./pages/Updates";

export function App() {
	return (
		<>
			<Header />
			<main>
				<Routes>
					<Route path="/" element={<Dashboard />} />
					<Route path="/servers/:id" element={<ServerDetail />} />
					<Route path="/updates" element={<Updates />} />
					<Route path="/settings" element={<Settings />} />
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
				<span className="reload-icon" aria-hidden="true">
					↻
				</span>
				<span className="reload-text">
					{fetching ? "読み込み中…" : "再読み込み"}
				</span>
			</button>
			<span className="me muted">{me.data?.email ?? ""}</span>
		</header>
	);
}
