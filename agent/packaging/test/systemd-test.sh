#!/bin/sh
# 出荷する unit の制限の下で、エージェントが動くことを確かめる。systemd が PID 1 の、使い捨ての Ubuntu で root で動かす。
# (CI の実行機。コンテナの install-test.sh では systemd が動かず、制限が掛からない。)
# 使い方: packaging/test/systemd-test.sh <deb> <perl の入ったイメージ>
# 待ち受けているポートを確かめるため、試し用の unit と Docker のコンテナも動かす。
# unit の [Service] はそのまま使い、送らないように ExecStart だけを -dry-run に変える。
set -eu
DEB=$(readlink -f "$1")
IMAGE=$2
HERE=$(cd "$(dirname "$0")" && pwd)
UNIT=server-agent.service
DROPIN=/etc/systemd/system/$UNIT.d
OUT=$(mktemp -d)

[ "$(cat /proc/1/comm)" = systemd ] || { echo "systemd が PID 1 でない" >&2; exit 1; }
[ ! -e /etc/server-agent ] || { echo "既に server-agent がある。使い捨ての機械で動かす" >&2; exit 1; }

apt-get install -y "$DEB" >/dev/null
install -m 0600 -o server-agent -g server-agent /dev/null /etc/server-agent/config.json
echo '{"container_runtime":"docker","package_manager":"apt"}' >/etc/server-agent/config.json
usermod -aG docker server-agent

# 待ち受け: unit(TCP、UDP と、出てはいけない接続)、socket の unit、公開したポート、ホストのネットワークのコンテナ。
cat >/etc/systemd/system/listen-test.service <<EOS
[Service]
ExecStart=/usr/bin/python3 -I $HERE/listen.py
Type=notify
NotifyAccess=all
EOS
cat >/etc/systemd/system/listen-sock.socket <<'EOS'
[Socket]
ListenStream=127.0.0.1:18082
EOS
printf '[Service]\nExecStart=/bin/true\n' >/etc/systemd/system/listen-sock.service
systemctl daemon-reload
systemctl start listen-test.service listen-sock.socket
docker run -d --rm --name listen-pub -p 18083:80 "$IMAGE" sleep 600 >/dev/null
docker run -d --rm --name listen-host --network host "$IMAGE" \
	perl -MIO::Socket::INET -e '$s = IO::Socket::INET->new(Listen => 1, LocalAddr => "0.0.0.0:18084") or die; sleep 600' >/dev/null
i=0
until ss -Hltn 'sport = :18084' | grep -q .; do
	i=$((i + 1))
	[ "$i" -lt 50 ] || { docker logs listen-host >&2; echo "listen-host が待ち受けない" >&2; exit 1; }
	sleep 0.2
done

# ネットワーク: 物理のものの上の VLAN と、それが参加するブリッジ(どちらも止めたまま。ケーブルを抜いたときと同じ)。
# 出てはいけない、VM だけのブリッジの代わり(veth だけが参加する)。Docker のブリッジ(docker0)は、上のコンテナで動いている。
PHYS=$(ip -j route show default | python3 -I -c 'import json, sys; print(json.load(sys.stdin)[0]["dev"])')
[ -e "/sys/class/net/$PHYS/device" ] || { echo "既定の経路が物理のものでない: $PHYS" >&2; exit 1; }
ip link add link "$PHYS" name t-vlan type vlan id 3999
ip link add t-br type bridge
ip link set t-vlan master t-br
ip link add t-vmbr type bridge
ip link add t-veth type veth peer name t-veth2
ip link set t-veth master t-vmbr

mkdir -p "$DROPIN"
cat >"$DROPIN/10-dry-run.conf" <<'EOS'
[Service]
ExecStart=
ExecStart=/usr/bin/server-agent -dry-run -config /etc/server-agent/config.json
EOS

# start_agent は、unit を 1 回動かし、出力の JSON を $1 に置く。
start_agent() {
	systemctl daemon-reload
	cursor=$(journalctl -n 0 --show-cursor | sed -n 's/^-- cursor: //p')
	systemctl start "$UNIT" || { journalctl -u "$UNIT" -n 50 --no-pager >&2; exit 1; }
	journalctl --sync
	journalctl -t server-agent --after-cursor="$cursor" -o cat --no-pager >"$1"
}

start_agent "$OUT/ok.json"
python3 -I "$HERE/check-dry-run.py" ok "$OUT/ok.json"

# AF_NETLINK を外すと落ちること(この検査が、unit の制限を本当に通っている証拠)。
cat >"$DROPIN/20-no-netlink.conf" <<'EOS'
[Service]
RestrictAddressFamilies=
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
EOS
start_agent "$OUT/no-netlink.json"
python3 -I "$HERE/check-dry-run.py" no-netlink "$OUT/no-netlink.json"

ip link del t-br
ip link del t-vlan
ip link del t-vmbr
ip link del t-veth
docker rm -f listen-pub listen-host >/dev/null
systemctl stop listen-test.service listen-sock.socket
rm /etc/systemd/system/listen-test.service /etc/systemd/system/listen-sock.socket /etc/systemd/system/listen-sock.service
rm -r "$DROPIN" "$OUT"
systemctl daemon-reload
echo "systemd-test: OK"
