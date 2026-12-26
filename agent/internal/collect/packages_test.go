package collect

import (
	"context"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func runReturning(t *testing.T, want string, res Output, err error) func(context.Context, string, ...string) (Output, error) {
	t.Helper()
	return func(_ context.Context, name string, args ...string) (Output, error) {
		if got := name + " " + strings.Join(args, " "); got != want {
			return Output{}, errors.New("unexpected command: " + got)
		}
		return res, err
	}
}

func TestAptPackages(t *testing.T) {
	out, err := os.ReadFile("testdata/apt/list-upgradable.txt")
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	stamp := filepath.Join(root, "var/lib/apt/periodic/update-success-stamp")
	if err := os.MkdirAll(filepath.Dir(stamp), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stamp, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 12, 17, 2, 0, 0, 0, time.UTC)
	if err := os.Chtimes(stamp, at, at); err != nil {
		t.Fatal(err)
	}

	sys := System{Root: root, Run: runReturning(t, "apt list --upgradable --all-versions", Output{Stdout: string(out), Stderr: "WARNING: apt does not have a stable CLI interface."}, nil)}
	p, err := Packages(context.Background(), sys, "apt")
	if err != nil {
		t.Fatal(err)
	}
	if p.Manager != "apt" || p.CheckedAt == nil || *p.CheckedAt != "2026-12-17T02:00:00Z" {
		t.Errorf("manager = %q, checked_at = %v", p.Manager, p.CheckedAt)
	}
	want := map[string][3]string{ // name: current, candidate, security
		"libssl3t64": {"3.0.13-0ubuntu3.4", "3.0.13-0ubuntu3.5", "true"},
		"openssl":    {"3.0.13-0ubuntu3.4", "3.0.13-0ubuntu3.5", "true"},
		"curl":       {"8.5.0-2ubuntu10.5", "8.5.0-2ubuntu10.6", "false"},
		// 入っている版が -security にあっても、新しい版に無ければ、修正は済んでいる(curl、vim-common、tzdata)
		"tzdata": {"2024a-3ubuntu1.1", "2025b-0ubuntu0.24.04", "false"},
		// -security の版の後に、-updates にさらに新しい版が出た(実際の noble で見た形)
		"linux-libc-dev": {"6.8.0-149.149", "6.8.0-163.163", "true"},
		// 候補より新しい -security の版が、固定されて候補になっていない
		"pinned": {"1.0-1", "2.0-1", "true"},
		// Suite の名前に空白がある
		"vendor-tool":            {"1.0", "2.0", "false"},
		"vim-common":             {"2:9.1.0016-1ubuntu7.4", "2:9.1.0016-1ubuntu7.5", "false"},
		"python3-security-tools": {"0.9-1", "1.0-1", "false"}, // 名前に security を含んでも、取得元で決める
	}
	if len(p.Upgradable) != len(want) {
		t.Fatalf("件数 = %d, want %d", len(p.Upgradable), len(want))
	}
	for _, u := range p.Upgradable {
		w, ok := want[u.Name]
		sec := "nil"
		if u.Security != nil {
			sec = map[bool]string{true: "true", false: "false"}[*u.Security]
		}
		if !ok || u.Current != w[0] || u.Candidate != w[1] || sec != w[2] {
			t.Errorf("%s = {%s %s %s}, want %v", u.Name, u.Current, u.Candidate, sec, w)
		}
	}
}

func TestAptPackagesWithoutStampHasNoCheckedAt(t *testing.T) {
	sys := System{Root: t.TempDir(), Run: runReturning(t, "apt list --upgradable --all-versions", Output{Stdout: "Listing...\n"}, nil)}
	p, err := Packages(context.Background(), sys, "apt")
	if err != nil {
		t.Fatal(err)
	}
	if p.CheckedAt != nil || p.Upgradable == nil || len(p.Upgradable) != 0 {
		t.Errorf("checked_at = %v, upgradable = %#v", p.CheckedAt, p.Upgradable)
	}
}

func TestAptPackagesFailures(t *testing.T) {
	cases := []struct {
		name string
		res  Output
		err  error
		want string
	}{
		{"終了コードが 0 でない", Output{Code: 100, Stderr: "W: x\nE: Could not open lock file"}, nil, "W: x"},
		{"実行できない", Output{}, errors.New("executable file not found"), "apt を実行できない"},
		{"読めない行", Output{Stdout: "Listing...\nsomething unexpected\n"}, nil, "読めない"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sys := System{Root: t.TempDir(), Run: runReturning(t, "apt list --upgradable --all-versions", c.res, c.err)}
			p, err := Packages(context.Background(), sys, "apt")
			if p != nil || err == nil || !strings.Contains(err.Error(), c.want) {
				t.Errorf("p = %v, err = %v, want error containing %q", p, err, c.want)
			}
		})
	}
}

