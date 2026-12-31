import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import type {
	MeResponse,
	ServerCreateInput,
	ServerPatchInput,
	SettingsServer,
	SettingsServersResponse,
} from "../../shared/api";
import { clientIdHint } from "../../shared/clientId";
import {
	NOTIFY_CHOICE_LABELS,
	NOTIFY_CHOICES,
	type NotifyChoice,
	type NotifyStatusResponse,
	summarizeNotify,
} from "../../shared/notify";
import { getJson, sendJson } from "../api";
import { dateTime, relativeTime } from "../format";
import { QueryState } from "../QueryState";

const SERVERS_KEY = ["settings-servers"];

/** 設定を変えたら、サーバーを表示するほかの画面のデータも取り直す。 */
function useRefreshAfterChange() {
	const qc = useQueryClient();
	return () =>
		Promise.all(
			[SERVERS_KEY, ["servers"], ["updates"]].map((queryKey) =>
				qc.invalidateQueries({ queryKey }),
			),
		);
}

export function Settings() {
	const me = useQuery({
		queryKey: ["me"],
		queryFn: () => getJson<MeResponse>("/api/me"),
		refetchInterval: false,
	});
	const operator = me.data?.role === "operator";
	const q = useQuery({
		queryKey: SERVERS_KEY,
		queryFn: () => getJson<SettingsServersResponse>("/api/settings/servers"),
		enabled: operator,
	});

	return (
		<>
			<h1>設定</h1>
			<QueryState query={me} title="利用者の情報" />
			{me.data && !operator && (
				<p className="muted">設定を変える権限がありません。</p>
			)}
			{operator && (
				<>
					<QueryState query={q} title="サーバーの一覧" />
					{q.data && <ServerTable servers={q.data.servers} />}
					<NotifyStatus />
					<RegisterForm />
					<TokenSteps />
				</>
			)}
		</>
	);
}

function ServerTable({ servers }: { servers: SettingsServer[] }) {
	if (servers.length === 0) {
		return <p className="empty">登録されたサーバーがありません。</p>;
	}
	return (
		<section>
			<h2>サーバー</h2>
			<div className="table-wrap">
				<table className="settings-table">
					<thead>
						<tr>
							<th>表示名</th>
							<th>Client ID</th>
							<th>状態</th>
							<th>通知</th>
							<th>登録日時</th>
							<th>最終受信</th>
							<th>操作</th>
						</tr>
					</thead>
					<tbody>
						{servers.map((s) => (
							<ServerRow key={s.id} server={s} />
						))}
					</tbody>
				</table>
			</div>
		</section>
	);
}

function ServerRow({ server: s }: { server: SettingsServer }) {
	const [editing, setEditing] = useState(false);
	const [name, setName] = useState(s.display_name);
	const [clientId, setClientId] = useState(s.access_client_id);
	const [notify, setNotify] = useState(s.notify);
	const refresh = useRefreshAfterChange();
	const m = useMutation({
		mutationFn: (body: ServerPatchInput) =>
			sendJson<SettingsServer>(
				"PATCH",
				`/api/settings/servers/${encodeURIComponent(s.id)}`,
				body,
			),
		onSuccess: () => setEditing(false),
		onSettled: refresh,
	});

	const startEdit = () => {
		setName(s.display_name);
		setClientId(s.access_client_id);
		setNotify(s.notify);
		m.reset();
		del.reset();
		setEditing(true);
	};

	const save = (e: FormEvent) => {
		e.preventDefault();
		const body: ServerPatchInput = {};
		if (name.trim() !== s.display_name) body.display_name = name;
		if (clientId.trim() !== s.access_client_id) {
			if (
				!window.confirm(
					`Client ID を変えると、古い Service Token(${s.access_client_id})からの送信は拒否されます。変えますか?`,
				)
			)
				return;
			body.access_client_id = clientId;
		}
		if (notify !== s.notify) body.notify = notify;
		if (Object.keys(body).length === 0) {
			setEditing(false);
			return;
		}
		m.mutate(body);
	};

	const toggle = () => {
		if (
			s.enabled &&
			!window.confirm(
				`「${s.display_name}」を無効にします。以後の送信は拒否され、ダッシュボードから外れます(データは残ります)。`,
			)
		)
			return;
		del.reset();
		m.mutate({ enabled: !s.enabled });
	};

	const del = useMutation({
		mutationFn: () =>
			sendJson<{ deleted: true }>(
				"DELETE",
				`/api/settings/servers/${encodeURIComponent(s.id)}`,
				{},
			),
		onSettled: refresh,
	});
	const remove = () => {
		if (
			!window.confirm(
				`「${s.display_name}」を削除します。最後に受け取った値と推移も消え、戻せません。同じ Client ID は登録し直せます。`,
			)
		)
			return;
		m.reset();
		del.mutate();
	};
	const busy = m.isPending || del.isPending;
	const error = m.error ?? del.error;

	const formId = `edit-${s.id}`;
	return (
		<tr className={s.enabled ? undefined : "faded-row"}>
			{editing ? (
				<>
					<td>
						<input
							form={formId}
							aria-label="表示名"
							value={name}
							onChange={(e) => setName(e.target.value)}
							maxLength={64}
							required
						/>
					</td>
					<td>
						<input
							form={formId}
							aria-label="Client ID"
							className="mono"
							value={clientId}
							onChange={(e) => setClientId(e.target.value)}
							maxLength={128}
							placeholder="xxxxxxxx.access"
							required
						/>
						<ClientIdHint value={clientId} />
					</td>
				</>
			) : (
				<>
					<td>{s.display_name}</td>
					<td className="mono">{s.access_client_id}</td>
				</>
			)}
			<td>{s.enabled ? "有効" : "無効"}</td>
			<td className="notify-choice">
				{editing ? (
					<select
						form={formId}
						aria-label="通知"
						value={notify}
						onChange={(e) => setNotify(e.target.value as NotifyChoice)}
					>
						{NOTIFY_CHOICES.map((c) => (
							<option key={c} value={c}>
								{NOTIFY_CHOICE_LABELS[c]}
							</option>
						))}
					</select>
				) : (
					NOTIFY_CHOICE_LABELS[s.notify]
				)}
			</td>
			<td title={s.created_at}>{dateTime(s.created_at)}</td>
			<td title={s.last_received_at ?? undefined}>
				{s.last_received_at ? relativeTime(s.last_received_at) : "未受信"}
			</td>
			<td className="actions">
				{editing ? (
					<form id={formId} onSubmit={save}>
						<button type="submit" disabled={m.isPending}>
							保存
						</button>
						<button
							type="button"
							onClick={() => setEditing(false)}
							disabled={m.isPending}
						>
							やめる
						</button>
					</form>
				) : (
					<>
						<button type="button" onClick={startEdit} disabled={busy}>
							編集
						</button>
						<button type="button" onClick={toggle} disabled={busy}>
							{s.enabled ? "無効にする" : "有効に戻す"}
						</button>
						{!s.enabled && (
							<button type="button" onClick={remove} disabled={busy}>
								削除
							</button>
						)}
					</>
				)}
				{error && (
					<p className="form-error" role="alert">
						{error.message}
					</p>
				)}
			</td>
		</tr>
	);
}

