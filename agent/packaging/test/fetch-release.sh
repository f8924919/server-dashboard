#!/bin/sh
# 出した版のパッケージを GitHub Releases から取り、下に書いたハッシュと照らす。
# 更新の確認(packaging/test/run.sh の版 A)に使う。サーバーに入っている版から上げられることを確かめるため。
# 使い方: packaging/test/fetch-release.sh <出力先(空か、無いディレクトリ)>
#
# 新しい版を出してサーバーを上げたら、VERSION と SUMS を、その版の Release の SHA256SUMS に変える。
# ハッシュをここに固定するので、Release の中身が変わっても、知らずに別のものを試すことはない。
set -eu

VERSION=0.3.0
SUMS='b40833fb2f92afc7615c4a9545378a624b41730f5565e12ef61989b17d94befb  server-agent-0.3.0-1.aarch64.rpm
3d10cd4f091545b7d975bea74cf183f9d6777a1fbfb9ddc36e5b1027a90aa771  server-agent-0.3.0-1.x86_64.rpm
80c583f5b042ad77af20b47d7b43d100d54e90cfa1fd5b4960936133820ac1b5  server-agent_0.3.0-1_amd64.deb
a4fe8d5731bd21fee96099d2d2e835e7dcb70fb3a2a02bbb9d37d43a9f756813  server-agent_0.3.0-1_arm64.deb'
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
