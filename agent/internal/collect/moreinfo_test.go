package collect

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

// put は、root の下にファイルを置く。
func put(t *testing.T, root, name, body string) {
	t.Helper()
	p := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func link(t *testing.T, root, name, target string) {
	t.Helper()
	p := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, p); err != nil {
		t.Fatal(err)
	}
}

// --- スワップ、時計 ---

func TestReadMemorySwap(t *testing.T) {
	const mem = "MemTotal: 100 kB\nMemAvailable: 40 kB\n"
	cases := map[string]struct {
		body        string
		total, used *uint64
	}{
		"使っている":  {mem + "SwapTotal: 10 kB\nSwapFree: 7 kB\n", ptr(uint64(10 * 1024)), ptr(uint64(3 * 1024))},
		"スワップなし": {mem + "SwapTotal: 0 kB\nSwapFree: 0 kB\n", ptr(uint64(0)), ptr(uint64(0))},
		"行が無い":   {mem, nil, nil},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			put(t, dir, "meminfo", c.body)
			m, err := readMemory(System{Proc: dir})
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(m.swapTotal, c.total) || !reflect.DeepEqual(m.swapUsed, c.used) {
				t.Errorf("swap = %v / %v", m.swapUsed, m.swapTotal)
			}
		})
	}
}

func TestClockSynced(t *testing.T) {
	for e, want := range map[int64]bool{0: true, 15_999_999: true, 16_000_000: false} {
		got, err := clockSynced(System{ClockMaxError: func() (int64, error) { return e, nil }})
		if err != nil || got == nil || *got != want {
			t.Errorf("maxerror %d: %v %v, want %v", e, got, err, want)
		}
	}
	got, err := clockSynced(System{ClockMaxError: func() (int64, error) { return 0, errors.New("x") }})
	if got != nil || err == nil {
		t.Errorf("読めなければ nil と誤り: %v %v", got, err)
	}
	if _, err := clockMaxError(); err != nil {
		t.Errorf("この機械で adjtimex を読めない: %v", err)
	}
}

// --- ネットワーク ---

const routeHeader = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"

func route4(iface, dest, flags, mask string) string {
	return fmt.Sprintf("%s\t%s\t010200C0\t%s\t0\t0\t0\t%s\t0\t0\t0\n", iface, dest, flags, mask)
}

func route6(dest, length, flags, iface string) string {
	z := strings.Repeat("0", 32)
	return fmt.Sprintf("%s %s %s 00 %s 00000400 00000001 00000000 %s %8s\n", dest, length, z, z, flags, iface)
}

func addIface(t *testing.T, root, name string, device bool) {
	t.Helper()
	d := "sys/class/net/" + name
	put(t, root, d+"/operstate", "up\n")
	for i, f := range []string{"rx_bytes", "tx_bytes", "rx_errors", "tx_errors", "rx_dropped", "tx_dropped"} {
		put(t, root, d+"/statistics/"+f, fmt.Sprintf("%d\n", i+1))
	}
	if device {
		link(t, root, d+"/device", "../../../pci")
	}
}

func netSystem(t *testing.T, addrs map[string][]netip.Prefix) System {
	t.Helper()
	root := t.TempDir()
	return System{Root: root, Proc: filepath.Join(root, "proc"), Addrs: func() (map[string][]netip.Prefix, error) { return addrs, nil }}
}

func names(n *payload.Network) string {
	var out []string
	for _, i := range n.Interfaces {
		out = append(out, i.Name)
	}
	return strings.Join(out, ",")
}

