package collect

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/f8924919/server-dashboard/agent/internal/payload"
)

// systemctlTimeout は、systemctl の締め切り(docs/spec/ingest-api.md)。
const systemctlTimeout = 10 * time.Second

// ErrNoSystemd は、systemd で動いていない(/run/systemd/system が無い)こと。systemd を省略する。
var ErrNoSystemd = errors.New("systemd で動いていない")

// systemctlUnit は、systemctl list-units --output=json の要素のうち使う項目。
type systemctlUnit struct {
	Unit        string `json:"unit"`
	Load        string `json:"load"`
	Active      string `json:"active"`
	Description string `json:"description"`
}

// FailedUnits は、system の unit のうち ACTIVE が failed のものを返す。
// systemd で動いていなければ ErrNoSystemd を返す。
func FailedUnits(ctx context.Context, sys System) (*payload.Systemd, error) {
	if _, err := os.Stat(filepath.Join(sys.Root, "run/systemd/system")); err != nil {
		return nil, ErrNoSystemd
	}
	ctx, cancel := context.WithTimeout(ctx, systemctlTimeout)
	defer cancel()
	out, err := sys.Run(ctx, "systemctl", "list-units", "--state=failed", "--all", "--output=json", "--no-pager")
	if err != nil {
		return nil, err
	}
	if out.Code != 0 {
		return nil, fmt.Errorf("systemctl が終了コード %d: %s", out.Code, FirstLine(out.Stderr))
	}
	return parseFailedUnits(out.Stdout)
}

// parseFailedUnits は、systemctl list-units --output=json の出力を読み、ACTIVE が failed のものだけを採る。
func parseFailedUnits(stdout string) (*payload.Systemd, error) {
	var units []systemctlUnit
	if err := json.Unmarshal([]byte(stdout), &units); err != nil {
		return nil, fmt.Errorf("systemctl の出力を読めない: %w", err)
	}
	failed := []payload.FailedUnit{}
	for _, u := range units {
		// --state は LOAD、ACTIVE、SUB のどれかに合えば出すので、ACTIVE で絞る。
		if u.Active != "failed" || u.Unit == "" {
			continue
		}
		failed = append(failed, payload.FailedUnit{Unit: u.Unit, Load: u.Load, Description: u.Description})
	}
	return &payload.Systemd{Failed: failed}, nil
}
