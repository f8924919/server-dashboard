// Package send は、payload を取り込み API に送る。
package send

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// Timeout は、1 回の送信の上限。
const Timeout = 30 * time.Second

// Response は、取り込み API の応答。
type Response struct {
	Accepted        bool  `json:"accepted"`
	NextIntervalSec int   `json:"next_interval_sec"`
	Commands        []any `json:"commands"`
}

// Post は、body を endpoint に送る。2xx 以外はエラー。エラーの文に Token を含めない。
func Post(ctx context.Context, client *http.Client, endpoint, clientID, clientSecret string, body []byte) (Response, error) {
	var out Response
	ctx, cancel := context.WithTimeout(ctx, Timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return out, fmt.Errorf("要求を作れない: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("CF-Access-Client-Id", clientID)
	req.Header.Set("CF-Access-Client-Secret", clientSecret)

	res, err := client.Do(req)
	if err != nil {
		return out, fmt.Errorf("送れない: %w", err)
	}
	defer func() { _ = res.Body.Close() }()
	resBody, _ := io.ReadAll(io.LimitReader(res.Body, 4096))

	if res.StatusCode < 200 || res.StatusCode > 299 {
		head := oneLine(string(resBody), maxErrorBody)
		if isHTML(res.Header.Get("Content-Type"), resBody) {
			// Worker の応答は JSON。HTML は Access か、Worker でないサーバー(ホスト名の誤り)が返したもの。
			return out, fmt.Errorf("HTTP %d(HTML の応答。endpoint のホスト名と、Access のポリシーと Token を確かめる): %s", res.StatusCode, head)
		}
		return out, fmt.Errorf("HTTP %d: %s", res.StatusCode, head)
	}
	if err := json.Unmarshal(resBody, &out); err != nil {
		return out, fmt.Errorf("応答を読めない: %w", err)
	}
	return out, nil
}

// maxErrorBody は、エラーの文に入れる応答の本文の長さの上限(文字)。
const maxErrorBody = 300

// oneLine は、空白と改行をまとめて 1 行にし、先頭の n 文字にする(ログを 1 行に保つ)。
func oneLine(s string, n int) string {
	r := []rune(strings.Join(strings.Fields(s), " "))
	if len(r) > n {
		r = r[:n]
	}
	return string(r)
}

func isHTML(contentType string, body []byte) bool {
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(contentType)), "text/html") {
		return true
	}
	return bytes.HasPrefix(bytes.TrimSpace(body), []byte("<"))
}

// NewClient は、送信用の HTTP クライアントを返す。リダイレクトには従わない
// (従うと、独自ヘッダの Service Token が転送先にも送られるため)。30x は 2xx 以外として失敗にする。
func NewClient() *http.Client {
	return &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}