func TestInterfaces(t *testing.T) {
	zero := strings.Repeat("0", 32)
	sys := netSystem(t, map[string][]netip.Prefix{"enp1s0": {
		netip.MustParsePrefix("192.0.2.1/24"), netip.MustParsePrefix("2001:db8::1/64"),
		netip.MustParsePrefix("fe80::1/64"), netip.MustParsePrefix("169.254.1.1/16"),
	}})
	for name, device := range map[string]bool{"enp1s0": true, "a-spare": true, "docker0": false, "veth1": false, "lo": false, "br0": false, "wg0": false, "tun0": false} {
		addIface(t, sys.Root, name, device)
	}
	put(t, sys.Root, "proc/net/route", routeHeader+
		route4("enp1s0", "00000000", "0003", "00000000")+
		route4("tun0", "00000000", "0001", "00000080")+ // 0.0.0.0/1(VPN の分割した経路)は既定の経路ではない
		route4("wg0", "00000000", "0201", "00000000")) // 拒否
	put(t, sys.Root, "proc/net/ipv6_route",
		route6(zero, "00", "00000003", "br0")+
			route6(zero, "60", "00000001", "veth1")+
			route6(zero, "00", "00200200", "lo")) // カーネルが持つ拒否の経路
	n, err := Interfaces(sys)
	if err != nil {
		t.Fatal(err)
	}
	if got := names(n); got != "br0,enp1s0,a-spare" {
		t.Errorf("interfaces = %s", got)
	}
	want := payload.Interface{Name: "enp1s0", State: "up", Addresses: []string{"192.0.2.1/24", "2001:db8::1/64"}, RxBytes: 1, TxBytes: 2, RxErrors: 3, TxErrors: 4, RxDropped: 5, TxDropped: 6}
	if !reflect.DeepEqual(n.Interfaces[1], want) {
		t.Errorf("= %+v, want %+v", n.Interfaces[1], want)
	}
	if a := n.Interfaces[0].Addresses; a == nil || len(a) != 0 {
		t.Errorf("IP アドレスが無ければ空の配列: %v", a)
	}
}

// stack は、name の種類と、下のインターフェースを置く。
func stack(t *testing.T, root, name, devtype string, lowers ...string) {
	t.Helper()
	addIface(t, root, name, false)
	d := "sys/class/net/" + name
	put(t, root, d+"/uevent", "DEVTYPE="+devtype+"\nINTERFACE="+name+"\nIFINDEX=9\n")
	for _, l := range lowers {
		link(t, root, d+"/lower_"+l, "../"+l)
	}
}

// 物理のものが参加するブリッジ、VLAN、bond は送り、Docker や VM だけのものは送らない。
func TestInterfacesStackedOnPhysical(t *testing.T) {
	sys := netSystem(t, nil)
	root := sys.Root
	addIface(t, root, "z-uplink", true)
	addIface(t, root, "z-unplugged", true)
	put(t, root, "sys/class/net/z-unplugged/operstate", "down\n")
	for _, n := range []string{"vnet0", "veth1", "dummy0"} {
		addIface(t, root, n, false)
	}
	stack(t, root, "br-main", "bridge", "z-uplink", "vnet0")
	stack(t, root, "br-unplugged", "bridge", "vnet0", "z-unplugged")
	put(t, root, "sys/class/net/br-unplugged/operstate", "down\n")
	stack(t, root, "vlan5", "vlan", "z-uplink")
	stack(t, root, "bond0", "bond", "z-uplink", "z-unplugged")
	stack(t, root, "vlan6", "vlan", "bond0")
	stack(t, root, "br-deep", "bridge", "vlan6")
	// 送らないもの。
	stack(t, root, "docker0", "bridge", "veth1")
	stack(t, root, "br-empty", "bridge")
	stack(t, root, "br-vm", "bridge", "vnet0")
	stack(t, root, "vlan-dummy", "vlan", "dummy0")
	stack(t, root, "macvtap0", "macvtap", "z-uplink")
	stack(t, root, "wg0", "wireguard")
	// 輪になっていても止まる(カーネルは作らせない)。
	stack(t, root, "loop-a", "bridge", "loop-b")
	stack(t, root, "loop-b", "bridge", "loop-a")
	put(t, root, "proc/net/route", routeHeader+route4("br-main", "00000000", "0003", "00000000"))
	n, err := Interfaces(sys)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := names(n), "br-main,z-unplugged,z-uplink,bond0,br-deep,br-unplugged,vlan5,vlan6"; got != want {
		t.Errorf("interfaces = %s\nwant %s", got, want)
	}
	if got := n.Interfaces[5]; got.Name != "br-unplugged" || got.State != "down" || got.RxBytes != 1 {
		t.Errorf("= %+v", got)
	}
}

