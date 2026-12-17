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

- `host` と `resources` は必須。エージェントは、これらを集められなければ送らずに失敗で終わる(サーバーは Stale に見える)。
- `packages`、`containers` は、**省略**と **`null`** を区別する。
  - 省略: そのエージェントが集めない(古い版など)。Worker は、その回の受信を「未収集」として記録する。以前の受信で値があっても、それを最新として扱わない(古い値が今の状態に見えないように)。
  - `null`: 集めようとして失敗した。`errors` に理由を入れる(例: `[{"source": "docker", "message": "permission denied"}]`)。Worker は前回の値を消さず、「取得失敗」として扱う。
- `errors` は省略できる。`{ "source", "message" }` の配列。エージェントが値を上限に収めるために切り詰めたときも、ここに書く。
- `containers.runtime` は `docker`、`podman`、`none`。エージェントは自動で判定せず、設定の `container_runtime` に従う。
  - `docker`: `supported: true` で一覧を送る。
  - `podman`: MVP では `supported: false`、`items: []`。画面は「未対応」と表示する。
  - `none`: `supported: false`、`items: []`。画面は「コンテナなし」と表示する。
- `packages.manager` は `apt` か `dnf`。エージェントは自動で判定せず、設定の `package_manager`(`apt`、`dnf`、`none`)に従う。`none` なら `packages` を省略する。
- エージェントはパッケージ情報を自分では更新しない(`apt update` や `dnf makecache` には root が要るため)。OS の定期更新(Ubuntu の `apt-daily.timer`、dnf 系の `dnf-makecache.timer`)が作ったキャッシュを読むだけ。`checked_at` は、そのキャッシュが最後に更新された時刻。分からなければ `null`。apt では、`apt update` の成功で触られる `/var/lib/apt/periodic/update-success-stamp` の時刻。無ければ `/var/lib/apt/lists/` の Release ファイルの最新の時刻(apt はこれをリポジトリの公開時刻に合わせるので、取得した時刻より古く出る)。dnf では、システムのキャッシュの `repomd.xml` のうち最新の時刻(`dnf-makecache.timer` は期限が切れたリポジトリだけを取り直すので、動いていればどれかが期限の間隔、既定 24 時間で新しくなる)。
- パッケージの収集全体に 60 秒の締め切りを設ける。超えたら `packages: null` にして、`host` と `resources` は送る(systemd の `TimeoutStartSec` の中で終わるように)。
- `upgradable` の各項目は `{ "name", "current", "candidate", "security" }`。
  - dnf では、`name` に arch を付ける(`glibc.x86_64`)。同じ名前で arch の違うパッケージがあるため。`current` は、入っている版が複数あれば(kernel など)` / ` でつなぐ。入っていない(新しい依存)なら空文字列。
  - dnf の取り方: `dnf -q -C check-update`(終了コード 100 = 更新あり、0 = 無し)。`-C` で、ネットワークから取り直さずシステムのキャッシュだけを読む(root でない利用者でも、systemd の制限の下で読めることを AlmaLinux 9 の実機で確かめた)。現在の版は `rpm -qa`、セキュリティは `dnf -q -C updateinfo list --security --available` に name.arch が挙がるか(アドバイザリより新しい版が出ていることがあるので、版では比べない)。updateinfo が失敗したら、一覧は送り、`security` を `null` にして `errors` に理由を書く。`security` は、apt では取得元が `-security` のリポジトリか、dnf では `dnf updateinfo` でセキュリティの更新に挙がっているかで決める。判定できなければ `null`。
