// Package collect は、ホストの情報とリソースを /etc と /proc から集める。
// 読むファイルの根と、外部のコマンド・statfs・待ち時間は System で差し替えられる(テストのため)。
package collect

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

// System は、集めるときに触る外部のもの。
type System struct {
	// Root は /etc や /var を読むときの根。本番は "/"。
	Root string
	// Proc は /proc の場所。本番は "/proc"。
	Proc string
	// Hostname は、ホスト名を返す。
	Hostname func() (string, error)
	// Statfs は、マウントの容量と inode を返す。複数の goroutine から同時に呼ばれる。
	Statfs func(path string) (FSUsage, error)
	// ClockMaxError は、カーネルの時計の誤差の上限(マイクロ秒)を返す。
	ClockMaxError func() (int64, error)
	// Addrs は、インターフェースの名前ごとの IP アドレスを返す。
	Addrs func() (map[string][]netip.Prefix, error)
	// Sockets は、待ち受けている socket を返す。UDP だけが読めなければ、TCP の分と partialError を返す。
	Sockets func() ([]Socket, error)
	// Run は、コマンドを C ロケールで実行する。終了コードが 0 でなくても err は nil で、Output に入る。
	// 実行できなかった(見つからない、締め切りを過ぎた)ときは err を返す。
	Run func(ctx context.Context, name string, args ...string) (Output, error)
	// HasCommand は、コマンドが PATH にあるかを返す。
	HasCommand func(name string) bool
	// Sleep は、CPU 使用率の 2 回の読み取りの間に待つ。
	Sleep func(time.Duration)
	// Arch は、CPU のアーキテクチャ。
	Arch string
}

// Real は、本番の System を返す。
func Real() System {
	return System{
		Root:          "/",
		Proc:          "/proc",
		Hostname:      os.Hostname,
		Statfs:        statfsWithin(statfsTimeout, statfs),
		ClockMaxError: clockMaxError,
		Addrs:         interfaceAddrs,
		Sockets:       listeningSockets,
		Run:           run,
		HasCommand:    hasCommand,
		Sleep:         time.Sleep,
		Arch:          runtime.GOARCH,
	}
}

func hasCommand(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}

// statfsTimeout は、1 つのマウントの statfs の締め切り。
// ローカルのファイルシステムだけを読むが、壊れたデバイスなどで固まっても、ほかの値は送るため。
const statfsTimeout = 5 * time.Second

// statfsWithin は、f が d までに終わらなければ誤りを返す。
// 固まった呼び出しは止められない。カーネルの中で割り込めずに待つものは SIGKILL でも消えないので、
// 送った後もプロセスが残り、起動のたびに 1 つずつ増える(agent/README.md の「注意」)。
func statfsWithin(d time.Duration, f func(string) (FSUsage, error)) func(string) (FSUsage, error) {
	return func(path string) (FSUsage, error) {
		type result struct {
			usage FSUsage
			err   error
		}
		ch := make(chan result, 1)
		go func() {
			u, err := f(path)
			ch <- result{u, err}
		}()
		timer := time.NewTimer(d)
		defer timer.Stop()
		select {
		case r := <-ch:
			return r.usage, r.err
		case <-timer.C:
			return FSUsage{}, fmt.Errorf("statfs が %v で終わらなかった", d)
		}
	}
}

// FSUsage は、ファイルシステムの容量と inode。inode の総数を持たないものでは InodesTotal が 0。
type FSUsage struct {
	TotalBytes, UsedBytes   uint64
	InodesTotal, InodesUsed uint64
}

func statfs(path string) (FSUsage, error) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return FSUsage{}, err
	}
	bsize := uint64(st.Bsize)
	return FSUsage{
		TotalBytes:  st.Blocks * bsize,
		UsedBytes:   (st.Blocks - st.Bfree) * bsize,
		InodesTotal: st.Files,
		InodesUsed:  st.Files - st.Ffree,
	}, nil
}

// cLocaleEnv は、今の環境からロケールの変数を除き、C ロケールに固定した環境を返す。
// 文言で判定するコマンド(needs-restarting)の出力を、サーバーの言語設定によらず英語にするため。
func cLocaleEnv() []string {
	var env []string
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		if k == "LANG" || k == "LANGUAGE" || strings.HasPrefix(k, "LC_") {
			continue
		}
		env = append(env, kv)
	}
	return append(env, "LC_ALL=C", "LANG=C")
}

