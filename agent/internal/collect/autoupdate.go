package collect

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

const aptConfigTimeout = 5 * time.Second

// AutoUpdates は、OS のパッケージの自動更新の設定を読む(docs/spec/ingest-api.md)。
// 設定だけを見て、実際に成功しているかは見ない。
func AutoUpdates(ctx context.Context, sys System, manager string) (*payload.AutoUpdates, error) {
	switch manager {
	case "apt":
		return aptAutoUpdates(ctx, sys)
	case "dnf":
		return dnfAutoUpdates(sys)
	}
	return nil, fmt.Errorf("未知の package_manager: %q", manager)
}

func autoUpdates(mode string, scope string) *payload.AutoUpdates {
	a := &payload.AutoUpdates{Mode: mode}
	if scope != "" && mode != "off" {
		a.Scope = &scope
	}
	return a
}

// timerEnabled は、timer が有効で、mask されていないかを見る。
func timerEnabled(sys System, name string) (bool, error) {
	dir := filepath.Join(sys.Root, "etc/systemd/system")
	if _, err := os.Lstat(filepath.Join(dir, "timers.target.wants", name)); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	target, err := os.Readlink(filepath.Join(dir, name))
	return err != nil || target != "/dev/null", nil
}

func aptAutoUpdates(ctx context.Context, sys System) (*payload.AutoUpdates, error) {
	ctx, cancel := context.WithTimeout(ctx, aptConfigTimeout)
	defer cancel()
	out, err := sys.Run(ctx, "apt-config", "dump")
	if err != nil {
		return nil, err
	}
	if out.Code != 0 {
		return nil, fmt.Errorf("apt-config が終了コード %d: %s", out.Code, FirstLine(out.Stderr))
	}
	// 読めない設定ファイルがあっても、apt-config は警告だけで 0 を返す。
	if strings.Contains(out.Stderr, "Unable to read") {
		return nil, fmt.Errorf("apt の設定を読めない: %s", FirstLine(out.Stderr))
	}
	conf := parseAptConfig(out.Stdout)

	daily, err := timerEnabled(sys, "apt-daily.timer")
	if err != nil {
		return nil, err
	}
	upgrade, err := timerEnabled(sys, "apt-daily-upgrade.timer")
	if err != nil {
		return nil, err
	}
	on := func(key string) bool {
		v := conf.last(key)
		return v != "" && v != "0"
	}
	// 一覧が更新されなければ、新しい更新は入らない。
	if !daily || conf.last("apt::periodic::enable") == "0" || !on("apt::periodic::update-package-lists") {
		return autoUpdates("off", ""), nil
	}
	if on("apt::periodic::unattended-upgrade") {
		_, err := os.Stat(filepath.Join(sys.Root, "usr/bin/unattended-upgrade"))
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return nil, err
		}
		if err == nil {
			mode := "download"
			if upgrade {
				mode = "apply"
			}
			return autoUpdates(mode, aptScope(conf)), nil
		}
	}
	if on("apt::periodic::download-upgradeable-packages") {
		return autoUpdates("download", "all"), nil
	}
	return autoUpdates("off", ""), nil
}

type aptEntry struct{ key, value string }

type aptConfig []aptEntry

// parseAptConfig は、apt-config dump の「キー "値";」の行を読む。キーは区別されないので小文字にする。
func parseAptConfig(s string) aptConfig {
	var out aptConfig
	for line := range strings.SplitSeq(s, "\n") {
		k, v, ok := strings.Cut(line, ` "`)
		if !ok || !strings.HasSuffix(v, `";`) {
			continue
		}
		out = append(out, aptEntry{strings.ToLower(k), strings.TrimSuffix(v, `";`)})
	}
	return out
}

func (c aptConfig) last(key string) string {
	var v string
	for _, e := range c {
		if e.key == key {
			v = e.value
		}
	}
	return v
}

// list は、一覧の要素。「キー::」と「キー::名前」のどちらの形も読む。
func (c aptConfig) list(key string) []string {
	var out []string
	for _, e := range c {
		if strings.HasPrefix(e.key, key+"::") && e.value != "" {
			out = append(out, e.value)
		}
	}
	return out
}

// aptScope は、unattended-upgrade が入れる範囲。分からなければ空文字列。
func aptScope(conf aptConfig) string {
	origins := conf.list("unattended-upgrade::allowed-origins")
	if len(conf.list("unattended-upgrade::origins-pattern")) > 0 || len(origins) == 0 {
		return ""
	}
	security := true
	for _, o := range origins {
		if strings.HasSuffix(o, "-updates") {
			return "all"
		}
		if o != "${distro_id}:${distro_codename}" && !strings.HasSuffix(o, "-security") {
			security = false
		}
	}
	if security {
		return "security"
	}
	return ""
}

func dnfAutoUpdates(sys System) (*payload.AutoUpdates, error) {
	enabled := map[string]bool{}
	for _, t := range []string{"dnf-automatic-install.timer", "dnf-automatic.timer", "dnf-automatic-download.timer"} {
		on, err := timerEnabled(sys, t)
		if err != nil {
			return nil, err
		}
		if on {
			enabled[t] = true
		}
	}
	if len(enabled) == 0 {
		return autoUpdates("off", ""), nil
	}
	conf, err := readDnfAutomatic(sys)
	if err != nil {
		return nil, err
	}
	mode := "off"
	byConf := enabled["dnf-automatic.timer"]
	switch {
	case enabled["dnf-automatic-install.timer"], byConf && dnfTrue(conf["apply_updates"]):
		mode = "apply"
	case enabled["dnf-automatic-download.timer"], byConf && dnfTrue(conf["download_updates"]):
		mode = "download"
	}
	var scope string
	switch conf["upgrade_type"] {
	case "security":
		scope = "security"
	case "default", "":
		scope = "all"
	}
	return autoUpdates(mode, scope), nil
}

func dnfTrue(v string) bool {
	switch strings.ToLower(v) {
	case "1", "yes", "true", "on":
		return true
	}
	return false
}

// readDnfAutomatic は、/etc/dnf/automatic.conf の [commands] を読む。
func readDnfAutomatic(sys System) (map[string]string, error) {
	f, err := os.Open(filepath.Join(sys.Root, "etc/dnf/automatic.conf"))
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	out := map[string]string{}
	var section string
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || line[0] == '#' || line[0] == ';' {
			continue
		}
		if line[0] == '[' {
			section = line
			continue
		}
		if k, v, ok := strings.Cut(line, "="); ok && section == "[commands]" {
			out[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	return out, sc.Err()
}
