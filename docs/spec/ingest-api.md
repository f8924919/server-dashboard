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
    "reboot_required": true,
    "clock_synced": true,
    "auto_updates": { "mode": "apply", "scope": "security" }
  },
  "resources": {
    "cpu_percent": 12.5,
    "load": [0.31, 0.42, 0.40],
    "mem_total_bytes": 8589934592,
    "mem_used_bytes": 5239606476,
    "swap_total_bytes": 4294963200,
    "swap_used_bytes": 1060864,
    "disks": [
      { "mount": "/", "total_bytes": 107374182400, "used_bytes": 51539607552, "inodes_total": 16384000, "inodes_used": 547323 }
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
        "started_at": "2026-11-15T10:00:00Z",
        "health": "healthy",
        "restart_count": 0
      }
    ]
  },
  "systemd": {
    "failed": [
      { "unit": "backup.service", "load": "loaded", "description": "Nightly backup" }
    ]
  },
  "logins": {
    "from_included": true,
    "items": [
      { "user": "alice", "at": "2026-12-17T01:23:45Z", "tty": "pts/0", "from": "192.0.2.10" }
    ]
  },
  "network": {
    "interfaces": [
      {
        "name": "eth0", "state": "up", "addresses": ["192.0.2.1/24", "2001:db8::1/64"],
        "rx_bytes": 123456789, "tx_bytes": 98765432,
        "rx_errors": 0, "tx_errors": 0, "rx_dropped": 33, "tx_dropped": 0
      }
    ]
  },
  "listeners": {
    "items": [
      { "protocol": "tcp", "port": 22, "addresses": ["0.0.0.0", "::"], "unit": "ssh.service", "container": null },
      { "protocol": "tcp", "port": 8080, "addresses": ["0.0.0.0", "::"], "unit": "docker.service", "container": "app-web-1" }
    ]
  }
}
```

- `host` と `resources` は必須。エージェントは、これらを集められなければ送らずに失敗で終わる(サーバーは Stale に見える)。
- `packages`、`containers`、`systemd`、`logins`、`network`、`listeners`、`zfs_pools` は、**省略**と **`null`** を区別する。
  - 省略: そのエージェントが集めない(古い版など)。Worker は、その回の受信を「未収集」として記録する。以前の受信で値があっても、それを最新として扱わない(古い値が今の状態に見えないように)。
  - `null`: 集めようとして失敗した。`errors` に理由を入れる(例: `[{"source": "docker", "message": "permission denied"}]`)。Worker は前回の値を消さず、「取得失敗」として扱う。
- `errors` は省略できる。`{ "source", "message" }` の配列。エージェントが値を上限に収めるために切り詰めたときも、ここに書く。値の一部だけを集められなかったときは、集められた分を送り、理由をここに書く。
- エージェントの収集全体に 130 秒の締め切りを設ける。超えたら、まだ集めていない項目を `null` にして、そこまでの値を送る。送信の 30 秒を足しても、systemd の `TimeoutStartSec`(3 分)の中で終わるように。ただし、コマンドそのものがカーネルの中で止まった(割り込めない待ち)ときは、締め切りが効かない。
- `containers.runtime` は `docker`、`podman`、`none`。エージェントは自動で判定せず、設定の `container_runtime` に従う。
  - `docker`: `supported: true` で一覧を送る。
  - `podman`: MVP では `supported: false`、`items: []`。画面は「未対応」と表示する。
  - `none`: `supported: false`、`items: []`。画面は「コンテナなし」と表示する。
- `packages.manager` は `apt` か `dnf`。エージェントは自動で判定せず、設定の `package_manager`(`apt`、`dnf`、`none`)に従う。`none` なら `packages` を省略する。
- エージェントはパッケージ情報を自分では更新しない(`apt update` や `dnf makecache` には root が要るため)。OS の定期更新(Ubuntu の `apt-daily.timer`、dnf 系の `dnf-makecache.timer`)が作ったキャッシュを読むだけ。`checked_at` は、そのキャッシュが最後に更新された時刻。分からなければ `null`。apt では、`apt update` の成功で触られる `/var/lib/apt/periodic/update-success-stamp` の時刻。無ければ `/var/lib/apt/lists/` の Release ファイルの最新の時刻(apt はこれをリポジトリの公開時刻に合わせるので、取得した時刻より古く出る)。dnf では、システムのキャッシュの primary メタデータ(`repodata/*-primary.xml*`)のうち最新の時刻。`dnf-makecache.timer` が確かめて中身に変化が無いとき、進むのは primary の時刻だけで、`repomd.xml` は中身が変わったときしか書き換わらない(AlmaLinux の実機で確かめた)。最新の 1 つだけを見るので、一部のリポジトリだけ取得に失敗し続けても、この時刻には表れない。
- パッケージの収集全体に 60 秒の締め切りを設ける。超えたら `packages: null` にして、`host` と `resources` は送る。
- `upgradable` の各項目は `{ "name", "current", "candidate", "security" }`。
  - コマンドの出力に読めない行があれば、その行だけを飛ばして残りを送り、`errors` に書く。1 件も読めなければ `packages: null` にする(「更新なし」に見えないように)。
  - apt の取り方: `apt list --upgradable --all-versions`。取得元(Suite の名前)は空白を含むことがある。
  - dnf では、`name` に arch を付ける(`glibc.x86_64`)。同じ名前で arch の違うパッケージがあるため。`current` は、入っている版が複数あれば(kernel など)` / ` でつなぐ。入っていない(新しい依存)なら空文字列。
  - dnf の取り方: `dnf -q -C check-update`(終了コード 100 = 更新あり、0 = 無し)。`-C` で、ネットワークから取り直さずシステムのキャッシュだけを読む(root でない利用者でも、systemd の制限の下で読めることを AlmaLinux 9 の実機で確かめた)。現在の版は `rpm -qa`、セキュリティは `dnf -q -C updateinfo list --security --available` に name.arch が挙がるか(アドバイザリより新しい版が出ていることがあるので、版では比べない)。updateinfo が失敗したら、一覧は送り、`security` を `null` にして `errors` に理由を書く。`security` は、apt では、入っている版より新しい版のどれかの取得元が `-security` のリポジトリか(セキュリティの版の後に、`-updates` にさらに新しい版が出ていることがあるので、候補の版だけでは決めない)、dnf では `dnf updateinfo` でセキュリティの更新に挙がっているかで決める。判定できなければ `null`。
- `reboot_required` は、Ubuntu では `/var/run/reboot-required` の有無、dnf の系統では `needs-restarting -r` の結果。単体の `needs-restarting`(dnf-utils)が無ければ、dnf のプラグイン版 `dnf needs-restarting -r`(dnf-plugins-core)を使う。文言を英語に固定するため `LC_ALL=C` で実行する(日本語のロケールでは文言が日本語になる)。`needs-restarting` はエラーのときも終了コード 1 を返すので、終了コードと標準出力の文言(「Reboot is required」/「Reboot should not be necessary」)の両方が合うときだけ `true`/`false` にする。それ以外は `null`。
- docker のコンテナは、Docker Engine API(既定の socket は `/var/run/docker.sock`、設定の `docker_socket` で変えられる)の GET だけで集める。一覧(`/containers/json?all=1`)、コンテナごとの inspect(`image` は `Config.Image`、`started_at` は `State.StartedAt`)、イメージごとの inspect(`repo_digests` は `RepoDigests`)。停止中のコンテナも含める。「稼働中」は `state` が `running` のものだけを指す(`restarting`、`paused` は含めない)。画面の「稼働 m」と、本文を減らす順で使う。コンテナの収集全体に 30 秒、inspect 1 回に 5 秒の締め切りを設ける。一覧を取れなければ `containers: null` にする。
- 一部のコンテナかイメージの inspect だけが失敗したら(締め切りを超えたものを含む)、そのコンテナに `incomplete: true` を付けて全部を送り、`errors`(`source` は `docker`)に、最初の理由、取れなかった数、先頭の 3 件の名前(長ければ切る)を書く。`{}` のように、名前か状態(イメージでは ID)の無い応答も失敗とする。コンテナの inspect が失敗したものは、一覧にある名前、イメージ、状態、health、Compose のラベルだけを送り、`started_at` は `null`、`repo_digests` は空、`restart_count` は省略する。イメージの inspect が失敗したものは、`repo_digests` だけが空になる。応答しないコンテナが 6 個以上あると、30 秒を使い切り、後ろのコンテナも `incomplete` になる。`incomplete` で `repo_digests` が空のコンテナには、Worker が、同じサーバーの前回の値にある同じコンテナ(`name`、`image_id`、`image` が同じ)の `repo_digests` を引き継いで保存する(イメージ ID が同じなら中身も同じなので、分かっていた更新を画面から消さない)。コンテナの inspect が失敗し(`restart_count` が無い)、`image` がイメージ ID なら(タグが別のイメージに移ると、一覧ではそうなる)、`image` は比べず、前回の値を引き継ぐ。既知の穴: 同じイメージのまま、イメージ ID を指定して作り直した(または、別のタグで作り直し、次の受信までにそのタグも移った)コンテナの inspect が失敗すると、送られる値が同じで見分けられず、inspect が成功するまで、前の参照と、その更新を出す。引き継いだ結果が 256 KiB を超えるなら引き継がない。状態、health、`started_at`、`restart_count` は引き継がない。`incomplete` は 0.4.0 で足した項目で、無ければ `false` と同じ。
- `health` は、inspect の `State.Health.Status`(`starting`、`healthy`、`unhealthy`)。healthcheck が無い(`State.Health` が無い、または `none`)か、ほかの値なら `null`。`restart_count` は、inspect の最上位の `RestartCount`(0 以上の整数)。Docker が再起動の方針(restart policy)で起動し直した回数で、コンテナを作り直すか、手で起動し直すと 0 に戻る。Docker は unhealthy だけでは再起動しない。どちらも 0.1.1 で足した項目で、古いエージェントは送らない(Worker は省略を「不明」として扱う)。
- `name` は先頭の `/` を除いた名前。`state` は Docker の状態(`running`、`exited` など)をそのまま送る。`started_at` は、一度も起動していなければ `null`。
- `compose_project` と `compose_service` は、コンテナのラベル `com.docker.compose.project` と `com.docker.compose.service` から取る。Compose 以外のコンテナでは `null`。Compose のファイルの場所や環境変数は送らない。
- 時刻は UTC の RFC 3339。大きさはバイト、時間は秒。
- 知らない項目は無視する(エージェントが先に新しくなっても受け付けられるように)。
- `systemd.failed` は、system の unit のうち、状態(ACTIVE)が `failed` のもの。`LC_ALL=C systemctl list-units --state=failed --all --output=json --no-pager` で取り、`active` が `failed` の要素だけを採る。`unit` は unit の名前、`load` は LOAD の状態(`loaded`、`not-found` など。`not-found` は unit のファイルが消えている)、`description` は説明(無ければ空文字列)。締め切りは 10 秒で、失敗や締め切りなら `systemd: null` と `errors`(`source` は `systemd`)。`/run/systemd/system` が無い(systemd で動いていない)なら `systemd` を省略する。0.1.1 で足した項目。
  - timer で動く unit は、起動された `.service` が failed として出る(timer 自体は failed にならない)。`Restart=` で再起動を繰り返している unit は failed にならないので、出ない。ユーザーの unit(`systemctl --user`)は含めない。
- 次は 0.2.0 で足した項目。古いエージェントは送らない。Worker は、`host`、`resources` の中の項目の省略を `null`(不明)と同じに扱う。
  - `swap_total_bytes`、`swap_used_bytes`: `/proc/meminfo` の `SwapTotal` と、`SwapTotal` − `SwapFree`。スワップが無ければどちらも 0。読めなければ `null`。
  - `disks[].inodes_total`、`inodes_used`: statfs の `f_files` と、`f_files` − `f_ffree`。総数が 0 のファイルシステム(vfat、btrfs)では、どちらも `null`。
  - `clock_synced`: カーネルの時計が同期しているか。`adjtimex` を読むだけで呼び、`maxerror` が 16 秒より小さければ `true`(`timedatectl` の `NTPSynchronized` と同じ判定)。失敗なら `null` と `errors`(`source` は `clock`)。
  - `auto_updates`: OS のパッケージの自動更新の設定。`mode` は `apply`(自動で入れる)、`download`(取るだけ)、`off`。`scope` は `security`、`all`、`null`(分からないか、`mode` が `off`)。設定だけを見て、実際に成功しているかは見ない。設定の `package_manager` が `none` なら省略する。読めなければ `null` と `errors`(`source` は `auto_updates`)。
    - timer が有効か: `/etc/systemd/system/timers.target.wants/` に、その timer のリンクがあり、`/etc/systemd/system/<timer>` が `/dev/null` へのリンク(mask)でない。
    - apt: `LC_ALL=C apt-config dump`(締め切り 5 秒)で読む。キーは大文字と小文字を区別しない。読めない設定ファイルがあっても終了コードは 0 なので、標準エラーに `Unable to read` があれば読めなかったものとする。apt の標準の仕組み(`/usr/lib/apt/apt.systemd.daily`)だけを見る。
      - 前提: `apt-daily.timer` が有効で、`APT::Periodic::Enable` が `0` でなく、`APT::Periodic::Update-Package-Lists` が無効(無いか、`0` か空)でない。満たさなければ `off`(一覧が古いままで、新しい更新が入らないため)。
      - `APT::Periodic::Unattended-Upgrade` が無効でなく、`/usr/bin/unattended-upgrade` があるとき: `apt-daily-upgrade.timer` が有効なら `apply`、無効なら `download`(`apt-daily.timer` の側がダウンロードだけを行う)。
      - それ以外で、`APT::Periodic::Download-Upgradeable-Packages` が無効でなければ `download`(`scope` は `all`)。ほかは `off`。
    - apt の `scope`(`unattended-upgrade` を使うとき): `Unattended-Upgrade::Origins-Pattern` に値があるか、`Allowed-Origins` に値が 1 つも無ければ `null`。`Allowed-Origins` のどれかが `-updates` で終われば `all`。すべてが `${distro_id}:${distro_codename}` か `-security` で終わるものなら `security`(Ubuntu の既定。基本の配布元は、リリースの後に更新が入らない)。ほかは `null`。要素は `Allowed-Origins::<名前>` の形も読む。
    - dnf: `dnf-automatic-install.timer` が有効なら `apply`。`dnf-automatic.timer` が有効なら `/etc/dnf/automatic.conf` に従い、`apply_updates` が真なら `apply`、`download_updates` が真なら `download`、ほかは `off`。`dnf-automatic-download.timer` が有効なら `download`。どれでもなければ `off`(`dnf-automatic` が入っていない場合を含む)。複数が有効なら、強い方(`apply`、`download`、`off` の順)。`scope` は、`upgrade_type` が `security` なら `security`、`default` か指定が無ければ `all`。
  - `logins`: 直近のログイン 5 件。新しい順。`/var/log/wtmp` のバイナリの記録(amd64 は 1 件 384 バイト、arm64 は 400 バイト)のうち、`USER_PROCESS` のものを後ろから読む。足りなければ、回転した直前の 1 つ(`wtmp.1` か `wtmp-<日付>`。圧縮したものは読まない)も読む。`user`、`tty` は記録のまま、`from` は記録の接続元(無ければ `null`)、`at` は記録の時刻。接続元が `tmux(` で始まる記録(tmux のペイン)は除く(本当のログインが押し出されるため)。時刻が 1970〜9999 年に収まらない記録は、その 1 件だけを捨てる。
    - 端末を開かない ssh(scp、コマンドだけの実行)や、`sudo`、`su` は、この記録に残らないので出ない。記録は root なら消せるので、侵入の検知には頼れない。
    - 設定の `logins` で選ぶ: `full`(既定)、`no_source`(`from` をすべて `null` にし、`from_included` を `false` にする)、`none`(`logins` を省略する)。`no_source` に変えた後も、次に `logins` を集められるまでは、前回の接続元が残る。
    - `wtmp` に残らないログインは送らない。Ubuntu 24.04 と 26.04 では、画面やシリアルコンソールからの直接のログインが当たる(`login` が `wtmp` に書かない)。systemd のログからは拾えるが、エージェントに広い閲覧の権限が要るので、読まない。
    - `/var/log/wtmp` が無ければ省略する。大きさが 1 件の倍数でないなど、読めなければ `null` と `errors`(`source` は `logins`)。回転した直前の 1 つだけが読めなければ、`/var/log/wtmp` の分を送り、`errors` に理由を書く(その分が 0 件なら `null`。「記録なし」に見えないように)。
  - `network`: ネットワークのインターフェース。`/sys/class/net/<名前>/device` があるもの(物理か、VM に割り当てられたもの)、既定の経路に使われているもの、それらの物理のものが参加するブリッジ、VLAN、bond(0.5.1 から)だけ。最後のものは、`uevent` の `DEVTYPE` が `bridge`、`vlan`、`bond` で、`lower_<名前>` をたどると `device` のあるものに着くこと。ケーブルを抜いていても送る。種類を絞るのは、VM ごとの macvtap なども物理のものを下に持つため。既定の経路は、`/proc/net/route` の宛先とマスクがどちらも 0 の行と、`/proc/net/ipv6_route` の `::/0` の行。どちらも拒否の経路(フラグ `0x0200`)は除く(IPv6 では、カーネルが `lo` に拒否の `::/0` を持つ)。`ipv6_route` が無ければ(IPv6 を切ったサーバー)、IPv6 の既定の経路は無いものとする。並びは、既定の経路、物理、ほかの順で、16 を超えるなら後ろから落とす。Docker の bridge や veth、VM だけのブリッジは含めない。物理のものを通った通信は、上のブリッジなどにも数えられるので、足し合わせない。`state` は `operstate`。`addresses` は CIDR の形で、リンクローカルを除く。`rx_*`、`tx_*` は起動からの累計(`statistics/`)で、`uptime_sec` を読んだ直後に読む(後の収集に掛かる時間で、平均がずれないように)。読めなければ `null` と `errors`(`source` は `network`)。
    - IP アドレスを読むには、カーネルに netlink で問い合わせる。そのため unit の `RestrictAddressFamilies` に `AF_NETLINK` を足す。
- 通信量の平均は Worker が計算する。前回集められた `network` と今回の、累計の差を `uptime_sec` の差で割り、保存する値に添える(`rx_bytes_per_sec`、`tx_bytes_per_sec`)。エラーの増えた数(`errors_delta`。受信と送信の合計)も、同じ 2 回の差。`network` の取得に失敗した回を挟んでも食い違わないように、集めたときの `uptime_sec` を `network` と一緒に保存し、受信時刻は `network` を集めた受信のものを使う。次のどれかなら `null`: 前回の値(同じ名前のインターフェース)が無い、`uptime_sec` が増えていない、`uptime_sec` の差と Worker の受信時刻の差が 60 秒を超えて違う(間に再起動か、VM の巻き戻しがあった)、累計のどれかが減った。payload にこれらの項目があっても使わない。
- `listeners`(0.3.0 で足した項目): 待ち受けているポート。TCP の LISTEN と、UDP の相手の決まっていない socket。確立した TCP の接続と、相手を決めた(connect した)UDP は含めない。相手を決めずに送るだけの UDP(DNS の問い合わせなど)は、待ち受けと区別できないので入ることがある。ホストのネットワークの名前空間だけを見る。
  - カーネルに netlink(sock_diag)で問い合わせる。権限は要らない。UDP だけが読めなければ、TCP だけを送り、`errors`(`source` は `listeners`)に理由を書く。TCP が読めなければ `null` と `errors`。問い合わせ全体の締め切りは 5 秒。
  - `addresses` は待ち受けているアドレス。IPv4 射影アドレス(`::ffff:127.0.0.1`)は IPv4 に直す。インターフェースを限った待ち受け(`SO_BINDTODEVICE`)も、アドレスだけを送る(`0.0.0.0` なら、実際より広く見える)。`protocol`、`port`、`unit`、`container` が同じものは 1 件にまとめる(`0.0.0.0` と `::` など)。アドレスが 16 を超えるときは、`0.0.0.0` と `::`、ほかのループバックでないもの、ループバックの順に残す(外向きのものを「このサーバーの中だけ」に見せないため)。
  - `unit`: socket を作った cgroup の番号を、`/sys/fs/cgroup`(cgroup v2)のディレクトリの inode 番号と突き合わせ、パスの最も深い `.service`、`.socket`、`.scope` の名前を採る。コンテナの cgroup(Docker の `docker-<id>.scope` か `<id>`、Podman の `libpod-<id>.scope`)の中なら、その名前を採る。cgroup が既に消えているか、そのような名前が無いか、cgroup v1 なら `null`(不明)。`unit` は socket を**作ったとき**のプロセスのものなので、使っているサービスと違うことがある: socket の受け渡し(`ssh.socket` など)、カーネルの待ち受け(NFS のマウントに伴うものは、マウントしたプロセスの unit か `null`)、Podman の公開ポート(`podman` を動かしたセッションの `session-N.scope` など)。
  - `container`: Docker のコンテナの名前。コンテナの cgroup の番号(ホストのネットワークを使うもの)か、公開しているポート(inspect の `NetworkSettings.Ports`。プロトコル、ポート、アドレスが一致するもの)から決める。Docker は、`docker-proxy` を使わない設定でも、公開しているポートを自分で待ち受けるので、一覧に現れる。inspect だけにあって待ち受けに無いものは足さない(routed のネットワークなど、ホストでは待ち受けていないものがあるため)。コンテナを集めていないか、失敗したら `null`。
  - プロセスの名前と PID は送らない(ほかのユーザーのプロセスの分は、権限を広げないと読めない)。ファイアウォールの設定も見ない。
- `zfs_pools`(0.5.0 で足した項目): 読み込まれている ZFS のプールの名前と状態。例: `{ "items": [{ "name": "tank", "state": "ONLINE" }] }`。`state` は ZFS が示す文字をそのまま送る(`ONLINE` が正常)。ZFS が無ければ省略する。一部だけ読めなければ、読めた分と `errors`(`source` は `zfs_pools`)。容量は `disks` に入れる。
  - `/proc/spl/kstat/zfs/<プール>/state` を読む。`zpool` コマンドは、プールが止まると戻らないことがあるので使わない。`$` で始まる名前(プールを探すときに ZFS が作る一時的なもの)は除く。`zfs` コマンドが無ければ省略する(LXC の中では、コマンドが無くてもホストのプールが見えるため)。
- `disks` は、ローカルのブロックデバイスのファイルシステムだけ。NFS などのネットワークのファイルシステムは含めない(相手が止まったときに固まらないため)。別のマウントに覆われて、そのパスから見えないものも含めない(容量をパスで読むので、覆った側の値になるため)。
  - ZFS は、`zfs` コマンドがあれば(0.5.0 から)、マウントごとではなく 1 プール 1 行にする。値は、プールの一番上のデータセットの `used` と、`used` + `available`(スナップショットと zvol を含む)。`mount` は、プールが `/` にあれば `/`、ほかは一番上のデータセットの `mountpoint`、それが無いか `/` ならプールの名前。inode は `null`。マウントごとの容量(statfs)は、空きをプールで共有するので、使用率にならないため。
  - プールは 1 つずつ名前を渡して `zfs list` で読む(名前を渡さないと、止まったプールを黙って飛ばして成功で終わる)。取れなければその行を送らず、`errors` の `disks` に理由を書く。statfs の値で代えない(約 0% に見え、通知が誤って解消になるため)。締め切りは 1 プール 10 秒で、並べて読む。
- `mem_used_bytes` は `MemTotal` − `MemAvailable`。`zfs` コマンドがあれば(0.5.0 から)、ZFS のキャッシュ(ARC)のうちすぐ空けられる分(`arcstats` の `size` − `c_min`)も引く。`MemAvailable` は ARC を空きに数えないため。
- TrueNAS(`midclt` コマンドと `/etc/version` で見分ける)では、`os` を `TrueNAS 25.10.8` の形にし、`reboot_required` は `null`(0.5.0 から)。`/etc/os-release` は元の Debian のままで、apt で更新しないので Debian の見分け方も使えないため。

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
| 文字列 | `agent_version` 64、`hostname` 253、`os`・`kernel` 256、`arch` 32、`mount` 1024、`errors[].source` 32、`errors[].message` 512、`systemd.failed[].unit`・`description` 256、`load` 32、`logins.items[].user`・`tty` 64、`from` 256、`network.interfaces[].name` 32、`state` 32、`addresses[]` 64、`listeners.items[].unit` 256、`addresses[]` 64、`zfs_pools.items[].name` 256、`state` 32、そのほか 512 文字まで |
| 時刻 | RFC 3339 |
| `cpu_percent` | 0〜100 の有限の数 |
| `load` | 0 以上の有限の数を 3 つ |
| バイト、`uptime_sec` | 0 以上の安全な整数(2^53 − 1 まで) |
| 件数 | `disks` 64、`errors` 20、`upgradable` 2000、`containers.items` 500、`repo_digests` 16、`systemd.failed` 100、`logins.items` 5、`network.interfaces` 16、`addresses` 16、`listeners.items` 200、その `addresses` 1〜16、`zfs_pools.items` 32 |
| `listeners.items[].protocol`、`port` | `tcp`・`udp`、1〜65535 の整数 |
| `health` | `starting`、`healthy`、`unhealthy`、`null` |
| `restart_count` | 0 以上の安全な整数 |
| `auto_updates.mode`、`scope` | `apply`・`download`・`off`、`security`・`all`・`null` |

エージェントは、送る前に同じ制限に収める(件数は切り詰め、文字列は切り、`errors` に書く)。`errors` を切り詰めるときは、`source` ごとに最初の 1 件を先に残す(ある項目の大量の失敗で、ほかの項目の理由が消えないように)。本文全体の 256 KiB にも収める。超えるときは、一覧の後ろを次の順に減らす(`packages` と `containers` の有無と無関係に)。`upgradable` のセキュリティでないもの、停止中のコンテナ、`upgradable` のセキュリティが不明のもの、稼働中のコンテナ、`upgradable` のセキュリティのもの、`listeners.items`、`systemd.failed`。`listeners.items` は、件数を 200 に切り詰めるときも、ほかの機器から届きうるもの(ループバック以外のアドレスを持つもの)を先に、その中では TCP を先に残す。`systemd.failed` は普通は数 KB だが、最悪(100 件、各 256 文字の名前と説明がすべて 6 バイトのエスケープ)では約 300 KB になり、それだけで上限を超えうるので、最後の段で減らす。`containers.items` の件数を 500 に切り詰めるときも、稼働中を先に残す。1 つの項目のために本文全体が拒否され、サーバーが Stale に見え続けることを避けるため。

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

コンテナごとに、同じタグの新しいイメージがレジストリにあるかを判定する。タグが版の形なら、より新しい版のタグがあるかも調べる(下の「新しい版のタグ」)。payload の `image` と `repo_digests` は信頼できない入力として扱う。

### 参照の正規化

- `image` を Docker と同じ規則で分ける。最初の要素に `.` か `:` があるか `localhost` ならレジストリ、無ければ docker.io。docker.io で `/` が無ければ `library/` を付ける。タグが無ければ `latest`。
- リポジトリの名前とタグは OCI の文法で確かめる。名前は 255 文字まで。
- 問い合わせるレジストリは docker.io、ghcr.io、lscr.io だけ。token の発行元は、docker.io は auth.docker.io、ghcr.io と lscr.io は ghcr.io だけを認める(https、ポートと userinfo なし)。
- `repo_digests` の名前も同じ規則で正規化し、問い合わせる参照と同じリポジトリの digest だけを比べる。

### 確認(Cron、毎時)

- 有効なサーバーのコンテナから、(参照, サーバーの `host.arch`)の組を集める。`repo_digests` が空のもの、正規化できないもの、一覧に無いレジストリのものは問い合わせない。
- `image_checks` の行のうち、確かめてから 50 分を過ぎたものを、まだ確かめていないもの、古いものの順に確かめる。`unauthorized` と `not_found` で終わったものは 24 時間おきで、ほかのものの後に回す(同じサーバーの、ほかの参照の確認を止めないため)。順番はサーバーごとに回す: その回に使った要求の数が一番少ないサーバーの参照を次に選び、同じなら先になるサーバーを毎時ずらす。乗っ取られた 1 台が架空の参照を大量に送っても、ほかのサーバーの確認を止めないため。使われなかった分は、残りのサーバーに回る。回数制限(429)を返したレジストリには、その回はもう送らない。429 は、段階と本文の先頭、回数のヘッダーをログに出す。1 回の Cron の外への要求は 40 回まで(Workers の無料プランの上限 50 に収める)。参照を始める前に、その参照の最大の回数が残っていることを確かめる。
- 1 つの参照の確認:
  1. 匿名で HEAD を送り、401 の challenge から token を取る(scope は自分で作る)。challenge と token は Cron の中で使い回す。
     - docker.io は、Worker の Secret `DOCKERHUB_USERNAME` と `DOCKERHUB_TOKEN` が両方あれば、token を取る要求にだけ Basic 認証で付ける(送り先は、一覧で認めた token の発行元 `auth.docker.io` だけ)。manifest の要求とログには出さない。片方だけなら、どちらも無いものとして匿名で取る。
     - ログインが 401 / 403 で拒まれたら、警告をログに出し、その回の docker.io は匿名で取り直す(誤った Secret で、すべてのイメージを `unauthorized` にしないため)。
  2. token 付きで、タグの manifest に HEAD を送る(Accept は OCI と Docker の index と manifest)。`Docker-Content-Digest` をタグの digest として必ず保存する。
  3. どのコンテナでも、タグの digest が手元の digest と一致すれば、ここで終わる。
  4. 一致しないものがあれば、タグの index を GET し(Content-Type が無ければ本文で index かを見分ける)、`os` が linux で `architecture` が `host.arch` の manifest の digest を取る(タグが単一の manifest なら、その digest)。候補が無ければ `no_platform`、複数なら `ambiguous_platform`。
  5. 手元の digest のうち、まだ調べていないものを(1 回に 3 個まで。サーバーごとに 1 つずつ順に)digest で GET し、同じ arch の manifest の digest を取る。digest で取った中身は変わらないので、`manifest_platforms` に保存して使い回す。レジストリに無かった(404)ものだけは、24 時間たったら確かめ直す(一時的な 404 のことがあるため)。
  6. 手元の digest の arch の manifest がどれも 4 と一致せず、`image_id` が手元の digest のどれとも違う(従来の保存方式で、`image_id` は config の digest)なら、4 の manifest を GET して config の digest を保存する。manifest の形だけが変わった場合(media type の変換、圧縮の違い)と、手元の digest がレジストリから消えた場合に、中身で比べるため。
- 転送(3xx)には従わない。1 つの要求の締め切りは 10 秒、本文は 256 KiB まで。
- 失敗の区分: `unauthorized`(token を付けても 401 / 403)、`not_found`(404)、`rate_limited`(429)、`realm_not_allowed`、`no_platform`、`ambiguous_platform`、`http`、`network`。
- 1 つの参照で想定外の例外(応答の形が崩れているなど)が起きたら、その参照を `http` の失敗として記録し、ほかの参照の確認を続ける。
- 参照の行は、最初に確かめたときに作る(行の無い参照は「確認待ち」)。使われている行の `seen_at` は 12 時間ごとに書き直し、使われなくなって 7 日たった行は消す。

### 判定(読むとき)

上から順に、最初に当てはまるものにする。

| 条件 | 結果 |
|---|---|
| `incomplete` で、`repo_digests` が空(前回の値も無い) | 判定不能(詳細を取れなかった) |
| `image` がイメージ ID(タグが外れた) | 判定不能(タグが無い) |
| digest 指定(`@sha256:`) | 判定不能(digest 指定) |
| 文法に合わない | 判定不能(参照を読めない) |
| 一覧に無いレジストリ | 判定不能(対象外のレジストリ) |
| `repo_digests` が空 | 判定不能(ローカルでビルド) |
| 同じリポジトリの digest が無い | 判定不能(取得元が違う) |
| タグの digest がまだ無い | 失敗の区分があれば判定不能(その理由)、無ければ確認待ち |
| タグの digest が手元の digest にある | 最新 |
| 今のタグの digest について、arch の manifest の digest が無い | 判定不能(理由)か確認待ち |
| arch の manifest の digest が手元の digest にある | 最新 |
| 手元の digest のどれかの、同じ arch の manifest の digest が一致する | 最新(index だけが変わった) |
| まだ調べていない手元の digest がある | 判定不能(理由)か確認待ち |
| `image_id` が手元の digest のどれとも違い、config の digest がある | `image_id` と一致すれば最新、違えば更新あり |
| 手元の digest の、同じ arch の manifest の digest が分かっていて、違う | 更新あり |
| それ以外 | 判定不能(手元のイメージの情報がレジストリに無い) |

- タグの digest を最後に確かめたのが 24 時間より前か、最後の確認が失敗していれば、確かめた時刻を添える。

### 新しい版のタグ

版を固定したタグ(例 `2026.11.0`)は中身が変わらず、上の判定では常に最新になる。そこで、レジストリのタグの一覧から、より新しい版のタグを探す。

- 対象のタグ: `v`(任意)、2〜4 個の数字を `.` でつないだもの、`-` と英字で始まる接尾辞(任意。例 `-alpine`)の順の形。数字は 1 個 9 桁まで。次は対象にせず、画面にも何も添えない。
  - 数字が 1 個のもの(`16-alpine` など。そのメジャーの中で動くタグなので、digest の判定で足りる)。
  - 開発版。接尾辞が `-rc`、`-alpha`、`-beta`、`-dev`、`-pre`、`-nightly`、`-snapshot`、`-next`、`-canary` で始まるもの(大文字小文字を区別しない)と、`8.5.0RC4` のように `-` が無く続くもの。
- 候補: 今のタグと、`v` の有無、数字の個数、接尾辞がすべて同じタグだけ。数字を左から比べ、今より大きいもののうち最大の 1 つを選ぶ。メジャーの違いは区別しない。
- 調べる参照: `image_checks` で、タグの digest が 1 度は取れていて、最後の失敗が `unauthorized` と `not_found` でなく、24 時間以内に使われていたもの。arch によらず、参照ごとに 1 行。
- 要求: `/v2/<リポジトリ>/tags/list?n=2000` を GET する。1 つの参照で、1 回の Cron に 3 ページまで。続きがあるかは `Link` の `rel="next"` の有無だけで決め、その URL は使わず、`last` を付けて自分で組み立てる。読み切れなければ、どこまで読んだか(`cursor`)を保存し、次の回に続きから読む。
  - docker.io は名前の順に返す。版の形のタグがある範囲(先頭から数字で始まるタグまで。`v` 付きは `v` から、`v` と数字で始まるタグまで)だけを読む。読み終えたら、次は範囲の先頭から読み直す。
  - ghcr.io と lscr.io は、作られた順に返す(2026-12 に ghcr.io で観測。文書には無い)。1 ページに収まるなら毎回全体を読む。収まらなければ、一度全体を読んだ後は、増えた分だけを読む。`cursor` は、読んだ最後のタグの 1 つ前にする。続きが必ず 1 件以上返るので、空なら `cursor` のタグが消えたと分かり、先頭から読み直す。
- 間隔: 読み切れたら 23.5 時間(およそ 1 日 1 回)、読んでいる途中と `rate_limited` は 50 分(次の回)、`unauthorized` と `not_found` は 23.5 時間、ほかの失敗は 5.5 時間。まだ確かめていないもの、古いものの順で、上の確認と同じくサーバーごとに回す(今どのサーバーも使っていない参照は、まとめて 1 台分と数える)。
- 上限: 1 回の Cron で外への要求は 8 回まで。上の確認の 40 回、GitHub の 1 回と合わせて 49 回で、Workers の無料プランの上限 50 に収める。上の確認と GitHub の確認が書き終わってから始める(CPU の上限で止められても、それらの結果を失わないため)。転送、締め切り、本文の大きさ、429 の扱い、ログインは、上の確認と同じ。
- 保存(`image_tags`。CPU の上限で止められても進むよう、参照ごとに書く): 見つかった新しい版、比べられるタグがあったか、`cursor`、最後に読み切った時刻、最後に確かめた時刻、失敗の区分(読んでいる途中は `incomplete`)。1 回で全体を読み切ったら、見つかった版で置き換える。それ以外は、前に見つけた版と比べて新しい方を残す。`image_checks` から消えた参照の行は消す。
- 判定への反映(読むとき): 上の表で「取得元が違う」より下に来たコンテナに、新しい版を添える。新しい版があれば、上の表の結果によらず、更新の件数と更新一覧に数える。
- 対象のタグについて、一番新しい版を確かめられていなければ、その理由を添える(確かめられていないのに「最新」とだけ出さないため)。最後に読み切ったのが 3 日より前か、一度も読み切っていなければ、確認待ち、読んでいる途中、または失敗の理由。読み切っても、今のタグのほかに比べられるタグが 1 つも無ければ「比べられるタグが無い」。接尾辞に数字が入っていれば(`-alpine3.20`、`-ls510` など)「接尾辞の違う版は比べていない」。
- 一覧をまだ調べていないとき、同じタグの判定が判定不能か確認待ちなら、理由はそちらに出るので添えない。同じタグの確認が失敗していれば、その理由を添える。
- 分からないこと、間違えること(既知の限界):
  - 接尾辞の中の版(`-alpine3.20` など)や数字の個数が変わった新しい版は、見つけられない。
  - 正式に出る前から置かれているタグ(ubuntu の次の版など)や、開発の系列(nginx の mainline など)も、新しい版として出る。
  - 見つけた版に、サーバーの arch のイメージがあるかは確かめない。
  - タグと digest を両方指定した参照は、判定不能(digest 指定)のままで、新しい版も調べない。
  - 1 ページに収まらない ghcr.io のリポジトリと、1 回で読み切れない docker.io のリポジトリでは、見つけた後で取り消されたタグが残る。
