package payload

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"sort"
	"time"
	"unicode/utf8"
)

// 制限。docs/spec/ingest-api.md の「検証(Worker)」、web/src/worker/ingest/schema.ts の LIMITS と同じ値。
const (
	MaxDisks      = 64
	MaxErrors     = 20
	MaxUpgradable = 2000
	// MaxContainerItems と MaxRepoDigests は、containers.items と、その repo_digests の上限。
	MaxContainerItems = 500
	MaxRepoDigests    = 16
	// MaxFailedUnits は systemd.failed の上限。MaxUnit と MaxUnitDescription はその文字列の上限。
	MaxFailedUnits     = 100
	MaxUnit            = 256
	MaxUnitLoad        = 32
	MaxUnitDescription = 256
	// 直近のログイン(logins)の上限。
	MaxLogins    = 5
	MaxLoginUser = 64
	MaxLoginTTY  = 64
	MaxLoginFrom = 256
	// ネットワーク(network)の上限。
	MaxInterfaces     = 16
	MaxAddresses      = 16
	MaxInterfaceName  = 32
	MaxInterfaceState = 32
	MaxAddress        = 64
	// 待ち受けているポート(listeners)の上限。アドレスの数と長さは、network と同じ MaxAddresses と MaxAddress。
	MaxListeners = 200
	// ZFS のプール(zfs_pools)の上限。
	MaxZFSPools     = 32
	MaxZFSPoolName  = 256
	MaxZFSPoolState = 32
	// MaxTimestamp は、時刻の文字列の上限。
	MaxTimestamp = 64

	// MaxBodyBytes は、Worker が受け付ける本文の上限(256 KiB)。
	MaxBodyBytes = 256 * 1024
	// targetBodyBytes は、Sanitize が目指す大きさ。errors の追記などの分の余裕を見る。
	targetBodyBytes = 240 * 1024
	// MaxString は、ほかに決めの無い文字列の上限。
	MaxString = 512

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

func clampPtr(v *uint64) {
	if v != nil {
		*v = clampUint(*v)
	}
}

// counters は、累計の項目すべて。
func (f *Interface) counters() []*uint64 {
	return []*uint64{&f.RxBytes, &f.TxBytes, &f.RxErrors, &f.TxErrors, &f.RxDropped, &f.TxDropped}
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
		clampPtr(d.InodesTotal)
		clampPtr(d.InodesUsed)
	}
	clampPtr(p.Resources.SwapTotalBytes)
	clampPtr(p.Resources.SwapUsedBytes)

	if lg := p.Logins.Value; p.Logins.Present && lg != nil {
		if lg.Items == nil {
			lg.Items = []Login{}
		}
		if n := len(lg.Items); n > MaxLogins {
			lg.Items = lg.Items[:MaxLogins]
			note("logins", "ログインが %d 件あったので、先頭の %d 件だけを送る", n, MaxLogins)
		}
		for i := range lg.Items {
			l := &lg.Items[i]
			str(fmt.Sprintf("logins[%d].user", i), &l.User, MaxLoginUser)
			str(fmt.Sprintf("logins[%d].tty", i), &l.TTY, MaxLoginTTY)
			if l.From != nil {
				str(fmt.Sprintf("logins[%d].from", i), l.From, MaxLoginFrom)
			}
		}
	}

	if nw := p.Network.Value; p.Network.Present && nw != nil {
		if nw.Interfaces == nil {
			nw.Interfaces = []Interface{}
		}
		if n := len(nw.Interfaces); n > MaxInterfaces {
			nw.Interfaces = nw.Interfaces[:MaxInterfaces]
			note("network", "インターフェースが %d 個あったので、既定の経路のものを先に %d 個だけを送る", n, MaxInterfaces)
		}
		for i := range nw.Interfaces {
			f := &nw.Interfaces[i]
			str(fmt.Sprintf("interfaces[%d].name", i), &f.Name, MaxInterfaceName)
			str(fmt.Sprintf("interfaces[%d].state", i), &f.State, MaxInterfaceState)
			if f.Addresses == nil {
				f.Addresses = []string{}
			}
			if n := len(f.Addresses); n > MaxAddresses {
				f.Addresses = f.Addresses[:MaxAddresses]
				note("network", "%s の IP アドレスが %d 個あったので、先頭の %d 個だけを送る", f.Name, n, MaxAddresses)
			}
			for j := range f.Addresses {
				str(fmt.Sprintf("interfaces[%d].addresses[%d]", i, j), &f.Addresses[j], MaxAddress)
			}
			for _, c := range f.counters() {
				*c = clampUint(*c)
			}
		}
	}

	pk := p.Packages.Value
	if !p.Packages.Present {
		pk = nil
	}
	if pk != nil {
		if pk.Upgradable == nil {
			pk.Upgradable = []PackageUpdate{}
		}
		sortSecurityFirst(pk.Upgradable)
		if n := len(pk.Upgradable); n > MaxUpgradable {
			pk.Upgradable = pk.Upgradable[:MaxUpgradable]
			note("packages", "更新できるパッケージが %d 件あったので、セキュリティを先に %d 件だけを送る", n, MaxUpgradable)
		}
		for i := range pk.Upgradable {
			u := &pk.Upgradable[i]
			str(fmt.Sprintf("upgradable[%d].name", i), &u.Name, MaxString)
			str(fmt.Sprintf("upgradable[%d].current", i), &u.Current, MaxString)
			str(fmt.Sprintf("upgradable[%d].candidate", i), &u.Candidate, MaxString)
		}
	}

	ct := p.Containers.Value
	if !p.Containers.Present {
		ct = nil
	}
	if ct != nil {
		if ct.Items == nil {
			ct.Items = []Container{}
		}
		sortRunningFirst(ct.Items)
		if n := len(ct.Items); n > MaxContainerItems {
			ct.Items = ct.Items[:MaxContainerItems]
			note("containers", "コンテナが %d 個あったので、稼働中を先に %d 個だけを送る", n, MaxContainerItems)
		}
		optStr := func(field string, s *string) {
			if s != nil {
				str(field, s, MaxString)
			}
		}
		for i := range ct.Items {
			c := &ct.Items[i]
			str(fmt.Sprintf("containers[%d].name", i), &c.Name, MaxString)
			optStr(fmt.Sprintf("containers[%d].compose_project", i), c.ComposeProject)
			optStr(fmt.Sprintf("containers[%d].compose_service", i), c.ComposeService)
			str(fmt.Sprintf("containers[%d].image", i), &c.Image, MaxString)
			str(fmt.Sprintf("containers[%d].image_id", i), &c.ImageID, MaxString)
			str(fmt.Sprintf("containers[%d].state", i), &c.State, MaxString)
			if c.StartedAt != nil && (len(*c.StartedAt) > MaxTimestamp || !isTimestamp(*c.StartedAt)) {
				note("limits", "containers[%d].started_at が時刻でないので null にした", i)
				c.StartedAt = nil
			}
			if c.Health != nil && !validHealth(*c.Health) {
				note("limits", "containers[%d].health が知らない値なので null にした", i)
				c.Health = nil
			}
			if c.RestartCount != nil {
				v := clampUint(*c.RestartCount)
				c.RestartCount = &v
			}
			if c.RepoDigests == nil {
				c.RepoDigests = []string{}
			}
			if n := len(c.RepoDigests); n > MaxRepoDigests {
				c.RepoDigests = c.RepoDigests[:MaxRepoDigests]
				note("limits", "containers[%d].repo_digests が %d 個あったので、先頭の %d 個だけを送る", i, n, MaxRepoDigests)
			}
			for j := range c.RepoDigests {
				str(fmt.Sprintf("containers[%d].repo_digests[%d]", i, j), &c.RepoDigests[j], MaxString)
			}
		}
	}

	sd := p.Systemd.Value
	if !p.Systemd.Present {
		sd = nil
	}
	if sd != nil {
		if sd.Failed == nil {
			sd.Failed = []FailedUnit{}
		}
		if n := len(sd.Failed); n > MaxFailedUnits {
			sd.Failed = sd.Failed[:MaxFailedUnits]
			note("systemd", "失敗した unit が %d 個あったので、先頭の %d 個だけを送る", n, MaxFailedUnits)
		}
		for i := range sd.Failed {
			u := &sd.Failed[i]
			str(fmt.Sprintf("systemd.failed[%d].unit", i), &u.Unit, MaxUnit)
			str(fmt.Sprintf("systemd.failed[%d].load", i), &u.Load, MaxUnitLoad)
			str(fmt.Sprintf("systemd.failed[%d].description", i), &u.Description, MaxUnitDescription)
		}
	}

	ls := p.Listeners.Value
	if !p.Listeners.Present {
		ls = nil
	}
	if ls != nil {
		// 並びとアドレスの順は、集める側が決めている(外から届きうるものが先)。
		ls.Items = validListeners(ls.Items, note)
		if n := len(ls.Items); n > MaxListeners {
			ls.Items = ls.Items[:MaxListeners]
			note("listeners", "待ち受けているポートが %d 件あったので、ほかの機器から届きうるものを先に %d 件だけを送る", n, MaxListeners)
		}
		for i := range ls.Items {
			l := &ls.Items[i]
			if n := len(l.Addresses); n > MaxAddresses {
				l.Addresses = l.Addresses[:MaxAddresses]
				note("listeners", "%d/%s のアドレスが %d 個あったので、先頭の %d 個だけを送る", l.Port, l.Protocol, n, MaxAddresses)
			}
			if l.Unit != nil {
				str(fmt.Sprintf("listeners[%d].unit", i), l.Unit, MaxUnit)
			}
			if l.Container != nil {
				str(fmt.Sprintf("listeners[%d].container", i), l.Container, MaxString)
			}
		}
	}

	if zp := p.ZFSPools.Value; p.ZFSPools.Present && zp != nil {
		if zp.Items == nil {
			zp.Items = []ZFSPool{}
		}
		if n := len(zp.Items); n > MaxZFSPools {
			// 正常なものから減らす。
			sort.SliceStable(zp.Items, func(i, j int) bool { return zp.Items[i].State != "ONLINE" && zp.Items[j].State == "ONLINE" })
			zp.Items = zp.Items[:MaxZFSPools]
			note("zfs_pools", "ZFS のプールが %d 個あったので、異常なものを先に %d 個だけを送る", n, MaxZFSPools)
		}
		for i := range zp.Items {
			str(fmt.Sprintf("zfs_pools[%d].name", i), &zp.Items[i].Name, MaxZFSPoolName)
			str(fmt.Sprintf("zfs_pools[%d].state", i), &zp.Items[i].State, MaxZFSPoolState)
		}
	}

	// 本文全体が上限を超えるなら、一覧を減らす。packages と containers の有無とは無関係に、
	// セキュリティの更新と稼働中のコンテナを最後まで残す順で減らす(docs/spec/ingest-api.md)。
	if size := bodySize(p); size > targetBodyBytes {
		fitBody(p, pk, ct, ls, sd, size, note)
	}

	all := capErrors(append(p.Errors, notes...))
	for i := range all {
		all[i].Source, _ = truncate(all[i].Source, MaxErrorSource)
		all[i].Message, _ = truncate(all[i].Message, MaxErrorMessage)
	}
	p.Errors = all
}

