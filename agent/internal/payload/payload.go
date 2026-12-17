// Package payload は、取り込み API(schema_version 1)の本文の形と、その制限を持つ。
// 制限は docs/spec/ingest-api.md の「検証(Worker)」と同じ値にする。
package payload

// SchemaVersion は、このエージェントが送る取り込み API の版。
const SchemaVersion = 1

// Payload は、取り込み API の本文。
// packages はまだ集めないので、項目ごと省略する(仕様の「省略 = 集めていない」)。
type Payload struct {
	SchemaVersion int            `json:"schema_version"`
	AgentVersion  string         `json:"agent_version"`
	CollectedAt   string         `json:"collected_at"`
	Host          Host           `json:"host"`
	Resources     Resources      `json:"resources"`
	Containers    *Containers    `json:"containers,omitempty"`
	Errors        []CollectError `json:"errors,omitempty"`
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

// Containers は、コンテナの実行環境と一覧。この段階では docker の一覧はまだ集めない。
type Containers struct {
	Runtime   string `json:"runtime"`
	Supported bool   `json:"supported"`
	Items     []any  `json:"items"`
}

// CollectError は、集められなかった、または切り詰めたことの記録。
type CollectError struct {
	Source  string `json:"source"`
	Message string `json:"message"`
}