// 読めない行は、その分だけを飛ばす。セキュリティの修正が無いと言い切れなければ、不明にする。
func TestParseAptListSkipsUnreadableLines(t *testing.T) {
	const openssl = "openssl/noble-security 3.5 amd64 [upgradable from: 3.4]\nopenssl/now 3.4 amd64 [installed,upgradable to: 3.5]\n"
	cases := []struct {
		name, out string
		want      map[string]string // name: security
	}{
		{"知らない形の行", "Listing...\nsomething unexpected\n\n" + openssl, map[string]string{"openssl": "true"}},
		{"候補の行だけが読めない", "broken\nfoo/now 1 amd64 [installed,upgradable to: 2]\n\n" + openssl, map[string]string{"openssl": "true"}},
		{"候補のほかの版の行が読めない", "foo/noble-updates 3 amd64 [upgradable from: 1]\nbroken\nfoo/now 1 amd64 [installed,upgradable to: 3]\n\n" + openssl, map[string]string{"foo": "nil", "openssl": "true"}},
		{"候補の行が無い", "foo/now 1 amd64 [installed]\n\n" + openssl, map[string]string{"openssl": "true"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			ups, err := parseAptList(c.out)
			if err == nil || !IsPartial(err) {
				t.Errorf("一部だけの失敗を返す: %v", err)
			}
			got := map[string]string{}
			for _, u := range ups {
				got[u.Name] = securityText(u.Security)
			}
			if !maps.Equal(got, c.want) {
				t.Errorf("= %v, want %v", got, c.want)
			}
		})
	}
}

// 入っている版の行が無いとき、古い版の -security を「新しい修正」と取り違えない。空行が無くても、パッケージを分ける。
func TestParseAptListWithoutInstalledLine(t *testing.T) {
	ups, err := parseAptList("a/noble-updates 3 amd64 [upgradable from: 2]\na/noble-security 1 amd64\nb/noble-security 3 amd64 [upgradable from: 2]\n")
	if err != nil || len(ups) != 2 {
		t.Fatalf("= %+v, %v", ups, err)
	}
	if a, b := securityText(ups[0].Security), securityText(ups[1].Security); a != "nil" || b != "true" {
		t.Errorf("a = %s(want nil), b = %s(want true)", a, b)
	}
}

func TestParseAptLineSuites(t *testing.T) {
	for line, want := range map[string]bool{
		"a/My Vendor-security 2 amd64 [upgradable from: 1]":        true, // 空白を含む名前の終わりまで読む
		"a/My-security Vendor 2 amd64 [upgradable from: 1]":        false,
		"a/stable,My Vendor-security,now 2 amd64 [installed,auto]": true,
	} {
		v, ok := parseAptLine(line)
		if !ok || v.version != "2" || v.security() != want {
			t.Errorf("%q: %+v %v, want security %v", line, v, ok, want)
		}
	}
}

func securityText(b *bool) string {
	if b == nil {
		return "nil"
	}
	return map[bool]string{true: "true", false: "false"}[*b]
}

func TestPackagesHasDeadline(t *testing.T) {
	var deadline time.Time
	sys := System{Root: t.TempDir(), Run: func(ctx context.Context, _ string, _ ...string) (Output, error) {
		deadline, _ = ctx.Deadline()
		return Output{Stdout: "Listing...\n"}, nil
	}}
	if _, err := Packages(context.Background(), sys, "apt"); err != nil {
		t.Fatal(err)
	}
	if left := time.Until(deadline); deadline.IsZero() || left > PackagesTimeout {
		t.Errorf("締め切りが無いか長すぎる: %v", left)
	}
}

func touch(t *testing.T, path string, at time.Time) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
}

