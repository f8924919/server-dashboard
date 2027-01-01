package collect

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

// fakeSystem は、testdata/<name> を一時ディレクトリに写し、そこを根にした System を返す。
// Sleep のときに /proc/stat を stat.2 に差し替え、CPU 使用率の 2 回目の読み取りを作る。
func fakeSystem(t *testing.T, name string) (System, *[]string) {
	t.Helper()
	dir := t.TempDir()
	src := filepath.Join("testdata", name)
	err := filepath.WalkDir(src, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, path)
		dst := filepath.Join(dir, rel)
		if d.IsDir() {
			return os.MkdirAll(dst, 0o755)
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		return os.WriteFile(dst, b, 0o644)
	})
	if err != nil {
		t.Fatal(err)
	}
	proc := filepath.Join(dir, "proc")
	var statfsCalls []string
	var mu sync.Mutex // statfs は並べて呼ばれる
	sys := System{
		Root:     dir,
		Proc:     proc,
		Hostname: func() (string, error) { return "test-host", nil },
		Statfs: func(path string) (FSUsage, error) {
			mu.Lock()
			defer mu.Unlock()
			statfsCalls = append(statfsCalls, path)
			sort.Strings(statfsCalls)
			if path == "/boot" {
				// vfat などは inode の総数が 0。
				return FSUsage{TotalBytes: 1000, UsedBytes: 250}, nil
			}
			return FSUsage{TotalBytes: 1000, UsedBytes: 250, InodesTotal: 100, InodesUsed: 7}, nil
		},
		ClockMaxError: func() (int64, error) { return 1000, nil },
		Addrs:         func() (map[string][]netip.Prefix, error) { return nil, nil },
		Run: func(context.Context, string, ...string) (Output, error) {
			return Output{}, errors.New("not configured")
		},
		Sleep: func(time.Duration) {
			b, err := os.ReadFile(filepath.Join(proc, "stat.2"))
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(proc, "stat"), b, 0o644); err != nil {
				t.Fatal(err)
			}
		},
		Arch: "amd64",
	}
	return sys, &statfsCalls
}

func withNeedsRestarting(sys System, out string, code int, err error) System {
	sys.Run = func(_ context.Context, name string, args ...string) (Output, error) {
		if name != "needs-restarting" || strings.Join(args, " ") != "-r" {
			return Output{}, errors.New("unexpected command: " + name)
		}
		return Output{Stdout: out, Code: code}, err
	}
	return sys
}

const (
	outRequired  = "Core libraries or services have been updated since boot-up:\n  * kernel\n\nReboot is required to fully utilize these updates.\nMore information: https://access.redhat.com/solutions/27943\n"
	outNotNeeded = "No core libraries or services have been updated since boot-up.\nReboot should not be necessary.\n"
)

