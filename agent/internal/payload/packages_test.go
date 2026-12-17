package payload

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func ptr[T any](v T) *T { return &v }

// packages は、省略、null、オブジェクトの 3 通りで書き分ける(docs/spec/ingest-api.md)。
func TestPackagesFieldJSON(t *testing.T) {
	cases := []struct {
		name  string
		field PackagesField
		want  string // packages の値。空なら項目が無いこと
	}{
		{"省略", PackagesField{}, ""},
		{"取得失敗", PackagesField{Present: true}, "null"},
		{"一覧", PackagesField{Present: true, Value: &Packages{Manager: "apt", Upgradable: []PackageUpdate{}}},
			`{"manager":"apt","checked_at":null,"upgradable":[]}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			p := valid()
			p.Packages = c.field
			b, err := json.Marshal(p)
			if err != nil {
				t.Fatal(err)
			}
			var m map[string]json.RawMessage
			if err := json.Unmarshal(b, &m); err != nil {
				t.Fatal(err)
			}
			got, ok := m["packages"]
			if c.want == "" {
				if ok {
					t.Fatalf("packages があってはいけない: %s", got)
				}
				return
			}
			if string(got) != c.want {
				t.Errorf("packages = %s, want %s", got, c.want)
			}
		})
	}
}

func many(n, versionLen int, security func(i int) *bool) []PackageUpdate {
	v := strings.Repeat("9", versionLen)
	us := make([]PackageUpdate, n)
	for i := range us {
		us[i] = PackageUpdate{Name: fmt.Sprintf("pkg-%05d", i), Current: v + "-1", Candidate: v + "-2", Security: security(i)}
	}
	return us
}

// 更新が溜まったサーバーで本文が 256 KiB を超え、全体が拒否されることを防ぐ(計画の評価の B1)。
func TestSanitizeFitsBodyKeepingSecurityFirst(t *testing.T) {
	p := valid()
	// 2000 件、版の文字列が長い。セキュリティは 10 件に 1 件で、後ろの方に散らばる。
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
	if bodySize(&p) <= MaxBodyBytes {
		t.Fatalf("前提: 本文が上限を超える例にする(%d バイト)", bodySize(&p))
	}

	Sanitize(&p)
	if err := Validate(&p); err != nil {
		t.Fatalf("Sanitize の後も不正: %v", err)
	}
	got := p.Packages.Value.Upgradable
	if len(got) == 0 || len(got) >= 2000 {
		t.Fatalf("件数 = %d", len(got))
	}
	security := 0
	for _, u := range got {
		if u.Security != nil && *u.Security {
			security++
		}
	}
	if security != 200 {
		t.Errorf("セキュリティの更新 %d 件のうち %d 件しか残っていない", 200, security)
	}
	if !hasSource(p.Errors, "packages") {
		t.Errorf("切り詰めたことが errors に無い: %+v", p.Errors)
	}
}

func TestSanitizeCapsUpgradableCount(t *testing.T) {
	p := valid()
	p.Packages = PackagesField{Present: true, Value: &Packages{Manager: "apt",
		Upgradable: many(2500, 1, func(int) *bool { return ptr(false) })}}
	Sanitize(&p)
	if n := len(p.Packages.Value.Upgradable); n != MaxUpgradable {
		t.Errorf("件数 = %d, want %d", n, MaxUpgradable)
	}
	if err := Validate(&p); err != nil {
		t.Error(err)
	}
}

func TestValidateRejectsOversizedBody(t *testing.T) {
	p := valid()
	p.Packages = PackagesField{Present: true, Value: &Packages{Manager: "dnf",
		Upgradable: many(2000, 200, func(int) *bool { return nil })}}
	if err := Validate(&p); err == nil || !strings.Contains(err.Error(), "本文") {
		t.Errorf("err = %v, want 本文の大きさの誤り", err)
	}
}

func hasSource(es []CollectError, src string) bool {
	for _, e := range es {
		if e.Source == src {
			return true
		}
	}
	return false
}
