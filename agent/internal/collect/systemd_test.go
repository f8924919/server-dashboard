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

const systemctlArgs = "systemctl list-units --state=failed --all --output=json --no-pager"

// systemdRoot は、/run/systemd/system のある Root を作る。
func systemdRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "run/systemd/system"), 0o755); err != nil {
		t.Fatal(err)
	}
	return root
}

func TestFailedUnits(t *testing.T) {
	// 実機(systemd 252、255)の出力の形。名前は架空。
	stdout := `[{"unit":"backup.service","load":"loaded","active":"failed","sub":"failed","description":"Nightly backup"},` +
		`{"unit":"old-job.service","load":"not-found","active":"failed","sub":"failed","description":"old-job.service"},` +
		`{"unit":"stopped.service","load":"loaded","active":"inactive","sub":"failed","description":"SUB だけ failed"}]`
	sys := System{Root: systemdRoot(t), Run: runReturning(t, systemctlArgs, Output{Stdout: stdout}, nil)}
	sd, err := FailedUnits(context.Background(), sys)
	if err != nil {
		t.Fatal(err)
	}
	if len(sd.Failed) != 2 {
		t.Fatalf("ACTIVE が failed の 2 件だけのはず: %+v", sd.Failed)
	}
	if u := sd.Failed[0]; u.Unit != "backup.service" || u.Load != "loaded" || u.Description != "Nightly backup" {
		t.Errorf("%+v", u)
	}
	if u := sd.Failed[1]; u.Unit != "old-job.service" || u.Load != "not-found" {
		t.Errorf("%+v", u)
	}
}

func TestFailedUnitsNoneIsEmptyNotNil(t *testing.T) {
	sys := System{Root: systemdRoot(t), Run: runReturning(t, systemctlArgs, Output{Stdout: "[]\n"}, nil)}
	sd, err := FailedUnits(context.Background(), sys)
	if err != nil {
		t.Fatal(err)
	}
	if sd.Failed == nil || len(sd.Failed) != 0 {
		t.Errorf("失敗が無ければ空の配列(null にしない): %#v", sd.Failed)
	}
}

func TestFailedUnitsWithoutSystemd(t *testing.T) {
	sys := System{Root: t.TempDir(), Run: func(context.Context, string, ...string) (Output, error) {
		t.Fatal("systemd が無ければ systemctl を呼ばない")
		return Output{}, nil
	}}
	if _, err := FailedUnits(context.Background(), sys); !errors.Is(err, ErrNoSystemd) {
		t.Errorf("err = %v", err)
	}
}

func TestFailedUnitsFailures(t *testing.T) {
	cases := []struct {
		name string
		out  Output
		err  error
		want string
	}{
		{"終了コード", Output{Code: 1, Stderr: "Failed to connect to bus\nmore"}, nil, "終了コード 1: Failed to connect to bus"},
		{"壊れた JSON", Output{Stdout: "UNIT LOAD ACTIVE"}, nil, "読めない"},
		{"実行できない", Output{}, errors.New("exec: not found"), "not found"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sys := System{Root: systemdRoot(t), Run: runReturning(t, systemctlArgs, c.out, c.err)}
			sd, err := FailedUnits(context.Background(), sys)
			if err == nil || sd != nil || !strings.Contains(err.Error(), c.want) {
				t.Errorf("sd=%v err=%v", sd, err)
			}
		})
	}
}

func TestFailedUnitsHasDeadline(t *testing.T) {
	var deadline time.Time
	sys := System{Root: systemdRoot(t), Run: func(ctx context.Context, _ string, _ ...string) (Output, error) {
		deadline, _ = ctx.Deadline()
		return Output{Stdout: "[]"}, nil
	}}
	if _, err := FailedUnits(context.Background(), sys); err != nil {
		t.Fatal(err)
	}
	if left := time.Until(deadline); deadline.IsZero() || left > systemctlTimeout {
		t.Errorf("締め切りが無いか長すぎる: %v", left)
	}
}
