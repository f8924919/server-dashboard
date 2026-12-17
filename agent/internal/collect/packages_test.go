package collect

import (
	"context"
	"errors"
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

	sys := System{Root: root, Run: runReturning(t, "apt list --upgradable", Output{Stdout: string(out), Stderr: "WARNING: apt does not have a stable CLI interface."}, nil)}
	p, err := Packages(context.Background(), sys, "apt")
	if err != nil {
		t.Fatal(err)
	}
	if p.Manager != "apt" || p.CheckedAt == nil || *p.CheckedAt != "2026-12-17T02:00:00Z" {
		t.Errorf("manager = %q, checked_at = %v", p.Manager, p.CheckedAt)
	}
	want := map[string][3]string{ // name: current, candidate, security
		"libssl3t64":             {"3.0.13-0ubuntu3.4", "3.0.13-0ubuntu3.5", "true"},
		"openssl":                {"3.0.13-0ubuntu3.4", "3.0.13-0ubuntu3.5", "true"},
		"curl":                   {"8.5.0-2ubuntu10.5", "8.5.0-2ubuntu10.6", "false"},
		"tzdata":                 {"2024a-3ubuntu1.1", "2025b-0ubuntu0.24.04", "false"},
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
	sys := System{Root: t.TempDir(), Run: runReturning(t, "apt list --upgradable", Output{Stdout: "Listing...\n"}, nil)}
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
			sys := System{Root: t.TempDir(), Run: runReturning(t, "apt list --upgradable", c.res, c.err)}
			p, err := Packages(context.Background(), sys, "apt")
			if p != nil || err == nil || !strings.Contains(err.Error(), c.want) {
				t.Errorf("p = %v, err = %v, want error containing %q", p, err, c.want)
			}
		})
	}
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
