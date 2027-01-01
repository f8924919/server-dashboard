#!/bin/sh
# TrueNAS でエージェントを動かす。画面の Init Script(Post Init)から、起動のたびに root で動かす。
# TrueNAS は、/usr が読み取り専用で、/etc に足したものをアップデートで捨てるので、unit を /run に置き直す。
#   start.sh          unit を置き、timer を動かす(更新の後も、これを動かす)
#   start.sh dry-run  同じ制限の下で 1 回集めて表示する。送らず、timer も触らない
# 手順は agent/README.md の「TrueNAS で動かす」。
set -eu
DIR=/root/server-agent
DRY=/run/systemd/system/server-agent-dry-run.service

die() {
	echo "server-agent: $1" >&2
	# Init Script の失敗は画面に出ないので、journal にも残す。
	logger -t server-agent "start.sh: $1" || true
	exit 1
}

[ "$(id -u)" = 0 ] || die "root で動かす"
MODE=${1:-start}
case $MODE in
start | dry-run) ;;
*) die "知らない引数: $MODE" ;;
esac
for F in server-agent server-agent.service server-agent.timer config.json; do
	[ -f "$DIR/$F" ] || die "$DIR/$F が無い"
done
id -u server-agent >/dev/null 2>&1 || die "ユーザー server-agent が無い(TrueNAS の画面で作る)"
[ "$(id -u server-agent)" != 0 ] || die "server-agent が root と同じ UID"
[ "$(id -gn server-agent)" = server-agent ] || die "server-agent の主グループが server-agent でない"

# Post Init は root で動かすので、ほかのユーザーが中身を差し替えられないようにする。
chown root:root "$DIR" "$DIR/server-agent" "$DIR/server-agent.service" "$DIR/server-agent.timer" "$DIR/start.sh"
chmod 0700 "$DIR"
chmod 0755 "$DIR/server-agent" "$DIR/start.sh"
# Token が入る。エージェントは、0600 でない設定を使わない。
chown server-agent:server-agent "$DIR/config.json"
chmod 0600 "$DIR/config.json"

mkdir -p /run/systemd/system
if [ "$MODE" = dry-run ]; then
	trap 'rm -f /run/systemd/system/server-agent-dry-run.service; systemctl daemon-reload' EXIT
	sed 's|^ExecStart=/run/server-agent/server-agent |&-dry-run |' "$DIR/server-agent.service" >"$DRY"
	grep -q '^ExecStart=.* -dry-run ' "$DRY" || die "unit を -dry-run に変えられない"
	systemctl daemon-reload
	CURSOR=$(journalctl -n 0 --show-cursor | sed -n 's/^-- cursor: //p')
	STATUS=0
	systemctl start "${DRY##*/}" || STATUS=$?
	journalctl --sync
	if [ "$STATUS" != 0 ]; then
		journalctl -u "${DRY##*/}" --after-cursor="$CURSOR" --no-pager >&2
		exit "$STATUS"
	fi
	journalctl -t server-agent --after-cursor="$CURSOR" -o cat --no-pager
	exit 0
fi

install -m 0644 "$DIR/server-agent.service" /run/systemd/system/server-agent.service
install -m 0644 "$DIR/server-agent.timer" /run/systemd/system/server-agent.timer
systemctl daemon-reload
systemctl restart server-agent.timer