// capErrors は、errors を上限の件数に収める。source ごとに最初の 1 件を先に残し、残りを前から埋める。
// 読めないマウントが多いときなどに、ほかの項目が null の理由まで消えないように。
func capErrors(all []CollectError) []CollectError {
	if len(all) <= MaxErrors {
		return all
	}
	keep := make([]bool, len(all))
	left := MaxErrors - 1 // 最後の 1 件は、切り詰めたことの記録
	seen := map[string]bool{}
	for i, e := range all {
		if left > 0 && !seen[e.Source] {
			seen[e.Source], keep[i] = true, true
			left--
		}
	}
	out := make([]CollectError, 0, MaxErrors)
	for i, e := range all {
		if !keep[i] && left > 0 {
			keep[i] = true
			left--
		}
		if keep[i] {
			out = append(out, e)
		}
	}
	return append(out, CollectError{Source: "limits", Message: fmt.Sprintf("errors が %d 件あったので切り詰めた", len(all))})
}

// validListeners は、Worker が受け付けない項目を捨てる。1 件のために本文全体が拒否されないようにするため。
func validListeners(items []Listener, note func(source, format string, args ...any)) []Listener {
	out := make([]Listener, 0, len(items))
	for _, l := range items {
		if listenerError(l) == nil {
			out = append(out, l)
		}
	}
	if n := len(items) - len(out); n > 0 {
		note("listeners", "形の違う項目を %d 件捨てた", n)
	}
	return out
}