// Output は、コマンドの結果。
type Output struct {
	Stdout string
	// Stderr は、失敗の理由を errors に書くために使う。長ければ先頭だけを残す。
	Stderr string
	Code   int
}

// FirstLine は、s の空でない最初の行を返す。
func FirstLine(s string) string {
	for line := range strings.SplitSeq(s, "\n") {
		if t := strings.TrimSpace(line); t != "" {
			return t
		}
	}
	return ""
}

const maxStderr = 4096

// CommandWaitDelay は、締め切りで止めたコマンドの出力が閉じるのを待つ時間。
const CommandWaitDelay = 5 * time.Second

func run(ctx context.Context, name string, args ...string) (Output, error) {
	var out, stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = cLocaleEnv()
	cmd.Stdout = &out
	cmd.Stderr = &stderr
	// 子プロセスが出力を開いたまま残っても、締め切りの後いつまでも待たない。
	cmd.WaitDelay = CommandWaitDelay
	err := cmd.Run()
	if ctx.Err() != nil {
		return Output{}, fmt.Errorf("%s が締め切りまでに終わらなかった: %w", name, ctx.Err())
	}
	errText := stderr.String()
	if len(errText) > maxStderr {
		errText = errText[:maxStderr]
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return Output{Stdout: out.String(), Stderr: errText, Code: exitErr.ExitCode()}, nil
	}
	if err != nil {
		return Output{}, err
	}
	return Output{Stdout: out.String(), Stderr: errText}, nil
}

// Result は、集めた値と、集められなかったことの記録。
type Result struct {
	Host      payload.Host
	Resources payload.Resources
	Network   payload.NetworkField
	Errors    []payload.CollectError
}

// Collect は、host と resources を集める。必須の値が読めなければ err を返す(送らずに失敗で終わるため)。
func Collect(ctx context.Context, sys System) (Result, error) {
	var r Result
	var err error

	osr, err := readOSRelease(sys)
	if err != nil {
		return r, fmt.Errorf("os-release: %w", err)
	}
	r.Host.OS = osr.prettyName()
	nas := trueNAS(sys)
	if nas != "" {
		r.Host.OS = nas
	}
	r.Host.Arch = sys.Arch

	if r.Host.Hostname, err = sys.Hostname(); err != nil {
		return r, fmt.Errorf("hostname: %w", err)
	}
	kernel, err := os.ReadFile(filepath.Join(sys.Proc, "sys/kernel/osrelease"))
	if err != nil {
		return r, fmt.Errorf("kernel: %w", err)
	}
	r.Host.Kernel = strings.TrimSpace(string(kernel))
	if r.Host.UptimeSec, err = readUptime(sys); err != nil {
		return r, fmt.Errorf("uptime: %w", err)
	}
	// 通信量の平均は uptime の差で割るので、累計は uptime の直後に読む(docs/spec/ingest-api.md)。
	r.Network.Present = true
	if r.Network.Value, err = Interfaces(sys); err != nil {
		r.Errors = append(r.Errors, payload.CollectError{Source: "network", Message: err.Error()})
	}
	if r.Host.ClockSynced, err = clockSynced(sys); err != nil {
		r.Errors = append(r.Errors, payload.CollectError{Source: "clock", Message: err.Error()})
	}

	// TrueNAS は apt で更新しないので、Debian の見分け方では常に「不要」になる。不明(null)のままにする。
	if nas == "" {
		reboot, rerr := rebootRequired(ctx, sys, osr)
		r.Host.RebootRequired = reboot
		if rerr != nil {
			r.Errors = append(r.Errors, payload.CollectError{Source: "reboot", Message: rerr.Error()})
		}
	}

	if r.Resources.CPUPercent, err = cpuPercent(sys); err != nil {
		return r, fmt.Errorf("cpu: %w", err)
	}
	if r.Resources.Load, err = readLoad(sys); err != nil {
		return r, fmt.Errorf("load: %w", err)
	}
	mem, err := readMemory(sys)
	if err != nil {
		return r, fmt.Errorf("memory: %w", err)
	}
	r.Resources.MemTotalBytes, r.Resources.MemUsedBytes = mem.total, mem.used
	r.Resources.SwapTotalBytes, r.Resources.SwapUsedBytes = mem.swapTotal, mem.swapUsed
	disks, derrs, err := readDisks(ctx, sys)
	if err != nil {
		return r, fmt.Errorf("disks: %w", err)
	}
	r.Resources.Disks = disks
	r.Errors = append(r.Errors, derrs...)
	return r, nil
}

