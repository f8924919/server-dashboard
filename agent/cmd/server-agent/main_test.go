package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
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
	no := false
	return collect.Result{
		Host: payload.Host{Hostname: "h", OS: "os", Kernel: "k", Arch: "amd64", UptimeSec: 1, RebootRequired: &no},
		Resources: payload.Resources{
			CPUPercent: 1, Load: [3]float64{0.1, 0.2, 0.3}, MemTotalBytes: 2, MemUsedBytes: 1,
			Disks: []payload.Disk{{Mount: "/", TotalBytes: 10, UsedBytes: 5}},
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
func fakeDocker(c *payload.Containers, err error) func(context.Context, string) (*payload.Containers, error) {
	return func(context.Context, string) (*payload.Containers, error) { return c, err }
}

func sampleContainers() *payload.Containers {
	proj, svc := "app", "web"
	started := "2026-12-16T21:04:11.123456789Z"
	health := "unhealthy"
	return &payload.Containers{Runtime: "docker", Supported: true, Items: []payload.Container{
		{Name: "app-web-1", ComposeProject: &proj, ComposeService: &svc, Image: "ghcr.io/example/app:1.4", ImageID: "sha256:aa", RepoDigests: []string{"ghcr.io/example/app@sha256:bb"}, State: "running", StartedAt: &started, Health: &health, RestartCount: 3},
		{Name: "solo", Image: "busybox", ImageID: "sha256:cc", RepoDigests: []string{}, State: "created"},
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
			ct, errs := collectContainers(context.Background(), config.Config{ContainerRuntime: c.runtime}, fakeDocker(nil, errors.New("呼ばれない")))
			if errs != nil {
				t.Fatal(errs)
			}
			got := marshalValid(t, build(sampleResult(), payload.PackagesField{}, ct, payload.SystemdField{}, testNow))
			if g, w := shape(got), shape(readFixture(t, c.fixture)); g != w {
				t.Errorf("形が違う\n got: %s\nwant: %s", g, w)
			}
		})
	}
	t.Run("両方を省略", func(t *testing.T) {
		got := marshalValid(t, build(sampleResult(), payload.PackagesField{}, payload.ContainersField{}, payload.SystemdField{}, testNow))
		if g, w := shape(got), shape(readFixture(t, "host-only.json")); g != w {
			t.Errorf("形が違う\n got: %s\nwant: %s", g, w)
		}
	})
}

// docker の一覧と取得失敗が、fixture の containers と同じ形で出ること。
func TestContainersMatchFixtures(t *testing.T) {
	cases := []struct {
		name    string
		docker  func(context.Context, string) (*payload.Containers, error)
		fixture string
	}{
		{"一覧", fakeDocker(sampleContainers(), nil), "full.json"},
		{"取得失敗", fakeDocker(nil, errors.New("permission denied")), "failures.json"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			ct, errs := collectContainers(context.Background(), config.Config{ContainerRuntime: "docker"}, c.docker)
			r := sampleResult()
			r.Errors = errs
			g := marshalValid(t, build(r, payload.PackagesField{}, ct, payload.SystemdField{}, testNow))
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
	rec := func(_ context.Context, socket string) (*payload.Containers, error) {
		got = socket
		return sampleContainers(), nil
	}
	if _, _ = collectContainers(context.Background(), config.Config{ContainerRuntime: "docker"}, rec); got != collect.DefaultDockerSocket {
		t.Errorf("既定の socket = %q", got)
	}
	if _, _ = collectContainers(context.Background(), config.Config{ContainerRuntime: "docker", DockerSocket: "/run/x.sock"}, rec); got != "/run/x.sock" {
		t.Errorf("設定の socket = %q", got)
	}
}

func TestCollectContainersFailureSendsNullWithReason(t *testing.T) {
	f, errs := collectContainers(context.Background(), config.Config{ContainerRuntime: "docker"}, fakeDocker(nil, errors.New("dial unix: permission denied")))
	if !f.Present || f.Value != nil {
		t.Errorf("取得失敗なら null: %+v", f)
	}
	if len(errs) != 1 || errs[0].Source != "docker" || !strings.Contains(errs[0].Message, "permission denied") {
		t.Errorf("errors = %+v", errs)
	}
}

// fixture 自体が、エージェントの制限(Worker と同じ値)に収まっていること。
func TestFixturesPassAgentValidation(t *testing.T) {
	for _, name := range []string{"host-only.json", "podman-unsupported.json", "runtime-none.json", "failures.json", "full.json", "containers-edge.json"} {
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
	p := build(sampleResult(), payload.PackagesField{}, payload.ContainersField{}, payload.SystemdField{}, time.Date(2026, 12, 17, 12, 0, 0, 0, jst))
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
			p := build(sampleResult(), c.field, payload.ContainersField{}, payload.SystemdField{}, testNow)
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
			g := marshalValid(t, build(sampleResult(), payload.PackagesField{}, payload.ContainersField{}, c.field, testNow))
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
