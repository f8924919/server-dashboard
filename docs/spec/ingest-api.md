# 取り込み API

エージェントが、サーバーの状態を Worker に送る API。エージェントと Worker は別々に更新されるので、この形が両者の契約になる。

## 呼び出し

```
POST /api/ingest
CF-Access-Client-Id: <Service Token の Client ID>
CF-Access-Client-Secret: <Service Token の Client Secret>
Content-Type: application/json
```

- Cloudflare Access が Service Token を検証し、`Cf-Access-Jwt-Assertion` を付けて Worker に渡す。
- Worker は JWT の署名、`aud`、発行元、期限を検証する。JWT の中の Service Token の識別子(Client ID)で、登録済みのサーバーを引く。**どのサーバーとして記録するかは、payload ではなく、この識別子だけで決める。** payload の `hostname` は表示用。
- 未登録、または無効化したサーバーの Token は `403`。
- 本文の上限は 256 KiB。超えたら `413`。

## 本文(schema_version 1)

```json
{
  "schema_version": 1,
  "agent_version": "0.1.0",
  "collected_at": "2026-12-17T03:00:00Z",
  "host": {
    "hostname": "web-01",
    "os": "Ubuntu 24.04.1 LTS",
    "kernel": "6.8.0-49-generic",
    "arch": "amd64",
    "uptime_sec": 2764800,
    "reboot_required": true
  },
  "resources": {
    "cpu_percent": 12.5,
    "load": [0.31, 0.42, 0.40],
    "mem_total_bytes": 8589934592,
    "mem_used_bytes": 5239606476,
    "disks": [
      { "mount": "/", "total_bytes": 107374182400, "used_bytes": 51539607552 }
    ]
  },
  "packages": {
    "manager": "apt",
    "checked_at": "2026-12-17T02:00:00Z",
    "upgradable": [
      { "name": "openssl", "current": "3.0.13-0ubuntu3.4", "candidate": "3.0.13-0ubuntu3.5", "security": true }
    ]
  },
  "containers": {
    "runtime": "docker",
    "supported": true,
    "items": [
      {
        "name": "app-web-1",
        "compose_project": "app",
        "compose_service": "web",
        "image": "ghcr.io/example/app:1.4",
        "image_id": "sha256:...",
        "repo_digests": ["ghcr.io/example/app@sha256:..."],
        "state": "running",
        "started_at": "2026-11-15T10:00:00Z"
      }
    ]
  }
}
```

- `packages`、`containers` は、取得できなかったとき `null` にして、`errors` に理由を入れる(例: `[{"source": "docker", "message": "permission denied"}]`)。Worker は、前回の値を「取得失敗」として扱い、消さない。
- `containers.supported` は、エージェントがそのサーバーのコンテナの実行環境に対応しているか。MVP の Podman のサーバーでは `runtime: "podman"`、`supported: false`、`items: []` を送り、画面は「未対応」と表示する(取得の失敗とは区別する)。
- `packages.manager` は `apt` か `dnf`。`security` は、apt では取得元が `-security` のリポジトリか、dnf では `dnf updateinfo` でセキュリティの更新に挙がっているかで決める。判定できなければ `null`。
- `reboot_required` は、Ubuntu では `/var/run/reboot-required` の有無、dnf の系統では `needs-restarting -r` の結果。判定できなければ `null`。
- `compose_project` と `compose_service` は、コンテナのラベル `com.docker.compose.project` と `com.docker.compose.service` から取る。Compose 以外のコンテナでは `null`。Compose のファイルの場所や環境変数は送らない。
- 時刻は UTC の RFC 3339。大きさはバイト、時間は秒。
- 知らない項目は無視する(エージェントが先に新しくなっても受け付けられるように)。

## 応答

```json
{ "accepted": true, "next_interval_sec": 300, "commands": [] }
```

- `next_interval_sec`: 次の送信までの間隔。エージェントは、これに従う。
- `commands`: 将来のサーバー操作のための枠。MVP では常に空。エージェントは、MVP の版では中身を読まない。

## 版の扱い

- 互換のない変更をするときは `schema_version` を上げる。Worker は、現在の版と 1 つ前の版を受け付ける。
- 項目の追加は、`schema_version` を上げずに行う(受け手が無視できるため)。
- 版ごとの例を `fixtures/ingest/` に JSON で置き、Worker と Go の両方のテストで使う。

## コンテナの更新の判定(Worker 側)

- Cron(既定 1 時間ごと)で、全サーバーの `image` をまとめて重複を除き、レジストリから、そのタグの今の manifest の digest を取る(HEAD リクエスト)。
- `repo_digests` に今の digest が含まれていれば「最新」、含まれなければ「更新あり」。`repo_digests` が空(ローカルでビルドしたイメージ)や、レジストリに届かないときは「判定不能」とし、理由を残す。
- マルチアーキテクチャのイメージでは、index の digest で比べる。**(実装時に、Docker Hub と ghcr.io の実物で確かめる)**
