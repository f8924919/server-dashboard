#!/bin/sh
# 削除のときだけ、timer と service を止めて無効にする。
# rpm は $1 が 0 なら削除、1 以上なら更新(更新では、古い版のこのスクリプトが新しい版を入れた後に動く)。
# deb は remove が削除。upgrade、failed-upgrade、deconfigure などでは何もしない。
# 判定は許す側だけを列挙する(除外を列挙すると、知らない引数で無効にしてしまう)。
set -e
case "$1" in
0 | remove)
	if command -v systemctl >/dev/null 2>&1; then
		systemctl disable server-agent.timer || true
		if [ -d /run/systemd/system ]; then
			systemctl stop server-agent.timer server-agent.service || true
		fi
	fi
	;;
esac
exit 0
