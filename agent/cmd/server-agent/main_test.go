package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/collect"
	"github.com/f8924919/server-dashboard/agent/internal/config"
	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

// fixtures は、Worker のテストも読む取り込み API の例(docs/spec/ingest-api.md)。
const fixtures = "../../../fixtures/ingest/v1"

func sampleResult() collect.Result {
	no, synced := false, true
	var swapTotal, swapUsed, inodes, inodesUsed uint64 = 4, 1, 100, 5
	return collect.Result{
		Host: payload.Host{Hostname: "h", OS: "os", Kernel: "k", Arch: "amd64", UptimeSec: 1, RebootRequired: &no, ClockSynced: &synced},
		Resources: payload.Resources{
			CPUPercent: 1, Load: [3]float64{0.1, 0.2, 0.3}, MemTotalBytes: 2, MemUsedBytes: 1, SwapTotalBytes: &swapTotal, SwapUsedBytes: &swapUsed,
			Disks: []payload.Disk{{Mount: "/", TotalBytes: 10, UsedBytes: 5, InodesTotal: &inodes, InodesUsed: &inodesUsed}},
		},
	}
}

// shape は、JSON の値の形(object のキーと、値の種類)を文字列にする。値そのものは比べない。
func shape(v any) string {
	switch x := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		s := "{"
		for _, k := range keys {
			s += fmt.Sprintf("%s:%s,", k, shape(x[k]))
		}
		return s + "}"
	case []any:
		if len(x) == 0 {
			return "[]"
		}
		return "[" + shape(x[0]) + "]"
	case float64:
		return "number"
	case string:
		return "string"
	case bool:
		return "bool"
	case nil:
		return "null"
	}
	return fmt.Sprintf("?%T", v)
}

func decode(t *testing.T, b []byte) any {
	t.Helper()
	var v any
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

var testNow = time.Date(2026, 12, 17, 3, 0, 0, 0, time.UTC)

// fakeDocker は、Docker Engine API の代わりに決まった一覧を返す。
func fakeDocker(c *payload.Containers, err error) dockerFunc {
	return func(context.Context, string) (*payload.Containers, *collect.ContainerNames, error) {
		return c, nil, err
	}
}

func sampleContainers() *payload.Containers {
	proj, svc := "app", "web"
	started := "2026-12-16T21:04:11.123456789Z"
	health := "unhealthy"
	restarts, none := uint64(3), uint64(0)
	return &payload.Containers{Runtime: "docker", Supported: true, Items: []payload.Container{
		{Name: "app-web-1", ComposeProject: &proj, ComposeService: &svc, Image: "ghcr.io/example/app:1.4", ImageID: "sha256:aa", RepoDigests: []string{"ghcr.io/example/app@sha256:bb"}, State: "running", StartedAt: &started, Health: &health, RestartCount: &restarts},
		{Name: "solo", Image: "busybox", ImageID: "sha256:cc", RepoDigests: []string{}, State: "created", RestartCount: &none},
	}}
}

func readFixture(t *testing.T, name string) map[string]any {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(fixtures, name))
	if err != nil {
		t.Fatal(err)
	}
	return decode(t, b).(map[string]any)
}

func marshalValid(t *testing.T, p payload.Payload) map[string]any {
	t.Helper()
	if err := payload.Validate(&p); err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	return decode(t, b).(map[string]any)
}

// エージェントが作る JSON が、Worker と共有する fixture と同じ形であること。
func TestPayloadMatchesFixtures(t *testing.T) {
	cases := []struct{ runtime, fixture string }{
		{"podman", "podman-unsupported.json"},
		{"none", "runtime-none.json"},
	}
	for _, c := range cases {
		t.Run(c.runtime, func(t *testing.T) {
			ct, _, errs := collectContainers(context.Background(), config.Config{ContainerRuntime: c.runtime}, fakeDocker(nil, errors.New("呼ばれない")))
			if errs != nil {
				t.Fatal(errs)
			}
			got := marshalValid(t, build(sampleResult(), sections{containers: ct}, testNow))
			if g, w := shape(got), shape(readFixture(t, c.fixture)); g != w {
				t.Errorf("形が違う\n got: %s\nwant: %s", g, w)
			}
		})
	}
	t.Run("両方を省略", func(t *testing.T) {
		got := marshalValid(t, build(sampleResult(), sections{}, testNow))
		if g, w := shape(got), shape(readFixture(t, "host-only.json")); g != w {
			t.Errorf("形が違う\n got: %s\nwant: %s", g, w)
		}
	})
}

