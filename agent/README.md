# server-agent

各サーバーで動き、ホストの情報とリソースを集めて、server-dashboard の Worker に送るエージェントです。systemd の timer から 5 分ごとに起動し、1 回集めて送って終わります。取り込み API の形は [`docs/spec/ingest-api.md`](../docs/spec/ingest-api.md) にあります。

今の版が集めるもの: ホストの情報(OS、カーネル、稼働時間、再起動が必要か)、CPU、ロードアベレージ、メモリ、スワップ、ローカルのディスク(容量と inode)、時計の同期、OS の自動更新の設定、ネットワーク(IP アドレス、通信量、エラー)、待ち受けているポート(TCP と UDP。サービスかコンテナの名前)、直近のログイン 5 件(ユーザー名、接続元、時刻)、失敗した systemd の unit、更新できる OS パッケージ(apt、dnf)、Docker のコンテナの一覧(停止中を含む)、ZFS のプールの容量と状態。Podman のコンテナは、まだ集めません(「未対応」と送ります)。

## 導入(root で行う)

パッケージ(`.rpm` か `.deb`)を、[GitHub Releases](https://github.com/f8924919/server-dashboard/releases) の最新の `agent/vX.Y.Z` から取って入れます。以下の `X.Y.Z` は、その版に読み替えます。

1. パッケージを取ります。arch は `uname -m` で確かめます(`x86_64` なら rpm は `x86_64`、deb は `amd64`。`aarch64` なら rpm は `aarch64`、deb は `arm64`)。

   ```bash
   curl -fLO https://github.com/f8924919/server-dashboard/releases/download/agent/vX.Y.Z/server-agent-X.Y.Z-1.x86_64.rpm
   ```

   Ubuntu の例:

   ```bash
   curl -fLO https://github.com/f8924919/server-dashboard/releases/download/agent/vX.Y.Z/server-agent_X.Y.Z-1_amd64.deb
   ```

2. このリポジトリの workflow で作られたものかを確かめます。`gh` があれば、ビルドの証明で確かめます。下のコマンドには gh 2.68.0 以降(`--source-ref` が入った版)と `gh auth login` が要ります(証明は GitHub の API から取ります)。Ubuntu 24.04 の apt の gh は古く、`gh attestation` 自体がありません。使える `gh` が無ければ、手元の PC で同じファイルを確かめてから送ります。

   ```bash
   gh attestation verify server-agent-X.Y.Z-1.x86_64.rpm --repo f8924919/server-dashboard --signer-workflow f8924919/server-dashboard/.github/workflows/release-agent.yml --source-ref refs/tags/agent/vX.Y.Z
   ```

   `gh` が使えなければ、Release の `SHA256SUMS` と照らします(Release ごと書き換えられた場合は見抜けないので、証明の方が強い)。

   ```bash
   curl -fLO https://github.com/f8924919/server-dashboard/releases/download/agent/vX.Y.Z/SHA256SUMS && sha256sum -c --ignore-missing SHA256SUMS
   ```

3. 入れます。ローカルのシステムユーザー `server-agent`(ホームは `/`、シェルは nologin)が作られ、`/usr/bin/server-agent` と systemd の unit が置かれます。timer はまだ有効になりません。

   ```bash
   dnf install ./server-agent-X.Y.Z-1.x86_64.rpm
   ```

   Ubuntu:

   ```bash
   apt install ./server-agent_X.Y.Z-1_amd64.deb
   ```

   LDAP などに `server-agent` という名前のユーザーかグループが既にあると、何も置かずに止まります(ローカルのユーザーを作れないため)。名前が重ならないよう、LDAP 側を確かめます。

4. Docker のあるサーバーでは、`docker` グループに入れます。エージェントは Docker Engine API を読むだけ(GET)ですが、`docker` グループは実質 root と同じ権限なので、パッケージは自動では入れません。

   ```bash
   usermod -aG docker server-agent
   ```

5. 設定を置きます。`container_runtime` は `docker`、`podman`、`none` のどれかを、`package_manager` は `apt`、`dnf`、`none` のどれかを明示します。パッケージ情報はエージェントが更新せず、OS の定期更新(`apt-daily.timer`、`dnf-makecache.timer`)が作ったものを読むので、そちらを有効にしておきます。Docker の socket が `/var/run/docker.sock` でなければ、`docker_socket` に絶対パスで書きます(省略できます)。直近のログインをどこまで送るかは `logins` で選びます(省略できます)。`full`(既定。ユーザー名と接続元を送る)、`no_source`(接続元を送らない)、`none`(送らない)。

   ```bash
   install -m 0600 -o server-agent -g server-agent /usr/share/server-agent/config.example.json /etc/server-agent/config.json
   ```

   `/etc/server-agent/config.json` を編集し、送信先と、このサーバーの Service Token を入れます。送信先は `https://<ダッシュボードのホスト名>/api/ingest` の形で、パスが違うとエージェントは送りません(書き間違えた URL に Token を送らないため)。確かめるのはパスだけなので、ホスト名を誤ると、そのホストに Token が送られます。ホスト名はダッシュボードを開くときのものと同じか、よく確かめます(誤って送ったら、Token を作り直して古いものを失効させます)。権限が 0600 でないと、エージェントは送りません。設定はパッケージに含まれず、更新や削除で上書きも削除もされません。

6. 送らずに、集めた内容を確かめます。`server-agent` ユーザーと、そのグループ(`docker` を含む)の権限で動かします。

   ```bash
   setpriv --reuid=server-agent --regid=server-agent --init-groups --no-new-privs -- /usr/bin/server-agent -dry-run -config /etc/server-agent/config.json
   ```

   出力は送る payload そのものです。`errors` は、何も無ければキーごと省かれます。

   `sudo -u` や `su` は使いません。PAM のセッションを開くので、`pam_mkhomedir` や `pam_oddjob_mkhomedir` が設定されたサーバー(LDAP を使うものに多い)では、ユーザーのホームが作られることがあります。`setpriv` は PAM を通りません。systemd から動かすときも PAM を通りません。

7. timer を有効にします。設定に送信先と Token を書き終えてから行います。`enable --now` は timer をすぐ動かし、起動から時間がたっていれば、その場で 1 回送ります。

   ```bash
   systemctl enable --now server-agent.timer
   ```

   ```bash
   systemctl start server-agent.service && journalctl -u server-agent.service -n 20
   ```

   送れたら `server-agent: 送信した(next_interval_sec=300)` と出ます(「HTTP 200」とは出ません)。失敗したときの見分け方は、下の「送れないとき」にあります。

## TrueNAS で動かす

TrueNAS(25.10.8 で、導入と再起動の後の動作を確かめた)では apt でパッケージを入れられないので、`.tar.gz` を `/root` に展開し、画面の Init Script から動かします。OS の保護は外しません。公式の使い方ではないので、TrueNAS の大きな版の更新の後は、動いていることを確かめます。

`/root` は TrueNAS のアップデートで引き継がれますが、**OS を入れ直すか、起動ディスクを替えると消えます**。そのときは、この手順をやり直します。プールのデータセットには置きません。見張る相手のプールが止まると、エージェントも動けず、知らせられなくなるためです。

1. TrueNAS の画面の Credentials → Users で、ユーザーを作ります。シェルで `useradd` を使うと、設定に残らず消えます。

   - Username は `server-agent`。Create New Primary Group(同じ名前の主グループ)を選びます。
   - Disable Password を選びます。SMB Access、TrueNAS Access、Shell Access、SSH Access のどれにもチェックしません(シェルは自動で `nologin` になります)。sudo も与えません。

2. 手元の PC か TrueNAS のシェルで、`server-agent-X.Y.Z-truenas-amd64.tar.gz` を取り、「導入」の 2 と同じように確かめます。

   ```bash
   curl -fLO https://github.com/f8924919/server-dashboard/releases/download/agent/vX.Y.Z/server-agent-X.Y.Z-truenas-amd64.tar.gz
   ```

3. TrueNAS のシェルで、root になって展開し、設定を置きます。

   ```bash
   sudo tar -xzf server-agent-X.Y.Z-truenas-amd64.tar.gz -C /root
   ```

   ```bash
   sudo install -m 0600 /root/server-agent/config.example.json /root/server-agent/config.json
   ```

4. 送らずに、集めた内容を確かめます。timer から動くときと同じ制限の下で動きます。`errors` が無く、`disks` のプールの行の `used_bytes` と `total_bytes`(used + available)が `zfs list` と合えば進みます(`zpool list` の CAP は計算が違うので合いません)。

   ```bash
   sudo /root/server-agent/start.sh dry-run
   ```

   ```bash
   sudo zfs list -p -d 0 -o name,used,available
   ```

5. `sudo nano /root/server-agent/config.json` で、送信先と Service Token を書きます(「導入」の 5)。`package_manager` は `none` のままにします。TrueNAS のアプリの一覧も集めるなら、ユーザーを `docker` グループに入れて `container_runtime` を `docker` にします(実質 root と同じ権限になります)。
6. 動かします。すぐに 1 回送ります(最大 30 秒ほど待ちます)。

   ```bash
   sudo /root/server-agent/start.sh
   ```

   ```bash
   sudo journalctl -u server-agent.service -n 20
   ```

7. 画面の System → Advanced Settings → Init/Shutdown Scripts で、起動のたびに動くようにします。Type は Command、Command は `/root/server-agent/start.sh`、When は Post Init。これを忘れると、再起動の後に動きません(Stale になります)。

- 更新: 2 と 3 の 1 つ目で新しい版を展開し、6 を行います。設定は上書きされません。前の版に戻すときも同じです。
- `dry-run` の出力(ログインの接続元や、待ち受けているポートを含みます。Token は含みません)は、TrueNAS の journal にも残ります。
- 動かないとき: `sudo journalctl -t server-agent -n 20`。Init Script の失敗は TrueNAS の画面に出ないので、`start.sh` は理由をここに書きます。
- 外すとき: 画面で Init Script を消し、`sudo systemctl stop server-agent.timer` で止め、`/root/server-agent` とユーザーを消し、Service Token を失効させます。`/run` の unit は再起動で消えます。
- TrueNAS のアップデートの前の版で起動し直すと、`/root` もそのときの中身に戻ります。

## 送れないとき

`journalctl -u server-agent.service` のエラーで見分けます。

- `HTTP 403: {"error":"forbidden"}`(JSON): Access は通り、Worker が拒んだ。ダッシュボードの設定の画面で、このサーバーの Client ID(末尾の `.access` まで、余計な文字が無いか)と、有効になっているかを確かめます。Client ID は手で打たず、Cloudflare の画面からコピーして貼ります。
- `HTTP 302`: Access が Token を受け付けず、ログインの画面へ転送した。Access のアプリの Service Auth のポリシーにこの Token があるか(Allow のポリシーではなく)、設定の Client ID と Client Secret が合っているかを確かめます。エージェントは転送に従いません。
- `HTTP 4xx(HTML の応答。…)`: Worker 以外が返した。403 なら Access の拒否で、302 と同じ所を確かめます。404 や見覚えの無いページなら、`endpoint` のホスト名の誤りです(Token を作り直します)。
- `HTTP 400`: payload が取り込み API の検証を通らなかった。エラーの本文の `issues` に場所が出ます。

## 更新するとき

新しい版のパッケージを、導入の 1〜3 と同じように取って確かめ、入れます。timer が有効なら有効のままで、次の起動から新しい版で動きます。設定、ユーザー、`docker` グループの所属はそのままです。

```bash
dnf install ./server-agent-X.Y.Z-1.x86_64.rpm
```

Ubuntu は `apt install ./server-agent_X.Y.Z-1_amd64.deb`。

- 設定に新しい項目(`docker_socket` など)を書くのは、新しい版を入れた後にします。古い版は知らない項目のある設定を読まず、送りません。
- 0.2.0 からは、直近のログインのユーザー名と接続元を既定で送ります。送りたくないサーバーでは、先に `systemctl stop server-agent.timer` で止め、新しい版を入れ、設定に `logins` を書いてから `systemctl start server-agent.timer` で戻します。
- 0.3.0 からは、待ち受けているポートを送ります。出ている内容は、サーバーで `sudo ss -tulnp --cgroup` と見比べて確かめます(`--cgroup` の無い版では外します)。
- 0.2.0 からの項目が unit の制限の下で集まるかは、次の送信の後、ダッシュボードの詳細に「収集エラー」が出ていないことで確かめます。手で動かす `-dry-run` には unit の制限が掛からないので、これの代わりにはなりません。
- 更新したら、`journalctl -u server-agent.service` で送れていることを見ます。
- 同じ版を入れ直すときは、`dnf reinstall ./…rpm`、`apt install --reinstall ./…deb` を使います(`dnf install` は同じ版では何もしません)。
- 前の版に戻すときは、前の版のパッケージを取って `dnf downgrade ./…rpm`、`apt install --allow-downgrades ./…deb` を使います。設定に古い版の知らない項目(`logins` など)があれば、先に消します。

## 外すとき

```bash
dnf remove server-agent
```

Ubuntu は `apt remove server-agent`。timer と service を止めて無効にし、バイナリと unit を消します。設定(`/etc/server-agent/config.json`、Token を含む)とユーザー `server-agent` は残します(`apt purge` でも残します)。

完全に消すときは、続けて次を行います。

1. 設定とユーザーを消す。

   ```bash
   rm -r /etc/server-agent && userdel server-agent
   ```

2. ダッシュボードの設定の画面で、このサーバーを無効にする。
3. Cloudflare の Access で、このサーバーの Service Token を Service Auth のポリシーから外し、Token を削除する。

## 手で入れたものからの移行

パッケージより前の手順(手でビルドして `/usr/local/bin` と `/etc/systemd/system` に置いたもの)から移ります。設定、Token、ユーザー、`docker` グループの所属はそのまま使えます。

1. 先に、導入の 1〜2 でパッケージを取って確かめます。エージェントが止まる時間を短くするためと、取れなかったときに今の版を動かしたままにするためです。
2. 設定を控えます。Token が入っているので、root だけが読める場所に置き、移行を確かめたら消します。

   ```bash
   cp -p /etc/server-agent/config.json /root/config.json.bak
   ```

3. 止めて、手で置いたものを消します。`/etc/systemd/system` の unit が残ると、パッケージの unit より優先され、古いバイナリが動き続けます(パッケージを入れたときに警告が出ます)。戻せるようにしたければ、消す前に 3 つのファイルを写しておきます。

   ```bash
   systemctl disable --now server-agent.timer
   ```

   ```bash
   rm /usr/local/bin/server-agent /etc/systemd/system/server-agent.service /etc/systemd/system/server-agent.timer && systemctl daemon-reload
   ```

4. 導入の 3 でパッケージを入れ、6 で試し、7 で timer を有効にします(4 と 5 は済んでいます)。設定が変わっていないことは `cmp /etc/server-agent/config.json /root/config.json.bak` で確かめます。
5. ダッシュボードで、そのサーバーのエージェントの版が新しくなったことを確かめ、控えた設定と取ったファイルを消します。

- `/etc/systemd/system/server-agent.service.d/` に drop-in を置いていれば、それはパッケージの unit にも効きます。
- 既存のユーザーのホームは `/home/server-agent` のままです。`/` に揃えるなら `usermod -d / server-agent`(任意)。

## 開発

手元でビルドして試します(Go 1.24 以上)。

```bash
CGO_ENABLED=0 go build -o server-agent ./cmd/server-agent
```

`-dry-run` では、設定は `container_runtime` と `package_manager` だけで動きます。

```bash
echo '{"container_runtime":"none","package_manager":"none"}' > /tmp/agent.json && ./server-agent -dry-run -config /tmp/agent.json
```

出力をテストのデータにするときは、ホスト名などの環境固有の値を置き換えてから使います(リポジトリはパブリックです)。

パッケージは `packaging/build.sh <版> <出力先>` で作り、`packaging/test/run.sh` でコンテナの中で入れる・上げる・外すを確かめます(Docker が要ります。CI の `agent-packages` と同じ)。TrueNAS 用の `.tar.gz` は、CI で `packaging/test/truenas-test.sh` が確かめます(使い捨ての Ubuntu の仮想マシンで root で動かすもので、手元では動かしません)。リリースの手順は [`docs/workflow.md`](../docs/workflow.md) の「エージェントのリリース」にあります。

## 注意

- コンテナの収集は 30 秒で打ち切ります。一覧を取れなければ `containers` を `null`(取得失敗)として、理由を `errors` に書いて送り、画面では前回の一覧を薄く出します。一部のコンテナの詳細だけを取れなければ(1 個につき 5 秒まで待つ)、名前、イメージ、状態は送ります。画面では、そのコンテナの更新を、同じコンテナの前回の値で判定し(イメージが変わっていないときだけ)、前回の値も無ければ「判定不能(詳細を取れなかった)」と出します。
- NFS、CIFS、FUSE などのネットワークのファイルシステムは、容量を読みません(相手が止まったときに固まらないため)。ほかのマウントに覆われて見えないディスクも送りません。
- ローカルのディスクの容量の読み取りも、5 秒で打ち切ってほかの値を送ります。ただし、カーネルの中で止まった読み取りは `SIGKILL` でも消えないので、止まっている間はプロセスが残り、`server-agent.service` は毎回失敗して、約 9 分ごとに 1 つずつ増えます。`ps` で状態が `D` の `server-agent` が並んでいたら、`systemctl disable --now server-agent.timer` で止め、ディスクを調べてください。残ったプロセスは、読み取りが戻るか再起動すると消えます。
- ZFS は、`zfs` コマンドがあれば、マウントごとではなくプールごとに 1 行を送ります(使用率は、スナップショットと zvol を含むプール全体の値です)。プールの状態は `/proc/spl/kstat/zfs` から読みます。
  - パッケージの unit は `/dev/zfs` を見せないので、ZFS のある Ubuntu などでは容量を取れず、`disks` のエラーになります。次の drop-in を `/etc/systemd/system/server-agent.service.d/zfs.conf` に置き、`systemctl daemon-reload` します。

    ```ini
    [Service]
    PrivateDevices=no
    DevicePolicy=closed
    DeviceAllow=/dev/zfs rw
    ```

  - エラーの数が増えているだけで、状態が `ONLINE` のままのディスクは分かりません。TrueNAS などのアラートのメールと合わせて使います。
- 再起動が必要かは、Ubuntu では `/var/run/reboot-required`、dnf の系統では `needs-restarting -r`(無ければ `dnf needs-restarting -r`)を、`LC_ALL=C` で実行して判定します。判定できなければ「不明」(`null`)として送ります。
- 失敗した systemd の unit は、`LC_ALL=C systemctl list-units --state=failed --all --output=json` で読みます(system bus を通るので、専用ユーザーのままで読めます)。10 秒で打ち切り、失敗したら `systemd` を `null` として理由を `errors` に書きます。`--output=json` は systemd 246 から使えるので、それより古い systemd(例: Ubuntu 20.04、EL8)では毎回「取得失敗」になります。systemd で動いていないサーバーでは送りません。
- 直近のログインは `/var/log/wtmp`(足りなければ、回転した直前の 1 つ)から読みます。端末を開かない ssh(`scp`、コマンドだけの実行)と `sudo`、`su` は記録に残らないので出ません。Ubuntu 24.04 と 26.04 では、画面やシリアルコンソールから直接したログインも出ません(OS の `login` が `wtmp` に書かないため)。tmux のペインの記録は除きます。`wtmp` の無いサーバーでは送りません。OS の更新などでログインの記録が別の仕組みに移り(Ubuntu 26.04 は、`last` は標準で入りませんが、SSH のログインは `wtmp` に残ります)、古い `wtmp` だけが残ったサーバーでは、古いログインが出続けます(時刻で見分けます。そのときは `logins` を `none` にします)。root なら記録を消せるので、侵入の検知には使えません。設定を `no_source` に変えても、次にログインを集められるまでは、前に送った接続元がダッシュボードに残ります。
- 自動更新は、apt の標準の仕組み(`apt-daily.timer`、`unattended-upgrades`)か `dnf-automatic` の設定だけを見ます。実際に更新が成功しているかは見ません。別の仕組み(cron など)や dnf5 の自動更新は「なし」と出ます。
- 待ち受けているポートは、`ss` と同じ仕組み(netlink の sock_diag)でカーネルに問い合わせます。
  - サービスの名前は、socket を作ったプロセスの systemd の unit です。プロセス名は、権限を広げないと読めないので集めません。SSH でログインして手で動かしたもの(Podman の公開ポートなど)は `session-N.scope` と出ます。ユーザーの unit(`systemctl --user`)も、システムの unit と同じ形で出ます。
  - コンテナの名前が付くのは Docker だけです。
  - ファイアウォール(firewalld、ufw、クラウドの側の設定)は見ません。
  - 最初の問い合わせで、カーネルが診断用のモジュール(`tcp_diag`、`udp_diag`)を読み込むことがあります(`ss` を実行したときと同じです)。
- IP アドレスと待ち受けているポートを読むため、unit で `AF_NETLINK` を許しています。権限(capability)は空なので、ネットワークの設定は変えられません。
