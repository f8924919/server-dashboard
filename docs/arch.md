# 設計

仕様は `docs/spec/`。ここには、それを実現する構成と、技術の選択の理由を書く。

## 構成

```
[サーバー]                                 [Cloudflare]
 agent (Go, systemd timer)  ── HTTPS ──▶  Access ──▶ Worker (Hono)
   apt / docker / /proc       Service Token          ├─ /api/ingest   取り込み
                                                     ├─ /api/*        画面用 API
[ブラウザ] ── Access のログイン ──────────▶           ├─ 静的ファイル (React SPA)
                                                     ├─ Cron          通知、レジストリ照合、Release の確認、古い履歴の削除
                                                     └─ D1
```

- データはエージェントから送る(push)。サーバー側で受信用のポートを開けない。
- 1 つの Worker で、API と SPA の配信と Cron を受け持つ。
- 毎時の Cron は、レジストリの照合(外への要求は最大 40 回)と、エージェントの Release の確認(GitHub の API に最大 1 回。どちらも 1 つの要求を 10 秒で打ち切る)を、互いの失敗が影響しないように並べて動かす(`web/src/worker/hourly.ts`)。その 2 つが終わってから、新しい版のタグの確認(最大 8 回)を動かす。合わせて Workers の無料プランの上限(50)に収める。Release は、最後の成功から 6 時間たったときだけ取る。任意の Secret `GH_RELEASES_TOKEN` があれば、この要求にだけ付ける(匿名の回数制限は IP ごとで、Workers の IP はほかの利用者と共有のため。`docs/deploy.md`)。値はログ、D1、API の応答に出さない。トークンの形が不正なら要求を送らず、拒まれても匿名では取り直さず、失敗の理由として画面に出す。比べる相手のリポジトリはコードの定数なので、フォークで動かしても、このリポジトリのリリースと比べる。
- 10 分ごとの Cron は、状態の変化を Discord に送る(`web/src/worker/notify/`、`docs/spec/notifications.md`)。外への要求は最大 4 回。毎時の Cron と分けたのは、そちらが外への要求の上限をほぼ使い切るため。受信のときに判定しないのは、Stale は受信では分からず、受信の CPU 時間にも余裕が無いため。

## 技術

| 層 | 選択 | 理由 |
|---|---|---|
| 実行環境 | Cloudflare Workers | Access と同じ基盤。無料枠で足りる |
| 言語 | TypeScript(strict) | Workers の標準 |
| ルーティング | Hono | 軽い。Access の JWT 検証をミドルウェアにできる |
| 画面 | React + Vite(`@cloudflare/vite-plugin` 1.x、Workers Static Assets) | 絞り込みや定期の再取得がある画面に向く。1 回のデプロイで API と一緒に出せる |
| データ取得 | TanStack Query | 60 秒ごとの再取得、失敗時に前回の値を残す、が標準でできる |
| DB | D1 + Drizzle ORM | SQLite で足りる規模。Drizzle で型とマイグレーションを管理する |
| 入力の検証 | zod | 取り込みの payload を、境界で厳密に検証する |
| JWT 検証 | jose | Access の公開鍵(JWKS)で検証する |
| テスト | Vitest + `@cloudflare/vitest-plugin`(旧 `@cloudflare/vitest-pool-workers`) | workerd とローカルの D1 で実際に動かせる |
| lint / format(TS) | Biome、tsc | 1 つのツールで lint と format を行う |
| エージェント | Go。単一のバイナリ、amd64 と arm64 | 依存なしで配れる。systemd timer で動かす |
| lint / format(Go) | gofmt、go vet、golangci-lint | Go の標準的な組み合わせ |
| エージェントの配布 | nfpm で作る `.rpm` と `.deb`(TrueNAS だけは `.tar.gz`)を GitHub Releases に置く(ビルドの証明付き) | OS のパッケージマネージャーで入れる、上げる、外すができる。自前のリポジトリは、署名の鍵を持つ重さに見合わない(サーバーは数台) |