// partialContainers は、2 つ目の詳細と 3 つ目のイメージを取れなかった一覧。
func partialContainers() *payload.Containers {
	c := sampleContainers()
	bad := c.Items[0]
	bad.RepoDigests, bad.StartedAt, bad.RestartCount, bad.Incomplete = []string{}, nil, nil, true
	img := c.Items[1]
	img.StartedAt, img.Incomplete = c.Items[0].StartedAt, true
	c.Items = []payload.Container{c.Items[0], bad, img}
	return c
}

// docker の一覧と取得失敗が、fixture の containers と同じ形で出ること。
func TestContainersMatchFixtures(t *testing.T) {
	cases := []struct {
		name    string
		docker  dockerFunc
		fixture string
	}{
		{"一覧", fakeDocker(sampleContainers(), nil), "full.json"},
		{"一部の失敗", fakeDocker(partialContainers(), collect.Partial(errors.New("1 件"))), "docker-partial.json"},
		{"取得失敗", fakeDocker(nil, errors.New("permission denied")), "failures.json"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			ct, _, errs := collectContainers(context.Background(), config.Config{ContainerRuntime: "docker"}, c.docker)
			r := sampleResult()
			r.Errors = errs
			g := marshalValid(t, build(r, sections{containers: ct}, testNow))
			w := readFixture(t, c.fixture)
			gv, gok := g["containers"]
			wv, wok := w["containers"]
			if gok != wok || shape(gv) != shape(wv) {
				t.Errorf("containers の形が違う\n got: %v %s\nwant: %v %s", gok, shape(gv), wok, shape(wv))
			}
		})
	}
}

func TestCollectContainersSocket(t *testing.T) {
	var got string
	rec := func(_ context.Context, socket string) (*payload.Containers, *collect.ContainerNames, error) {
		got = socket
		return sampleContainers(), nil, nil
	}
	if _, _, _ = collectContainers(context.Background(), config.Config{ContainerRuntime: "docker"}, rec); got != collect.DefaultDockerSocket {
		t.Errorf("既定の socket = %q", got)
	}
	if _, _, _ = collectContainers(context.Background(), config.Config{ContainerRuntime: "docker", DockerSocket: "/run/x.sock"}, rec); got != "/run/x.sock" {
		t.Errorf("設定の socket = %q", got)
	}
}

func TestCollectContainersFailureSendsNullWithReason(t *testing.T) {
	// 一部の失敗なら、値、名前の対応、理由の 3 つとも返す。
	part := func(context.Context, string) (*payload.Containers, *collect.ContainerNames, error) {
		return sampleContainers(), &collect.ContainerNames{}, collect.Partial(errors.New("1 件"))
	}
	pf, pn, perrs := collectContainers(context.Background(), config.Config{ContainerRuntime: "docker"}, part)
	if !pf.Present || pf.Value == nil || pn == nil || len(perrs) != 1 || perrs[0].Source != "docker" {
		t.Errorf("一部の失敗: %+v %v %+v", pf, pn, perrs)
	}

	f, _, errs := collectContainers(context.Background(), config.Config{ContainerRuntime: "docker"}, fakeDocker(nil, errors.New("dial unix: permission denied")))
	if !f.Present || f.Value != nil {
		t.Errorf("取得失敗なら null: %+v", f)
	}
	if len(errs) != 1 || errs[0].Source != "docker" || !strings.Contains(errs[0].Message, "permission denied") {
		t.Errorf("errors = %+v", errs)
	}
}