// --- os-release ---

type osRelease map[string]string

func readOSRelease(sys System) (osRelease, error) {
	b, err := os.ReadFile(filepath.Join(sys.Root, "etc/os-release"))
	if err != nil {
		return nil, err
	}
	out := osRelease{}
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		if uq, err := strconv.Unquote(v); err == nil {
			v = uq
		} else {
			v = strings.Trim(v, `'"`)
		}
		out[k] = v
	}
	return out, sc.Err()
}

func (o osRelease) prettyName() string {
	if v := o["PRETTY_NAME"]; v != "" {
		return v
	}
	return strings.TrimSpace(o["NAME"] + " " + o["VERSION_ID"])
}

type family int

const (
	familyUnknown family = iota
	familyDebian
	familyRHEL
)

func (o osRelease) family() family {
	ids := append([]string{o["ID"]}, strings.Fields(o["ID_LIKE"])...)
	for _, id := range ids {
		switch id {
		case "debian", "ubuntu":
			return familyDebian
		case "rhel", "fedora", "centos", "almalinux", "rocky", "ol":
			return familyRHEL
		}
	}
	return familyUnknown
}

// --- reboot ---

const (
	// 普段は 1 秒ほどだが、起動の直後など rpm のデータベース(数百 MB)がメモリに無いときは、
	// 初回の読み込みで 10 秒を超えた(VPS で観測)。再起動の後こそ判定が要るので、余裕を持たせる。
	needsRestartingTimeout = 30 * time.Second
	msgRebootRequired      = "Reboot is required"
	msgRebootNotNecessary  = "Reboot should not be necessary"
)

// rebootRequired は、判定できたときだけ true/false を返す。判定できなければ nil と理由。
func rebootRequired(ctx context.Context, sys System, osr osRelease) (*bool, error) {
	yes, no := true, false
	switch osr.family() {
	case familyDebian:
		_, err := os.Stat(filepath.Join(sys.Root, "var/run/reboot-required"))
		switch {
		case err == nil:
			return &yes, nil
		case errors.Is(err, os.ErrNotExist):
			return &no, nil
		default:
			return nil, err
		}
	case familyRHEL:
		ctx, cancel := context.WithTimeout(ctx, needsRestartingTimeout)
		defer cancel()
		// 単体の needs-restarting(dnf-utils)が無ければ、dnf のプラグイン版(dnf-plugins-core)を使う。
		res, err := sys.Run(ctx, "needs-restarting", "-r")
		if errors.Is(err, exec.ErrNotFound) {
			res, err = sys.Run(ctx, "dnf", "needs-restarting", "-r")
		}
		out, code := res.Stdout, res.Code
		if err != nil {
			return nil, fmt.Errorf("needs-restarting を実行できない: %w", err)
		}
		// needs-restarting はエラーのときも 1 を返すので、文言も合うときだけ判定する。
		switch {
		case code == 1 && strings.Contains(out, msgRebootRequired):
			return &yes, nil
		case code == 0 && strings.Contains(out, msgRebootNotNecessary):
			return &no, nil
		default:
			first, _, _ := strings.Cut(strings.TrimSpace(out), "\n")
			return nil, fmt.Errorf("needs-restarting の結果を判定できない(終了コード %d): %s", code, first)
		}
	default:
		return nil, fmt.Errorf("この OS(ID=%s)では判定しない", osr["ID"])
	}
}

// --- uptime, load, memory ---

func readUptime(sys System) (uint64, error) {
	b, err := os.ReadFile(filepath.Join(sys.Proc, "uptime"))
	if err != nil {
		return 0, err
	}
	fields := strings.Fields(string(b))
	if len(fields) < 1 {
		return 0, errors.New("形が違う")
	}
	v, err := strconv.ParseFloat(fields[0], 64)
	if err != nil || v < 0 {
		return 0, fmt.Errorf("形が違う: %q", fields[0])
	}
	return uint64(v), nil
}

func readLoad(sys System) ([3]float64, error) {
	var out [3]float64
	b, err := os.ReadFile(filepath.Join(sys.Proc, "loadavg"))
	if err != nil {
		return out, err
	}
	fields := strings.Fields(string(b))
	if len(fields) < 3 {
		return out, errors.New("形が違う")
	}
	for i := range out {
		if out[i], err = strconv.ParseFloat(fields[i], 64); err != nil {
			return out, fmt.Errorf("形が違う: %w", err)
		}
	}
	return out, nil
}

