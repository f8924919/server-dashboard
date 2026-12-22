// Package config は、エージェントの設定ファイル(JSON)を読む。
package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
)

// Config は、/etc/server-agent/config.json の中身。
type Config struct {
	// Endpoint は、取り込み API の URL(https のみ)。例: https://dash.example.com/api/ingest
	Endpoint string `json:"endpoint"`
	// ClientID と ClientSecret は、このサーバーの Access の Service Token。
	ClientID     string `json:"client_id"`
	ClientSecret string `json:"client_secret"`
	// ContainerRuntime は docker、podman、none のどれか。自動では判定しない。
	ContainerRuntime string `json:"container_runtime"`
	// DockerSocket は、container_runtime が docker のときに読む Docker Engine API の socket。省くと /var/run/docker.sock。
	DockerSocket string `json:"docker_socket,omitempty"`
	// PackageManager は apt、dnf、none のどれか。自動では判定しない。none なら packages を送らない。
	PackageManager string `json:"package_manager"`
	// Logins は、直近のログインをどこまで送るか。full(既定)、no_source(接続元を送らない)、none(送らない)のどれか。
	Logins string `json:"logins,omitempty"`
}

// Logins に書ける値。省くと LoginsFull と同じ。
const (
	LoginsFull     = "full"
	LoginsNoSource = "no_source"
	LoginsNone     = "none"
)

// Load は、設定を読む。send が true なら、送信に要る項目と、ファイルの権限も確かめる。
// IngestPath は、取り込み API のパス(docs/spec/ingest-api.md)。
const IngestPath = "/api/ingest"

func Load(path string, send bool) (Config, error) {
	var c Config
	info, err := os.Stat(path)
	if err != nil {
		return c, err
	}
	// Service Token を含むので、所有者以外が読める権限なら使わない。
	if send && info.Mode().Perm()&0o077 != 0 {
		return c, fmt.Errorf("%s の権限が %04o。所有者だけが読めるように 0600 にする", path, info.Mode().Perm())
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return c, err
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&c); err != nil {
		return c, fmt.Errorf("%s を読めない: %w", path, err)
	}
	return c, c.validate(send)
}

func (c Config) validate(send bool) error {
	var errs []error
	switch c.ContainerRuntime {
	case "docker", "podman", "none":
	default:
		errs = append(errs, fmt.Errorf("container_runtime は docker、podman、none のどれか(%q)", c.ContainerRuntime))
	}
	if c.DockerSocket != "" && !strings.HasPrefix(c.DockerSocket, "/") {
		errs = append(errs, fmt.Errorf("docker_socket は絶対パス(%q)", c.DockerSocket))
	}
	switch c.PackageManager {
	case "apt", "dnf", "none":
	default:
		errs = append(errs, fmt.Errorf("package_manager は apt、dnf、none のどれか(%q)", c.PackageManager))
	}
	switch c.Logins {
	case "", LoginsFull, LoginsNoSource, LoginsNone:
	default:
		errs = append(errs, fmt.Errorf("logins は full、no_source、none のどれか(%q)", c.Logins))
	}
	if send {
		u, err := url.Parse(c.Endpoint)
		switch {
		case err != nil || u.Scheme != "https" || u.Host == "":
			errs = append(errs, errors.New("endpoint は https の URL"))
		case u.Path != IngestPath || u.RawQuery != "" || u.Fragment != "" || u.User != nil:
			// 書き間違えた URL に Service Token を送らないよう、送る前に止める。
			errs = append(errs, fmt.Errorf("endpoint のパスは %s(https://<ホスト名>%s の形)", IngestPath, IngestPath))
		}
		if c.ClientID == "" || c.ClientSecret == "" {
			errs = append(errs, errors.New("client_id と client_secret が要る"))
		}
	}
	return errors.Join(errs...)
}
