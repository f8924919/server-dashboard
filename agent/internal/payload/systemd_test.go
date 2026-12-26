package payload

import (
	"encoding/json"
	"strings"
	"testing"
)

func setSystemd(p *Payload, sd *Systemd) {
	p.Systemd = SystemdField{Present: true, Value: sd}
}

func TestSystemdFieldJSON(t *testing.T) {
	p := valid()
	b, _ := json.Marshal(p)
	if strings.Contains(string(b), `"systemd"`) {
		t.Errorf("省略のとき systemd を出した: %s", b)
	}
	p.Systemd = SystemdField{Present: true}
	b, _ = json.Marshal(p)
	if !strings.Contains(string(b), `"systemd":null`) {
		t.Errorf("取得失敗は null: %s", b)
	}
	setSystemd(&p, &Systemd{Failed: []FailedUnit{}})
	b, _ = json.Marshal(p)
	if !strings.Contains(string(b), `"systemd":{"failed":[]}`) {
		t.Errorf("失敗なしは空の配列: %s", b)
	}
}

func TestValidateRejectsSystemdAndHealth(t *testing.T) {
	unit := FailedUnit{Unit: "a.service", Load: "loaded", Description: "A"}
	cases := map[string]func(p *Payload){
		"failed が null": func(p *Payload) { setSystemd(p, &Systemd{}) },
		"unit が多すぎる": func(p *Payload) {
			us := make([]FailedUnit, MaxFailedUnits+1)
			for i := range us {
				us[i] = unit
			}
			setSystemd(p, &Systemd{Failed: us})
		},
		"unit が長い": func(p *Payload) {
			u := unit
			u.Unit = strings.Repeat("u", MaxUnit+1)
			setSystemd(p, &Systemd{Failed: []FailedUnit{u}})
		},
		"load が長い": func(p *Payload) {
			u := unit
			u.Load = strings.Repeat("l", MaxUnitLoad+1)
			setSystemd(p, &Systemd{Failed: []FailedUnit{u}})
		},
		"description が長い": func(p *Payload) {
			u := unit
			u.Description = strings.Repeat("d", MaxUnitDescription+1)
			setSystemd(p, &Systemd{Failed: []FailedUnit{u}})
		},
		"未知の health": func(p *Payload) {
			c := okContainer()
			c.Health = ptr("none")
			setContainers(p, dockerWith([]Container{c}))
		},
		"restart_count が大きすぎる": func(p *Payload) {
			c := okContainer()
			c.RestartCount = ptr(uint64(MaxSafeInteger + 1))
			setContainers(p, dockerWith([]Container{c}))
		},
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			p := valid()
			mutate(&p)
			if err := Validate(&p); err == nil {
				t.Fatal("拒否されなかった")
			}
		})
	}
	// 受け付ける側
	p := valid()
	c := okContainer()
	c.Health = ptr("unhealthy")
	c.RestartCount = ptr(uint64(MaxSafeInteger))
	setContainers(&p, dockerWith([]Container{c}))
	setSystemd(&p, &Systemd{Failed: []FailedUnit{unit}})
	if err := Validate(&p); err != nil {
		t.Errorf("正しいものを拒否した: %v", err)
	}
}

func TestSanitizeSystemdAndHealth(t *testing.T) {
	p := valid()
	c := okContainer()
	c.Health = ptr("weird")
	c.RestartCount = ptr(uint64(MaxSafeInteger + 5))
	setContainers(&p, dockerWith([]Container{c}))
	us := make([]FailedUnit, MaxFailedUnits+20)
	for i := range us {
		us[i] = FailedUnit{Unit: strings.Repeat("ほ", 100), Load: strings.Repeat("l", 40), Description: strings.Repeat("d", 300)}
	}
	setSystemd(&p, &Systemd{Failed: us})

	Sanitize(&p)
	if err := Validate(&p); err != nil {
		t.Fatalf("Sanitize の後も不正: %v", err)
	}
	got := p.Containers.Value.Items[0]
	if got.Health != nil || *got.RestartCount != MaxSafeInteger {
		t.Errorf("health=%v restart=%d", got.Health, *got.RestartCount)
	}
	if n := len(p.Systemd.Value.Failed); n != MaxFailedUnits {
		t.Errorf("unit = %d", n)
	}
	if !hasSource(p.Errors, "systemd") {
		t.Errorf("減らしたことが errors に無い: %+v", p.Errors)
	}
}

// 最悪の systemd(上限の件数、上限の長さ、6 バイトになるエスケープ)は、それだけで本文の上限を超える。
// 減らす順の最後の段で収め、セキュリティの更新はその前に減らす。
func TestSanitizeFitsSystemdLast(t *testing.T) {
	p := valid()
	worst := strings.Repeat("\x01", MaxUnit)
	us := make([]FailedUnit, MaxFailedUnits)
	for i := range us {
		us[i] = FailedUnit{Unit: worst, Load: strings.Repeat("\x01", MaxUnitLoad), Description: worst}
	}
	setSystemd(&p, &Systemd{Failed: us})
	p.Packages = PackagesField{Present: true, Value: &Packages{Manager: "dnf", Upgradable: many(50, 20, func(int) *bool { return ptr(true) })}}
	if bodySize(&p) <= MaxBodyBytes {
		t.Fatalf("前提: 本文が上限を超える例にする(%d バイト)", bodySize(&p))
	}

	Sanitize(&p)
	if err := Validate(&p); err != nil {
		t.Fatalf("Sanitize の後も不正: %v", err)
	}
	n := len(p.Systemd.Value.Failed)
	if n == 0 || n >= MaxFailedUnits || len(p.Packages.Value.Upgradable) != 0 {
		t.Errorf("unit %d 個、更新 %d 件", n, len(p.Packages.Value.Upgradable))
	}
	if !hasSource(p.Errors, "systemd") || !hasSource(p.Errors, "packages") {
		t.Errorf("減らしたことが errors に無い: %+v", p.Errors)
	}
}
