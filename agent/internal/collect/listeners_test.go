package collect

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

const (
	idA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	idB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
)

func sock(proto, addr string, port uint16, cgroup uint64) Socket {
	return Socket{Proto: proto, Addr: netip.MustParseAddr(addr), Port: port, Cgroup: cgroup}
}

// cgroupTree は、cgroup v2 の代わりのディレクトリを作り、パスから番号(inode)を引く関数を返す。
func cgroupTree(t *testing.T, dirs ...string) (string, func(string) uint64) {
	t.Helper()
	root := t.TempDir()
	base := filepath.Join(root, "sys/fs/cgroup")
	for _, d := range append(dirs, "") {
		if err := os.MkdirAll(filepath.Join(base, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(base, "cgroup.controllers"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	return root, func(d string) uint64 {
		info, err := os.Stat(filepath.Join(base, d))
		if err != nil {
			t.Fatal(err)
		}
		return info.Sys().(*syscall.Stat_t).Ino
	}
}

func listeners(t *testing.T, root string, names *ContainerNames, ss ...Socket) []string {
	t.Helper()
	ls, err := Listeners(System{Root: root, Sockets: func() ([]Socket, error) { return ss, nil }}, names)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, l := range ls.Items {
		b, _ := json.Marshal([]any{l.Protocol, l.Port, strings.Join(l.Addresses, " "), l.Unit, l.Container})
		out = append(out, string(b))
	}
	return out
}

func wantLines(t *testing.T, got []string, want ...string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Errorf("違う\n got: %s\nwant: %s", strings.Join(got, "\n      "), strings.Join(want, "\n      "))
	}
}

func TestListenersUnitAndContainer(t *testing.T) {
	root, ino := cgroupTree(t,
		"system.slice/ssh.service", "system.slice/ssh.socket", "system.slice/docker.service", "init.scope",
		"system.slice/docker-"+idA+".scope/system.slice/nginx.service", "docker/"+idB,
		"machine.slice/libpod-"+idA+".scope/container/system.slice/nginx.service",
		"user.slice/user-1000.slice/user@1000.service/app.slice/dev.service",
		"user.slice/user-1000.slice/session-5.scope")
	names := &ContainerNames{
		byID:   map[string]string{idA: "host-net", idB: "cgroupfs"},
		byPort: map[endpoint]string{{"tcp", netip.MustParseAddr("0.0.0.0"), 8080}: "web", {"udp", netip.MustParseAddr("0.0.0.0"), 9090}: "udp-only"},
	}
	got := listeners(t, root, names,
		sock("tcp", "0.0.0.0", 1, ino("system.slice/ssh.service")),
		sock("tcp", "0.0.0.0", 2, ino("system.slice/ssh.socket")),
		sock("tcp", "0.0.0.0", 3, ino("system.slice/docker-"+idA+".scope/system.slice/nginx.service")),
		sock("tcp", "0.0.0.0", 4, ino("docker/"+idB)),
		sock("tcp", "0.0.0.0", 5, ino("user.slice/user-1000.slice/user@1000.service/app.slice/dev.service")),
		sock("tcp", "0.0.0.0", 6, ino("user.slice/user-1000.slice/session-5.scope")),
		sock("tcp", "0.0.0.0", 7, ino("")), // 根
		sock("tcp", "0.0.0.0", 8, 1<<62),   // 消えた cgroup
		sock("tcp", "0.0.0.0", 9, 0),       // 番号が無い
		sock("tcp", "0.0.0.0", 10, ino("machine.slice/libpod-"+idA+".scope/container/system.slice/nginx.service")),
		sock("tcp", "0.0.0.0", 8080, ino("system.slice/docker.service")),
		sock("tcp", "192.0.2.1", 8080, ino("system.slice/docker.service")), // アドレスが違えば別のもの
		sock("tcp", "0.0.0.0", 9090, ino("system.slice/docker.service")),   // プロトコルが違えば別のもの
	)
	wantLines(t, got,
		`["tcp",1,"0.0.0.0","ssh.service",null]`,
		`["tcp",2,"0.0.0.0","ssh.socket",null]`,
		`["tcp",3,"0.0.0.0","docker-`+idA+`.scope","host-net"]`,
		`["tcp",4,"0.0.0.0","`+idB+`","cgroupfs"]`,
		`["tcp",5,"0.0.0.0","dev.service",null]`,
		`["tcp",6,"0.0.0.0","session-5.scope",null]`,
		`["tcp",7,"0.0.0.0",null,null]`,
		`["tcp",8,"0.0.0.0",null,null]`,
		`["tcp",9,"0.0.0.0",null,null]`,
		`["tcp",10,"0.0.0.0","libpod-`+idA+`.scope",null]`,
		`["tcp",8080,"192.0.2.1","docker.service",null]`,
		`["tcp",8080,"0.0.0.0","docker.service","web"]`,
		`["tcp",9090,"0.0.0.0","docker.service",null]`,
	)
}

// cgroup v2 でなければ、番号が偶然合っても名前を付けない。
func TestListenersCgroupV1(t *testing.T) {
	root, ino := cgroupTree(t, "system.slice/ssh.service")
	if err := os.Remove(filepath.Join(root, "sys/fs/cgroup/cgroup.controllers")); err != nil {
		t.Fatal(err)
	}
	wantLines(t, listeners(t, root, nil, sock("tcp", "::", 22, ino("system.slice/ssh.service"))), `["tcp",22,"::",null,null]`)
}

func TestListenersMergeAndOrder(t *testing.T) {
	got := listeners(t, t.TempDir(), nil,
		sock("tcp", "127.0.0.1", 5432, 0), sock("tcp", "::1", 5432, 0),
		sock("udp", "127.0.0.53", 53, 0),
		sock("udp", "0.0.0.0", 68, 0),
		sock("tcp", "::1", 443, 0), sock("tcp", "192.0.2.1", 443, 0), sock("tcp", "::", 443, 0), sock("tcp", "0.0.0.0", 443, 0),
		sock("tcp", "0.0.0.0", 443, 0), // SO_REUSEPORT
		sock("tcp", "0.0.0.0", 80, 0),
	)
	wantLines(t, got,
		`["tcp",80,"0.0.0.0",null,null]`,
		`["tcp",443,"0.0.0.0 :: 192.0.2.1 ::1",null,null]`,
		`["udp",68,"0.0.0.0",null,null]`,
		`["tcp",5432,"127.0.0.1 ::1",null,null]`,
		`["udp",53,"127.0.0.53",null,null]`,
	)
}

func TestListenersErrors(t *testing.T) {
	boom := errors.New("boom")
	one := []Socket{sock("tcp", "0.0.0.0", 1, 0)}
	sys := System{Root: t.TempDir(), Sockets: func() ([]Socket, error) { return one, &partialError{boom} }}
	if ls, err := Listeners(sys, nil); !IsPartial(err) || ls == nil || len(ls.Items) != 1 {
		t.Errorf("一部の失敗なら値と誤りを返す: %+v %v", ls, err)
	}
	sys.Sockets = func() ([]Socket, error) { return one, boom }
	if ls, err := Listeners(sys, nil); ls != nil || !errors.Is(err, boom) || IsPartial(err) {
		t.Errorf("失敗なら値を返さない: %+v %v", ls, err)
	}
}

// UDP だけが読めなければ TCP の分と理由を返し、TCP が読めなければ失敗にすること。
func TestBothProtos(t *testing.T) {
	boom := errors.New("boom")
	query := func(fail string) func(string, uint8, uint8) ([]Socket, error) {
		return func(name string, _, _ uint8) ([]Socket, error) {
			if name == fail {
				return nil, boom
			}
			return []Socket{sock(name, "0.0.0.0", 1, 0)}, nil
		}
	}
	if ss, err := bothProtos(query("")); err != nil || len(ss) != 2 {
		t.Errorf("両方: %v %v", ss, err)
	}
	if ss, err := bothProtos(query("udp")); !IsPartial(err) || !errors.Is(err, boom) || len(ss) != 1 || ss[0].Proto != "tcp" {
		t.Errorf("UDP の失敗: %v %v", ss, err)
	}
	if ss, err := bothProtos(query("tcp")); IsPartial(err) || !errors.Is(err, boom) || ss != nil {
		t.Errorf("TCP の失敗: %v %v", ss, err)
	}
}

// Docker の inspect から、名前の対応を作る。HostPort の無いもの(routed)と、知らない形は入れない。
func TestContainerNames(t *testing.T) {
	var in dockerInspect
	if err := json.Unmarshal([]byte(`{"Name":"/web","NetworkSettings":{"Ports":{
		"80/tcp":[{"HostIp":"0.0.0.0","HostPort":"8080"},{"HostIp":"::","HostPort":"8080"}],
		"53/udp":[{"HostIp":"127.0.0.1","HostPort":"5353"}],
		"81/tcp":[{"HostIp":"0.0.0.0","HostPort":""}],
		"82/tcp":[{"HostIp":"0.0.0.0","HostPort":"0"}],
		"83/tcp":[{"HostIp":"x","HostPort":"83"}],
		"84/tcp":null}}}`), &in); err != nil {
		t.Fatal(err)
	}
	n := &ContainerNames{byID: map[string]string{}, byPort: map[endpoint]string{}}
	n.add(idA, in)
	want := map[endpoint]string{
		{"tcp", netip.MustParseAddr("0.0.0.0"), 8080}:   "web",
		{"tcp", netip.MustParseAddr("::"), 8080}:        "web",
		{"udp", netip.MustParseAddr("127.0.0.1"), 5353}: "web",
	}
	if n.byID[idA] != "web" || len(n.byPort) != len(want) {
		t.Errorf("対応 = %+v", n)
	}
	for k, v := range want {
		if n.byPort[k] != v {
			t.Errorf("%v が無い", k)
		}
	}
}

// 以下は、カーネルの応答の解析。

func nlmsg(typ uint16, data []byte) []byte {
	b := make([]byte, 16, 16+len(data)+3)
	binary.NativeEndian.PutUint32(b, uint32(16+len(data)))
	binary.NativeEndian.PutUint16(b[4:], typ)
	b = append(b, data...)
	for len(b)%4 != 0 {
		b = append(b, 0)
	}
	return b
}

func diagMsg(family uint8, addr string, port uint16, attrs ...byte) []byte {
	b := make([]byte, diagMsgLen)
	b[0] = family
	binary.BigEndian.PutUint16(b[4:], port)
	copy(b[8:], net.ParseIP(addr).To16())
	if family == syscall.AF_INET {
		copy(b[8:], net.ParseIP(addr).To4())
	}
	return append(b, attrs...)
}

func attr(typ uint16, data []byte) []byte {
	b := make([]byte, 4)
	binary.NativeEndian.PutUint16(b, uint16(4+len(data)))
	binary.NativeEndian.PutUint16(b[2:], typ)
	b = append(b, data...)
	for len(b)%4 != 0 {
		b = append(b, 0)
	}
	return b
}

func errno(e int32) []byte { return binary.NativeEndian.AppendUint32(nil, uint32(e)) }

func TestParseDiag(t *testing.T) {
	cg := attr(diagCgroupID, binary.NativeEndian.AppendUint64(nil, 77))
	attrs := append(attr(8, []byte{1}), cg...) // 1 バイトの属性の後ろの詰め物も通る
	b := slices.Concat(
		nlmsg(sockDiagByFamily, diagMsg(syscall.AF_INET, "192.0.2.1", 443, attrs...)),
		nlmsg(sockDiagByFamily, diagMsg(syscall.AF_INET6, "2001:db8::1", 22)),
		nlmsg(sockDiagByFamily, diagMsg(syscall.AF_INET6, "::ffff:127.0.0.1", 9000)),
		nlmsg(sockDiagByFamily, diagMsg(syscall.AF_INET, "0.0.0.0", 0)), // ポートの決まっていない socket
	)
	got, done, err := parseDiag("tcp", b)
	want := []Socket{sock("tcp", "192.0.2.1", 443, 77), sock("tcp", "2001:db8::1", 22, 0), sock("tcp", "127.0.0.1", 9000, 0)}
	if err != nil || done || !slices.Equal(got, want) {
		t.Errorf("got %+v done=%v err=%v", got, done, err)
	}
	if _, done, err := parseDiag("tcp", nlmsg(syscall.NLMSG_DONE, errno(0))); !done || err != nil {
		t.Errorf("終わりの印: done=%v err=%v", done, err)
	}
}

func TestParseDiagErrors(t *testing.T) {
	short := nlmsg(sockDiagByFamily, diagMsg(syscall.AF_INET, "192.0.2.1", 1)[:40])
	badAttr := nlmsg(sockDiagByFamily, diagMsg(syscall.AF_INET, "192.0.2.1", 1, 200, 0, 21, 0))
	cases := map[string]struct {
		b    []byte
		want string
	}{
		// 診断のモジュールが無いとき。見落とすと「0 件」に見える。
		"DONE の errno":  {nlmsg(syscall.NLMSG_DONE, errno(-int32(syscall.ENOENT))), "no such file"},
		"ERROR の errno": {nlmsg(syscall.NLMSG_ERROR, append(errno(-int32(syscall.EPERM)), make([]byte, 16)...)), "not permitted"},
		"短い DONE":       {nlmsg(syscall.NLMSG_DONE, nil), "短い"},
		"短い項目":          {short, "短い"},
		"壊れた属性":         {badAttr, "属性"},
		"知らない種類":        {nlmsg(sockDiagByFamily, diagMsg(99, "192.0.2.1", 1)), "知らない"},
		"途中で切れた":        {nlmsg(sockDiagByFamily, diagMsg(syscall.AF_INET, "192.0.2.1", 1))[:30], "形が違う"},
		"空":             {nil, "空"},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			if got, done, err := parseDiag("tcp", c.b); err == nil || !strings.Contains(err.Error(), c.want) || done || got != nil {
				t.Errorf("got %v done=%v err=%v", got, done, err)
			}
		})
	}
}

// 本物のカーネルに問い合わせる。待ち受けは出て、接続した側と、相手を決めた UDP は出ないこと。
func TestListeningSocketsReal(t *testing.T) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	conn, err := net.Dial("tcp4", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = pc.Close() }()
	uc, err := net.Dial("udp4", pc.LocalAddr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = uc.Close() }()

	ss, err := listeningSockets()
	if err != nil {
		t.Fatal(err)
	}
	has := func(proto string, a net.Addr) bool {
		ap := netip.MustParseAddrPort(a.String())
		return slices.ContainsFunc(ss, func(s Socket) bool {
			return s.Proto == proto && s.Addr == ap.Addr() && s.Port == ap.Port()
		})
	}
	for _, c := range []struct {
		name, proto string
		addr        net.Addr
		want        bool
	}{
		{"TCP の待ち受け", "tcp", ln.Addr(), true},
		{"TCP の接続した側", "tcp", conn.LocalAddr(), false},
		{"UDP の待ち受け", "udp", pc.LocalAddr(), true},
		{"相手を決めた UDP", "udp", uc.LocalAddr(), false},
	} {
		if got := has(c.proto, c.addr); got != c.want {
			t.Errorf("%s: %v", c.name, got)
		}
	}
	if !slices.ContainsFunc(ss, func(s Socket) bool { return s.Cgroup != 0 }) {
		t.Error("cgroup の番号が 1 つも無い")
	}

	if ln6, err := net.Listen("tcp6", "[::1]:0"); err == nil {
		defer func() { _ = ln6.Close() }()
		if ss, err = listeningSockets(); err != nil || !has("tcp", ln6.Addr()) {
			t.Errorf("IPv6 の待ち受けが無い: %v", err)
		}
	} else if os.Getenv("CI") != "" {
		t.Errorf("CI で IPv6 が使えない: %v", err)
	}
}

// 一覧の途中の失敗を、カーネルの本物の応答で確かめる(知らないプロトコルは、診断のモジュールが無いのと同じ形で失敗する)。
func TestDiagProtoUnsupported(t *testing.T) {
	if ss, err := diagProto("x", 250, stateListen, time.Now().Add(ListenersTimeout)); err == nil {
		t.Errorf("知らないプロトコルなのに成功した: %v", ss)
	}
}