- `reboot_required` は、Ubuntu では `/var/run/reboot-required` の有無、dnf の系統では `needs-restarting -r` の結果。単体の `needs-restarting`(dnf-utils)が無ければ、dnf のプラグイン版 `dnf needs-restarting -r`(dnf-plugins-core)を使う。文言を英語に固定するため `LC_ALL=C` で実行する(日本語のロケールでは文言が日本語になる)。`needs-restarting` はエラーのときも終了コード 1 を返すので、終了コードと標準出力の文言(「Reboot is required」/「Reboot should not be necessary」)の両方が合うときだけ `true`/`false` にする。それ以外は `null`。
- docker のコンテナは、Docker Engine API(既定の socket は `/var/run/docker.sock`、設定の `docker_socket` で変えられる)の GET だけで集める。一覧(`/containers/json?all=1`)、コンテナごとの inspect(`image` は `Config.Image`、`started_at` は `State.StartedAt`)、イメージごとの inspect(`repo_digests` は `RepoDigests`)。停止中のコンテナも含める。「稼働中」は `state` が `running` のものだけを指す(`restarting`、`paused` は含めない)。画面の「稼働 m」と、本文を減らす順で使う。コンテナの収集全体に 30 秒の締め切りを設け、超えたら `containers: null` にする。
- `name` は先頭の `/` を除いた名前。`state` は Docker の状態(`running`、`exited` など)をそのまま送る。`started_at` は、一度も起動していなければ `null`。
- `compose_project` と `compose_service` は、コンテナのラベル `com.docker.compose.project` と `com.docker.compose.service` から取る。Compose 以外のコンテナでは `null`。Compose のファイルの場所や環境変数は送らない。
- 時刻は UTC の RFC 3339。大きさはバイト、時間は秒。
- 知らない項目は無視する(エージェントが先に新しくなっても受け付けられるように)。
- `disks` は、ローカルのブロックデバイスのファイルシステムだけ。NFS などのネットワークのファイルシステムは含めない(相手が止まったときに固まらないため)。

## 検証(Worker)

本文は信頼できない入力として扱う。どれかに当たれば、本文全体を受け付けない。

| 条件 | 応答 |
|---|---|
| `Content-Type` が `application/json` でない | 415 |
| 本文が 256 KiB を超える(`Content-Length` と、実際に読んだ大きさの両方で判定) | 413 |
| JSON として読めない | 400 `invalid_json` |
| `schema_version` が 1 でない | 400 `unsupported_schema_version` |
| 下の制限に合わない | 400 `invalid_payload`。誤りの場所を最大 20 件返す |

| 項目 | 制限 |
|---|---|
| 文字列 | `agent_version` 64、`hostname` 253、`os`・`kernel` 256、`arch` 32、`mount` 1024、`errors[].source` 32、`errors[].message` 512、そのほか 512 文字まで |
| 時刻 | RFC 3339 |
| `cpu_percent` | 0〜100 の有限の数 |
| `load` | 0 以上の有限の数を 3 つ |
| バイト、`uptime_sec` | 0 以上の安全な整数(2^53 − 1 まで) |
| 件数 | `disks` 64、`errors` 20、`upgradable` 2000、`containers.items` 500、`repo_digests` 16 |

エージェントは、送る前に同じ制限に収める(件数は切り詰め、文字列は切り、`errors` に書く)。本文全体の 256 KiB にも収める。超えるときは、一覧の後ろを次の順に減らす(`packages` と `containers` の有無と無関係に)。`upgradable` のセキュリティでないもの、停止中のコンテナ、`upgradable` のセキュリティが不明のもの、稼働中のコンテナ、`upgradable` のセキュリティのもの。`containers.items` の件数を 500 に切り詰めるときも、稼働中を先に残す。1 つの項目のために本文全体が拒否され、サーバーが Stale に見え続けることを避けるため。

## 応答

```json
{ "accepted": true, "next_interval_sec": 300, "commands": [] }
```

- 受け付けたら 200。`snapshots`(サーバーごとの最新)と `metrics`(履歴)に保存する。最終受信と Stale の判定には、Worker が受け取った時刻を使う。`collected_at` はサーバーの時計なので、表示だけに使う。
- `next_interval_sec`: 送信の間隔の目安。MVP のエージェントは systemd の timer で決まった間隔で動くので、この値はログに出すだけで従わない。
- `commands`: 将来のサーバー操作のための枠。MVP では常に空。エージェントは、MVP の版では中身を読まない。

## 版の扱い

- 互換のない変更をするときは `schema_version` を上げる。Worker は、現在の版と 1 つ前の版を受け付ける。
- 項目の追加は、`schema_version` を上げずに行う(受け手が無視できるため)。
- 版ごとの例を `fixtures/ingest/` に JSON で置き、Worker と Go の両方のテストで使う。

## コンテナの更新の判定(Worker 側)

- Cron(既定 1 時間ごと)で、全サーバーの `image` をまとめて重複を除き、レジストリから、そのタグの今の manifest の digest を取る(HEAD リクエスト)。
- `repo_digests` に今の digest が含まれていれば「最新」、含まれなければ「更新あり」。`repo_digests` が空(ローカルでビルドしたイメージ)や、レジストリに届かないときは「判定不能」とし、理由を残す。
- マルチアーキテクチャのイメージでは、index の digest で比べる。**(実装時に、Docker Hub と ghcr.io の実物で確かめる)**
