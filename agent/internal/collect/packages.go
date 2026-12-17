package collect

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

// PackagesTimeout は、パッケージの収集全体の締め切り。
// needs-restarting などを含めて、systemd の TimeoutStartSec(2 分)の中で終わるように。
const PackagesTimeout = 60 * time.Second

// Packages は、更新できるパッケージを集める。manager は設定の package_manager(apt か dnf)。
// パッケージ情報は更新しない(root が要るため)。OS の定期更新が作ったキャッシュを読むだけ。
func Packages(ctx context.Context, sys System, manager string) (*payload.Packages, error) {
	ctx, cancel := context.WithTimeout(ctx, PackagesTimeout)
	defer cancel()
	switch manager {
	case "apt":
		return aptPackages(ctx, sys)
	case "dnf":
		return nil, errors.New("dnf の収集はまだ作っていない(実機で確かめてから足す)")
	}
	return nil, fmt.Errorf("未知の package_manager: %q", manager)
}

// commandError は、終了コードが 0 でないときの理由を作る。stderr の最初の行を優先する。
func commandError(name string, res Output) error {
	reason := FirstLine(res.Stderr)
	if reason == "" {
		reason = FirstLine(res.Stdout)
	}
	return fmt.Errorf("%s が失敗した(終了コード %d): %s", name, res.Code, reason)
}

// --- apt ---

// apt list --upgradable の 1 行: name/suite1,suite2 candidate arch [upgradable from: current]
var aptLine = regexp.MustCompile(`^([^/\s]+)/(\S+) (\S+) (\S+) \[upgradable from: ([^\]]+)\]`)

func aptPackages(ctx context.Context, sys System) (*payload.Packages, error) {
	res, err := sys.Run(ctx, "apt", "list", "--upgradable")
	if err != nil {
		return nil, fmt.Errorf("apt を実行できない: %w", err)
	}
	if res.Code != 0 {
		return nil, commandError("apt list --upgradable", res)
	}
	ups, err := parseAptList(res.Stdout)
	if err != nil {
		return nil, err
	}
	return &payload.Packages{
		Manager:    "apt",
		CheckedAt:  aptCheckedAt(sys),
		Upgradable: ups,
	}, nil
}

// aptCheckedAt は、パッケージ情報が最後に更新された時刻。
// apt update が成功すると触る印のファイル(update-notifier-common が置く設定による)があれば、その時刻。
// 無ければ、取得した Release ファイルの最新の時刻。apt はこれをリポジトリの公開時刻に合わせるので、
// 実際に取得した時刻より古く出るが、セキュリティのリポジトリは頻繁に公開されるので目安になる。
func aptCheckedAt(sys System) *string {
	if t := mtimeRFC3339(filepath.Join(sys.Root, "var/lib/apt/periodic/update-success-stamp")); t != nil {
		return t
	}
	var newest time.Time
	for _, pattern := range []string{"*_InRelease", "*_Release"} {
		files, _ := filepath.Glob(filepath.Join(sys.Root, "var/lib/apt/lists", pattern))
		for _, f := range files {
			if info, err := os.Stat(f); err == nil && info.ModTime().After(newest) {
				newest = info.ModTime()
			}
		}
	}
	if newest.IsZero() {
		return nil
	}
	s := newest.UTC().Format(time.RFC3339)
	return &s
}

func parseAptList(out string) ([]payload.PackageUpdate, error) {
	ups := []payload.PackageUpdate{}
	for line := range strings.SplitSeq(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "Listing...") {
			continue
		}
		m := aptLine.FindStringSubmatch(line)
		if m == nil {
			first, _ := truncateRunes(line, 120)
			return nil, fmt.Errorf("apt list の行を読めない: %q", first)
		}
		security := false
		for suite := range strings.SplitSeq(m[2], ",") {
			if strings.HasSuffix(suite, "-security") {
				security = true
			}
		}
		ups = append(ups, payload.PackageUpdate{Name: m[1], Candidate: m[3], Current: m[5], Security: &security})
	}
	return ups, nil
}

// --- 共通 ---

// mtimeRFC3339 は、ファイルの更新時刻を UTC の RFC 3339 で返す。無ければ nil。
func mtimeRFC3339(path string) *string {
	info, err := os.Stat(path)
	if err != nil {
		return nil
	}
	s := info.ModTime().UTC().Format(time.RFC3339)
	return &s
}

func truncateRunes(s string, n int) (string, bool) {
	r := []rune(s)
	if len(r) <= n {
		return s, false
	}
	return string(r[:n]), true
}