func TestInterfacesWithoutIPv6(t *testing.T) {
	sys := netSystem(t, nil)
	addIface(t, sys.Root, "eth0", true)
	put(t, sys.Root, "proc/net/route", routeHeader)
	n, err := Interfaces(sys)
	if err != nil || names(n) != "eth0" {
		t.Errorf("ipv6_route が無くても送る: %v %v", n, err)
	}
}

// 既定の経路のものは、切り詰めても残る。
func TestInterfacesKeepsDefaultRouteWhenCapped(t *testing.T) {
	sys := netSystem(t, nil)
	for i := range payload.MaxInterfaces + 1 {
		addIface(t, sys.Root, fmt.Sprintf("eth%02d", i), true)
	}
	stack(t, sys.Root, "a-vlan", "vlan", "eth00")
	addIface(t, sys.Root, "wan0", false)
	put(t, sys.Root, "proc/net/route", routeHeader+route4("wan0", "00000000", "0003", "00000000"))
	n, err := Interfaces(sys)
	if err != nil {
		t.Fatal(err)
	}
	p := payload.Payload{Network: payload.NetworkField{Present: true, Value: n}}
	payload.Sanitize(&p)
	if got := p.Network.Value.Interfaces; len(got) != payload.MaxInterfaces || got[0].Name != "wan0" {
		t.Errorf("= %d 個、先頭 %s", len(got), got[0].Name)
	} else if got[1].Name != "eth00" || got[len(got)-1].Name != "eth14" {
		t.Errorf("物理のものを、VLAN より先に残す: %+v", got)
	}
}

func TestInterfacesFailures(t *testing.T) {
	sys := netSystem(t, nil)
	if _, err := Interfaces(sys); err == nil {
		t.Error("sysfs が無ければ失敗する")
	}
	addIface(t, sys.Root, "eth0", true)
	put(t, sys.Root, "proc/net/route", routeHeader)
	sys.Addrs = func() (map[string][]netip.Prefix, error) {
		return nil, errors.New("address family not supported by protocol")
	}
	if _, err := Interfaces(sys); err == nil || !strings.Contains(err.Error(), "address family") {
		t.Errorf("IP アドレスを読めなければ失敗する: %v", err)
	}
}

func TestInterfaceAddrsReal(t *testing.T) {
	if _, err := interfaceAddrs(); err != nil {
		t.Fatal(err)
	}
}

// --- 直近のログイン ---

type rec struct {
	kind            uint16
	tty, user, host string
	at              int64
}

func login(user, host string, at int64) rec { return rec{userProcess, "pts/0", user, host, at} }

// wtmp は、arch の形で記録を並べる。
func wtmp(arch string, recs ...rec) string {
	var out []byte
	for _, r := range recs {
		b := make([]byte, utmpLayouts[arch].size)
		binary.LittleEndian.PutUint16(b, r.kind)
		copy(b[8:40], r.tty)
		copy(b[44:76], r.user)
		copy(b[76:332], r.host)
		if arch == "arm64" {
			binary.LittleEndian.PutUint64(b[344:], uint64(r.at))
		} else {
			binary.LittleEndian.PutUint32(b[340:], uint32(r.at))
		}
		out = append(out, b...)
	}
	return string(out)
}

const t0 = 1_766_000_000

func users(l *payload.Logins) string {
	var out []string
	for _, i := range l.Items {
		out = append(out, i.User)
	}
	return strings.Join(out, ",")
}

