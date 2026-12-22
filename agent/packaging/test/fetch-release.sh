#!/bin/sh
# 出した版のパッケージを GitHub Releases から取り、下に書いたハッシュと照らす。
# 更新の確認(packaging/test/run.sh の版 A)に使う。サーバーに入っている版から上げられることを確かめるため。
# 使い方: packaging/test/fetch-release.sh <出力先(空か、無いディレクトリ)>
#
# 新しい版を出してサーバーを上げたら、VERSION と SUMS を、その版の Release の SHA256SUMS に変える。
# ハッシュをここに固定するので、Release の中身が変わっても、知らずに別のものを試すことはない。
set -eu

VERSION=0.2.0
SUMS='763450b89fdbc5a5b3f6310e69466b1cb22ad785a012f88a139e1d561f4e0105  server-agent-0.2.0-1.aarch64.rpm
a17cbd223881537515c45668c90815e40e048548e705dc367035558fdd83675c  server-agent-0.2.0-1.x86_64.rpm
aa071a3107622fa01c282350abdb2e275eb78b73b15bf67897a44cba9127f15a  server-agent_0.2.0-1_amd64.deb
8de0fa7b62830eefdbd0b48c428359e83e30d6edf8c1e47070dfe9dfecf4266e  server-agent_0.2.0-1_arm64.deb'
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
