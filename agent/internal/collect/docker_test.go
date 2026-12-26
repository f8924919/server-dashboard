package collect

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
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
		writeJSON(w, map[string]any{"Id": "sha256:img", "RepoDigests": []string{"example/app@sha256:d1"}})
	case "/images/sha256:img2/json":
		writeJSON(w, map[string]any{"Id": "sha256:img", "RepoDigests": nil}) // ローカルでビルドしたイメージ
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
			writeJSON(w, map[string]any{"Id": "sha256:img", "RepoDigests": nil})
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
		if got != w.health || it.RestartCount == nil || *it.RestartCount != w.restarts || it.Incomplete {
			t.Errorf("%s: health=%q restart=%d, want %q %d", it.Name, got, *it.RestartCount, w.health, w.restarts)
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

// listed は、GET /containers/json の要素。本物の応答と同じく、名前は / で始まる。
func listed(id, name, status string) map[string]any {
	return map[string]any{
		"Id": id, "Names": []string{"/other/alias", "/" + name}, "Image": "example/" + name + ":1", "ImageID": "sha256:" + id,
		"State": "running", "Status": status,
		"Labels": map[string]string{composeProjectLabel: "proj", composeServiceLabel: name},
		"Ports": []map[string]any{
			{"IP": "0.0.0.0", "PrivatePort": 80, "PublicPort": 8080, "Type": "tcp"},
			{"PrivatePort": 443, "Type": "tcp"}, // 公開していない
		},
	}
}

// 1 個の詳細を取れなくても、その名前と状態、ほかのコンテナの全部を送る。
func TestDockerKeepsListWhenInspectFails(t *testing.T) {
	fail := func(w http.ResponseWriter) { w.WriteHeader(http.StatusInternalServerError) }
	broken := func(w http.ResponseWriter) { _, _ = w.Write([]byte("{")) }
	empty := func(w http.ResponseWriter) { _, _ = w.Write([]byte("{}")) }
	null := func(w http.ResponseWriter) { _, _ = w.Write([]byte("null")) }
	for name, bad := range map[string]func(http.ResponseWriter){"500": fail, "壊れた応答": broken, "空の応答": empty, "null": null} {
		t.Run(name, func(t *testing.T) {
			var f fakeEngine
			sock := f.serve(t, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/containers/json":
					writeJSON(w, []map[string]any{listed("c1", "web", "Up 2 hours (unhealthy)"), {"Id": "gone"}, listed("c2", "db", "Up 2 hours")})
				case "/containers/c1/json":
					bad(w)
				case "/containers/c2/json":
					writeJSON(w, inspect("/db", "example/db:1", "sha256:c2", "running", "2026-12-15T01:00:00Z", nil))
				case "/images/sha256:c2/json":
					writeJSON(w, map[string]any{"Id": "sha256:img", "RepoDigests": []string{"example/db@sha256:d"}})
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			})
			c, names, err := Docker(context.Background(), sock)
			if err == nil || !IsPartial(err) || !strings.Contains(err.Error(), "(コンテナ 1 件: web)") {
				t.Fatalf("err = %v", err)
			}
			if len(c.Items) != 2 {
				t.Fatalf("%+v", c.Items)
			}
			web, db := c.Items[0], c.Items[1]
			if web.Name != "web" || web.State != "running" || web.Image != "example/web:1" || web.ImageID != "sha256:c1" ||
				!web.Incomplete || web.RestartCount != nil || web.StartedAt != nil || web.RepoDigests == nil || len(web.RepoDigests) != 0 ||
				web.Health == nil || *web.Health != "unhealthy" ||
				web.ComposeProject == nil || *web.ComposeProject != "proj" || web.ComposeService == nil || *web.ComposeService != "web" {
				t.Errorf("詳細を取れないコンテナ: %+v", web)
			}
			if db.Name != "db" || db.Incomplete || db.RestartCount == nil || len(db.RepoDigests) != 1 || db.StartedAt == nil {
				t.Errorf("ほかのコンテナ: %+v", db)
			}
			if names.byID["c1"] != "web" || names.byPort[endpoint{"tcp", netip.MustParseAddr("0.0.0.0"), 8080}] != "web" || len(names.byPort) != 1 {
				t.Errorf("names = %+v", names)
			}
		})
	}
}

// 名前や Docker の文が長くても、両方の理由が、errors の 1 件の上限で切られる前に入る。
func TestInspectErrorPutsReasonsFirst(t *testing.T) {
	var c, i failures
	for range 5 {
		c.add(strings.Repeat("n", 250), &url.Error{Op: "Get", URL: strings.Repeat("u", 200), Err: context.DeadlineExceeded})
		i.add(strings.Repeat("r", 250), fmt.Errorf("HTTP 500: %s", strings.Repeat("m", 1000)))
	}
	err := inspectError(c, i)
	msg := err.Error()
	head := msg[:min(len(msg), payload.MaxErrorMessage)]
	if !IsPartial(err) || !strings.Contains(head, "締め切りまでに応答が無かった") || !strings.Contains(head, "HTTP 500: mmm") || !strings.Contains(head, "コンテナ 5 件: nnn") {
		t.Errorf("%d バイト: %s", len(msg), head)
	}
	if !strings.Contains(msg, "… など、イメージ 5 件: ") {
		t.Errorf("名前: %s", msg)
	}
	if err := inspectError(failures{}, failures{}); err != nil {
		t.Errorf("失敗が無いのに %v", err)
	}
}

