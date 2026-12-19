#!/bin/sh
# エージェントの .rpm と .deb(amd64、arm64)と SHA256SUMS を作る。agent/ で実行する。
# 使い方: packaging/build.sh <版 x.y.z> <出力先>
set -eu

VERSION=${1:?版(x.y.z)を渡す}
OUT=${2:?出力先を渡す}
if ! printf '%s\n' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$'; then
	echo "版は x.y.z の形にする: ${VERSION}" >&2
	exit 1
fi

mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK" .build' EXIT

# nfpm は packaging/tools/go.mod で版を固定する(go.sum で中身も確かめる)。
# 道具のモジュールは新しい Go を要るので、その分だけ自動で取ってくる。
GOTOOLCHAIN=auto go -C packaging/tools build -o "$WORK/nfpm" github.com/goreleaser/nfpm/v2/cmd/nfpm

for ARCH in amd64 arm64; do
	rm -rf .build
	CGO_ENABLED=0 GOOS=linux GOARCH=$ARCH go build -trimpath \
		-ldflags "-s -w -X github.com/f8924919/server-dashboard/agent/internal/version.Version=${VERSION}" \
		-o .build/server-agent ./cmd/server-agent
	for FORMAT in rpm deb; do
		VERSION=$VERSION ARCH=$ARCH \
			"$WORK/nfpm" package --config packaging/nfpm.yaml --packager "$FORMAT" --target "$OUT"
	done
done

(cd "$OUT" && sha256sum -- *.rpm *.deb >SHA256SUMS)
ls -l "$OUT"
