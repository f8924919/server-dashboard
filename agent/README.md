# server-agent

各サーバーで動き、ホストの情報とリソースを集めて、server-dashboard の Worker に送るエージェントです。systemd の timer から 5 分ごとに起動し、1 回集めて送って終わります。取り込み API の形は [`docs/spec/ingest-api.md`](../docs/spec/ingest-api.md) にあります。

今の版が集めるもの: ホストの情報(OS、カーネル、稼働時間、再起動が必要か)、CPU、ロードアベレージ、メモリ、ローカルのディスク、更新できる OS パッケージ(apt、dnf)、Docker のコンテナの一覧(停止中を含む)。Podman のコンテナは、まだ集めません(「未対応」と送ります)。

## 導入(root で行う)

1. バイナリを置きます。今はリリースが無いので、手元でビルドします(Go 1.24 以上)。

   ```bash
   cd agent
   CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o server-agent ./cmd/server-agent
   ```

   ARM のサーバー(`uname -m` が `aarch64`)では `GOARCH=arm64` にします。

   ```bash
   install -m 0755 server-agent /usr/local/bin/server-agent
   ```

2. 専用のローカルユーザーを作ります。LDAP のユーザーは使いません。

   ```bash
   useradd --system --no-create-home --shell /usr/sbin/nologin server-agent
   ```

   Docker のあるサーバーでは、`docker` グループに入れます。エージェントは Docker Engine API を読むだけ(GET)ですが、`docker` グループは実質 root と同じ権限です。

   ```bash
   usermod -aG docker server-agent
   ```

3. 設定を置きます。`container_runtime` は `docker`、`podman`、`none` のどれかを、`package_manager` は `apt`、`dnf`、`none` のどれかを明示します。パッケージ情報はエージェントが更新せず、OS の定期更新(`apt-daily.timer`、`dnf-makecache.timer`)が作ったものを読むので、そちらを有効にしておきます。Docker の socket が `/var/run/docker.sock` でなければ、`docker_socket` に絶対パスで書きます(省略できます)。

   ```bash
   install -d -m 0750 -o root -g server-agent /etc/server-agent
   install -m 0600 -o server-agent -g server-agent deploy/config.example.json /etc/server-agent/config.json
   ```

   `/etc/server-agent/config.json` を編集し、送信先と、このサーバーの Service Token を入れます。送信先は `https://<ダッシュボードのホスト名>/api/ingest` の形で、パスが違うとエージェントは送りません(書き間違えた URL に Token を送らないため)。権限が 0600 でないと、エージェントは送りません。

4. 送らずに、集めた内容を確かめます。`server-agent` ユーザーと、そのグループ(`docker` を含む)の権限で動かします。

   ```bash
   setpriv --reuid=server-agent --regid=server-agent --init-groups --no-new-privs -- /usr/local/bin/server-agent -dry-run -config /etc/server-agent/config.json
   ```

   `sudo -u` や `su` は使いません。PAM のセッションを開くので、`pam_mkhomedir` や `pam_oddjob_mkhomedir` が設定されたサーバー(LDAP を使うものに多い)では、`server-agent` のホームが作られます(ホームが NFS の上なら、そこに)。`setpriv` は PAM を通りません。systemd から動かすときも PAM を通りません。

5. systemd に登録します。

   ```bash
   install -m 0644 deploy/server-agent.service deploy/server-agent.timer /etc/systemd/system/
   ```

   ```bash
   systemctl daemon-reload && systemctl enable --now server-agent.timer
   ```

   ```bash
   systemctl start server-agent.service && journalctl -u server-agent.service -n 20
   ```

## 送らずに試す(Token なし)

`-dry-run` では、設定は `container_runtime` と `package_manager` だけで動きます。

```bash
echo '{"container_runtime":"none","package_manager":"none"}' > /tmp/agent.json
/usr/local/bin/server-agent -dry-run -config /tmp/agent.json
```

出力をテストのデータにするときは、ホスト名などの環境固有の値を置き換えてから使います(リポジトリはパブリックです)。

## 更新するとき

- 新しいバイナリを置いてから、設定に新しい項目(`docker_socket` など)を書きます。古いバイナリは知らない項目のある設定を読まず、送りません。
- endpoint のパスを確かめる版から、`endpoint` が `https://<ホスト名>/api/ingest` の形でないと送りません。更新したら、`journalctl -u server-agent.service` で送れていることを見ます。
- `deploy/server-agent.service` も置き直し、`systemctl daemon-reload` します。コンテナの収集を足した版から、`TimeoutStartSec` が 3 分です(2 分のままだと、遅いときに途中で止められます)。

## 注意

- コンテナの収集は 30 秒で打ち切り、失敗したら `containers` を `null`(取得失敗)として、理由を `errors` に書いて送ります。画面では前回の一覧を薄く出します。
- NFS、CIFS、FUSE などのネットワークのファイルシステムは、容量を読みません(相手が止まったときに固まらないため)。
- 再起動が必要かは、Ubuntu では `/var/run/reboot-required`、dnf の系統では `needs-restarting -r`(無ければ `dnf needs-restarting -r`)を、`LC_ALL=C` で実行して判定します。判定できなければ「不明」(`null`)として送ります。
