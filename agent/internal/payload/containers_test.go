package payload

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestContainersFieldJSON(t *testing.T) {
	cases := []struct {
		name  string
		field ContainersField
		want  string
	}{
		{"省略", ContainersField{}, `"containers"` + "なし"},
		{"null", ContainersField{Present: true}, `"containers":null`},
		{"値", ContainersField{Present: true, Value: &Containers{Runtime: "none", Items: []Container{}}}, `"containers":{"runtime":"none","supported":false,"items":[]}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p := valid()
			p.Containers = c.field
			b, err := json.Marshal(p)
			if err != nil {
				t.Fatal(err)
			}
			s := string(b)
			if c.field.Present {
				if !strings.Contains(s, c.want) {
					t.Errorf("%s に %s が無い", s, c.want)
				}
			} else if strings.Contains(s, `"containers"`) {
				t.Errorf("省略されていない: %s", s)
			}
			var back Payload
			if err := json.Unmarshal(b, &back); err != nil {
				t.Fatal(err)
			}
			if back.Containers.Present != c.field.Present || (back.Containers.Value == nil) != (c.field.Value == nil) {
				t.Errorf("読み戻すと %+v", back.Containers)
			}
		})
	}
}

// bigContainers は、n 個のコンテナを作る。running(i) が true なら稼働中。
// 文字列と digest は上限いっぱい(digests 個)にする。
func bigContainers(n, digests int, running func(i int) bool) []Container {
	cs := make([]Container, n)
	for i := range cs {
		name := fmt.Sprintf("c-%04d-", i)
		name += strings.Repeat("n", MaxString-len(name))
		ds := make([]string, digests)
		for j := range ds {
			ds[j] = strings.Repeat("d", MaxString)
		}
		proj, svc := strings.Repeat("p", MaxString), strings.Repeat("s", MaxString)
		started := "2026-12-16T21:04:11.123456789Z"
		state := "exited"
		if running(i) {
			state = "running"
		}
		cs[i] = Container{Name: name, ComposeProject: &proj, ComposeService: &svc,
			Image: strings.Repeat("i", MaxString), ImageID: strings.Repeat("h", MaxString),
			RepoDigests: ds, State: state, StartedAt: &started}
	}
	return cs
}

func countState(cs []Container) (running, other int) {
	for _, c := range cs {
		if c.State == "running" {
			running++
		} else {
			other++
		}
	}
	return
}

// packages が無くても、上限いっぱいのコンテナで本文が収まること(計画の評価の B2)。
func TestSanitizeFitsContainersWithoutPackages(t *testing.T) {
	p := valid()
	// 偶数番が稼働中。後ろに稼働中が混ざっていても、停止中を先に減らす。
	setContainers(&p, dockerWith(bigContainers(MaxContainerItems, MaxRepoDigests, func(i int) bool { return i%2 == 0 })))
	if bodySize(&p) <= MaxBodyBytes {
		t.Fatalf("前提: 本文が上限を超える例にする(%d バイト)", bodySize(&p))
	}

	Sanitize(&p)
	if err := Validate(&p); err != nil {
		t.Fatalf("Sanitize の後も不正: %v", err)
	}
	if bodySize(&p) > MaxBodyBytes {
		t.Fatalf("本文 = %d", bodySize(&p))
	}
	running, other := countState(p.Containers.Value.Items)
	if running == 0 {
		t.Errorf("稼働中が 1 つも残っていない")
	}
	if other != 0 {
		t.Errorf("稼働中を減らしたのに、停止中が %d 個残っている", other)
	}
	if !hasSource(p.Errors, "containers") {
		t.Errorf("減らしたことが errors に無い: %+v", p.Errors)
	}
}

// packages と containers の両方が大きいとき、決めた順に減らすこと。
// 1. 更新(セキュリティでない) 2. 停止中 3. 更新(不明) 4. 稼働中 5. 更新(セキュリティ)
func TestSanitizeFitsBodyInOrder(t *testing.T) {
	p := valid()
	us := many(2000, 120, func(i int) *bool {
		switch i % 10 {
		case 9:
			return ptr(true)
		case 8:
			return nil
		}
		return ptr(false)
	})
	p.Packages = PackagesField{Present: true, Value: &Packages{Manager: "dnf", Upgradable: us}}
	setContainers(&p, dockerWith(bigContainers(400, 2, func(i int) bool { return i%2 == 1 })))

	Sanitize(&p)
	if err := Validate(&p); err != nil {
		t.Fatalf("Sanitize の後も不正: %v", err)
	}
	var sec, unk, non int
	for _, u := range p.Packages.Value.Upgradable {
		switch securityRank(u.Security) {
		case 0:
			sec++
		case 1:
			unk++
		default:
			non++
		}
	}
	running, stopped := countState(p.Containers.Value.Items)
	// この例では、4 段目(稼働中)の途中で収まる。
	if sec != 200 || unk != 0 || non != 0 || stopped != 0 || running == 0 || running >= 200 {
		t.Errorf("残り: セキュリティ %d、不明 %d、セキュリティでない %d、稼働中 %d、停止中 %d", sec, unk, non, running, stopped)
	}
	if !hasSource(p.Errors, "packages") || !hasSource(p.Errors, "containers") {
		t.Errorf("減らしたことが errors に無い: %+v", p.Errors)
	}
}

// 2 段目(停止中)の途中で収まる例。不明の更新と稼働中は全部残る。
func TestSanitizeFitsBodyStoppedBeforeUnknown(t *testing.T) {
	p := valid()
	us := many(2000, 120, func(i int) *bool {
		switch i % 10 {
		case 9:
			return ptr(true)
		case 8:
			return nil
		}
		return ptr(false)
	})
	p.Packages = PackagesField{Present: true, Value: &Packages{Manager: "dnf", Upgradable: us}}
	setContainers(&p, dockerWith(bigContainers(60, 0, func(i int) bool { return i%2 == 1 })))

	Sanitize(&p)
	if err := Validate(&p); err != nil {
		t.Fatalf("Sanitize の後も不正: %v", err)
	}
	var sec, unk, non int
	for _, u := range p.Packages.Value.Upgradable {
		switch securityRank(u.Security) {
		case 0:
			sec++
		case 1:
			unk++
		default:
			non++
		}
	}
	running, stopped := countState(p.Containers.Value.Items)
	if sec != 200 || unk != 200 || non != 0 || running != 30 || stopped == 0 || stopped >= 30 {
		t.Errorf("残り: セキュリティ %d、不明 %d、セキュリティでない %d、稼働中 %d、停止中 %d", sec, unk, non, running, stopped)
	}
}

func TestSanitizeContainerFields(t *testing.T) {
	p := valid()
	bad := "0001-01-01 never"
	long := strings.Repeat("ほ", 200) // 600 バイト
	c := Container{Name: long, ComposeProject: &long, Image: "busybox", ImageID: "sha256:aa",
		RepoDigests: make([]string, MaxRepoDigests+3), State: "running", StartedAt: &bad}
	setContainers(&p, dockerWith([]Container{c, {Name: "x", Image: "y", ImageID: "z", State: "created"}}))

	Sanitize(&p)
	if err := Validate(&p); err != nil {
		t.Fatalf("Sanitize の後も不正: %v", err)
	}
	got := p.Containers.Value.Items
	if len(got[0].RepoDigests) != MaxRepoDigests || got[0].StartedAt != nil || len(*got[0].ComposeProject) > MaxString {
		t.Errorf("収まっていない: digests %d, started_at %v", len(got[0].RepoDigests), got[0].StartedAt)
	}
	if got[1].RepoDigests == nil {
		t.Error("repo_digests の nil を [] にしていない")
	}
}

func TestSanitizeCapsContainerCountKeepingRunning(t *testing.T) {
	p := valid()
	items := make([]Container, MaxContainerItems+50)
	for i := range items {
		items[i] = Container{Name: fmt.Sprint(i), Image: "i", ImageID: "h", RepoDigests: []string{}, State: "exited"}
	}
	items[len(items)-1].State = "running" // 最後の稼働中が、件数の切り詰めで落ちないこと
	setContainers(&p, dockerWith(items))
	Sanitize(&p)
	got := p.Containers.Value.Items
	if len(got) != MaxContainerItems || got[0].State != "running" {
		t.Errorf("件数 %d、先頭 %q", len(got), got[0].State)
	}
	if err := Validate(&p); err != nil {
		t.Error(err)
	}
}

func TestIsTimestamp(t *testing.T) {
	for s, want := range map[string]bool{
		"2026-12-16T21:04:11.123456789Z": true,
		"2026-12-16T21:04:11+09:00":      true,
		"2026-12-16T21:04:11,5Z":         false, // Go の time.Parse は受け付けるが、Worker は拒む
		"2026-12-16T21:04:11":            false,
		"2026-13-16T21:04:11Z":           false,
		"0001-01-01 never":               false,
	} {
		if got := isTimestamp(s); got != want {
			t.Errorf("isTimestamp(%q) = %v", s, got)
		}
	}
}
