package send

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestPostSendsHeadersAndBody(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/json" ||
			r.Header.Get("CF-Access-Client-Id") != "id.access" || r.Header.Get("CF-Access-Client-Secret") != "s3cret" {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		if b, _ := io.ReadAll(r.Body); string(b) != `{"x":1}` {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		_, _ = io.WriteString(w, `{"accepted":true,"next_interval_sec":300,"commands":[]}`)
	}))
	defer srv.Close()

	res, err := Post(context.Background(), srv.Client(), srv.URL, "id.access", "s3cret", []byte(`{"x":1}`))
	if err != nil {
		t.Fatal(err)
	}
	if !res.Accepted || res.NextIntervalSec != 300 {
		t.Errorf("res = %+v", res)
	}
}

func TestPostNon2xxIsErrorWithoutSecret(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"error":"invalid_payload","issues":[{"path":"resources.cpu_percent"}]}`+strings.Repeat("x", 5000))
	}))
	defer srv.Close()

	_, err := Post(context.Background(), srv.Client(), srv.URL, "id.access", "s3cret", []byte(`{}`))
	if err == nil {
		t.Fatal("400 なのにエラーにならない")
	}
	msg := err.Error()
	if !strings.Contains(msg, "HTTP 400") || !strings.Contains(msg, "invalid_payload") {
		t.Errorf("err = %q", msg)
	}
	if strings.Contains(msg, "s3cret") {
		t.Error("エラーの文に Token が出ている")
	}
	if len(msg) > 400 {
		t.Errorf("本文の先頭だけを出す: %d 文字", len(msg))
	}
}

// ホスト名を誤ると、Worker でないサーバーの既定ページ(複数行の HTML)が返る。1 行にまとめ、確かめる所を示す。
func TestPostHTMLErrorIsOneLineWithHint(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, "<!DOCTYPE html>\n<html>\n  <head><title>Welcome</title></head>\n"+strings.Repeat("あ", 500))
	}))
	defer srv.Close()

	_, err := Post(context.Background(), srv.Client(), srv.URL, "id.access", "s3cret", []byte(`{}`))
	if err == nil {
		t.Fatal("404 なのにエラーにならない")
	}
	msg := err.Error()
	if strings.Contains(msg, "\n") {
		t.Errorf("1 行にする: %q", msg)
	}
	if !strings.Contains(msg, "HTTP 404") || !strings.Contains(msg, "ホスト名") || !strings.Contains(msg, "<!DOCTYPE html> <html> <head>") {
		t.Errorf("err = %q", msg)
	}
	if !utf8.ValidString(msg) {
		t.Error("文字の途中で切っている")
	}
	if n := utf8.RuneCountInString(msg); n > 400 {
		t.Errorf("本文の先頭だけを出す: %d 文字", n)
	}
}

// Worker の拒否(JSON)には、HTML の案内を付けない。
func TestPostJSONErrorHasNoHTMLHint(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(w, `{"error":"forbidden"}`)
	}))
	defer srv.Close()

	_, err := Post(context.Background(), srv.Client(), srv.URL, "id.access", "s3cret", []byte(`{}`))
	if err == nil || err.Error() != `HTTP 403: {"error":"forbidden"}` {
		t.Errorf("err = %v", err)
	}
}

// リダイレクトに従うと、独自ヘッダの Service Token が転送先にも送られる。従わずに失敗にする。
func TestPostDoesNotFollowRedirects(t *testing.T) {
	var leaked bool
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("CF-Access-Client-Secret") != "" {
			leaked = true
		}
		_, _ = io.WriteString(w, `{"accepted":true,"next_interval_sec":300,"commands":[]}`)
	}))
	defer other.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL, http.StatusTemporaryRedirect)
	}))
	defer srv.Close()

	_, err := Post(context.Background(), NewClient(), srv.URL, "id.access", "s3cret", []byte(`{}`))
	if leaked {
		t.Error("リダイレクト先に Token が送られた")
	}
	if err == nil || !strings.Contains(err.Error(), "HTTP 307") {
		t.Errorf("err = %v, want HTTP 307 のエラー", err)
	}
}
