package collect

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

// ErrNoZFS は、ZFS を使っていない(カーネルのモジュールか zfs コマンドが無い)こと。zfs_pools を省略する。
var ErrNoZFS = errors.New("ZFS を使っていない")

const (
	// zfsTimeout は、1 つのプールの zfs list の締め切り。
	zfsTimeout = 10 * time.Second
	// zfsKillGrace は、締め切りで止めたコマンドが終わるのを待つ時間。過ぎたら見切る。
	zfsKillGrace = 2 * time.Second
)

// hasZFS は、zfs コマンドがあるかを返す。無ければ、ZFS も今までどおりマウントごとに読む。
// コンテナ(LXC)の中では、コマンドが無くても、ホストのプールの状態とマウントが見えるため。
func hasZFS(sys System) bool { return sys.HasCommand != nil && sys.HasCommand("zfs") }

func zfsKstat(sys System) string { return filepath.Join(sys.Proc, "spl/kstat/zfs") }

// zfsPoolNames は、カーネルが読み込んでいるプールの名前を返す。
// `$` で始まる名前は、プールを探すときに ZFS が作る一時的なものなので除く。
func zfsPoolNames(sys System) ([]string, error) {
	entries, err := os.ReadDir(zfsKstat(sys))
	if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() && !strings.HasPrefix(e.Name(), "$") {
			names = append(names, e.Name())
		}
	}
	return names, nil
}

// ZFSPools は、読み込まれているプールの状態を返す。一部だけ読めなければ、読めた分と partialError を返す。
// zpool コマンドは使わない。プールが止まると、コマンドも戻らないことがあるため。
func ZFSPools(sys System) (*payload.ZFSPools, error) {
	if !hasZFS(sys) {
		return nil, ErrNoZFS
	}
	names, err := zfsPoolNames(sys)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNoZFS
	}
	if err != nil {
		return nil, err
	}
	out := &payload.ZFSPools{Items: []payload.ZFSPool{}}
	var failed []error
	for _, name := range names {
		b, err := os.ReadFile(filepath.Join(zfsKstat(sys), name, "state"))
		state := strings.TrimSpace(string(b))
		if err == nil && state == "" {
			err = fmt.Errorf("プール %s の状態が空", name)
		}
		if err != nil {
			failed = append(failed, err)
			continue
		}
		out.Items = append(out.Items, payload.ZFSPool{Name: name, State: state})
	}
	if len(failed) == 0 {
		return out, nil
	}
	if len(out.Items) == 0 {
		return nil, errors.Join(failed...)
	}
	return out, &partialError{errors.Join(failed...)}
}

// zfsDisks は、プールごとの容量を返す。取れなかったプールは errors に書く。
// statfs では、データセットごとに空きを共有していて、プールの使用率にならない。
func zfsDisks(ctx context.Context, sys System, mounts []mountEntry) ([]payload.Disk, []payload.CollectError) {
	pools := map[string]bool{}
	rootPool := ""
	for _, m := range mounts {
		if m.fstype != "zfs" {
			continue
		}
		// source は、データセットかスナップショットの名前(tank/data、tank/data@snap)。
		pool := m.source
		if i := strings.IndexAny(pool, "/@"); i >= 0 {
			pool = pool[:i]
		}
		pools[pool] = true
		if m.mount == "/" {
			rootPool = pool
		}
	}
	// マウントの無いプールも、使用率は見る。読めなければ、状態の側(ZFSPools)が理由を書く。
	names, _ := zfsPoolNames(sys)
	for _, n := range names {
		pools[n] = true
	}

	list := make([]string, 0, len(pools))
	for p := range pools {
		list = append(list, p)
	}
	sort.Strings(list)
	disks := make([]payload.Disk, len(list))
	failed := make([]error, len(list))
	var wg sync.WaitGroup
	for i, pool := range list {
		wg.Add(1)
		go func() {
			defer wg.Done()
			disks[i], failed[i] = zfsPoolUsage(ctx, sys, pool, pool == rootPool)
		}()
	}
	wg.Wait()

	var out []payload.Disk
	var errs []payload.CollectError
	for i, d := range disks {
		if err := failed[i]; err != nil {
			errs = append(errs, payload.CollectError{Source: "disks", Message: fmt.Sprintf("ZFS のプール %s: %v", list[i], err)})
			continue
		}
		out = append(out, d)
	}
	return out, errs
}

