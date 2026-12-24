package collect

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io/fs"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

// ListenersTimeout は、待ち受けている socket の問い合わせ全体の締め切り。
const ListenersTimeout = 5 * time.Second

// Socket は、待ち受けている socket 1 つ。
type Socket struct {
	Proto string // tcp か udp
	Addr  netip.Addr
	Port  uint16
	// Cgroup は、socket を作った cgroup の番号。分からなければ 0。
	Cgroup uint64
}

// linux/sock_diag.h、linux/inet_diag.h、net/tcp_states.h の値。
const (
	netlinkSockDiag  = 4
	sockDiagByFamily = 20
	diagCgroupID     = 21 // INET_DIAG_CGROUP_ID
	diagReqLen       = 56 // struct inet_diag_req_v2
	diagMsgLen       = 72 // struct inet_diag_msg
	nlaTypeMask      = 0x3fff
	stateClose       = 7  // UDP の、相手の決まっていない socket
	stateListen      = 10 // TCP の LISTEN
)

// listeningSockets は、カーネルに netlink(sock_diag)で問い合わせる。権限は要らない。
// TCP が読めなければ失敗。UDP だけが読めなければ、TCP の分と partialError を返す。
func listeningSockets() ([]Socket, error) {
	deadline := time.Now().Add(ListenersTimeout)
	return bothProtos(func(name string, proto, state uint8) ([]Socket, error) {
		return diagProto(name, proto, state, deadline)
	})
}

func bothProtos(query func(name string, proto, state uint8) ([]Socket, error)) ([]Socket, error) {
	tcp, err := query("tcp", syscall.IPPROTO_TCP, stateListen)
	if err != nil {
		return nil, err
	}
	udp, err := query("udp", syscall.IPPROTO_UDP, stateClose)
	if err != nil {
		return tcp, Partial(err)
	}
	return append(tcp, udp...), nil
}

func diagProto(name string, proto, state uint8, deadline time.Time) ([]Socket, error) {
	var out []Socket
	for _, family := range []uint8{syscall.AF_INET, syscall.AF_INET6} {
		ss, err := diagDump(name, family, proto, state, deadline)
		if err != nil {
			return nil, fmt.Errorf("%s の待ち受けを読めない: %w", name, err)
		}
		out = append(out, ss...)
	}
	return out, nil
}

func diagDump(name string, family, proto, state uint8, deadline time.Time) ([]Socket, error) {
	fd, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW|syscall.SOCK_CLOEXEC, netlinkSockDiag)
	if err != nil {
		return nil, err
	}
	defer func() { _ = syscall.Close(fd) }()

	req := make([]byte, syscall.NLMSG_HDRLEN+diagReqLen)
	binary.NativeEndian.PutUint32(req[0:], uint32(len(req)))
	binary.NativeEndian.PutUint16(req[4:], sockDiagByFamily)
	binary.NativeEndian.PutUint16(req[6:], syscall.NLM_F_REQUEST|syscall.NLM_F_DUMP)
	req[syscall.NLMSG_HDRLEN] = family
	req[syscall.NLMSG_HDRLEN+1] = proto
	binary.NativeEndian.PutUint32(req[syscall.NLMSG_HDRLEN+4:], 1<<state)
	if err := syscall.Sendto(fd, req, 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK}); err != nil {
		return nil, err
	}

	var out []Socket
	buf := make([]byte, 64<<10)
	for {
		left := time.Until(deadline)
		if left <= 0 {
			return nil, fmt.Errorf("%v で終わらなかった", ListenersTimeout)
		}
		tv := syscall.NsecToTimeval(max(left, time.Millisecond).Nanoseconds())
		if err := syscall.SetsockoptTimeval(fd, syscall.SOL_SOCKET, syscall.SO_RCVTIMEO, &tv); err != nil {
			return nil, err
		}
		n, _, flags, _, err := syscall.Recvmsg(fd, buf, nil, 0)
		if errors.Is(err, syscall.EINTR) || errors.Is(err, syscall.EAGAIN) {
			continue // 締め切りは、ループの先頭で見る。
		}
		if err != nil {
			return nil, err
		}
		if flags&syscall.MSG_TRUNC != 0 {
			return nil, errors.New("カーネルの応答が大きすぎる")
		}
		ss, done, err := parseDiag(name, buf[:n])
		if err != nil {
			return nil, err
		}
		out = append(out, ss...)
		if done {
			return out, nil
		}
	}
}

