// Command server-agent は、サーバーの状態を集めて server-dashboard の Worker に送る。
// systemd の timer から 1 回ずつ起動し、集めて送って終わる。
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/collect"
	"github.com/f8924919/server-dashboard/agent/internal/config"
	"github.com/f8924919/server-dashboard/agent/internal/payload"
	"github.com/f8924919/server-dashboard/agent/internal/send"
	"github.com/f8924919/server-dashboard/agent/internal/version"
)

func main() {
	configPath := flag.String("config", "/etc/server-agent/config.json", "設定ファイル")
	dryRun := flag.Bool("dry-run", false, "集めた JSON を標準出力に出し、送らない")
	showVersion := flag.Bool("version", false, "版を表示して終わる")
	flag.Parse()

	if *showVersion {
		fmt.Println(version.String())
		return
	}
	log.SetFlags(0)
	if err := run(context.Background(), realDeps(), *configPath, *dryRun); err != nil {
		log.Printf("server-agent: %v", err)
		os.Exit(1)
	}
}

// collectPackages は、設定に従ってパッケージを集める。none なら省略(集めていない)。
// 失敗しても host と resources は送るので、packages を null にして errors に理由を書く。
func collectPackages(ctx context.Context, sys collect.System, manager string) (payload.PackagesField, []payload.CollectError) {
	if manager == "none" {
		return payload.PackagesField{}, nil
	}
	pk, err := collect.Packages(ctx, sys, manager)
	if err != nil && collect.IsPartial(err) {
		// 一覧は送り、判定できなかったことだけを errors に書く。
		return payload.PackagesField{Present: true, Value: pk}, []payload.CollectError{{Source: manager, Message: err.Error()}}
	}
	if err != nil {
		return payload.PackagesField{Present: true}, []payload.CollectError{{Source: manager, Message: err.Error()}}
	}
	return payload.PackagesField{Present: true, Value: pk}, nil
}

type dockerFunc = func(context.Context, string) (*payload.Containers, *collect.ContainerNames, error)

// collectContainers は、設定に従ってコンテナを集める。podman と none は一覧を集めず、そのことだけを送る。
// docker で失敗したら、containers を null にして errors に理由を書く。一部の失敗なら、値と理由の両方を返す。
func collectContainers(ctx context.Context, cfg config.Config, docker dockerFunc) (payload.ContainersField, *collect.ContainerNames, []payload.CollectError) {
	switch cfg.ContainerRuntime {
	case "podman", "none":
		return payload.ContainersField{Present: true, Value: &payload.Containers{Runtime: cfg.ContainerRuntime, Supported: false, Items: []payload.Container{}}}, nil, nil
	}
	socket := cfg.DockerSocket
	if socket == "" {
		socket = collect.DefaultDockerSocket
	}
	c, names, err := docker(ctx, socket)
	if err != nil {
		errs := []payload.CollectError{{Source: "docker", Message: err.Error()}}
		if collect.IsPartial(err) {
			return payload.ContainersField{Present: true, Value: c}, names, errs
		}
		return payload.ContainersField{Present: true}, nil, errs
	}
	return payload.ContainersField{Present: true, Value: c}, names, nil
}

// collectSystemd は、失敗した systemd の unit を集める。systemd で動いていなければ省略する。
// 失敗したら systemd を null にして errors に理由を書く。
func collectSystemd(ctx context.Context, sys collect.System) (payload.SystemdField, []payload.CollectError) {
	sd, err := collect.FailedUnits(ctx, sys)
	if errors.Is(err, collect.ErrNoSystemd) {
		return payload.SystemdField{}, nil
	}
	if err != nil {
		return payload.SystemdField{Present: true}, []payload.CollectError{{Source: "systemd", Message: err.Error()}}
	}
	return payload.SystemdField{Present: true, Value: sd}, nil
}

// collectAutoUpdates は、OS のパッケージの自動更新の設定を集める。package_manager が none なら省略する。
func collectAutoUpdates(ctx context.Context, sys collect.System, manager string) (payload.AutoUpdatesField, []payload.CollectError) {
	if manager == "none" {
		return payload.AutoUpdatesField{}, nil
	}
	au, err := collect.AutoUpdates(ctx, sys, manager)
	if err != nil {
		return payload.AutoUpdatesField{Present: true}, []payload.CollectError{{Source: "auto_updates", Message: err.Error()}}
	}
	return payload.AutoUpdatesField{Present: true, Value: au}, nil
}

// collectLogins は、設定に従って直近のログインを集める。none か、wtmp が無ければ省略する。
func collectLogins(sys collect.System, setting string) (payload.LoginsField, []payload.CollectError) {
	if setting == config.LoginsNone {
		return payload.LoginsField{}, nil
	}
	lg, err := collect.Logins(sys, setting != config.LoginsNoSource)
	if errors.Is(err, collect.ErrNoWtmp) {
		return payload.LoginsField{}, nil
	}
	if err != nil && collect.IsPartial(err) {
		return payload.LoginsField{Present: true, Value: lg}, []payload.CollectError{{Source: "logins", Message: err.Error()}}
	}
	if err != nil {
		return payload.LoginsField{Present: true}, []payload.CollectError{{Source: "logins", Message: err.Error()}}
	}
	return payload.LoginsField{Present: true, Value: lg}, nil
}

