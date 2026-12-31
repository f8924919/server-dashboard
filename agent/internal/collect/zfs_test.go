package collect

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

// TrueNAS の形: 起動ディスクのプールのマウント先は none、データのプールは /mnt の下。
// アプリのデータセット(/mnt/.ix-apps)は、プールのマウント先より短いことがある。
const nasMounts = `30 1 0:28 / / rw,relatime shared:1 - zfs boot-pool/ROOT/25.10.8 rw
31 30 0:29 / /var/log rw - zfs boot-pool/ROOT/25.10.8/var/log rw
40 30 0:40 / /mnt/tank rw,noatime shared:2 - zfs tank rw,xattr,nfs4acl
41 30 0:41 / /mnt/ix rw - zfs tank/ix-apps rw
42 40 0:42 / /mnt/tank/my\040data rw - zfs tank/my\040data rw
43 40 0:43 / /mnt/tank/.zfs/snapshot/a ro - zfs tank@a ro
50 30 8:1 / /boot/efi rw - vfat /dev/sda1 rw
`

type zfsReply struct {
	out Output
	err error
}

func okReply(line string) zfsReply { return zfsReply{out: Output{Stdout: line}} }

func write(t *testing.T, path, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

// nasSystem は、zfs コマンドと、プールの状態のある System を返す。
func nasSystem(t *testing.T, states map[string]string, replies map[string]zfsReply) (System, *[]string) {
	t.Helper()
	sys, statfsCalls := fakeSystem(t, "ubuntu")
	write(t, filepath.Join(sys.Proc, "self/mountinfo"), nasMounts)
	for name, state := range states {
		write(t, filepath.Join(sys.Proc, "spl/kstat/zfs", name, "state"), state)
	}
	write(t, filepath.Join(sys.Proc, "spl/kstat/zfs/arcstats"), "9 1 0x01 1 1\nname type data\nc_min 4 1048576\nsize 4 3145728\n")
	sys.HasCommand = func(name string) bool { return name == "zfs" }
	sys.Run = func(_ context.Context, name string, args ...string) (Output, error) {
		pool, ok := strings.CutPrefix(strings.Join(args, " "), "list -Hp -d 0 -o name,used,available,mountpoint ")
		r, found := replies[pool]
		if name != "zfs" || !ok || !found {
			t.Errorf("想定しないコマンド: %s %v", name, args)
			return Output{}, errors.New("unexpected")
		}
		return r.out, r.err
	}
	return sys, statfsCalls
}

const (
	bootLine = "boot-pool\t26\t408\tnone\n"
	tankLine = "tank\t976\t472\t/mnt/tank\n"
)

func bothOnline() map[string]string {
	return map[string]string{"boot-pool": "ONLINE\n", "tank": "ONLINE\n"}
}

func mountsOf(disks []payload.Disk) []string {
	out := []string{}
	for _, d := range disks {
		out = append(out, d.Mount)
	}
	return out
}

func TestZFSDisksPerPool(t *testing.T) {
	sys, statfsCalls := nasSystem(t, bothOnline(), map[string]zfsReply{"boot-pool": okReply(bootLine), "tank": okReply(tankLine)})
	disks, errs, err := readDisks(context.Background(), sys)
	if err != nil || len(errs) != 0 {
		t.Fatal(err, errs)
	}
	total, used := uint64(100), uint64(7) // 偽の statfs の inode
	want := []payload.Disk{
		{Mount: "/", UsedBytes: 26, TotalBytes: 434},
		{Mount: "/boot/efi", UsedBytes: 250, TotalBytes: 1000, InodesTotal: &total, InodesUsed: &used},
		{Mount: "/mnt/tank", UsedBytes: 976, TotalBytes: 1448},
	}
	if !reflect.DeepEqual(disks, want) {
		t.Errorf("disks = %+v", disks)
	}
	if !reflect.DeepEqual(*statfsCalls, []string{"/boot/efi"}) {
		t.Errorf("ZFS のマウントを statfs で読んではいけない: %v", *statfsCalls)
	}
}

func TestZFSDiskNames(t *testing.T) {
	for _, c := range []struct{ mountpoint, want string }{
		{"/mnt/tank", "/mnt/tank"}, {"none", "tank"}, {"legacy", "tank"}, {"-", "tank"}, {"/", "tank"},
	} {
		sys, _ := nasSystem(t, bothOnline(), map[string]zfsReply{
			"boot-pool": okReply("boot-pool\t1\t1\t/boot-pool\n"), "tank": okReply("tank\t1\t1\t" + c.mountpoint + "\n"),
		})
		disks, _, _ := readDisks(context.Background(), sys)
		if got := mountsOf(disks); len(got) != 3 || got[0] != "/" || got[2] != c.want {
			t.Errorf("%s: %v", c.mountpoint, got)
		}
	}
}

// 取れなかったプールは、statfs の値に戻さず、理由を disks に書く(通知が誤って解消にならないように)。
func TestZFSDisksFailure(t *testing.T) {
	for _, c := range []struct {
		name  string
		reply zfsReply
	}{
		{"終了コードが 1", zfsReply{out: Output{Code: 1, Stderr: "cannot open 'tank': pool I/O is currently suspended\n"}}},
		{"終了コードが 1 で行はある", zfsReply{out: Output{Code: 1, Stdout: tankLine}}},
		{"成功なのに行が無い", okReply("")},
		{"別のプールの行", okReply("other\t1\t1\t/other\n")},
		{"行が多い", okReply(tankLine + tankLine)},
		{"used を読めない", okReply("tank\t-\t472\t/mnt/tank\n")},
		{"available を読めない", okReply("tank\t976\t4.72T\t/mnt/tank\n")},
		{"列が足りない", okReply("tank\t976\t472\n")},
		{"実行できない", zfsReply{err: errors.New("boom")}},
	} {
		t.Run(c.name, func(t *testing.T) {
			sys, _ := nasSystem(t, bothOnline(), map[string]zfsReply{"boot-pool": okReply(bootLine), "tank": c.reply})
			disks, errs, err := readDisks(context.Background(), sys)
			if err != nil {
				t.Fatal(err)
			}
			if got := mountsOf(disks); !reflect.DeepEqual(got, []string{"/", "/boot/efi"}) {
				t.Errorf("読めた分だけを送る: %v", got)
			}
			if len(errs) != 1 || errs[0].Source != "disks" || !strings.Contains(errs[0].Message, "tank") {
				t.Errorf("errs = %+v", errs)
			}
		})
	}
}

// マウントだけにあるプール(状態の一覧から消えた)と、マウントの無いプールも読む。
func TestZFSDisksPoolUnion(t *testing.T) {
	sys, _ := nasSystem(t, map[string]string{"boot-pool": "ONLINE", "spare": "ONLINE"}, map[string]zfsReply{
		"boot-pool": okReply(bootLine), "tank": {out: Output{Code: 1}}, "spare": okReply("spare\t1\t2\tnone\n"),
	})
	disks, errs, _ := readDisks(context.Background(), sys)
	if got := mountsOf(disks); !reflect.DeepEqual(got, []string{"/", "/boot/efi", "spare"}) {
		t.Errorf("disks = %v", got)
	}
	if len(errs) != 1 || !strings.Contains(errs[0].Message, "tank") {
		t.Errorf("errs = %+v", errs)
	}
}

// 止めても終わらないコマンドは見切り、ほかの値を送る。
func TestRunWithinGivesUp(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	sys := System{Run: func(context.Context, string, ...string) (Output, error) {
		<-release
		return Output{}, nil
	}}
	start := time.Now()
	_, err := runWithin(context.Background(), sys, 10*time.Millisecond, "zfs", "list")
	if err == nil || time.Since(start) > zfsKillGrace+3*time.Second {
		t.Errorf("err = %v, %v", err, time.Since(start))
	}
}

// 止めたら終わったコマンドは、その理由を返す。
func TestRunWithinPassesDeadline(t *testing.T) {
	sys := System{Run: func(ctx context.Context, _ string, _ ...string) (Output, error) {
		<-ctx.Done()
		return Output{}, errors.New("止められた")
	}}
	if _, err := runWithin(context.Background(), sys, 10*time.Millisecond, "zfs"); err == nil || err.Error() != "止められた" {
		t.Errorf("err = %v", err)
	}
}

// zfs コマンドが無ければ、今までどおりマウントごとに読み、プールの状態は送らない(LXC の中など)。
func TestZFSWithoutCommand(t *testing.T) {
	sys, _ := nasSystem(t, bothOnline(), nil)
	sys.HasCommand = func(string) bool { return false }
	disks, errs, err := readDisks(context.Background(), sys)
	if err != nil || len(errs) != 0 || len(disks) != 7 {
		t.Errorf("disks = %v, %v, %v", mountsOf(disks), errs, err)
	}
	if _, err := ZFSPools(sys); !errors.Is(err, ErrNoZFS) {
		t.Errorf("err = %v", err)
	}
}

func TestZFSPools(t *testing.T) {
	sys, _ := nasSystem(t, map[string]string{"boot-pool": "ONLINE\n", "tank": "DEGRADED\n", "$import": "ONLINE\n"}, nil)
	got, err := ZFSPools(sys)
	want := &payload.ZFSPools{Items: []payload.ZFSPool{{Name: "boot-pool", State: "ONLINE"}, {Name: "tank", State: "DEGRADED"}}}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v, %v", got, err)
	}
}

