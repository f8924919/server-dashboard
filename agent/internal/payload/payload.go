// Package payload は、取り込み API(schema_version 1)の本文の形と、その制限を持つ。
// 制限は docs/spec/ingest-api.md の「検証(Worker)」と同じ値にする。
package payload

import "encoding/json"

// SchemaVersion は、このエージェントが送る取り込み API の版。
const SchemaVersion = 1

// Payload は、取り込み API の本文。
type Payload struct {
	SchemaVersion int             `json:"schema_version"`
	AgentVersion  string          `json:"agent_version"`
	CollectedAt   string          `json:"collected_at"`
	Host          Host            `json:"host"`
	Resources     Resources       `json:"resources"`
	Packages      PackagesField   `json:"packages,omitzero"`
	Containers    ContainersField `json:"containers,omitzero"`
	Systemd       SystemdField    `json:"systemd,omitzero"`
	Logins        LoginsField     `json:"logins,omitzero"`
	Network       NetworkField    `json:"network,omitzero"`
	Listeners     ListenersField  `json:"listeners,omitzero"`
	ZFSPools      ZFSPoolsField   `json:"zfs_pools,omitzero"`
	Errors        []CollectError  `json:"errors,omitempty"`
}

// Host は、ホストの情報。
type Host struct {
	Hostname       string `json:"hostname"`
	OS             string `json:"os"`
	Kernel         string `json:"kernel"`
	Arch           string `json:"arch"`
	UptimeSec      uint64 `json:"uptime_sec"`
	RebootRequired *bool  `json:"reboot_required"`
	// ClockSynced は、カーネルの時計が同期しているか。読めなければ nil。
	ClockSynced *bool            `json:"clock_synced"`
	AutoUpdates AutoUpdatesField `json:"auto_updates,omitzero"`
}

// Resources は、リソースの値。
type Resources struct {
	CPUPercent    float64    `json:"cpu_percent"`
	Load          [3]float64 `json:"load"`
	MemTotalBytes uint64     `json:"mem_total_bytes"`
	MemUsedBytes  uint64     `json:"mem_used_bytes"`
	// スワップが無ければどちらも 0。読めなければ nil。
	SwapTotalBytes *uint64 `json:"swap_total_bytes"`
	SwapUsedBytes  *uint64 `json:"swap_used_bytes"`
	Disks          []Disk  `json:"disks"`
}

// Disk は、1 つのマウントの容量と inode。inode の総数を持たないファイルシステム(vfat、btrfs)では、inode は nil。
type Disk struct {
	Mount       string  `json:"mount"`
	TotalBytes  uint64  `json:"total_bytes"`
	UsedBytes   uint64  `json:"used_bytes"`
	InodesTotal *uint64 `json:"inodes_total"`
	InodesUsed  *uint64 `json:"inodes_used"`
}

// AutoUpdates は、OS のパッケージの自動更新の設定。Mode は apply、download、off。
// Scope は security、all。分からないか、Mode が off なら nil。
type AutoUpdates struct {
	Mode  string  `json:"mode"`
	Scope *string `json:"scope"`
}

// Logins は、直近のログイン。FromIncluded が false なら、接続元を送らない設定。
type Logins struct {
	FromIncluded bool    `json:"from_included"`
	Items        []Login `json:"items"`
}

// Login は、ログイン 1 件。From は、記録に接続元が無いか、送らない設定なら nil。
type Login struct {
	User string  `json:"user"`
	At   string  `json:"at"`
	TTY  string  `json:"tty"`
	From *string `json:"from"`
}

// Network は、ネットワークのインターフェース。
type Network struct {
	Interfaces []Interface `json:"interfaces"`
}

// Interface は、インターフェース 1 つ。数は起動からの累計。
type Interface struct {
	Name      string   `json:"name"`
	State     string   `json:"state"`
	Addresses []string `json:"addresses"`
	RxBytes   uint64   `json:"rx_bytes"`
	TxBytes   uint64   `json:"tx_bytes"`
	RxErrors  uint64   `json:"rx_errors"`
	TxErrors  uint64   `json:"tx_errors"`
	RxDropped uint64   `json:"rx_dropped"`
	TxDropped uint64   `json:"tx_dropped"`
}

// Listeners は、待ち受けているポート。
type Listeners struct {
	Items []Listener `json:"items"`
}