// collectListeners は、待ち受けているポートを集める。UDP だけが読めなければ、TCP の分を送り、errors に理由を書く。
func collectListeners(sys collect.System, names *collect.ContainerNames) (payload.ListenersField, []payload.CollectError) {
	ls, err := collect.Listeners(sys, names)
	f := payload.ListenersField{Present: true, Value: ls} // 全部の失敗なら ls は nil
	if err != nil {
		return f, []payload.CollectError{{Source: "listeners", Message: err.Error()}}
	}
	return f, nil
}

// collectZFSPools は、ZFS のプールの状態を集める。ZFS を使っていなければ省略する。
func collectZFSPools(sys collect.System) (payload.ZFSPoolsField, []payload.CollectError) {
	zp, err := collect.ZFSPools(sys)
	if errors.Is(err, collect.ErrNoZFS) {
		return payload.ZFSPoolsField{}, nil
	}
	f := payload.ZFSPoolsField{Present: true, Value: zp} // 全部の失敗なら zp は nil
	if err != nil {
		return f, []payload.CollectError{{Source: "zfs_pools", Message: err.Error()}}
	}
	return f, nil
}

// sections は、host と resources と network のほかに集める項目。どれも省略と取得失敗があり得る。
type sections struct {
	autoUpdates payload.AutoUpdatesField
	packages    payload.PackagesField
	containers  payload.ContainersField
	systemd     payload.SystemdField
	logins      payload.LoginsField
	listeners   payload.ListenersField
	zfsPools    payload.ZFSPoolsField
}

// build は、集めた値から payload を作る。
func build(r collect.Result, s sections, now time.Time) payload.Payload {
	r.Host.AutoUpdates = s.autoUpdates
	p := payload.Payload{
		SchemaVersion: payload.SchemaVersion,
		AgentVersion:  version.String(),
		CollectedAt:   now.UTC().Format(time.RFC3339),
		Host:          r.Host,
		Resources:     r.Resources,
		Packages:      s.packages,
		Containers:    s.containers,
		Systemd:       s.systemd,
		Logins:        s.logins,
		Network:       r.Network,
		Listeners:     s.listeners,
		ZFSPools:      s.zfsPools,
		Errors:        r.Errors,
	}
	payload.Sanitize(&p)
	return p
}

// collectTimeout は、収集全体の締め切り。後始末と送信を足しても、systemd の TimeoutStartSec の中で終わるように。
const collectTimeout = 130 * time.Second

// deps は、run が使う外部のもの。テストで差し替える。
type deps struct {
	sys     collect.System
	docker  dockerFunc
	timeout time.Duration
	post    func(ctx context.Context, cfg config.Config, body []byte) (send.Response, error)
}

func realDeps() deps {
	return deps{
		sys:     collect.Real(),
		docker:  collect.Docker,
		timeout: collectTimeout,
		post: func(ctx context.Context, cfg config.Config, body []byte) (send.Response, error) {
			return send.Post(ctx, send.NewClient(), cfg.Endpoint, cfg.ClientID, cfg.ClientSecret, body)
		},
	}
}

// gather は、すべての項目を集めて payload を作る。ctx の締め切りを過ぎた後の項目は、取得失敗になる。
func gather(ctx context.Context, d deps, cfg config.Config) (payload.Payload, error) {
	sys := d.sys
	r, err := collect.Collect(ctx, sys)
	if err != nil {
		return payload.Payload{}, err
	}
	var s sections
	var errs []payload.CollectError
	s.autoUpdates, errs = collectAutoUpdates(ctx, sys, cfg.PackageManager)
	r.Errors = append(r.Errors, errs...)
	s.packages, errs = collectPackages(ctx, sys, cfg.PackageManager)
	r.Errors = append(r.Errors, errs...)
	var names *collect.ContainerNames
	s.containers, names, errs = collectContainers(ctx, cfg, d.docker)
	r.Errors = append(r.Errors, errs...)
	s.listeners, errs = collectListeners(sys, names)
	r.Errors = append(r.Errors, errs...)
	s.systemd, errs = collectSystemd(ctx, sys)
	r.Errors = append(r.Errors, errs...)
	s.logins, errs = collectLogins(sys, cfg.Logins)
	r.Errors = append(r.Errors, errs...)
	s.zfsPools, errs = collectZFSPools(sys)
	r.Errors = append(r.Errors, errs...)
	return build(r, s, time.Now()), nil
}

func run(ctx context.Context, d deps, configPath string, dryRun bool) error {
	cfg, err := config.Load(configPath, !dryRun)
	if err != nil {
		return err
	}
	cctx, cancel := context.WithTimeout(ctx, d.timeout)
	defer cancel()
	p, err := gather(cctx, d, cfg)
	if err != nil {
		return err
	}
	if err := payload.Validate(&p); err != nil {
		return fmt.Errorf("送る前の確認に失敗: %w", err)
	}

	if dryRun {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(p)
	}

	body, err := json.Marshal(p)
	if err != nil {
		return err
	}
	// 収集の締め切り(cctx)は送信に掛けない。集めた分を必ず送るため。
	res, err := d.post(ctx, cfg, body)
	if err != nil {
		return err
	}
	// MVP では next_interval_sec に従わない(間隔は systemd の timer で決まる)。
	log.Printf("server-agent: 送信した(next_interval_sec=%d)", res.NextIntervalSec)
	return nil
}