func TestCollectAlma(t *testing.T) {
	sys, statfsCalls := fakeSystem(t, "alma")
	sys = withNeedsRestarting(sys, outNotNeeded, 0, nil)

	r, err := Collect(context.Background(), sys)
	if err != nil {
		t.Fatal(err)
	}

	h := r.Host
	if h.Hostname != "test-host" || h.OS != "AlmaLinux 9.5 (Teal Serval)" || h.Kernel != "5.14.0-503.11.1.el9_5.x86_64" || h.Arch != "amd64" {
		t.Errorf("host = %+v", h)
	}
	if h.UptimeSec != 259200 {
		t.Errorf("uptime = %d", h.UptimeSec)
	}
	if h.RebootRequired == nil || *h.RebootRequired {
		t.Errorf("reboot_required = %v, want false", h.RebootRequired)
	}

	res := r.Resources
	// Δtotal = (1300+600+8500+600) − (1000+500+8000+500) = 1000、Δidle = (8500+600) − (8000+500) = 600 → 40%
	if math.Abs(res.CPUPercent-40) > 1e-9 {
		t.Errorf("cpu = %v, want 40", res.CPUPercent)
	}
	if res.Load != [3]float64{0.12, 0.20, 0.18} {
		t.Errorf("load = %v", res.Load)
	}
	if res.MemTotalBytes != 16384000*1024 || res.MemUsedBytes != (16384000-12288000)*1024 {
		t.Errorf("mem = %d / %d", res.MemUsedBytes, res.MemTotalBytes)
	}

	// ローカルの xfs/ext4 だけ。同じデバイス(253:0)の bind は短い方にまとめる。
	// tmpfs、autofs、nfs4、overlay、cifs、fuse は statfs しない。
	wantMounts := []string{"/", "/boot", "/data disk"}
	if strings.Join(*statfsCalls, ",") != strings.Join(wantMounts, ",") {
		t.Errorf("statfs した場所 = %v, want %v", *statfsCalls, wantMounts)
	}
	total, used := uint64(100), uint64(7)
	if len(res.Disks) != 3 || !reflect.DeepEqual(res.Disks[2], payload.Disk{Mount: "/data disk", TotalBytes: 1000, UsedBytes: 250, InodesTotal: &total, InodesUsed: &used}) {
		t.Errorf("disks = %+v", res.Disks)
	}
	if b := res.Disks[1]; b.Mount != "/boot" || b.InodesTotal != nil || b.InodesUsed != nil {
		t.Errorf("inode の総数が 0 なら nil: %+v", b)
	}
	if h.ClockSynced == nil || !*h.ClockSynced {
		t.Errorf("clock_synced = %v, want true", h.ClockSynced)
	}
	if !r.Network.Present || r.Network.Value == nil || len(r.Network.Value.Interfaces) != 1 {
		t.Errorf("network = %+v", r.Network)
	}
	if len(r.Errors) != 0 {
		t.Errorf("errors = %+v", r.Errors)
	}
}

func TestCollectUbuntu(t *testing.T) {
	sys, _ := fakeSystem(t, "ubuntu")
	r, err := Collect(context.Background(), sys)
	if err != nil {
		t.Fatal(err)
	}
	if r.Host.OS != "Ubuntu 24.04.1 LTS" {
		t.Errorf("os = %q", r.Host.OS)
	}
	// /var/run/reboot-required がある。
	if r.Host.RebootRequired == nil || !*r.Host.RebootRequired {
		t.Errorf("reboot_required = %v, want true", r.Host.RebootRequired)
	}
	// MemAvailable が無いときは MemFree + Buffers + Cached で近似する。
	wantUsed := uint64(8192000-(1024000+512000+2048000)) * 1024
	if r.Resources.MemUsedBytes != wantUsed {
		t.Errorf("mem used = %d, want %d", r.Resources.MemUsedBytes, wantUsed)
	}

	if err := os.Remove(filepath.Join(sys.Root, "var/run/reboot-required")); err != nil {
		t.Fatal(err)
	}
	r, err = Collect(context.Background(), sys)
	if err != nil {
		t.Fatal(err)
	}
	if r.Host.RebootRequired == nil || *r.Host.RebootRequired {
		t.Errorf("ファイルが無いとき reboot_required = %v, want false", r.Host.RebootRequired)
	}
}

func TestRebootRequiredNeedsRestarting(t *testing.T) {
	cases := []struct {
		name string
		out  string
		code int
		err  error
		want *bool
	}{
		{"必要", outRequired, 1, nil, ptr(true)},
		{"不要", outNotNeeded, 0, nil, ptr(false)},
		{"エラーで終了コード 1(文言なし)は判定しない", "Error: Cache-only enabled but no cache for 'baseos'\n", 1, nil, nil},
		{"終了コード 0 でも文言が違えば判定しない", "something else\n", 0, nil, nil},
		{"文言が必要でも終了コードが 0 なら判定しない", outRequired, 0, nil, nil},
		{"コマンドが無い", "", -1, errors.New("executable file not found"), nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sys, _ := fakeSystem(t, "alma")
			sys = withNeedsRestarting(sys, c.out, c.code, c.err)
			r, err := Collect(context.Background(), sys)
			if err != nil {
				t.Fatal(err)
			}
			got := r.Host.RebootRequired
			if (got == nil) != (c.want == nil) || (got != nil && *got != *c.want) {
				t.Fatalf("reboot_required = %v, want %v", deref(got), deref(c.want))
			}
			if c.want == nil && (len(r.Errors) != 1 || r.Errors[0].Source != "reboot") {
				t.Errorf("判定できないときは errors に reboot を書く: %+v", r.Errors)
			}
		})
	}
}