/** Discord への通知の状態。Webhook は Secret なので、ここでは変えられない。 */
function NotifyStatus() {
	const q = useQuery({
		queryKey: ["settings-notify"],
		queryFn: () => getJson<NotifyStatusResponse>("/api/settings/notify"),
	});
	const summary = q.data && summarizeNotify(q.data, Date.now());
	const state = q.data?.state;
	return (
		<section>
			<h2>Discord への通知</h2>
			<QueryState query={q} title="通知の状態" />
			{summary && (
				<dl className="facts">
					<dt>状態</dt>
					<dd>
						{summary.level === "warning" ? (
							<strong className="notify-warning">▲ {summary.title}</strong>
						) : (
							summary.title
						)}
						{summary.detail && <div className="muted">{summary.detail}</div>}
					</dd>
					{state && (
						<>
							<dt>最後の確認</dt>
							<dd title={state.last_run_at}>
								{relativeTime(state.last_run_at)}
							</dd>
							<dt>最後に送れた時刻</dt>
							<dd title={state.last_sent_at ?? undefined}>
								{state.last_sent_at
									? `${dateTime(state.last_sent_at)}(${relativeTime(state.last_sent_at)})`
									: "まだ送っていない"}
							</dd>
						</>
					)}
				</dl>
			)}
			<p className="muted">
				サーバーごとに送るものは、上の表の「編集」で選びます。普段止めるサーバーは「Stale
				以外」にします。
			</p>
		</section>
	);
}

/** Client ID がよくある形と違うときの警告。保存は止めない。 */
function ClientIdHint({ value }: { value: string }) {
	const hint = clientIdHint(value);
	if (!hint) return null;
	return (
		<span className="field-hint" role="status">
			{hint}
		</span>
	);
}

function RegisterForm() {
	const [name, setName] = useState("");
	const [clientId, setClientId] = useState("");
	const refresh = useRefreshAfterChange();
	const m = useMutation({
		mutationFn: (body: ServerCreateInput) =>
			sendJson<SettingsServer>("POST", "/api/settings/servers", body),
		onSuccess: () => {
			setName("");
			setClientId("");
		},
		onSettled: refresh,
	});
	const submit = (e: FormEvent) => {
		e.preventDefault();
		m.mutate({ display_name: name, access_client_id: clientId });
	};
	return (
		<section>
			<h2>サーバーを登録する</h2>
			<form className="register-form" onSubmit={submit}>
				<label>
					表示名
					<input
						value={name}
						onChange={(e) => setName(e.target.value)}
						maxLength={64}
						required
					/>
				</label>
				<label>
					Service Token の Client ID
					<input
						className="mono"
						value={clientId}
						onChange={(e) => setClientId(e.target.value)}
						maxLength={128}
						placeholder="xxxxxxxx.access"
						required
					/>
					<ClientIdHint value={clientId} />
				</label>
				<button type="submit" disabled={m.isPending}>
					{m.isPending ? "登録中…" : "登録"}
				</button>
			</form>
			{m.isError && (
				<p className="form-error" role="alert">
					{m.error.message}
				</p>
			)}
			{m.isSuccess && (
				<p className="muted" role="status">
					「{m.data.display_name}」を登録しました。
				</p>
			)}
		</section>
	);
}

function TokenSteps() {
	return (
		<section>
			<h2>Service Token の用意</h2>
			<ol className="steps">
				<li>
					Cloudflare Zero Trust のダッシュボードの Access の Service Auth
					で、サーバーごとに Service Token を作る。Client Secret
					は作ったときにしか表示されないので、すぐ控える。
				</li>
				<li>
					このアプリの Access のアプリケーションの Service Auth
					のポリシーに、その Token を含める(docs/deploy.md)。
				</li>
				<li>
					上のフォームで、表示名と Client ID を登録する。Client Secret
					はここに入力しない。
				</li>
				<li>
					サーバーの <code>/etc/server-agent/</code> の設定に、Client ID と
					Client Secret を書く(手順は <code>agent/README.md</code>)。
				</li>
			</ol>
		</section>
	);
}
