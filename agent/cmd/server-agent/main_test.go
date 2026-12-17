package main

import (
	"context"
	"encoding/json"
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

// エージェントが作る JSON が、Worker と共有する fixture と同じ形であること。
func TestPayloadMatchesFixtures(t *testing.T) {
	cases := []struct{ runtime, fixture string }{
		{"docker", "host-only.json"}, // docker の一覧は手順 5。それまでは containers を省略する
		{"podman", "podman-unsupported.json"},
		{"none", "runtime-none.json"},
	}
	for _, c := range cases {
		t.Run(c.runtime, func(t *testing.T) {
			p := build(config.Config{ContainerRuntime: c.runtime}, sampleResult(), payload.PackagesField{}, time.Date(2026, 12, 17, 3, 0, 0, 0, time.UTC))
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
			if g, w := shape(decode(t, got)), shape(decode(t, want)); g != w {
				t.Errorf("形が違う\n got: %s\nwant: %s", g, w)
			}
		})
	}
}

// fixture 自体が、エージェントの制限(Worker と同じ値)に収まっていること。
func TestFixturesPassAgentValidation(t *testing.T) {
	for _, name := range []string{"host-only.json", "podman-unsupported.json", "runtime-none.json", "failures.json", "full.json"} {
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
	p := build(config.Config{ContainerRuntime: "none"}, sampleResult(), payload.PackagesField{}, time.Date(2026, 12, 17, 12, 0, 0, 0, jst))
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
			p := build(config.Config{ContainerRuntime: "docker"}, sampleResult(), c.field, time.Date(2026, 12, 17, 3, 0, 0, 0, time.UTC))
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