func TestZFSPoolsPartial(t *testing.T) {
	sys, _ := nasSystem(t, map[string]string{"boot-pool": "ONLINE\n", "tank": "\n"}, nil)
	if err := os.Mkdir(filepath.Join(sys.Proc, "spl/kstat/zfs/gone"), 0o755); err != nil {
		t.Fatal(err)
	}
	got, err := ZFSPools(sys)
	if !IsPartial(err) || got == nil || len(got.Items) != 1 || got.Items[0].Name != "boot-pool" {
		t.Fatalf("got %+v, %v", got, err)
	}
	if m := err.Error(); !strings.Contains(m, "tank") || !strings.Contains(m, "gone") {
		t.Errorf("理由にプールの名前が要る: %v", m)
	}

	sys, _ = nasSystem(t, map[string]string{"tank": ""}, nil)
	if got, err := ZFSPools(sys); got != nil || err == nil || IsPartial(err) {
		t.Errorf("全部読めなければ失敗: %+v, %v", got, err)
	}
}

func TestZFSPoolsNone(t *testing.T) {
	sys, _ := nasSystem(t, nil, nil)
	if got, err := ZFSPools(sys); err != nil || got == nil || got.Items == nil || len(got.Items) != 0 {
		t.Errorf("プールが無ければ空の一覧: %+v, %v", got, err)
	}
	sys, _ = fakeSystem(t, "ubuntu")
	sys.HasCommand = func(string) bool { return true }
	if _, err := ZFSPools(sys); !errors.Is(err, ErrNoZFS) {
		t.Errorf("モジュールが無ければ省略: %v", err)
	}
}

