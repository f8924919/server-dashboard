package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/collect"
	"github.com/f8924919/server-dashboard/agent/internal/config"
	"github.com/f8924919/server-dashboard/agent/internal/payload"
	"github.com/f8924919/server-dashboard/agent/internal/send"
)

// slowServer は、RHEL の系統で、mounts 個のマウントがある根を作る。コマンドは締め切りまで返らない。
func slowServer(t *testing.T, mounts int, statfs func(string) (collect.FSUsage, error)) collect.System {
	t.Helper()
	root := t.TempDir()
	mi := "20 1 253:0 / / rw - xfs /dev/root rw\n"
	for i := range mounts {
		mi += fmt.Sprintf("%d 20 8:%d / /data%d rw - ext4 /dev/sd%d rw\n", 30+i, i, i, i)
	}
	// systemctl も呼ばれるように、systemd で動いているサーバーにする。
	if err := os.MkdirAll(filepath.Join(root, "run/systemd/system"), 0o755); err != nil {
		t.Fatal(err)
	}
	for path, body := range map[string]string{
		"etc/os-release":            "ID=almalinux\nPRETTY_NAME=\"AlmaLinux 9\"\n",
		"proc/sys/kernel/osrelease": "5.14.0\n",
		"proc/uptime":               "100.0 1.0\n",
		"proc/stat":                 "cpu 1 2 3 4 5 6 7 8\n",
		"proc/loadavg":              "0.1 0.2 0.3 1/2 3\n",
		"proc/meminfo":              "MemTotal: 100 kB\nMemAvailable: 50 kB\n",
		"proc/self/mountinfo":       mi,
	} {
		p := filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return collect.System{
		Root: root, Proc: filepath.Join(root, "proc"), Arch: "amd64",
		Hostname:      func() (string, error) { return "test-host", nil },
		Statfs:        statfs,
		ClockMaxError: func() (int64, error) { return 1000, nil },
		Addrs:         func() (map[string][]netip.Prefix, error) { return nil, nil },
		Sockets:       func() ([]collect.Socket, error) { return nil, nil },
		Sleep:         func(time.Duration) {},
		Run: func(ctx context.Context, _ string, _ ...string) (collect.Output, error) {
			<-ctx.Done()
			return collect.Output{}, ctx.Err()
		},
	}
}

// ディスク、コマンド、Docker がどれも固まっても、全体の締め切りの後に、集められた分を必ず送る。
func TestRunSendsWhatItHasWhenEverythingHangs(t *testing.T) {
	const slow, timeout = 200 * time.Millisecond, 600 * time.Millisecond
	sys := slowServer(t, 40, func(string) (collect.FSUsage, error) {
		time.Sleep(slow)
		return collect.FSUsage{}, errors.New("statfs が終わらなかった")
	})
	cfg := filepath.Join(t.TempDir(), "config.json")
	body := `{"endpoint":"https://dash.example.com/api/ingest","client_id":"id","client_secret":"secret","container_runtime":"docker","package_manager":"dnf"}`
	if err := os.WriteFile(cfg, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	var sent []byte
	start := time.Now()
	err := run(context.Background(), deps{
		sys:     sys,
		timeout: timeout,
		docker: func(ctx context.Context, _ string) (*payload.Containers, *collect.ContainerNames, error) {
			<-ctx.Done()
			return nil, nil, ctx.Err()
		},
		post: func(ctx context.Context, _ config.Config, b []byte) (send.Response, error) {
			if _, ok := ctx.Deadline(); ok || ctx.Err() != nil {
				t.Errorf("収集の締め切りを送信に掛けない: %v", ctx.Err())
			}
			sent = b
			return send.Response{Accepted: true}, nil
		},
	}, cfg, false)
	if err != nil {
		t.Fatal(err)
	}
	// マウントを 1 つずつ待つと、それだけで 8 秒掛かる。
	if d := time.Since(start); d > timeout+slow+2*time.Second {
		t.Errorf("%v 掛かった", d)
	}
	var p struct {
		Host       struct{ Hostname string }
		Packages   *json.RawMessage
		Containers *json.RawMessage
		Errors     []payload.CollectError
	}
	if err := json.Unmarshal(sent, &p); err != nil {
		t.Fatal(err)
	}
	if p.Host.Hostname != "test-host" || p.Packages != nil || p.Containers != nil {
		t.Errorf("host は送り、集められなかったものは null: %s", sent)
	}
	reasons := map[string]bool{}
	for _, e := range p.Errors {
		reasons[e.Source] = true
	}
	for _, s := range []string{"reboot", "disks", "dnf", "docker", "systemd"} {
		if !reasons[s] {
			t.Errorf("%s の理由が無い: %+v", s, p.Errors)
		}
	}
}

// 出荷する unit の TimeoutStartSec が、最悪の合計より長いこと。
func TestDeadlinesFitInUnit(t *testing.T) {
	b, err := os.ReadFile("../../deploy/server-agent.service")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`(?m)^TimeoutStartSec=(\d+)min$`).FindStringSubmatch(string(b))
	if m == nil {
		t.Fatal("TimeoutStartSec=<分>min が無い")
	}
	minutes, _ := strconv.Atoi(m[1])
	limit := time.Duration(minutes) * time.Minute
	// 収集の締め切りの直前に始めたコマンドの後始末と、ctx に従わない待ち受けの問い合わせは、その後に掛かる。
	total := realDeps().timeout + collect.CommandWaitDelay + collect.ListenersTimeout + send.Timeout
	if total > limit-5*time.Second {
		t.Errorf("合計 %v が、TimeoutStartSec %v に近すぎる", total, limit)
	}
	if want := fmt.Sprintf("計 %d 秒", int(total.Seconds())); !strings.Contains(string(b), want) {
		t.Errorf("unit のコメントに %q が無い", want)
	}
}

func TestCollectLoginsPartial(t *testing.T) {
	sys := writeWtmp(t, 0)
	if err := os.WriteFile(filepath.Join(sys.Root, "var/log/wtmp.1"), []byte("broken"), 0o644); err != nil {
		t.Fatal(err)
	}
	f, errs := collectLogins(sys, "")
	if !f.Present || f.Value == nil || len(f.Value.Items) != 1 || len(errs) != 1 || errs[0].Source != "logins" {
		t.Errorf("読めた分と理由の両方を送る: %+v %+v", f, errs)
	}
}
