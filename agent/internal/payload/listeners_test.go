package payload

import (
	"fmt"
	"strings"
	"testing"
)

func listenerItem(proto string, port uint16, addrs ...string) Listener {
	return Listener{Protocol: proto, Port: port, Addresses: addrs}
}

func withListeners(items ...Listener) *Payload {
	p := valid()
	p.Listeners = ListenersField{Present: true, Value: &Listeners{Items: items}}
	return &p
}

// 1 件の形の違いで、本文全体が拒否されないこと。
func TestSanitizeListenersDropsInvalid(t *testing.T) {
	p := withListeners(
		listenerItem("tcp", 0, "0.0.0.0"),
		listenerItem("sctp", 1, "0.0.0.0"),
		listenerItem("tcp", 2),
		listenerItem("tcp", 3, strings.Repeat("x", MaxAddress+1)),
		listenerItem("udp", 4, "::"),
	)
	if Validate(p) == nil {
		t.Error("Validate が、形の違う項目を通した")
	}
	Sanitize(p)
	if err := Validate(p); err != nil {
		t.Fatal(err)
	}
	if items := p.Listeners.Value.Items; len(items) != 1 || items[0].Port != 4 {
		t.Errorf("items = %+v", items)
	}
	if len(p.Errors) != 1 || p.Errors[0].Source != "listeners" || !strings.Contains(p.Errors[0].Message, "4 件捨てた") {
		t.Errorf("errors = %+v", p.Errors)
	}
}

func TestSanitizeListenersLimits(t *testing.T) {
	var items []Listener
	for i := range MaxListeners + 1 {
		items = append(items, listenerItem("tcp", uint16(i+1), "0.0.0.0"))
	}
	for i := range MaxAddresses {
		items[0].Addresses = append(items[0].Addresses, fmt.Sprintf("192.0.2.%d", i))
	}
	long := strings.Repeat("あ", 300)
	unit, container := long, long
	items[1].Unit, items[1].Container = &unit, &container
	p := withListeners(items...)
	if Validate(p) == nil {
		t.Error("Validate が、制限を超えたものを通した")
	}
	Sanitize(p)
	if err := Validate(p); err != nil {
		t.Fatal(err)
	}
	got := p.Listeners.Value.Items
	if len(got) != MaxListeners || got[len(got)-1].Port != MaxListeners {
		t.Errorf("先頭の %d 件を残していない: %d 件", MaxListeners, len(got))
	}
	if a := got[0].Addresses; len(a) != MaxAddresses || a[0] != "0.0.0.0" {
		t.Errorf("addresses = %v", a)
	}
	if len(*got[1].Unit) > MaxUnit || len(*got[1].Container) > MaxString {
		t.Error("unit か container が長い")
	}
}

func TestSanitizeListenersNilItems(t *testing.T) {
	p := withListeners()
	p.Listeners.Value.Items = nil
	Sanitize(p)
	if p.Listeners.Value.Items == nil || len(p.Errors) != 0 {
		t.Errorf("null でなく空にする: %+v", p)
	}
}

// 最悪の大きさでも本文が上限に収まり、失敗した unit は残ること。
func TestSanitizeListenersFitsBody(t *testing.T) {
	esc := strings.Repeat("<", MaxUnit) // JSON では 1 文字が 6 バイトになる
	var items []Listener
	for i := range MaxListeners {
		u, c := esc, esc+esc
		items = append(items, Listener{Protocol: "tcp", Port: uint16(i + 1), Addresses: []string{"0.0.0.0"}, Unit: &u, Container: &c})
	}
	p := withListeners(items...)
	p.Systemd = SystemdField{Present: true, Value: &Systemd{Failed: []FailedUnit{{Unit: "a.service"}}}}
	Sanitize(p)
	if err := Validate(p); err != nil {
		t.Fatal(err)
	}
	n := len(p.Listeners.Value.Items)
	if n == 0 || n == MaxListeners || p.Listeners.Value.Items[0].Port != 1 || len(p.Systemd.Value.Failed) != 1 {
		t.Errorf("listeners %d 件、failed %d 件", n, len(p.Systemd.Value.Failed))
	}
	if len(p.Errors) != 1 || p.Errors[0].Source != "listeners" {
		t.Errorf("errors = %+v", p.Errors)
	}
}