Cloudflare の設定は `wrangler.jsonc` に書き、`wrangler` でデプロイする。`@cloudflare/vite-plugin` の 2.x(2026-12 公開)は `wrangler.jsonc` を読まず、新しい `cf` CLI 向けの `cloudflare.config.ts` を求めるので、1.x に留めている(Dependabot もメジャー更新を出さない)。移行するかは、`cf` CLI と 2.x が落ち着いてから決める。

D1、Drizzle、zod、jose は、使う段階(認証、取り込み API)で足す。

lint と format は、ツールだけ最初に決め、既定のルールで始める。個々のルールは、開発の中で引っかかったところで調整する。途中から導入すると、全ファイルが書き換わる差分が出るため、最初の雛形で入れる。

## ディレクトリ(予定)

```
web/            Worker と SPA(pnpm)
  src/worker/   Hono、API、Cron
  src/client/   React
  migrations/   D1 のマイグレーション
agent/          Go のエージェント
fixtures/       Worker と agent が共有する、取り込み API の例
docs/
```

## データ(D1、案)

| 表 | 内容 |
|---|---|
| `servers` | id、表示名、Service Token の Client ID、有効か、登録日時 |
| `snapshots` | サーバーごとの最新の状態(payload の正規化した値)、受信日時。1 サーバー 1 行 |
| `metrics` | 受信ごとのリソースの値(CPU、メモリ、ディスク)。7 日で消す |
| (`snapshots` の列) | 更新できるパッケージ。最後に集められた一覧を JSON で 1 列に置き、状態(集めた、取得失敗、未収集)と、集めた受信の時刻を別の列に置く。表に分けると、受信のたびに最大 2000 行を書き直すことになり、D1 の書き込みの量が大きくなるため |
| (`snapshots` の列) | コンテナの一覧。パッケージと同じく、最後に集められた一覧を JSON で 1 列に置き、状態と、集めた受信の時刻を別の列に置く |
| (`snapshots` の列) | スワップ、時計の同期、自動更新の設定。直近のログインとネットワークは、パッケージと同じく JSON、状態、集めた受信の時刻の 3 列ずつ。通信量の平均は、Worker が前回の値から計算して JSON に添える |
| `image_checks` | (参照, arch)ごとの、タグの digest、その arch の manifest の digest、確認の時刻と失敗の区分、最後に使われた時刻 |
| `manifest_platforms` | (リポジトリ, digest, arch)ごとの、その arch の manifest の digest。digest で取った中身は変わらないので使い回す |
| `image_tags` | 版の形のタグの参照ごとの、より新しい版のタグ、比べられるタグがあったか、一覧をどこまで読んだか、最後に読み切った時刻、確かめた時刻、失敗の区分 |
| `alerts` | 通知の対象(サーバー、種類、名前)ごとの、異常が続いているか、最後に伝えた状態、抑えた回数。外部キーにしない(この表を知らない前の版に戻したとき、サーバーの削除が失敗するため) |
| `notify_state` | 通知の Cron の状態。1 行。最後に動いた時刻、送れた時刻、まとめの日、失敗の区分 |
| (`servers` の列) | `notify`: 通知するもの(`docs/spec/notifications.md`) |
| `audit_log` | 設定の変更(将来は操作)の記録。時刻、利用者の email、操作(`server.create`、`server.update`、`server.disable`、`server.enable`、`server.delete`)、対象のサーバーの id、変わった項目の前後(JSON)。消さない。変更と同じ D1 の batch(1 つのトランザクション)で書く |

## 認証

