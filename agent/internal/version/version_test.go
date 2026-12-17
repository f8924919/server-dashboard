package version

import "testing"

func TestString(t *testing.T) {
	orig := Version
	t.Cleanup(func() { Version = orig })

	cases := []struct {
		name, in, want string
	}{
		{"既定", "dev", "dev"},
		{"リリースの版", "0.1.0", "0.1.0"},
		{"空のときは dev", "", "dev"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			Version = c.in
			if got := String(); got != c.want {
				t.Errorf("String() = %q, want %q", got, c.want)
			}
		})
	}
}
