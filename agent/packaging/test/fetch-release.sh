#!/bin/sh
# 出した版のパッケージを GitHub Releases から取り、下に書いたハッシュと照らす。
# 更新の確認(packaging/test/run.sh の版 A)に使う。サーバーに入っている版から上げられることを確かめるため。
# 使い方: packaging/test/fetch-release.sh <出力先(空か、無いディレクトリ)>
#
# 新しい版を出してサーバーを上げたら、VERSION と SUMS を、その版の Release の SHA256SUMS に変える。
# ハッシュをここに固定するので、Release の中身が変わっても、知らずに別のものを試すことはない。
set -eu

VERSION=0.4.0
SUMS='024b546637f91089c95592aca9f631fa1901cb2cb8c04e1d1680f592596b57e3  server-agent-0.4.0-1.aarch64.rpm
462ed25181c14b91fb4d6a9a8d0733281cd230d1ac61ec10accf659dad9dc81a  server-agent-0.4.0-1.x86_64.rpm
38de692f99ff6f2c847108e2bf11ca0bb3e6a3ee5ec253b41eae48c629512d4e  server-agent_0.4.0-1_amd64.deb
1b2a3bdff77ac7296daee8c7d6c6e3c6eb1104f2d76081f1e24e53fb8426f17e  server-agent_0.4.0-1_arm64.deb'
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
