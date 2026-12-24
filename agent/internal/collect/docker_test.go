package collect

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// shortDir は、unix socket のパスの長さの上限(108 バイト)に収まる一時ディレクトリを作る。
func shortDir(t *testing.T) string {
	t.Helper()
	d, err := os.MkdirTemp("", "dk")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(d) })
	return d
}

// fakeEngine は、unix socket で Docker Engine API の代わりに答える。受けた要求を記録する。
type fakeEngine struct {
	mu   sync.Mutex
	reqs []string
}

func (f *fakeEngine) serve(t *testing.T, h http.HandlerFunc) string {
	t.Helper()
	sock := filepath.Join(shortDir(t), "d.sock")
	l, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.reqs = append(f.reqs, r.Method+" "+r.URL.RequestURI())
		f.mu.Unlock()
		w.Header().Set("Api-Version", "1.57")
		h(w, r)
	}))
	srv.Listener = l
	srv.Start()
	t.Cleanup(srv.Close)
	return sock
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func inspect(name, image, imageID, status, started string, labels map[string]string) map[string]any {
	return map[string]any{
		"Name":   name,
		"Image":  imageID,
		"Config": map[string]any{"Image": image, "Labels": labels},
		"State":  map[string]any{"Status": status, "StartedAt": started},
	}
}

func engine(w http.ResponseWriter, r *http.Request) {
	compose := map[string]string{"com.docker.compose.project": "proj", "com.docker.compose.service": "web"}
	switch r.URL.Path {
	case "/containers/json":
		if r.URL.Query().Get("all") != "1" {
			http.Error(w, `{"message":"all が無い"}`, http.StatusBadRequest)
			return
		}
		writeJSON(w, []map[string]any{{"Id": "c1"}, {"Id": "c2"}, {"Id": "gone"}, {"Id": "c3"}, {"Id": "c4"}})
	case "/containers/c1/json":
		writeJSON(w, inspect("/proj-web-1", "example/app", "sha256:img1", "running", "2026-12-16T21:04:11.123456789Z", compose))
	case "/containers/c2/json":
		writeJSON(w, inspect("/never", "busybox", "sha256:img2", "created", "0001-01-01T00:00:00Z", nil))
	case "/containers/c4/json":
		writeJSON(w, inspect("/orphan", "old/img", "sha256:gone", "exited", "2026-12-15T01:00:00Z", nil))
	case "/containers/c3/json":
		writeJSON(w, inspect("/proj-web-2", "example/app", "sha256:img1", "exited", "2026-12-15T01:00:00Z", compose))
	case "/images/sha256:img1/json":
		writeJSON(w, map[string]any{"RepoDigests": []string{"example/app@sha256:d1"}})
	case "/images/sha256:img2/json":
		writeJSON(w, map[string]any{"RepoDigests": nil}) // ローカルでビルドしたイメージ
	default:
		w.WriteHeader(http.StatusNotFound)
		writeJSON(w, map[string]string{"message": "No such container"})
	}
}

func TestDockerCollects(t *testing.T) {
	var f fakeEngine
	sock := f.serve(t, engine)

	c, _, err := Docker(context.Background(), sock)
	if err != nil {
		t.Fatal(err)
	}
	if c.Runtime != "docker" || !c.Supported || len(c.Items) != 4 {
		t.Fatalf("%+v", c)
	}
	web := c.Items[0]
	if web.Name != "proj-web-1" || web.Image != "example/app" || web.ImageID != "sha256:img1" || web.State != "running" ||
		web.ComposeProject == nil || *web.ComposeProject != "proj" || web.ComposeService == nil || *web.ComposeService != "web" ||
		web.StartedAt == nil || *web.StartedAt != "2026-12-16T21:04:11.123456789Z" ||
		len(web.RepoDigests) != 1 || web.RepoDigests[0] != "example/app@sha256:d1" {
		t.Errorf("compose のコンテナ: %+v", web)
	}
	never := c.Items[1]
	if never.Name != "never" || never.StartedAt != nil || never.ComposeProject != nil || never.ComposeService != nil ||
		never.RepoDigests == nil || len(never.RepoDigests) != 0 {
		t.Errorf("起動していないコンテナ: %+v", never)
	}
	if c.Items[2].State != "exited" || c.Items[2].Name != "proj-web-2" {
		t.Errorf("停止中: %+v", c.Items[2])
	}

	// イメージの inspect が 404 でも、コンテナは送り、digest は空にする。
	if o := c.Items[3]; o.Name != "orphan" || o.RepoDigests == nil || len(o.RepoDigests) != 0 {
		t.Errorf("イメージが見つからないコンテナ: %+v", o)
	}

	images := 0
	for _, r := range f.reqs {
		if !strings.HasPrefix(r, "GET ") {
			t.Errorf("GET 以外: %s", r)
		}
		if strings.Contains(r, "/v1.") {
			t.Errorf("API の版をパスで固定した: %s", r)
		}
		if strings.HasPrefix(r, "GET /images/sha256:img1/") {
			images++
		}
	}
	if images != 1 {
		t.Errorf("同じイメージを %d 回読んだ", images)
	}
}