// parseDiag は、sock_diag の応答 1 回分を読む。done は、一覧の終わり。
// 一覧の途中の失敗は、終わりの印(NLMSG_DONE)の中の errno で届く。見落とすと「0 件」に見える。
func parseDiag(name string, b []byte) (out []Socket, done bool, err error) {
	msgs, err := syscall.ParseNetlinkMessage(b)
	if err != nil {
		return nil, false, fmt.Errorf("カーネルの応答の形が違う: %w", err)
	}
	if len(msgs) == 0 {
		return nil, false, errors.New("カーネルの応答が空")
	}
	for _, m := range msgs {
		switch m.Header.Type {
		case syscall.NLMSG_DONE, syscall.NLMSG_ERROR:
			if len(m.Data) < 4 {
				return nil, false, errors.New("カーネルの応答が短い")
			}
			if e := int32(binary.NativeEndian.Uint32(m.Data)); e != 0 {
				return nil, false, syscall.Errno(-e)
			}
			if m.Header.Type == syscall.NLMSG_DONE {
				return out, true, nil
			}
		case sockDiagByFamily:
			s, err := parseDiagMsg(name, m.Data)
			if err != nil {
				return nil, false, err
			}
			if s.Port != 0 {
				out = append(out, s)
			}
		}
	}
	return out, false, nil
}

func parseDiagMsg(name string, b []byte) (Socket, error) {
	if len(b) < diagMsgLen {
		return Socket{}, errors.New("カーネルの応答が短い")
	}
	s := Socket{Proto: name, Port: binary.BigEndian.Uint16(b[4:])}
	switch b[0] {
	case syscall.AF_INET:
		s.Addr = netip.AddrFrom4([4]byte(b[8:12]))
	case syscall.AF_INET6:
		// ::ffff:127.0.0.1 の形は IPv4 に直す(ループバックを外向きと見誤らないため)。
		s.Addr = netip.AddrFrom16([16]byte(b[8:24])).Unmap()
	default:
		return Socket{}, fmt.Errorf("知らないアドレスの種類: %d", b[0])
	}
	for a := b[diagMsgLen:]; len(a) >= 4; {
		n := int(binary.NativeEndian.Uint16(a))
		if n < 4 || n > len(a) {
			return Socket{}, errors.New("カーネルの応答の属性の形が違う")
		}
		if binary.NativeEndian.Uint16(a[2:])&nlaTypeMask == diagCgroupID && n >= 12 {
			s.Cgroup = binary.NativeEndian.Uint64(a[4:])
		}
		a = a[min((n+3)&^3, len(a)):]
	}
	return s, nil
}

// containerCgroup は、コンテナの cgroup のディレクトリの名前。
// Docker は、cgroup を systemd に任せる設定なら docker-<id>.scope、自分で作る設定なら <id>。
var containerCgroup = regexp.MustCompile(`^(?:docker-)?([0-9a-f]{64})(?:\.scope)?$`)

// podmanCgroup は、Podman のコンテナの cgroup のディレクトリの名前。
var podmanCgroup = regexp.MustCompile(`^libpod-[0-9a-f]{64}\.scope$`)