func TestCollectFailsWithoutRequiredFiles(t *testing.T) {
	sys, _ := fakeSystem(t, "alma")
	sys = withNeedsRestarting(sys, outNotNeeded, 0, nil)
	if err := os.Remove(filepath.Join(sys.Proc, "meminfo")); err != nil {
		t.Fatal(err)
	}
	if _, err := Collect(context.Background(), sys); err == nil || !strings.Contains(err.Error(), "memory") {
		t.Fatalf("meminfo が無いときは失敗する: err = %v", err)
	}
}

func TestStatfsErrorIsRecorded(t *testing.T) {
	sys, _ := fakeSystem(t, "alma")
	sys = withNeedsRestarting(sys, outNotNeeded, 0, nil)
	sys.Statfs = func(path string) (FSUsage, error) {
		if path == "/boot" {
			return FSUsage{}, errors.New("permission denied")
		}
		return FSUsage{TotalBytes: 10, UsedBytes: 5}, nil
	}
	r, err := Collect(context.Background(), sys)
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Resources.Disks) != 2 {
		t.Errorf("disks = %+v", r.Resources.Disks)
	}
	if len(r.Errors) != 1 || r.Errors[0].Source != "disks" || !strings.Contains(r.Errors[0].Message, "/boot") {
		t.Errorf("errors = %+v", r.Errors)
	}
}

// 覆われて見えないディスクは送らない。覆った側の容量になり、上が NFS なら読まないはずの所を読むため。
func TestHiddenMountsAreSkipped(t *testing.T) {
	const root = "20 1 253:0 / / rw - xfs /dev/root rw\n"
	cases := []struct {
		name, mounts string
		want         []string
	}{
		{"同じ場所にローカルのディスクを重ねた", "30 20 8:1 / /srv/m rw - ext4 /dev/sdb1 rw\n31 30 8:2 / /srv/m rw - ext4 /dev/sdc1 rw\n", []string{"/", "/srv/m"}},
		{"上が NFS", "30 20 8:1 / /home rw - xfs /dev/sdb1 rw\n31 30 0:50 / /home rw - nfs4 host:/home rw\n", []string{"/"}},
		{"上が tmpfs", "30 20 8:1 / /srv/m rw - ext4 /dev/sdb1 rw\n31 30 0:51 / /srv/m rw - tmpfs tmpfs rw\n", []string{"/"}},
		{"親のディレクトリを覆った", "30 20 8:1 / /srv/m/sub rw - ext4 /dev/sdb1 rw\n31 20 0:51 / /srv/m rw - tmpfs tmpfs rw\n", []string{"/"}},
		{"覆った中に、同じ場所でマウントし直した", "30 20 8:1 / /srv/m/sub rw - ext4 /dev/sdb1 rw\n31 20 0:51 / /srv/m rw - tmpfs tmpfs rw\n32 31 8:2 / /srv/m/sub rw - ext4 /dev/sdc1 rw\n", []string{"/", "/srv/m/sub"}},
		{"隠れたデバイスが、別の場所で見えている", "30 20 8:1 / /a rw - ext4 /dev/sdb1 rw\n31 30 0:51 / /a rw - tmpfs tmpfs rw\n32 20 8:1 / /longer rw - ext4 /dev/sdb1 rw\n", []string{"/", "/longer"}},
		// systemd の ProtectHome=read-only は、/home を自分自身の上に読み取り専用で重ねる
		{"自分自身を重ねた", "30 20 8:1 / /home rw - ext4 /dev/sdb1 rw\n31 30 8:1 / /home ro - ext4 /dev/sdb1 rw\n", []string{"/", "/home"}},
		{"名前の頭が同じだけの場所", "30 20 8:1 / /data2 rw - ext4 /dev/sdb1 rw\n31 20 0:51 / /data rw - tmpfs tmpfs rw\n", []string{"/", "/data2"}},
		{"autofs が同じ場所にローカルのディスクをマウントした", "30 20 0:45 / /mnt/a rw - autofs systemd-1 rw\n31 30 8:1 / /mnt/a rw - ext4 /dev/sdb1 rw\n", []string{"/", "/mnt/a"}},
		{"入れ子", "30 20 8:1 / /srv rw - ext4 /dev/sdb1 rw\n31 30 8:2 / /srv/m rw - ext4 /dev/sdc1 rw\n", []string{"/", "/srv", "/srv/m"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sys, calls := fakeSystem(t, "alma")
			if err := os.WriteFile(filepath.Join(sys.Proc, "self/mountinfo"), []byte(root+c.mounts), 0o644); err != nil {
				t.Fatal(err)
			}
			disks, errs, err := readDisks(context.Background(), sys)
			if err != nil || errs != nil {
				t.Fatal(err, errs)
			}
			got := []string{}
			for _, d := range disks {
				got = append(got, d.Mount)
			}
			if !reflect.DeepEqual(got, c.want) || !reflect.DeepEqual(*calls, c.want) {
				t.Errorf("disks = %v, statfs = %v, want %v", got, *calls, c.want)
			}
		})
	}
}

