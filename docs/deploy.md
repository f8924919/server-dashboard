# 本番の準備とデプロイ

初回に所有者が Cloudflare と GitHub で行う準備と、確かめ方。2 回目からは、`main` へのマージで `.github/workflows/deploy.yml` が自動で行う(`docs/workflow.md` の「デプロイ」)。

- ダッシュボードの画面の名前や場所は変わることがある。見つからなければ、項目の名前で探す。
- 値(ホスト名、ID、メールアドレス、Token)は、このリポジトリや Issue、PR、チャットに書かない。GitHub の Environment の Secret と、Cloudflare のダッシュボードにだけ置く。

## 1. Cloudflare

1. **D1 のデータベース**: Storage & Databases の D1 で、名前 `server-dashboard` のデータベースを作る。Database ID を控える(→ `D1_DATABASE_ID`)。表はデプロイの workflow がマイグレーションで作るので、ここでは作らない。
2. **Zero Trust のチームのドメイン**: Zero Trust の設定にある `<チーム名>.cloudflareaccess.com`。スキームや `/` を付けず、ホスト名だけを控える(→ `ACCESS_TEAM_DOMAIN`)。
3. **ログインの方法**: Zero Trust の Authentication で、使うログインの方法(One-time PIN か、使っている IdP)を有効にしておく。
4. **Service Token**: Access の Service Auth の Service Tokens で、確認用の Token を 1 つ作る(例の名前 `server-dashboard-test`)。Client Secret は作ったときにしか表示されないので、パスワード管理などに控える。サーバー用の Token は、手順 8(実サーバーへの導入)でサーバーごとに作る。
5. **Access のアプリ**: Access の Applications で、self-hosted のアプリを 1 つ作る(`docs/arch.md` の「認証」)。
   - ドメイン: このアプリに使うホスト名(自分のドメインのサブドメイン)。パスは指定しない(ホスト名全体を守る)。
   - ポリシー 1: Action を Allow、Include を Emails で、自分のメールアドレス。
   - ポリシー 2: Action を Service Auth、Include を Service Token で、手順 4 の Token(以後、サーバーの Token をここに足す)。
   - 作ったアプリの Application Audience (AUD) Tag を控える(→ `ACCESS_AUD`)。
   - Worker にホスト名を付ける(手順 3 の 4)より先に、このアプリを作る。
6. **API Token**: My Profile(または Account)の API Tokens で、Custom token を作る。
   - 権限: Account の Workers Scripts を Edit、Account の D1 を Edit。
   - 対象: このアカウントだけ。Zone の権限は付けない(ホスト名はダッシュボードで付けるので、デプロイでは触らない)。
   - 作った Token を控える(→ `CLOUDFLARE_API_TOKEN`)。この 2 つで足りるかは、初回のデプロイで確かめる。権限が足りないと失敗のログに出るので、出た権限だけを足す。
7. **Account ID**: ダッシュボードのアカウントのホームにある Account ID を控える(→ `CLOUDFLARE_ACCOUNT_ID`)。

## 2. GitHub

1. リポジトリの Settings の Environments で、`production` を作る。既にあれば(デプロイの workflow が先に動くと、GitHub が制限なしで作る)、開いて下の設定にする。
   - Deployment branches and tags を「Selected branches and tags」にし、`main` だけを足す。
   - 必要なら Required reviewers に自分を入れる(デプロイのたびに承認が要る)。
2. `production` の Environment secrets に、次の 6 つを入れる。Repository secrets には入れない。前後に空白や改行を入れない(`D1_DATABASE_ID` は空白があると、workflow が止める)。

| 名前 | 値 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | 1-6 の API Token |
| `CLOUDFLARE_ACCOUNT_ID` | 1-7 の Account ID |
| `D1_DATABASE_ID` | 1-1 の Database ID |
| `ACCESS_TEAM_DOMAIN` | 1-2 のチームのドメイン(ホスト名だけ) |
| `ACCESS_AUD` | 1-5 の AUD |
| `OPERATOR_EMAILS` | 設定を変えられる人のメールアドレス(カンマ区切り)。Access で許可したものと同じ |

3. 任意: Docker Hub のイメージの確認が「判定不能(レジストリの回数制限)」になるなら、下の「Docker Hub にログインする」を行う。
4. 任意: サーバーの詳細の「最新リリース」が「GitHub の回数制限」で取れないなら、下の「GitHub のトークンを付ける」を行う。
5. まだなら、`docs/workflow.md` の「リポジトリの設定」(main のルールセット、secret scanning など)も行う。