func TestLogins(t *testing.T) {
	for _, arch := range []string{"amd64", "arm64"} {
		t.Run(arch, func(t *testing.T) {
			sys := System{Root: t.TempDir(), Arch: arch}
			put(t, sys.Root, "var/log/wtmp", wtmp(arch,
				login("old", "", t0), login("a", "192.0.2.1", t0+1), rec{2, "~", "reboot", "6.8.0", t0 + 2},
				login("b", "", t0+3), login("c", "x", t0+4), login("tmux", "tmux(1435).%0", t0+5),
				login("d", "x", t0+6), rec{8, "pts/0", "", "", t0 + 7}, login("e\x1b[31m\xff", "h\nost", t0+8)))
			l, err := Logins(sys, true)
			if err != nil {
				t.Fatal(err)
			}
			if got := users(l); got != "e?[31m?,d,c,b,a" {
				t.Errorf("users = %q", got)
			}
			if !l.FromIncluded || l.Items[0].From == nil || *l.Items[0].From != "h?ost" || l.Items[3].From != nil {
				t.Errorf("= %+v", l)
			}
			if got, want := l.Items[4], (payload.Login{User: "a", TTY: "pts/0", At: time.Unix(t0+1, 0).UTC().Format(time.RFC3339), From: l.Items[4].From}); got != want {
				t.Errorf("= %+v, want %+v", got, want)
			}

			l, err = Logins(sys, false)
			if err != nil || l.FromIncluded {
				t.Fatalf("%+v %v", l, err)
			}
			for _, i := range l.Items {
				if i.From != nil {
					t.Errorf("接続元を入れない設定で入った: %+v", i)
				}
			}
		})
	}
}

func TestLoginsReadsPreviousFile(t *testing.T) {
	sys := System{Root: t.TempDir(), Arch: "amd64"}
	put(t, sys.Root, "var/log/wtmp", wtmp("amd64", login("new", "", t0+100)))
	put(t, sys.Root, "var/log/wtmp-20260101", wtmp("amd64", login("older", "", t0)))
	put(t, sys.Root, "var/log/wtmp-20260201", wtmp("amd64", login("p0", "", t0+1), login("p1", "", t0+1), login("p2", "", t0+2),
		login("p3", "", t0+3), login("p4", "", t0+4)))
	put(t, sys.Root, "var/log/wtmp-20260301.gz", "圧縮したものは読まない")
	past := time.Now().Add(-time.Hour)
	if err := os.Chtimes(filepath.Join(sys.Root, "var/log/wtmp-20260101"), past, past); err != nil {
		t.Fatal(err)
	}
	l, err := Logins(sys, true)
	if err != nil || users(l) != "new,p4,p3,p2,p1" {
		t.Errorf("= %+v %v", l, err)
	}
}

// 回転した前の分が壊れていても、読めた今の分は返す。
func TestLoginsKeepsCurrentWhenPreviousIsBroken(t *testing.T) {
	cases := map[string]func(t *testing.T, path string){
		"大きさが合わない": func(t *testing.T, path string) {
			if err := os.WriteFile(path, make([]byte, 384*2-100), 0o644); err != nil {
				t.Fatal(err)
			}
		},
		"読む権限が無い": func(t *testing.T, path string) {
			if os.Geteuid() == 0 {
				t.Skip("root は権限に関わらず読める")
			}
			if err := os.WriteFile(path, make([]byte, 384), 0); err != nil {
				t.Fatal(err)
			}
		},
	}
	for name, breakPrev := range cases {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			dir := filepath.Join(root, "var/log")
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			rec := make([]byte, 384)
			rec[0] = 7
			copy(rec[44:], "alice")
			copy(rec[76:], "192.0.2.10")
			sys := System{Root: root, Arch: "amd64"}
			write := func(b []byte) {
				if err := os.WriteFile(filepath.Join(dir, "wtmp"), b, 0o644); err != nil {
					t.Fatal(err)
				}
			}
			breakPrev(t, filepath.Join(dir, "wtmp.1"))

			write(slices.Concat(rec, rec))
			lg, err := Logins(sys, false)
			if lg == nil || len(lg.Items) != 2 || err == nil || !IsPartial(err) || !strings.Contains(err.Error(), "wtmp.1") {
				t.Fatalf("今の 2 件と、一部だけの失敗を返す: %+v, %v", lg, err)
			}
			if lg.Items[0].From != nil {
				t.Error("一部だけの失敗でも、接続元は設定に従って除く")
			}

			write(nil)
			if lg, err := Logins(sys, false); lg != nil || err == nil || IsPartial(err) {
				t.Errorf("今の分が 0 件なら、「記録なし」に見えないよう全体の失敗にする: %+v, %v", lg, err)
			}
		})
	}
}

