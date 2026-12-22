package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func write(t *testing.T, body string, mode os.FileMode) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
	return path
}

const good = `{"endpoint":"https://dash.example.com/api/ingest","client_id":"id.access","client_secret":"s3cret","container_runtime":"docker","package_manager":"apt"}`

func TestLoadGood(t *testing.T) {
	c, err := Load(write(t, good, 0o600), true)
	if err != nil {
		t.Fatal(err)
	}
	if c.Endpoint != "https://dash.example.com/api/ingest" || c.ContainerRuntime != "docker" {
		t.Errorf("config = %+v", c)
	}
}

func TestLoadDockerSocket(t *testing.T) {
	c, err := Load(write(t, strings.Replace(good, `"docker",`, `"docker","docker_socket":"/run/docker.sock",`, 1), 0o600), true)
	if err != nil || c.DockerSocket != "/run/docker.sock" {
		t.Errorf("c = %+v, err = %v", c, err)
	}
}

func TestLoadLogins(t *testing.T) {
	for _, v := range []string{LoginsFull, LoginsNoSource, LoginsNone} {
		c, err := Load(write(t, strings.Replace(good, `"docker",`, `"docker","logins":"`+v+`",`, 1), 0o600), true)
		if err != nil || c.Logins != v {
			t.Errorf("%s: c = %+v, err = %v", v, c, err)
		}
	}
}

func TestLoadRejects(t *testing.T) {
	cases := []struct {
		name, body string
		mode       os.FileMode
		want       string
	}{
		{"group が読める", good, 0o640, "0600"},
		{"誰でも読める", good, 0o644, "0600"},
		{"http", strings.Replace(good, "https://", "http://", 1), 0o600, "https"},
		{"パスが無い", strings.Replace(good, "/api/ingest", "", 1), 0o600, "/api/ingest"},
		{"パスが違う", strings.Replace(good, "/api/ingest", "/ingest", 1), 0o600, "/api/ingest"},
		{"末尾の /", strings.Replace(good, "/api/ingest", "/api/ingest/", 1), 0o600, "/api/ingest"},
		{"クエリ付き", strings.Replace(good, "/api/ingest", "/api/ingest?x=1", 1), 0o600, "/api/ingest"},
		{"ユーザー情報付き", strings.Replace(good, "https://", "https://u:p@", 1), 0o600, "/api/ingest"},
		{"Token が無い", `{"endpoint":"https://x/api/ingest","container_runtime":"none","package_manager":"none"}`, 0o600, "client_id"},
		{"runtime が未知", strings.Replace(good, `"docker"`, `"lxc"`, 1), 0o600, "container_runtime"},
		{"runtime が無い", `{"endpoint":"https://x/api/ingest","client_id":"a","client_secret":"b","package_manager":"none"}`, 0o600, "container_runtime"},
		{"package_manager が無い", strings.Replace(good, `,"package_manager":"apt"`, "", 1), 0o600, "package_manager"},
		{"package_manager が未知", strings.Replace(good, `"apt"`, `"yum"`, 1), 0o600, "package_manager"},
		{"docker_socket が相対パス", strings.Replace(good, `"docker",`, `"docker","docker_socket":"run/docker.sock",`, 1), 0o600, "docker_socket"},
		{"logins が未知", strings.Replace(good, `"docker",`, `"docker","logins":"all",`, 1), 0o600, "logins"},
		{"知らない項目", strings.Replace(good, `{`, `{"typo":1,`, 1), 0o600, "typo"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := Load(write(t, c.body, c.mode), true)
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("err = %v, want %q を含む", err, c.want)
			}
		})
	}
}

func TestDryRunNeedsOnlyRuntime(t *testing.T) {
	if _, err := Load(write(t, `{"container_runtime":"none","package_manager":"none"}`, 0o644), false); err != nil {
		t.Fatal(err)
	}
}
