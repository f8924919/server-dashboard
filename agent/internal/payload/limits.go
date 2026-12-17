package payload

import (
	"errors"
	"fmt"
	"math"
	"time"
	"unicode/utf8"
)

// 制限。docs/spec/ingest-api.md の「検証(Worker)」、web/src/worker/ingest/schema.ts の LIMITS と同じ値。
const (
	MaxDisks  = 64
	MaxErrors = 20

	MaxAgentVersion = 64
	MaxHostname     = 253
	MaxOS           = 256
	MaxKernel       = 256
	MaxArch         = 32
	MaxMount        = 1024
	MaxErrorSource  = 32
	MaxErrorMessage = 512

	// MaxSafeInteger は、JavaScript で正確に表せる最大の整数(2^53 − 1)。
	MaxSafeInteger = 1<<53 - 1
)

// truncate は、s を max バイト以内に、文字の途中で切らないように切る。
// UTF-8 のバイト数は JavaScript の文字列の長さ(UTF-16 の単位)以上なので、Worker の制限にも収まる。
func truncate(s string, max int) (string, bool) {
	if len(s) <= max {
		return s, false
	}
	cut := max
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut], true
}

func clampFloat(v, lo, hi float64) (float64, bool) {
	switch {
	case math.IsNaN(v) || math.IsInf(v, 0):
		return lo, true
	case v < lo:
		return lo, true
	case v > hi:
		return hi, true
	}
	return v, false
}

func clampUint(v uint64) uint64 {
	if v > MaxSafeInteger {
		return MaxSafeInteger
	}
	return v
}

// Sanitize は、送る前に payload を Worker の制限に収める。収めるために変えた項目は Errors に書く。
// 1 つの項目のために本文全体が拒否され、サーバーが Stale に見え続けることを避けるため。
func Sanitize(p *Payload) {
	var notes []CollectError
	note := func(source, format string, args ...any) {
		notes = append(notes, CollectError{Source: source, Message: fmt.Sprintf(format, args...)})
	}

	str := func(field string, s *string, max int) {
		if v, cut := truncate(*s, max); cut {
			*s = v
			note("limits", "%s を %d バイトに切り詰めた", field, max)
		}
	}
	str("agent_version", &p.AgentVersion, MaxAgentVersion)
	str("host.hostname", &p.Host.Hostname, MaxHostname)
	str("host.os", &p.Host.OS, MaxOS)
	str("host.kernel", &p.Host.Kernel, MaxKernel)
	str("host.arch", &p.Host.Arch, MaxArch)

	p.Host.UptimeSec = clampUint(p.Host.UptimeSec)

	if v, changed := clampFloat(p.Resources.CPUPercent, 0, 100); changed {
		note("cpu", "cpu_percent が範囲の外(%v)だったので %v にした", p.Resources.CPUPercent, v)
		p.Resources.CPUPercent = v
	}
	for i, l := range p.Resources.Load {
		if v, changed := clampFloat(l, 0, math.MaxFloat64); changed {
			note("load", "load[%d] が範囲の外だったので %v にした", i, v)
			p.Resources.Load[i] = v
		}
	}
	p.Resources.MemTotalBytes = clampUint(p.Resources.MemTotalBytes)
	p.Resources.MemUsedBytes = clampUint(p.Resources.MemUsedBytes)

	if p.Resources.Disks == nil {
		p.Resources.Disks = []Disk{}
	}
	if n := len(p.Resources.Disks); n > MaxDisks {
		p.Resources.Disks = p.Resources.Disks[:MaxDisks]
		note("disks", "マウントが %d 個あったので、先頭の %d 個だけを送る", n, MaxDisks)
	}
	for i := range p.Resources.Disks {
		d := &p.Resources.Disks[i]
		str(fmt.Sprintf("disks[%d].mount", i), &d.Mount, MaxMount)
		d.TotalBytes = clampUint(d.TotalBytes)
		d.UsedBytes = clampUint(d.UsedBytes)
	}

	all := append(p.Errors, notes...)
	if len(all) > MaxErrors {
		all = append(all[:MaxErrors-1], CollectError{Source: "limits", Message: fmt.Sprintf("errors が %d 件あったので切り詰めた", len(all))})
	}
	for i := range all {
		all[i].Source, _ = truncate(all[i].Source, MaxErrorSource)
		all[i].Message, _ = truncate(all[i].Message, MaxErrorMessage)
	}
	p.Errors = all
}

// Validate は、payload が Worker の制限に収まっているかを確かめる。テストと、送る前の最後の確認に使う。
func Validate(p *Payload) error {
	var errs []error
	bad := func(format string, args ...any) { errs = append(errs, fmt.Errorf(format, args...)) }
	strMax := func(field, s string, max int) {
		if len(s) > max {
			bad("%s が %d バイトを超える", field, max)
		}
	}

	if p.SchemaVersion != SchemaVersion {
		bad("schema_version が %d でない", SchemaVersion)
	}
	if _, err := time.Parse(time.RFC3339, p.CollectedAt); err != nil {
		bad("collected_at が RFC 3339 でない: %v", err)
	}
	strMax("agent_version", p.AgentVersion, MaxAgentVersion)
	strMax("host.hostname", p.Host.Hostname, MaxHostname)
	strMax("host.os", p.Host.OS, MaxOS)
	strMax("host.kernel", p.Host.Kernel, MaxKernel)
	strMax("host.arch", p.Host.Arch, MaxArch)
	if p.Host.UptimeSec > MaxSafeInteger {
		bad("uptime_sec が大きすぎる")
	}
	if c := p.Resources.CPUPercent; math.IsNaN(c) || c < 0 || c > 100 {
		bad("cpu_percent が 0〜100 でない")
	}
	for i, l := range p.Resources.Load {
		if math.IsNaN(l) || math.IsInf(l, 0) || l < 0 {
			bad("load[%d] が 0 以上の有限の数でない", i)
		}
	}
	if p.Resources.MemTotalBytes > MaxSafeInteger || p.Resources.MemUsedBytes > MaxSafeInteger {
		bad("メモリのバイトが大きすぎる")
	}
	if p.Resources.Disks == nil {
		bad("disks が null")
	}
	if len(p.Resources.Disks) > MaxDisks {
		bad("disks が %d 個を超える", MaxDisks)
	}
	for i, d := range p.Resources.Disks {
		strMax(fmt.Sprintf("disks[%d].mount", i), d.Mount, MaxMount)
		if d.TotalBytes > MaxSafeInteger || d.UsedBytes > MaxSafeInteger {
			bad("disks[%d] のバイトが大きすぎる", i)
		}
	}
	if len(p.Errors) > MaxErrors {
		bad("errors が %d 件を超える", MaxErrors)
	}
	for i, e := range p.Errors {
		strMax(fmt.Sprintf("errors[%d].source", i), e.Source, MaxErrorSource)
		strMax(fmt.Sprintf("errors[%d].message", i), e.Message, MaxErrorMessage)
	}
	if c := p.Containers; c != nil {
		switch c.Runtime {
		case "podman", "none":
			if c.Supported || len(c.Items) != 0 {
				bad("containers: %s では supported は false、items は空", c.Runtime)
			}
		case "docker":
			if !c.Supported {
				bad("containers: docker では supported は true")
			}
		default:
			bad("containers.runtime が未知: %q", c.Runtime)
		}
		if c.Items == nil {
			bad("containers.items が null")
		}
	}
	return errors.Join(errs...)
}
