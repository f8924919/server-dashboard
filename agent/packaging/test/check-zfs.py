"""truenas-test.sh が集めた payload を、zfs list の値と比べる。使い方: check-zfs.py <online|degraded|suspended> <JSON>"""

import json
import subprocess
import sys
import time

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

# 実行機の別のディスク(/mnt)は除く。データセットごとの行(/mnt/ix など)が混ざれば、下の比較で落ちる。
zfs = [d for d in p["resources"]["disks"] if d["mount"].startswith("/mnt/")]
check(all(d["inodes_total"] is None for d in zfs), "ZFS の行の inode")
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
check(used > 820 << 20, "スナップショットと zvol を含む")


def meminfo():
    with open("/proc/meminfo", encoding="ascii") as f:
        kb = {k: int(v.split()[0]) for k, v in (line.split(":") for line in f)}
    return (kb["MemTotal"] - kb["MemAvailable"]) << 10


def arc_size():
    with open("/proc/spl/kstat/zfs/arcstats", encoding="ascii") as f:
        return next(int(line.split()[2]) for line in f if line.startswith("size "))


if case == "online":
    # 送った値が、ARC を実際に空けて減った分だけ、引かれていること。引きすぎて、空けた後の使用量を下回らないこと。
    # 空けると ARC のほか(slab など)も減るので、空けた後の使用量との一致は見ない。
    before, arc = meminfo(), arc_size()
    with open("/proc/sys/vm/drop_caches", "w", encoding="ascii") as f:
        f.write("3")
    freed = arc - arc_size()
    # メモリが返るまでに間があり、ほかのプロセスの増減も混ざるので、しばらく見て、いちばん減ったときの値を採る。
    after = first = meminfo()
    for _ in range(20):
        time.sleep(0.5)
        after = min(after, meminfo())
    sent = p["resources"]["mem_used_bytes"]
    print(f"mem: before={before >> 20} arc={arc >> 20} freed={freed >> 20} after={first >> 20}->{after >> 20} sent={sent >> 20} (MiB)")
    # 誤差(100 MB)より十分大きいこと。載る量は、そのときの ARC の目標の大きさで変わる。
    check(freed > 200 << 20, "ARC が空かない(検査の前提)")
    check(before - after > freed // 2, "MemAvailable が ARC を空きに数えている(引く必要が無い)")
    check(abs(before - sent - freed) < 100 << 20, "引いた分が、空いた ARC と違う")
    check(sent > after - (100 << 20), "引きすぎている")
print(f"check-zfs({case}): OK")
