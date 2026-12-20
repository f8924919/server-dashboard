# 開発の流れ

## 進め方

Claude Code と、`CLAUDE.md` と `docs/quality.md` の方針で進める(claude-templates の lean の雛形)。

1. 依頼や Issue を受けたら、仕様を変える必要があれば `docs/spec/` を先に直す。
2. 作業用のブランチ(`feat/…`、`fix/…`、`docs/…`)で実装する。
3. PR を作り、CI が通ったら所有者がマージする。
4. `main` へのマージで、本番にデプロイされる。

最初の文書の追加(このファイルを含むコミット)だけは、`main` に直接 push した。

## リポジトリの設定(GitHub)

- `main` をルールセットで保護する: 直接の push と force push を禁止し、PR と CI の成功を必須にする。
- secret scanning と push protection を有効にする。
- Dependabot alerts を有効にする。
- Actions の権限は、既定を読み取りだけにする。フォークからの PR に Secrets を渡さない(`pull_request_target` を使わない)。
- 本番のデプロイ用に Environment `production` を作り、Cloudflare の API Token などの Secret はそこに置く。デプロイできるブランチを `main` に絞る(`docs/deploy.md`)。

## CI(GitHub Actions、予定)

PR と `main` への push で動かす。

| ジョブ | 内容 |
|---|---|
| web | Biome、tsc、Vitest(workerd とローカルの D1)、`vite build`、`wrangler deploy --dry-run` |
| agent | gofmt の確認、go vet、golangci-lint、go test |
| contract | `fixtures/ingest/` の例を、Worker と agent の両方のテストで読む(上の 2 つに含める) |

実際のコマンドは、雛形を作って動かしてから `docs/quality.md` の「確認コマンド」に書く。

## デプロイ

- `main` へのマージで、GitHub Actions(`.github/workflows/deploy.yml`、Environment `production`)が次を順に行う。初回の準備は `docs/deploy.md`。
  1. CI と同じ検査(`pnpm check`)
  2. D1 の id を Secret から設定に入れて、ビルドし直す(id はリポジトリに書かない)
  3. D1 の Time Travel の、今の時点の目印をログに残す
  4. `wrangler d1 migrations apply --remote`(未適用のものだけ)
  5. `wrangler deploy --secrets-file`(Worker の Secret を毎回 Environment の Secret から渡す。初回は Worker が無く、この形でしか渡せない)
- ホスト名(Custom Domain)は Cloudflare のダッシュボードで Worker に付け、`wrangler.jsonc` には書かない。設定に経路が無ければ、`wrangler deploy` はダッシュボードで付けた経路を変えない(wrangler 4.175.0 のコードで確かめた)。ホスト名をリポジトリとデプロイのログに出さないため。
- マイグレーションは、追加の変更(表や列を足す)を基本にする。消す・型を変える変更は、2 回のリリースに分ける(先にコードを新しい形に対応させ、後で古いものを消す)。
- 戻すとき: コードは `wrangler rollback`、データは D1 の Time Travel。マイグレーションを含むデプロイの前に、Time Travel で戻せる時刻を控える。Time Travel はデータベース全体を戻すので、設定で消したサーバーを戻すと、その時刻より後のほかのサーバーの推移、設定の変更、記録も消える(削除の直後に戻すのが最も影響が小さい)。
- Cloudflare の API Token は、その Worker と D1 に必要な権限だけにする(`docs/deploy.md`)。

## エージェントのリリース