func listenerError(l Listener) error {
	if l.Protocol != "tcp" && l.Protocol != "udp" {
		return fmt.Errorf("protocol が未知: %q", l.Protocol)
	}
	if l.Port == 0 {
		return errors.New("port が 0")
	}
	if len(l.Addresses) == 0 {
		return errors.New("addresses が空")
	}
	for _, a := range l.Addresses {
		if len(a) > MaxAddress {
			return fmt.Errorf("アドレスが %d バイトを超える", MaxAddress)
		}
	}
	return nil
}

func securityRank(s *bool) int {
	switch {
	case s != nil && *s:
		return 0
	case s == nil:
		return 1
	}
	return 2
}

// sortSecurityFirst は、セキュリティ(true、不明、false)の順に並べる。同じ区分の中の順は変えない。
func sortSecurityFirst(us []PackageUpdate) {
	sort.SliceStable(us, func(i, j int) bool { return securityRank(us[i].Security) < securityRank(us[j].Security) })
}

func bodySize(p *Payload) int {
	b, err := json.Marshal(p)
	if err != nil {
		return math.MaxInt
	}
	return len(b)
}

// timestampRe は、Worker(zod の iso.datetime)が受け付ける形の一部。Go の time.Parse は
// 小数の区切りのカンマなども受け付けるので、形はこちらで絞る。
var timestampRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$`)

// isTimestamp は、Worker が受け付ける、時差の付いた RFC 3339 の時刻かを見る。
func isTimestamp(s string) bool {
	if !timestampRe.MatchString(s) {
		return false
	}
	_, err := time.Parse(time.RFC3339Nano, s)
	return err == nil
}

// sortRunningFirst は、稼働中のコンテナを先に並べる。同じ区分の中の順は変えない。
// 画面の並びは Worker が決めるので、ここでの順は、減らすときの優先順だけに使う。
func sortRunningFirst(cs []Container) {
	sort.SliceStable(cs, func(i, j int) bool { return cs[i].State == "running" && cs[j].State != "running" })
}

// fitBody は、本文が targetBodyBytes に収まるまで、次の順で一覧の後ろを減らす。
//  1. upgradable のセキュリティでないもの
//  2. 停止中のコンテナ
//  3. upgradable のセキュリティが不明のもの
//  4. 稼働中のコンテナ
//  5. upgradable のセキュリティのもの
//  6. 待ち受けているポート
//  7. systemd の失敗した unit
//
// 各段では、収まる最大の件数を二分探索で探す。収まらなければその区分を空にして次の段へ進む。
func fitBody(p *Payload, pk *Packages, ct *Containers, ls *Listeners, sd *Systemd, size int, note func(source, format string, args ...any)) {
	var ups []PackageUpdate
	var secN, unkN int
	if pk != nil {
		ups = pk.Upgradable
		for _, u := range ups {
			switch securityRank(u.Security) {
			case 0:
				secN++
			case 1:
				unkN++
			}
		}
	}
	var cs []Container
	var runN int
	if ct != nil {
		cs = ct.Items
		for _, c := range cs {
			if c.State == "running" {
				runN++
			}
		}
	}
	setUps := func(n int) { pk.Upgradable = ups[:n] }
	setCs := func(n int) { ct.Items = cs[:n] }

	type stage struct {
		set    func(int)
		lo, hi int
	}
	var stages []stage
	if pk != nil {
		stages = append(stages, stage{setUps, secN + unkN, len(ups)})
	}
	if ct != nil {
		stages = append(stages, stage{setCs, runN, len(cs)})
	}
	if pk != nil {
		stages = append(stages, stage{setUps, secN, secN + unkN})
	}
	if ct != nil {
		stages = append(stages, stage{setCs, 0, runN})
	}
	if pk != nil {
		stages = append(stages, stage{setUps, 0, secN})
	}
	var lis []Listener
	if ls != nil {
		lis = ls.Items
		stages = append(stages, stage{func(n int) { ls.Items = lis[:n] }, 0, len(lis)})
	}
	var units []FailedUnit
	if sd != nil {
		units = sd.Failed
		stages = append(stages, stage{func(n int) { sd.Failed = units[:n] }, 0, len(units)})
	}
	for _, st := range stages {
		if bodySize(p) <= targetBodyBytes {
			break
		}
		lo, hi := st.lo, st.hi
		for lo < hi {
			mid := (lo + hi + 1) / 2
			st.set(mid)
			if bodySize(p) <= targetBodyBytes {
				lo = mid
			} else {
				hi = mid - 1
			}
		}
		st.set(lo)
	}
	if pk != nil && len(pk.Upgradable) < len(ups) {
		note("packages", "本文が %d バイトになるので、更新できるパッケージ %d 件のうち、セキュリティを先に %d 件だけを送る", size, len(ups), len(pk.Upgradable))
	}
	if ct != nil && len(ct.Items) < len(cs) {
		note("containers", "本文が %d バイトになるので、コンテナ %d 個のうち、稼働中を先に %d 個だけを送る", size, len(cs), len(ct.Items))
	}
	if ls != nil && len(ls.Items) < len(lis) {
		note("listeners", "本文が %d バイトになるので、待ち受けているポート %d 件のうち、先頭の %d 件だけを送る", size, len(lis), len(ls.Items))
	}
	if sd != nil && len(sd.Failed) < len(units) {
		note("systemd", "本文が %d バイトになるので、失敗した unit %d 個のうち、先頭の %d 個だけを送る", size, len(units), len(sd.Failed))
	}
}

func tooBig(v *uint64) bool { return v != nil && *v > MaxSafeInteger }

// validHealth は、Worker が受け付ける health の値かを見る。
func validHealth(s string) bool {
	switch s {
	case "starting", "healthy", "unhealthy":
		return true
	}
	return false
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
		if tooBig(d.InodesTotal) || tooBig(d.InodesUsed) {
			bad("disks[%d] の inode が大きすぎる", i)
		}
	}
	if tooBig(p.Resources.SwapTotalBytes) || tooBig(p.Resources.SwapUsedBytes) {
		bad("スワップのバイトが大きすぎる")
	}
	if au := p.Host.AutoUpdates.Value; p.Host.AutoUpdates.Present && au != nil {
		if au.Mode != "apply" && au.Mode != "download" && au.Mode != "off" {
			bad("auto_updates.mode が未知: %q", au.Mode)
		}
		if au.Scope != nil && *au.Scope != "security" && *au.Scope != "all" {
			bad("auto_updates.scope が未知: %q", *au.Scope)
		}
	}
	if lg := p.Logins.Value; p.Logins.Present && lg != nil {
		if lg.Items == nil {
			bad("logins.items が null")
		}
		if len(lg.Items) > MaxLogins {
			bad("logins.items が %d 件を超える", MaxLogins)
		}
		for i, l := range lg.Items {
			strMax(fmt.Sprintf("logins[%d].user", i), l.User, MaxLoginUser)
			strMax(fmt.Sprintf("logins[%d].tty", i), l.TTY, MaxLoginTTY)
			if l.From != nil {
				strMax(fmt.Sprintf("logins[%d].from", i), *l.From, MaxLoginFrom)
			}
			if len(l.At) > MaxTimestamp || !isTimestamp(l.At) {
				bad("logins[%d].at が時刻でない", i)
			}
		}
	}
	if nw := p.Network.Value; p.Network.Present && nw != nil {
		if nw.Interfaces == nil {
			bad("network.interfaces が null")
		}
		if len(nw.Interfaces) > MaxInterfaces {
			bad("network.interfaces が %d 個を超える", MaxInterfaces)
		}
		for i := range nw.Interfaces {
			f := &nw.Interfaces[i]
			strMax(fmt.Sprintf("interfaces[%d].name", i), f.Name, MaxInterfaceName)
			strMax(fmt.Sprintf("interfaces[%d].state", i), f.State, MaxInterfaceState)
			if f.Addresses == nil {
				bad("interfaces[%d].addresses が null", i)
			}
			if len(f.Addresses) > MaxAddresses {
				bad("interfaces[%d].addresses が %d 個を超える", i, MaxAddresses)
			}
			for j, a := range f.Addresses {
				strMax(fmt.Sprintf("interfaces[%d].addresses[%d]", i, j), a, MaxAddress)
			}
			for _, c := range f.counters() {
				if *c > MaxSafeInteger {
					bad("interfaces[%d] の累計が大きすぎる", i)
				}
			}
		}
	}
	if ls := p.Listeners.Value; p.Listeners.Present && ls != nil {
		if ls.Items == nil {
			bad("listeners.items が null")
		}
		if len(ls.Items) > MaxListeners {
			bad("listeners.items が %d 件を超える", MaxListeners)
		}
		for i, l := range ls.Items {
			if err := listenerError(l); err != nil {
				bad("listeners[%d]: %v", i, err)
			}
			if len(l.Addresses) > MaxAddresses {
				bad("listeners[%d].addresses が %d 個を超える", i, MaxAddresses)
			}
			if l.Unit != nil {
				strMax(fmt.Sprintf("listeners[%d].unit", i), *l.Unit, MaxUnit)
			}
			if l.Container != nil {
				strMax(fmt.Sprintf("listeners[%d].container", i), *l.Container, MaxString)
			}
		}
	}
	if len(p.Errors) > MaxErrors {
		bad("errors が %d 件を超える", MaxErrors)
	}
	for i, e := range p.Errors {
		strMax(fmt.Sprintf("errors[%d].source", i), e.Source, MaxErrorSource)
		strMax(fmt.Sprintf("errors[%d].message", i), e.Message, MaxErrorMessage)
	}
	if p.Packages.Present && p.Packages.Value != nil {
		pk := p.Packages.Value
		if pk.Manager != "apt" && pk.Manager != "dnf" {
			bad("packages.manager が未知: %q", pk.Manager)
		}
		if pk.CheckedAt != nil {
			if _, err := time.Parse(time.RFC3339, *pk.CheckedAt); err != nil {
				bad("packages.checked_at が RFC 3339 でない: %v", err)
			}
		}
		if pk.Upgradable == nil {
			bad("packages.upgradable が null")
		}
		if len(pk.Upgradable) > MaxUpgradable {
			bad("upgradable が %d 件を超える", MaxUpgradable)
		}
		for i, u := range pk.Upgradable {
			strMax(fmt.Sprintf("upgradable[%d].name", i), u.Name, MaxString)
			strMax(fmt.Sprintf("upgradable[%d].current", i), u.Current, MaxString)
			strMax(fmt.Sprintf("upgradable[%d].candidate", i), u.Candidate, MaxString)
		}
	}
	if p.Containers.Present && p.Containers.Value != nil {
		c := p.Containers.Value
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
		if len(c.Items) > MaxContainerItems {
			bad("containers.items が %d 個を超える", MaxContainerItems)
		}
		for i, it := range c.Items {
			strMax(fmt.Sprintf("containers[%d].name", i), it.Name, MaxString)
			if it.ComposeProject != nil {
				strMax(fmt.Sprintf("containers[%d].compose_project", i), *it.ComposeProject, MaxString)
			}
			if it.ComposeService != nil {
				strMax(fmt.Sprintf("containers[%d].compose_service", i), *it.ComposeService, MaxString)
			}
			strMax(fmt.Sprintf("containers[%d].image", i), it.Image, MaxString)
			strMax(fmt.Sprintf("containers[%d].image_id", i), it.ImageID, MaxString)
			strMax(fmt.Sprintf("containers[%d].state", i), it.State, MaxString)
			if it.StartedAt != nil && (len(*it.StartedAt) > MaxTimestamp || !isTimestamp(*it.StartedAt)) {
				bad("containers[%d].started_at が時刻でない", i)
			}
			if it.RepoDigests == nil {
				bad("containers[%d].repo_digests が null", i)
			}
			if len(it.RepoDigests) > MaxRepoDigests {
				bad("containers[%d].repo_digests が %d 個を超える", i, MaxRepoDigests)
			}
			for j, d := range it.RepoDigests {
				strMax(fmt.Sprintf("containers[%d].repo_digests[%d]", i, j), d, MaxString)
			}
			if it.Health != nil && !validHealth(*it.Health) {
				bad("containers[%d].health が未知: %q", i, *it.Health)
			}
			if it.RestartCount != nil && *it.RestartCount > MaxSafeInteger {
				bad("containers[%d].restart_count が大きすぎる", i)
			}
		}
	}
	if p.Systemd.Present && p.Systemd.Value != nil {
		sd := p.Systemd.Value
		if sd.Failed == nil {
			bad("systemd.failed が null")
		}
		if len(sd.Failed) > MaxFailedUnits {
			bad("systemd.failed が %d 個を超える", MaxFailedUnits)
		}
		for i, u := range sd.Failed {
			strMax(fmt.Sprintf("systemd.failed[%d].unit", i), u.Unit, MaxUnit)
			strMax(fmt.Sprintf("systemd.failed[%d].load", i), u.Load, MaxUnitLoad)
			strMax(fmt.Sprintf("systemd.failed[%d].description", i), u.Description, MaxUnitDescription)
		}
	}
	if size := bodySize(p); size > MaxBodyBytes {
		bad("本文が %d バイトで、上限 %d を超える", size, MaxBodyBytes)
	}
	if zp := p.ZFSPools.Value; p.ZFSPools.Present && zp != nil {
		if zp.Items == nil {
			bad("zfs_pools.items が null")
		}
		if len(zp.Items) > MaxZFSPools {
			bad("zfs_pools.items が %d 個を超える", MaxZFSPools)
		}
		for i, z := range zp.Items {
			strMax(fmt.Sprintf("zfs_pools[%d].name", i), z.Name, MaxZFSPoolName)
			strMax(fmt.Sprintf("zfs_pools[%d].state", i), z.State, MaxZFSPoolState)
		}
	}
	return errors.Join(errs...)
}
