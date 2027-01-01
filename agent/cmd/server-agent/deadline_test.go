package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"reflect"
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
	for _, path := range []string{"../../deploy/server-agent.service", "../../deploy/truenas/server-agent.service"} {
		t.Run(path, func(t *testing.T) { deadlinesFitIn(t, path) })
	}
}

// TrueNAS の unit は、置き場所と /dev/zfs のほかは、パッケージの unit と同じ制限にする。
func TestTrueNASUnitDiffersOnlyAsIntended(t *testing.T) {
	directives := func(path string) map[string]bool {
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		out := map[string]bool{}
		for line := range strings.SplitSeq(string(b), "\n") {
			if line = strings.TrimSpace(line); line != "" && !strings.HasPrefix(line, "#") {
				out[line] = true
			}
		}
		return out
	}
	pkg, nas := directives("../../deploy/server-agent.service"), directives("../../deploy/truenas/server-agent.service")
	diff := map[string]bool{}
	for d := range pkg {
		if !nas[d] {
			diff["-"+d] = true
		}
	}
	for d := range nas {
		if !pkg[d] {
			diff["+"+d] = true
		}
	}
	want := map[string]bool{
		"-ExecStart=/usr/bin/server-agent -config /etc/server-agent/config.json":            true,
		"+ExecStart=/run/server-agent/server-agent -config /run/server-agent/config.json":   true,
		"+BindReadOnlyPaths=/root/server-agent/server-agent:/run/server-agent/server-agent": true,
		"+BindReadOnlyPaths=/root/server-agent/config.json:/run/server-agent/config.json":   true,
		"-PrivateDevices=yes":         true,
		"+DevicePolicy=closed":        true,
		"+DeviceAllow=/dev/zfs rw":    true,
		"-[Install]":                  true,
		"-WantedBy=multi-user.target": true,
	}
	if !reflect.DeepEqual(diff, want) {
		t.Errorf("unit の違い = %v", diff)
	}
}

func deadlinesFitIn(t *testing.T, path string) {
	b, err := os.ReadFile(path)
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

// gather が ZFS のプールを集め、読めなかった理由も送ること。
func TestGatherIncludesZFSPools(t *testing.T) {
	sys := slowServer(t, 0, func(string) (collect.FSUsage, error) { return collect.FSUsage{TotalBytes: 1}, nil })
	sys.Run = func(context.Context, string, ...string) (collect.Output, error) {
		return collect.Output{Code: 1}, nil
	}
	sys.HasCommand = func(name string) bool { return name == "zfs" }
	for pool, state := range map[string]string{"tank": "DEGRADED\n", "bad": ""} {
		dir := filepath.Join(sys.Proc, "spl/kstat/zfs", pool)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "state"), []byte(state), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	p, err := gather(context.Background(), deps{sys: sys}, config.Config{ContainerRuntime: "none", PackageManager: "none", Logins: config.LoginsNone})
	if err != nil {
		t.Fatal(err)
	}
	zp := p.ZFSPools.Value
	if zp == nil || len(zp.Items) != 1 || zp.Items[0] != (payload.ZFSPool{Name: "tank", State: "DEGRADED"}) {
		t.Errorf("zfs_pools = %+v", zp)
	}
	sources := map[string]int{}
	for _, e := range p.Errors {
		sources[e.Source]++
	}
	// zfs list は 2 つのプールとも失敗し、状態は bad だけ読めない。
	if sources["disks"] != 2 || sources["zfs_pools"] != 1 {
		t.Errorf("errors = %+v", p.Errors)
	}
}
