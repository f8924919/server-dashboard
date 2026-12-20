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
}

// Resources は、リソースの値。
type Resources struct {
	CPUPercent    float64    `json:"cpu_percent"`
	Load          [3]float64 `json:"load"`
	MemTotalBytes uint64     `json:"mem_total_bytes"`
	MemUsedBytes  uint64     `json:"mem_used_bytes"`
	Disks         []Disk     `json:"disks"`
}

// Disk は、1 つのマウントの容量。
type Disk struct {
	Mount      string `json:"mount"`
	TotalBytes uint64 `json:"total_bytes"`
	UsedBytes  uint64 `json:"used_bytes"`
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
	// RestartCount は、再起動の方針で起動し直した回数。
	RestartCount uint64 `json:"restart_count"`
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