- 画面と API: Access のアプリでホスト名全体を保護する。Worker は、静的ファイルも含むすべての要求で `Cf-Access-Jwt-Assertion` を検証する(RS256 の署名、`aud`、発行元 `https://<チームのドメイン>`、期限)。検証できなければ `401`。そのため `run_worker_first: true` にしている。
- 主体: JWT に `email` があれば利用者、無く `common_name` があればサーバー(Service Token の Client ID)。利用者向けの API はサーバーを `403`、`/api/ingest` は利用者を `403` にする。役割の判定は `roleOf` の 1 か所で、Secret `OPERATOR_EMAILS` にある email(大文字小文字と前後の空白を無視)なら `operator`、ほかは `viewer`。設定の API は `operator` だけを通す。
- 設定の書き込み(`/api/settings/*` の POST、PATCH、DELETE)は、偽の要求の対策として、`Origin` が自分の origin と一致し、`Content-Type` が `application/json` で、`Sec-Fetch-Site` があれば `same-origin` の要求だけを受け付ける。Access は Cookie で通すので、別のサイトのページからの要求にも JWT が付くため。`/api/ingest` には掛けない(エージェントは `Origin` を送らない)。
- 変更は、読んだ値と一致する行だけを書き換える。間に別の変更が入っていれば `409` にし、記録も書かない。
- Access の構成: ホスト名全体を 1 つの self-hosted のアプリで守り、ポリシーを 2 つ置く。所有者のメールを許可する Allow と、サーバーの Service Token を許可する Service Auth。AUD は 1 つ。Service Token でも画面の静的ファイルは取れるが、API は Worker が主体の種類で分ける(利用者向けの API はサーバーを `403`、`/api/ingest` は利用者を `403`)。
- 取り込み: サーバーごとに Service Token を作る。Worker は、JWT の `common_name` で `servers` の有効な行を引き、記録先はその行だけで決める。Service Token で通った要求の JWT では、`common_name` が Client ID で、`email` は無く `sub` が空(Cloudflare の文書の application token の例)。本番の初回のデプロイで、末尾の `.access` まで含めた Client ID が `common_name` に入ることを確かめた(`.access` を付けずに登録すると `403` になった)。未登録か無効の Client ID からの取り込みは、Client ID をログに残して `403`。
- `workers.dev` の経路とプレビュー URL は無効にする。
- `ACCESS_TEAM_DOMAIN`(スキームや `/` を含まないホスト名だけ。通常は `<team>.cloudflareaccess.com`)、`ACCESS_AUD`、`OPERATOR_EMAILS` は Secrets に置き、リポジトリに書かない。`ACCESS_TEAM_DOMAIN` と `ACCESS_AUD` が無いか形が違えば、すべての要求に `500` を返す。`OPERATOR_EMAILS` が無いか空なら、全員を `viewer` として扱う(設定を変えられない側に倒す)。3 つとも `secrets.required` に入れ、デプロイの workflow が毎回 GitHub の Environment `production` の Secret から渡す(`docs/deploy.md`)。
- 検証を飛ばす設定は作らない。テストは、アプリを作る関数(`createApp`)に、テスト内で作った鍵の JWKS を渡す。
- ローカルの開発: `vite.config.ts` は、開発サーバー(`vite` の `serve`)のときだけ、Worker の入口を `src/worker/dev.ts` に替える。dev.ts は起動のたびに鍵を作り、`dev@example.com` の JWT を、ヘッダーが無い要求に付けてから、本番と同じ `createApp` の検証に通す。発行元と `aud` も dev.ts の中の値(`dev-team.invalid`、`dev-aud`)で上書きするので、本物の Access の設定は使わない。
- 本番のビルドに dev.ts が混ざると、認証が無効になる。`pnpm check` の `check:no-dev-entry`(`scripts/assert-no-dev-entry.mjs`)が、ビルド結果に dev.ts だけにある文字列が無いことを確かめる。

## エージェントの実行