func TestMemoryWithoutARC(t *testing.T) {
	sys, _ := fakeSystem(t, "ubuntu")
	sys.HasCommand = func(name string) bool { return name == "zfs" }
	base, err := readMemory(sys)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name, text string
		want       uint64
	}{
		{"空けられる分を引く", "c_min 4 1048576\nsize 4 3145728\n", base.used - 2097152},
		{"下限より小さい", "c_min 4 3145728\nsize 4 1048576\n", base.used},
		{"使用量より大きい", "c_min 4 0\nsize 4 999999999999999\n", 0},
		{"c_min が無い", "size 4 3145728\n", base.used},
		{"size が無い", "c_min 4 1048576\n", base.used},
		{"似た名前の行", "c_min 4 1048576\nsize 4 3145728\nhdr_size 4 9\n", base.used - 2097152},
	} {
		write(t, filepath.Join(sys.Proc, "spl/kstat/zfs/arcstats"), c.text)
		if m, err := readMemory(sys); err != nil || m.used != c.want || m.total != base.total {
			t.Errorf("%s: used = %d、want %d(%v)", c.name, m.used, c.want, err)
		}
	}
}

// LXC の中では、ホスト全体の ARC が見える。zfs コマンドが無ければ、メモリの値を変えない。
func TestMemoryKeepsARCWithoutCommand(t *testing.T) {
	sys, _ := fakeSystem(t, "ubuntu")
	base, err := readMemory(sys)
	if err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(sys.Proc, "spl/kstat/zfs/arcstats"), "c_min 4 1073741824\nsize 4 34359738368\n")
	for name, has := range map[string]func(string) bool{"無い": func(string) bool { return false }, "分からない": nil} {
		sys.HasCommand = has
		if m, err := readMemory(sys); err != nil || m.used != base.used {
			t.Errorf("zfs コマンドが%s: used = %d、want %d(%v)", name, m.used, base.used, err)
		}
	}
}

func TestTrueNASHost(t *testing.T) {
	for _, c := range []struct {
		version string
		midclt  bool
		want    string
	}{
		{"25.10.8\n", true, "TrueNAS 25.10.8"},
		{"25.10.0-BETA.1", true, "TrueNAS 25.10.0-BETA.1"},
		{"25.10.8", false, ""},
		{"12 (bookworm)", true, ""},
		{"25.10.8\n<b>", true, ""},
		{"", true, ""},
	} {
		sys, _ := nasSystem(t, bothOnline(), map[string]zfsReply{"boot-pool": okReply(bootLine), "tank": okReply(tankLine)})
		sys.HasCommand = func(name string) bool { return name == "zfs" || (c.midclt && name == "midclt") }
		if c.version != "" {
			write(t, filepath.Join(sys.Root, "etc/version"), c.version)
		}
		r, err := Collect(context.Background(), sys)
		if err != nil {
			t.Fatal(err)
		}
		if c.want == "" {
			if strings.HasPrefix(r.Host.OS, "TrueNAS") || r.Host.RebootRequired == nil {
				t.Errorf("%+v: TrueNAS とみなしてはいけない: %+v", c, r.Host)
			}
			continue
		}
		if r.Host.OS != c.want || r.Host.RebootRequired != nil || len(r.Errors) != 0 {
			t.Errorf("%+v: %+v %+v", c, r.Host, r.Errors)
		}
	}
}
