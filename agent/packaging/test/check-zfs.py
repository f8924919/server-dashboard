"""truenas-test.sh が集めた payload を、zfs list の値と比べる。使い方: check-zfs.py <online|degraded|suspended> <JSON>"""

import json
import subprocess
import sys

case, path = sys.argv[1:]
with open(path, encoding="utf-8") as f:
    p = json.load(f)


def check(ok, what):
    if not ok:
        sys.exit(f"check-zfs({case}): {what}\n{json.dumps(p, ensure_ascii=False, indent=1)}")


check(p["host"]["os"] == "TrueNAS 25.10.8", "OS の名前")
check(p["host"]["reboot_required"] is None, "reboot_required は不明")

want = {"tank": "ONLINE", "susp": "ONLINE"}
if case == "degraded":
    want["tank"] = "DEGRADED"
if case == "suspended":
    want["susp"] = "SUSPENDED"
check({z["name"]: z["state"] for z in p["zfs_pools"]["items"]} == want, "プールの状態")

zfs = [d for d in p["resources"]["disks"] if d["mount"].startswith("/mnt/") and d["inodes_total"] is None]
check(all(d["mount"] in ("/mnt/tank", "/mnt/susp") for d in zfs), "プールごとに 1 行")
errors = [e["message"] for e in p.get("errors", []) if e["source"] in ("disks", "zfs_pools")]
mounts = [d["mount"] for d in zfs]
if case == "suspended":
    check(mounts == ["/mnt/tank"], "止まったプールの行は送らない")
    check(len(errors) == 1 and "susp" in errors[0], "止まったプールの理由")
else:
    check(mounts == ["/mnt/susp", "/mnt/tank"], "プールの行")
    check(errors == [], "errors")

out = subprocess.run(["zfs", "list", "-Hp", "-o", "used,available", "tank"], check=True, capture_output=True, text=True).stdout
used, avail = map(int, out.split())
tank = zfs[-1]
check(abs(tank["used_bytes"] - used) < 0.01 * used, f"used({used})")
check(abs(tank["total_bytes"] - used - avail) < 0.01 * (used + avail), f"total({used + avail})")
# スナップショット(100 MB)と zvol(128 MB の予約)を含む。
check(used > 220 << 20, "スナップショットと zvol を含む")
print(f"check-zfs({case}): OK")