func TestDockerHealthAndRestartCount(t *testing.T) {
	withHealth := func(id string, health any, restarts int) map[string]any {
		m := inspect("/"+id, "busybox", "sha256:img2", "running", "2026-12-15T01:00:00Z", nil)
		if health != nil {
			m["State"].(map[string]any)["Health"] = map[string]any{"Status": health}
		}
		m["RestartCount"] = restarts
		return m
	}
	cases := map[string]map[string]any{
		"h1": withHealth("h1", "starting", 0),
		"h2": withHealth("h2", "healthy", 0),
		"h3": withHealth("h3", "unhealthy", 7),
		"h4": withHealth("h4", "none", 0),
		"h5": withHealth("h5", nil, 2),
		"h6": withHealth("h6", "weird", 0),
	}
	var f fakeEngine
	sock := f.serve(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/containers/json":
			writeJSON(w, []map[string]any{{"Id": "h1"}, {"Id": "h2"}, {"Id": "h3"}, {"Id": "h4"}, {"Id": "h5"}, {"Id": "h6"}})
		case strings.HasPrefix(r.URL.Path, "/containers/"):
			writeJSON(w, cases[strings.Split(r.URL.Path, "/")[2]])
		default:
			writeJSON(w, map[string]any{"RepoDigests": nil})
		}
	})
	c, _, err := Docker(context.Background(), sock)
	if err != nil {
		t.Fatal(err)
	}
	want := []struct {
		health   string // "" は null
		restarts uint64
	}{{"starting", 0}, {"healthy", 0}, {"unhealthy", 7}, {"", 0}, {"", 2}, {"", 0}}
	for i, w := range want {
		it := c.Items[i]
		got := ""
		if it.Health != nil {
			got = *it.Health
			if got == "" {
				t.Errorf("%s: 空文字の health", it.Name)
			}
		}
		if got != w.health || it.RestartCount != w.restarts {
			t.Errorf("%s: health=%q restart=%d, want %q %d", it.Name, got, it.RestartCount, w.health, w.restarts)
		}
	}
}

func TestDockerHTTPError(t *testing.T) {
	var f fakeEngine
	sock := f.serve(t, func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		writeJSON(w, map[string]string{"message": "daemon is busy\nmore"})
	})
	_, _, err := Docker(context.Background(), sock)
	if err == nil || !strings.Contains(err.Error(), "HTTP 500: daemon is busy") || !strings.Contains(err.Error(), "API 1.57") ||
		strings.Contains(err.Error(), "more") {
		t.Errorf("err = %v", err)
	}
}

func TestDockerInspectErrorFails(t *testing.T) {
	var f fakeEngine
	sock := f.serve(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/containers/json" {
			writeJSON(w, []map[string]any{{"Id": "c1"}})
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
	})
	if _, _, err := Docker(context.Background(), sock); err == nil || !strings.Contains(err.Error(), "コンテナの詳細") {
		t.Errorf("err = %v", err)
	}
}

func TestDockerResponseTooLarge(t *testing.T) {
	var f fakeEngine
	sock := f.serve(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("[" + strings.Repeat(" ", maxDockerResponse) + "]"))
	})
	if _, _, err := Docker(context.Background(), sock); err == nil || !strings.Contains(err.Error(), "バイトを超える") {
		t.Errorf("err = %v", err)
	}
}

func TestDockerDeadline(t *testing.T) {
	var f fakeEngine
	release := make(chan struct{})
	sock := f.serve(t, func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	})
	defer close(release)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, _, err := Docker(ctx, sock)
	if err == nil || !strings.Contains(err.Error(), "締め切り") || time.Since(start) > 5*time.Second {
		t.Errorf("err = %v (%v)", err, time.Since(start))
	}
}

// 接続を拒む socket。root で動くテストでもファイルの権限では拒めないので、閉じたリスナーで作る。
func TestDockerRefused(t *testing.T) {
	sock := filepath.Join(shortDir(t), "d.sock")
	l, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	l.(*net.UnixListener).SetUnlinkOnClose(false)
	_ = l.Close()
	_, _, err = Docker(context.Background(), sock)
	if err == nil || !strings.Contains(err.Error(), "Docker が動いているか") || !strings.Contains(err.Error(), sock) {
		t.Errorf("err = %v", err)
	}
}

func TestDockerMissingSocket(t *testing.T) {
	sock := filepath.Join(shortDir(t), "none.sock")
	_, _, err := Docker(context.Background(), sock)
	if err == nil || !strings.Contains(err.Error(), "docker_socket") {
		t.Errorf("err = %v", err)
	}
}
