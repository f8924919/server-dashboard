package collect

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

// PackagesTimeout は、パッケージの収集全体の締め切り。
// needs-restarting、コンテナ、送信を含めて、systemd の TimeoutStartSec(3 分)の中で終わるように。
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
		return dnfPackages(ctx, sys)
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

// --- dnf ---
//
// AlmaLinux 9(dnf 4)の実機で確かめた形(docs/spec/ingest-api.md):
// - root ではない利用者でも、-C(キャッシュだけを使う)なら systemd の制限の下で読める。
//   -C を外すとネットワークから取り直し、自分用の一時キャッシュに置くので使わない。
// - check-update は、更新があれば終了コード 100、無ければ 0。出力に空行を含む。
// - rpm -qa の epoch の無いパッケージは "(none)" と出る。

func dnfPackages(ctx context.Context, sys System) (*payload.Packages, error) {
	res, err := sys.Run(ctx, "dnf", "-q", "-C", "check-update")
	if err != nil {
		return nil, fmt.Errorf("dnf を実行できない: %w", err)
	}
	if res.Code != 0 && res.Code != 100 {
		return nil, commandError("dnf check-update", res)
	}
	ups, err := parseDnfCheckUpdate(res.Stdout)
	if err != nil {
		return nil, err
	}
	if len(ups) > 0 {
		installed, err := dnfInstalled(ctx, sys)
		if err != nil {
			return nil, err
		}
		security, serr := dnfSecurity(ctx, sys)
		for i := range ups {
			key := ups[i].Name // この時点では name.arch
			ups[i].Current = strings.Join(installed[key], " / ")
			if serr == nil {
				s := security[key]
				ups[i].Security = &s
			}
		}
		// updateinfo が使えなくても一覧は送る。security は判定できないので null のまま。
		if serr != nil {
			return &payload.Packages{Manager: "dnf", CheckedAt: dnfCheckedAt(sys), Upgradable: ups}, &partialError{serr}
		}
	}
	return &payload.Packages{Manager: "dnf", CheckedAt: dnfCheckedAt(sys), Upgradable: ups}, nil
}

// partialError は、一覧は集められたが、一部(security の判定、UDP の待ち受けなど)ができなかったこと。
type partialError struct{ err error }

func (e *partialError) Error() string { return e.err.Error() }
func (e *partialError) Unwrap() error { return e.err }

// Partial は、一部だけの失敗を表す誤りを作る。
func Partial(err error) error { return &partialError{err} }

// IsPartial は、Packages や Listeners が値と一緒に返した誤りが、一部だけの失敗かを返す。
func IsPartial(err error) bool {
	_, ok := err.(*partialError)
	return ok
}

// parseDnfCheckUpdate は、check-update の出力を読む。Name には name.arch を入れる(呼び出し側で直す)。
func parseDnfCheckUpdate(out string) ([]payload.PackageUpdate, error) {
	ups := []payload.PackageUpdate{}
	seen := map[string]bool{} // 同じ版が複数のリポジトリから出る(実機で podman が appstream と baseos から出た)
	var pending string        // 名前が長くて折り返された行
	for line := range strings.SplitSeq(out, "\n") {
		if strings.HasPrefix(line, "Obsoleting Packages") {
			break // 以降は置き換えの一覧で、上に同じパッケージが出ている
		}
		fields := strings.Fields(line)
		if pending != "" {
			fields = append([]string{pending}, fields...)
			pending = ""
		}
		switch {
		case len(fields) == 0:
			continue
		case len(fields) == 1 && strings.Contains(fields[0], "."):
			pending = fields[0]
			continue
		case len(fields) == 3 && strings.Contains(fields[0], "."):
			if key := fields[0] + " " + fields[1]; !seen[key] {
				seen[key] = true
				ups = append(ups, payload.PackageUpdate{Name: fields[0], Candidate: fields[1]})
			}
		case strings.HasPrefix(line, "Security:"):
			continue // 入れたままのセキュリティ更新の知らせ。一覧ではない
		default:
			first, _ := truncateRunes(strings.TrimSpace(line), 120)
			return nil, fmt.Errorf("dnf check-update の行を読めない: %q", first)
		}
	}
	if pending != "" {
		return nil, fmt.Errorf("dnf check-update の最後の行が途中で切れている: %q", pending)
	}
	for i := range ups {
		ups[i].Candidate = trimEpoch(ups[i].Candidate)
	}
	return ups, nil
}

