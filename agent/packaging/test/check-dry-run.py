"""systemd-test.sh が集めた -dry-run の JSON を確かめる。値(IP アドレスなど)は出力しない。"""

import json
import os
import subprocess
import sys

mode, path = sys.argv[1:]
with open(path, encoding="utf-8") as f:
    p = json.load(f)

NEW = {"network", "clock", "auto_updates", "logins"}
failed = {e["source"]: e["message"] for e in p.get("errors", []) if e["source"] in NEW}


def check(ok, message):
    if not ok:
        sys.exit(f"check-dry-run({mode}): {message}: errors={failed}")


if mode == "no-netlink":
    check(p["network"] is None, "network が null でない")
    check(set(failed) == {"network"}, "network だけが失敗するはず")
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
check("lo" not in found, "lo が入っている")
check(isinstance(p["host"]["clock_synced"], bool), "clock_synced が分からない")
check(p["host"]["auto_updates"]["mode"] in ("apply", "download", "off"), "mode が違う")
check(p["resources"]["swap_total_bytes"] is not None, "スワップが分からない")
check(any(d["inodes_total"] for d in p["resources"]["disks"]), "inode が無い")
check(("logins" in p) == os.path.exists("/var/log/wtmp"), "logins の有無が違う")
print(f"interfaces={len(found)} auto_updates={p['host']['auto_updates']} logins={len(p.get('logins', {}).get('items', []))}")