// memory は、メモリとスワップ(バイト)。スワップの行が無ければ nil。
type memory struct {
	total, used         uint64
	swapTotal, swapUsed *uint64
}

func readMemory(sys System) (memory, error) {
	b, err := os.ReadFile(filepath.Join(sys.Proc, "meminfo"))
	if err != nil {
		return memory{}, err
	}
	kb := map[string]uint64{}
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		k, v, ok := strings.Cut(sc.Text(), ":")
		if !ok {
			continue
		}
		f := strings.Fields(v)
		if len(f) == 0 {
			continue
		}
		n, err := strconv.ParseUint(f[0], 10, 64)
		if err != nil {
			continue
		}
		kb[k] = n
	}
	t, ok := kb["MemTotal"]
	if !ok {
		return memory{}, errors.New("MemTotal が無い")
	}
	avail, ok := kb["MemAvailable"]
	if !ok {
		// 古いカーネルの近似。
		avail = kb["MemFree"] + kb["Buffers"] + kb["Cached"]
	}
	if avail > t {
		avail = t
	}
	m := memory{total: t * 1024, used: (t - avail) * 1024}
	m.used -= min(m.used, arcReclaimable(sys))
	st, okTotal := kb["SwapTotal"]
	sf, okFree := kb["SwapFree"]
	if okTotal && okFree && sf <= st {
		total, used := st*1024, (st-sf)*1024
		m.swapTotal, m.swapUsed = &total, &used
	}
	return m, nil
}

// --- cpu ---

const cpuSampleInterval = time.Second

type cpuTimes struct{ total, idle uint64 }

func readCPUTimes(sys System) (cpuTimes, error) {
	b, err := os.ReadFile(filepath.Join(sys.Proc, "stat"))
	if err != nil {
		return cpuTimes{}, err
	}
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) < 5 || f[0] != "cpu" {
			continue
		}
		var vals [8]uint64
		// user nice system idle iowait irq softirq steal。guest は user に含まれるので足さない。
		for i := 0; i < len(vals) && i+1 < len(f); i++ {
			v, err := strconv.ParseUint(f[i+1], 10, 64)
			if err != nil {
				return cpuTimes{}, fmt.Errorf("形が違う: %w", err)
			}
			vals[i] = v
		}
		var t cpuTimes
		for _, v := range vals {
			t.total += v
		}
		t.idle = vals[3] + vals[4]
		return t, nil
	}
	return cpuTimes{}, errors.New("cpu の行が無い")
}

func cpuPercent(sys System) (float64, error) {
	a, err := readCPUTimes(sys)
	if err != nil {
		return 0, err
	}
	sys.Sleep(cpuSampleInterval)
	b, err := readCPUTimes(sys)
	if err != nil {
		return 0, err
	}
	if b.total <= a.total {
		return 0, nil
	}
	dt := float64(b.total - a.total)
	var didle float64
	if b.idle > a.idle {
		didle = float64(b.idle - a.idle)
	}
	p := (dt - didle) / dt * 100
	if p < 0 {
		p = 0
	}
	if p > 100 {
		p = 100
	}
	return p, nil
}

// --- disks ---

// localFilesystems は、statfs してよいローカルのブロックデバイスのファイルシステム。
// nfs、cifs、fuse などのネットワークのファイルシステムは含めない(相手が止まったときに固まらないため)。
var localFilesystems = map[string]bool{
	"ext2": true, "ext3": true, "ext4": true, "xfs": true, "btrfs": true, "zfs": true,
	"vfat": true, "exfat": true, "f2fs": true, "jfs": true, "reiserfs": true, "bcachefs": true,
}

type mountEntry struct {
	id, parent            string
	device, mount, fstype string
	source                string
}