- `main` の上のコミットに `agent/vX.Y.Z` の形のタグを付けて push すると、`.github/workflows/release-agent.yml` が、amd64 と arm64 の `.rpm` と `.deb`、`SHA256SUMS` を GitHub Releases に出し、ビルドの証明(artifact attestation)を付ける。パッケージは nfpm で作る(`agent/packaging/`)。
  - タグの形が違うか、タグのコミットが `main` に無ければ、workflow が止める。pre-release(`-rc` など)は扱わない。
  - 付け方の例: `git tag agent/v0.1.0 origin/main && git push origin agent/v0.1.0`。タグを付けるコミットの CI(`agent-packages` を含む)が通っていることを先に確かめる(リリースの workflow は導入の検査を流さない)。
  - 公開の job が途中で落ちたら、そのまま再実行してよい(残った下書きの Release は消してから作り直す)。
  - 最初のリリースの前に、PR の CI(`agent-packages`)で、更新で timer を無効にしないことを確かめておく(更新のときに動くのは古い版の削除前のスクリプトなので、出した後では直せない)。
  - CI(`agent-packages`)は、出した版のパッケージ(`agent/packaging/test/fetch-release.sh` に版とハッシュを固定)から、そのコミットの版に上げられることも確かめる。サーバーを新しい版に上げたら、そのスクリプトの版とハッシュを、その Release の `SHA256SUMS` に変える。
- エージェントの版は、取り込みで送られ、ダッシュボードに表示される。古い版のサーバーが分かる。
- 取り込み API の互換のない変更は、Worker を先に出し(新旧の両方を受け付ける)、その後でエージェントを更新する。
- サーバーへの導入、更新、削除は、パッケージを手で入れる(`dnf install ./…rpm`、`apt install ./…deb`)。自前のパッケージのリポジトリと、エージェントが自分を更新する仕組みは作らない。手順は `agent/README.md`。
- リポジトリの設定(所有者が GitHub で行う):
  - Settings の Rules の Rulesets で、タグのルールセットを作る。対象は `agent/v*`、Restrict creations、Restrict updates、Restrict deletions を有効にし、Bypass list に自分だけを入れる。
  - Settings の General の Releases で、Immutable releases を有効にする(公開後に成果物を差し替えられなくする)。
  - Settings の Environments で、`release` を作る。Deployment branches and tags を「Selected branches and tags」にし、タグ `agent/v*` だけを足す。

## 依存の更新

- Dependabot(npm、Go modules、GitHub Actions)を週 1 回、種類ごとにまとめて出す。Go modules は、`agent/` と、パッケージを作る道具の `agent/packaging/tools/`(nfpm)。
- CI が通れば取り込む。メジャーの更新は、変更点を読んでから取り込む。

## 版と変更の記録

- Web(Worker と SPA)は、`main` へのマージがそのままリリース。版は付けない。
- エージェントは semver。互換のない変更は、`schema_version` を上げたときに限る。
- リリースノートは、GitHub Releases の自動生成を使う。

## 進める順(予定)

1. 雛形: `web/`(Hono、React、D1、テスト、Biome)と `agent/`(Go、golangci-lint)、CI。確認コマンドを `docs/quality.md` に書く。
2. 認証: Access の JWT の検証と、Service Token とサーバーの対応付け。
3. 取り込み API とエージェント(host、resources)。
4. ダッシュボードとサーバー詳細。パッケージとコンテナの表示は、Worker が保存を始める手順 5 で足す。
5. パッケージとコンテナの収集、レジストリの照合、更新一覧。PR を 3 つに分ける: 5a パッケージ(収集、保存、表示)、5b コンテナ(収集、保存、表示)、5c レジストリの照合と更新一覧。それぞれ実機で確かめてから次へ進む。以前は送っていた packages や containers を省略する版に戻ったときは、「未収集」と表示する(決定済み。`docs/spec/ingest-api.md`)。
6. 設定画面(サーバーの登録)。
7. Cloudflare の設定(Access のアプリとポリシー、ドメイン)、デプロイの自動化。
8. 実サーバーへの導入: AlmaLinux と VPS で試し、Ubuntu に広げる。
9. MVP の後: Podman への対応(AlmaLinux)。

エージェントは早い段階で実機で動かし、実際の出力をテストの fixture にする。ホストと dnf は AlmaLinux、Docker Compose は VPS で取る。fixture にする前に、ホスト名、IP、イメージ名など環境固有の値を置き換える(パブリックリポジトリのため)。