func TestLoginsEdges(t *testing.T) {
	sys := System{Root: t.TempDir(), Arch: "arm64"}
	if _, err := Logins(sys, true); !errors.Is(err, ErrNoWtmp) {
		t.Errorf("無ければ ErrNoWtmp: %v", err)
	}
	put(t, sys.Root, "var/log/wtmp", "")
	if l, err := Logins(sys, true); err != nil || l.Items == nil || len(l.Items) != 0 {
		t.Errorf("空なら 0 件: %+v %v", l, err)
	}
	// 時刻が壊れた記録は、その 1 件だけを捨てる(年が 5 桁になると、本文全体が拒否される)。
	put(t, sys.Root, "var/log/wtmp", wtmp("arm64", login("ok", "", t0), login("far", "", 1_100_000_000_000), login("neg", "", -1)))
	if l, err := Logins(sys, true); err != nil || users(l) != "ok" {
		t.Errorf("= %+v %v", l, err)
	}
	put(t, sys.Root, "var/log/wtmp", wtmp("amd64", login("a", "", t0)))
	if _, err := Logins(sys, true); err == nil {
		t.Error("記録の大きさが合わなければ失敗する")
	}
	sys.Arch = "riscv64"
	if _, err := Logins(sys, true); err == nil {
		t.Error("知らない arch は失敗する")
	}
}

// 大きなファイルでは、後ろの決まった量だけを読む。
func TestLoginsReadsTailOnly(t *testing.T) {
	sys := System{Root: t.TempDir(), Arch: "amd64"}
	put(t, sys.Root, "var/log/wtmp", wtmp("amd64", login("first", "", t0))+
		strings.Repeat(string(make([]byte, 384)), maxWtmpRead/384)+wtmp("amd64", login("last", "", t0+1)))
	if l, err := Logins(sys, true); err != nil || users(l) != "last" {
		t.Errorf("= %+v %v", l, err)
	}
}

// この機械の last が、同じファイルを同じ内容に読むこと(記録の形の思い違いを見つけるため)。
func TestWtmpLayoutAgreesWithLast(t *testing.T) {
	bin, err := exec.LookPath("last")
	if err != nil {
		// CI のテストのジョブは REQUIRE_LAST で必須にする。リリースのジョブなど、last の無い所では飛ばす。
		if os.Getenv("REQUIRE_LAST") != "" {
			t.Fatal("REQUIRE_LAST があるのに last が無い")
		}
		t.Skip("last が無い")
	}
	sys := System{Root: t.TempDir(), Arch: runtime.GOARCH}
	put(t, sys.Root, "var/log/wtmp", wtmp(runtime.GOARCH, login("alice", "192.0.2.10", t0), login("bob", "client.example", t0+60)))
	cmd := exec.Command(bin, "-w", "--time-format", "iso", "-f", filepath.Join(sys.Root, "var/log/wtmp"))
	cmd.Env = append(os.Environ(), "TZ=UTC", "LC_ALL=C")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	l, err := Logins(sys, true)
	if err != nil || len(l.Items) != 2 {
		t.Fatalf("%+v %v", l, err)
	}
	lines := strings.Split(string(out), "\n")
	for i, it := range l.Items {
		want := []string{it.User, it.TTY, *it.From, strings.TrimSuffix(it.At, "Z") + "+00:00"}
		if f := strings.Fields(lines[i]); len(f) < 4 || !reflect.DeepEqual(f[:4], want) {
			t.Errorf("last = %q, want %q", lines[i], want)
		}
	}
}