## 3. 初回のデプロイ

1. 1 と 2 を済ませてから、デプロイの workflow を含む PR をマージする(先にマージすると、Secret が無いので「Set the D1 database id」で失敗する。Cloudflare には何もしないので、準備の後に Run workflow で動かし直せばよい)。`main` への push で、Actions の「Deploy」が動く。動かなければ、Actions の「Deploy」から Run workflow で `main` を選んで動かす。
2. ログで確かめる。
   - 「Apply D1 migrations」で、`0000` から最新までが適用されている。
   - 「Deploy」で、Secret が 3 つ(`(hidden)`。Docker Hub にログインする設定を足したら 2 つ、GitHub のトークンを足したら 1 つ増える)あり、エラーなく終わる。
   - 失敗したら、ログの最後のエラーを見る(権限なら 1-6、Secret が空なら 2-2)。直してから Run workflow で動かし直す。マイグレーションは適用済みのものを飛ばすので、動かし直してよい。
3. **Access を通らない経路が無いこと**: Workers & Pages の `server-dashboard` の Settings の Domains & Routes で、workers.dev と Preview URLs が無効(Disabled)になっている。
4. **ホスト名を付ける**: Workers & Pages の `server-dashboard` の Settings の Domains & Routes で、Custom domain として 1-5 のホスト名を足す。これで初めて外から届く(前の項目のとおり、`workers.dev` とプレビューの URL は無効)。

## 4. 確かめること

1. **ログイン**: ブラウザでホスト名を開くと、Access のログイン画面になる。ログインすると、ダッシュボード(サーバー 0)が出る。
2. **ログインなし**: プライベートウィンドウで開くと、Access のログイン画面になり、アプリの中身は出ない。
3. **役割**: 設定の画面に、登録のフォームが出る。「設定を変える権限がありません」と出たら、`OPERATOR_EMAILS` とログインしたメールアドレスが合っていない。
4. **取り込み(Service Token)**: 下の「取り込みの確かめ方」。
5. **Cron**: 1 時間ほど後に、Workers の Observability で、毎時 41 分の Cron が動き、エラーが無いことを見る。CPU の時間も見る(下の「CPU 時間の見方」)。

### 取り込みの確かめ方

自分の PC の、リポジトリの直下で行う。

まず、設定の画面で、表示名 `test` と、1-4 の Token の Client ID を登録する。

次に、Client ID と Client Secret を、画面に出さずに環境変数に入れる(1 行目に Client ID、2 行目に Client Secret を貼る。`read -s` は入力を表示しない)。

```bash
read -r CF_ID && read -rs CF_SECRET && export CF_ID CF_SECRET
```

確認用の payload を送る(`<ホスト名>` は自分のもの)。最後の行に状態コードが出る。`{"accepted":true,...}` と `200` が返り、ダッシュボードに `test` が出れば成功。HTML と `302` や `403` が返ったら、Access が拒否している(Token が Service Auth のポリシーに入っていないか、Client Secret の誤り)。

```bash
curl -sS -X POST "https://<ホスト名>/api/ingest" -H "CF-Access-Client-Id: $CF_ID" -H "CF-Access-Client-Secret: $CF_SECRET" -H "Content-Type: application/json" --data @fixtures/ingest/v1/host-only.json -w '\n%{http_code}\n'
```

設定の画面で `test` を無効にして、同じ curl が `{"error":"forbidden"}` と `403` になることを確かめる(Worker が拒否した形)。Workers の Observability のログに「未登録か無効のサーバーからの取り込みを拒否した」と、その Client ID が出る(Client ID が JWT の `common_name` に入っていることの確認になる)。

終わったら、環境変数を消す。確認用の Token は、要らなければ Zero Trust で消し、Access のポリシーからも外す。

```bash
unset CF_ID CF_SECRET
```

## CPU 時間の見方

Workers の無料プランの CPU の上限は、1 回の実行で 10 ms。超えた実行は止められ、Observability の `outcome` が `exceededCpu` になる(利用者には 1102 のエラー)。ただし、たまの超過は許され、続けて超えると止められる(Cloudflare の文書)。実際には、下の値のとおり 10 ms を超える実行が多いが、2026-12-18〜23 と、2026-12-30〜2027-01-01 に止められたものは無い。

いつ見るか:

