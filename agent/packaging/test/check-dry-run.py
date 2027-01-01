"""systemd-test.sh が集めた -dry-run の JSON を確かめる。値(IP アドレスなど)は出力しない。"""

import json
import os
import re
import subprocess
import sys

mode, path = sys.argv[1:]
with open(path, encoding="utf-8") as f:
    p = json.load(f)

NEW = {"network", "clock", "auto_updates", "logins", "listeners", "docker"}
failed = {e["source"]: e["message"] for e in p.get("errors", []) if e["source"] in NEW}


def check(ok, message):
    if not ok:
        sys.exit(f"check-dry-run({mode}): {message}: errors={failed}")


if mode == "no-netlink":
    check(p["network"] is None, "network が null でない")
    check(p["listeners"] is None, "listeners が null でない")
    check(set(failed) == {"network", "listeners"}, "network と listeners だけが失敗するはず")
    sys.exit(0)

check(not failed, "新しい項目の収集に失敗した")
route = subprocess.run(
    ["ip", "-j", "route", "show", "default"], check=True, capture_output=True, text=True
)
default = json.loads(route.stdout)[0]["dev"]
found = {i["name"]: i for i in p["network"]["interfaces"]}
check(default in found, "既定の経路のインターフェースが無い")
check(found[default]["addresses"], "IP アドレスが無い")
check(found[default]["rx_bytes"] > 0, "受信の累計が 0")
# systemd-test.sh が作ったもの。
check({"t-vlan", "t-br"} <= set(found), "物理のものの上の VLAN かブリッジが無い")
check(found["t-br"]["state"] == "down", "止めたブリッジの状態が違う")
names = set(os.listdir("/sys/class/net"))
check({"docker0", "t-vmbr", "t-veth"} <= names, "出てはいけないものが用意されていない(検査の前提)")
extra = [n for n in found if n in ("lo", "docker0", "t-vmbr") or n.startswith(("veth", "t-veth", "br-"))]
check(not extra, f"出てはいけないものが入っている: {extra}")
check(isinstance(p["host"]["clock_synced"], bool), "clock_synced が分からない")
check(p["host"]["auto_updates"]["mode"] in ("apply", "download", "off"), "mode が違う")
check(p["resources"]["swap_total_bytes"] is not None, "スワップが分からない")
check(any(d["inodes_total"] for d in p["resources"]["disks"]), "inode が無い")
# unit の制限は、マウントを重ねて組み直す。見えないマウントを除く処理が、本物のディスクまで落としていないこと。
local = {"ext2", "ext3", "ext4", "xfs", "btrfs", "vfat"}
mounts = subprocess.run(["findmnt", "-J", "-l", "-o", "TARGET,FSTYPE,MAJ:MIN"], check=True, capture_output=True, text=True)
devices = {m["maj:min"] for m in json.loads(mounts.stdout)["filesystems"] if m["fstype"] in local}
sent = [d["mount"] for d in p["resources"]["disks"]]
check("/" in sent and len(sent) == len(devices), f"disks が {len(sent)} 件、ローカルのデバイスは {len(devices)} 個")
check(("logins" in p) == os.path.exists("/var/log/wtmp"), "logins の有無が違う")

# 待ち受け(systemd-test.sh と listen.py が用意したもの)。値は試し用のものだけを出す。
ports = {}
for i in p["listeners"]["items"]:
    ports.setdefault((i["protocol"], i["port"]), []).append(i)


def check_listener(proto, port, addresses, unit, container):
    got = [(i["addresses"], i["unit"], i["container"]) for i in ports.get((proto, port), [])]
    ok = len(got) == 1 and got[0][0] == addresses and got[0][2] == container
    check(ok and re.fullmatch(unit, got[0][1] or ""), f"{proto} {port} が違う: {got}")


check_listener("tcp", 18080, ["0.0.0.0", "::"], r"listen-test\.service", None)
check_listener("tcp", 18081, ["127.0.0.1"], r"listen-test\.service", None)
check_listener("udp", 18080, ["127.0.0.1"], r"listen-test\.service", None)
check_listener("tcp", 18082, ["127.0.0.1"], r"listen-sock\.socket", None)
check_listener("tcp", 18083, ["0.0.0.0", "::"], r"docker\.service", "listen-pub")
# cgroup の名前は、Docker の cgroup driver(systemd か cgroupfs)で違う。
check_listener("tcp", 18084, ["0.0.0.0"], r"docker-[0-9a-f]{64}\.scope|[0-9a-f]{64}", "listen-host")
# つないだ側の TCP と、相手を決めた UDP は出ない。
check(("tcp", 18090) not in ports, "確立した TCP の接続が入っている")
check(("udp", 18090) not in ports, "相手を決めた UDP が入っている")

print(f"listeners={len(p['listeners']['items'])} interfaces={len(found)} auto_updates={p['host']['auto_updates']} logins={len(p.get('logins', {}).get('items', []))}")
