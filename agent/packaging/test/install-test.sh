#!/bin/sh
# コンテナの中で、パッケージを入れる、上げる、入れ直す、外す(deb は purge も)を確かめる。
# packaging/test/run.sh が呼ぶ。直接は呼ばない。
#
# 使い方: install-test.sh <rpm|deb> <ユーザーの作り方: sysusers|useradd> <版 A のパッケージ> <版 B のパッケージ> <版 A> <版 B>
#
# rpm はローカルのファイルだけを使い、dnf にリポジトリを読ませない(ネットワークに頼らない)。
# systemd はコンテナで動かないので、呼ばれた引数を記録するだけの systemctl を /usr/bin に置き、
# /run/systemd/system を作って「動いている」ことにする。rpm のスクリプトは PATH を自分で決めるので、
# PATH の先頭ではなく /usr/bin に置く。
set -eu

FORMAT=$1 MODE=$2 PKG_A=$3 PKG_B=$4 VER_A=$5 VER_B=$6
LOG=/tmp/systemctl.log
CONFIG=/etc/server-agent/config.json

fail() {
	echo "失敗: $*" >&2
	exit 1
}
step() { echo "== $*"; }

install_pkg() {
	if [ "$FORMAT" = deb ]; then
		DEBIAN_FRONTEND=noninteractive apt-get install -y -q "$1" >/dev/null
	else
		dnf install -y -q --disablerepo="*" "$1" >/dev/null
	fi
}

prepare() {
	if [ "$FORMAT" = deb ]; then
		export DEBIAN_FRONTEND=noninteractive
		if [ "$MODE" = sysusers ]; then
			apt-get update -q >/dev/null && apt-get install -y -q systemd >/dev/null
		fi
	else
		if [ "$MODE" = sysusers ] && ! command -v systemd-sysusers >/dev/null 2>&1; then
			dnf install -y -q systemd >/dev/null
		fi
	fi
	if [ "$MODE" = useradd ] && command -v systemd-sysusers >/dev/null 2>&1; then
		mv "$(command -v systemd-sysusers)" /tmp/systemd-sysusers.hidden
	fi
	if [ "$MODE" = sysusers ]; then
		command -v systemd-sysusers >/dev/null 2>&1 || fail "systemd-sysusers が無い"
	else
		! command -v systemd-sysusers >/dev/null 2>&1 || fail "systemd-sysusers が残っている"
	fi
	if [ -e /usr/bin/systemctl ]; then
		mv /usr/bin/systemctl /usr/bin/systemctl.real
	fi
	cat >/usr/bin/systemctl <<'EOS'
#!/bin/sh
echo "$*" >>/tmp/systemctl.log
EOS
	chmod 0755 /usr/bin/systemctl
	mkdir -p /run/systemd/system
	: >"$LOG"
}

check_installed() {
	ver=$1
	[ "$(stat -c '%a %U' /usr/bin/server-agent)" = "755 root" ] || fail "バイナリの権限"
	[ "$(/usr/bin/server-agent -version)" = "$ver" ] || fail "版が $ver でない: $(/usr/bin/server-agent -version)"
	for f in /usr/lib/systemd/system/server-agent.service /usr/lib/systemd/system/server-agent.timer \
		/usr/lib/sysusers.d/server-agent.conf /usr/share/server-agent/config.example.json; do
		[ -f "$f" ] || fail "$f が無い"
	done
	grep -q '^ExecStart=/usr/bin/server-agent ' /usr/lib/systemd/system/server-agent.service || fail "ExecStart のパス"
	line=$(grep '^server-agent:' /etc/passwd) || fail "ローカルのユーザーが無い"
	[ "$(echo "$line" | cut -d: -f6)" = "/" ] || fail "ホームが / でない: $line"
	[ "$(echo "$line" | cut -d: -f7)" = "/usr/sbin/nologin" ] || fail "シェルが nologin でない: $line"
	grep -q '^server-agent:' /etc/group || fail "ローカルのグループが無い"
	[ ! -e /home/server-agent ] || fail "ホームが作られた"
	[ "$(stat -c '%a %U %G' /etc/server-agent)" = "750 root server-agent" ] || fail "/etc/server-agent の権限: $(stat -c '%a %U %G' /etc/server-agent)"
	! grep -q 'enable' "$LOG" || fail "timer を有効にした: $(cat "$LOG")"
}

no_disable() {
	! grep -Eq 'disable|stop' "$LOG" || fail "$1 で止めるか無効にした: $(cat "$LOG")"
}

prepare

step "版 A を入れる"
install_pkg "$PKG_A"
check_installed "$VER_A"
grep -q 'daemon-reload' "$LOG" || fail "daemon-reload を呼ばない"
uid=$(id -u server-agent)

step "設定を置く"
printf '{"container_runtime":"none","package_manager":"none"}\n' >"$CONFIG"
chown server-agent:server-agent "$CONFIG"
chmod 0600 "$CONFIG"
sum=$(sha256sum "$CONFIG")

step "版 B に上げる"
: >"$LOG"
install_pkg "$PKG_B"
check_installed "$VER_B"
no_disable "更新"
[ "$(id -u server-agent)" = "$uid" ] || fail "UID が変わった"
[ "$(sha256sum "$CONFIG")" = "$sum" ] || fail "更新で設定が変わった"
[ "$(stat -c '%a %U' "$CONFIG")" = "600 server-agent" ] || fail "更新で設定の権限が変わった"

step "版 B を入れ直す"
: >"$LOG"
if [ "$FORMAT" = deb ]; then
	apt-get install -y -q --reinstall "$PKG_B" >/dev/null
else
	dnf reinstall -y -q --disablerepo="*" "$PKG_B" >/dev/null
fi
check_installed "$VER_B"
no_disable "入れ直し"
[ "$(sha256sum "$CONFIG")" = "$sum" ] || fail "入れ直しで設定が変わった"

step "外す"
: >"$LOG"
if [ "$FORMAT" = deb ]; then
	apt-get remove -y -q server-agent >/dev/null
else
	dnf remove -y -q --disablerepo="*" server-agent >/dev/null
fi
grep -q 'disable server-agent.timer' "$LOG" || fail "削除で timer を無効にしない: $(cat "$LOG")"
grep -q 'stop server-agent.timer server-agent.service' "$LOG" || fail "削除で止めない: $(cat "$LOG")"
for f in /usr/bin/server-agent /usr/lib/systemd/system/server-agent.service /usr/lib/systemd/system/server-agent.timer /usr/share/server-agent; do
	[ ! -e "$f" ] || fail "削除で $f が残った"
done
[ "$(sha256sum "$CONFIG")" = "$sum" ] || fail "削除で設定が変わった"
grep -q '^server-agent:' /etc/passwd || fail "削除でユーザーが消えた"

if [ "$FORMAT" = deb ]; then
	step "purge"
	apt-get purge -y -q server-agent >/dev/null
	[ "$(sha256sum "$CONFIG")" = "$sum" ] || fail "purge で設定が変わった"
	grep -q '^server-agent:' /etc/passwd || fail "purge でユーザーが消えた"
fi

echo "合格: $FORMAT $MODE"