- 時々(月に 1 回ほど)、`outcome` が `ok` 以外の実行が無いかを見る。
- エージェントが送る項目を足したとき。更新の前後の 24 時間ずつで、`POST /api/ingest` の CPU の中央値と p90 を比べる(時間帯で 4 時間ごとの中央値が 13〜23 ms と動くので、短い時間で比べない)。
- 画面に出す情報や、Worker の依存を足したとき。デプロイの前後で、`GET /api/servers` と `/api/servers/:id` の CPU の中央値と p90 を比べる。比べるには、ダッシュボードを画面に見える状態で 30 分〜1 時間開いておく(裏に回ったタブや、ほかのウィンドウに隠れたウィンドウは、60 秒ごとの取得を止める)。

見方:

- Observability の Events で、`$workers.event.request.url` が `/api/servers`(受信は `/api/ingest`)を含む実行を選び、`$workers.cpuTimeMs` と `$workers.outcome` を見る。
- 2026-12 の値(サーバー 4 台、保存した JSON は合計で約 8 KB): 一覧は中央値 11〜15 ms、p90 は 22 ms 前後。`/api/me` は 1〜2 ms。
- 受信と毎時の Cron の値(2026-12、エージェントを 0.2.0 に上げた前の 24 時間と後の 26 時間、0.3.0 に上げた後の 24 時間。「通知」は、10 分ごとの通知の Cron が動き始めてからの 25 時間で、エージェントは 0.4.0):

  | 処理 | 時期 | 回数 | 中央値 | p90 | 最大 |
  |---|---|---|---|---|---|
  | 受信 | 0.1.1 | 810 | 18 ms | 37 ms | 68 ms |
  | 受信 | 0.2.0 | 1097 | 20 ms | 39 ms | 80 ms |
  | 受信 | 0.3.0 | 995 | 20 ms | 36 ms | 68 ms |
  | 受信 | 通知 | 860 | 19 ms | 36 ms | 58 ms |
  | 毎時の Cron | 0.1.1 | 25 | 31 ms | 60 ms | 71 ms |
  | 毎時の Cron | 0.2.0 | 27 | 35 ms | 82 ms | 103 ms |
  | 毎時の Cron | 0.3.0 | 25 | 37 ms | 68 ms | 74 ms |
  | 毎時の Cron | 通知 | 26 | 38 ms | 69 ms | 75 ms |
  | 10 分ごとの Cron | 通知 | 153 | 9 ms | 18 ms | 25 ms |

- 値の幅の大半は、新しい isolate で最初に処理されたかどうかで決まる。最初の要求は 15〜36 ms、2 回目以降は 5〜15 ms だった。要求は多くの isolate に振り分けられ、一覧の半分が最初の要求に当たっていた。このため、データの量が同じでも値は散らばる。最大値ではなく、中央値と p90 で比べる。
- 最初の要求の重さはコードの量と初回の処理(コンパイル、JWKS と JWT の初回の検証など)で、2 回目以降の重さはデータと処理の量で増える。重い依存を足すと、データが少なくても最初の要求が重くなる。

改善に着手するのは、`exceededCpu` が 1 件でも出たときか、受信の中央値が 22 ms 以上、または p90 が 45 ms 以上になったとき。まず最初の要求の CPU の内訳(受信や一覧の処理と、認証や起動)を測ってから、手を選ぶ。一覧の処理が大きければ応答のキャッシュ(Cache API)や Durable Object、認証や起動が大きければコードの量と初回の処理を減らす方が効く。 改善しても減らなければ、Workers を有料プランにする(上限の既定は 30 秒。変えた後にデプロイし直すと効く)。

## 戻すとき

- コード: Workers & Pages の `server-dashboard` の Deployments から前の版に戻す(`wrangler rollback` と同じ)。
- データ: D1 の Time Travel で戻す。デプロイの workflow の「D1 Time Travel bookmark before migrations」のログに、マイグレーションの前の目印がある。
- 両方を戻すときは、先にコードを戻す(今の Worker は、新しい表や列があることを前提にしている)。
- 前の版に戻した Worker の Secret が、どの時点の値になるかは確かめていない。戻した後に設定の画面とログインを確かめ、おかしければ Actions の「Deploy」を Run workflow で動かして、Environment の値を入れ直す(この場合はコードも最新に戻る)。

## Secret を変えるとき

GitHub の Environment `production` の Secret を直し、Actions の「Deploy」を Run workflow で動かす。Worker の Secret は、デプロイのたびに Environment の値で上書きされるので、Cloudflare のダッシュボードで直しても次のデプロイで戻る。

