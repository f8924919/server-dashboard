// 一覧の軽い読み方(summary.ts)が、詳細の読み方(zod で検証する readPackages など)と同じ結論になること。
// 同じ保存行を両方で読み、一覧に出す値(状態と件数)を比べる。
import { describe, expect, it } from "vitest";
import old from "../../fixtures/ingest/v1/agent-0.1.0/full.json";
import edge from "../../fixtures/ingest/v1/containers-edge.json";
import full from "../../fixtures/ingest/v1/full.json";
import podman from "../../fixtures/ingest/v1/podman-unsupported.json";
import none from "../../fixtures/ingest/v1/runtime-none.json";
import {
	readContainers,
	readPackages,
	readSystemd,
	type SnapshotRow,
} from "../src/worker/api/servers";
import {
	summarizeContainers,
	summarizePackages,
	summarizeSystemd,
} from "../src/worker/api/summary";
import type { ImageCheck, ManifestPlatform } from "../src/worker/db/schema";
import {
	checkKey,
	type Lookups,
	manifestKey,
} from "../src/worker/registry/judge";

const NOW = new Date("2026-12-17T12:00:00Z");
const AT = "2026-12-17T11:59:00.000Z";
const ARCH = "amd64";
const hex = (c: string) => `sha256:${c.repeat(64)}`;

// containers-edge.json の ghcr.io/example/app:1.4 を「更新あり」にする表(判定の両側を通すため)。
const check: ImageCheck = {
	ref: "ghcr.io/example/app:1.4",
	arch: ARCH,
	headDigest: hex("1"),
	headAt: AT,
	platformDigest: hex("2"),
	platformOf: hex("1"),
	configDigest: null,
	checkedAt: AT,
	error: null,
	seenAt: AT,
};
const manifest: ManifestPlatform = {
	repo: "ghcr.io/example/app",
	digest: hex("b"),
	arch: ARCH,
	status: "ok",
	platformDigest: hex("3"),
	fetchedAt: AT,
	seenAt: AT,
};
const lookups: Lookups = {
	checks: new Map([[checkKey(check.ref, check.arch), check]]),
	manifests: new Map([
		[manifestKey(manifest.repo, manifest.digest, manifest.arch), manifest],
	]),
	tags: new Map(),
};

type State = "ok" | "failed" | "not_collected";

function row(over: Partial<SnapshotRow>): SnapshotRow {
	return {
		arch: ARCH,
		packagesState: "not_collected",
		packages: null,
		packagesOkAt: null,
		containersState: "not_collected",
		containers: null,
		containersOkAt: null,
		systemdState: "not_collected",
		systemd: null,
		systemdOkAt: null,
		zfsPoolsState: "not_collected",
		zfsPools: null,
		zfsPoolsOkAt: null,
		...over,
	} as SnapshotRow;
}

/** 詳細の結果を、一覧の形に写す(変更前の一覧はこの写し方で作っていた)。 */
function packagesFromDetail(r: SnapshotRow) {
	const d = readPackages(r);
	return {
		state: d.state,
		data: d.data && {
			manager: d.data.manager,
			checked_at: d.data.checked_at,
			received_at: d.data.received_at,
			count: d.data.count,
			security_count: d.data.security_count,
		},
	};
}
function containersFromDetail(r: SnapshotRow) {
	const d = readContainers(r, lookups, NOW);
	return {
		state: d.state,
		data: d.data && {
			runtime: d.data.runtime,
			supported: d.data.supported,
			received_at: d.data.received_at,
			count: d.data.count,
			running: d.data.running,
			updates: d.data.updates,
			unhealthy: d.data.unhealthy,
		},
	};
}
function systemdFromDetail(r: SnapshotRow) {
	const d = readSystemd(r);
	return {
		state: d.state,
		data: d.data && {
			received_at: d.data.received_at,
			failed_count: d.data.failed_count,
		},
	};
}

const text = (v: unknown) => JSON.stringify(v);
type Obj = Record<string, unknown>;
const clone = <T>(v: T): T => structuredClone(v);

/** 配列の項目の先頭の要素。 */
function first(v: Obj, key: string): Obj {
	const x = (v[key] as Obj[])[0];
	if (!x) throw new Error(`${key} が空`);
	return x;
}

/** 値を 1 か所だけ変えた JSON。f は複製を書き換える。 */
function mutate(src: unknown, f: (v: Obj) => void) {
	const v = clone(src) as Obj;
	f(v);
	return text(v);
}

const pk = full.packages;
const packageTexts: [string, string][] = [
	["full", text(pk)],
	["0.1.0", text(old.packages)],
	["空", text({ ...pk, upgradable: [] })],
	["JSON でない", "{not json"],
	["配列", "[]"],
	["manager が違う", text({ ...pk, manager: "pacman" })],
	["checked_at が数", text({ ...pk, checked_at: 1 })],
	["upgradable が無い", text({ manager: "apt", checked_at: null })],
	[
		"security が文字列",
		mutate(pk, (v) => {
			first(v, "upgradable").security = "yes";
		}),
	],
	[
		"name が数",
		mutate(pk, (v) => {
			first(v, "upgradable").name = 1;
		}),
	],
	[
		"candidate が無い",
		mutate(pk, (v) => {
			delete first(v, "upgradable").candidate;
		}),
	],
	["要素が null", text({ ...pk, upgradable: [null] })],
];

