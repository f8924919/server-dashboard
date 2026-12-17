// Command server-agent は、サーバーの状態を集めて server-dashboard の Worker に送る。
// 収集と送信は、まだ実装していない(docs/workflow.md の「進める順」の 3)。
package main

import (
	"flag"
	"fmt"
	"os"

	"github.com/f8924919/server-dashboard/agent/internal/version"
)

func main() {
	showVersion := flag.Bool("version", false, "版を表示して終わる")
	flag.Parse()

	if *showVersion {
		fmt.Println(version.String())
		return
	}

	fmt.Fprintln(os.Stderr, "server-agent: 収集と送信はまだ実装していません")
	os.Exit(2)
}