任意の Secret(`DOCKERHUB_USERNAME` と `DOCKERHUB_TOKEN` の組、`GH_RELEASES_TOKEN`、`DISCORD_WEBHOOK_URL`)は、Environment から消しても Worker には残る(wrangler は渡さなかった Secret を消さない)。やめるときは、Environment から消し(Docker Hub は 2 つとも)、Workers & Pages の `server-dashboard` の Settings の Variables and Secrets でも消す。最後に、発行元(Docker Hub、GitHub)でトークンを削除する(Discord は Webhook を削除する)。

## クレデンシャルを作り直すとき

期限のあるもの(作るときに期限を付けたもの)は、切れる前に作り直す。期限は、Service Token は Zero Trust の Access の Service Auth の一覧、API Token は API Tokens の一覧で見られる。期限を付けたら、切れる前に思い出せるよう、予定表などに控える。

| クレデンシャル | 切れたときに起きること |
|---|---|
| サーバーの Service Token | そのサーバーの送信が Access に拒否され(エージェントのログに `HTTP 302`)、15 分後にダッシュボードで Stale になる |
| `CLOUDFLARE_API_TOKEN` | デプロイの workflow が失敗する。動いている Worker は止まらない |
| `DOCKERHUB_TOKEN` | docker.io の照合が匿名に戻る(Observability に「レジストリがログインを拒んだ」) |
| `GH_RELEASES_TOKEN` | エージェントの最新のリリースを取れなくなる。最後の成功から 24 時間たつと、サーバーの詳細に「▲ 確認できていない(GitHub がトークンを拒否)」と出る。ほかの機能は止まらない |

### サーバーの Service Token

ダッシュボードは 1 つのサーバーに 1 つの Client ID を対応付けるので、手順 3 と 4 の間は送信が拒否される。3 と 4 を続けて行えば、Stale(15 分)にはならない。

1. Access の Service Auth の Service Tokens で、新しい Token を作る(名前の例 `server-dashboard-<サーバー>-<年>`)。Client ID と Client Secret を控える。
2. Access のアプリの Service Auth のポリシーに、新しい Token を足す(古い Token はまだ外さない)。
3. ダッシュボードの設定の画面で、そのサーバーの Client ID を新しいものに変える(記録は同じサーバーに続く)。
4. サーバーで `/etc/server-agent/config.json` の `client_id` と `client_secret` を新しいものに書き換え、送れることを確かめる(権限は 0600 のまま)。

   ```bash
   systemctl start server-agent.service && journalctl -u server-agent.service -n 5 --no-pager
   ```

   `送信した` と出ればよい。`HTTP 403: {"error":"forbidden"}` なら 3 の Client ID、`HTTP 302` なら 2 のポリシーか 4 の Client Secret を確かめる。
5. 古い Token をポリシーから外し、Token を削除する。

### `CLOUDFLARE_API_TOKEN`

1. API Tokens で、今の Token と同じ権限(手順 1-6)の Token を作る。今の Token の「Roll」で値だけを作り直してもよい(その時点で古い値は使えなくなるので、2 と 3 をすぐ続ける)。
2. GitHub の Environment `production` の `CLOUDFLARE_API_TOKEN` を新しい値にする。
3. Actions の「Deploy」を Run workflow で動かし、成功することを確かめる。
4. 新しく作った場合は、古い Token を削除する。

### `DOCKERHUB_TOKEN`

「Docker Hub にログインする」の 1 で新しい token を作り、2 の `DOCKERHUB_TOKEN` を差し替えて、3 と 4 で確かめる。確かめた後に、Docker Hub で古い token を削除する。

### `GH_RELEASES_TOKEN`

「GitHub のトークンを付ける」の 1 で新しいトークンを作り(今のトークンの Regenerate token でもよい)、2 の値を差し替えて、3 と 4 で確かめる。新しく作った場合は、確かめた後に古いトークンを削除する。

### `DISCORD_WEBHOOK_URL`

「Discord に通知する」の 1 で新しい Webhook を作り、3 の値を差し替えて、4 のとおり動かす。新しい Webhook に「通知を始めました」が届いたら、Discord で古い Webhook を削除する。漏れたときは、先に古い Webhook を削除する(URL を知っていれば、誰でもそのチャンネルに投稿でき、Webhook の変更と削除もできる)。

## Docker Hub にログインする

Docker Hub は、匿名の回数を IP ごとに数える。Workers の外向きの IP はほかの利用者と共有されるので、こちらの要求が少なくても回数制限(429)になることがある。アカウントでログインすると、アカウントごとに数えられる。