// fixture 自体が、エージェントの制限(Worker と同じ値)に収まっていること。
func TestFixturesPassAgentValidation(t *testing.T) {
	for _, name := range []string{"host-only.json", "podman-unsupported.json", "runtime-none.json", "failures.json", "full.json", "containers-edge.json", "zfs.json"} {
		t.Run(name, func(t *testing.T) {
			b, err := os.ReadFile(filepath.Join(fixtures, name))
			if err != nil {
				t.Fatal(err)
			}
			var p payload.Payload
			if err := json.Unmarshal(b, &p); err != nil {
				t.Fatal(err)
			}
			if err := payload.Validate(&p); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestBuildCollectedAtIsUTC(t *testing.T) {
	jst := time.FixedZone("JST", 9*60*60)
	p := build(sampleResult(), sections{}, time.Date(2026, 12, 17, 12, 0, 0, 0, jst))
	if p.CollectedAt != "2026-12-17T03:00:00Z" {
		t.Errorf("collected_at = %q", p.CollectedAt)
	}
}

// packages の 3 通りが、fixture の packages と同じ形で出ること。
func TestPackagesMatchFixtures(t *testing.T) {
	sec, no := true, false
	checked := "2026-12-17T02:00:00Z"
	list := payload.PackagesField{Present: true, Value: &payload.Packages{
		Manager: "apt", CheckedAt: &checked,
		Upgradable: []payload.PackageUpdate{{Name: "openssl", Current: "1", Candidate: "2", Security: &sec}, {Name: "curl", Current: "1", Candidate: "2", Security: &no}},
	}}
	cases := []struct {
		name    string
		field   payload.PackagesField
		fixture string
	}{
		{"一覧", list, "full.json"},
		{"取得失敗", payload.PackagesField{Present: true}, "failures.json"},
		{"省略", payload.PackagesField{}, "host-only.json"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p := build(sampleResult(), sections{packages: c.field}, testNow)
			if err := payload.Validate(&p); err != nil {
				t.Fatal(err)
			}
			got, err := json.Marshal(p)
			if err != nil {
				t.Fatal(err)
			}
			want, err := os.ReadFile(filepath.Join(fixtures, c.fixture))
			if err != nil {
				t.Fatal(err)
			}
			g := decode(t, got).(map[string]any)
			w := decode(t, want).(map[string]any)
			gv, gok := g["packages"]
			wv, wok := w["packages"]
			if gok != wok || shape(gv) != shape(wv) {
				t.Errorf("packages の形が違う\n got: %v %s\nwant: %v %s", gok, shape(gv), wok, shape(wv))
			}
		})
	}
}

// systemd の 3 通りが、fixture の systemd と同じ形で出ること。
func TestSystemdMatchFixtures(t *testing.T) {
	list := payload.SystemdField{Present: true, Value: &payload.Systemd{Failed: []payload.FailedUnit{
		{Unit: "a.service", Load: "loaded", Description: "A"},
	}}}
	cases := []struct {
		name    string
		field   payload.SystemdField
		fixture string
	}{
		{"一覧", list, "full.json"},
		{"取得失敗", payload.SystemdField{Present: true}, "failures.json"},
		{"省略", payload.SystemdField{}, "host-only.json"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			g := marshalValid(t, build(sampleResult(), sections{systemd: c.field}, testNow))
			w := readFixture(t, c.fixture)
			gv, gok := g["systemd"]
			wv, wok := w["systemd"]
			if gok != wok || shape(gv) != shape(wv) {
				t.Errorf("systemd の形が違う\n got: %v %s\nwant: %v %s", gok, shape(gv), wok, shape(wv))
			}
		})
	}
}

func TestCollectSystemdNoSystemdOmits(t *testing.T) {
	sys := collect.System{Root: t.TempDir(), Run: func(context.Context, string, ...string) (collect.Output, error) {
		t.Fatal("systemd が無ければ systemctl を呼ばない")
		return collect.Output{}, nil
	}}
	f, errs := collectSystemd(context.Background(), sys)
	if f.Present || errs != nil {
		t.Errorf("systemd が無ければ省略: %+v %v", f, errs)
	}
}

func TestCollectSystemdFailureSendsNullWithReason(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "run/systemd/system"), 0o755); err != nil {
		t.Fatal(err)
	}
	sys := collect.System{Root: root, Run: func(context.Context, string, ...string) (collect.Output, error) {
		return collect.Output{Code: 1, Stderr: "Failed to connect to bus: Permission denied"}, nil
	}}
	f, errs := collectSystemd(context.Background(), sys)
	if !f.Present || f.Value != nil {
		t.Errorf("取得失敗なら null: %+v", f)
	}
	if len(errs) != 1 || errs[0].Source != "systemd" || !strings.Contains(errs[0].Message, "Failed to connect to bus") {
		t.Errorf("errors = %+v", errs)
	}
}

func TestCollectPackagesNoneOmits(t *testing.T) {
	f, errs := collectPackages(context.Background(), collect.System{}, "none")
	if f.Present || errs != nil {
		t.Errorf("none なら省略: %+v %v", f, errs)
	}
}

func TestCollectPackagesFailureSendsNullWithReason(t *testing.T) {
	sys := collect.System{Root: t.TempDir(), Run: func(context.Context, string, ...string) (collect.Output, error) {
		return collect.Output{Code: 100, Stderr: "E: Could not open lock file"}, nil
	}}
	f, errs := collectPackages(context.Background(), sys, "apt")
	if !f.Present || f.Value != nil {
		t.Errorf("取得失敗なら null: %+v", f)
	}
	if len(errs) != 1 || errs[0].Source != "apt" || !strings.Contains(errs[0].Message, "Could not open lock file") {
		t.Errorf("errors = %+v", errs)
	}
}

