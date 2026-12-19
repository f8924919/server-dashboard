#!/bin/sh
# LDAP などに同じ名前のユーザーがあると、ファイルを置く前に止まることを確かめる(Ubuntu のコンテナ)。
# LDAP の代わりに libnss-extrausers で、/etc/passwd の外にユーザーを作る。packaging/test/run.sh が呼ぶ。
#
# 使い方: nss-conflict-test.sh <deb のパッケージ>
set -eu
PKG=$1
export DEBIAN_FRONTEND=noninteractive

fail() {
	echo "失敗: $*" >&2
	exit 1
}

apt-get update -q >/dev/null && apt-get install -y -q libnss-extrausers >/dev/null
mkdir -p /var/lib/extrausers
: >/var/lib/extrausers/passwd
: >/var/lib/extrausers/group
sed -i -E 's/^(passwd|group):(.*)$/\1:\2 extrausers/' /etc/nsswitch.conf

# 同名がユーザーだけの場合と、グループだけの場合を別々に確かめる(片方の確認だけで止まらないように)。
expect_refused() {
	kind=$1
	if apt-get install -y -q "$PKG" >/tmp/out 2>&1; then
		fail "${kind}が同名なのに入った"
	fi
	grep -q "${kind} server-agent が.*LDAP などに同じ名前がある" /tmp/out || fail "${kind}の理由が出ていない: $(cat /tmp/out)"
	[ ! -e /usr/bin/server-agent ] || fail "止まったのにファイルが置かれた"
	! grep -q '^server-agent:' /etc/passwd || fail "ローカルのユーザーを作った"
	! grep -q '^server-agent:' /etc/group || fail "ローカルのグループを作った"
	dpkg --purge server-agent >/dev/null 2>&1 || true
}

echo 'server-agent:x:4242:4242:ldap user:/home/server-agent:/bin/bash' >/var/lib/extrausers/passwd
: >/var/lib/extrausers/group
getent passwd server-agent >/dev/null || fail "extrausers のユーザーが見えない"
expect_refused ユーザー

: >/var/lib/extrausers/passwd
echo 'server-agent:x:4242:' >/var/lib/extrausers/group
getent group server-agent >/dev/null || fail "extrausers のグループが見えない"
expect_refused グループ

echo "合格: deb nss-conflict"