1. Docker Hub のアカウント(無料でよい)で、Account settings の Personal access tokens から Generate new token を選ぶ。
   - Access permissions の Repository permissions は「Repo Public Read-only」(既定)。ほかの権限は付けない。
   - Expiration date は任意。期限を付けたら、切れる前にこの手順で作り直す。
   - 作ったときにしか表示されないので、控える。
2. GitHub の Environment `production` の Secret に、次の 2 つを足す。片方だけだと、デプロイの workflow が止める。

| 名前 | 値 |
|---|---|
| `DOCKERHUB_USERNAME` | Docker Hub のユーザー名 |
| `DOCKERHUB_TOKEN` | 1 の Personal access token |

3. Actions の「Deploy」を Run workflow で動かす。「Deploy」のログの「Secret を n 個書きました」に、2 つの名前があることを確かめる。
4. 次の毎時 41 分の後に、Workers の Observability で確かめる。
   - 「レジストリがログインを拒んだ」が出ていれば、ユーザー名か token が違う(その回は匿名で確かめている)。直して 3 から。
   - 「レジストリが回数制限(429)を返した」が docker.io で出続けるなら、報告する。

## GitHub のトークンを付ける

エージェントの最新のリリースは、GitHub の API から取る。GitHub は、匿名の回数(1 時間に 60 回)を IP ごとに数える。Workers の外向きの IP はほかの利用者と共有されるので、こちらの要求が 1 時間に 1 回でも回数制限になることがある。トークンを付けると、トークンの持ち主ごとに数えられる(1 時間に 5,000 回)。

1. GitHub の自分の Settings の Developer settings の Personal access tokens の Fine-grained tokens で、Generate new token を選ぶ。
   - Expiration: 既定は 30 日と短い。1 年(Custom で選ぶ)を勧める。切れる日を控える。
   - Repository access: 「Public repositories」(公開リポジトリの読み取りだけ)。
   - Permissions: 何も足さない。
   - 作ったときにしか表示されないので、控える。
2. GitHub の Environment `production` の Secret に、`GH_RELEASES_TOKEN` の名前で足す。
3. Actions の「Deploy」を Run workflow で動かす。「Deploy」のログの「Secret を n 個書きました」に、`GH_RELEASES_TOKEN` があることを確かめる。
4. Workers の Observability の、毎時 41 分の Cron のログで確かめる。最後の成功から 6 時間たつまでは取りに行かないので、出ないこともある。
   - 「GitHub の Release の一覧を取れた(auth: true, ratelimit_limit: 5000)」なら、トークンを付けて取れている。`auth: false` なら、Worker にトークンが渡っていない。
   - 「agent release: auth: …」なら、GitHub がトークンを拒んだ(期限切れ、削除した、値の誤り)。「token_invalid」なら、値にトークンに使われない文字が入っている(要求は送っていない)。直して 2 から。
   - 「agent release: rate_limited: …」が続くなら、「GitHub の Release の一覧を取れなかった」のログの `auth` と `ratelimit_limit` を見る。`auth: false` で 60 なら、トークンが渡っていない。

## Discord に通知する

送るものと条件は `docs/spec/notifications.md`。サーバーの表示名と、unit、コンテナ、マウントの名前が Discord に渡る。

1. Discord の、自分だけが見られるチャンネルの設定の「連携サービス」で、ウェブフックを作り、URL をコピーする。URL は秘密として扱う。
2. 普段止めるサーバーは、設定の画面の「編集」で、通知を「Stale 以外」にする。
3. GitHub の Environment `production` の Secret に、`DISCORD_WEBHOOK_URL` の名前で足す。
4. Actions の「Deploy」を Run workflow で動かす。「Deploy」のログの「Secret を n 個書きました」に、`DISCORD_WEBHOOK_URL` があることを確かめる。10 分ほどで「通知を始めました」が届く。
5. 届かなければ、設定の画面の「Discord への通知」を見る。
   - 「未設定」なら、Secret が Worker に渡っていない。3 と 4 を確かめる。
   - 「Webhook の URL の形が不正」なら、URL の全体を貼り直して 4 へ。
   - 「送れない」なら、Webhook が消えたか、値が違う。作り直して 3 から。
   - 「10 分ごとの確認が動いていない」か、ずっと「始まるのを待っています」なら、Workers の Observability で、毎時 6、16、26、36、46、56 分の Cron のログを見る。
6. 24 時間ほど後に、この Cron の CPU 時間と `outcome` を見る(「CPU 時間の見方」)。

やめるときは「Secret を変えるとき」の後ろの、任意の Secret を消す手順。急ぐときは、Discord で Webhook を削除すれば止まる。
