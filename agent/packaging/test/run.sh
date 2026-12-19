#!/bin/sh
# パッケージを入れる・上げる・外すの確認を、コンテナで動かす。agent/ で実行する。
# 使い方: packaging/test/run.sh <イメージ> <rpm|deb> <sysusers|useradd|nss-conflict> <amd64|arm64> <版 A の出力先> <版 B の出力先>
# 出力先は packaging/build.sh で作ったもの。版はファイル名から読む。
set -eu
IMAGE=$1 FORMAT=$2 MODE=$3 ARCH=$4 DIR_A=$(cd "$5" && pwd) DIR_B=$(cd "$6" && pwd)

pick() {
	if [ "$FORMAT" = deb ]; then
		ls "$1"/server-agent_*_"$ARCH".deb
	else
		case "$ARCH" in amd64) a=x86_64 ;; arm64) a=aarch64 ;; esac
		ls "$1"/server-agent-*."$a".rpm
	fi
}
ver() { basename "$1" | sed -E 's/^server-agent[_-]([0-9]+\.[0-9]+\.[0-9]+)-.*/\1/'; }

A=$(pick "$DIR_A")
B=$(pick "$DIR_B")
TESTS=$(cd "$(dirname "$0")" && pwd)

if [ "$MODE" = nss-conflict ]; then
	exec docker run --rm --platform "linux/$ARCH" -v "$TESTS:/t:ro" -v "$DIR_A:/a:ro" "$IMAGE" \
		sh /t/nss-conflict-test.sh "/a/$(basename "$A")"
fi
exec docker run --rm --platform "linux/$ARCH" -v "$TESTS:/t:ro" -v "$DIR_A:/a:ro" -v "$DIR_B:/b:ro" "$IMAGE" \
	sh /t/install-test.sh "$FORMAT" "$MODE" "/a/$(basename "$A")" "/b/$(basename "$B")" "$(ver "$A")" "$(ver "$B")"