// --- 自動更新 ---

const (
	aptOn = `APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Download-Upgradeable-Packages "0";
APT::Periodic::Unattended-Upgrade "1";
`
	aptOrigins = `Unattended-Upgrade::Allowed-Origins "";
Unattended-Upgrade::Allowed-Origins:: "${distro_id}:${distro_codename}";
Unattended-Upgrade::Allowed-Origins:: "${distro_id}:${distro_codename}-security";
Unattended-Upgrade::Allowed-Origins:: "${distro_id}ESMApps:${distro_codename}-apps-security";
`
)

func showAuto(a *payload.AutoUpdates) string {
	if a.Scope == nil {
		return a.Mode
	}
	return a.Mode + "/" + *a.Scope
}

func enableTimers(t *testing.T, root string, timers ...string) {
	t.Helper()
	for _, n := range timers {
		link(t, root, "etc/systemd/system/timers.target.wants/"+n, "/usr/lib/systemd/system/"+n)
	}
}

func TestAptAutoUpdates(t *testing.T) {
	both := []string{"apt-daily.timer", "apt-daily-upgrade.timer"}
	cases := map[string]struct {
		conf   string
		timers []string
		mask   string
		noUU   bool
		want   string
	}{
		"Ubuntu の既定":             {conf: aptOn + aptOrigins, timers: both, want: "apply/security"},
		"updates も入れる":           {conf: aptOn + aptOrigins + "Unattended-Upgrade::Allowed-Origins:: \"${distro_id}:${distro_codename}-updates\";\n", timers: both, want: "apply/all"},
		"知らない配布元":                {conf: aptOn + aptOrigins + "Unattended-Upgrade::Allowed-Origins:: \"Example:stable\";\n", timers: both, want: "apply"},
		"名前付きの要素":                {conf: aptOn + "Unattended-Upgrade::Allowed-Origins::50x \"${distro_id}:${distro_codename}-updates\";\n", timers: both, want: "apply/all"},
		"配布元が空":                  {conf: aptOn + "Unattended-Upgrade::Allowed-Origins \"\";\n", timers: both, want: "apply"},
		"Origins-Pattern":        {conf: aptOn + aptOrigins + "Unattended-Upgrade::Origins-Pattern:: \"origin=Debian\";\n", timers: both, want: "apply"},
		"キーの大文字と小文字":             {conf: strings.ReplaceAll(aptOn, "Periodic", "periodic") + aptOrigins, timers: both, want: "apply/security"},
		"Enable が 0":             {conf: aptOn + aptOrigins + "APT::Periodic::Enable \"0\";\n", timers: both, want: "off"},
		"一覧を更新しない":               {conf: strings.Replace(aptOn, `Lists "1"`, `Lists "0"`, 1) + aptOrigins, timers: both, want: "off"},
		"apt-daily が無効":          {conf: aptOn + aptOrigins, timers: both[1:], want: "off"},
		"apt-daily が mask":       {conf: aptOn + aptOrigins, timers: both, mask: "apt-daily.timer", want: "off"},
		"upgrade の timer だけ無効":   {conf: aptOn + aptOrigins, timers: both[:1], want: "download/security"},
		"unattended-upgrade が無い": {conf: aptOn + aptOrigins, timers: both, noUU: true, want: "off"},
		"ダウンロードだけ":               {conf: "APT::Periodic::Update-Package-Lists \"1\";\nAPT::Periodic::Download-Upgradeable-Packages \"1\";\n", timers: both, want: "download/all"},
		"設定なし":                   {conf: "APT \"\";\n", timers: both, want: "off"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			sys := System{Root: t.TempDir(), Run: func(_ context.Context, name string, args ...string) (Output, error) {
				if name != "apt-config" || strings.Join(args, " ") != "dump" {
					t.Errorf("呼んだコマンド: %s %v", name, args)
				}
				return Output{Stdout: c.conf}, nil
			}}
			enableTimers(t, sys.Root, c.timers...)
			if c.mask != "" {
				link(t, sys.Root, "etc/systemd/system/"+c.mask, "/dev/null")
			}
			if !c.noUU {
				put(t, sys.Root, "usr/bin/unattended-upgrade", "")
			}
			a, err := AutoUpdates(context.Background(), sys, "apt")
			if err != nil {
				t.Fatal(err)
			}
			if got := showAuto(a); got != c.want {
				t.Errorf("= %s, want %s", got, c.want)
			}
		})
	}
}