func TestAptCheckedAt(t *testing.T) {
	lists := "var/lib/apt/lists/"
	old := time.Date(2024, 4, 25, 15, 0, 0, 0, time.UTC)
	newer := time.Date(2026, 12, 17, 4, 6, 32, 0, time.UTC)
	stamp := time.Date(2026, 12, 17, 5, 0, 0, 0, time.UTC)

	root := t.TempDir()
	touch(t, filepath.Join(root, lists, "archive_dists_noble_InRelease"), old)
	touch(t, filepath.Join(root, lists, "security_dists_noble-security_InRelease"), newer)
	touch(t, filepath.Join(root, lists, "archive_dists_noble_main_binary-amd64_Packages"), stamp.Add(time.Hour)) // Release 以外は見ない
	if got := aptCheckedAt(System{Root: root}); got == nil || *got != "2026-12-17T04:06:32Z" {
		t.Errorf("印が無いときは最新の Release: %v", got)
	}
	touch(t, filepath.Join(root, "var/lib/apt/periodic/update-success-stamp"), stamp)
	if got := aptCheckedAt(System{Root: root}); got == nil || *got != "2026-12-17T05:00:00Z" {
		t.Errorf("印があればその時刻: %v", got)
	}
	if got := aptCheckedAt(System{Root: t.TempDir()}); got != nil {
		t.Errorf("何も無ければ nil: %v", *got)
	}
}

// 確かめて変化が無ければ、進むのは primary の時刻だけで、repomd.xml は古いまま(AlmaLinux の実機で見た形)。
func TestDnfCheckedAtUsesPrimaryNotRepomd(t *testing.T) {
	root := t.TempDir()
	repo := filepath.Join(root, "var/cache/dnf/baseos-abc/repodata")
	touch(t, filepath.Join(repo, "repomd.xml"), time.Date(2026, 12, 18, 2, 29, 0, 0, time.UTC))
	touch(t, filepath.Join(repo, "0123abcd-primary.xml.gz"), time.Date(2026, 12, 18, 13, 22, 0, 0, time.UTC))
	touch(t, filepath.Join(repo, "89abcdef-filelists.xml.gz"), time.Date(2026, 12, 19, 0, 0, 0, 0, time.UTC))
	extras := filepath.Join(root, "var/cache/dnf/extras-def/repodata")
	touch(t, filepath.Join(extras, "repomd.xml"), time.Date(2026, 11, 26, 3, 37, 0, 0, time.UTC))
	touch(t, filepath.Join(extras, "4567cdef-primary.xml.zck"), time.Date(2026, 12, 18, 10, 0, 0, 0, time.UTC))
	got := dnfCheckedAt(System{Root: root})
	if got == nil {
		t.Fatal("primary があれば時刻を返す")
	}
	if *got != "2026-12-18T13:22:00Z" {
		t.Errorf("primary のうち最新の時刻にする: %s", *got)
	}

	only := t.TempDir()
	touch(t, filepath.Join(only, "var/cache/dnf/baseos-abc/repodata/repomd.xml"), time.Date(2026, 12, 18, 2, 29, 0, 0, time.UTC))
	if got := dnfCheckedAt(System{Root: only}); got != nil {
		t.Errorf("primary が無ければ nil: %v", *got)
	}
}

