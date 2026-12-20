#!/bin/sh
# 出した版のパッケージを GitHub Releases から取り、下に書いたハッシュと照らす。
# 更新の確認(packaging/test/run.sh の版 A)に使う。サーバーに入っている版から上げられることを確かめるため。
# 使い方: packaging/test/fetch-release.sh <出力先(空か、無いディレクトリ)>
#
# 新しい版を出してサーバーを上げたら、VERSION と SUMS を、その版の Release の SHA256SUMS に変える。
# ハッシュをここに固定するので、Release の中身が変わっても、知らずに別のものを試すことはない。
set -eu

VERSION=0.1.1
SUMS='0359c2d0594a7a0991a591b17060cb2dd4e5c25207e381213897ad709dc12b16  server-agent-0.1.1-1.aarch64.rpm
06db11358c34eb7092b0971f90afb800365a18f3b11734b04df67808bd1a6446  server-agent-0.1.1-1.x86_64.rpm
f1b353f4440b9c19e6c109ea4d9b71a0f002fccf49e822883115bf4852976c5a  server-agent_0.1.1-1_amd64.deb
366cc19dc5dfd5591bc18a26d1cc9b1826db350b8dd6110165e0721c7e7a565e  server-agent_0.1.1-1_arm64.deb'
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