- 実行の形: systemd の service(1 回集めて送って終わる)と timer(5 分ごと)。結果の送信が失敗しても、次の回にまた送る(失敗した回の分は溜めない)。応答の `next_interval_sec` には従わない(ログに出すだけ)。
- 送信はリダイレクトに従わない(従うと、独自ヘッダの Service Token が転送先にも送られる)。30x は失敗として扱う。
- `ProtectHome=read-only` にする。`yes` にすると `/home` に別のマウントが重なり、ローカルの `/home` の大きさを誤って送るため。
- 実行ユーザー: 専用のローカルのシステムユーザー(例 `server-agent`)。LDAP のユーザーは使わない。Docker のあるサーバーでは、Docker の情報を読むため `docker` グループに入れる。**`docker` グループは実質 root と同じ権限**なので、エージェント自体は読み取りだけを行い、Docker API には一覧と inspect の呼び出しだけを使う。
- 置き場所: パッケージが、バイナリを `/usr/bin`、unit を `/usr/lib/systemd/system` に置き、ローカルのシステムユーザー `server-agent`(ホームは `/`、nologin)を作る。設定(送信先と Service Token)は、所有者が `/etc/server-agent/config.json` に置き、権限は 0600 で、専用ユーザーだけが読める。設定はパッケージに含めず、更新や削除で上書きも削除もしない。NFS のホームには置かない。
- TrueNAS での置き場所: 実行ファイル、unit、設定、`start.sh` を `/root/server-agent/` に置き、画面の Init Script(Post Init)が、起動のたびに unit を `/run/systemd/system` に置いて動かす。apt は使えず、`/usr` は読み取り専用で、`/etc` に足したものはアップデートで消えるため。データのプールに置かないのは、見張る相手のプールが止まると、知らせられなくなるため。unit は `/root/server-agent/` の 2 つのファイルだけを見せ、`PrivateDevices=yes` の代わりに `/dev/zfs` だけを開ける(`zfs list` が使う)。
- パッケージの情報: エージェントはパッケージのメタデータを更新しない(root が要るため)。OS 側の定期更新(Ubuntu の `apt-daily.timer`、dnf の系統の `dnf-makecache.timer`)が作ったキャッシュを読む。`checked_at` にキャッシュの時刻を入れ、古さを画面で分かるようにする。**(dnf をキャッシュだけで、root なしで読めるかは、AlmaLinux で確かめる)**
- 直近のログイン: ユーザー名と接続元の IP を D1 に置く。見られるのは Access を通った利用者だけ。送る範囲は、サーバーごとに設定の `logins` で狭められる。最新の 5 件だけを持ち、履歴は持たない。
- 待ち受けているポート: 攻撃する側にも役立つ情報なので、D1 には最新の分だけを置き、見られるのは Access を通った利用者だけ。権限を広げないため、プロセス名は集めず、socket の cgroup から unit の名前を出す。`/proc/net/tcp` は全接続を読むことになるので使わない。最初の問い合わせで、カーネルが診断用のモジュール(`tcp_diag`、`udp_diag`)を自動で読み込むことがある(`ss` を実行したときと同じ)。
- `RestrictAddressFamilies` に `AF_NETLINK` を許す。IP アドレスと、待ち受けているポートを読むため。`CapabilityBoundingSet=` が空なので、ネットワークの設定は変えられない。
- コンテナの収集: Docker Engine API(socket)を一覧と inspect だけに使う。socket の場所は設定で変えられるようにする(将来の Podman の互換 API のため)。
- 最初の導入先: ホストとパッケージは AlmaLinux、コンテナは VPS(Oracle Linux)で試す。手順を `agent/README.md` にまとめ、Ubuntu にも広げる。

## 将来の拡張に備えた点

- **サーバーへの操作**: Worker からサーバーへ接続しない。エージェントが取り込みの応答の `commands` を受け取って実行する形にする(受信用のポートが要らない)。MVP では `commands` は常に空で、エージェントも読まない。
- **権限**: 利用者の役割(`viewer`、`operator`)を判定する箇所を 1 か所(`roleOf`)にまとめる。MVP の `operator` ができるのは設定の変更だけ。
- **記録**: 設定の変更を `audit_log` に残す。操作を足すとき、同じ表に残す。
- **取り込み API の版**: `schema_version` を持ち、Worker は現在と 1 つ前を受け付ける。
- **収集する項目の追加**: エージェントの収集を、種類ごと(host、resources、packages、containers)に分け、足しやすくする。