const item0 = (v: Obj) => first(v, "items");
const containerTexts: [string, string][] = [
	["full", text(full.containers)],
	["edge", text(edge.containers)],
	["0.1.0(health が無い)", text(old.containers)],
	["podman", text(podman.containers)],
	["none", text(none.containers)],
	["JSON でない", "{not json"],
	["runtime が違う", text({ runtime: "lxc", supported: true, items: [] })],
	[
		"docker で supported が false",
		text({ runtime: "docker", supported: false, items: [] }),
	],
	[
		"podman で items がある",
		text({ runtime: "podman", supported: false, items: edge.containers.items }),
	],
	["items が無い", text({ runtime: "docker", supported: true })],
	[
		"health が違う",
		mutate(edge.containers, (v) => {
			item0(v).health = "sick";
		}),
	],
	[
		"health が unhealthy",
		mutate(edge.containers, (v) => {
			item0(v).health = "unhealthy";
		}),
	],
	[
		"restart_count が負",
		mutate(edge.containers, (v) => {
			item0(v).restart_count = -1;
		}),
	],
	[
		"restart_count が小数",
		mutate(edge.containers, (v) => {
			item0(v).restart_count = 1.5;
		}),
	],
	[
		"restart_count が 3",
		mutate(edge.containers, (v) => {
			item0(v).restart_count = 3;
		}),
	],
	[
		"repo_digests に数",
		mutate(edge.containers, (v) => {
			item0(v).repo_digests = [1];
		}),
	],
	[
		"image が無い",
		mutate(edge.containers, (v) => {
			delete item0(v).image;
		}),
	],
	[
		"started_at が数",
		mutate(edge.containers, (v) => {
			item0(v).started_at = 0;
		}),
	],
	[
		"compose_project が数",
		mutate(edge.containers, (v) => {
			item0(v).compose_project = 0;
		}),
	],
	[
		"state が null",
		mutate(edge.containers, (v) => {
			item0(v).state = null;
		}),
	],
];

const sd = full.systemd;
const systemdTexts: [string, string][] = [
	["full", text(sd)],
	["空", text({ failed: [] })],
	["JSON でない", "{not json"],
	["failed が null", text({ failed: null })],
	[
		"unit が数",
		mutate(sd, (v) => {
			first(v, "failed").unit = 1;
		}),
	],
	[
		"description が無い",
		mutate(sd, (v) => {
			delete first(v, "failed").description;
		}),
	],
];

const STATES: State[] = ["ok", "failed", "not_collected"];

describe("一覧の軽い読み方は、詳細の読み方と同じ状態と件数を返す", () => {
	it("判定の表で、更新ありの container を 1 つ含む(両側を通している)", () => {
		const r = row({
			containersState: "ok",
			containers: text(edge.containers),
			containersOkAt: AT,
		});
		expect(summarizeContainers(r, lookups, NOW).data?.updates).toBe(1);
	});

	for (const state of STATES) {
		for (const [name, json] of packageTexts) {
			it(`パッケージ ${state} ${name}`, () => {
				const r = row({
					packagesState: state,
					packages: json,
					packagesOkAt: AT,
				});
				expect(summarizePackages(r)).toEqual(packagesFromDetail(r));
			});
		}
		for (const [name, json] of containerTexts) {
			it(`コンテナ ${state} ${name}`, () => {
				const r = row({
					containersState: state,
					containers: json,
					containersOkAt: AT,
				});
				expect(summarizeContainers(r, lookups, NOW)).toEqual(
					containersFromDetail(r),
				);
			});
		}
		for (const [name, json] of systemdTexts) {
			it(`systemd ${state} ${name}`, () => {
				const r = row({ systemdState: state, systemd: json, systemdOkAt: AT });
				expect(summarizeSystemd(r)).toEqual(systemdFromDetail(r));
			});
		}
	}

	it("値が無い、または受け取った時刻が無い failed", () => {
		const rows = [
			row({
				packagesState: "failed",
				containersState: "failed",
				systemdState: "failed",
			}),
			row({
				packagesState: "ok",
				packages: text(pk),
				containersState: "ok",
				containers: text(full.containers),
				systemdState: "ok",
				systemd: text(sd),
			}),
		];
		for (const r of rows) {
			expect(summarizePackages(r)).toEqual(packagesFromDetail(r));
			expect(summarizeContainers(r, lookups, NOW)).toEqual(
				containersFromDetail(r),
			);
			expect(summarizeSystemd(r)).toEqual(systemdFromDetail(r));
			expect(summarizePackages(r).state).toBe("failed");
		}
	});
});