// 0.2.0 で足した項目(auto_updates、logins、network)の 3 通りが、fixture と同じ形で出ること。
func TestMoreInfoMatchFixtures(t *testing.T) {
	scope, from := "security", "192.0.2.10"
	full := sampleResult()
	full.Network = payload.NetworkField{Present: true, Value: &payload.Network{Interfaces: []payload.Interface{
		{Name: "eth0", State: "up", Addresses: []string{"192.0.2.1/24"}},
	}}}
	failed := sampleResult()
	failed.Network.Present = true
	cases := []struct {
		name    string
		result  collect.Result
		s       sections
		fixture string
	}{
		{"値", full, sections{
			autoUpdates: payload.AutoUpdatesField{Present: true, Value: &payload.AutoUpdates{Mode: "apply", Scope: &scope}},
			logins: payload.LoginsField{Present: true, Value: &payload.Logins{FromIncluded: true, Items: []payload.Login{
				{User: "alice", At: "2026-12-17T01:23:45Z", TTY: "pts/0", From: &from},
			}}},
		}, "full.json"},
		{"取得失敗", failed, sections{
			autoUpdates: payload.AutoUpdatesField{Present: true},
			logins:      payload.LoginsField{Present: true},
		}, "failures.json"},
		{"省略", sampleResult(), sections{}, "host-only.json"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			g := marshalValid(t, build(c.result, c.s, testNow))
			w := readFixture(t, c.fixture)
			pick := func(m map[string]any, parent, key string) string {
				if parent != "" {
					m = m[parent].(map[string]any)
				}
				v, ok := m[key]
				return fmt.Sprintf("%v %s", ok, shape(v))
			}
			for _, k := range [][2]string{{"host", "auto_updates"}, {"", "logins"}, {"", "network"}} {
				if gv, wv := pick(g, k[0], k[1]), pick(w, k[0], k[1]); gv != wv {
					t.Errorf("%s の形が違う\n got: %s\nwant: %s", k[1], gv, wv)
				}
			}
		})
	}
}

// writeWtmp は、amd64 の USER_PROCESS の記録 1 件だけの wtmp を置いた根を返す。
func writeWtmp(t *testing.T, tail int) collect.System {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "var/log"), 0o755); err != nil {
		t.Fatal(err)
	}
	b := make([]byte, 384+tail)
	b[0] = 7
	copy(b[8:], "pts/0")
	copy(b[44:], "alice")
	copy(b[76:], "192.0.2.10")
	b[340] = 1
	if err := os.WriteFile(filepath.Join(root, "var/log/wtmp"), b, 0o644); err != nil {
		t.Fatal(err)
	}
	return collect.System{Root: root, Arch: "amd64"}
}

// 設定で送らないと決めた値が、errors も含めて本文のどこにも入らないこと。
func TestCollectLoginsSetting(t *testing.T) {
	cases := []struct {
		setting          string
		user, from, sect bool
	}{
		{"", true, true, true},
		{config.LoginsFull, true, true, true},
		{config.LoginsNoSource, true, false, true},
		{config.LoginsNone, false, false, false},
	}
	for _, tail := range []int{0, 1} {
		for _, c := range cases {
			t.Run(fmt.Sprintf("%q/%d", c.setting, tail), func(t *testing.T) {
				f, errs := collectLogins(writeWtmp(t, tail), c.setting)
				r := sampleResult()
				r.Errors = errs
				b, err := json.Marshal(build(r, sections{logins: f}, testNow))
				if err != nil {
					t.Fatal(err)
				}
				ok := tail == 0
				for s, want := range map[string]bool{`"alice"`: c.user && ok, "192.0.2.10": c.from && ok, `"logins"`: c.sect, `"logins":null`: c.sect && !ok} {
					if got := strings.Contains(string(b), s); got != want {
						t.Errorf("%s があるか = %v, want %v: %s", s, got, want, b)
					}
				}
			})
		}
	}
}

func TestCollectLoginsNoWtmpOmits(t *testing.T) {
	f, errs := collectLogins(collect.System{Root: t.TempDir(), Arch: "amd64"}, "")
	if f.Present || errs != nil {
		t.Errorf("wtmp が無ければ省略: %+v %v", f, errs)
	}
}

func TestCollectAutoUpdates(t *testing.T) {
	if f, errs := collectAutoUpdates(context.Background(), collect.System{}, "none"); f.Present || errs != nil {
		t.Errorf("none なら省略: %+v %v", f, errs)
	}
	sys := collect.System{Root: t.TempDir(), Run: func(context.Context, string, ...string) (collect.Output, error) {
		return collect.Output{}, errors.New("見つからない")
	}}
	f, errs := collectAutoUpdates(context.Background(), sys, "apt")
	if !f.Present || f.Value != nil || len(errs) != 1 || errs[0].Source != "auto_updates" {
		t.Errorf("取得失敗なら null と errors: %+v %+v", f, errs)
	}
}