// fakeDnf は、dnf と rpm の出力を testdata から返す。
func fakeDnf(t *testing.T, checkCode int, updateinfo Output) (System, *[]string) {
	t.Helper()
	read := func(name string) string {
		b, err := os.ReadFile(filepath.Join("testdata/dnf", name))
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	var calls []string
	root := t.TempDir()
	touch(t, filepath.Join(root, "var/cache/dnf/baseos-abc/repodata/0123abcd-primary.xml.gz"), time.Date(2026, 12, 17, 12, 39, 0, 0, time.UTC))
	touch(t, filepath.Join(root, "var/cache/dnf/rocm-def/repodata/4567cdef-primary.xml.gz"), time.Date(2025, 9, 20, 0, 0, 0, 0, time.UTC))
	return System{Root: root, Run: func(_ context.Context, name string, args ...string) (Output, error) {
		cmd := name + " " + strings.Join(args, " ")
		calls = append(calls, cmd)
		switch cmd {
		case "dnf -q -C check-update":
			return Output{Stdout: read("check-update.txt"), Code: checkCode}, nil
		case "dnf -q -C updateinfo list --security --available":
			return updateinfo, nil
		case "rpm -qa --qf %{NAME}.%{ARCH} %{EPOCH}:%{VERSION}-%{RELEASE}\n":
			return Output{Stdout: read("rpm-qa.txt")}, nil
		}
		return Output{}, errors.New("unexpected command: " + cmd)
	}}, &calls
}

func securityInfo(t *testing.T) Output {
	b, err := os.ReadFile("testdata/dnf/updateinfo-security.txt")
	if err != nil {
		t.Fatal(err)
	}
	return Output{Stdout: string(b)}
}

func TestDnfPackages(t *testing.T) {
	sys, calls := fakeDnf(t, 100, securityInfo(t))
	p, err := Packages(context.Background(), sys, "dnf")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range *calls {
		if strings.HasPrefix(c, "dnf ") && !strings.Contains(c, " -C ") {
			t.Errorf("dnf は -C で呼ぶ(ネットワークから取り直さない): %s", c)
		}
	}
	if p.Manager != "dnf" || p.CheckedAt == nil || *p.CheckedAt != "2026-12-17T12:39:00Z" {
		t.Errorf("manager = %q, checked_at = %v", p.Manager, p.CheckedAt)
	}
	want := map[string][3]string{ // name.arch: current, candidate, security
		"apptainer.x86_64":   {"1.5.3-1.el9", "1.6.0-1.el9", "false"},
		"cups.x86_64":        {"1:2.3.3op2-41.el9_9", "1:2.3.3op2-42.el9_9", "true"},
		"cups-client.x86_64": {"1:2.3.3op2-41.el9_9", "1:2.3.3op2-42.el9_9", "true"},
		// アドバイザリの版(.2)より新しい版(.3)が出ていても、セキュリティの更新として数える
		"glibc.x86_64": {"2.34-290.el9_9.1", "2.34-290.el9_9.3", "true"},
		// 同じ名前でも arch が違えば別。i686 はアドバイザリに無い
		"glibc.i686":    {"2.34-290.el9_9", "2.34-290.el9_9.3", "false"},
		"kernel.x86_64": {"5.14.0-570.12.1.el9_6 / 5.14.0-611.3.1.el9_7", "5.14.0-611.5.1.el9_7", "true"},
		"python3-a-very-long-package-name-that-wraps-the-column.noarch": {"1.2.2-1.el9", "1.2.3-4.el9", "false"},
		"newpkg.noarch": {"", "1.0-1.el9", "false"}, // 入っていない(新しい依存)
		// 2 つのリポジトリから同じ版が出ても 1 件にする
		"podman.x86_64": {"6:5.8.5-5.el9_9", "6:5.8.5-6.el9_9", "false"},
	}
	if len(p.Upgradable) != len(want) {
		names := []string{}
		for _, u := range p.Upgradable {
			names = append(names, u.Name)
		}
		t.Fatalf("件数 = %d, want %d: %v", len(p.Upgradable), len(want), names)
	}
	for _, u := range p.Upgradable {
		w, ok := want[u.Name]
		sec := "nil"
		if u.Security != nil {
			sec = map[bool]string{true: "true", false: "false"}[*u.Security]
		}
		if !ok || u.Current != w[0] || u.Candidate != w[1] || sec != w[2] {
			t.Errorf("%s = {%q %q %s}, want %q", u.Name, u.Current, u.Candidate, sec, w)
		}
	}
}

func TestDnfNoUpdates(t *testing.T) {
	sys, calls := fakeDnf(t, 0, securityInfo(t))
	sys.Run = func(_ context.Context, name string, args ...string) (Output, error) {
		*calls = append(*calls, name)
		return Output{Stdout: "\n"}, nil
	}
	p, err := Packages(context.Background(), sys, "dnf")
	if err != nil || p.Upgradable == nil || len(p.Upgradable) != 0 {
		t.Fatalf("p = %+v, err = %v", p, err)
	}
	if len(*calls) != 1 {
		t.Errorf("更新が無ければ rpm と updateinfo は呼ばない: %v", *calls)
	}
}

func TestDnfUpdateinfoFailureKeepsListWithUnknownSecurity(t *testing.T) {
	sys, _ := fakeDnf(t, 100, Output{Code: 1, Stderr: "Error: Cache-only enabled but no cache for 'epel'"})
	p, err := Packages(context.Background(), sys, "dnf")
	if err == nil || !IsPartial(err) || !strings.Contains(err.Error(), "Cache-only") {
		t.Fatalf("err = %v, want 一部だけの失敗", err)
	}
	if p == nil || len(p.Upgradable) == 0 {
		t.Fatal("一覧は返す")
	}
	for _, u := range p.Upgradable {
		if u.Security != nil {
			t.Errorf("%s の security は null のはず", u.Name)
		}
	}
}

// 読めない行があっても、残りは送る。updateinfo も失敗したら、両方の理由を書く。
func TestDnfUnreadableLineIsSkipped(t *testing.T) {
	for _, info := range []Output{securityInfo(t), {Code: 1, Stderr: "Error: no cache"}} {
		sys, _ := fakeDnf(t, 100, info)
		base := sys.Run
		sys.Run = func(ctx context.Context, name string, args ...string) (Output, error) {
			out, err := base(ctx, name, args...)
			if strings.HasSuffix(strings.Join(args, " "), "check-update") {
				out.Stdout = "Warning: something odd happened here\n" + out.Stdout
			}
			return out, err
		}
		p, err := Packages(context.Background(), sys, "dnf")
		if err == nil || !IsPartial(err) || !strings.Contains(err.Error(), "something odd") {
			t.Fatalf("err = %v, want 一部だけの失敗", err)
		}
		if strings.Contains(err.Error(), "no cache") != (info.Code == 1) {
			t.Errorf("updateinfo の理由: %v", err)
		}
		if p == nil || len(p.Upgradable) != 9 {
			t.Errorf("残りは返す: %+v", p)
		}
	}
	if ups, err := parseDnfCheckUpdate("Warning: something odd happened here\n"); err == nil || IsPartial(err) {
		t.Errorf("1 件も読めなければ全体の失敗: %v %v", ups, err)
	}
}

// 1 語だけの読めない行を、折り返された名前と取り違えて、次の正しい行まで落とさない。
func TestDnfLoneTokenDoesNotEatNextLine(t *testing.T) {
	const rest = "kernel.x86_64 5.1 baseos\nfoo.noarch 1.0 appstream\n"
	for _, lone := range []string{"https://mirror.example/x\n", "cache.repo\n\n", "verylongname.x86_64\n", "a.repo\nb.repo\n"} {
		ups, err := parseDnfCheckUpdate(lone + rest)
		if len(ups) != 2 || ups[0].Name != "kernel.x86_64" || err == nil || !IsPartial(err) {
			t.Errorf("%q: = %+v, %v", lone, ups, err)
		}
	}
	// 折り返しの後に、読めない 1 語が続く
	ups, err := parseDnfCheckUpdate("long-name.noarch\n   1.2-3 epel\ncache.repo\n" + rest)
	if len(ups) != 3 || ups[0].Name != "long-name.noarch" || err == nil {
		t.Errorf("= %+v, %v", ups, err)
	}
}

func TestDnfCheckUpdateFailure(t *testing.T) {
	sys, _ := fakeDnf(t, 1, securityInfo(t))
	p, err := Packages(context.Background(), sys, "dnf")
	if p != nil || err == nil || IsPartial(err) {
		t.Errorf("終了コード 1 は失敗: p = %v, err = %v", p, err)
	}
}

func TestNevraKey(t *testing.T) {
	cases := map[string]string{
		"cups-1:2.3.3op2-42.el9_9.x86_64":            "cups.x86_64",
		"cups-filesystem-1:2.3.3op2-42.el9_9.noarch": "cups-filesystem.noarch",
		"glibc-2.34-290.el9_9.2.x86_64":              "glibc.x86_64",
		"python3-perf-5.14.0-611.5.1.el9_7.x86_64":   "python3-perf.x86_64",
	}
	for in, want := range cases {
		if got, ok := nevraKey(in); !ok || got != want {
			t.Errorf("nevraKey(%q) = %q, want %q", in, got, want)
		}
	}
	if _, ok := nevraKey("garbage"); ok {
		t.Error("読めない文字列は false")
	}
}
