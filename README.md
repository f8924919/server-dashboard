# server-dashboard

複数のサーバーの状態と、OS パッケージやコンテナの更新情報を 1 画面で見るための、閲覧専用のダッシュボードです。

- **Worker**: Cloudflare Workers(TypeScript、Hono、React SPA、D1)
- **エージェント**: 各サーバーで動く Go のバイナリ。状態を Worker へ定期的に送ります
- **アクセス制御**: Cloudflare Access(画面はログイン、エージェントは Service Token)

本番で動いています。見られるもの:

- 一覧: 各サーバーの状態(Online、Stale など)、更新の件数、注意が要る所の印
- サーバーの詳細: CPU、メモリ、ディスク、時計、自動更新の設定、ネットワーク、待ち受けているポート、直近のログイン、パッケージ、コンテナ、失敗した systemd の unit、ZFS のプールの状態
- 更新一覧: 全サーバーの、更新できるパッケージとコンテナのイメージ
- 設定: サーバーの登録、変更、削除(所有者だけ)

対応する OS は、RHEL 系(dnf)と Ubuntu(apt)です。コンテナは Docker だけで、Podman にはまだ対応していません。

## 文書

| 文書 | 内容 |
|---|---|
| [docs/spec/requirements.md](docs/spec/requirements.md) | 要件と範囲 |
| [docs/spec/screens.md](docs/spec/screens.md) | 画面 |
| [docs/spec/ingest-api.md](docs/spec/ingest-api.md) | エージェントと Worker の間の API |
| [docs/arch.md](docs/arch.md) | 構成と技術の選択 |
| [docs/workflow.md](docs/workflow.md) | 開発、デプロイ、リリースの流れ |
| [docs/deploy.md](docs/deploy.md) | 本番の初回の準備(Cloudflare、GitHub)と確かめ方 |
| [agent/README.md](agent/README.md) | エージェントの導入、設定、更新、外し方 |
| [docs/quality.md](docs/quality.md) | 品質の方針(Claude Code が常に読みます) |

## 開発

Claude Code を使って開発します。進め方は [CLAUDE.md](CLAUDE.md) にあります。

必要なもの: Node.js 22 以上、pnpm 10、Go 1.24 以上、golangci-lint 2。

```bash
cd web && pnpm install
cd web && pnpm dev:migrate && pnpm dev:seed   # 手元の D1 に表と架空のサーバーを入れる
cd web && pnpm dev                    # 開発サーバー(Access の代わりに手元の鍵でログイン済みになる)
cd web && pnpm check                  # lint、型、テスト、ビルド、デプロイの dry-run
cd agent && go test ./...             # エージェントのテスト
```
