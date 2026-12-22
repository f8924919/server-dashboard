package collect

import (
	"fmt"
	"syscall"
)

// maxClockError は、同期しているとみなす誤差の上限(マイクロ秒)。
// カーネルは、同期していない間に誤差の上限を 16 秒まで増やす。timedatectl の NTPSynchronized と同じ判定。
const maxClockError = 16_000_000

// clockMaxError は、adjtimex を読むだけで呼ぶ(Modes が 0 なら何も変えず、権限も要らない)。
func clockMaxError() (int64, error) {
	var t syscall.Timex
	if _, err := syscall.Adjtimex(&t); err != nil {
		return 0, err
	}
	return t.Maxerror, nil
}

// clockSynced は、カーネルの時計が同期しているかを返す。読めなければ nil。
func clockSynced(sys System) (*bool, error) {
	e, err := sys.ClockMaxError()
	if err != nil {
		return nil, fmt.Errorf("時計の状態を読めない: %w", err)
	}
	synced := e < maxClockError
	return &synced, nil
}