// 同じイメージを取れなければ、コンテナの詳細は残し、1 回だけ待つ。
func TestDockerKeepsDetailsWhenImageFails(t *testing.T) {
	for _, status := range []int{http.StatusInternalServerError, http.StatusOK} { // 200 は、空の応答({})
		t.Run(fmt.Sprint(status), func(t *testing.T) { testImageFails(t, status) })
	}
}

func testImageFails(t *testing.T, status int) {
	var f fakeEngine
	sock := f.serve(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/containers/json":
			writeJSON(w, []map[string]any{listed("c1", "a", ""), listed("c2", "b", ""), listed("c3", "c", "")})
		case strings.HasPrefix(r.URL.Path, "/containers/"):
			writeJSON(w, inspect("/x", "example/x:1", "sha256:same", "running", "2026-12-15T01:00:00Z", nil))
		default:
			w.WriteHeader(status)
			_, _ = w.Write([]byte("{}"))
		}
	})
	c, _, err := Docker(context.Background(), sock)
	if err == nil || !IsPartial(err) || !strings.Contains(err.Error(), "(イメージ 1 件: example/x:1)") || len(c.Items) != 3 {
		t.Fatalf("%+v, %v", c, err)
	}
	for _, it := range c.Items {
		if !it.Incomplete || it.RestartCount == nil || it.StartedAt == nil || it.RepoDigests == nil {
			t.Errorf("%+v", it)
		}
	}
	images := 0
	for _, r := range f.reqs {
		if strings.HasPrefix(r, "GET /images/") {
			images++
		}
	}
	if images != 1 {
		t.Errorf("取れないイメージを %d 回読んだ", images)
	}
}

// 応答しないコンテナ 1 個で、後のコンテナの詳細を失わない。
func TestDockerOneHangingInspect(t *testing.T) {
	var f fakeEngine
	release := make(chan struct{})
	sock := f.serve(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/containers/json":
			writeJSON(w, []map[string]any{listed("c1", "stuck", "Up 2 hours"), listed("c2", "db", "Up 2 hours")})
		case "/containers/c1/json":
			select {
			case <-release:
			case <-r.Context().Done():
			}
		case "/containers/c2/json":
			writeJSON(w, inspect("/db", "example/db:1", "sha256:c2", "running", "2026-12-15T01:00:00Z", nil))
		default:
			writeJSON(w, map[string]any{"Id": "sha256:img", "RepoDigests": []string{"example/db@sha256:d"}})
		}
	})
	defer close(release)
	start := time.Now()
	c, _, err := Docker(context.Background(), sock)
	if err == nil || !IsPartial(err) || !strings.Contains(err.Error(), "stuck") || !strings.Contains(err.Error(), "締め切り") {
		t.Fatalf("err = %v", err)
	}
	if len(c.Items) != 2 || !c.Items[0].Incomplete || c.Items[1].Incomplete || len(c.Items[1].RepoDigests) != 1 {
		t.Errorf("%+v", c.Items)
	}
	if d := time.Since(start); d > inspectTimeout+3*time.Second {
		t.Errorf("%v 掛かった", d)
	}
}

// 1 個も詳細を取れなければ、全体の失敗にする(前回の一覧と、分かっていた更新を、画面に残す)。
func TestDockerFailsWhenNoInspectWorks(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	hang := func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}
	fail := func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusInternalServerError) }
	for name, bad := range map[string]http.HandlerFunc{"応答しない": hang, "500": fail} {
		t.Run(name, func(t *testing.T) {
			var f fakeEngine
			sock := f.serve(t, func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/containers/json":
					writeJSON(w, []map[string]any{{"Id": "gone"}, listed("c1", "a", ""), listed("c2", "b", ""), listed("c3", "c", "")})
				case "/containers/gone/json":
					w.WriteHeader(http.StatusNotFound)
				default:
					bad(w, r)
				}
			})
			ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
			defer cancel()
			c, names, err := Docker(ctx, sock)
			if err == nil || IsPartial(err) || c != nil || names != nil || !strings.Contains(err.Error(), "コンテナの詳細") {
				t.Fatalf("%+v, %v", c, err)
			}
		})
	}
}

// 一覧の後に全部消えたなら、失敗ではなく 0 個。
func TestDockerAllGone(t *testing.T) {
	var f fakeEngine
	sock := f.serve(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/containers/json" {
			writeJSON(w, []map[string]any{{"Id": "gone"}})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	})
	if c, _, err := Docker(context.Background(), sock); err != nil || c == nil || len(c.Items) != 0 {
		t.Fatalf("%+v, %v", c, err)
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
