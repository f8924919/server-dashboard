package collect

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

// ErrNoWtmp は、/var/log/wtmp が無いこと。logins を省略する。
var ErrNoWtmp = errors.New("/var/log/wtmp が無い")

const (
	// maxWtmpRead は、1 つのファイルから読む量の上限。後ろから読む。
	maxWtmpRead = 4 << 20
	// userProcess は、ログインの記録の種類(utmp.h の USER_PROCESS)。
	userProcess = 7
	// maxLoginUnix は、9999 年の終わり。
	maxLoginUnix = 253402300799
)

// utmpLayout は、struct utmp の、arch で違う部分。ほかの位置は同じ:
// type 0(16 ビット)、line 8(32 バイト)、user 44(32 バイト)、host 76(256 バイト)。
type utmpLayout struct {
	size int
	sec  func(rec []byte) int64
}

// 64 ビットの x86 の glibc は 32 ビットと同じ形(秒が 32 ビット)を使い、arm64 は 64 ビットの秒を使う。
var utmpLayouts = map[string]utmpLayout{
	"amd64": {384, func(r []byte) int64 { return int64(binary.LittleEndian.Uint32(r[340:])) }},
	"arm64": {400, func(r []byte) int64 { return int64(binary.LittleEndian.Uint64(r[344:])) }},
}

// rotatedWtmp は、回転した wtmp の名前(圧縮したものは含めない)。
var rotatedWtmp = regexp.MustCompile(`^wtmp(\.1|-\d{8})$`)

// Logins は、直近のログインを新しい順に返す。withSource が false なら接続元を入れない。
// 回転した直前の wtmp だけが読めなければ、今の wtmp の分と、一部だけの失敗(IsPartial)を返す。
func Logins(sys System, withSource bool) (*payload.Logins, error) {
	layout, ok := utmpLayouts[sys.Arch]
	if !ok {
		return nil, fmt.Errorf("この arch(%s)の wtmp は読めない", sys.Arch)
	}
	dir := filepath.Join(sys.Root, "var/log")
	items, err := readWtmp(filepath.Join(dir, "wtmp"), layout, payload.MaxLogins)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, ErrNoWtmp
	}
	if err != nil {
		return nil, err
	}
	var partial error
	if len(items) < payload.MaxLogins {
		more, err := readPreviousWtmp(dir, layout, payload.MaxLogins-len(items))
		if err != nil {
			if len(items) == 0 {
				return nil, err // 空の一覧を送ると「記録なし」に見える
			}
			partial = Partial(fmt.Errorf("回転した wtmp を読めない: %w", err))
		}
		items = append(items, more...)
	}
	if !withSource {
		for i := range items {
			items[i].From = nil
		}
	}
	return &payload.Logins{FromIncluded: withSource, Items: items}, partial
}

// readPreviousWtmp は、回転した直前の wtmp から読む。無ければ nil。
func readPreviousWtmp(dir string, layout utmpLayout, limit int) ([]payload.Login, error) {
	prev, err := previousWtmp(dir)
	if err != nil || prev == "" {
		return nil, err
	}
	return readWtmp(prev, layout, limit)
}

// previousWtmp は、回転した wtmp のうち、いちばん新しいもの。無ければ空文字列。
func previousWtmp(dir string) (string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return "", err
	}
	var path string
	var at time.Time
	for _, e := range entries {
		if !rotatedWtmp.MatchString(e.Name()) {
			continue
		}
		info, err := e.Info()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		if path == "" || info.ModTime().After(at) {
			path, at = filepath.Join(dir, e.Name()), info.ModTime()
		}
	}
	return path, nil
}

func readWtmp(path string, layout utmpLayout, limit int) ([]payload.Login, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	size := info.Size()
	if size%int64(layout.size) != 0 {
		return nil, fmt.Errorf("%s の大きさ(%d)が、記録の大きさ(%d)の倍数でない", filepath.Base(path), size, layout.size)
	}
	n := min(size, int64(maxWtmpRead/layout.size*layout.size))
	b := make([]byte, n)
	if _, err := io.ReadFull(io.NewSectionReader(f, size-n, n), b); err != nil {
		return nil, err
	}
	return parseWtmp(b, layout, limit), nil
}

// parseWtmp は、記録を後ろから読み、ログインを新しい順に limit 件まで返す。
func parseWtmp(b []byte, layout utmpLayout, limit int) []payload.Login {
	out := []payload.Login{}
	for end := len(b); end >= layout.size && len(out) < limit; end -= layout.size {
		r := b[end-layout.size : end]
		if binary.LittleEndian.Uint16(r) != userProcess {
			continue
		}
		host := cString(r[76:332])
		// tmux はペインごとに記録を残し、本当のログインを押し出すので除く。
		if strings.HasPrefix(host, "tmux(") {
			continue
		}
		sec := layout.sec(r)
		if sec < 0 || sec > maxLoginUnix {
			continue
		}
		l := payload.Login{
			User: cString(r[44:76]),
			TTY:  cString(r[8:40]),
			At:   time.Unix(sec, 0).UTC().Format(time.RFC3339),
		}
		if host != "" {
			l.From = &host
		}
		out = append(out, l)
	}
	return out
}

func cString(b []byte) string {
	if i := bytes.IndexByte(b, 0); i >= 0 {
		b = b[:i]
	}
	return printable(string(b))
}

// printable は、不正な UTF-8 と、制御や書式の文字(改行、向きの変更など)を ? にする。
// 接続元の名前など、外から来た値を含むため。
func printable(s string) string {
	return strings.Map(func(r rune) rune {
		if r == utf8.RuneError || unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return '?'
		}
		return r
	}, s)
}