// cgroupPaths は、cgroup の番号から、cgroup の根からのパスを引く対応を作る。
// 64 bit のカーネルでは、番号はディレクトリの inode 番号と同じ。cgroup v2 でなければ空。
func cgroupPaths(sys System) map[uint64]string {
	base := filepath.Join(sys.Root, "sys/fs/cgroup")
	out := map[uint64]string{}
	if _, err := os.Stat(filepath.Join(base, "cgroup.controllers")); err != nil {
		return out
	}
	_ = filepath.WalkDir(base, func(path string, d fs.DirEntry, err error) error {
		if err != nil || !d.IsDir() {
			return nil // たどる間に消えたものなどは、とばす。
		}
		if info, err := d.Info(); err == nil {
			if st, ok := info.Sys().(*syscall.Stat_t); ok {
				out[st.Ino] = strings.TrimPrefix(path, base)
			}
		}
		return nil
	})
	return out
}

// unitOf は、cgroup のパスから、unit の名前と、コンテナの中ならその ID を返す。無ければ空。
func unitOf(path string) (unit, container string) {
	parts := strings.Split(path, "/")
	for _, p := range parts {
		// コンテナの中で systemd が動いていても、外から見た名前にする。
		if m := containerCgroup.FindStringSubmatch(p); m != nil {
			return p, m[1]
		}
		if podmanCgroup.MatchString(p) {
			return p, "" // Podman のコンテナの名前は、まだ集めていない。
		}
	}
	for _, p := range slices.Backward(parts) {
		switch filepath.Ext(p) {
		case ".service", ".socket", ".scope":
			return p, ""
		}
	}
	return "", ""
}

// addrRank は、アドレスを残す順。すべてのアドレス、ほかのループバックでないもの、ループバック。
func addrRank(a netip.Addr) int {
	switch {
	case a.IsUnspecified():
		return 0
	case a.IsLoopback():
		return 2
	}
	return 1
}

// Listeners は、待ち受けているポートを、プロトコル、ポート、unit、コンテナごとにまとめて返す。
// 並びは、ほかの機器から届きうるものが先、その中は TCP が先で、ポートの順(件数を切り詰めるときに残すため)。
// names は、コンテナを集めていないか、失敗したら nil。
func Listeners(sys System, names *ContainerNames) (*payload.Listeners, error) {
	sockets, err := sys.Sockets()
	if err != nil && !IsPartial(err) {
		return nil, err
	}
	if names == nil {
		names = &ContainerNames{}
	}
	type key struct {
		proto           string
		port            uint16
		unit, container string
	}
	groups := map[key][]netip.Addr{}
	paths := cgroupPaths(sys)
	for _, s := range sockets {
		k := key{proto: s.Proto, port: s.Port}
		var id string
		if p, ok := paths[s.Cgroup]; ok {
			k.unit, id = unitOf(p)
		}
		if k.container = names.byID[id]; k.container == "" {
			k.container = names.byPort[endpoint{s.Proto, s.Addr, s.Port}]
		}
		if !slices.Contains(groups[k], s.Addr) {
			groups[k] = append(groups[k], s.Addr)
		}
	}

	keys := make([]key, 0, len(groups))
	for k, addrs := range groups {
		sort.Slice(addrs, func(i, j int) bool {
			if a, b := addrRank(addrs[i]), addrRank(addrs[j]); a != b {
				return a < b
			}
			return addrs[i].Less(addrs[j])
		})
		keys = append(keys, k)
	}
	local := func(k key) bool { return groups[k][0].IsLoopback() }
	sort.Slice(keys, func(i, j int) bool {
		a, b := keys[i], keys[j]
		switch {
		case local(a) != local(b):
			return !local(a)
		case a.proto != b.proto:
			return a.proto < b.proto
		case a.port != b.port:
			return a.port < b.port
		case a.container != b.container:
			return a.container < b.container
		}
		return a.unit < b.unit
	})

	opt := func(s string) *string {
		if s == "" {
			return nil
		}
		s = printable(s)
		return &s
	}
	out := &payload.Listeners{Items: make([]payload.Listener, 0, len(keys))}
	for _, k := range keys {
		l := payload.Listener{Protocol: k.proto, Port: k.port, Unit: opt(k.unit), Container: opt(k.container)}
		for _, a := range groups[k] {
			l.Addresses = append(l.Addresses, a.String())
		}
		out.Items = append(out.Items, l)
	}
	return out, err
}
