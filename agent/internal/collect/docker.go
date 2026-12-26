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
	// inspectTimeout は、inspect 1 回の締め切り。応答しないコンテナ 1 個で、全体の締め切りを使い切らないため。
	inspectTimeout = 5 * time.Second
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
// 一部のコンテナの詳細だけを取れなければ、一覧にある分だけを Incomplete を付けて返し、理由を Partial のエラーで返す。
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

// dockerList は、GET /containers/json の要素のうち使う項目。ID のほかは、inspect が失敗したときに使う。
type dockerList struct {
	ID      string            `json:"Id"`
	Names   []string          `json:"Names"`
	Image   string            `json:"Image"`
	ImageID string            `json:"ImageID"`
	State   string            `json:"State"`
	Status  string            `json:"Status"`
	Labels  map[string]string `json:"Labels"`
	Ports   []struct {
		IP         string `json:"IP"`
		PublicPort uint16 `json:"PublicPort"`
		Type       string `json:"Type"`
	} `json:"Ports"`
}

// name は、コンテナの名前。Names には、link の別名(/ほかのコンテナ/別名)が混ざることがある。
func (l dockerList) name() string {
	for _, n := range l.Names {
		if n = strings.TrimPrefix(n, "/"); n != "" && !strings.Contains(n, "/") {
			return n
		}
	}
	return l.ID[:min(12, len(l.ID))]
}

// container は、inspect が失敗したコンテナを、一覧にある分だけで作る。
func (l dockerList) container() payload.Container {
	c := payload.Container{
		Name: l.name(), Image: l.Image, ImageID: l.ImageID, RepoDigests: []string{}, State: l.State, Incomplete: true,
	}
	// 一覧の health は、「Up 2 hours (unhealthy)」のような文の終わりにだけある。
	for suffix, v := range map[string]string{"(healthy)": "healthy", "(unhealthy)": "unhealthy", "(health: starting)": "starting"} {
		if strings.HasSuffix(l.Status, suffix) {
			c.Health = &v
		}
	}
	setCompose(&c, l.Labels)
	return c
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
	ID          string   `json:"Id"`
	RepoDigests []string `json:"RepoDigests"`
}

var (
	errNotFound = errors.New("見つからない")
	// errEmptyInspect は、JSON としては読めたが、必ずあるはずの項目(コンテナの名前と状態、イメージの ID)が無い応答({} など)。
	errEmptyInspect = errors.New("応答に必要な項目が無い")
)

func (d *dockerClient) collect(ctx context.Context) (*payload.Containers, *ContainerNames, error) {
	var list []dockerList
	if err := d.get(ctx, "/containers/json?all=1", &list); err != nil {
		return nil, nil, d.wrap("コンテナの一覧", err)
	}
	items := make([]payload.Container, 0, len(list))
	digests := map[string][]string{} // nil は、取れなかったイメージ(同じイメージで何度も待たない)
	var badContainers, badImages failures
	detailed := false // 1 個でも、コンテナの詳細を取れたか
	names := &ContainerNames{byID: map[string]string{}, byPort: map[endpoint]string{}}
	for _, l := range list {
		var in dockerInspect
		err := d.inspect(ctx, "/containers/"+url.PathEscape(l.ID)+"/json", &in)
		if errors.Is(err, errNotFound) {
			continue // 一覧の後に消えた
		}
		if err == nil && (in.Name == "" || in.State.Status == "") {
			err = errEmptyInspect
		}
		if err != nil {
			badContainers.add(l.name(), err)
			items = append(items, l.container())
			names.addListed(l)
			continue
		}
		detailed = true
		ds, ok := digests[in.Image]
		if !ok {
			var img dockerImage
			err := d.inspect(ctx, "/images/"+url.PathEscape(in.Image)+"/json", &img)
			if err == nil && img.ID == "" {
				err = errEmptyInspect
			}
			switch {
			case errors.Is(err, errNotFound):
				ds = []string{}
			case err != nil:
				badImages.add(in.Config.Image, err)
			default:
				ds = img.RepoDigests
				if ds == nil {
					ds = []string{}
				}
			}
			digests[in.Image] = ds
		}
		c := toContainer(in, ds)
		c.Incomplete = ds == nil
		items = append(items, c)
		names.add(l.ID, in)
	}
	// 1 個も取れなければ、Docker 全体の不調とみて、一覧も送らない。送ると、Worker が前回の digest を失い、
	// 分かっていた更新が画面から消える。
	if badContainers.first != nil && !detailed {
		return nil, nil, d.wrap("コンテナの詳細(1 個も)", badContainers.first)
	}
	return &payload.Containers{Runtime: "docker", Supported: true, Items: items}, names, inspectError(badContainers, badImages)
}

