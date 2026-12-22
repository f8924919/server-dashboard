#!/bin/sh
# 出荷する unit の制限の下で、エージェントが動くことを確かめる。systemd が PID 1 の、使い捨ての Ubuntu で root で動かす。
# (CI の実行機。コンテナの install-test.sh では systemd が動かず、制限が掛からない。)
# 使い方: packaging/test/systemd-test.sh <deb>
# unit の [Service] はそのまま使い、送らないように ExecStart だけを -dry-run に変える。
set -eu
DEB=$(readlink -f "$1")
HERE=$(cd "$(dirname "$0")" && pwd)
UNIT=server-agent.service
DROPIN=/etc/systemd/system/$UNIT.d
OUT=$(mktemp -d)

[ "$(cat /proc/1/comm)" = systemd ] || { echo "systemd が PID 1 でない" >&2; exit 1; }
[ ! -e /etc/server-agent ] || { echo "既に server-agent がある。使い捨ての機械で動かす" >&2; exit 1; }

apt-get install -y "$DEB" >/dev/null
install -m 0600 -o server-agent -g server-agent /dev/null /etc/server-agent/config.json
echo '{"container_runtime":"none","package_manager":"apt"}' >/etc/server-agent/config.json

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

rm -r "$DROPIN" "$OUT"
systemctl daemon-reload
echo "systemd-test: OK"
