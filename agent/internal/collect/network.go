package collect

import (
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

// rtfReject は、拒否の経路のフラグ(linux/route.h、ipv6_route.h の RTF_REJECT)。
const rtfReject = 0x0200

// interfaceAddrs は、インターフェースごとの IP アドレスを返す。カーネルに netlink で問い合わせるので、
// systemd の unit で AF_NETLINK を許しておく(deploy/server-agent.service)。
func interfaceAddrs() (map[string][]netip.Prefix, error) {
	ifs, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	out := map[string][]netip.Prefix{}
	for _, i := range ifs {
		addrs, err := i.Addrs()
		if err != nil {
			return nil, err
		}
		for _, a := range addrs {
			if p, err := netip.ParsePrefix(a.String()); err == nil {
				out[i.Name] = append(out[i.Name], p)
			}
		}
	}
	return out, nil
}

// Interfaces は、物理か VM に割り当てられたインターフェース、既定の経路に使われているもの、
// 物理のものを下に持つブリッジ、VLAN、bond を返す。
// 並びは、既定の経路、物理、ほかの順で、その中は名前の順(件数を切り詰めるときに、後ろから落とすため)。
func Interfaces(sys System) (*payload.Network, error) {
	base := filepath.Join(sys.Root, "sys/class/net")
	entries, err := os.ReadDir(base)
	if err != nil {
		return nil, err
	}
	defaults, err := defaultRouteInterfaces(sys)
	if err != nil {
		return nil, fmt.Errorf("既定の経路を読めない: %w", err)
	}
	var names []string
	rank := map[string]int{}
	for _, e := range entries {
		name := e.Name()
		switch {
		case defaults[name]:
			rank[name] = 0
		case isPhysical(base, name):
			rank[name] = 1
		default:
			ok, err := stackedOnPhysical(base, name)
			if err != nil {
				return nil, err
			}
			if !ok {
				continue
			}
			rank[name] = 2
		}
		names = append(names, name)
	}
	sort.Slice(names, func(i, j int) bool {
		if a, b := rank[names[i]], rank[names[j]]; a != b {
			return a < b
		}
		return names[i] < names[j]
	})

	out := &payload.Network{Interfaces: []payload.Interface{}}
	// 累計を先に読む(uptime との間を空けないため)。
	for _, name := range names {
		f, err := readInterface(filepath.Join(base, name))
		if errors.Is(err, fs.ErrNotExist) {
			// 読む間に消えた。
			continue
		}
		if err != nil {
			return nil, err
		}
		f.Name = name
		out.Interfaces = append(out.Interfaces, f)
	}
	addrs, err := sys.Addrs()
	if err != nil {
		return nil, fmt.Errorf("IP アドレスを読めない: %w", err)
	}
	for i := range out.Interfaces {
		f := &out.Interfaces[i]
		f.Addresses = []string{}
		for _, p := range addrs[f.Name] {
			if !p.Addr().IsLinkLocalUnicast() {
				f.Addresses = append(f.Addresses, p.String())
			}
		}
		f.Name = printable(f.Name)
	}
	return out, nil
}

// isPhysical は、物理か、VM に割り当てられたインターフェースか。
func isPhysical(base, name string) bool {
	_, err := os.Lstat(filepath.Join(base, name, "device"))
	return err == nil
}

// stackedOnPhysical は、ブリッジ、VLAN、bond で、下をたどると物理のインターフェースに着くか。
// 参加しているかを見るので、ケーブルを抜いていてもよい。Docker のブリッジや、VM だけのブリッジは着かない。
// 種類を絞るのは、VM ごとに作られる macvtap なども物理のものを下に持つため。
func stackedOnPhysical(base, name string) (bool, error) {
	b, err := os.ReadFile(filepath.Join(base, name, "uevent"))
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	stacked := false
	for line := range strings.SplitSeq(string(b), "\n") {
		switch line {
		case "DEVTYPE=bridge", "DEVTYPE=vlan", "DEVTYPE=bond":
			stacked = true
		}
	}
	if !stacked {
		return false, nil
	}
	seen := map[string]bool{name: true}
	for queue := []string{name}; len(queue) > 0; queue = queue[1:] {
		entries, err := os.ReadDir(filepath.Join(base, queue[0]))
		if errors.Is(err, fs.ErrNotExist) {
			// 読む間に消えた。
			continue
		}
		if err != nil {
			return false, err
		}
		for _, e := range entries {
			lower, ok := strings.CutPrefix(e.Name(), "lower_")
			if !ok || seen[lower] {
				continue
			}
			if isPhysical(base, lower) {
				return true, nil
			}
			seen[lower] = true
			queue = append(queue, lower)
		}
	}
	return false, nil
}

func readInterface(dir string) (payload.Interface, error) {
	var f payload.Interface
	state, err := os.ReadFile(filepath.Join(dir, "operstate"))
	if err != nil {
		return f, err
	}
	f.State = printable(strings.TrimSpace(string(state)))
	for _, c := range []struct {
		file string
		dst  *uint64
	}{
		{"rx_bytes", &f.RxBytes}, {"tx_bytes", &f.TxBytes},
		{"rx_errors", &f.RxErrors}, {"tx_errors", &f.TxErrors},
		{"rx_dropped", &f.RxDropped}, {"tx_dropped", &f.TxDropped},
	} {
		b, err := os.ReadFile(filepath.Join(dir, "statistics", c.file))
		if err != nil {
			return f, err
		}
		if *c.dst, err = strconv.ParseUint(strings.TrimSpace(string(b)), 10, 64); err != nil {
			return f, fmt.Errorf("%s の形が違う: %w", c.file, err)
		}
	}
	return f, nil
}

// defaultRouteInterfaces は、IPv4 と IPv6 の既定の経路のインターフェースの名前を返す。
func defaultRouteInterfaces(sys System) (map[string]bool, error) {
	out := map[string]bool{}
	rejected := func(hex string) bool {
		n, err := strconv.ParseUint(hex, 16, 32)
		return err != nil || n&rtfReject != 0
	}

	b, err := os.ReadFile(filepath.Join(sys.Proc, "net/route"))
	if err != nil {
		return nil, err
	}
	for line := range strings.SplitSeq(string(b), "\n") {
		// Iface Destination Gateway Flags RefCnt Use Metric Mask …
		f := strings.Fields(line)
		if len(f) >= 8 && f[1] == "00000000" && f[7] == "00000000" && !rejected(f[3]) {
			out[f[0]] = true
		}
	}

	b, err = os.ReadFile(filepath.Join(sys.Proc, "net/ipv6_route"))
	if errors.Is(err, fs.ErrNotExist) {
		// IPv6 を切ったサーバー。
		return out, nil
	}
	if err != nil {
		return nil, err
	}
	any6 := strings.Repeat("0", 32)
	for line := range strings.SplitSeq(string(b), "\n") {
		// 宛先 長さ 送信元 長さ 次の経路 metric refcnt use flags デバイス
		f := strings.Fields(line)
		if len(f) >= 10 && f[0] == any6 && f[1] == "00" && !rejected(f[8]) {
			out[f[9]] = true
		}
	}
	return out, nil
}