// 根のマウントが重なっていても、根が見つからなくても、ディスクを黙って落とさない。
func TestVisibleRoot(t *testing.T) {
	m := func(id, parent, mount string) mountEntry { return mountEntry{id: id, parent: parent, mount: mount} }
	got := visible([]mountEntry{m("1", "1", "/"), m("2", "1", "/"), m("3", "2", "/boot")})
	if want := map[string]bool{"1": false, "2": true, "3": true}; !reflect.DeepEqual(got, want) {
		t.Errorf("根に重ねた: %v, want %v", got, want)
	}
	got = visible([]mountEntry{m("5", "4", "/srv"), m("6", "5", "/srv/m")})
	if !got["5"] || !got["6"] {
		t.Errorf("根が無ければ、見えるものとして扱う: %v", got)
	}
}

func TestUnescapeMount(t *testing.T) {
	cases := map[string]string{
		`/plain`:         "/plain",
		`/data\040disk`:  "/data disk",
		`/tab\011here`:   "/tab\there",
		`/back\134slash`: `/back\slash`,
		`/short\04`:      `/short\04`,
		`/not\999octal`:  `/not\999octal`,
	}
	for in, want := range cases {
		if got := unescapeMount(in); got != want {
			t.Errorf("unescapeMount(%q) = %q, want %q", in, got, want)
		}
	}
}

func ptr[T any](v T) *T { return &v }

func deref(b *bool) any {
	if b == nil {
		return nil
	}
	return *b
}

// 実機(AlmaLinux 9)の出力。単体の needs-restarting(dnf-utils)が無く、dnf のプラグイン版だけがある。
const outNotNeededJa = "起動以降にアップデートされたコアライブラリーまたはサービスはありません。\n再起動な必要ありません。\n"

func TestNeedsRestartingFallsBackToDnfPlugin(t *testing.T) {
	sys, _ := fakeSystem(t, "alma")
	var calls []string
	sys.Run = func(_ context.Context, name string, args ...string) (Output, error) {
		calls = append(calls, name+" "+strings.Join(args, " "))
		switch name + " " + strings.Join(args, " ") {
		case "dnf needs-restarting -r":
			return Output{Stdout: outNotNeeded}, nil
		default:
			return Output{}, fmt.Errorf("exec: %q: %w", name, exec.ErrNotFound)
		}
	}
	r, err := Collect(context.Background(), sys)
	if err != nil {
		t.Fatal(err)
	}
	if r.Host.RebootRequired == nil || *r.Host.RebootRequired {
		t.Fatalf("reboot_required = %v, want false(calls = %v)", deref(r.Host.RebootRequired), calls)
	}
	if len(r.Errors) != 0 {
		t.Errorf("errors = %+v", r.Errors)
	}
}

