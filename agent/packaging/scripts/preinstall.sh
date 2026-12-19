#!/bin/sh
# ファイルを置く前に、ローカルのシステムユーザーとグループ server-agent を作る。
# ここで失敗すれば、何も置かずに止まる(後の段階の失敗は、入ったままや中途半端な状態を残す)。
set -e
NAME=server-agent

in_passwd() { grep -q "^${NAME}:" /etc/passwd; }
in_group() { grep -q "^${NAME}:" /etc/group; }

# 既にローカルにあれば何もしない(更新、入れ直し、手で入れたものからの移行)。
if in_passwd && in_group; then
	exit 0
fi

# 名前が LDAP などで見えるのにローカルに無いなら、同名の別のアカウント。それを使わないよう止める。
if ! in_passwd && getent passwd "$NAME" >/dev/null 2>&1; then
	echo "server-agent: ユーザー ${NAME} が /etc/passwd に無く、LDAP などに同じ名前がある。ローカルのユーザーを作れないので止める" >&2
	exit 1
fi
if ! in_group && getent group "$NAME" >/dev/null 2>&1; then
	echo "server-agent: グループ ${NAME} が /etc/group に無く、LDAP などに同じ名前がある。ローカルのグループを作れないので止める" >&2
	exit 1
fi
if in_passwd || in_group; then
	echo "server-agent: ${NAME} のユーザーとグループの片方だけがローカルにある。手で揃えてから入れ直す" >&2
	exit 1
fi

if command -v systemd-sysusers >/dev/null 2>&1; then
	# sysusers.d のファイルはまだ置かれていないので、同じ内容を標準入力で渡す。
	printf '%s\n' 'u server-agent - "server-dashboard agent" / /usr/sbin/nologin' |
		systemd-sysusers --replace=/usr/lib/sysusers.d/server-agent.conf -
else
	useradd --system --user-group --no-create-home --home-dir / --shell /usr/sbin/nologin \
		--comment "server-dashboard agent" "$NAME"
fi
