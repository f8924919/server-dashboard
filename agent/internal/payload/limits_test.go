package payload

import (
	"math"
	"strings"
	"testing"
	"unicode/utf8"
)

func valid() Payload {
	no := false
	return Payload{
		SchemaVersion: SchemaVersion,
		AgentVersion:  "0.1.0",
		CollectedAt:   "2026-12-17T03:00:00Z",
		Host:          Host{Hostname: "h", OS: "os", Kernel: "k", Arch: "amd64", UptimeSec: 1, RebootRequired: &no},
		Resources: Resources{
			CPUPercent: 10, Load: [3]float64{0.1, 0.2, 0.3}, MemTotalBytes: 2, MemUsedBytes: 1,
			Disks: []Disk{{Mount: "/", TotalBytes: 10, UsedBytes: 5}},
		},
	}
}

func TestValidateAcceptsValid(t *testing.T) {
	p := valid()
	if err := Validate(&p); err != nil {
		t.Fatal(err)
	}
}

func TestValidateRejects(t *testing.T) {
	cases := map[string]func(p *Payload){
		"schema_version":     func(p *Payload) { p.SchemaVersion = 2 },
		"collected_at":       func(p *Payload) { p.CollectedAt = "2026/12/17" },
		"hostname が長い":       func(p *Payload) { p.Host.Hostname = strings.Repeat("h", MaxHostname+1) },
		"cpu が NaN":          func(p *Payload) { p.Resources.CPUPercent = math.NaN() },
		"cpu が 100 超":        func(p *Payload) { p.Resources.CPUPercent = 100.5 },
		"load が負":            func(p *Payload) { p.Resources.Load[1] = -1 },
		"バイトが大きすぎる":          func(p *Payload) { p.Resources.MemTotalBytes = MaxSafeInteger + 1 },
		"disks が多すぎる":        func(p *Payload) { p.Resources.Disks = make([]Disk, MaxDisks+1) },
		"disks が nil":        func(p *Payload) { p.Resources.Disks = nil },
		"errors が多すぎる":       func(p *Payload) { p.Errors = make([]CollectError, MaxErrors+1) },
		"podman で supported": func(p *Payload) { p.Containers = &Containers{Runtime: "podman", Supported: true, Items: []any{}} },
		"未知の runtime":        func(p *Payload) { p.Containers = &Containers{Runtime: "lxc", Items: []any{}} },
		"items が nil":        func(p *Payload) { p.Containers = &Containers{Runtime: "none", Items: nil} },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			p := valid()
			mutate(&p)
			if err := Validate(&p); err == nil {
				t.Fatal("拒否されなかった")
			}
		})
	}
}

func TestSanitizeBringsWithinLimits(t *testing.T) {
	p := valid()
	p.Host.Hostname = strings.Repeat("ほ", 200) // 600 バイト
	p.Host.UptimeSec = MaxSafeInteger + 10
	p.Resources.CPUPercent = math.NaN()
	p.Resources.Load = [3]float64{math.Inf(1), -1, 0.5}
	p.Resources.MemUsedBytes = math.MaxUint64
	p.Resources.Disks = make([]Disk, 100)
	for i := range p.Resources.Disks {
		p.Resources.Disks[i] = Disk{Mount: "/" + strings.Repeat("m", 2000), TotalBytes: 1, UsedBytes: 1}
	}
	for range 30 {
		p.Errors = append(p.Errors, CollectError{Source: strings.Repeat("s", 40), Message: strings.Repeat("x", 600)})
	}

	Sanitize(&p)

	if err := Validate(&p); err != nil {
		t.Fatalf("Sanitize の後も制限の外: %v", err)
	}
	if !utf8.ValidString(p.Host.Hostname) || len(p.Host.Hostname) > MaxHostname {
		t.Errorf("hostname を文字の途中で切った、または長いまま: %d バイト", len(p.Host.Hostname))
	}
	if len(p.Resources.Disks) != MaxDisks {
		t.Errorf("disks = %d", len(p.Resources.Disks))
	}
	if p.Resources.CPUPercent != 0 || p.Resources.Load != [3]float64{0, 0, 0.5} {
		t.Errorf("cpu = %v, load = %v", p.Resources.CPUPercent, p.Resources.Load)
	}
	if len(p.Errors) != MaxErrors {
		t.Errorf("errors = %d", len(p.Errors))
	}
	last := p.Errors[len(p.Errors)-1]
	if last.Source != "limits" || !strings.Contains(last.Message, "切り詰めた") {
		t.Errorf("切り詰めたことを最後に書く: %+v", last)
	}
}

func TestSanitizeKeepsValidUnchanged(t *testing.T) {
	p := valid()
	Sanitize(&p)
	if len(p.Errors) != 0 {
		t.Errorf("制限の中の payload に errors を足した: %+v", p.Errors)
	}
}
