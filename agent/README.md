# server-agent

各サーバーで動き、ホストの情報とリソースを集めて、server-dashboard の Worker に送るエージェントです。systemd の timer から 5 分ごとに起動し、1 回集めて送って終わります。取り込み API の形は [`docs/spec/ingest-api.md`](../docs/spec/ingest-api.md) にあります。

今の版が集めるもの: ホストの情報(OS、カーネル、稼働時間、再起動が必要か)、CPU、ロードアベレージ、メモリ、ローカルのディスク。パッケージとコンテナは、まだ集めません。

## 導入(root で行う)

1. バイナリを置きます。今はリリースが無いので、手元でビルドします(Go 1.24 以上)。

   ```bash
   cd agent
   CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o server-agent ./cmd/server-agent
   ```

   ```bash
   install -m 0755 server-agent /usr/local/bin/server-agent
   ```

2. 専用のローカルユーザーを作ります。LDAP のユーザーは使いません。

   ```bash
   useradd --system --no-create-home --shell /usr/sbin/nologin server-agent
   ```

   Docker のあるサーバーでは、`docker` グループに入れます(コンテナの収集は今後の版。`docker` グループは実質 root と同じ権限です)。

   ```bash
   usermod -aG docker server-agent
   ```

3. 設定を置きます。`container_runtime` は `docker`、`podman`、`none` のどれかを、`package_manager` は `apt`、`dnf`、`none` のどれかを明示します。パッケージ情報はエージェントが更新せず、OS の定期更新(`apt-daily.timer`、`dnf-makecache.timer`)が作ったものを読むので、そちらを有効にしておきます。

   ```bash
   install -d -m 0750 -o root -g server-agent /etc/server-agent
   install -m 0600 -o server-agent -g server-agent deploy/config.example.json /etc/server-agent/config.json
   ```

   `/etc/server-agent/config.json` を編集し、送信先と、このサーバーの Service Token を入れます。権限が 0600 でないと、エージェントは送りません。

4. 送らずに、集めた内容を確かめます。

   ```bash
   sudo -u server-agent /usr/local/bin/server-agent -dry-run -config /etc/server-agent/config.json
   ```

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

## 注意

- NFS、CIFS、FUSE などのネットワークのファイルシステムは、容量を読みません(相手が止まったときに固まらないため)。
- 再起動が必要かは、Ubuntu では `/var/run/reboot-required`、dnf の系統では `needs-restarting -r`(無ければ `dnf needs-restarting -r`)を、`LC_ALL=C` で実行して判定します。判定できなければ「不明」(`null`)として送ります。
