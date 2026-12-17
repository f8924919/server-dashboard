package send

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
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
