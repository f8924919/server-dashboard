#!/bin/sh
# TrueNAS 用の配布物を、本物の ZFS のプールの上で確かめる。systemd が PID 1 の、使い捨ての Ubuntu で root で動かす。
# TrueNAS そのものではない。midclt と /etc/version は偽物を置く。
# 使い方: packaging/test/truenas-test.sh <tar.gz>
set -eu
TAR=$(readlink -f "$1")
HERE=$(cd "$(dirname "$0")" && pwd)
OUT=$(mktemp -d)
IMG=$(mktemp -d /var/tmp/zfs-test.XXXXXX)
START=/root/server-agent/start.sh

fail() { echo "truenas-test: $1" >&2; exit 1; }
[ "$(cat /proc/1/comm)" = systemd ] || fail "systemd が PID 1 でない"
if [ -e /root/server-agent ] || [ -e /etc/version ] || id server-agent >/dev/null 2>&1; then
	fail "使い捨ての機械で動かす"
fi

apt-get install -y zfsutils-linux dmsetup >/dev/null
modprobe zfs

# tank: ミラーに、データセット 2 つ、zvol、消したファイルのスナップショット。susp: 後で入出力を失敗させる。
truncate -s 2G "$IMG/a" "$IMG/b"
truncate -s 1G "$IMG/s"
zpool create -f -O mountpoint=/mnt/tank -O compression=off tank mirror "$IMG/a" "$IMG/b"
zfs create tank/data
zfs create -o mountpoint=/mnt/ix tank/ix-apps
zfs create -V 128M tank/vol
head -c 100M /dev/urandom >/mnt/tank/data/f
zfs snapshot tank/data@s
rm /mnt/tank/data/f
# キャッシュ(ARC)に載せる 600 MB。下限は、空けられる分ができ、引き忘れや引きすぎが誤差より大きく出る値にする。
echo $((160 << 20)) >/sys/module/zfs/parameters/zfs_arc_min
head -c 600M /dev/urandom >/mnt/tank/data/cache
LOOP=$(losetup --find --show "$IMG/s")
SECTORS=$(blockdev --getsz "$LOOP")
echo "0 $SECTORS linear $LOOP 0" | dmsetup create zfs-susp
zpool create -f -O mountpoint=/mnt/susp -o failmode=wait susp /dev/mapper/zfs-susp
zpool sync

printf '#!/bin/sh\nexit 0\n' >/usr/local/bin/midclt
chmod 0755 /usr/local/bin/midclt
echo 25.10.8 >/etc/version

# ユーザーを作る前は止まる。
tar -xzf "$TAR" -C /root
cat >/root/server-agent/config.json <<'EOS'
{"endpoint":"https://127.0.0.1:9/api/ingest","client_id":"x.access","client_secret":"dummy","container_runtime":"none","package_manager":"none"}
EOS
if "$START" 2>"$OUT/err"; then fail "ユーザーが無いのに成功した"; fi
grep -q 'ユーザー server-agent が無い' "$OUT/err" || fail "理由が違う: $(cat "$OUT/err")"
useradd --system --user-group --no-create-home --home-dir / --shell /usr/sbin/nologin server-agent

check() {
	"$START" dry-run >"$OUT/$1.json"
	python3 -I "$HERE/check-zfs.py" "$1" "$OUT/$1.json"
}
# ZFS のほかのキャッシュは先に空けておく。
sync
echo 3 >/proc/sys/vm/drop_caches
# 空けた直後の 5 秒は、ZFS が ARC を増やさない(arc_grow_retry)。載るまで読み直す。
i=0
until cat /mnt/tank/data/cache >/dev/null && [ "$(awk '$1 == "size" { print $3 }' /proc/spl/kstat/zfs/arcstats)" -gt $((500 << 20)) ]; do
	i=$((i + 1))
	[ "$i" -lt 60 ] || fail "ARC に載らない"
	sleep 1
done
check online

zpool offline tank "$IMG/a"
check degraded
zpool online tank "$IMG/a"

# 入出力を失敗させ、プールを止める。
echo "0 $SECTORS error" | dmsetup load zfs-susp
dmsetup resume zfs-susp
(head -c 1M /dev/urandom >/mnt/susp/f && zpool sync susp) >/dev/null 2>&1 &
i=0
until grep -q SUSPENDED /proc/spl/kstat/zfs/susp/state; do
	i=$((i + 1))
	[ "$i" -lt 120 ] || fail "プールが SUSPENDED にならない: $(cat /proc/spl/kstat/zfs/susp/state)"
	sleep 0.5
done
check suspended
echo "0 $SECTORS linear $LOOP 0" | dmsetup load zfs-susp
dmsetup resume zfs-susp
zpool clear susp
wait
zpool destroy susp
dmsetup remove zfs-susp
losetup -d "$LOOP"

# 出荷する unit の制限の下で、/root を読めず、プールを変えられないこと。
sed "s|^ExecStart=.*|ExecStart=/bin/sh -c '! ls /root \&\& ! touch /run/server-agent/config.json \&\& ! zfs create tank/evil \&\& zfs list tank'|" \
	/root/server-agent/server-agent.service >/run/systemd/system/limits-test.service
systemctl daemon-reload
systemctl start limits-test.service || { journalctl -u limits-test.service --no-pager >&2; fail "unit の制限が足りない"; }
if zfs list tank/evil >/dev/null 2>&1; then fail "データセットを作れた"; fi
# ほかのユーザーが Token を読めないこと。
if setpriv --reuid=nobody --regid=nogroup --clear-groups cat /root/server-agent/config.json 2>/dev/null; then
	fail "ほかのユーザーが設定を読めた"
fi
[ "$(stat -c '%a %U:%G' /root/server-agent)" = "700 root:root" ] || fail "ディレクトリの権限が違う"
[ "$(stat -c '%a %U:%G' /root/server-agent/config.json)" = "600 server-agent:server-agent" ] || fail "設定の権限が違う"

# 送信まで進むこと。起動のたびに動かす、続けて動かす、/run の unit が消えた後(再起動とアップデートの後)に動かす。
sent() {
	i=0
	until journalctl -u server-agent.service --after-cursor="$1" -o cat --no-pager | grep -q '127.0.0.1:9'; do
		i=$((i + 1))
		[ "$i" -lt 90 ] || { journalctl -u server-agent.service --no-pager >&2; fail "timer が動かない"; }
		sleep 1
	done
	systemctl is-active --quiet server-agent.timer || fail "timer が止まっている"
}
cursor() { journalctl -n 0 --show-cursor | sed -n 's/^-- cursor: //p'; }
"$START"
C=$(cursor)
"$START"
sent "$C"
systemctl stop server-agent.timer server-agent.service
rm /run/systemd/system/server-agent.service /run/systemd/system/server-agent.timer /run/systemd/system/limits-test.service
systemctl daemon-reload
C=$(cursor)
"$START"
sent "$C"

systemctl stop server-agent.timer
systemctl reset-failed server-agent.service || true
rm /run/systemd/system/server-agent.service /run/systemd/system/server-agent.timer /usr/local/bin/midclt /etc/version
systemctl daemon-reload
zpool destroy tank
# zfs-zed がモジュールを使っているので、パッケージから外す。
apt-get purge -y zfsutils-linux >/dev/null
modprobe -r zfs
hash -r # シェルが覚えた、消える前の場所を忘れさせる
if command -v zfs >/dev/null; then fail "zfs コマンドが残っている"; fi
userdel server-agent
rm -r /root/server-agent
echo "truenas-test: OK"
