#!/bin/sh
# 設定の置き場所を用意し、systemd に unit を読み直させる。timer は有効にしない
# (設定に送信先と Token を書く前に送らないため。有効にするのは所有者)。
set -e
NAME=server-agent

if [ ! -d /etc/server-agent ]; then
	install -d -m 0750 -o root -g "$NAME" /etc/server-agent
fi

if [ -d /run/systemd/system ]; then
	systemctl daemon-reload || true
fi

for f in /usr/local/bin/server-agent /etc/systemd/system/server-agent.service /etc/systemd/system/server-agent.timer; do
	if [ -e "$f" ]; then
		echo "server-agent: 手で入れた ${f} が残っている(古い unit が優先して動く)。README の「手で入れたものからの移行」に従って消す" >&2
	fi
done

if [ ! -e /etc/server-agent/config.json ]; then
	echo "server-agent: /usr/share/server-agent/config.example.json を /etc/server-agent/config.json に写して編集し、README の手順で試してから systemctl enable --now server-agent.timer を実行する"
fi
exit 0
