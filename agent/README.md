# server-agent

各サーバーで動き、ホストの情報とリソースを集めて、server-dashboard の Worker に送るエージェントです。systemd の timer から 5 分ごとに起動し、1 回集めて送って終わります。取り込み API の形は [`docs/spec/ingest-api.md`](../docs/spec/ingest-api.md) にあります。

今の版が集めるもの: ホストの情報(OS、カーネル、稼働時間、再起動が必要か)、CPU、ロードアベレージ、メモリ、ローカルのディスク、更新できる OS パッケージ(apt、dnf)、Docker のコンテナの一覧(停止中を含む)。Podman のコンテナは、まだ集めません(「未対応」と送ります)。

## 導入(root で行う)

コマンドは、リポジトリの `agent/` で実行します(`deploy/...` はそこからの相対パスです)。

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

   `/etc/server-agent/config.json` を編集し、送信先と、このサーバーの Service Token を入れます。送信先は `https://<ダッシュボードのホスト名>/api/ingest` の形で、パスが違うとエージェントは送りません(書き間違えた URL に Token を送らないため)。確かめるのはパスだけなので、ホスト名を誤ると、そのホストに Token が送られます。ホスト名はダッシュボードを開くときのものと同じか、よく確かめます(誤って送ったら、Token を作り直して古いものを失効させます)。権限が 0600 でないと、エージェントは送りません。

4. 送らずに、集めた内容を確かめます。`server-agent` ユーザーと、そのグループ(`docker` を含む)の権限で動かします。

   ```bash
   setpriv --reuid=server-agent --regid=server-agent --init-groups --no-new-privs -- /usr/local/bin/server-agent -dry-run -config /etc/server-agent/config.json
   ```

   出力は送る payload そのものです。`errors` は、何も無ければキーごと省かれます。

   `sudo -u` や `su` は使いません。PAM のセッションを開くので、`pam_mkhomedir` や `pam_oddjob_mkhomedir` が設定されたサーバー(LDAP を使うものに多い)では、`server-agent` のホームが作られます(ホームが NFS の上なら、そこに)。`setpriv` は PAM を通りません。systemd から動かすときも PAM を通りません。

5. systemd に登録します。設定に送信先と Token を書き終えてから行います。`enable --now` は timer をすぐ動かし、起動から時間がたっていれば、その場で 1 回送ります。

   ```bash
   install -m 0644 deploy/server-agent.service deploy/server-agent.timer /etc/systemd/system/
   ```

   ```bash
   systemctl daemon-reload && systemctl enable --now server-agent.timer
   ```

   ```bash
   systemctl start server-agent.service && journalctl -u server-agent.service -n 20
   ```

   送れたら `server-agent: 送信した(next_interval_sec=300)` と出ます(「HTTP 200」とは出ません)。失敗したときの見分け方は、下の「送れないとき」にあります。

## 送らずに試す(Token なし)

`-dry-run` では、設定は `container_runtime` と `package_manager` だけで動きます。

```bash
echo '{"container_runtime":"none","package_manager":"none"}' > /tmp/agent.json
/usr/local/bin/server-agent -dry-run -config /tmp/agent.json
```

出力をテストのデータにするときは、ホスト名などの環境固有の値を置き換えてから使います(リポジトリはパブリックです)。

## 送れないとき

`journalctl -u server-agent.service` のエラーで見分けます。

- `HTTP 403: {"error":"forbidden"}`(JSON): Access は通り、Worker が拒んだ。ダッシュボードの設定の画面で、このサーバーの Client ID(末尾の `.access` まで、余計な文字が無いか)と、有効になっているかを確かめます。Client ID は手で打たず、Cloudflare の画面からコピーして貼ります。
- `HTTP 302`: Access が Token を受け付けず、ログインの画面へ転送した。Access のアプリの Service Auth のポリシーにこの Token があるか(Allow のポリシーではなく)、設定の Client ID と Client Secret が合っているかを確かめます。エージェントは転送に従いません。
- `HTTP 4xx(HTML の応答。…)`: Worker 以外が返した。403 なら Access の拒否で、302 と同じ所を確かめます。404 や見覚えの無いページなら、`endpoint` のホスト名の誤りです(Token を作り直します)。
- `HTTP 400`: payload が取り込み API の検証を通らなかった。エラーの本文の `issues` に場所が出ます。

## 更新するとき

- 新しいバイナリを置いてから、設定に新しい項目(`docker_socket` など)を書きます。古いバイナリは知らない項目のある設定を読まず、送りません。
- endpoint のパスを確かめる版から、`endpoint` が `https://<ホスト名>/api/ingest` の形でないと送りません。更新したら、`journalctl -u server-agent.service` で送れていることを見ます。
- `deploy/server-agent.service` も置き直し、`systemctl daemon-reload` します。コンテナの収集を足した版から、`TimeoutStartSec` が 3 分です(2 分のままだと、遅いときに途中で止められます)。

## 注意

- コンテナの収集は 30 秒で打ち切り、失敗したら `containers` を `null`(取得失敗)として、理由を `errors` に書いて送ります。画面では前回の一覧を薄く出します。
- NFS、CIFS、FUSE などのネットワークのファイルシステムは、容量を読みません(相手が止まったときに固まらないため)。
- 再起動が必要かは、Ubuntu では `/var/run/reboot-required`、dnf の系統では `needs-restarting -r`(無ければ `dnf needs-restarting -r`)を、`LC_ALL=C` で実行して判定します。判定できなければ「不明」(`null`)として送ります。
