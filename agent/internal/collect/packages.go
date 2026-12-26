package collect

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

// PackagesTimeout は、パッケージの収集全体の締め切り。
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

func aptPackages(ctx context.Context, sys System) (*payload.Packages, error) {
	res, err := sys.Run(ctx, "apt", "list", "--upgradable", "--all-versions")
	if err != nil {
		return nil, fmt.Errorf("apt を実行できない: %w", err)
	}
	if res.Code != 0 {
		return nil, commandError("apt list --upgradable", res)
	}
	ups, err := parseAptList(res.Stdout)
	if err != nil && !IsPartial(err) {
		return nil, err
	}
	return &payload.Packages{
		Manager:    "apt",
		CheckedAt:  aptCheckedAt(sys),
		Upgradable: ups,
	}, err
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

// aptVersion は、apt list の 1 行: name/suite1,suite2 version arch [状態]
type aptVersion struct {
	name    string
	suites  []string
	version string
	// from は、更新の候補の行だけにある、入っている版([upgradable from: ...])。
	from string
}

// parseAptLine は、apt list の 1 行を読む。Suite の名前は空白を含むことがあるので、版と arch は後ろから取る。
func parseAptLine(line string) (aptVersion, bool) {
	var v aptVersion
	if i := strings.LastIndex(line, " ["); i >= 0 && strings.HasSuffix(line, "]") {
		if from, ok := strings.CutPrefix(line[i+2:len(line)-1], "upgradable from: "); ok {
			v.from = from
		}
		line = line[:i]
	}
	name, rest, ok := strings.Cut(line, "/")
	f := strings.Fields(rest)
	if !ok || name == "" || strings.ContainsAny(name, " \t") || len(f) < 3 {
		return v, false
	}
	v.name, v.version = name, f[len(f)-2]
	v.suites = strings.Split(strings.Join(f[:len(f)-2], " "), ",")
	return v, true
}

func (v aptVersion) security() bool {
	return slices.ContainsFunc(v.suites, func(s string) bool { return strings.HasSuffix(s, "-security") })
}

// parseAptList は、apt list --upgradable --all-versions の出力を読む。
// パッケージごとに、版の新しい順に並び、空行で区切られる(apt 2.8 で確かめた)。
func parseAptList(out string) ([]payload.PackageUpdate, error) {
	ups := []payload.PackageUpdate{}
	var bad skippedLines
	var versions []aptVersion // 今のパッケージの版
	complete := true          // 今のパッケージに、読めない行が無かったか
	flush := func() {
		if i := slices.IndexFunc(versions, func(v aptVersion) bool { return v.from != "" }); i >= 0 {
			c := versions[i]
			ups = append(ups, payload.PackageUpdate{Name: c.name, Candidate: c.version, Current: c.from, Security: aptSecurity(versions, c.from, complete)})
		} else if len(versions) > 0 && complete {
			bad.add(versions[0].name + " の候補の行が無い")
		}
		versions, complete = nil, true
	}
	for line := range strings.SplitSeq(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			flush()
			continue
		}
		if strings.HasPrefix(line, "Listing...") {
			continue
		}
		v, ok := parseAptLine(line)
		if !ok {
			bad.add(line)
			complete = false
			continue
		}
		if len(versions) > 0 && versions[0].name != v.name {
			flush()
		}
		versions = append(versions, v)
	}
	flush()
	return ups, bad.err("apt list", len(ups))
}

// aptSecurity は、入っている版(current)より新しい版のどれかが -security にあるかを返す。
// 候補の版だけを見ると、-security の版の後に -updates にさらに新しい版が出たとき、未適用の修正を見落とす。
// 入っている版の行が無いか、読めない行があって、無いと言い切れなければ nil。
func aptSecurity(versions []aptVersion, current string, complete bool) *bool {
	yes, no := true, false
	installed := slices.IndexFunc(versions, func(v aptVersion) bool { return v.version == current })
	if installed < 0 {
		// 候補が -security にあることだけは分かる。
		if slices.ContainsFunc(versions, func(v aptVersion) bool { return v.from != "" && v.security() }) {
			return &yes
		}
		return nil
	}
	if slices.ContainsFunc(versions[:installed], aptVersion.security) {
		return &yes
	}
	if !complete {
		return nil
	}
	return &no
}

// skippedLines は、読めずに飛ばした行。
type skippedLines struct {
	n     int
	first string
}

func (s *skippedLines) add(line string) {
	if s.n++; s.n == 1 {
		s.first, _ = truncateRunes(strings.TrimSpace(line), 120)
	}
}

// err は、飛ばした行があれば誤りを返す。ほかに読めた件数(read)があれば、一部だけの失敗。
func (s *skippedLines) err(what string, read int) error {
	switch {
	case s.n == 0:
		return nil
	case read == 0:
		return fmt.Errorf("%s の行を読めない: %q", what, s.first)
	}
	return Partial(fmt.Errorf("%s の %d 行を読めないので飛ばした: %q", what, s.n, s.first))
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
	ups, lerr := parseDnfCheckUpdate(res.Stdout)
	if lerr != nil && !IsPartial(lerr) {
		return nil, lerr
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
			lerr = joinPartial(lerr, serr)
		}
	}
	return &payload.Packages{Manager: "dnf", CheckedAt: dnfCheckedAt(sys), Upgradable: ups}, lerr
}

// partialError は、一覧は集められたが、一部(security の判定、UDP の待ち受けなど)ができなかったこと。
type partialError struct{ err error }

func (e *partialError) Error() string { return e.err.Error() }
func (e *partialError) Unwrap() error { return e.err }

// Partial は、一部だけの失敗を表す誤りを作る。
func Partial(err error) error { return &partialError{err} }

// joinPartial は、一部だけの失敗をまとめる。a は nil でもよい。
func joinPartial(a, b error) error {
	if a == nil {
		return Partial(b)
	}
	return Partial(fmt.Errorf("%w、%w", a, b))
}

// IsPartial は、Packages、Listeners、Logins が値と一緒に返した誤りが、一部だけの失敗かを返す。
func IsPartial(err error) bool {
	_, ok := err.(*partialError)
	return ok
}

// parseDnfCheckUpdate は、check-update の出力を読む。Name には name.arch を入れる(呼び出し側で直す)。
func parseDnfCheckUpdate(out string) ([]payload.PackageUpdate, error) {
	ups := []payload.PackageUpdate{}
	var bad skippedLines
	seen := map[string]bool{} // 同じ版が複数のリポジトリから出る(実機で podman が appstream と baseos から出た)
	var pending string        // 名前が長くて折り返された行
	for line := range strings.SplitSeq(out, "\n") {
		if strings.HasPrefix(line, "Obsoleting Packages") {
			break // 以降は置き換えの一覧で、上に同じパッケージが出ている
		}
		fields := strings.Fields(line)
		if pending != "" {
			// 折り返しの続きは、版とリポジトリの 2 語。違えば、折り返しではなかった(次の行は、次の行として読む)。
			if len(fields) == 2 {
				fields = append([]string{pending}, fields...)
			} else {
				bad.add(pending)
			}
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
			bad.add(strings.Join(fields, " "))
		}
	}
	if pending != "" {
		bad.add(pending)
	}
	for i := range ups {
		ups[i].Candidate = trimEpoch(ups[i].Candidate)
	}
	return ups, bad.err("dnf check-update", len(ups))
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
