// Package version は、エージェントの版を持つ。
package version

// Version は、リリースのビルドで -ldflags "-X" により上書きされる。
var Version = "dev"

// String は、ログや取り込み API の agent_version に使う表記を返す。
func String() string {
	if Version == "" {
		return "dev"
	}
	return Version
}