// Listener は、待ち受けているポート 1 つ。Unit は socket を作った systemd の unit で、分からなければ nil。
// Container は Docker のコンテナの名前で、コンテナのものでなければ nil。
type Listener struct {
	Protocol  string   `json:"protocol"`
	Port      uint16   `json:"port"`
	Addresses []string `json:"addresses"`
	Unit      *string  `json:"unit"`
	Container *string  `json:"container"`
}

// ZFSPools は、読み込まれている ZFS のプール。
type ZFSPools struct {
	Items []ZFSPool `json:"items"`
}

// ZFSPool は、プール 1 つ。State は ZFS が示す文字のまま(ONLINE が正常)。
type ZFSPool struct {
	Name  string `json:"name"`
	State string `json:"state"`
}

// Containers は、コンテナの実行環境と一覧。
type Containers struct {
	Runtime   string      `json:"runtime"`
	Supported bool        `json:"supported"`
	Items     []Container `json:"items"`
}

// Container は、コンテナ 1 つ。Compose 以外のコンテナでは ComposeProject と ComposeService が nil。
type Container struct {
	Name           string   `json:"name"`
	ComposeProject *string  `json:"compose_project"`
	ComposeService *string  `json:"compose_service"`
	Image          string   `json:"image"`
	ImageID        string   `json:"image_id"`
	RepoDigests    []string `json:"repo_digests"`
	State          string   `json:"state"`
	StartedAt      *string  `json:"started_at"`
	// Health は healthcheck の状態(starting、healthy、unhealthy)。healthcheck が無ければ nil。
	Health *string `json:"health"`
	// RestartCount は、再起動の方針で起動し直した回数。取れなければ nil(省略する)。
	RestartCount *uint64 `json:"restart_count,omitempty"`
	// Incomplete は、詳細を取れず、一部の項目が無いことを表す。RepoDigests が空でも、ローカルでビルドしたとは限らない。
	Incomplete bool `json:"incomplete,omitempty"`
}

// CollectError は、集められなかった、または切り詰めたことの記録。
type CollectError struct {
	Source  string `json:"source"`
	Message string `json:"message"`
}

// Section は、packages や containers の 3 通り(docs/spec/ingest-api.md)を表す。
// Present が false なら省略(集めていない)。true で Value が nil なら null(取得失敗)。
type Section[T any] struct {
	Present bool
	Value   *T
}

// PackagesField は、packages の項目。
type PackagesField = Section[Packages]

// ContainersField は、containers の項目。
type ContainersField = Section[Containers]

// SystemdField は、systemd の項目。systemd で動いていなければ省略する。
type SystemdField = Section[Systemd]

// AutoUpdatesField は、host.auto_updates の項目。package_manager が none なら省略する。
type AutoUpdatesField = Section[AutoUpdates]

// LoginsField は、logins の項目。送らない設定か、wtmp が無ければ省略する。
type LoginsField = Section[Logins]

// NetworkField は、network の項目。
type NetworkField = Section[Network]

// ListenersField は、listeners の項目。
type ListenersField = Section[Listeners]

// ZFSPoolsField は、zfs_pools の項目。ZFS を使っていなければ省略する。
type ZFSPoolsField = Section[ZFSPools]

// Systemd は、system の unit のうち failed のもの。
type Systemd struct {
	Failed []FailedUnit `json:"failed"`
}

// FailedUnit は、failed の unit 1 つ。Load は not-found(unit のファイルが無い)などの LOAD の状態。
type FailedUnit struct {
	Unit        string `json:"unit"`
	Load        string `json:"load"`
	Description string `json:"description"`
}

// IsZero は、omitzero で省略するかを決める。
func (f Section[T]) IsZero() bool { return !f.Present }

// MarshalJSON は、Value を書く。nil なら null。
func (f Section[T]) MarshalJSON() ([]byte, error) { return json.Marshal(f.Value) }

// UnmarshalJSON は、項目があれば Present にする(null なら Value は nil)。テストで fixture を読むために使う。
func (f *Section[T]) UnmarshalJSON(b []byte) error {
	f.Present = true
	f.Value = nil
	return json.Unmarshal(b, &f.Value)
}

// Packages は、更新できるパッケージ。
type Packages struct {
	Manager    string          `json:"manager"`
	CheckedAt  *string         `json:"checked_at"`
	Upgradable []PackageUpdate `json:"upgradable"`
}

// PackageUpdate は、更新できるパッケージ 1 つ。Security は判定できなければ nil。
type PackageUpdate struct {
	Name      string `json:"name"`
	Current   string `json:"current"`
	Candidate string `json:"candidate"`
	Security  *bool  `json:"security"`
}
