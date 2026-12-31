package payload

import (
	"fmt"
	"strings"
	"testing"
)

func withPools(items []ZFSPool) *Payload {
	p := valid()
	p.ZFSPools = ZFSPoolsField{Present: true, Value: &ZFSPools{Items: items}}
	return &p
}

func TestSanitizeZFSPools(t *testing.T) {
	var items []ZFSPool
	for i := range MaxZFSPools + 1 {
		items = append(items, ZFSPool{Name: fmt.Sprintf("p%d", i), State: "ONLINE"})
	}
	items[MaxZFSPools].State = "DEGRADED"
	p := withPools(items)
	if Validate(p) == nil {
		t.Error("Validate が、多すぎるプールを通した")
	}
	Sanitize(p)
	if err := Validate(p); err != nil {
		t.Fatal(err)
	}
	if got := p.ZFSPools.Value.Items; len(got) != MaxZFSPools || got[0].State != "DEGRADED" || got[1].Name != "p0" {
		t.Errorf("異常なプールを先に残す: %+v", got)
	}
	if len(p.Errors) != 1 || p.Errors[0].Source != "zfs_pools" {
		t.Errorf("errors = %+v", p.Errors)
	}
}

func TestSanitizeZFSPoolStrings(t *testing.T) {
	for _, z := range []ZFSPool{
		{Name: strings.Repeat("n", MaxZFSPoolName+1), State: "ONLINE"},
		{Name: "tank", State: strings.Repeat("S", MaxZFSPoolState+1)},
	} {
		p := withPools([]ZFSPool{z})
		if Validate(p) == nil {
			t.Error("Validate が、長い文字列を通した")
		}
		Sanitize(p)
		if err := Validate(p); err != nil {
			t.Error(err)
		}
	}
}

func TestSanitizeZFSPoolsNil(t *testing.T) {
	p := withPools(nil)
	if Validate(p) == nil {
		t.Error("Validate が、null の一覧を通した")
	}
	Sanitize(p)
	if err := Validate(p); err != nil {
		t.Error(err)
	}
}