func TestNeedsRestartingOtherErrorDoesNotFallBack(t *testing.T) {
	sys, _ := fakeSystem(t, "alma")
	var calls int
	sys.Run = func(context.Context, string, ...string) (Output, error) {
		calls++
		return Output{}, errors.New("permission denied")
	}
	r, err := Collect(context.Background(), sys)
	if err != nil {
		t.Fatal(err)
	}
	if r.Host.RebootRequired != nil || calls != 1 {
		t.Errorf("reboot_required = %v, calls = %d", deref(r.Host.RebootRequired), calls)
	}
}

func TestNeedsRestartingLocalizedOutputIsUnknown(t *testing.T) {
	sys, _ := fakeSystem(t, "alma")
	sys = withNeedsRestarting(sys, outNotNeededJa, 0, nil)
	r, err := Collect(context.Background(), sys)
	if err != nil {
		t.Fatal(err)
	}
	if r.Host.RebootRequired != nil {
		t.Errorf("英語以外の文言は判定しない: %v", deref(r.Host.RebootRequired))
	}
}

// 本番の run は、文言を英語に固定するため LC_ALL=C と LANG=C で実行する。
func TestRunForcesCLocale(t *testing.T) {
	t.Setenv("LANG", "ja_JP.UTF-8")
	t.Setenv("LC_ALL", "ja_JP.UTF-8")
	t.Setenv("LC_MESSAGES", "ja_JP.UTF-8")
	res, err := run(context.Background(), "sh", "-c", `printf '%s|%s|%s' "$LC_ALL" "$LANG" "$LC_MESSAGES"`)
	if err != nil || res.Code != 0 {
		t.Fatalf("code = %d, err = %v", res.Code, err)
	}
	if res.Stdout != "C|C|" {
		t.Errorf("env = %q, want C|C|", res.Stdout)
	}
}

func TestRunKeepsStderrAndExitCode(t *testing.T) {
	res, err := run(context.Background(), "sh", "-c", `echo out; echo "E: boom" >&2; exit 3`)
	if err != nil {
		t.Fatal(err)
	}
	if res.Code != 3 || res.Stdout != "out\n" || FirstLine(res.Stderr) != "E: boom" {
		t.Errorf("res = %+v", res)
	}
}

func TestRunReportsDeadline(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, err := run(ctx, "sleep", "5")
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("err = %v, want DeadlineExceeded", err)
	}
}

func TestRunReportsNotFound(t *testing.T) {
	_, err := run(context.Background(), "server-agent-no-such-command")
	if !errors.Is(err, exec.ErrNotFound) {
		t.Errorf("err = %v, want exec.ErrNotFound", err)
	}
}

func TestStatfsWithinTimesOut(t *testing.T) {
	block := make(chan struct{})
	defer close(block)
	f := statfsWithin(20*time.Millisecond, func(string) (FSUsage, error) {
		<-block
		return FSUsage{}, nil
	})
	if _, err := f("/"); err == nil || !strings.Contains(err.Error(), "終わらなかった") {
		t.Errorf("err = %v", err)
	}
	ok := statfsWithin(time.Second, func(string) (FSUsage, error) { return FSUsage{TotalBytes: 10, UsedBytes: 4}, nil })
	if u, err := ok("/"); err != nil || u.TotalBytes != 10 || u.UsedBytes != 4 {
		t.Errorf("= %+v %v", u, err)
	}
}

// 締め切りで止めたコマンドの子が、出力を開いたまま残っても、CommandWaitDelay の後には戻る。
func TestRunDoesNotWaitForOrphans(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := run(ctx, "sh", "-c", "sleep 15 & wait")
	if err == nil || !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("err = %v", err)
	}
	if d := time.Since(start); d > CommandWaitDelay+3*time.Second {
		t.Errorf("%v 掛かった", d)
	}
}
