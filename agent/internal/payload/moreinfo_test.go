package payload

import (
	"fmt"
	"strings"
	"testing"
)

func okLogin() Login { return Login{User: "alice", At: "2026-12-17T01:23:45Z", TTY: "pts/0"} }

func okInterface() Interface {
	return Interface{Name: "eth0", State: "up", Addresses: []string{"192.0.2.1/24"}}
}

func setLogins(p *Payload, items ...Login) {
	p.Logins = LoginsField{Present: true, Value: &Logins{FromIncluded: true, Items: items}}
}

func setNetwork(p *Payload, items ...Interface) {
	p.Network = NetworkField{Present: true, Value: &Network{Interfaces: items}}
}

func repeat[T any](n int, v T) []T {
	out := make([]T, n)
	for i := range out {
		out[i] = v
	}
	return out
}

// 制限を超えた値を Validate が拒み、Sanitize が収めること。
func TestMoreInfoLimits(t *testing.T) {
	const big = MaxSafeInteger + 1
	long := strings.Repeat("x", 300)
	withLogin := func(f func(*Login)) func(*Payload) {
		return func(p *Payload) { l := okLogin(); f(&l); setLogins(p, l) }
	}
	withIf := func(f func(*Interface)) func(*Payload) {
		return func(p *Payload) { i := okInterface(); f(&i); setNetwork(p, i) }
	}
	cases := map[string]func(*Payload){
		"swap_total":        func(p *Payload) { p.Resources.SwapTotalBytes = ptr(uint64(big)) },
		"swap_used":         func(p *Payload) { p.Resources.SwapUsedBytes = ptr(uint64(big)) },
		"inodes_total":      func(p *Payload) { p.Resources.Disks = []Disk{{Mount: "/", InodesTotal: ptr(uint64(big))}} },
		"inodes_used":       func(p *Payload) { p.Resources.Disks = []Disk{{Mount: "/", InodesUsed: ptr(uint64(big))}} },
		"logins の件数":        func(p *Payload) { setLogins(p, repeat(MaxLogins+1, okLogin())...) },
		"logins が null":     func(p *Payload) { setLogins(p) },
		"user":              withLogin(func(l *Login) { l.User = long }),
		"tty":               withLogin(func(l *Login) { l.TTY = long }),
		"from":              withLogin(func(l *Login) { l.From = &long }),
		"interfaces の件数":    func(p *Payload) { setNetwork(p, repeat(MaxInterfaces+1, okInterface())...) },
		"interfaces が null": func(p *Payload) { setNetwork(p) },
		"name":              withIf(func(i *Interface) { i.Name = long }),
		"state":             withIf(func(i *Interface) { i.State = long }),
		"addresses の件数":     withIf(func(i *Interface) { i.Addresses = repeat(MaxAddresses+1, "192.0.2.1/24") }),
		"addresses が null":  withIf(func(i *Interface) { i.Addresses = nil }),
		"address":           withIf(func(i *Interface) { i.Addresses = []string{long} }),
	}
	for n := range 6 {
		cases[fmt.Sprintf("累計 %d", n)] = withIf(func(i *Interface) { *i.counters()[n] = big })
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			p := valid()
			mutate(&p)
			if Validate(&p) == nil {
				t.Fatal("拒否されなかった")
			}
			Sanitize(&p)
			if err := Validate(&p); err != nil {
				t.Fatalf("Sanitize の後も制限に収まらない: %v", err)
			}
		})
	}
	// 収めようの無い値(コードの誤り)は、送る前に止める。
	for name, mutate := range map[string]func(*Payload){
		"mode": func(p *Payload) { p.Host.AutoUpdates = AutoUpdatesField{Present: true, Value: &AutoUpdates{Mode: "x"}} },
		"scope": func(p *Payload) {
			p.Host.AutoUpdates = AutoUpdatesField{Present: true, Value: &AutoUpdates{Mode: "off", Scope: ptr("x")}}
		},
		"at": withLogin(func(l *Login) { l.At = "12026-12-17T01:23:45Z" }),
	} {
		p := valid()
		mutate(&p)
		if Validate(&p) == nil {
			t.Errorf("%s が拒否されなかった", name)
		}
	}
}

// 新しい項目が上限いっぱいでも、ほかの一覧を減らせば本文が収まること。
func TestMoreInfoFitsBody(t *testing.T) {
	p := valid()
	esc := func(n int) string { return strings.Repeat("<", n) } // JSON では 6 バイト
	l := okLogin()
	l.User, l.TTY, l.From = esc(MaxLoginUser), esc(MaxLoginTTY), ptr(esc(MaxLoginFrom))
	setLogins(&p, repeat(MaxLogins, l)...)
	i := okInterface()
	i.Addresses = repeat(MaxAddresses, strings.Repeat("f", MaxAddress))
	for _, c := range i.counters() {
		*c = MaxSafeInteger
	}
	setNetwork(&p, repeat(MaxInterfaces, i)...)
	p.Packages = PackagesField{Present: true, Value: &Packages{Manager: "apt", Upgradable: many(MaxUpgradable, 200, func(int) *bool { return nil })}}
	setSystemd(&p, &Systemd{Failed: repeat(MaxFailedUnits, FailedUnit{Unit: esc(MaxUnit), Load: "loaded", Description: esc(MaxUnitDescription)})})
	Sanitize(&p)
	if err := Validate(&p); err != nil {
		t.Fatal(err)
	}
	if len(p.Logins.Value.Items) != MaxLogins || len(p.Network.Value.Interfaces) != MaxInterfaces {
		t.Error("logins と network は減らさない")
	}
}
