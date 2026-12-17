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
		head := strings.TrimSpace(string(resBody))
		if len(head) > 300 {
			head = head[:300]
		}
		return out, fmt.Errorf("HTTP %d: %s", res.StatusCode, head)
	}
	if err := json.Unmarshal(resBody, &out); err != nil {
		return out, fmt.Errorf("応答を読めない: %w", err)
	}
	return out, nil
}

// NewClient は、送信用の HTTP クライアントを返す。リダイレクトには従わない
// (従うと、独自ヘッダの Service Token が転送先にも送られるため)。30x は 2xx 以外として失敗にする。
func NewClient() *http.Client {
	return &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}