// inspectError は、詳細を取れなかったことを 1 つの Partial にまとめる。何も無ければ nil。
// errors の 1 件は 512 バイトで切られるので、理由を先に、名前を後に書く。
func inspectError(containers, images failures) error {
	var reasons, targets []string
	for _, f := range []struct {
		what string
		failures
	}{{"コンテナ", containers}, {"イメージ", images}} {
		if f.first == nil {
			continue
		}
		err := f.first
		// 要求のパス(コンテナの ID)は、名前を書くので要らない。
		if u := (*url.Error)(nil); errors.As(err, &u) {
			err = u.Err
		}
		reasons = append(reasons, fmt.Sprintf("%sの詳細を取れない: %s%s", f.what, clip(err.Error(), 100), hint(err)))
		targets = append(targets, fmt.Sprintf("%s %d 件: %s", f.what, f.n, f.sample()))
	}
	if reasons == nil {
		return nil
	}
	return Partial(fmt.Errorf("%s(%s)", strings.Join(reasons, "、"), strings.Join(targets, "、")))
}

func clip(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n]) + "…"
	}
	return s
}

// failures は、取れなかったものの数、先頭の数件の名前、最初の理由。
type failures struct {
	n     int
	names []string
	first error
}

func (f *failures) add(name string, err error) {
	f.n++
	if len(f.names) < 3 {
		f.names = append(f.names, clip(printable(name), 40))
	}
	if f.first == nil {
		f.first = err
	}
}

func (f failures) sample() string {
	s := strings.Join(f.names, "、")
	if f.n > len(f.names) {
		s += " など"
	}
	return s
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

// addListed は、inspect が失敗したコンテナを、一覧にある分だけで足す。
func (n *ContainerNames) addListed(l dockerList) {
	name := printable(l.name())
	n.byID[l.ID] = name
	for _, p := range l.Ports {
		if addr, err := netip.ParseAddr(p.IP); err == nil && p.PublicPort != 0 {
			n.byPort[endpoint{p.Type, addr.Unmap(), p.PublicPort}] = name
		}
	}
}

func setCompose(c *payload.Container, labels map[string]string) {
	if v, ok := labels[composeProjectLabel]; ok {
		c.ComposeProject = &v
	}
	if v, ok := labels[composeServiceLabel]; ok {
		c.ComposeService = &v
	}
}

func toContainer(in dockerInspect, digests []string) payload.Container {
	c := payload.Container{
		Name:         strings.TrimPrefix(in.Name, "/"),
		Image:        in.Config.Image,
		ImageID:      in.Image,
		RepoDigests:  append([]string{}, digests...),
		State:        in.State.Status,
		RestartCount: &in.RestartCount,
	}
	// healthcheck の無いコンテナは Health が無いか、Status が none。知らない値も null にする。
	if h := in.State.Health; h != nil {
		switch h.Status {
		case "starting", "healthy", "unhealthy":
			v := h.Status
			c.Health = &v
		}
	}
	setCompose(&c, in.Config.Labels)
	// 一度も起動していないコンテナは 0001-01-01T00:00:00Z になる。
	if t, err := time.Parse(time.RFC3339Nano, in.State.StartedAt); err == nil && t.Year() > 1 {
		s := in.State.StartedAt
		c.StartedAt = &s
	}
	return c
}

// inspect は、短い締め切りを付けた get。
func (d *dockerClient) inspect(ctx context.Context, path string, v any) error {
	ctx, cancel := context.WithTimeout(ctx, inspectTimeout)
	defer cancel()
	return d.get(ctx, path, v)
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
	api := ""
	if d.apiVersion != "" {
		api = ", API " + d.apiVersion
	}
	return fmt.Errorf("%sを取れない(%s%s): %w%s", what, d.socket, api, err, hint(err))
}

func hint(err error) string {
	switch {
	case errors.Is(err, syscall.EACCES):
		return "(実行ユーザーが docker グループに入っているか確かめる)"
	case errors.Is(err, syscall.ENOENT):
		return "(Docker が動いているか、docker_socket の設定を確かめる)"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "(Docker が動いているか確かめる)"
	case errors.Is(err, context.DeadlineExceeded):
		return "(締め切りまでに応答が無かった)"
	}
	return ""
}

func firstLine(s string) string {
	s, _, _ = strings.Cut(strings.TrimSpace(s), "\n")
	return s
}