// zfsPoolUsage は、プールの一番上のデータセットの used と available を読む。スナップショットと zvol を含む。
// 名前を渡すのは、渡さない zfs list が、止まったプールを黙って飛ばして成功で終わるため。
func zfsPoolUsage(ctx context.Context, sys System, pool string, isRoot bool) (payload.Disk, error) {
	var d payload.Disk
	out, err := runWithin(ctx, sys, zfsTimeout, "zfs", "list", "-Hp", "-d", "0", "-o", "name,used,available,mountpoint", pool)
	if err != nil {
		return d, err
	}
	if out.Code != 0 {
		return d, fmt.Errorf("zfs list が終了コード %d: %s", out.Code, FirstLine(out.Stderr))
	}
	f := strings.Split(strings.TrimRight(out.Stdout, "\n"), "\t")
	if len(f) != 4 || f[0] != pool {
		return d, fmt.Errorf("zfs list の結果に、このプールの行が無い: %s", FirstLine(out.Stdout))
	}
	used, err1 := strconv.ParseUint(f[1], 10, 64)
	avail, err2 := strconv.ParseUint(f[2], 10, 64)
	if err := errors.Join(err1, err2); err != nil {
		return d, fmt.Errorf("zfs list の数を読めない: %w", err)
	}
	d = payload.Disk{Mount: pool, UsedBytes: used, TotalBytes: used + avail}
	// 今のマウントではなく、設定された場所を使う。マウントは増減し、名前が変わると通知の対象が別のものになるため。
	switch {
	case isRoot:
		d.Mount = "/"
	case strings.HasPrefix(f[3], "/") && f[3] != "/": // `/` は、別のプールのマウント。同じ名前にしない
		d.Mount = f[3]
	}
	return d, nil
}

// runWithin は、コマンドを d の締め切りで動かす。止めても終わらなければ見切る(statfsWithin と同じ理由)。
func runWithin(ctx context.Context, sys System, d time.Duration, name string, args ...string) (Output, error) {
	type result struct {
		out Output
		err error
	}
	ctx, cancel := context.WithTimeout(ctx, d)
	ch := make(chan result, 1)
	go func() {
		defer cancel()
		out, err := sys.Run(ctx, name, args...)
		ch <- result{out, err}
	}()
	select {
	case r := <-ch:
		return r.out, r.err
	case <-ctx.Done():
	}
	timer := time.NewTimer(zfsKillGrace)
	defer timer.Stop()
	select {
	case r := <-ch:
		return r.out, r.err
	case <-timer.C:
		return Output{}, fmt.Errorf("%s が、止めても終わらなかった", name)
	}
}

// arcReclaimable は、ZFS のキャッシュ(ARC)のうち、要るときに空けられる大きさ(バイト)を返す。
// カーネルの MemAvailable は ARC を空きに数えないので、使用量から引く。ZFS を使っていないか、読めなければ 0。
// LXC の中では、メモリはコンテナの値なのに、ARC はホスト全体の値が見える。引いてはいけない。
func arcReclaimable(sys System) uint64 {
	if !hasZFS(sys) {
		return 0
	}
	b, err := os.ReadFile(filepath.Join(zfsKstat(sys), "arcstats"))
	if err != nil {
		return 0
	}
	var size, floor uint64
	var okSize, okFloor bool
	for line := range strings.SplitSeq(string(b), "\n") {
		f := strings.Fields(line) // 名前 型 値
		if len(f) != 3 {
			continue
		}
		v, err := strconv.ParseUint(f[2], 10, 64)
		if err != nil {
			continue
		}
		switch f[0] {
		case "size":
			size, okSize = v, true
		case "c_min":
			floor, okFloor = v, true
		}
	}
	if !okSize || !okFloor || size <= floor {
		return 0
	}
	return size - floor
}

var trueNASVersion = regexp.MustCompile(`^[0-9]{2}\.[0-9]{2}[0-9A-Za-z.+-]{0,40}$`)

// trueNAS は、TrueNAS なら「TrueNAS 25.10.8」の形の名前を返す。違えば空。os-release は、元の Debian のまま。
func trueNAS(sys System) string {
	if sys.HasCommand == nil || !sys.HasCommand("midclt") {
		return ""
	}
	b, err := os.ReadFile(filepath.Join(sys.Root, "etc/version"))
	if v := strings.TrimSpace(string(b)); err == nil && trueNASVersion.MatchString(v) {
		return "TrueNAS " + v
	}
	return ""
}
