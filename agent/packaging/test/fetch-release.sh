#!/bin/sh
# 出した版のパッケージを GitHub Releases から取り、下に書いたハッシュと照らす。
# 更新の確認(packaging/test/run.sh の版 A)に使う。サーバーに入っている版から上げられることを確かめるため。
# 使い方: packaging/test/fetch-release.sh <出力先(空か、無いディレクトリ)>
#
# 新しい版を出してサーバーを上げたら、VERSION と SUMS を、その版の Release の SHA256SUMS に変える。
# ハッシュをここに固定するので、Release の中身が変わっても、知らずに別のものを試すことはない。
set -eu

VERSION=0.5.1
SUMS='81c73b41ebf461d63f38d158dabe7d66ff34445d1e51fc5910e7cba41042a7a1  server-agent-0.5.1-1.aarch64.rpm
a0c10de947a25126833ba2f8795cd51bc93f648fdb14ab62b757fc94e6caa978  server-agent-0.5.1-1.x86_64.rpm
4bf9b1261c356f94e9b2846a230eec042b091583d2bbccca79df63ae60605829  server-agent_0.5.1-1_amd64.deb
67a9deb9ac729d282df398327fb312b26541580eddef9d53fc2df61cbea563dc  server-agent_0.5.1-1_arm64.deb'
BASE=https://github.com/f8924919/server-dashboard/releases/download/agent/v$VERSION

OUT=${1:?出力先を渡す}
mkdir -p "$OUT"
cd "$OUT"
if [ -n "$(ls -A .)" ]; then
	echo "出力先が空ではない: $OUT" >&2
	exit 1
fi
printf '%s\n' "$SUMS" | while read -r _ name; do
	curl -fsSL --retry 3 -o "$name" "$BASE/$name"
done
printf '%s\n' "$SUMS" | sha256sum -c -