// 読めない設定ファイルがあると、apt-config は警告だけで 0 を返す。「なし」と誤らない。
func TestAptAutoUpdatesUnreadable(t *testing.T) {
	for _, out := range []Output{
		{Stdout: "APT \"\";\n", Stderr: "W: Unable to read /etc/apt/apt.conf.d/20auto-upgrades - open (13: Permission denied)\n"},
		{Code: 100, Stderr: "E: Syntax error"},
	} {
		sys := System{Root: t.TempDir(), Run: func(context.Context, string, ...string) (Output, error) { return out, nil }}
		if a, err := AutoUpdates(context.Background(), sys, "apt"); err == nil {
			t.Errorf("失敗しなかった: %+v", a)
		}
	}
}

func TestDnfAutoUpdates(t *testing.T) {
	const install, conf, download = "dnf-automatic-install.timer", "dnf-automatic.timer", "dnf-automatic-download.timer"
	cases := map[string]struct {
		timers []string
		file   string
		want   string
	}{
		"入っていない":           {nil, "", "off"},
		"知らせるだけ":           {[]string{"dnf-automatic-notifyonly.timer"}, "", "off"},
		"install":          {[]string{install}, "[commands]\nupgrade_type = security\napply_updates = no\n", "apply/security"},
		"設定で入れる":           {[]string{conf}, "[commands]\n# x\nupgrade_type = default\napply_updates = Yes\n", "apply/all"},
		"既定の設定(取るだけ)":      {[]string{conf}, "[commands]\nupgrade_type = default\ndownload_updates = yes\napply_updates = no\n", "download/all"},
		"設定で何もしない":         {[]string{conf}, "[commands]\ndownload_updates = no\n", "off"},
		"download は設定より優先": {[]string{download}, "[commands]\napply_updates = yes\n", "download/all"},
		"強い方":              {[]string{download, conf}, "[commands]\napply_updates = yes\n", "apply/all"},
		"別の節の値は見ない":        {[]string{conf}, "[commands]\ndownload_updates = no\n[x]\napply_updates = yes\n", "off"},
		"知らない範囲":           {[]string{install}, "[commands]\nupgrade_type = other\n", "apply"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			sys := System{Root: t.TempDir()}
			enableTimers(t, sys.Root, c.timers...)
			if c.file != "" {
				put(t, sys.Root, "etc/dnf/automatic.conf", c.file)
			}
			a, err := AutoUpdates(context.Background(), sys, "dnf")
			if err != nil {
				t.Fatal(err)
			}
			if got := showAuto(a); got != c.want {
				t.Errorf("= %s, want %s", got, c.want)
			}
		})
	}
	sys := System{Root: t.TempDir()}
	enableTimers(t, sys.Root, install)
	if _, err := AutoUpdates(context.Background(), sys, "dnf"); err == nil {
		t.Error("設定ファイルが無ければ失敗する")
	}
}
