#!/bin/sh
# unit が消えた(または入れ替わった)ことを systemd に読み直させる。
# 設定(/etc/server-agent/config.json、Token を含む)とユーザーは、purge でも消さない(README に手で消す手順)。
set -e
if [ -d /run/systemd/system ]; then
	systemctl daemon-reload || true
fi
exit 0