// unescapeMount は、mountinfo の 8 進のエスケープ(\040 など)を戻す。
func unescapeMount(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+3 < len(s) {
			if n, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				b.WriteByte(byte(n))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func readMounts(sys System) ([]mountEntry, error) {
	b, err := os.ReadFile(filepath.Join(sys.Proc, "self/mountinfo"))
	if err != nil {
		return nil, err
	}
	var out []mountEntry
	sc := bufio.NewScanner(bytes.NewReader(b))
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		// id parent major:minor root mountpoint options [optional...] - fstype source superoptions
		left, right, ok := strings.Cut(sc.Text(), " - ")
		if !ok {
			continue
		}
		lf, rf := strings.Fields(left), strings.Fields(right)
		if len(lf) < 5 || len(rf) < 1 {
			continue
		}
		source := ""
		if len(rf) > 1 {
			source = unescapeMount(rf[1])
		}
		out = append(out, mountEntry{id: lf[0], parent: lf[1], device: lf[2], mount: unescapeMount(lf[4]), fstype: rf[0], source: source})
	}
	return out, sc.Err()
}

// isUnder は、path が dir か、その下にあるかを返す。
func isUnder(path, dir string) bool {
	return dir == "/" || path == dir || strings.HasPrefix(path, dir+"/")
}

// visible は、マウント先のパスからたどり着けるマウントの id を返す。
// 同じ場所か親のディレクトリに後から重ねたマウントがあると、下のものは見えず、statfs は上のものの値を返す。
// カーネルがパスをたどるのと同じように、根から順に、今いるマウントの子のうちパスの途中にあるものへ移る。
func visible(mounts []mountEntry) map[string]bool {
	out := map[string]bool{}
	ids := map[string]bool{}
	children := map[string][]mountEntry{}
	for _, m := range mounts {
		ids[m.id] = true
		children[m.parent] = append(children[m.parent], m)
	}
	root := ""
	for _, m := range mounts {
		if m.mount == "/" && (!ids[m.parent] || m.parent == m.id) {
			root = m.id
			break
		}
	}
	for _, m := range mounts {
		cur := root
		for range mounts { // 親子が輪になっていても終わるように
			next := mountEntry{}
			for _, c := range children[cur] {
				if c.id != cur && isUnder(m.mount, c.mount) && (next.id == "" || len(c.mount) <= len(next.mount)) {
					next = c
				}
			}
			if next.id == "" {
				break
			}
			cur = next.id
		}
		// 根が分からなければ判定できないので、見えるものとして扱う。
		out[m.id] = root == "" || cur == m.id
	}
	return out
}

func readDisks(ctx context.Context, sys System) ([]payload.Disk, []payload.CollectError, error) {
	mounts, err := readMounts(sys)
	if err != nil {
		return nil, nil, err
	}
	// 同じデバイスは、いちばん短いマウント先にまとめる(bind mount などの重複を除く)。
	// 見えないものは、その前に除く(同じデバイスが別の場所で見えていれば、そちらを残すため)。
	seen := visible(mounts)
	byPool := hasZFS(sys)
	byDevice := map[string]mountEntry{}
	for _, m := range mounts {
		if !localFilesystems[m.fstype] || !seen[m.id] || (byPool && m.fstype == "zfs") {
			continue
		}
		if cur, ok := byDevice[m.device]; !ok || len(m.mount) < len(cur.mount) {
			byDevice[m.device] = m
		}
	}
	entries := make([]mountEntry, 0, len(byDevice))
	for _, m := range byDevice {
		entries = append(entries, m)
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].mount < entries[j].mount })

	// 並べて読む。壊れたデバイスに複数のマウントがあっても、締め切りが積み重ならないように。
	type result struct {
		usage FSUsage
		err   error
	}
	results := make([]result, len(entries))
	var wg sync.WaitGroup
	for i, m := range entries {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i].usage, results[i].err = sys.Statfs(m.mount)
		}()
	}
	wg.Wait()

	disks := []payload.Disk{}
	var errs []payload.CollectError
	for i, m := range entries {
		u, err := results[i].usage, results[i].err
		if err != nil {
			errs = append(errs, payload.CollectError{Source: "disks", Message: fmt.Sprintf("%s: %v", m.mount, err)})
			continue
		}
		d := payload.Disk{Mount: m.mount, TotalBytes: u.TotalBytes, UsedBytes: u.UsedBytes}
		if u.InodesTotal > 0 && u.InodesUsed <= u.InodesTotal {
			d.InodesTotal, d.InodesUsed = &u.InodesTotal, &u.InodesUsed
		}
		disks = append(disks, d)
	}
	if byPool {
		zd, zerrs := zfsDisks(ctx, sys, mounts)
		disks, errs = append(disks, zd...), append(errs, zerrs...)
		sort.Slice(disks, func(i, j int) bool { return disks[i].Mount < disks[j].Mount })
	}
	return disks, errs, nil
}