// trimEpoch は、epoch が無い(または 0 の)版から "(none):" と "0:" を除く。check-update の表記に合わせる。
func trimEpoch(v string) string {
	for _, p := range []string{"(none):", "0:"} {
		if s, ok := strings.CutPrefix(v, p); ok {
			return s
		}
	}
	return v
}

// dnfInstalled は、name.arch から、入っている版の一覧(kernel などは複数)を返す。
func dnfInstalled(ctx context.Context, sys System) (map[string][]string, error) {
	res, err := sys.Run(ctx, "rpm", "-qa", "--qf", "%{NAME}.%{ARCH} %{EPOCH}:%{VERSION}-%{RELEASE}\n")
	if err != nil {
		return nil, fmt.Errorf("rpm を実行できない: %w", err)
	}
	if res.Code != 0 {
		return nil, commandError("rpm -qa", res)
	}
	m := map[string][]string{}
	for line := range strings.SplitSeq(res.Stdout, "\n") {
		key, ver, ok := strings.Cut(strings.TrimSpace(line), " ")
		if !ok {
			continue
		}
		m[key] = append(m[key], trimEpoch(ver))
	}
	for k := range m {
		sort.Strings(m[k])
	}
	return m, nil
}

// dnfSecurity は、セキュリティの更新があるパッケージ(name.arch)の集合を返す。
// アドバイザリの版と check-update の版は違うことがある(新しい版が出ている)ので、版では比べない。
func dnfSecurity(ctx context.Context, sys System) (map[string]bool, error) {
	res, err := sys.Run(ctx, "dnf", "-q", "-C", "updateinfo", "list", "--security", "--available")
	if err != nil {
		return nil, fmt.Errorf("dnf updateinfo を実行できない: %w", err)
	}
	if res.Code != 0 {
		return nil, commandError("dnf updateinfo", res)
	}
	set := map[string]bool{}
	for line := range strings.SplitSeq(res.Stdout, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		if key, ok := nevraKey(fields[len(fields)-1]); ok {
			set[key] = true
		}
	}
	return set, nil
}

// nevraKey は、name-[epoch:]version-release.arch から name.arch を取り出す。
func nevraKey(nevra string) (string, bool) {
	dot := strings.LastIndex(nevra, ".")
	if dot < 0 {
		return "", false
	}
	nvr, arch := nevra[:dot], nevra[dot+1:]
	r := strings.LastIndex(nvr, "-")
	if r < 0 {
		return "", false
	}
	v := strings.LastIndex(nvr[:r], "-")
	if v <= 0 {
		return "", false
	}
	return nvr[:v] + "." + arch, true
}

// dnfCheckedAt は、システムのキャッシュの primary メタデータのうち、最新の時刻。
// AlmaLinux の実機では、dnf-makecache.timer が確かめて中身に変化が無かったとき、進むのは primary の
// ファイルの時刻だけで、repomd.xml は中身が変わったときしか書き換わらなかった。そのため repomd.xml の
// 時刻では、タイマーが動いていても古く見える。
func dnfCheckedAt(sys System) *string {
	files, _ := filepath.Glob(filepath.Join(sys.Root, "var/cache/dnf/*/repodata/*-primary.xml*"))
	var newest time.Time
	for _, f := range files {
		if info, err := os.Stat(f); err == nil && info.ModTime().After(newest) {
			newest = info.ModTime()
		}
	}
	if newest.IsZero() {
		return nil
	}
	s := newest.UTC().Format(time.RFC3339)
	return &s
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
