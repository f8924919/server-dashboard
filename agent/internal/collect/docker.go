package collect

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

const (
	// DockerTimeout は、コンテナの収集全体の締め切り。
	DockerTimeout = 30 * time.Second
	// DefaultDockerSocket は、設定で docker_socket を省いたときの socket。
	DefaultDockerSocket = "/var/run/docker.sock"
	// maxDockerResponse は、Docker Engine API の応答 1 つで読む本文の上限。
	maxDockerResponse = 8 << 20

	composeProjectLabel = "com.docker.compose.project"
	composeServiceLabel = "com.docker.compose.service"
)

// Docker は、Docker Engine API(GET だけ)でコンテナの一覧を集める。停止中のコンテナも含む。
// API の版はパスで固定せず、daemon の版で答えさせる(docs/spec/ingest-api.md)。
// 2 つ目の戻り値は、待ち受けているポートにコンテナの名前を付けるための対応で、本文には入れない。
func Docker(ctx context.Context, socket string) (*payload.Containers, *ContainerNames, error) {
	ctx, cancel := context.WithTimeout(ctx, DockerTimeout)
	defer cancel()
	d := &dockerClient{socket: socket, http: &http.Client{
		// Proxy を設定しない(環境変数の HTTP_PROXY を socket への通信に使わない)。
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var dialer net.Dialer
				return dialer.DialContext(ctx, "unix", socket)
			},
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
	defer d.http.CloseIdleConnections()
	return d.collect(ctx)
}

type dockerClient struct {
	socket     string
	http       *http.Client
	apiVersion string
}

// dockerList は、GET /containers/json の要素のうち使う項目。
type dockerList struct {
	ID string `json:"Id"`
}

// dockerInspect は、GET /containers/{id}/json のうち使う項目。
type dockerInspect struct {
	Name   string `json:"Name"`
	Image  string `json:"Image"` // イメージ ID
	Config struct {
		Image  string            `json:"Image"` // 作ったときに指定した参照(タグが外れても残る)
		Labels map[string]string `json:"Labels"`
	} `json:"Config"`
	State struct {
		Status    string `json:"Status"`
		StartedAt string `json:"StartedAt"`
		// Health は、healthcheck が無ければ無い。
		Health *struct {
			Status string `json:"Status"`
		} `json:"Health"`
	} `json:"State"`
	// RestartCount は State の中でなく、最上位にある。
	RestartCount uint64 `json:"RestartCount"`
	// Ports は、キーが「80/tcp」の形。公開していなければ値が null。
	NetworkSettings struct {
		Ports map[string][]struct {
			HostIP   string `json:"HostIp"`
			HostPort string `json:"HostPort"`
		} `json:"Ports"`
	} `json:"NetworkSettings"`
}

// dockerImage は、GET /images/{id}/json のうち使う項目。
type dockerImage struct {
	RepoDigests []string `json:"RepoDigests"`
}

var errNotFound = errors.New("見つからない")

func (d *dockerClient) collect(ctx context.Context) (*payload.Containers, *ContainerNames, error) {
	var list []dockerList
	if err := d.get(ctx, "/containers/json?all=1", &list); err != nil {
		return nil, nil, d.wrap("コンテナの一覧", err)
	}
	items := make([]payload.Container, 0, len(list))
	digests := map[string][]string{}
	names := &ContainerNames{byID: map[string]string{}, byPort: map[endpoint]string{}}
	for _, l := range list {
		var in dockerInspect
		err := d.get(ctx, "/containers/"+url.PathEscape(l.ID)+"/json", &in)
		if errors.Is(err, errNotFound) {
			continue // 一覧の後に消えた
		}
		if err != nil {
			return nil, nil, d.wrap("コンテナの詳細", err)
		}
		ds, ok := digests[in.Image]
		if !ok {
			var img dockerImage
			err := d.get(ctx, "/images/"+url.PathEscape(in.Image)+"/json", &img)
			switch {
			case errors.Is(err, errNotFound):
				ds = []string{}
			case err != nil:
				return nil, nil, d.wrap("イメージの詳細", err)
			default:
				ds = img.RepoDigests
				if ds == nil {
					ds = []string{}
				}
			}
			digests[in.Image] = ds
		}
		items = append(items, toContainer(in, ds))
		names.add(l.ID, in)
	}
	return &payload.Containers{Runtime: "docker", Supported: true, Items: items}, names, nil
}

// endpoint は、待ち受けている 1 つのプロトコル、アドレス、ポート。
type endpoint struct {
	proto string
	addr  netip.Addr
	port  uint16
}

// ContainerNames は、コンテナの ID と、公開しているポートから、コンテナの名前を引く。
type ContainerNames struct {
	byID   map[string]string
	byPort map[endpoint]string
}

func (n *ContainerNames) add(id string, in dockerInspect) {
	name := printable(strings.TrimPrefix(in.Name, "/"))
	n.byID[id] = name
	for key, binds := range in.NetworkSettings.Ports {
		_, proto, _ := strings.Cut(key, "/")
		for _, b := range binds {
			// routed のネットワークでは HostPort が空。その場合、ホストでは待ち受けていない。
			port, err := strconv.ParseUint(b.HostPort, 10, 16)
			if err != nil || port == 0 {
				continue
			}
			if addr, err := netip.ParseAddr(b.HostIP); err == nil {
				n.byPort[endpoint{proto, addr.Unmap(), uint16(port)}] = name
			}
		}
	}
}

func toContainer(in dockerInspect, digests []string) payload.Container {
	c := payload.Container{
		Name:         strings.TrimPrefix(in.Name, "/"),
		Image:        in.Config.Image,
		ImageID:      in.Image,
		RepoDigests:  append([]string{}, digests...),
		State:        in.State.Status,
		RestartCount: in.RestartCount,
	}
	// healthcheck の無いコンテナは Health が無いか、Status が none。知らない値も null にする。
	if h := in.State.Health; h != nil {
		switch h.Status {
		case "starting", "healthy", "unhealthy":
			v := h.Status
			c.Health = &v
		}
	}
	if v, ok := in.Config.Labels[composeProjectLabel]; ok {
		c.ComposeProject = &v
	}
	if v, ok := in.Config.Labels[composeServiceLabel]; ok {
		c.ComposeService = &v
	}
	// 一度も起動していないコンテナは 0001-01-01T00:00:00Z になる。
	if t, err := time.Parse(time.RFC3339Nano, in.State.StartedAt); err == nil && t.Year() > 1 {
		s := in.State.StartedAt
		c.StartedAt = &s
	}
	return c
}

func (d *dockerClient) get(ctx context.Context, path string, v any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker"+path, nil)
	if err != nil {
		return err
	}
	res, err := d.http.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	if a := res.Header.Get("Api-Version"); a != "" {
		d.apiVersion = a
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxDockerResponse+1))
	if err != nil {
		return err
	}
	if len(body) > maxDockerResponse {
		return fmt.Errorf("応答が %d バイトを超える", maxDockerResponse)
	}
	if res.StatusCode == http.StatusNotFound {
		return errNotFound
	}
	if res.StatusCode != http.StatusOK {
		var m struct {
			Message string `json:"message"`
		}
		_ = json.Unmarshal(body, &m)
		return fmt.Errorf("HTTP %d: %s", res.StatusCode, firstLine(m.Message))
	}
	if err := json.Unmarshal(body, v); err != nil {
		return fmt.Errorf("応答を読めない: %w", err)
	}
	return nil
}

// wrap は、何をしていて失敗したかと、socket と API の版を付け、よくある原因を補う。
func (d *dockerClient) wrap(what string, err error) error {
	hint := ""
	switch {
	case errors.Is(err, syscall.EACCES):
		hint = "(実行ユーザーが docker グループに入っているか確かめる)"
	case errors.Is(err, syscall.ENOENT):
		hint = "(Docker が動いているか、docker_socket の設定を確かめる)"
	case errors.Is(err, syscall.ECONNREFUSED):
		hint = "(Docker が動いているか確かめる)"
	case errors.Is(err, context.DeadlineExceeded):
		hint = fmt.Sprintf("(%s の締め切りを過ぎた)", DockerTimeout)
	}
	api := ""
	if d.apiVersion != "" {
		api = ", API " + d.apiVersion
	}
	return fmt.Errorf("%sを取れない(%s%s): %w%s", what, d.socket, api, err, hint)
}

func firstLine(s string) string {
	s, _, _ = strings.Cut(strings.TrimSpace(s), "\n")
	return s
}