// listeners の値と取得失敗が、fixture と同じ形で出ること。省略は、古いエージェントだけ。
func TestListenersMatchFixtures(t *testing.T) {
	sys := collect.System{Root: t.TempDir()}
	socket := collect.Socket{Proto: "tcp", Addr: netip.MustParseAddr("0.0.0.0"), Port: 22}
	shapeOf := func(m map[string]any) string {
		v, ok := m["listeners"]
		return fmt.Sprintf("%v %s", ok, shape(v))
	}
	run := func(ss []collect.Socket, err error) (payload.Payload, []payload.CollectError) {
		sys.Sockets = func() ([]collect.Socket, error) { return ss, err }
		f, errs := collectListeners(sys, nil)
		r := sampleResult()
		r.Errors = errs
		return build(r, sections{listeners: f}, testNow), errs
	}

	p, errs := run([]collect.Socket{socket}, nil)
	if errs != nil {
		t.Fatal(errs)
	}
	// fixture の先頭は unit と container があるので、そろえて比べる。
	unit, container := "a.service", "b"
	p.Listeners.Value.Items[0].Unit, p.Listeners.Value.Items[0].Container = &unit, &container
	if g, w := shapeOf(marshalValid(t, p)), shapeOf(readFixture(t, "full.json")); g != w {
		t.Errorf("形が違う\n got: %s\nwant: %s", g, w)
	}

	p, errs = run([]collect.Socket{socket}, collect.Partial(errors.New("udp を読めない")))
	if l := p.Listeners.Value; l == nil || len(l.Items) != 1 || len(errs) != 1 || errs[0].Source != "listeners" {
		t.Errorf("一部の失敗なら、値と理由を送る: %+v %+v", l, errs)
	}

	p, errs = run(nil, errors.New("tcp を読めない"))
	if g, w := shapeOf(marshalValid(t, p)), shapeOf(readFixture(t, "failures.json")); g != w {
		t.Errorf("取得失敗の形が違う\n got: %s\nwant: %s", g, w)
	}
	if len(errs) != 1 || errs[0].Source != "listeners" || !strings.Contains(errs[0].Message, "tcp を読めない") {
		t.Errorf("errors = %+v", errs)
	}
}

// ZFS のあるサーバーの payload が、Worker のテストも読む zfs.json と同じ形で出ること。無ければ省略する。
func TestZFSPoolsMatchFixtures(t *testing.T) {
	sys := collect.System{Root: t.TempDir(), HasCommand: func(string) bool { return true }}
	sys.Proc = filepath.Join(sys.Root, "proc")
	shapeOf := func(m map[string]any) string {
		v, ok := m["zfs_pools"]
		return fmt.Sprintf("%v %s", ok, shape(v))
	}
	gathered := func() (map[string]any, []payload.CollectError) {
		f, errs := collectZFSPools(sys)
		return marshalValid(t, build(sampleResult(), sections{zfsPools: f}, testNow)), errs
	}

	got, errs := gathered()
	if g, w := shapeOf(got), shapeOf(readFixture(t, "full.json")); g != w || errs != nil {
		t.Errorf("ZFS が無ければ省略: %s、want %s(%+v)", g, w, errs)
	}

	pool := filepath.Join(sys.Proc, "spl/kstat/zfs/tank")
	if err := os.MkdirAll(pool, 0o755); err != nil {
		t.Fatal(err)
	}
	got, errs = gathered()
	if v, ok := got["zfs_pools"]; !ok || v != nil || len(errs) != 1 || errs[0].Source != "zfs_pools" {
		t.Errorf("読めなければ null と理由: %v %+v", v, errs)
	}

	if err := os.WriteFile(filepath.Join(pool, "state"), []byte("ONLINE\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	got, errs = gathered()
	if g, w := shapeOf(got), shapeOf(readFixture(t, "zfs.json")); g != w || errs != nil {
		t.Errorf("形が違う\n got: %s\nwant: %s(%+v)", g, w, errs)
	}

	if err := os.MkdirAll(filepath.Join(filepath.Dir(pool), "gone"), 0o755); err != nil {
		t.Fatal(err)
	}
	f, errs := collectZFSPools(sys)
	if f.Value == nil || len(f.Value.Items) != 1 || len(errs) != 1 {
		t.Errorf("一部の失敗なら、値と理由を送る: %+v %+v", f, errs)
	}
}
